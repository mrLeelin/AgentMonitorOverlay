import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { inTurn, type AccountUsage, type ApprovalDecision, type Attachment, type Id, type McpApply, type ModelOption, type ModelProfile, type ProfileChoices, type QuestionReply, type Session, type SessionOptions, type SlashCommand, type SlashCommandList, type SlashCommandResult, type UserDelivery, type Workspace } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";
import { MCP_SESSION_HEADER, type McpIdentities } from "../../mcp/identity.js";
import { DeliveryToolsError, requiredDeliveryTools, sameHttpMcpLaunch, verifyHttpDeliveryTools, type HttpMcpLaunch } from "../delivery-tools.js";
import { isManagedPeer } from "../../store/task-execution-permission.js";
import { captureExecution, nonCodexLimit } from "../non-codex-execution.js";
import { shellHelpEnv, withoutHostEnv } from "../agent-env.js";
import { agentNetworkEnv } from "../network.js";
import { AcpConnection, AcpError } from "../acp/connection.js";
import { ANTIGRAVITY_DEFAULT_PERMISSION, ANTIGRAVITY_PERMISSIONS, antigravityPermissionMode, type AntigravityPermissionMode } from "../choices.js";
import { tracksInboxTurn, withDelivery } from "../items.js";
import { acpServer, type McpSource } from "../mcp-launch.js";
import { currentMessagePurpose, isBotConversationInput, mergeMessagePurposes, queueMessagePurpose } from "../message-purpose.js";
import { RuntimeBase, STOP_GRACE_MS, type SendMode, type SendOptions, type SessionRuntimeApi } from "../runtime.js";
import { agyUnavailable, resolveAgyCommand, type AgyCommand } from "./launch.js";
import { antigravitySkillCommands } from "./skills.js";
import { AntigravityTranscript, type AgyAcpUpdate } from "./transcript.js";
import { AntigravityUsageError, fetchAntigravityUsage } from "./usage.js";

export { agyUnavailable } from "./launch.js";

export const AGY_CHOICES_KEY = "antigravity:choices";
const ACP_VERSION = 1;
const IDLE_MS = 20 * 60_000;
const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"] as const;
const LEAD_AGENT_NAME = "amo-read-only-lead";
const leadRuntimeKey = (sessionId: Id): string => `antigravity-lead-readonly:${sessionId}`;
const leadAgentKey = (sessionId: Id): string => `antigravity-lead-agent:${sessionId}`;
const LEAD_AGENT = `---
name: ${LEAD_AGENT_NAME}
description: Read-only AMO Studio coordinator.
mainAgent: true
subagent: false
tools: [read_file]
commandExecutionPolicy: "off"
inheritCustomizations: false
inheritMcp: true
---
Coordinate through the AMO Studio tools. Delegate implementation and file changes to execution tasks.
`;
const LEAD_SETTINGS = {
  agentMode: "plan",
  toolPermission: "request-review",
  allowNonWorkspaceAccess: false,
  permissions: {
    deny: ["command(*)", "unsandboxed(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "download_url(*)"],
    allow: ["mcp(amo/*)"],
  },
};

export interface AntigravityOptions {
  store: Store;
  profiles: readonly ModelProfile[];
  dir: string;
  mcp?: () => { url: string; token: string } | null;
  mcpServers?: McpSource;
  identities?: McpIdentities;
  leadMcpToolAllowed?: (sessionId: Id, name: string) => boolean;
  /** Tests: custom ACP executable instead of locating `agy` on this machine. */
  agent?: AgyCommand;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  idleMs?: number;
  stopGraceMs?: number;
  now?: () => Date;
}

interface ConfigValue {
  value: string;
  name: string;
  description?: string;
}

interface ConfigOption {
  id: string;
  name?: string;
  category?: string;
  currentValue?: string;
  options?: Array<ConfigValue | { group?: string; name?: string; options?: ConfigValue[] }>;
}

interface ModelsPayload {
  availableModels?: Array<{ modelId?: string; name?: string }>;
  currentModelId?: string;
}

interface CachedChoices {
  configOptions?: ConfigOption[];
  models?: ModelsPayload;
}

interface PermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

interface WaitingApproval {
  itemId: Id;
  options: PermissionOption[];
  resolve(result: unknown): void;
}

type ImageBlock = { type: "image"; data: string; mimeType: string };
type Queued = { itemId: Id; text: string; images: ImageBlock[]; skillReferences: string[]; stopVersion: number; beforeDispatch?: () => void; confirmedEarly?: readonly Id[] };

interface Live {
  conn: AcpConnection;
  acpId: string;
  transcript: AntigravityTranscript;
  permission: AntigravityPermissionMode | "read-only";
  readonly launchPermission: AntigravityPermissionMode | "read-only";
  acknowledge?: () => void;
  leadMcp: boolean;
  images: boolean;
  applied: { model?: string; effort?: string };
  mcpKey: string;
  amoMcp: HttpMcpLaunch | null;
  inflight: boolean;
  /** Counts the prompts of this process: 停止's timer belongs to the one that was stopped. */
  turnSeq: number;
  stopping: "user" | "send-now" | null;
  queue: Queued[];
  waiting: Map<string, WaitingApproval>;
  restartPending: boolean;
  idleTimer: NodeJS.Timeout | null;
}

const unsupported = (message: string) => Object.assign(new Error(message), { code: "bad_request" });

function flattenValues(list: ConfigOption["options"]): ConfigValue[] {
  if (!Array.isArray(list)) return [];
  const out: ConfigValue[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    if ("options" in item && Array.isArray(item.options)) {
      for (const nested of item.options) {
        if (nested && typeof nested.value === "string") out.push(nested);
      }
    } else if ("value" in item && typeof item.value === "string") {
      out.push(item as ConfigValue);
    }
  }
  return out;
}

/**
 * Turn Antigravity's ACP `configOptions` + `models` payload into Studio's `ModelOption[]`.
 * When `models.availableModels` lists suffixed slugs like `gemini-4-neon-high`, each model gets its exact supported
 * effort levels rather than assuming every model shares the global `thought_level` list.
 */
export function parseAntigravityModels(configOptions?: readonly ConfigOption[], modelsPayload?: ModelsPayload): ModelOption[] {
  const modelOpt = configOptions?.find((o) => o.category === "model" || o.id === "model");
  const thoughtOpt = configOptions?.find((o) => o.category === "thought_level" || o.id === "thought_level" || o.id === "reasoning_effort");
  const globalEfforts = flattenValues(thoughtOpt?.options).map((v) => v.value);
  const defaultThought = typeof thoughtOpt?.currentValue === "string" ? thoughtOpt.currentValue : undefined;
  const availableIds = new Set(
    (modelsPayload?.availableModels ?? []).map((m) => (typeof m.modelId === "string" ? m.modelId : "")).filter(Boolean),
  );
  const modelValues = flattenValues(modelOpt?.options);

  if (modelValues.length) {
    const currentModel = modelOpt?.currentValue;
    return modelValues.map((m) => {
      let efforts: string[] = globalEfforts;
      if (availableIds.size > 0) {
        const matched = EFFORT_ORDER.filter((level) => availableIds.has(`${m.value}-${level}`));
        const exact = availableIds.has(m.value);
        efforts = matched.length > 0 ? [...matched] : exact ? [] : globalEfforts;
      }
      const isDefault = m.value === currentModel;
      const defaultEffort = isDefault && defaultThought && efforts.includes(defaultThought) ? defaultThought : undefined;
      return {
        id: m.value,
        label: m.name || m.value,
        efforts,
        ...(isDefault ? { isDefault: true } : {}),
        ...(defaultEffort ? { defaultEffort } : {}),
      };
    });
  }

  // Fallback if an older/custom ACP server only returns `models.availableModels`.
  const fallback: ModelOption[] = [];
  for (const m of modelsPayload?.availableModels ?? []) {
    if (typeof m.modelId !== "string" || !m.modelId) continue;
    fallback.push({
      id: m.modelId,
      label: m.name || m.modelId,
      efforts: [],
      ...(m.modelId === modelsPayload?.currentModelId ? { isDefault: true } : {}),
    });
  }
  return fallback;
}

function imageBlocks(images: readonly Attachment[]): ImageBlock[] {
  return images.map((img) => ({
    type: "image",
    data: readFileSync(img.path).toString("base64"),
    mimeType: img.mime || "image/png",
  }));
}

function pickPermissionOption(options: readonly PermissionOption[], decision: ApprovalDecision): string {
  const allow = decision === "accept";
  const wantKinds = allow ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
  for (const kind of wantKinds) {
    const found = options.find((o) => o.kind === kind);
    if (found?.optionId) return found.optionId;
  }
  const byId = options.find((o) => (allow ? /allow|accept/i.test(o.optionId) : /reject|deny|decline/i.test(o.optionId)));
  return byId?.optionId ?? (allow ? "allow_once" : "reject_once");
}

/** Antigravity sessions running through `agy acp --process-per-session`. */
export abstract class AntigravityRuntime extends RuntimeBase implements SessionRuntimeApi {
  hasBackgroundWork(sessionId: Id): boolean {
    const live = this.live.get(sessionId);
    return this.starting.has(sessionId) || this.serials.has(sessionId) || !!(live?.inflight || live?.queue.length || live?.waiting.size);
  }

  private readonly live = new Map<Id, Live>();
  private readonly starting = new Map<Id, Promise<Live>>();
  private readonly serials = new Map<Id, Promise<unknown>>();
  private readonly stopVersions = new Map<Id, number>();
  private cachedChoices: CachedChoices | null = null;
  private probing: Promise<CachedChoices> | null = null;
  private readonly usageCache = new Map<Id, AccountUsage>();
  private readonly usageInflight = new Map<Id, Promise<AccountUsage>>();
  private readonly nativeCommands = new WeakMap<AcpConnection, SlashCommand[]>();
  private closing = false;

  constructor(private readonly options: AntigravityOptions) {
    super(options.store, "antigravity", options.now, options.profiles);
    for (const s of this.store.listSessions()) {
      if (s.runtime !== "antigravity" || !inTurn(s.status)) continue;
      this.settleLeftovers(s.id, { approvals: true, restart: true });
      this.setStatus(s.id, "interrupted");
    }
  }

  private profile(profileId: Id): ModelProfile {
    const p = this.options.profiles.find((x) => x.id === profileId && x.runtime === "antigravity");
    if (!p) throw Object.assign(new Error(`未知的 Antigravity 渠道：${profileId}`), { code: "not_found" });
    return p;
  }

  private checkAccess(taskId: Id | null, options: SessionOptions, purpose?: SendOptions["purpose"], startedBy?: Id): void {
    if (taskId && this.store.getTask(taskId)?.lead) {
      if (options.permission !== "read-only") throw unsupported("Antigravity 主控必须通过只读会话启动。");
      return;
    }
    const limit = nonCodexLimit(this.store, { taskId, options, startedBy });
    const readOnly = limit === "read-only" || this.sessionPolicy.isReadOnlyTask(this.store, taskId, "antigravity", options) || options.permission === "read-only";
    if (readOnly) throw unsupported("普通 Antigravity 会话不提供只读模式。");
    if (limit && limit !== "full") throw unsupported("普通 Antigravity 会话无法限制在工作目录内，请换用支持标准开发的渠道。");
    if (purpose === "inquiry") throw unsupported("Antigravity 首版暂不支持只读询问，请选择支持只读权限的模型或直接发送工作消息。");
  }

  private checkStopVersion(sessionId: Id, version: number): void {
    if ((this.stopVersions.get(sessionId) ?? 0) !== version) {
      throw Object.assign(new Error("会话已停止，本次发送已取消。"), { code: "conflict" });
    }
  }

  private serial<T>(sessionId: Id, fn: () => Promise<T>): Promise<T> {
    const prev = this.serials.get(sessionId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.serials.set(sessionId, next);
    void next.finally(() => { if (this.serials.get(sessionId) === next) this.serials.delete(sessionId); }).catch(() => undefined);
    return next;
  }

  private findBinary(): AgyCommand | null {
    if (this.options.agent) return this.options.agent;
    return resolveAgyCommand(this.options.env ?? process.env);
  }

  private resolveBinary(): AgyCommand {
    const found = this.findBinary();
    if (!found) throw unsupported(agyUnavailable(this.options.env ?? process.env) ?? "没有找到 Antigravity CLI（agy）。");
    return found;
  }

  private buildEnv(): NodeJS.ProcessEnv {
    const base = withoutHostEnv(this.options.env ?? process.env);
    return agentNetworkEnv(this.store, { ...base, ...shellHelpEnv(this.store) });
  }

  private mcpServersFor(token: string | undefined, extra: Record<string, unknown>[]): { list: Record<string, unknown>[]; amoMcp: HttpMcpLaunch | null } {
    const amo = this.options.mcp?.();
    const list: Record<string, unknown>[] = [];
    let amoMcp: HttpMcpLaunch | null = null;
    if (amo) {
      const headers = [{ name: "Authorization", value: `Bearer ${amo.token}` }];
      if (token) {
        headers.push({ name: MCP_SESSION_HEADER, value: token });
        amoMcp = { url: amo.url, token: amo.token, sessionToken: token };
      }
      list.push({ type: "http", name: "amo", url: amo.url, headers });
    }
    list.push(...extra);
    return { list, amoMcp };
  }

  private extraMcp(target: string | { workspaceId: string; mcp?: Record<string, boolean> }, cwd: string): { list: Record<string, unknown>[]; key: string } {
    if (!this.options.mcpServers) return { list: [], key: "" };
    const env = this.buildEnv();
    const launch = this.options.mcpServers.launch(target, false);
    const list = Object.entries(launch.explicit).map(([name, spec]) => acpServer(name, spec, env, cwd, "Antigravity"));
    return { list, key: JSON.stringify(list) };
  }

  private leadPaths() {
    const profile = join(this.options.dir, "lead-profile");
    const config = join(profile, ".gemini", "antigravity-cli");
    const cwd = join(this.options.dir, "lead-workspace");
    return { profile, config, cwd };
  }

  private spawn(cwd: string, permission: Live["permission"], label: string, sessionId?: Id): AcpConnection {
    const bin = this.resolveBinary();
    const logFile = join(this.options.dir, "logs", `${label}.log`);
    const lead = permission === "read-only" ? this.leadPaths() : undefined;
    const settings = JSON.stringify(LEAD_SETTINGS);
    const args = [...bin.args, ...(lead ? ["--settings", settings] : []), "acp", "--process-per-session", "--log-file", logFile];
    if (lead) {
      mkdirSync(lead.config, { recursive: true });
      const agents = join(lead.cwd, ".agents", "agents");
      mkdirSync(agents, { recursive: true });
      // The front process and its worker both use these rules, independent of the user's ordinary CLI profile.
      const file = join(lead.config, "settings.json");
      if (!existsSync(file) || readFileSync(file, "utf8") !== settings) writeFileSync(file, settings, "utf8");
      // Plan mode alone can still expose native edit tools. Give the lead an explicit list of built-in tools.
      const agent = join(agents, `${LEAD_AGENT_NAME}.md`);
      if (!existsSync(agent) || readFileSync(agent, "utf8") !== LEAD_AGENT) writeFileSync(agent, LEAD_AGENT, "utf8");
      args.push("--include-default-customizations=false", "--agent", LEAD_AGENT_NAME);
    }
    if (permission === "sandbox") args.push("--sandbox");
    else if (permission === "full-access") args.push("--dangerously-skip-permissions");
    const env = this.buildEnv();
    this.sessionPolicy.guardAgentShell(this.store, cwd, env);
    if (lead) env[process.platform === "win32" ? "USERPROFILE" : "HOME"] = lead.profile;
    const conn: AcpConnection = new AcpConnection(
      { command: bin.command, args, cwd: lead?.cwd ?? cwd, env, logFile, name: "Antigravity" },
      (method, params) => this.onRequest(conn, sessionId, method, params),
    );
    // agy can send the command list before session/new or session/resume has returned.
    conn.on("notification", (method, params) => {
      if (method !== "session/update") return;
      const update = (params as { update?: AgyAcpUpdate } | null)?.update;
      if (update?.sessionUpdate !== "available_commands_update" || !Array.isArray(update.availableCommands)) return;
      this.nativeCommands.set(conn, update.availableCommands.flatMap((value): SlashCommand[] => {
        const command = value as { name?: unknown; description?: unknown } | null;
        return typeof command?.name === "string" ? [{ name: command.name, description: typeof command.description === "string" ? command.description : "", group: "custom" }] : [];
      }));
    });
    return conn;
  }

  private async enforceLeadMode(conn: AcpConnection, sessionId: string): Promise<void> {
    const response = await conn.request<{ configOptions?: ConfigOption[] }>("session/set_config_option", { sessionId, configId: "mode", value: "plan" });
    if (!response.configOptions?.some((option) => option.id === "mode" && option.currentValue === "plan")) {
      throw unsupported("Antigravity 未确认主控使用计划模式，请更新 Antigravity 后重试。");
    }
  }

  private async initialize(conn: AcpConnection): Promise<{ image: boolean }> {
    const res = await conn.request<{ agentCapabilities?: { promptCapabilities?: { image?: boolean } } }>("initialize", {
      protocolVersion: ACP_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "amo-studio", version: "1.0.0" },
    });
    return { image: !!res?.agentCapabilities?.promptCapabilities?.image };
  }

  private rememberChoices(payload: CachedChoices): void {
    const models = parseAntigravityModels(payload.configOptions, payload.models);
    if (!models.length) return;
    this.cachedChoices = payload;
    this.store.setKv(AGY_CHOICES_KEY, JSON.stringify(payload));
  }

  private readCachedChoices(): CachedChoices | null {
    if (this.cachedChoices) return this.cachedChoices;
    const raw = this.store.getKv(AGY_CHOICES_KEY)?.value;
    if (!raw) return null;
    try {
      this.cachedChoices = JSON.parse(raw) as CachedChoices;
      return this.cachedChoices;
    } catch {
      return null;
    }
  }

  private async probeChoices(): Promise<CachedChoices> {
    if (this.probing) return this.probing;
    const run = (async () => {
      const cwd = this.options.cwd ?? join(this.options.dir, "probe");
      mkdirSync(cwd, { recursive: true });
      const conn = this.spawn(cwd, ANTIGRAVITY_DEFAULT_PERMISSION, "probe");
      try {
        await this.initialize(conn);
        const created = await conn.request<{ sessionId?: string; configOptions?: ConfigOption[]; models?: ModelsPayload }>("session/new", { cwd, mcpServers: [] });
        const payload: CachedChoices = {
          ...(created.configOptions ? { configOptions: created.configOptions } : {}),
          ...(created.models ? { models: created.models } : {}),
        };
        this.rememberChoices(payload);
        if (created.sessionId) await conn.request("session/close", { sessionId: created.sessionId }).catch(() => undefined);
        return payload;
      } catch (err) {
        throw this.explain(err);
      } finally {
        await conn.close(3000).catch(() => undefined);
      }
    })();
    this.probing = run;
    void run.finally(() => { if (this.probing === run) this.probing = null; }).catch(() => undefined);
    return run;
  }

  async choices(profileId: Id, refresh = false): Promise<ProfileChoices> {
    this.profile(profileId);
    let payload: CachedChoices | null = refresh ? null : this.readCachedChoices();
    let probeErr: unknown = null;
    if (!payload || !parseAntigravityModels(payload.configOptions, payload.models).length) {
      try {
        payload = await this.probeChoices();
      } catch (err) {
        if (refresh) throw err;
        probeErr = err;
        payload = this.readCachedChoices();
      }
    }
    const models = payload ? parseAntigravityModels(payload.configOptions, payload.models) : [];
    if (!models.length && probeErr) throw probeErr;
    return {
      profileId,
      models,
      permissions: ANTIGRAVITY_PERMISSIONS,
      defaultPermission: ANTIGRAVITY_DEFAULT_PERMISSION,
      source: models.length ? "cli" : "builtin",
    };
  }

  /**
   * Antigravity subscription quota via `agy usage --json` (Gemini 5-hour and weekly limits).
   * Returns null when `agy` is not installed on this machine; without `refresh` returns cached numbers without spawning `agy`.
   */
  async usage(profileId: Id, refresh = false): Promise<AccountUsage | null> {
    const profile = this.profile(profileId);
    const bin = this.findBinary();
    if (!bin) return null;
    if (!refresh) {
      return this.usageCache.get(profileId) ?? { profileId: profile.id, label: profile.label, windows: [], note: "展开刷新后显示", updatedAt: null };
    }
    const pending = this.usageInflight.get(profileId);
    if (pending) return pending;
    const run = (async (): Promise<AccountUsage> => {
      const prev = this.usageCache.get(profileId);
      const nowIso = (this.options.now?.() ?? new Date()).toISOString();
      let value: AccountUsage;
      try {
        const windows = await fetchAntigravityUsage(bin, { env: this.buildEnv(), cwd: this.options.cwd });
        value = {
          profileId: profile.id,
          label: profile.label,
          windows,
          note: windows.length ? null : "账号没有返回用量",
          updatedAt: nowIso,
        };
      } catch (err) {
        const msg = err instanceof AntigravityUsageError ? err.message : `读不到 Antigravity 的用量：${err instanceof Error ? err.message : String(err)}`;
        value = {
          profileId: profile.id,
          label: profile.label,
          windows: prev?.windows ?? [],
          note: msg,
          updatedAt: prev?.updatedAt ?? null,
        };
      }
      this.usageCache.set(profileId, value);
      return value;
    })();
    this.usageInflight.set(profileId, run);
    void run.finally(() => { if (this.usageInflight.get(profileId) === run) this.usageInflight.delete(profileId); }).catch(() => undefined);
    return run;
  }

  /** 远程额度: what usage() last read, from memory only (never spawns `agy`). */
  cachedUsage(profileId: Id): AccountUsage | null {
    const cached = this.usageCache.get(profileId);
    return cached?.updatedAt ? cached : null;
  }

  async startSession(input: Parameters<SessionRuntimeApi["startSession"]>[0]): Promise<Session> {
    const profile = this.profile(input.profileId);
    if (input.resumeFrom) throw unsupported("Antigravity 暂不支持接续 Studio 外的会话。");
    const options = this.sessionPolicy.newChatOptions(this.store, input.taskId, profile.id, "antigravity", {
      ...(profile.model && !input.options?.model ? { model: profile.model } : {}),
      ...input.options,
      permission: input.options?.permission ?? ANTIGRAVITY_DEFAULT_PERMISSION,
    });
    this.checkAccess(input.taskId, options, input.firstMessagePurpose, input.managedPeer?.startedBy);
    const bot = this.sessionPolicy.isBotTask(this.store, input.taskId);
    const permission = options.permission === "read-only" ? "read-only" : antigravityPermissionMode(options.permission);
    const cwd = input.cwd ?? input.workspace.path;
    const extra = permission === "read-only" || bot || this.sessionPolicy.taskExecutor(this.store, input.taskId)
      ? { list: [], key: "" }
      : this.extraMcp({ workspaceId: input.workspace.id, ...(options.mcp ? { mcp: options.mcp } : {}) }, cwd);

    input.beforeStart?.();
    this.checkAccess(input.taskId, options, input.firstMessagePurpose, input.managedPeer?.startedBy);
    const conn = this.spawn(cwd, permission, `new-${Date.now()}`);
    const token = this.options.identities?.issue(bot, "plan");
    const { list: mcpServers, amoMcp } = this.mcpServersFor(token, extra.list);
    let session: Session;
    let image = true;
    try {
      image = (await this.initialize(conn)).image;
      input.beforeDispatch?.();
      this.checkAccess(input.taskId, options, input.firstMessagePurpose, input.managedPeer?.startedBy);
      const created = await conn.request<{ sessionId: string; configOptions?: ConfigOption[]; models?: ModelsPayload }>("session/new", {
        cwd: permission === "read-only" ? this.leadPaths().cwd : cwd,
        mcpServers,
      });
      if (permission === "read-only") await this.enforceLeadMode(conn, created.sessionId);
      this.rememberChoices({
        ...(created.configOptions ? { configOptions: created.configOptions } : {}),
        ...(created.models ? { models: created.models } : {}),
      });
      session = this.createSession({
        id: input.leadSessionId ?? input.chatSessionId,
        ...input.managedPeer,
        taskId: input.taskId,
        topicId: input.topicId,
        parentId: null,
        kind: "main",
        profileId: profile.id,
        workspaceId: input.workspace.id,
        ...(input.cwd ? { cwd: input.cwd } : {}),
        title: input.title ?? "",
        runtimeRef: created.sessionId,
        options,
      }, [input.developerInstructions, input.supplementalInstructions].filter(Boolean).join("\n\n") || undefined);
    } catch (err) {
      this.options.identities?.finishDiscovery(token);
      conn.kill();
      throw this.explain(err);
    }
    if (permission === "read-only") {
      this.store.transaction(() => {
        this.store.setKv(leadRuntimeKey(session.id), session.runtimeRef!);
        this.store.setKv(leadAgentKey(session.id), session.runtimeRef!);
      });
    }
    if (token) this.options.identities!.bind(token, session.id);
    // Rebind onRequest's sessionId by adopting live state mapped to this connection.
    const live = this.adopt(session, conn, createdSessionApplied(session.options), permission, image, extra.key, !!amoMcp, amoMcp);
    await this.applyOptions(session.id, live);
    if (input.text) {
      await this.sendMessage(session.id, input.text, [], {
        purpose: input.firstMessagePurpose, ...(input.communication ? { communication: input.communication } : {}),
        beforeDispatch: input.beforeDispatch,
        confirmedEarly: input.confirmedEarly,
      });
    }
    return this.requireSession(session.id);
  }

  private adopt(session: Session, conn: AcpConnection, applied: Live["applied"], permission: Live["permission"], images: boolean, mcpKey: string, hasMcpIdentity: boolean, amoMcp: HttpMcpLaunch | null): Live {
    const cwd = session.cwd ?? this.store.getWorkspace(session.workspaceId)?.path;
    const transcript = new AntigravityTranscript(
      this.makeCore(),
      session.id,
      cwd,
      (configOptions) => this.rememberChoices({ configOptions: configOptions as ConfigOption[] }),
    );
    const live: Live = {
      conn,
      acpId: session.runtimeRef!,
      transcript,
      permission,
      launchPermission: permission,
      leadMcp: permission === "read-only" && hasMcpIdentity,
      images,
      applied,
      mcpKey,
      amoMcp,
      inflight: false,
      turnSeq: 0,
      stopping: null,
      queue: [],
      waiting: new Map(),
      restartPending: false,
      idleTimer: null,
    };
    this.live.set(session.id, live);
    conn.on("notification", (method, params) => {
      if (this.live.get(session.id) !== live) return;
      if (method !== "session/update" || !params || typeof params !== "object") return;
      const update = (params as { update?: AgyAcpUpdate }).update;
      if (!update || typeof update !== "object") return;
      if (live.inflight && (params as { sessionId?: string }).sessionId === live.acpId &&
          ["agent_message_chunk", "agent_thought_chunk", "tool_call"].includes(update.sessionUpdate)) live.acknowledge?.();
      live.transcript.update(update);
    });
    void conn.exited.then((code) => {
      if (this.live.get(session.id) !== live) return;
      this.live.delete(session.id);
      if (live.idleTimer) clearTimeout(live.idleTimer);
      for (const w of live.waiting.values()) {
        this.updateItem(w.itemId, (it) => (it.type === "approval" && it.state === "pending" ? { ...it, state: "resolved-elsewhere" } : it));
      }
      live.waiting.clear();
      if (live.inflight) {
        live.inflight = false;
        const msg = live.stopping ? undefined : `Antigravity 进程意外退出（${code ?? "被终止"}）`;
        live.transcript.closeTurn(live.stopping ? "cancelled" : "error", msg);
        this.settleLeftovers(session.id, { approvals: true });
        this.setStatus(session.id, live.stopping ? "idle" : "interrupted");
      }
    });
    this.armIdle(session.id, live);
    return live;
  }

  private armIdle(sessionId: Id, live: Live): void {
    if (live.idleTimer) clearTimeout(live.idleTimer);
    if (live.inflight || this.closing) return;
    live.idleTimer = setTimeout(() => {
      if (this.live.get(sessionId) === live && !live.inflight) void this.release(sessionId);
    }, this.options.idleMs ?? IDLE_MS);
    live.idleTimer.unref?.();
  }

  private async ensureLive(session: Session): Promise<Live> {
    this.checkAccess(session.taskId, session.options, undefined, session.startedBy);
    const existing = this.live.get(session.id);
    if (existing && existing.conn.alive) {
      if (existing.restartPending && !existing.inflight) {
        await this.release(session.id);
      } else {
        return existing;
      }
    }
    const pending = this.starting.get(session.id);
    if (pending) return pending;

    const start = (async () => {
      const fresh = this.requireSession(session.id);
      this.checkAccess(fresh.taskId, fresh.options, undefined, fresh.startedBy);
      const cwd = fresh.cwd ?? this.store.getWorkspace(fresh.workspaceId)?.path;
      if (!cwd) throw new Error(`找不到会话 ${fresh.id} 对应的工作区目录`);
      const permission = fresh.options.permission === "read-only" ? "read-only" : antigravityPermissionMode(fresh.options.permission);
      const nativeCwd = permission === "read-only" ? this.leadPaths().cwd : cwd;
      const bot = this.sessionPolicy.isBotTask(this.store, fresh.taskId);
      const extra = permission === "read-only" || bot || this.sessionPolicy.taskExecutor(this.store, fresh.taskId) ? { list: [], key: "" } : this.extraMcp(fresh.id, cwd);
      const conn = this.spawn(cwd, permission, fresh.id, fresh.id);
      const token = this.options.identities?.issue(bot, "plan");
      try {
        const { image } = await this.initialize(conn);
        this.checkAccess(fresh.taskId, fresh.options, undefined, fresh.startedBy);
        const { list: mcpServers, amoMcp } = this.mcpServersFor(token, extra.list);
        let acpId = fresh.runtimeRef;
        const replaceLeadThread = !!acpId && permission === "read-only" && this.store.getKv(leadAgentKey(fresh.id))?.value !== acpId;
        const startFreshThread = !acpId || replaceLeadThread;
        let choices: CachedChoices;
        if (startFreshThread) {
          // Fresh native thread (in-place cross-runtime handoff, or agy retaining an old custom agent on resume).
          const created = await conn.request<CachedChoices & { sessionId: string }>("session/new", { cwd: nativeCwd, mcpServers });
          acpId = created.sessionId;
          choices = created;
        } else {
          const params = { sessionId: acpId!, cwd: nativeCwd, mcpServers };
          try {
            choices = await conn.request<CachedChoices>("session/resume", params);
          } catch {
            choices = await conn.request<CachedChoices>("session/load", params);
          }
        }
        if (permission === "read-only") await this.enforceLeadMode(conn, acpId!);
        if (choices?.configOptions || choices?.models) {
          this.rememberChoices({
            ...(choices.configOptions ? { configOptions: choices.configOptions } : {}),
            ...(choices.models ? { models: choices.models } : {}),
          });
        }
        let active = fresh;
        if (replaceLeadThread) {
          active = this.store.transaction(() => {
            this.store.setKv(leadRuntimeKey(fresh.id), acpId!);
            this.store.setKv(leadAgentKey(fresh.id), acpId!);
            return this.store.updateSession(fresh.id, { runtimeRef: acpId! });
          });
          this.publish({ type: "session.upserted", session: active });
          this.appendItem(fresh.id, { type: "notice", level: "info", message: "Antigravity 主控已切换到只读工具配置。Studio 聊天历史保留，模型从新线程继续。" });
        } else if (!fresh.runtimeRef) {
          active = this.updateSession(fresh.id, { runtimeRef: acpId! });
        }
        if (token) this.options.identities!.bind(token, fresh.id);
        const live = this.adopt(active, conn, {}, permission, image, extra.key, !!amoMcp, amoMcp);
        await this.applyOptions(fresh.id, live);
        return live;
      } catch (err) {
        this.options.identities?.finishDiscovery(token);
        conn.kill();
        throw this.explain(err);
      }
    })();

    this.starting.set(session.id, start);
    void start.finally(() => { if (this.starting.get(session.id) === start) this.starting.delete(session.id); }).catch(() => undefined);
    return start;
  }

  private async applyOptions(sessionId: Id, live: Live): Promise<void> {
    const s = this.requireSession(sessionId);
    const wantModel = s.options.model;
    const wantEffort = s.options.effort;
    if (wantModel && wantModel !== live.applied.model) {
      const res = await live.conn.request<{ configOptions?: ConfigOption[] }>("session/set_config_option", { sessionId: live.acpId, configId: "model", value: wantModel }).catch((e) => { throw this.explain(e); });
      live.applied.model = wantModel;
      if (res?.configOptions) this.rememberChoices({ configOptions: res.configOptions });
    }
    if (wantEffort && wantEffort !== live.applied.effort) {
      const res = await live.conn.request<{ configOptions?: ConfigOption[] }>("session/set_config_option", { sessionId: live.acpId, configId: "thought_level", value: wantEffort }).catch((e) => { throw this.explain(e); });
      live.applied.effort = wantEffort;
      if (res?.configOptions) this.rememberChoices({ configOptions: res.configOptions });
    }
  }

  async sendMessage(sessionId: Id, text: string, images: readonly Attachment[] = [], options: SendOptions = {}): Promise<{ mode: SendMode }> {
    const blocks = imageBlocks(images);
    const stopVersion = this.stopVersions.get(sessionId) ?? 0;
    return this.serial(sessionId, async () => {
      const session = this.writable(sessionId);
      this.checkAccess(session.taskId, session.options, options.purpose);
      if (!session.title) this.updateSession(sessionId, { title: (text || "图片").slice(0, 60) });
      const shown = images.map((a) => ({ id: a.id, path: a.path }));
      return this.deliver(session, blocks, text, stopVersion, options, (mode, live, delivery) => {
        const item = {
          type: "user" as const,
          text,
          ...(options.fromPerson ? { fromPerson: true } : {}),
          ...(options.purpose ? { messagePurpose: options.purpose } : {}), ...(options.communication ? { communication: options.communication } : {}), ...(options.responsibilityFollowUp ? { responsibilityFollowUp: options.responsibilityFollowUp } : {}),
          ...(shown.length ? { images: shown } : {}),
          ...(delivery ? { delivery } : {}),
        };
        return this.appendItem(sessionId, item, mode === "queue" ? { method: "user/queued", ...live.transcript.turnRef() } : { method: "user" }).id;
      });
    });
  }

  async resend(sessionId: Id, itemId: Id, images: readonly Attachment[] = [], options: SendOptions = {}): Promise<{ mode: SendMode }> {
    const blocks = imageBlocks(images);
    const stopVersion = this.stopVersions.get(sessionId) ?? 0;
    return this.serial(sessionId, async () => {
      const session = this.writable(sessionId);
      const row = this.store.getItem(itemId);
      if (row?.type !== "user" || row.sessionId !== sessionId) throw Object.assign(new Error(`message ${itemId} not found`), { code: "not_found" });
      if (row.delivery !== "unsent" && row.delivery !== "held") return { mode: this.live.get(sessionId)?.inflight ? "queue" : "start" };
      this.assertCurrentMessage(sessionId, itemId, options.confirmedEarly);
      this.checkAccess(session.taskId, session.options, options.purpose ?? row.messagePurpose);
      return this.deliver(session, blocks, row.text, stopVersion, options, (_mode, _live, delivery) => {
        this.assertCurrentMessage(sessionId, itemId, options.confirmedEarly);
        this.updateItem(itemId, (it) => (it.type === "user" ? withDelivery(it, delivery) : it));
        return itemId;
      });
    });
  }

  private async deliver(
    session: Session,
    blocks: ImageBlock[],
    text: string,
    stopVersion: number,
    options: SendOptions,
    makeItem: (mode: SendMode, live: Live, delivery: UserDelivery | undefined) => Id,
  ): Promise<{ mode: SendMode }> {
    const sessionId = session.id;
    this.assertExecutionReady(sessionId, options.purpose, options.confirmedEarly);
    const skillReferences = await this.skillReferences(session, text);
    this.checkStopVersion(sessionId, stopVersion);
    const live = await this.ensureLive(session);
    this.checkStopVersion(sessionId, stopVersion);
    if (blocks.length && !live.images) throw unsupported("当前 Antigravity 会话不支持图片输入。");
    options.beforeDispatch?.();
    if (live.inflight) {
      const itemId = makeItem("queue", live, "waiting");
      live.queue.push({ itemId, text, images: blocks, skillReferences, stopVersion, beforeDispatch: options.beforeDispatch, confirmedEarly: options.confirmedEarly });
      if (options.now) await this.cancelForSendNow(sessionId, live);
      return { mode: "queue" };
    }
    const itemId = makeItem("start", live, "held");
    if (isBotConversationInput(this.store.getItem(itemId))) queueMessagePurpose(this.store, sessionId, options.purpose ?? "work", false, true);
    await this.prompt(sessionId, live, text, blocks, skillReferences, [itemId], options.beforeDispatch, options.confirmedEarly).catch((err) => {
      this.updateItem(itemId, (row) => (row.type === "user" && row.delivery !== "expired" ? withDelivery(row, "unsent") : row));
      throw err;
    });
    return { mode: "start" };
  }

  private async prompt(
    sessionId: Id,
    live: Live,
    text: string,
    images: readonly ImageBlock[],
    skillReferences: readonly string[],
    itemIds: readonly Id[],
    beforeDispatch?: () => void,
    confirmedEarly?: readonly Id[],
  ): Promise<void> {
    if (live.idleTimer) { clearTimeout(live.idleTimer); live.idleTimer = null; }
    for (const id of itemIds) this.assertCurrentMessage(sessionId, id, confirmedEarly);
    await this.applyOptions(sessionId, live);
    for (const id of itemIds) {
      const row = this.store.getItem(id);
      const current = this.writable(sessionId);
      const purpose = row?.type === "user" ? row.messagePurpose : undefined;
      const tools = requiredDeliveryTools(this.store, current, purpose);
      if (tools.length) {
        const endpoint = this.options.mcp?.();
        const sessionToken = this.options.identities?.boundToken(sessionId);
        if (!sameHttpMcpLaunch(live.amoMcp, endpoint, sessionToken)) {
          if (this.live.get(sessionId) === live && !live.inflight) await this.release(sessionId);
          throw new DeliveryToolsError(tools, [], endpoint && sessionToken ? "Antigravity 会话进程未加载最新 AMO MCP，请重试" : "AMO MCP 未绑定会话");
        }
        await verifyHttpDeliveryTools(tools, endpoint, sessionToken, current, () => requiredDeliveryTools(this.store, this.writable(sessionId), purpose));
        break;
      }
    }
    const botParts = await this.botContextParts(sessionId, itemIds);
    beforeDispatch?.();
    const latest = this.writable(sessionId);
    for (const id of itemIds) {
      this.assertCurrentMessage(sessionId, id, confirmedEarly);
      const row = this.store.getItem(id);
      this.checkAccess(latest.taskId, latest.options, row?.type === "user" ? row.messagePurpose : undefined, latest.startedBy);
    }
    if (latest.options.permission === "read-only" && live.permission !== "read-only") throw unsupported("原 Antigravity 进程未按只读主控启动，请新开只读主控会话。");

    live.inflight = true;
    live.turnSeq++;
    live.stopping = null;
    live.transcript.openTurn();
    for (const id of itemIds.filter(tracksInboxTurn)) {
      this.updateItem(id, (it) => ({ ...it, raw: { runtime: "antigravity", method: it.raw?.method ?? "user/inbox", itemId: id, ...live.transcript.turnRef() } }));
    }
    this.setStatus(sessionId, "running");
    for (const id of itemIds) {
      this.updateItem(id, (it) => (it.type === "user" ? withDelivery(it, undefined) : it));
      this.messagePurposeConsumed(sessionId, id, true);
    }
    const session = this.requireSession(sessionId);
    const { prompt: promptText, bot, delivered } = this.livePrompt(session, live, itemIds, text, botParts);
    this.emit("message-delivered", sessionId, promptText);

    const content: unknown[] = [];
    if (promptText) content.push({ type: "text", text: live.permission === "read-only" && promptText.trimStart().startsWith("/") ? `用户消息：\n${promptText}` : promptText });
    if (bot) content.push({ type: "text", text: bot });
    const guidance = live.amoMcp && !isManagedPeer(this.store, session) && !text.trimStart().startsWith("/") ? this.liveWorkGuidance(session, live, "antigravity", promptText) : undefined;
    if (guidance?.text) content.push({ type: "text", text: guidance.text });
    if (skillReferences.length) content.push({ type: "text", text: [
      "先读取消息所引用技能的 SKILL.md，再按其中与当前请求相关的步骤执行。技能内的相对路径以 SKILL.md 所在目录为准。",
      ...new Set(skillReferences),
    ].join("\n") });
    for (const img of images) content.push(img);

    // ask and --sandbox are native interactive modes without a verified three-level equivalent.
    // Only the dedicated agent with an acknowledged plan mode or an explicit skip-permissions launch maps exactly.
    const launch = live.launchPermission;
    const record = launch === "read-only" || launch === "full-access" ? captureExecution(this.store, session, this.profile(session.profileId), live.transcript.turnItemId(), {
      mode: launch === "read-only" ? "read-only" : "full", sandbox: launch === "read-only" ? "plan" : "full-access", approval: "never",
    }, live.applied, this.updateItem.bind(this)) : undefined;
    const verified = !!live.acpId && live.acpId === session.runtimeRef && live.permission === launch && !live.restartPending;
    const acknowledge = () => record?.(verified);
    live.acknowledge = acknowledge;
    void live.conn
      .request<{ stopReason?: string }>("session/prompt", { sessionId: live.acpId, prompt: content }, 0)
      .then((res) => {
        if (res?.stopReason && res.stopReason !== "cancelled") acknowledge();
        if (!live.stopping && res?.stopReason !== "cancelled") {
          delivered?.();
          guidance?.delivered();
        }
        this.finishTurn(sessionId, live, res?.stopReason ?? "end_turn");
      })
      .catch((err) => this.finishTurn(sessionId, live, "error", this.explain(err).message));
  }

  private finishTurn(sessionId: Id, live: Live, stopReason: string, error?: string): void {
    if (this.live.get(sessionId) !== live || !live.inflight) return;
    live.acknowledge = undefined;
    // agy can outlive its language server. Reconnect on the next send without replaying work.
    if (error && /^session not found(?::|$)/i.test(error.trim())) {
      live.restartPending = true;
      error = "Antigravity 会话连接已失效，请重新发送。下次发送时会尝试恢复原会话。";
    }
    live.inflight = false;
    const stopMode = live.stopping;
    live.stopping = null;
    for (const w of [...live.waiting.values()]) this.settleWaiting(sessionId, live, w, "cancelled");
    live.transcript.closeTurn(stopMode ? "cancelled" : stopReason, stopMode ? undefined : error);

    if (stopMode === "user") {
      this.dropQueue(live);
      this.setStatus(sessionId, "idle");
      if (live.restartPending) void this.release(sessionId);
      else this.armIdle(sessionId, live);
      return;
    }

    if (live.queue.length > 0 && !error) {
      const batch = live.queue.splice(0);
      const valid: Queued[] = [];
      for (const q of batch) {
        try {
          this.assertCurrentMessage(sessionId, q.itemId, q.confirmedEarly);
          valid.push(q);
        } catch {
          // Expired messages are marked by assertCurrentMessage.
        }
      }
      if (valid.length > 0) {
        const joinedText = valid.map((q) => q.text).filter(Boolean).join("\n\n");
        const joinedImages = valid.flatMap((q) => q.images);
        const skillReferences = valid.flatMap((q) => q.skillReferences);
        const ids = valid.map((q) => q.itemId);
        const rows = ids.map(id => this.store.getItem(id));
        const purposes = rows.map(row => {
          return row?.type === "user" && row.messagePurpose ? row.messagePurpose : "work";
        });
        const merged = mergeMessagePurposes(purposes);
        if (merged) queueMessagePurpose(this.store, sessionId, merged, false, rows.every(isBotConversationInput));
        void this.prompt(sessionId, live, joinedText, joinedImages, skillReferences, ids, valid.at(-1)?.beforeDispatch, valid.at(-1)?.confirmedEarly).catch((err) => {
          for (const id of ids) this.updateItem(id, (row) => (row.type === "user" && row.delivery !== "expired" ? withDelivery(row, "unsent") : row));
          this.appendItem(sessionId, { type: "notice", level: "warning", message: this.explain(err).message }, { method: "session/prompt" });
          this.setStatus(sessionId, "error");
        });
        return;
      }
    } else if (error) {
      this.dropQueue(live);
    }

    this.setStatus(sessionId, error ? "error" : "idle");
    if (live.restartPending) void this.release(sessionId);
    else this.armIdle(sessionId, live);
  }

  private dropQueue(live: Live): void {
    for (const q of live.queue.splice(0)) {
      this.updateItem(q.itemId, (row) => (row.type === "user" && row.delivery === "waiting" ? withDelivery(row, "unsent") : row));
    }
  }

  private async cancelForSendNow(sessionId: Id, live: Live): Promise<void> {
    if (!live.inflight) return;
    live.stopping = "send-now";
    for (const w of [...live.waiting.values()]) this.settleWaiting(sessionId, live, w, "cancelled");
    live.conn.notify("session/cancel", { sessionId: live.acpId });
  }

  async sendNow(sessionId: Id, itemId: Id): Promise<void> {
    this.writable(sessionId);
    const live = this.live.get(sessionId);
    if (!live?.inflight || !live.queue.some((q) => q.itemId === itemId)) return;
    this.assertCurrentMessage(sessionId, itemId);
    await this.cancelForSendNow(sessionId, live);
  }

  async interrupt(sessionId: Id): Promise<void> {
    this.stopVersions.set(sessionId, (this.stopVersions.get(sessionId) ?? 0) + 1);
    const live = this.live.get(sessionId);
    if (!live) {
      const s = this.store.getSession(sessionId);
      if (s && inTurn(s.status)) {
        this.settleLeftovers(sessionId, { approvals: true });
        this.setStatus(sessionId, "idle");
      }
      return;
    }
    this.dropQueue(live);
    if (!live.inflight) return;
    live.stopping = "user";
    for (const w of [...live.waiting.values()]) this.settleWaiting(sessionId, live, w, "cancelled");
    live.conn.notify("session/cancel", { sessionId: live.acpId });
    const turn = live.turnSeq;
    this.armStopGrace(
      sessionId,
      this.options.stopGraceMs ?? STOP_GRACE_MS,
      () => this.live.get(sessionId) === live && live.inflight && live.turnSeq === turn,
      () => {
        live.conn.kill();
      },
      "killing Antigravity process",
    );
  }

  async setOptions(sessionId: Id, options: SessionOptions): Promise<Session> {
    const before = this.requireSession(sessionId);
    options = this.sessionPolicy.updatedChatOptions(this.store, before, options);
    this.checkAccess(before.taskId, options);
    const updated = this.updateSession(sessionId, { options });
    const from = antigravityPermissionMode(before.options.permission);
    const to = antigravityPermissionMode(options.permission);
    const live = this.live.get(sessionId);
    if (!live) return updated;
    if (from !== to) {
      // Pending requests belong to the old process. Only a fresh launch uses a wider grant.
      if (to !== "full-access") live.permission = to;
      live.restartPending = true;
      if (!live.inflight) void this.release(sessionId);
    }
    return updated;
  }

  async rename(sessionId: Id, title: string): Promise<Session> {
    return this.updateSession(sessionId, { title });
  }

  async fork(): Promise<Session> {
    throw unsupported("Antigravity 暂不支持会话分支。");
  }

  async attachInfo(): Promise<{ url: string; token: string; threadId: string }> {
    throw unsupported("Antigravity 暂不支持在终端接管会话。");
  }

  setWriter(sessionId: Id, writer: Session["writer"]): Session {
    return this.updateSession(sessionId, { writer });
  }

  async archive(sessionId: Id): Promise<Session[]> {
    const changed = this.archiveTree(sessionId);
    await this.finishArchive(changed);
    return changed;
  }

  async finishArchive(sessions: readonly Session[]): Promise<void> {
    for (const s of sessions) {
      if (s.runtime === "antigravity") await this.release(s.id);
    }
  }

  async releaseSession(sessionId: Id): Promise<void> {
    await this.release(sessionId);
  }

  async unarchive(sessionId: Id): Promise<Session[]> {
    return this.unarchiveTree(sessionId);
  }

  async respondApproval(sessionId: Id, approvalId: string, decision: ApprovalDecision): Promise<void> {
    const live = this.live.get(sessionId);
    const w = live?.waiting.get(approvalId);
    if (!live || !w) throw Object.assign(new Error("这个审批请求已结束。"), { code: "conflict" });
    this.settleWaiting(sessionId, live, w, decision === "accept" && !this.canApprove(sessionId) ? "decline" : decision);
  }

  async answerQuestion(): Promise<void> {
    throw unsupported("Antigravity 暂不支持表单问答卡片，请直接在对话中回复。");
  }

  async listCommands(sessionId: Id): Promise<SlashCommandList> {
    const session = this.requireSession(sessionId);
    if (session.options.permission === "read-only") return { commands: [] };
    const skills = await this.skills(this.sessionCwd(session));
    const live = this.live.get(sessionId);
    const native = live ? this.nativeCommands.get(live.conn) ?? [] : [];
    const names = new Set(skills.map((skill) => skill.name));
    return { commands: [...native.filter((command) => !names.has(command.name)), ...skills] };
  }

  async listProfileCommands(profileId: Id, workspace: Workspace): Promise<SlashCommandList> {
    this.profile(profileId);
    return { commands: await this.skills(workspace.path) };
  }

  private sessionCwd(session: Session): string | undefined {
    return session.cwd ?? this.store.getWorkspace(session.workspaceId)?.path;
  }

  private skills(cwd?: string): Promise<SlashCommand[]> {
    const env = this.options.env ?? process.env;
    const home = env.AMO_STUDIO_TEST === "1" || this.options.agent
      ? join(dirname(this.store.path), "test-skill-home")
      : (process.platform === "win32" ? env.USERPROFILE : env.HOME) || homedir();
    return antigravitySkillCommands(home, cwd);
  }

  private async skillReferences(session: Session, text: string): Promise<string[]> {
    const userText = text.split(/\r?\n\r?\n(?=\[AMO_SHARED_CONTEXT:)/, 1)[0]!;
    const names = new Set([...userText.matchAll(/(?:^|\s)\$([A-Za-z0-9][\w:.-]*)(?=$|\s|[，。！？、；：,!?;])/g)].map((match) => match[1]!));
    if (!names.size) return [];
    return (await this.skills(this.sessionCwd(session))).flatMap((skill) => names.has(skill.name) && skill.skillPath
      ? [`- $${skill.name} → ${JSON.stringify(skill.skillPath.replaceAll("\\", "/"))}`]
      : []);
  }

  async runCommand(sessionId: Id, name: string, args: string): Promise<SlashCommandResult> {
    if (this.requireSession(sessionId).options.permission === "read-only") throw unsupported("Antigravity 主控不运行原生会话命令。");
    const text = args ? `/${name} ${args}` : `/${name}`;
    const res = await this.sendMessage(sessionId, text);
    return { mode: res.mode };
  }

  async refreshMcp(sessionId: Id): Promise<McpApply> {
    const live = this.live.get(sessionId);
    if (!live) return "not-running";
    const session = this.requireSession(sessionId);
    const cwd = session.cwd ?? this.store.getWorkspace(session.workspaceId)?.path;
    if (!cwd) return "not-running";
    const next = this.extraMcp(sessionId, cwd);
    if (next.key === live.mcpKey) return "now";
    live.restartPending = true;
    if (!live.inflight) {
      await this.release(sessionId);
      return "now";
    }
    return "after-turn";
  }

  async closeAll(): Promise<void> {
    this.closing = true;
    await Promise.all([...this.live.keys()].map((id) => this.release(id)));
  }

  private async release(sessionId: Id): Promise<void> {
    const live = this.live.get(sessionId);
    if (!live) return;
    this.live.delete(sessionId);
    if (live.idleTimer) clearTimeout(live.idleTimer);
    for (const w of [...live.waiting.values()]) this.settleWaiting(sessionId, live, w, "cancelled");
    await live.conn.request("session/close", { sessionId: live.acpId }, 3000).catch(() => undefined);
    await live.conn.close(5000).catch(() => undefined);
  }

  private findLiveBySessionOrConn(sessionId: Id | undefined): { sessionId: Id; live: Live } | null {
    if (sessionId) {
      const live = this.live.get(sessionId);
      return live ? { sessionId, live } : null;
    }
    // For sessions started before sessionId existed on spawn, match the only live session with matching acpId if needed.
    return null;
  }

  private canApprove(sessionId: Id): boolean {
    try {
      const session = this.writable(sessionId);
      this.checkAccess(session.taskId, session.options, currentMessagePurpose(this.store, sessionId), session.startedBy);
      return session.options.permission !== "read-only";
    } catch { return false; }
  }

  private async onRequest(conn: AcpConnection, boundSessionId: Id | undefined, method: string, params: unknown): Promise<unknown> {
    if (method !== "session/request_permission") throw new AcpError(`Studio does not handle ${method}`, -32601);
    const req = (params ?? {}) as { sessionId?: string; toolCall?: { toolCallId?: string; title?: string; kind?: string; rawInput?: unknown }; options?: PermissionOption[] };
    const found =
      this.findLiveBySessionOrConn(boundSessionId) ??
      (req.sessionId ? [...this.live.entries()].map(([id, live]) => ({ sessionId: id, live })).find((e) => e.live.acpId === req.sessionId) ?? null : null);
    const options = Array.isArray(req.options) ? req.options : [];
    if (!found) return { outcome: { outcome: "cancelled" } };

    const { sessionId, live } = found;
    if (live.permission === "read-only") {
      // agy can request approval for an ACP-injected MCP tool even when the CLI allow rule covers it.
      // The lead process receives only Studio's identity-bound AMO server, whose tool policy is checked again at invocation.
      const tool = /^Run mcp_amo_([a-z][a-z0-9_]*)$/.exec(req.toolCall?.title ?? "")?.[1];
      const allowOnce = options.find((option) => option.kind === "allow_once")?.optionId;
      if (live.conn === conn && req.sessionId === live.acpId && live.inflight && live.leadMcp &&
          tool && allowOnce && this.options.leadMcpToolAllowed?.(sessionId, tool)) {
        return { outcome: { outcome: "selected", optionId: allowOnce } };
      }
      return { outcome: { outcome: "cancelled" } };
    }
    if (live.conn !== conn || !this.canApprove(sessionId)) return { outcome: { outcome: "cancelled" } };
    const info = live.transcript.approvalText(req.toolCall?.toolCallId, req.toolCall);
    const problem = info.kind === "command" && this.sessionPolicy.agentCommandProblem(this.store, this.store.getSession(sessionId)?.cwd, info.summary);
    if (problem) {
      this.appendItem(sessionId, { type: "notice", level: "warning", message: problem }, { method });
      return { outcome: { outcome: "cancelled" } };
    }
    if (live.permission === "full-access") {
      return { outcome: { outcome: "selected", optionId: pickPermissionOption(options, "accept") } };
    }
    const approvalId = `acp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const item = this.appendItem(
      sessionId,
      { type: "approval", approvalId, kind: info.kind, state: "pending", summary: info.summary, ...(info.detail ? { detail: info.detail } : {}) },
      { method: "session/request_permission", ...live.transcript.turnRef() },
    );
    this.setStatus(sessionId, "awaiting-approval");
    return new Promise((resolve) => {
      live.waiting.set(approvalId, { itemId: item.id, options, resolve });
    });
  }

  private settleWaiting(sessionId: Id, live: Live, w: WaitingApproval, decision: ApprovalDecision | "cancelled"): void {
    for (const [key, value] of live.waiting) {
      if (value === w) {
        live.waiting.delete(key);
        break;
      }
    }
    const state = decision === "accept" ? "accepted" : decision === "cancelled" ? "resolved-elsewhere" : "declined";
    this.updateItem(w.itemId, (it) => (it.type === "approval" && it.state === "pending" ? { ...it, state } : it));
    if (decision === "cancelled") {
      w.resolve({ outcome: { outcome: "cancelled" } });
    } else {
      w.resolve({ outcome: { outcome: "selected", optionId: pickPermissionOption(w.options, decision) } });
    }
    if (live.inflight && live.waiting.size === 0) this.setStatus(sessionId, "running");
  }

  private explain(err: unknown): Error {
    const msg = err instanceof Error ? err.message : String(err);
    if ((err instanceof AcpError && err.code === -32000 && /auth/i.test(msg)) || /authentication required|unauthenticated/i.test(msg)) {
      return Object.assign(new Error("Antigravity 尚未登录：请在终端运行 agy 或 agy acp --login 完成登录，然后再试。"), { code: "bad_request" });
    }
    return err instanceof Error ? err : new Error(msg);
  }
}

function createdSessionApplied(options: SessionOptions): Live["applied"] {
  // Always apply chosen model/effort explicitly on first turn after session/new.
  void options;
  return {};
}
