import { createHash } from "node:crypto";
import { MIGRATIONS } from "./store/migrations.js";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOST_DEFAULT_PORT, inTurn, isLocalRuntime, type LocalRuntime, type ModelProfile } from "@amo-studio/protocol";
import { startHostServer, type HostServer, type HostServerOptions } from "./http/server.js";
import { startResidentServer, type ResidentServer } from "./http/resident.js";
import { HOST_BRIDGE_VERSION } from "./http/runtime-bridge.js";
import type { BusinessBuild } from "./restart-signature.js";
import { CodexRuntime, type CodexServers } from "./runtime/codex/codex-runtime.js";
import { BUILTIN_CLAUDE_PROVIDERS, type ClaudeProviderDef } from "./runtime/claude/claude-env.js";
import { ClaudeRuntime } from "./runtime/claude/claude-runtime.js";
import { ClaudeAccounts } from "./runtime/claude/accounts.js";
import { CLAUDE_CODE_MISSING, findClaudeCode } from "./runtime/claude/executable.js";
import { DshRuntime } from "./runtime/dsh/dsh-runtime.js";
import { DeepSeekRuntime, type DeepSeekOptions } from "./runtime/deepseek/deepseek-runtime.js";
import type { FolderAccess } from "./runtime/dsh/folder-access.js";
import { dshUnavailable } from "./runtime/dsh/install.js";
import { PiRuntime, piUnavailable, type PiOptions } from "./runtime/pi/pi-runtime.js";
import { AntigravityRuntime, agyUnavailable, type AntigravityOptions } from "./runtime/antigravity/antigravity-runtime.js";
import { localClaudeHome as localClaudeHomeOf } from "./runtime/claude/claude-login.js";
import { RuntimeRouter, type SessionRuntimeApi } from "./runtime/runtime.js";
import { personClaudeConfig } from "./features/mcp/local.js";
import type { McpLaunch } from "./runtime/mcp-launch.js";
import type { McpServerSpec } from "@amo-studio/protocol";
import { amoInstructions, amoToolsFor } from "./mcp/tools.js";
import { shellHelpEnv } from "./runtime/agent-env.js";
import { readNetwork } from "./runtime/network.js";
import { recordRole, roleCard, roleCardDelivery, roleCardFor } from "./features/guide/role.js";
import { McpIdentities } from "./mcp/identity.js";
import { CodexServerManager, type CodexServerManagerOptions } from "./runtime/codex/server-manager.js";
import { SessionRelay } from "./relay/client.js";
import { RELAY_VERSION } from "./relay/wire.js";
import { isRemoteCopy, sessionMoving } from "./core/shared.js";
import { WindowsCredentialReader, type CredentialReader } from "./runtime/credentials.js";
import { BUILTIN_BALANCES, BUILTIN_PROFILES, CODEX_PROVIDERS, type CodexProviderDef } from "./runtime/profiles.js";
import { ChannelRegistry } from "./runtime/channels.js";
import { HostService } from "./service.js";
import { Store } from "./store/store.js";
import { WindowsTerminalLauncher, type TerminalLauncher } from "./terminal/launcher.js";

import { acquireLock, EVENTS_KEPT, hostPaths, loadOrCreateToken, pidAlive, writeHostInfo, type HostInfo } from "./host-files.js";
export { HostAlreadyRunningError, hostPaths, readHostInfo, type HostInfo } from "./host-files.js";

export interface StartHostOptions {
  teamPlatform?: boolean;
  unity?: boolean;
  businessBuild?: BusinessBuild;
  /** The Studio executable owns a resident Runtime. Embedded Reviewer and library users stay inline. */
  separateHost?: boolean;
  restartSignature?: string;
  dataDir: string;
  port?: number;
  uiDir?: string;
  allowedOrigins?: readonly string[];
  profiles?: readonly ModelProfile[];
  credentials?: CredentialReader;
  /** Extra env for app-servers (tests: CODEX_HOME). */
  codexEnv?: Record<string, string>;
  providers?: Record<string, CodexProviderDef>;
  /** Tests: replace the real app-server manager. */
  servers?: CodexServers & { stopAll?: () => Promise<void>; detachAll?: () => void };
  launcher?: TerminalLauncher;
  /** Anthropic-compatible endpoints for Claude profiles (default: GLM). Tests point one at the mock. */
  claudeProviders?: Record<string, ClaudeProviderDef>;
  /** Variables Claude processes start from (default: process.env). */
  claudeBaseEnv?: NodeJS.ProcessEnv;
  /** The person's Claude Code config dir for the local login (default: their CLAUDE_CONFIG_DIR or ~/.claude). */
  localClaudeHome?: string;
  /** MCP 设置: the Claude Code config file whose MCP servers count as the person's (tests: a file of their own). */
  claudeConfigFile?: string;
  /** Where added Claude accounts' dirs go (default ~/.claude-accounts; tests their own folder). */
  claudeAccountsDir?: string;
  /** Tests: the ACP agent DSH sessions run (a fake one) instead of the DSH clone set in 设置 → 模型. */
  dshAgent?: { command: string; args: readonly string[] };
  /** Tests: HTTP model transport; production uses the official DeepSeek endpoint. */
  deepseekClient?: DeepSeekOptions["client"];
  /** Variables DSH processes start from (default: process.env). */
  dshEnv?: NodeJS.ProcessEnv;
  /** Tests: replace Pi's RPC command and environment; regular sessions use the person's local Pi installation. */
  pi?: Omit<PiOptions, "dir">;
  /** Tests: replace Antigravity's ACP command and environment; regular sessions use the local `agy` CLI. */
  antigravity?: Omit<AntigravityOptions, "store" | "profiles" | "dir">;
  /** Tests: what reads and fixes a DSH session's folder permissions (folder-access.ts); null for none. */
  dshFolderAccess?: FolderAccess | null;
  /** Tests: the wait between a set-up folder's scans after write turns. */
  dshFolderScanMs?: number;
  /** Tests: how long a turn DSH runs by itself waits after its last reply, and after anything else, to end. */
  dshAutoQuietMs?: number;
  /** Tests: how long 停止 waits on a runtime before Studio stops waiting (default STOP_GRACE_MS; Codex and DSH). */
  stopGraceMs?: number;
  dshAutoStallMs?: number;
  /** Studio's version, for /api/health (bin.ts: AMO_STUDIO_VERSION from the shell, else "dev"). */
  version?: string;
  /**
   * After POST /api/shutdown has stopped this Host (2026-10-29): bin.ts ends the process. The route is there either way;
   * without this the Host only stops (tests).
   */
  exit?: () => void;
}

export interface RunningHost {
  info: HostInfo;
  token: string;
  service: HostService;
  /** `keepServers`: leave app-servers running so a restarted Host can adopt them (sessions keep going). */
  shutdown(options?: { keepServers?: boolean }): Promise<void>;
}

export async function startHost(options: StartHostOptions): Promise<RunningHost> {
  mkdirSync(options.dataDir, { recursive: true });
  const paths = hostPaths(options.dataDir);
  const release = acquireLock(options.dataDir);
  let store: Store | undefined;
  let pruning: NodeJS.Timeout | undefined;
  let http: HostServer | undefined;
  let manager: CodexServerManager | SessionRelay | undefined;
  // Register ownership at construction time, including adapters created before a later factory fails.
  // Codex stays under the separate server/relay ownership rules below.
  const adapters: Array<{ closeAll(): Promise<void> }> = [];
  function own<T extends SessionRuntimeApi & { closeAll(): Promise<void> }>(adapter: T): T {
    adapters.push(adapter);
    return adapter;
  }
  let started: HostService | undefined;
  let observers: CodexRuntime | RuntimeRouter | undefined;
  let published = false;
  let delayedStats: NodeJS.Timeout | undefined;
  let stopped = false;
  let closing: Promise<void> | undefined;

  async function close(failedStart: boolean, keepServers: boolean) {
    stopped = true;
    clearInterval(pruning);
    clearTimeout(delayedStats);
    // Stop producers before the first await, including failures after HTTP bind and before startup returns.
    const errors: unknown[] = [];
    const stop = (work: () => void) => { try { work(); } catch (error) { errors.push(error); } };
    // A failed serve can leave startup jobs waiting for the relay to come online.
    // End the attachment before draining them, without stopping any existing servers.
    const failedRelay = failedStart && manager instanceof SessionRelay ? manager : undefined;
    const ending = started?.stopWorkflows();
    if (failedRelay) stop(() => failedRelay.disconnect());
    const drain = async (work: () => void | Promise<void> | undefined) => {
      try { await work(); } catch (error) { errors.push(error); }
    };
    await Promise.all([drain(() => ending), drain(() => http?.close())]);
    if (!started) await drain(() => observers?.detachObservers());
    for (const adapter of adapters) await drain(() => adapter.closeAll());
    await drain(() => {
      // A failed attachment must not terminate an existing relay or take ownership of injected servers.
      if (failedRelay) return;
      const servers = manager ?? (failedStart ? undefined : options.servers);
      if (keepServers) return servers?.detachAll?.();
      return servers?.stopAll?.();
    });
    stop(() => store?.close());
    if (published) stop(() => rmSync(paths.info, { force: true }));
    stop(release);
    if (errors.length) throw new AggregateError(errors, "Host 退出时部分资源未能正常关闭。");
  }

  try {
    // An earlier Host's 「asked to stop」 mark: this one has not been asked.
    rmSync(paths.exit, { force: true });
    const token = loadOrCreateToken(paths.token);
    // Agents get a token that opens the read-only MCP only, never the writable REST API.
    const mcpToken = loadOrCreateToken(paths.mcpToken);
    let mcp: { url: string; token: string } | null = null;
    /** The RunningHost returned below, for POST /api/shutdown (the server is made before it). */
    let self: RunningHost | null = null;
    store = new Store(paths.db);
    const liveKv = store;
    // The event log only serves windows catching up: its newest part is kept, now and every hour (2026-10-20).
    store.pruneEvents(EVENTS_KEPT);
    const pruneStore = store;
    pruning = setInterval(() => pruneStore.pruneEvents(EVENTS_KEPT), 60 * 60_000);
    pruning.unref();
    // One reader for everything, so a token saved in 设置 is what the next Claude session reads.
    const credentials = options.credentials ?? new WindowsCredentialReader();
    // All saved keys in one run that does not hold up the event loop, before anything reads one.
    if (credentials instanceof WindowsCredentialReader) await credentials.preload();
    // The built-in profiles plus the person's own channels (设置 → 模型). The list and the provider tables are changed
    // in place when a channel is added or edited, so every runtime below sees it at once.
    // Probe on every refresh so a newly saved key or CLI can enable its channel immediately.
    const unavailable: Record<LocalRuntime, (profile: ModelProfile) => string | undefined> = {
      codex: () => undefined,
      claude: () => findClaudeCode() ? undefined : CLAUDE_CODE_MISSING,
      dsh: () => options.dshAgent ? undefined : dshUnavailable(liveKv) ?? undefined,
      deepseek: (p) => credentials.read(p.credentialId ?? "deepseek-v4") ? undefined : "请先保存 DeepSeek API Key",
      pi: () => options.pi?.command ? undefined : piUnavailable() ?? undefined,
      antigravity: () => options.antigravity?.agent ? undefined : agyUnavailable() ?? undefined,
    };
    const channels = new ChannelRegistry({
      kv: store,
      credentials,
      builtins: options.profiles ?? BUILTIN_PROFILES,
      codexProviders: { ...(options.providers ?? CODEX_PROVIDERS) },
      claudeProviders: { ...(options.claudeProviders ?? BUILTIN_CLAUDE_PROVIDERS) },
      dshProviders: {},
      ...(options.profiles ? {} : { builtinBalance: BUILTIN_BALANCES }),
      unavailable: (p) => isLocalRuntime(p.runtime) ? unavailable[p.runtime](p) : undefined,
    });
    const profiles = channels.profiles;
    const serverConfig: CodexServerManagerOptions = {
      dataDir: paths.codex,
      profiles,
      credentials,
      cwd: options.dataDir,
      ...(options.codexEnv ? { env: options.codexEnv } : {}),
      providers: channels.codexProviders,
      mcp: () => mcp,
      // MCP 设置: Studio's servers that are on, when a server starts (not passed to running ones).
      extraMcp: (): Record<string, McpServerSpec> => service.mcp.codexServers(),
      // 命令行适配 (设置 → 功能): a server started after the switch changes has it.
      baseEnv: () => shellHelpEnv(liveKv),
      network: () => readNetwork(liveKv),
    };
    const relay = !options.servers && options.separateHost && options.restartSignature
      ? await SessionRelay.open(serverConfig, token, options.port) : undefined;
    manager = options.servers ? undefined : relay ?? new CodexServerManager(serverConfig);
    const servers = options.servers ?? manager!;
    // Only app-servers Studio launches have the AMO MCP configured; threads then name their session to it.
    const identities = new McpIdentities(store);
    const codex = new CodexRuntime({
      kept: relay?.kept,
      store,
      servers,
      profiles,
      balanceFor: (profileId) => {
        if (!profiles.some((p) => p.id === profileId && p.balance)) return null;
        const ask = channels.balanceOf(profileId);
        return ask && { profileId, ...ask };
      },
      ...(options.stopGraceMs !== undefined ? { stopGraceMs: options.stopGraceMs } : {}),
      ...(manager ? { identities } : {}),
      roleInstructions: (draft): string | undefined => {
        try {
          // The AMO MCP server's own instructions say the rest.
          return roleCardFor(service, { ...draft, kind: "main", runtime: "codex" });
        } catch {
          return undefined;
        }
      },
      roleGiven: (sessionId): void => {
        try {
          recordRole(service, sessionId);
        } catch {
          // Its card is still what amo_whoami says.
        }
      },
    });
    observers = codex;
    // Managed Claude sessions keep their transcripts in Studio's own config dir, unless the person chose the local login
    // (设置 → 模型): then sessions started with it use their Claude Code login and ~/.claude.
    const localClaudeHome = options.localClaudeHome ?? localClaudeHomeOf(options.claudeBaseEnv ?? process.env);
    // Claude 多账号 (2026-11-03): the subscription's accounts, shared by the runtime (where sessions run) and 设置.
    const claudeAccounts = new ClaudeAccounts(store, {
      defaultDir: localClaudeHome,
      defaultExplicit: !!options.localClaudeHome || !!(options.claudeBaseEnv ?? process.env).CLAUDE_CONFIG_DIR?.trim(),
      ...(options.claudeAccountsDir ? { root: options.claudeAccountsDir } : {}),
      ...(options.claudeBaseEnv ? { baseEnv: options.claudeBaseEnv } : {}),
    });
    const local = {
      codex,
      claude: own(new ClaudeRuntime({
        teamPlatform: options.teamPlatform,
        store,
        profiles,
        providers: channels.claudeProviders,
        credentials,
        claudeHome: paths.claudeHome,
        ...(options.claudeBaseEnv ? { baseEnv: options.claudeBaseEnv } : {}),
        // Only an explicit dir is passed down: otherwise the CLI is left to find ~/.claude (and ~/.claude.json) itself.
        ...(options.localClaudeHome ? { localClaudeHome: options.localClaudeHome } : {}),
        accounts: claudeAccounts,
        mcp: { launch: (target, native): McpLaunch => service.mcp.launch(target, native), noteStatus: (sessionId, list): void => service.mcp.noteStatus(sessionId, list) },
        mcpTools: (sessionId): ReturnType<typeof amoToolsFor> => amoToolsFor(service, { sessionId }),
        roleInstructions: (sessionId): ReturnType<typeof roleCardDelivery> => roleCardDelivery(service, sessionId),
        amoInstructions: (): string => amoInstructions(service),
      })),
      dsh: own(new DshRuntime({
        store,
        profiles,
        credentials,
        providers: channels.dshProviders,
        dir: paths.dsh,
        mcp: () => mcp,
        mcpServers: { launch: (target, native): McpLaunch => service.mcp.launch(target, native) },
        identities,
        ...(options.dshAgent ? { agent: options.dshAgent } : {}),
        ...(options.dshEnv ? { env: options.dshEnv } : {}),
        ...(options.dshFolderAccess !== undefined ? { folderAccess: options.dshFolderAccess } : {}),
        ...(options.dshFolderScanMs !== undefined ? { folderScanEveryMs: options.dshFolderScanMs } : {}),
        ...(options.dshAutoQuietMs !== undefined ? { autoQuietMs: options.dshAutoQuietMs } : {}),
        ...(options.stopGraceMs !== undefined ? { stopGraceMs: options.stopGraceMs } : {}),
        ...(options.dshAutoStallMs !== undefined ? { autoStallMs: options.dshAutoStallMs } : {}),
      })),
      pi: own(new PiRuntime(store, profiles, {
        dir: join(options.dataDir, "pi"),
        mcp: () => mcp,
        identities,
        mcpServers: { launch: (target, native): McpLaunch => service.mcp.launch(target, native) },
        ...options.pi,
      })),
      antigravity: own(new AntigravityRuntime({
        store,
        profiles,
        dir: join(options.dataDir, "antigravity"),
        mcp: () => mcp,
        identities,
        mcpServers: { launch: (target, native): McpLaunch => service.mcp.launch(target, native) },
        leadMcpToolAllowed: (sessionId, name): boolean => amoToolsFor(service, { sessionId }).some((tool) => tool.name === name && (tool.readOnly || tool.autoApprove)),
        ...(options.stopGraceMs !== undefined ? { stopGraceMs: options.stopGraceMs } : {}),
        ...options.antigravity,
      })),
      deepseek: own(new DeepSeekRuntime(store, profiles, { credentials, ...(options.deepseekClient ? { client: options.deepseekClient } : {}), tools: (id): ReturnType<typeof amoToolsFor> => amoToolsFor(service, { sessionId: id }), instructions: (id): string => `${amoInstructions(service)}\n\n${roleCard(service, id)}`, skills: { ...(options.codexEnv?.CODEX_HOME ? { codexHome: options.codexEnv.CODEX_HOME } : {}), claudeHome: localClaudeHome } })),
    } satisfies Record<LocalRuntime, SessionRuntimeApi>;
    const { claude, dsh } = local;
    const runtime = new RuntimeRouter(store, profiles, local);
    observers = runtime;
    const liveStore = store;
    const service: HostService = new HostService(store, runtime, profiles, {
      deferWorkflows: true,
      unity: options.unity,
      teamPlatform: options.teamPlatform,
      launcher: options.launcher ?? new WindowsTerminalLauncher(),
      credentials,
      localClaudeHome,
      claudeConfigFile: options.claudeConfigFile ?? personClaudeConfig(localClaudeHome, !!options.localClaudeHome || !!(options.claudeBaseEnv ?? process.env).CLAUDE_CONFIG_DIR?.trim()),
      ...(options.codexEnv?.CODEX_HOME ? { codexHome: options.codexEnv.CODEX_HOME } : {}),
      claudeAccounts,
      channels,
      dsh,
      // A Codex channel's address or key is fixed when its app-server starts: restart it, unless a session on it is busy.
      restartProfileServer: async (profileId) => {
        if (!manager) return true;
        const busy = liveStore.listSessions().some((s) => s.profileId === profileId && (inTurn(s.status) || runtime.hasPendingDispatch(s.id) || runtime.hasBackgroundWork(s.id, s.runtime)));
        if (busy) return false;
        await manager.stop(profileId);
        codex.invalidateModelCache(profileId);
        return true;
      },
    });
    started = service;
    // The features' and the runtimes' lines (a 停止 that did not take, a message that failed or hung…) into host.log.
    service.on("log", (line) => console.log(line));
    relay?.on("log", (line) => service.log(line));
    const pendingMcpSecrets = service.mcp.migrateLegacySecrets();
    if (pendingMcpSecrets) console.warn(`有 ${pendingMcpSecrets} 个 MCP 的旧密钥未能迁移到 Windows 凭据管理器，请检查后重新保存。`);
    const serverOptions: HostServerOptions = {
      desktopDataDir: options.dataDir,
      businessBuild: options.businessBuild,
      service,
      token,
      mcpToken,
      mcpIdentities: identities,
      port: options.port ?? HOST_DEFAULT_PORT,
      ...(options.uiDir ? { uiDir: options.uiDir } : {}),
      ...(options.allowedOrigins ? { allowedOrigins: options.allowedOrigins } : {}),
      ...(options.version ? { version: options.version } : {}),
      // 完全退出 / 重启 Studio (2026-10-29): the mark first, so a shell that sees the Host go quiet knows it was asked to
      // stop (host-link.ts) and quits with it instead of starting it again; then the same shutdown as SIGTERM.
      park: relay && (async (request, fence) => {
        // A normal quit, an old launcher, and another process with only the MCP
        // token can never opt a live session into the transfer protocol.
        if (request.relay !== RELAY_VERSION || request.expectedRuntimePid !== process.pid || request.expectedPid !== self?.info.pid) return false;
        const reserved = () => {
          try {
            const next = JSON.parse(readFileSync(join(options.dataDir, "runtime-handover.json"), "utf8"));
            const lock = JSON.parse(readFileSync(join(options.dataDir, "restart.lock"), "utf8"));
            return next.pid === request.successorPid && next.coordinator === lock.pid && next.relay === RELAY_VERSION &&
              Number.isSafeInteger(next.pid) && next.pid > 0 && Number.isSafeInteger(lock.pid) && lock.pid > 0 && pidAlive(next.pid) && pidAlive(lock.pid);
          } catch { return false; }
        };
        return relay.park((handles) => {
          if (!reserved() || runtime.pendingStarts()) return;
          for (const s of liveStore.listSessions()) {
            if (isRemoteCopy(s)) continue;
            if (runtime.hasPendingDispatch(s.id)) return;
            if (!sessionMoving(s) && !runtime.hasBackgroundWork(s.id, s.runtime)) continue;
            if (s.runtime !== "codex" || !s.runtimeRef || !handles.has(s.profileId)) return;
          }
          return codex.checkpoint(handles);
        }, (held) => {
          if (!fence(held)) return false;
          runtime.setTransferring(held);
          return true;
        });
      }),
      onShutdown: (running, keepServers) => {
        console.log(keepServers ? "Transferring live sessions to the replacement Runtime." : `Asked to stop over HTTP${running ? ` (interrupting ${running} sessions at work)` : ""}`);
        try {
          writeFileSync(paths.exit, JSON.stringify({ pid: self?.info.pid ?? process.pid, runtimePid: self?.info.runtimePid, reason: "shutdown", at: new Date().toISOString() }));
        } catch (err) {
          console.error(`could not write ${paths.exit}:`, err);
        }
        void self
          ?.shutdown({ keepServers })
          .catch((err: unknown) => console.error("stopping the Host failed:", err))
          .finally(() => options.exit?.());
      },
    };
    let resident: ResidentServer | undefined;
    const publish = (pid: number, businessSignature = options.businessBuild?.signature) => {
      const next = { ...info, pid, businessSignature, startedAt: new Date().toISOString() };
      writeHostInfo(paths.info, next);
      published = true;
      Object.assign(info, next);
    };
    if (options.separateHost) resident = await startResidentServer(serverOptions, publish);
    http = resident ?? await startHostServer(serverOptions);
    mcp = { url: resident ? `http://127.0.0.1:${resident.runtimePort}/mcp` : `${http.url}/mcp`, token: mcpToken };
    // Restored inbox rows check their Gorilla connection before the first dispatch.
    service.connectPlatform();
    // Subscribe to completions before replay. SessionRelay.ensure waits for serve's
    // receipt so recovering Plane jobs cannot send to a partially attached daemon.
    service.startWorkflows();
    if (relay && resident) {
      await relay.serve(resident.runtimePort);
      codex.publishStreamingText();
    }
    if (service.hasTeamPlatform) void codex.reconnectPlaneWorktreeSessions(session => !service.platformUnavailable(session.taskId, session.id));
    // 值守 (2026-10-31): its clock runs in every Host; without items it does nothing.
    service.startBackground();
    const info: HostInfo = {
      ...(relay ? { relay: RELAY_VERSION, relayPid: relay.endpoint.pid } : {}),
      url: http.url, port: http.port, pid: resident?.hostPid ?? process.pid, startedAt: new Date().toISOString(),
      ...(options.restartSignature ? { restartSignature: options.restartSignature, launchPid: process.ppid } : {}),
      ...(resident ? {
        runtimePid: process.pid, runtimePort: resident.runtimePort, bridge: HOST_BRIDGE_VERSION, handover: 1,
        schema: store.schemaVersion(), migrations: createHash("sha256").update(JSON.stringify(MIGRATIONS)).digest("hex"),
      } : {}),
    };
    publish(info.pid);

    const finalClaude = claude;
    const finalDsh = dsh;
    // 2026-10-27: DSH turns that ended without their tokens and speed get them from DSH's logs, once the Host settled.
    delayedStats = setTimeout(() => {
      if (stopped) return;
      // DSH's stderr logs not written for a month, or empty since yesterday (2026-11-04).
      try {
        const n = finalDsh.pruneLogs();
        if (n) console.log(`DSH: removed ${n} old logs`);
      } catch (err) {
        console.log(`DSH log cleanup failed: ${String(err)}`);
      }
      void finalDsh
        .backfillStats()
        .then((n) => n && console.log(`DSH: filled in the tokens and speed of ${n} turns from DSH's logs`))
        .catch((err: unknown) => console.log(`DSH stats backfill failed: ${String(err)}`))
        // Claude subagents' tokens and speed from Claude Code's transcripts (2026-10-27), after DSH's.
        .then(() => (stopped ? 0 : finalClaude.backfillSubagentStats()))
        .then((n) => n && console.log(`Claude: filled in the tokens and speed of ${n} subagents from Claude Code's transcripts`))
        .catch((err: unknown) => console.log(`Claude subagent stats backfill failed: ${String(err)}`));
    }, 20_000).unref();
    self = {
      info,
      token,
      service,
      shutdown({ keepServers = false } = {}) {
        return closing ??= close(false, keepServers);
      },
    };
    service.startMaintenance();
    return self;
  } catch (err) {
    try { await (closing ??= close(true, false)); }
    catch (cleanup) { throw new AggregateError([err, cleanup], "Host 启动失败且清理未完成。", { cause: err }); }
    throw err;
  }
}
