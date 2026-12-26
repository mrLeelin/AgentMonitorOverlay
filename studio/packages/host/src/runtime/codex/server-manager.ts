import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { timeSync } from "../../core/stalls.js";
import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect as tcpConnect, createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { codex, ModelProfile } from "@amo-studio/protocol";
import type { CredentialReader } from "../credentials.js";
import { withoutHostEnv } from "../agent-env.js";
import { lowerAgentPriority } from "../priority.js";
import { codexServerSpec, profileGone, type CodexProviderDef } from "../profiles.js";
import { resolveCodexCommandAsync, type CodexCommand } from "./command.js";
import { CodexRpcClient } from "./rpc-client.js";
import { prepareDxxCatalog } from "./dxx-catalog.js";
import { networkEnv } from "../network.js";

// One `codex app-server` per Codex profile (studio/spikes/RESULTS.md, sections c and d). Port and token persist in
// the data dir so a restarted server, or a restarted Host, comes back at the same address and attached TUIs reconnect.

export const CODEX_PORT_RANGE = [47910, 47949] as const;

interface PersistedServer {
  port: number;
  /** Process id of the server (or of its node launcher), used to stop a server adopted after a Host restart. */
  pid: number | null;
}

export interface CodexServerHandle {
  profileId: string;
  url: string;
  port: number;
  /** Capability token. Only ever passed to clients and, through an env var, to attached TUIs. */
  token: string;
  client: CodexRpcClient;
}

export interface CodexServerManagerEvents {
  /** A server is reachable again after a crash or restart; re-subscribe threads with the new client. */
  ready: [CodexServerHandle];
  /** A server went away; it will be restarted with backoff unless the manager is stopping. */
  down: [{ profileId: string; reason: string }];
  log: [string];
}

export interface CodexServerManagerOptions {
  dataDir: string;
  profiles: readonly ModelProfile[];
  credentials: CredentialReader;
  /** Working directory for app-server processes; threads set their own cwd. */
  cwd: string;
  /** Extra env for every server, e.g. CODEX_HOME for tests. */
  env?: Record<string, string>;
  providers?: Record<string, CodexProviderDef>;
  codexCommand?: CodexCommand;
  portRange?: readonly [number, number];
  /** Backoff after a crash: first delay and cap, in ms. */
  backoffMs?: { first: number; max: number };
  /** Where app-servers reach the AMO MCP; read when a server starts (the Host's address is known only later). */
  mcp?: () => { url: string; token: string } | null;
  /** MCP 设置 (2026-11-04): Studio's own servers that are on, read when a server starts (not passed to running ones). */
  extraMcp?: () => Record<string, import("@amo-studio/protocol").McpServerSpec>;
  /** Variables under everything else, read when a server starts: 命令行适配 (agent-env.ts). */
  baseEnv?: () => Record<string, string>;
  network?: () => import("@amo-studio/protocol").NetworkSettings;
}

interface Entry {
  profileId: string;
  port: number;
  token: string;
  child: ChildProcess | null;
  pid: number | null;
  handle: CodexServerHandle | null;
  starting: Promise<CodexServerHandle> | null;
  startAbort: AbortController | null;
  failures: number;
  restartTimer: NodeJS.Timeout | null;
  healthyTimer: NodeJS.Timeout | null;
  /** Tail of the current process's stderr, for error messages. */
  stderr: string;
}

class CodexSpawnError extends Error {
  constructor(command: string, cwd: string, error: NodeJS.ErrnoException) {
    const printable = (value: string) => value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "�").slice(0, 1024);
    const code = error.code && /^[A-Z0-9_]+$/.test(error.code) ? ` (${error.code})` : "";
    const reason = error.code === "ENOENT" ? `找不到可执行文件，或启动目录「${printable(cwd)}」不存在。`
      : error.code === "EACCES" || error.code === "EPERM" ? "系统拒绝执行。" : "系统未能创建进程。";
    super(`无法启动 Codex 程序「${printable(command)}」${code}。${reason}`, { cause: error });
  }
}

export class CodexServerManager extends EventEmitter<CodexServerManagerEvents> {
  private readonly entries = new Map<string, Entry>();
  private readonly readyChildren = new WeakSet<ChildProcess>();
  private readonly stateFile: string;
  private readonly tokenDir: string;
  private stopping = false;
  private closing = false;

  constructor(private readonly options: CodexServerManagerOptions) {
    super();
    mkdirSync(options.dataDir, { recursive: true });
    this.stateFile = join(options.dataDir, "codex-servers.json");
    this.tokenDir = join(options.dataDir, "codex-tokens");
    mkdirSync(this.tokenDir, { recursive: true });
  }

  /** Returns a connected handle for the profile, adopting a still-running server from a previous Host if possible. */
  ensure(profileId: string): Promise<CodexServerHandle> {
    if (this.closing) {
      const active = this.handle(profileId);
      return active ? Promise.resolve(active) : Promise.reject(new Error("工作台正在关闭，已取消启动 Codex。"));
    }
    this.stopping = false;
    const entry = this.entry(profileId);
    if (entry.handle?.client.isOpen) return Promise.resolve(entry.handle);
    if (!entry.starting) {
      const abort = new AbortController();
      entry.startAbort = abort;
      entry.starting = this.start(entry, abort.signal).finally(() => {
        entry.starting = null;
        entry.startAbort = null;
      });
    }
    return entry.starting;
  }

  handle(profileId: string): CodexServerHandle | null {
    const h = this.entries.get(profileId)?.handle;
    return h?.client.isOpen ? h : null;
  }

  /** A gap between socket connections does not imply that the native process has exited. */
  hasServerResources(): boolean {
    return [...this.entries.values()].some(e => e.starting || e.restartTimer || e.child || e.pid || e.handle);
  }

  /** Stops one server and forgets its pid; port and token are kept for the next start. */
  async stop(profileId: string): Promise<void> {
    // The relay receives its channel catalog only on ensure. Applying network settings can
    // reach it earlier. Do not register an unused profile or create a token just to stop it.
    const known = this.entries.get(profileId);
    if (!known && !this.readState()[profileId]?.pid) return;
    const entry = known ?? this.entry(profileId);
    entry.startAbort?.abort();
    this.clearTimers(entry);
    const handle = entry.handle;
    entry.handle = null;
    handle?.client.close();
    const child = entry.child;
    entry.child = null;
    if (child) await killTree(child, null);
    else if (entry.pid) await stopOwnedServer(entry.pid, this.tokenFile(entry.profileId));
    await entry.starting?.catch(() => undefined);
    entry.pid = null;
    // The launcher may exit before codex.exe releases the socket; wait until nothing listens any more.
    await waitPortClosed(entry.port, 5000);
    this.persist();
  }

  /** Studio's MCP servers for a new server; a broken list must not keep Codex from starting. */
  private extraMcp(): Record<string, import("@amo-studio/protocol").McpServerSpec> {
    try {
      return this.options.extraMcp?.() ?? {};
    } catch {
      return {};
    }
  }

  /** Only a final Host shutdown closes admission. A profile restart can still reuse the manager. */
  cancelStarts(): void {
    this.closing = this.stopping = true;
    for (const entry of this.entries.values()) {
      this.clearTimers(entry);
      entry.startAbort?.abort();
    }
  }

  async stopAll(): Promise<void> {
    this.stopping = true;
    await Promise.all([...this.entries.keys()].map((id) => this.stop(id)));
  }

  /**
   * Closes connections but leaves server processes running, so the next Host can adopt them and sessions survive.
   * Servers this Host spawned stay alive only if the platform does not kill children with the parent.
   */
  detachAll(): void {
    this.stopping = true;
    for (const entry of this.entries.values()) {
      entry.startAbort?.abort();
      this.clearTimers(entry);
      entry.handle?.client.close();
      entry.handle = null;
      entry.child?.removeAllListeners("exit");
      entry.child?.unref();
    }
    this.persist();
  }

  /** Simulates a crash in tests: kills the process without going through `stop`. */
  killForTest(profileId: string): void {
    const entry = this.entries.get(profileId);
    if (entry?.child?.pid) killTreeSync(entry.child.pid);
  }

  private entry(profileId: string): Entry {
    let entry = this.entries.get(profileId);
    if (entry) return entry;
    const profile = this.options.profiles.find((p) => p.id === profileId);
    if (!profile) throw profileGone(profileId);
    if (profile.runtime !== "codex") throw new Error(`unknown Codex profile ${profileId}`);
    const saved = this.readState()[profileId];
    entry = {
      profileId,
      port: saved?.port ?? 0,
      token: this.loadToken(profileId),
      child: null,
      pid: saved?.pid ?? null,
      handle: null,
      starting: null,
      startAbort: null,
      failures: 0,
      restartTimer: null,
      healthyTimer: null,
      stderr: "",
    };
    this.entries.set(profileId, entry);
    return entry;
  }

  private async start(entry: Entry, signal: AbortSignal): Promise<CodexServerHandle> {
    // A server left running by a previous Host keeps its sessions alive; reuse it when it answers on our token.
    if (entry.port && !entry.child) {
      const adopted = await this.connect(entry, 1500, signal, false).catch(() => null);
      if (adopted) {
        if (await this.adoptedMcpHealthy(adopted, entry.profileId)) {
          this.emit("log", `adopted running app-server for ${entry.profileId} on port ${entry.port}`);
          this.emit("ready", adopted);
          return adopted;
        }
        entry.handle = null;
        this.clearTimers(entry);
        adopted.client.close();
      }
      signal.throwIfAborted();
      // Only kill a leftover pid when its command line proves it is our server (pids get reused).
      if (entry.pid) await stopOwnedServer(entry.pid, this.tokenFile(entry.profileId), signal);
      entry.pid = null;
    }
    for (let attempt = 1; ; attempt++) {
      // Keep the address when we can: attached TUIs reconnect to it. A killed server's socket can take a moment to be
      // released (seen under load), so wait briefly for it before moving to another port.
      signal.throwIfAborted();
      if (!entry.child) {
        if (!entry.port || !(await portFreeWithin(entry.port, attempt === 1 ? PORT_RELEASE_WAIT_MS : 0))) entry.port = await this.pickPort(entry.profileId);
        signal.throwIfAborted();
        await this.spawnServer(entry, signal);
        this.persist();
      }
      const child = entry.child;
      try {
        return await this.waitReady(entry, child, signal);
      } catch (err) {
        signal.throwIfAborted();
        // An early exit is usually a socket still held by the previous process; retry a few times.
        if (child && entry.child === child) {
          await killTree(child, null);
          throw err;
        }
        if (attempt >= 3) throw err;
        this.emit("log", `app-server for ${entry.profileId} exited during startup, retrying (${attempt})`);
        await delay(1000 * attempt, undefined, { signal });
      }
    }
  }

  /** Verifies an adopted app-server still points at this Host's AMO MCP; idle stale servers are replaced cleanly. */
  private async adoptedMcpHealthy(adopted: CodexServerHandle, profileId: string): Promise<boolean> {
    const expected = this.options.mcp?.();
    if (!expected) return true;
    const read = await adopted.client.request("config/read", { includeLayers: false }, { timeoutMs: 3000 }).catch(() => null) as codex.v2.ConfigReadResponse | null;
    const servers = read?.config && typeof read.config === "object" ? (read.config as { mcp_servers?: unknown }).mcp_servers : undefined;
    const amo = servers && typeof servers === "object" && !Array.isArray(servers) ? (servers as Record<string, unknown>).amo : undefined;
    const url = amo && typeof amo === "object" && !Array.isArray(amo) ? (amo as { url?: unknown }).url : undefined;
    const enabled = amo && typeof amo === "object" && !Array.isArray(amo) ? (amo as { enabled?: unknown }).enabled : undefined;
    if (url === expected.url && enabled !== false) return true;
    const loaded = await adopted.client.request("thread/loaded/list", { limit: 1 }, { timeoutMs: 3000 }).catch(() => null);
    if (loaded && Array.isArray(loaded.data) && loaded.data.length === 0) {
      this.emit("log", `adopted app-server for ${profileId} has mismatched/missing AMO MCP (${String(url ?? "none")} != ${expected.url}); restarting idle server`);
      return false;
    }
    this.emit("log", `adopted app-server for ${profileId} has mismatched/missing AMO MCP (${String(url ?? "none")} != ${expected.url}) with active threads; keeping alive`);
    return true;
  }

  private async spawnServer(entry: Entry, signal: AbortSignal): Promise<void> {
    const profile = this.options.profiles.find((p) => p.id === entry.profileId)!;
    const spec = codexServerSpec(profile, this.options.profiles, this.options.credentials, { providers: this.options.providers, mcp: this.options.mcp?.() ?? null, extraMcp: this.extraMcp() });
    const cmd = this.options.codexCommand ?? await resolveCodexCommandAsync();
    signal.throwIfAborted();
    if (spec.useDxxCatalog || spec.codexOverrides?.length) {
      try {
        const catalog = await prepareDxxCatalog(cmd, this.options.dataDir, withoutWindowsApps({ ...withoutHostEnv(process.env), ...cmd.env, ...this.options.env }), signal, spec.codexOverrides, !!spec.useDxxCatalog);
        if (catalog) spec.configArgs.push("-c", `model_catalog_json=${JSON.stringify(catalog.replaceAll("\\", "/"))}`);
      } catch {
        // Older CLIs may not support debug models --bundled.
        signal.throwIfAborted();
        if (spec.codexOverrides?.length) throw new Error("无法生成自定义型号目录，请检查 Codex CLI 版本，或在渠道设置中移除自定义档位。");
        this.emit("log", "无法生成 Dxx 兼容模型目录，沿用 Codex 内置配置。");
      }
      signal.throwIfAborted();
    }
    const tokenFile = this.tokenFile(entry.profileId);
    const args = [...cmd.prefixArgs, "app-server", ...spec.configArgs, "--listen", `ws://127.0.0.1:${entry.port}`, "--ws-auth", "capability-token", "--ws-token-file", tokenFile];
    // Not the Host's own variables (agent-env.ts); cmd.env puts ELECTRON_RUN_AS_NODE back when codex.js needs it.
    const env = withoutWindowsApps(networkEnv(this.options.network?.() ?? { mode: "inherit", proxyUrl: "" }, { ...(this.options.baseEnv?.() ?? {}), ...withoutHostEnv(process.env), ...cmd.env, ...this.options.env, ...spec.env }));
    const cwd = this.options.cwd;
    let child: ChildProcess;
    try {
      child = timeSync("spawn codex", () => spawn(cmd.command, args, { cwd, env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true }));
    } catch (error) {
      throw new CodexSpawnError(cmd.command, cwd, error as NodeJS.ErrnoException);
    }
    // Node emits a failed spawn as 'error' without 'spawn' or 'exit'. Wait for that verdict before probing the socket.
    const spawned = once(child, "spawn");
    child.on("error", (error: NodeJS.ErrnoException) => {
      // Keep a listener for later process errors (for example a failed kill), even after startup has settled.
      if (child.pid) this.emit("log", `app-server process error for ${entry.profileId}: ${error.code ?? error.name}`);
    });
    entry.stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      if (entry.child === child) entry.stderr = (entry.stderr + d.toString()).slice(-4000);
    });
    entry.child = child;
    entry.pid = child.pid ?? null;
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (entry.child !== child) return;
      entry.child = null;
      entry.pid = null;
      const handle = entry.handle;
      entry.handle = null;
      handle?.client.close();
      this.clearTimers(entry);
      this.persist();
      if (this.stopping || !this.readyChildren.has(child)) return;
      const status = signal ? `code ${code} (${signal})` : `code ${code}`;
      this.emit("down", { profileId: entry.profileId, reason: `exited with ${status}: ${entry.stderr.slice(-300)}` });
      this.scheduleRestart(entry);
    };
    child.once("exit", onExit);
    try {
      await spawned;
    } catch (error) {
      child.off("exit", onExit);
      if (entry.child === child) {
        entry.child = null;
        entry.pid = null;
        // Keep the launch error even if saving the now idle process state fails.
        try { this.persist(); } catch { /* the persisted pid cannot refer to this failed spawn */ }
      }
      throw new CodexSpawnError(cmd.command, cwd, error as NodeJS.ErrnoException);
    }
    lowerAgentPriority(child.pid);
  }

  private async waitReady(entry: Entry, child: ChildProcess | null, signal: AbortSignal): Promise<CodexServerHandle> {
    const exit = new AbortController();
    const exited = () => exit.abort(new Error(`app-server for ${entry.profileId} exited during startup: ${entry.stderr.slice(-600)}`));
    if (!child || entry.child !== child) exited();
    else child.once("exit", exited);
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), 30_000);
    const waiting = AbortSignal.any([signal, exit.signal, timeout.signal]);
    let lastError: unknown = new Error("connection or initialization timed out");
    try {
      while (!waiting.aborted) {
        try {
          return await this.connect(entry, 2000, waiting);
        } catch (err) {
          if (waiting.aborted) break;
          lastError = err;
          await delay(300, undefined, { signal: waiting });
        }
      }
    } catch (error) {
      if (!waiting.aborted) throw error;
    } finally {
      clearTimeout(timer);
      child?.off("exit", exited);
    }
    signal.throwIfAborted();
    exit.signal.throwIfAborted();
    throw new Error(`app-server for ${entry.profileId} did not become ready: ${String(lastError)}`);
  }

  private async connect(entry: Entry, timeoutMs: number, signal: AbortSignal, emitReady = true): Promise<CodexServerHandle> {
    const url = `ws://127.0.0.1:${entry.port}`;
    const client = await CodexRpcClient.connect({ url, token: entry.token, connectTimeoutMs: timeoutMs, signal });
    if (signal.aborted) {
      client.close();
      signal.throwIfAborted();
    }
    const handle: CodexServerHandle = { profileId: entry.profileId, url, port: entry.port, token: entry.token, client };
    entry.handle = handle;
    if (entry.child) this.readyChildren.add(entry.child);
    client.once("close", () => {
      if (entry.handle !== handle) return;
      entry.handle = null;
      // An adopted server has no child to report its exit; treat a dropped connection as going down.
      if (!entry.child && !this.stopping) {
        this.emit("down", { profileId: entry.profileId, reason: "connection lost" });
        this.scheduleRestart(entry);
      }
    });
    if (entry.healthyTimer) clearTimeout(entry.healthyTimer);
    entry.healthyTimer = setTimeout(() => {
      entry.failures = 0;
    }, 60_000);
    entry.healthyTimer.unref();
    if (emitReady) this.emit("ready", handle);
    return handle;
  }

  private scheduleRestart(entry: Entry): void {
    if (entry.restartTimer || this.stopping) return;
    const { first, max } = this.options.backoffMs ?? { first: 1000, max: 30_000 };
    const delay = Math.min(max, first * 2 ** entry.failures);
    entry.failures += 1;
    this.emit("log", `restarting app-server for ${entry.profileId} in ${delay} ms`);
    entry.restartTimer = setTimeout(() => {
      entry.restartTimer = null;
      this.ensure(entry.profileId).catch((err: unknown) => {
        this.emit("log", `restart failed for ${entry.profileId}: ${String(err)}`);
        if (!(err instanceof CodexSpawnError) && !(err instanceof Error && err.name === "AbortError")) this.scheduleRestart(entry);
      });
    }, delay);
  }

  private clearTimers(entry: Entry): void {
    if (entry.restartTimer) clearTimeout(entry.restartTimer);
    if (entry.healthyTimer) clearTimeout(entry.healthyTimer);
    entry.restartTimer = null;
    entry.healthyTimer = null;
  }

  private async pickPort(profileId: string): Promise<number> {
    const [lo, hi] = this.options.portRange ?? CODEX_PORT_RANGE;
    const taken = new Set([...this.entries.values()].filter((e) => e.profileId !== profileId).map((e) => e.port));
    // From a random place in the range: Hosts starting together (parallel e2e runs) all took the lowest free port, and
    // all but one of their servers exited with "address in use" (os error 10048).
    const size = hi - lo + 1;
    const from = Math.floor(Math.random() * size);
    for (let i = 0; i < size; i++) {
      const port = lo + ((from + i) % size);
      if (!taken.has(port) && (await portFree(port))) return port;
    }
    throw new Error(`no free port in ${lo}-${hi}`);
  }

  private tokenFile(profileId: string): string {
    return join(this.tokenDir, `${profileId}.token`);
  }

  private loadToken(profileId: string): string {
    const file = this.tokenFile(profileId);
    if (existsSync(file)) {
      const token = readFileSync(file, "utf8").trim();
      if (token) return token;
    }
    const token = randomBytes(32).toString("hex");
    writeFileSync(file, token, { mode: 0o600 });
    return token;
  }

  private readState(): Record<string, PersistedServer> {
    try {
      return JSON.parse(readFileSync(this.stateFile, "utf8")) as Record<string, PersistedServer>;
    } catch {
      return {};
    }
  }

  private persist(): void {
    const state = this.readState();
    for (const e of this.entries.values()) state[e.profileId] = { port: e.port, pid: e.pid };
    const tmp = `${this.stateFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    renameSync(tmp, this.stateFile);
  }

  /** Removes stored token and port, e.g. when a profile is deleted. */
  forget(profileId: string): void {
    rmSync(this.tokenFile(profileId), { force: true });
    const state = this.readState();
    delete state[profileId];
    writeFileSync(this.stateFile, JSON.stringify(state, null, 2));
    this.entries.delete(profileId);
  }
}

/** Check ownership asynchronously before stopping a leftover server. */
async function stopOwnedServer(pid: number, tokenFile: string, signal?: AbortSignal): Promise<void> {
  if (process.platform !== "win32") return;
  try {
    // On stdin, not as an encoded command (10-28: an antivirus took encoded PowerShell in Studio for a trojan). UTF-8 out,
    // so a token file under a folder with a Chinese name still matches.
    const script = `[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); (Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine\n`;
    const commandLine = await new Promise<string>((resolve) => {
      const child = execFile("powershell", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "-"], { encoding: "utf8", windowsHide: true, timeout: 10000, signal },
        (error, stdout) => resolve(error ? "" : stdout));
      child.stdin?.on("error", () => resolve(""));
      child.stdin?.end(script);
    });
    if (!signal?.aborted && commandLine.includes("app-server") && commandLine.toLowerCase().includes(tokenFile.toLowerCase())) await killTree(null, pid);
  } catch {
    // An unverifiable PID must never be killed.
  }
}

/** Resolves once connecting to the port is refused (or the timeout passes). */
async function waitPortClosed(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = tcpConnect({ port, host: "127.0.0.1" });
      socket.once("connect", () => (socket.destroy(), resolve(true)));
      socket.once("error", () => resolve(false));
    });
    if (!open) return;
    await new Promise((r) => setTimeout(r, 100));
  }
}

const PORT_RELEASE_WAIT_MS = 3000;

async function portFreeWithin(port: number, waitMs: number): Promise<boolean> {
  const until = Date.now() + waitMs;
  for (;;) {
    if (await portFree(port)) return true;
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

function killTreeSync(pid: number): void {
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    else process.kill(pid, "SIGTERM");
  } catch {
    // already gone
  }
}

async function killTree(child: ChildProcess | null, pid: number | null): Promise<void> {
  const target = child?.pid ?? pid;
  if (!target) return;
  if (child && (child.exitCode !== null || child.signalCode !== null)) return;
  if (process.platform === "win32") {
    await new Promise<void>(resolve => execFile("taskkill", ["/pid", String(target), "/T", "/F"], { windowsHide: true, timeout: 10000 }, () => resolve()));
  } else killTreeSync(target);
  if (child && (child.exitCode !== null || child.signalCode !== null)) return;
  if (!child) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      child.off("exit", done);
      resolve();
    };
    const timer = setTimeout(done, 5000);
    child.once("exit", done);
  });
}

/**
 * The app-server's PATH without WindowsApps. Codex prefers `pwsh` from there (the Store PowerShell 7, an app execution
 * alias), which cannot start inside Codex's Windows sandbox ("CreateProcessAsUserW failed: 5"); without it Codex uses
 * Windows PowerShell 5 and sandboxed commands run (spikes/RESULTS.md s9-06). Agent commands then do not see the Store
 * aliases (pwsh, python3, winget) either.
 */
export function withoutWindowsApps(env: NodeJS.ProcessEnv, platform = process.platform): NodeJS.ProcessEnv {
  if (platform !== "win32") return env;
  const out: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(out)) {
    if (key.toLowerCase() !== "path" || !out[key]) continue;
    out[key] = out[key]!.split(";").filter((dir) => dir && !/\\WindowsApps(\\|$)/i.test(dir)).join(";");
  }
  return out;
}
