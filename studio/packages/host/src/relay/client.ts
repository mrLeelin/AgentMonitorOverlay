import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { CodexRpcClient } from "../runtime/codex/rpc-client.js";
import type { CodexServerHandle, CodexServerManagerEvents, CodexServerManagerOptions } from "../runtime/codex/server-manager.js";
import type { CodexCheckpoint, CodexRuntimeOptions } from "../runtime/codex/codex-runtime.js";
import { decode, encode, matches, MAX_PACKET, proof, RELAY_VERSION, type Command, type Connection, type Endpoint, type FromDaemon, type LaunchConfig, type Output, type Receipt, type ToDaemon } from "./wire.js";

function existing(root: string) {
  const file = join(root, "session-relay.json");
  if (!existsSync(file)) return;
  const info: Endpoint = JSON.parse(readFileSync(file, "utf8"));
  if (!Number.isSafeInteger(info.pid) || info.pid < 1) throw new Error("会话托管进程信息无效。");
  try { process.kill(info.pid, 0); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") return; throw e; }
  return info;
}

async function launch(root: string, port?: number): Promise<Endpoint> {
  const child = fork(fileURLToPath(new URL("./daemon.js", import.meta.url)), [], {
    env: { ...process.env, AMO_STUDIO_DATA_DIR: root, AMO_STUDIO_PORT: String(port ?? 47900) },
    execArgv: [], detached: true, windowsHide: true, stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  child.unref();
  return new Promise<Endpoint>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("会话托管服务启动超时。")), 20000);
    child.once("error", reject);
    child.once("exit", () => { clearTimeout(timer); reject(new Error("会话托管服务启动失败。")); });
    child.once("message", (endpoint: Endpoint) => {
      clearTimeout(timer);
      if (endpoint.pid === child.pid) resolve(endpoint);
      else reject(new Error("会话托管进程身份不匹配。"));
    });
  });
}

function connect(endpoint: Endpoint, token: string) {
  if (!Number.isSafeInteger(endpoint.version) || endpoint.version < 1 || !Number.isInteger(endpoint.port) || endpoint.port < 47900 || endpoint.port > 47999) throw new Error("会话托管协议或端口不匹配。");
  return new Promise<WebSocket>((resolve, reject) => {
    const socket = new WebSocket("ws://127.0.0.1:" + endpoint.port, { maxPayload: MAX_PACKET, perMessageDeflate: false });
    const timer = setTimeout(() => socket.terminate(), 5000);
    const fail = () => { clearTimeout(timer); reject(new Error("无法确认会话托管服务身份，已阻止重复启动。")); };
    socket.once("close", fail);
    socket.on("error", () => socket.terminate());
    socket.once("message", (challenge) => {
      const nonce = String(challenge);
      if (!/^[a-f0-9]{64}$/.test(nonce)) return socket.terminate();
      const salt = randomBytes(32).toString("hex");
      const value = nonce + salt + process.pid;
      socket.send(process.pid + "/" + salt + "/" + proof(token, endpoint.instance, "client", value, endpoint.version));
      socket.once("message", (mac) => {
        if (!matches(String(mac), proof(token, endpoint.instance, "server", value, endpoint.version))) return socket.terminate();
        clearTimeout(timer);
        socket.off("close", fail);
        resolve(socket);
      });
    });
  });
}

/** Runtime-side view of CodexServerManager. Only the SQLite lock holder may attach.
 * No provider call or approval answer is retried after a broken attachment. */
export class SessionRelay extends EventEmitter<CodexServerManagerEvents> {
  private readonly connections = new Map<string, Connection>();
  private readonly handles = new Map<string, CodexServerHandle>();
  private readonly pending = new Map<number, { type: Command["type"]; finish: (reply: Receipt) => void }>();
  private closing = false;
  private serial = 0;
  private through = 0;
  private parked = false;
  private switching = false;
  private port = 0;
  private settleOnline!: (ready: boolean) => void;
  private readonly online = new Promise<boolean>(resolve => { this.settleOnline = resolve; });
  private reconnect?: Connection[];
  kept?: CodexRuntimeOptions["kept"];

  static async open(options: CodexServerManagerOptions, token: string, port?: number) {
    const expected = process.env.AMO_STUDIO_EXPECT_RELAY;
    let previous = existing(options.cwd);
    if (expected && (!previous || String(previous.pid) !== expected || previous.instance !== process.env.AMO_STUDIO_EXPECT_RELAY_INSTANCE)) {
      throw new Error("原托管进程不可用，未启动新的模型进程。");
    }
    if (previous && previous.version !== RELAY_VERSION) {
      if (expected) throw new Error("托管协议不兼容，未接管运行中的会话。");
      // This is the only cross-version command. Never interpret an old checkpoint
      // or kill a process on the strength of a file or an unanswered probe.
      const old = new SessionRelay(options, previous, await connect(previous, token));
      try {
        const receipt = await old.call({ type: "retireIdle" });
        if (!receipt.retired || existsSync(join(options.cwd, "session-relay.json"))) {
          throw new Error("旧托管服务未确认空闲退出，已保留原会话。请用原版接回。");
        }
      } finally { old.disconnect(); }
      previous = undefined;
    }
    const endpoint = previous ?? await launch(options.cwd, port);
    const relay = new SessionRelay(options, endpoint, await connect(endpoint, token));
    try {
      const { snapshot, through, reconnect } = await relay.call({ type: "open" });
      if (expected && !snapshot) throw new Error("原托管进程没有交接记录，未重新发送消息。");
      relay.reconnect = reconnect;
      if (!Number.isSafeInteger(through) || through === undefined || through < 0) throw new Error("托管进程返回的接收位置无效。");
      relay.through = through;
      if (snapshot) {
        for (const { settings, ...connection } of snapshot.connections) relay.install(connection, settings);
        relay.kept = { snapshot: snapshot.codex, handles: relay.handles };
      }
      return relay;
    } catch (error) { relay.disconnect(); throw error; }
  }

  private constructor(private readonly options: CodexServerManagerOptions, readonly endpoint: Endpoint, private readonly ws: WebSocket) {
    super();
    ws.on("close", () => {
      this.settleOnline(false);
      for (const [id, { finish }] of this.pending) finish({ id, error: "会话托管连接已关闭。" });
      if (!this.parked) for (const handle of this.handles.values()) handle.client.close();
    });
    ws.on("message", (bytes) => {
      try {
        const packet = decode<FromDaemon>(bytes as Buffer);
        if ("id" in packet) return this.pending.get(packet.id)?.finish(packet);
        if (packet.seq !== this.through + 1) throw new Error("会话回放顺序不一致。");
        this.receive(packet.event);
        this.send({ ack: this.through = packet.seq });
      } catch (error) {
        this.emit("log", "Session relay disconnected: " + String(error));
        ws.terminate();
      }
    });
  }

  private send(request: ToDaemon) {
    if (this.ws.readyState !== WebSocket.OPEN || this.parked) throw new Error("会话托管连接已断开。");
    this.ws.send(encode(request));
  }

  private call(command: Command): Promise<Receipt> {
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("等待会话托管服务超时。"));
      }, command.type === "ensure" ? 100000 : 30000);
      const finish = (result: Receipt) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (result.error) reject(new Error(result.error));
        else resolve(result);
      };
      this.pending.set(id, { type: command.type, finish });
      try { this.send({ id, command }); }
      catch (error) { finish({ id, error: String(error) }); }
    });
  }

  private install(connection: Connection, settings?: Map<string, Record<string, unknown>>) {
    const { generation, profileId: profile, ...server } = connection;
    this.handles.get(profile)?.client.close();
    const client = CodexRpcClient.relayed((rpc) => this.send({ profile, generation, rpc }), settings);
    const handle = { ...server, profileId: profile, client };
    this.connections.set(profile, connection);
    this.handles.set(profile, handle);
    return handle;
  }

  private receive(event: Output) {
    if (event.type === "ready") {
      this.emit("ready", this.install(event.connection));
      return;
    }
    const handle = this.handles.get(event.profile);
    if (!handle || this.connections.get(event.profile)?.generation !== event.generation) return;
    if (event.type === "rpc") handle.client.receiveRelay(event.rpc);
    else {
      this.connections.delete(event.profile);
      this.handles.delete(event.profile);
      handle.client.close();
    }
  }

  async serve(port: number) {
    this.port = port;
    const reconnect = this.reconnect;
    this.reconnect = undefined;
    for (const connection of reconnect ?? []) this.install(connection);
    await this.call({ type: "serve", port });
    this.settleOnline(true);
    for (const connection of reconnect ?? []) {
      const handle = this.handles.get(connection.profileId);
      if (handle && this.connections.get(connection.profileId)?.generation === connection.generation) this.emit("ready", handle);
    }
    this.kept = undefined;
  }

  private config(): LaunchConfig {
    const o = this.options;
    const profiles = o.profiles.filter(p => p.runtime === "codex");
    const secrets: Record<string, string> = {};
    for (const profile of profiles) {
      if (!profile.provider || !profile.credentialId) continue;
      const key = o.credentials.read(profile.credentialId);
      if (key) secrets[profile.credentialId] = key;
    }
    return { profiles, providers: o.providers ?? {}, secrets, extra: o.extraMcp?.() ?? {}, network: o.network?.(), baseEnv: o.baseEnv?.(), env: o.env };
  }

  async ensure(profile: string) {
    // Workflow listeners must be installed before replay, but their recovery
    // jobs cannot use the provider until the MCP front and replay are connected.
    if (!await this.online || this.parked) throw new Error("会话托管连接尚未就绪或已交接。");
    const active = this.handles.get(profile);
    if (active?.client.isOpen) return active;
    if (this.closing) throw new Error("工作台正在关闭，已取消启动 Codex。");
    if (this.switching) throw new Error("会话正在交接。");
    await this.call({ type: "ensure", profile, config: this.config() });
    const handle = this.handles.get(profile);
    if (!handle?.client.isOpen) throw new Error("未能连接托管的 Codex。");
    return handle;
  }

  // Only release local waiters. The daemon still owns the processes until stopAll, and its
  // other receipts and already connected sessions must remain usable during the drain.
  cancelStarts() {
    this.closing = true;
    this.settleOnline(false);
    for (const [id, { type, finish }] of this.pending) {
      if (type === "ensure") finish({ id, error: "工作台正在关闭，已取消启动 Codex。" });
    }
  }

  async stop(profile: string) { await this.call({ type: "stop", profile }); }
  async stopAll() {
    try { await this.call({ type: "stopAll" }); }
    finally { this.disconnect(); }
  }

  disconnect() { this.parked = true; this.settleOnline(false); this.ws.close(); }
  detachAll() { this.disconnect(); }

  async park(check: (handles: Map<string, CodexServerHandle>) => CodexCheckpoint | undefined, fence: (held: boolean) => boolean) {
    const busy = () => this.pending.size > 0 || [...this.handles.values()].some(h => h.client.pendingRequests);
    if (this.switching || this.parked || busy() || !check(this.handles)) return false;
    this.switching = true;
    try {
      // A pause reply follows every already dispatched notification on the same socket.
      // Recheck admission at that exact cut, before serializing any mutable state.
      const pause = await this.call({ type: "pause" });
      if (pause.busy) return false;
      try {
        const codex = check(this.handles);
        if (!codex || busy() || this.through !== pause.through) return false;
        const connections = [...this.connections.values()].map(c => ({ ...c, settings: this.handles.get(c.profileId)!.client.relaySettings }));
        if (!fence(true)) return false;
        await this.call({ type: "park", through: this.through, snapshot: { codex, connections } });
        this.parked = true;
        return true;
      } finally {
        if (!this.parked) {
          fence(false);
          await this.serve(this.port);
        }
      }
    } finally { this.switching = false; }
  }
}
