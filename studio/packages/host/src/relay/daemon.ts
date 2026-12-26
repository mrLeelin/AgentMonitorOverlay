import { randomBytes } from "node:crypto";
import { once, EventEmitter } from "node:events";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { listenInStudioRange } from "../net.js";
import { startDesktopServer } from "../desktop/server.js";
import { forwardMcp } from "../http/forward-mcp.js";
import { CodexServerManager, type CodexServerHandle } from "../runtime/codex/server-manager.js";
import { RpcError, type ClientMethod, type RelayRpc } from "../runtime/codex/rpc-client.js";
import { RelayJournal } from "./journal.js";
import { formatRelayLog } from "./log.js";
import { decode, encode, matches, MAX_PACKET, proof, RELAY_VERSION, type Checkpoint, type Command, type Connection, type Endpoint, type LaunchConfig, type Receipt, type ToDaemon } from "./wire.js";

// No Store, workflow, credentials service or desktop. This process owns the original
// app-server children and their initialized sockets, including unanswered requests.
const data = process.env.AMO_STUDIO_DATA_DIR;
if (!data || !process.send) throw new Error("会话托管服务必须由执行服务启动。");
const file = join(data, "session-relay.json");
const lock = join(data, "host.lock");
const token = readFileSync(join(data, "host-token"), "utf8").trim();
const mcpToken = readFileSync(join(data, "mcp-token"), "utf8").trim();
const instance = randomBytes(24).toString("hex");
let owner: WebSocket | undefined;
let target: number | undefined;
let runningTools = 0;
let stopping = false;
let faulted = false;
function fault(source: string, error: unknown) {
  faulted = true;
  // No RPC bodies, environment or error messages in host.log. Keep peers
  // connected, but refuse a live checkpoint if stream continuity is uncertain.
  const location = error instanceof Error ? error.stack?.match(/\/relay\/[\w.-]+:\d+:\d+/)?.[0] : undefined;
  try { console.error("[AMO relay] " + source + " — live handover suspended until idle." + (location ?? "")); }
  catch { /* A log pipe from an earlier executable can already be gone. */ }
}
let checkpoint: Checkpoint | undefined;
let generation = 0;
let config: LaunchConfig = { profiles: [], providers: {}, secrets: {}, extra: {} };
const handles = new Map<string, { handle: CodexServerHandle; generation: number }>();
function connections(): Connection[] {
  return [...handles.values()].map(({ handle: { client: _socket, ...info }, generation }) => ({ ...info, generation }));
}
const journal = new RelayJournal((paused) => {
  for (const { handle } of handles.values()) handle.client.pauseOutput(paused);
});

// A tool opened in the gap waits for the authenticated successor. A tool already
// handed to the old Runtime prevents a cut until it has really answered.
const available = new EventEmitter();
available.setMaxListeners(0);
const front = await startDesktopServer({ token: mcpToken, port: 0, avoidPort: Number(process.env.AMO_STUDIO_PORT) }, {
  routes: [], devUiDir: () => undefined, log: () => {}, invoke: async () => undefined,
  async mcp(req, res, body) {
    if (!target) {
      const caller = new AbortController();
      const cancel = () => caller.abort();
      res.once("close", cancel);
      try {
        await once(available, "online", { signal: AbortSignal.any([caller.signal, AbortSignal.timeout(120000)]) });
      } catch (error) {
        if (caller.signal.aborted || res.destroyed) return;
        if ((error as Error).name !== "AbortError") throw error;
      } finally { res.off("close", cancel); }
    }
    if (res.destroyed) return;
    if (!target) {
      res.writeHead(503, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: { code: "runtime_error", message: "执行服务尚未接回，未转发这次工具请求。" } }));
      return;
    }
    runningTools++;
    try { await forwardMcp(target, req, res, body); }
    finally { runningTools--; }
  },
});
const manager = new CodexServerManager({
  dataDir: join(data, "codex"), cwd: data,
  get profiles() { return config.profiles; }, get providers() { return config.providers; },
  get env() { return config.env; },
  credentials: { read: (id) => config.secrets[id] ?? null },
  mcp: () => ({ url: front.url + "/mcp", token: mcpToken }),
  extraMcp: () => config.extra, baseEnv: () => config.baseEnv ?? {},
  network: () => config.network ?? { mode: "inherit", proxyUrl: "" },
});

function logRelay(message: string) {
  // Record Codex server exits and restarts into host.log with secrets redacted (2026-12-26).
  try { console.error(formatRelayLog(message, [token, mcpToken, ...Object.values(config.secrets)])); }
  catch { /* A log pipe from an earlier executable can already be gone. */ }
}

manager.on("down", ({ profileId, reason }) => {
  logRelay(`app-server down (${profileId}): ${reason}`);
});
manager.on("log", (message) => {
  logRelay(message);
});

manager.on("ready", (handle) => {
  const { profileId: profile, client, port, token, url } = handle;
  const current = ++generation;
  handles.set(profile, { handle, generation: current });
  const event = (rpc: RelayRpc) => journal.append({ type: "rpc", profile, generation: current, rpc });
  client.on("notification", event);
  client.on("request", event);
  client.once("close", () => {
    if (handles.get(profile)?.generation === current) handles.delete(profile);
    journal.append({ type: "closed", profile, generation: current });
    if (!owner) onDisconnect();
  });
  journal.append({ type: "ready", connection: { profileId: profile, port, token, url, generation: current } });
  if (journal.backpressured) client.pauseOutput(true);
});

async function forward(socket: WebSocket, input: Extract<ToDaemon, { rpc: RelayRpc }>) {
  const { rpc, profile, generation } = input;
  const entry = handles.get(profile);
  if (!entry || entry.generation !== generation) return;
  const client = entry.handle.client;
  if (rpc.id === undefined) {
    if (rpc.method) client.notify(rpc.method, rpc.params);
  } else if (!rpc.method) {
    if (rpc.error) client.respondError(rpc.id, rpc.error.code, rpc.error.message);
    else client.respond(rpc.id, rpc.result);
  } else {
    const reply: RelayRpc = { id: rpc.id };
    try {
      reply.result = await client.request(rpc.method as ClientMethod, rpc.params as never, { timeoutMs: rpc.timeoutMs });
    } catch (err) {
      reply.error = err instanceof RpcError ? { code: err.code, message: err.message.slice(rpc.method.length + 2), data: err.data }
        : { code: -32000, message: "Codex 连接已关闭。" };
    }
    // A caller may have timed out locally. Responses belong only to the attachment
    // issuing the RPC; an old numeric id must never answer a new Runtime's request.
    if (handles.get(profile) === entry && owner === socket && !checkpoint) journal.append({ type: "rpc", profile, generation, rpc: reply });
  }
}

function releaseFile() {
  try {
    if (JSON.parse(readFileSync(file, "utf8")).instance === instance) rmSync(file, { force: true });
  } catch { /* The endpoint may never have been published. */ }
}

async function stop() {
  stopping = true;
  try { await manager.stopAll(); }
  finally { releaseFile(); }
}

function idle() {
  return !checkpoint && !target && !runningTools && !available.listenerCount("online") &&
    !handles.size && !manager.hasServerResources() && journal.last === journal.through;
}

let orphan: NodeJS.Timeout | undefined;
function onDisconnect() {
  clearTimeout(orphan);
  if (stopping || checkpoint || owner) return;
  // A failed first start must not leave an unused process. Planned live handovers
  // retain the checkpoint even when the candidate fails before taking the lock.
  orphan = setTimeout(() => {
    if (owner || stopping || checkpoint) return;
    if (idle()) void stop().finally(() => process.exit(0));
    else onDisconnect();
  }, 60000);
}

async function run(socket: WebSocket, action: Command, reply: Receipt) {
  switch (action.type) {
    case "retireIdle":
      if (!idle()) { reply.busy = true; return; }
      await stop();
      reply.retired = true;
      return;
    case "open":
      reply.snapshot = checkpoint;
      reply.through = journal.through;
      // Unexpected owner loss has no trustworthy item/approval checkpoint. Give
      // the new Runtime the live connections and let it resubscribe normally.
      if (!checkpoint) reply.reconnect = connections();
      return;
    case "serve":
      if (target || !Number.isInteger(action.port) || action.port < 47900 || action.port > 47999) throw new Error("执行服务端口无效。");
      target = action.port;
      journal.attach((bytes) => socket.send(bytes));
      checkpoint = undefined;
      available.emit("online");
      return;
    case "pause":
      if (faulted || !target || runningTools || [...handles.values()].some(e => e.handle.client.pendingRequests)) {
        reply.busy = true;
        return;
      }
      target = undefined;
      journal.detach();
      reply.through = journal.last;
      return;
    case "park":
      if (faulted || target || runningTools || action.through !== journal.through || checkpoint ||
          [...handles.values()].some(e => e.handle.client.pendingRequests)) throw new Error("会话交接位置已经变化。");
      checkpoint = action.snapshot;
      return;
    case "ensure":
      if (!target) throw new Error("执行服务正在切换。");
      config = action.config;
      await manager.ensure(action.profile);
      return;
    case "stop":
      if (!target) throw new Error("执行服务正在切换。");
      await manager.stop(action.profile);
      return;
    case "stopAll":
      if (!target || checkpoint) throw new Error("会话正在交接，不能退出托管服务。");
      await stop();
  }
}

const http = createServer((_req, res) => res.writeHead(404).end());
// ws mirrors the HTTP server's errors. Let the port allocator finish its
// EADDRINUSE retries before installing that forwarder.
const port = await listenInStudioRange(http, "127.0.0.1", undefined, Number(process.env.AMO_STUDIO_PORT));
const ws = new WebSocketServer({ server: http, maxPayload: MAX_PACKET, perMessageDeflate: false });
ws.on("connection", (socket) => {
  socket.on("error", () => socket.terminate());
  if (owner || stopping) return socket.close(1013);
  const nonce = randomBytes(32).toString("hex");
  const timeout = setTimeout(() => socket.terminate(), 4000);
  socket.send(nonce);
  socket.once("message", (raw) => {
    clearTimeout(timeout);
    const [pid, salt, mac] = String(raw).split("/");
    let writer: string | undefined;
    try { writer = readFileSync(lock, "utf8").trim(); } catch { /* No Runtime owns the database. */ }
    if (owner || stopping || !mac || !salt || !pid || writer !== pid ||
        !matches(mac, proof(token, instance, "client", nonce + salt + pid))) return socket.terminate();
    clearTimeout(orphan);
    owner = socket;
    // A busy Runtime still owns the database and may be inside a tool call.
    // Report a missed heartbeat without giving a second writer permission to start.
    let missed = 0;
    const heartbeat = setInterval(() => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (++missed === 4) console.error("[AMO relay] Runtime heartbeat overdue; retaining the current owner.");
      socket.ping();
    }, 15000);
    heartbeat.unref();
    socket.on("pong", () => { missed = 0; });
    socket.send(proof(token, instance, "server", nonce + salt + pid));
    socket.on("close", () => {
      clearInterval(heartbeat);
      if (owner !== socket) return;
      owner = undefined;
      target = undefined;
      journal.detach();
      onDisconnect();
    });
    socket.on("message", (bytes) => {
      try {
        if (owner !== socket || stopping) return;
        const message = decode<ToDaemon>(bytes as Buffer);
        if ("ack" in message) return journal.acknowledge(message.ack);
        if ("rpc" in message) {
          // A notification already in transit when pause was sent may itself
          // require a response. Its RPC is valid until the actual checkpoint.
          if (checkpoint) return socket.terminate();
          void forward(socket, message).catch(error => fault("RPC forwarding failed", error));
          return;
        }
        const reply: Receipt = { id: message.id };
        void run(socket, message.command, reply).catch((err) => {
          reply.error = err instanceof Error ? err.message : "会话托管请求失败。";
        }).then(() => {
          // A slow ensure can settle while stopAll is still waiting for the last
          // process tree. Only the stop receipt may end the daemon.
          const exit = (message.command.type === "stopAll" || message.command.type === "retireIdle") && stopping;
          if (owner === socket) socket.send(encode(reply), () => { if (exit) process.exit(0); });
          else if (exit) process.exit(0);
        }).catch(error => { fault("control reply failed", error); socket.terminate(); });
      } catch { socket.terminate(); }
    });
  });
});
const endpoint: Endpoint = { pid: process.pid, instance, port, version: RELAY_VERSION };
writeFileSync(file + ".tmp", JSON.stringify(endpoint));
renameSync(file + ".tmp", file);
// Bootstrap failures must still fail launch. After publication, one uncaught
// callback must not end every native provider process on Windows.
process.on("uncaughtException", err => fault("uncaught exception", err));
process.on("unhandledRejection", err => fault("unhandled rejection", err));
onDisconnect();
process.send(endpoint);
process.disconnect();
