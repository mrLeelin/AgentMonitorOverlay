import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { inTurn, type AccountUsage, type ApprovalDecision, type Attachment, type DshCheck, type FolderAccessStatus, type Id, type ModelOption, type ModelProfile, type ProfileChoices, type QuestionReply, type Session, type SessionOptions, type UserDelivery, type McpApply } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";
import { newId } from "../../store/store.js";
import { taskExecutionPermission } from "../../store/task-execution-permission.js";
import { captureExecution, nonCodexLimit } from "../non-codex-execution.js";
import { MCP_SESSION_HEADER, type McpIdentities } from "../../mcp/identity.js";
import { DeliveryToolsError, requiredDeliveryTools, sameHttpMcpLaunch, verifyHttpDeliveryTools, type HttpMcpLaunch } from "../delivery-tools.js";
import { DSH_DEFAULT_PERMISSION, DSH_PERMISSIONS, dshPermissionMode } from "../choices.js";
import type { CredentialReader } from "../credentials.js";
import { botContextBlock, splitBotReferences, RuntimeBase, STOP_GRACE_MS, type SendMode, type SendOptions, type SessionRuntimeApi } from "../runtime.js";
import { readSubagentLimit } from "../../core/subagent-mode.js";
import { missingWorkGuidance, readExecutionPlanMode, subagentGuidance, subagentPolicy } from "../../core/plan-guidance.js";
import { tracksInboxTurn, withDelivery } from "../items.js";
import { communicationEpoch } from "../../core/communication.js";
import { bindCommunicationTurn } from "../../store/communication.js";
import { currentMessagePurpose, isBotConversationInput, mergeMessagePurposes, queueMessagePurpose } from "../message-purpose.js";
import { AcpConnection, AcpError } from "./acp.js";
import { allTurnStats, dshLogText, dshTurnStats, type DshTurnStats } from "./session-log.js";
import {
  ACP_VERSION,
  DSH_ACP_ARGS,
  DSH_ALLOW,
  DSH_CHECK_KEY,
  DSH_EFFORT_OPTION,
  DSH_HOME_ENV,
  DSH_BASE_URL_ENV,
  DSH_KEY_ENV,
  DSH_MODEL_OPTION,
  DSH_OPTIONS_KEY,
  DSH_PERMISSION_ENV,
  DSH_REJECT,
  DSH_ACCOUNT_DEFAULT_MODEL,
  DSH_ACCOUNT_OPTIONS_KEY,
  DSH_ACCOUNT_PROVIDER,
  accountPatchYaml,
  dshAccountFile,
  dshAccountSignedIn,
  readDshAuth,
  readDshDesktopPath,
  readDshSource,
  resolveDsh,
  type DshPermissionMode,
} from "./install.js";
import { prepareDshDesktop } from "@amo-studio/locate";

/** Starting a DeepSeek session that has no way to sign in (设置 → 模型 → DeepSeek). */
const ACCOUNT_SIGN_IN = "DSH 桌面版还没有登录 DeepSeek 账号：打开 DeepSeek Harness 桌面版登录，或者在 设置 → 模型 → DeepSeek 里改用 API Key";
const NO_KEY = "还没有 DeepSeek 的 API Key：在 设置 → 模型 → DeepSeek 里填上，或者改用 DSH 桌面版登录的账号";
import { blockText, DshTranscript, toolOutput, type AcpUpdate } from "./transcript.js";
import { DshSubagents } from "./subagents.js";
import { grantFailurePath, windowsFolderAccess, type FolderAccess, type FolderAccessState } from "./folder-access.js";
import { shellHelpEnv, withoutHostEnv } from "../agent-env.js";
import { agentNetworkEnv } from "../network.js";
import { acpServer, MissingMcpCommand, type McpLaunch, type McpSource } from "../mcp-launch.js";
import type { SessionGoalState, SessionGoalUpdate, VisionFallback } from "@amo-studio/protocol";
import { DshGoalBridge, DSH_GOAL_BRIDGE_ENV, DSH_GOAL_CAPABILITIES, DSH_GOAL_NOTE, dshGoalState } from "./goal-bridge.js";
import { DeepSeekVision, knownImageInput, visionError, visionId, type VisionChannel } from "../deepseek/vision.js";
import { imageReferences, visionFiles, visionOrigin, visionToolSchema } from "../deepseek/vision-files.js";
import { DEEPSEEK_API } from "../deepseek/api.js";

// DeepSeek sessions on a DeepSeek Harness source clone (stage 17, plans/done/stage-17-dsh.md). Each session runs its own
// `node <clone>/apps/cli/lib/bin.js --profile acp` in its workspace: DSH's sandbox follows the process's working
// directory and its permission mode is the process's environment. Studio's DSH home (`<data>/dsh/home`) keeps DSH's
// own sessions; Studio keeps the conversation (DSH does not replay it on resume). What ACP lacks (spikes s17-00):
// fork, question cards, steering a running turn (a message sent meanwhile waits for the turn to end, `waiting`; 立即发送
// cancels the turn so it goes at once, 2026-11-04). Images go when
// the session's model takes them (2026-10-26: DSH tells at initialize, for the model its ACP agent starts on).

/** A third-party DeepSeek endpoint DSH can be pointed at (an Anthropic Messages root, like https://api.deepseek.com/anthropic). */
export interface DshProviderDef {
  baseUrl?: string;
  visionFallback?: VisionFallback;
  /**
   * The site's own model names (2026-10-19): given to DSH as its catalog (a `--patch` overlay), since DSH sends a
   * model's catalog id as is and a relay may know DeepSeek's models by other names (`deepseek/deepseek-v4-pro`).
   */
  models?: string[];
}

export interface DshRuntimeOptions {
  store: Store;
  profiles: readonly ModelProfile[];
  credentials: CredentialReader;
  /** Third-party DeepSeek channels by provider id (2026-10-19): the address their sessions' DSH talks to. */
  providers?: Record<string, DshProviderDef>;
  /** Studio's DSH folder: `home/` (DSH_HOME), `logs/`, `probe/`. */
  dir: string;
  /** The AMO MCP's address and its agent token, once the Host listens. */
  mcp?: () => { url: string; token: string } | null;
  /** MCP 设置 (2026-11-04): the session's other MCP servers (Studio's and the person's that are on). */
  mcpServers?: McpSource;
  identities?: McpIdentities;
  /** 停止 not answered by DSH this long: Studio closes the session's process (default STOP_GRACE_MS). */
  stopGraceMs?: number;
  /** Tests: the agent command instead of node + the clone's CLI (a fake ACP agent). */
  agent?: { command: string; args: readonly string[] };
  /** Base environment for the agent processes (tests). */
  env?: NodeJS.ProcessEnv;
  /** A session's process is closed after this long without a turn (it is resumed on the next message). */
  idleMs?: number;
  /**
   * Reads and fixes the Windows permissions DSH's write sandbox needs on a session's folder (folder-access.ts); null
   * turns it off. `icacls` on Windows unless `agent` is given (tests), none elsewhere.
   */
  folderAccess?: FolderAccess | null;
  /** How long a set-up folder waits between scans after write turns (default AUTO_SCAN_MS; tests: 0). */
  folderScanEveryMs?: number;
  /** A turn DSH runs by itself ends this long after its last reply (default AUTO_QUIET_MS) … */
  autoQuietMs?: number;
  /** … or this long after anything else, when no command runs and nothing waits on the person (default AUTO_STALL_MS). */
  autoStallMs?: number;
  now?: () => Date;
}

/** The folder-access notice's words for each step of setting a folder up (`extra`: what the step adds). */
function folderAccessMessage(state: "offered" | "running" | "done" | "failed", path: string, extra = ""): string {
  switch (state) {
    case "offered":
      return extra === "full-control"
        ? `DSH 的「工作区可写」沙箱在「${path}」上设不起来：Windows 里你对这个文件夹没有可继承的「完全控制」权限（一般只有「修改」），沙箱要给它设的权限设不上，于是命令会一条条来要你批准，或者写不进里面已有的文件夹。「设置权限」会给你自己加上这个文件夹及其子文件夹的完全控制（原来的权限先备份），并处理好里面的 exe；沙箱的防护不变。不想管这些，把权限换成「完全访问」即可。`
        : `「${path}」还没为 DSH 的「工作区可写」沙箱设置过：沙箱会把整个项目标成低完整性，之后从项目里启动的 exe（工具、编译出来的程序）都会降级运行，写不了项目外。「设置权限」会把项目里的 exe 设回正常，之后构建出新的 exe 再扫一次即可。不想管这些，把权限换成「完全访问」即可。`;
    case "running":
      return `正在设置「${path}」的权限…文件多的项目要几分钟。`;
    case "done":
      return `「${path}」的权限已设置好，DSH 的「工作区可写」沙箱可以用了${extra}；刚才没跑成的命令让它再跑一次即可。`;
    case "failed":
      return `设置「${path}」的权限没成功：${extra}`;
  }
}

/** Studio's record of a folder it set up for DSH's write sandbox (kv `dsh-folder:<path, lower case>`). */
interface FolderRecord {
  setupAt: string;
  scannedAt: string;
  exes: number;
  backup?: string;
}

/** A set-up folder is scanned for new .exe files after a write session's turn, at most this often. */
const AUTO_SCAN_MS = 10 * 60_000;

interface ConfigOption {
  id: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: Array<{ value?: string; name?: string; description?: string; group?: string; options?: Array<{ value: string; name?: string; description?: string }> }>;
}

interface Waiting {
  approvalId: string;
  itemId: Id;
  options: Array<{ optionId: string; kind: string }>;
  answer(result: unknown): void;
}

interface Live {
  conn: AcpConnection;
  acpId: string;
  permission: DshPermissionMode;
  acknowledge?: () => void;
  /** Model and effort last set on the DSH session. */
  applied: { model?: string; effort?: string };
  inflight: boolean;
  /** Counts the prompts of this process: 停止's timer belongs to the one that was stopped. */
  turnSeq: number;
  /**
   * Messages sent while a turn runs (their rows `waiting`), sent together when it ends — also after 停止, as Claude's
   * and Codex's are (2026-11-02, plans/done/send-now.md). An error, the process going or archiving makes them 没送到.
   */
  queue: QueuedMessage[];
  /** 停止 went unanswered and Studio closed the process: the turn ends as stopped, not as an error. */
  killedOnStop?: boolean;
  /** DSH said at initialize that this process takes images (for `model`, its ACP agent's default). */
  images: boolean;
  /** A channel edit must never send images to a different endpoint from the running agent. */
  visionChannel?: string;
  visionRequest?: AbortController;
  /** ACP's selected model is per session. The global picker cache may be from another session. */
  initialModel?: string;
  /** Whether the last catalog we gave to this process declared this model image-capable. */
  declaredImages?: boolean;
  /** The session's model when the process started (its ACP agent's default); undefined = DSH's own default. */
  model: string | undefined;
  transcript: DshTranscript;
  waiting: Map<string, Waiting>;
  idleTimer: NodeJS.Timeout | null;
  /** When the running turn's speed was last read from DSH's log. */
  measuredAt: number;
  /** A turn DSH runs by itself, outside any prompt of Studio's (a goal's next round), and the timer that ends it. */
  auto: { timer: NodeJS.Timeout | null; stopping?: boolean } | null;
  /** MCP 设置 (2026-11-04): the other MCP servers the process was given (session/new or resume), to tell a change. */
  mcpKey: string;
  /** The exact AMO MCP endpoint and session token registered into this DSH process at session/new or session/resume. */
  amoMcp: HttpMcpLaunch | null;
  goalTimer?: NodeJS.Timeout;
  goalReading?: Promise<SessionGoalState>;
  goalVersion?: number;
}

interface QueuedMessage {
  itemId: Id;
  text: string;
  images: ImageBlock[];
  question?: string;
}

/** An ACP inline image (prompt content). */
interface ImageBlock {
  type: "image";
  mimeType: string;
  data: string;
}

/** How often a running turn's speed is read again from DSH's log (on whatever update DSH sends next). */
const MEASURE_EVERY_MS = 15_000;
/** `logs/`: a log over LOG_MAX_BYTES is moved to `<label>.old.log` (the one before goes) when its process starts. */
const LOG_MAX_BYTES = 2 * 1024 * 1024;
const LOG_KEEP_DAYS = 30;
const DAY_MS = 24 * 60 * 60_000;

export function rotateLog(file: string, max = LOG_MAX_BYTES): void {
  try {
    if (statSync(file).size > max) renameSync(file, file.replace(/\.log$/, ".old.log"));
  } catch {
    // No log yet, or held by a process still writing it: it goes on growing until the next start.
  }
}

/**
 * DSH's stderr logs (`logs/`, one file per process label; 2026-11-04, 架构整理第 6 步): a file not written for
 * LOG_KEEP_DAYS goes, and an empty one (most `new-*.log`) after a day. A deleted session's log is not written again, so
 * it goes the same way. DSH's own records in `home/` are DSH's and never touched.
 */
export function pruneDshLogs(dir: string, now = Date.now()): number {
  if (!existsSync(dir)) return 0;
  let removed = 0;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".log")) continue;
    const file = join(dir, name);
    try {
      const st = statSync(file);
      const age = now - st.mtimeMs;
      if (age > LOG_KEEP_DAYS * DAY_MS || (st.size === 0 && age > DAY_MS)) {
        rmSync(file, { force: true });
        removed++;
      }
    } catch {
      // In use or gone: next start.
    }
  }
  return removed;
}

/** How far a turn in DSH's log may start from Studio's turn and still be taken for it (backfillStats). */
const BACKFILL_SLACK_MS = 5000;

/**
 * DSH tells over ACP neither when a turn it runs by itself starts nor when it ends (2026-11-03, 问题 #13): the quiet
 * after a reply that ends it (the user: 60 s; DSH sends a message only once its model call is written, so tens of
 * seconds between two updates are normal), and after anything else (a model call still thinking).
 */
const AUTO_QUIET_MS = 60_000;
const AUTO_STALL_MS = 10 * 60_000;
/** After 停止 on such a turn: it ends this long after DSH's last update. */
const AUTO_STOP_MS = 3000;

export abstract class DshRuntime extends RuntimeBase implements SessionRuntimeApi {
  hasBackgroundWork(sessionId: Id): boolean {
    const live = this.live.get(sessionId);
    return this.starting.has(sessionId) || this.goalMutations.has(sessionId) || !!(live?.inflight || live?.auto || live?.queue.length || live?.waiting.size || live?.visionRequest);
  }

  private readonly vision = new DeepSeekVision();
  private readonly channelIds = new WeakMap<AcpConnection, { id: string; declaredImages: boolean }>();
  private readonly live = new Map<Id, Live>();
  private readonly goalBridges = new WeakMap<AcpConnection, DshGoalBridge>();
  private readonly catalogOwners = new WeakMap<AcpConnection, string>();
  private readonly goalMutations = new Map<Id, Promise<unknown>>();
  private readonly goalStops = new Map<Id, number>();
  /** Sessions whose process is being started or resumed. */
  private readonly starting = new Map<Id, Promise<Live>>();
  private closing = false;
  private readonly folderAccess: FolderAccess | null;
  /** Each session's folder-access notice in this run, and each folder's permissions as last read. */
  private readonly folderNotices = new Map<Id, Id>();
  private readonly folderChecks = new Map<string, Promise<FolderAccessState | null>>();
  /** The setup or scan on each folder (by lower-cased path) in this run: running, or how the last one went. */
  private readonly folderJobs = new Map<string, { job: "setup" | "scan" | "revert"; state: "running" | "done" | "failed"; error?: string }>();
  /** DSH's own subagents, from their logs (2026-11-06; ACP sends nothing of them). */
  private readonly subagents: DshSubagents;

  constructor(private readonly options: DshRuntimeOptions) {
    super(options.store, "dsh", options.now, options.profiles);
    this.subagents = new DshSubagents({ core: this.makeCore(), home: join(options.dir, "home"), turnRef: (id) => this.live.get(id)?.transcript.turnRef() ?? {} });
    this.folderAccess =
      options.folderAccess !== undefined ? options.folderAccess : options.agent || process.platform !== "win32" ? null : windowsFolderAccess(join(options.dir, "acl-backup"));
    // The last Host stopped mid-turn: the turn is over (its process went with the Host), and what waited for it was
    // never read (没送到).
    for (const s of this.store.listSessions()) {
      if (s.runtime === "dsh" && s.goal?.status === "active") this.updateSession(s.id, { goal: { ...s.goal, status: "paused", lastReason: "DSH 进程恢复后需明确继续目标。" } });
      if (s.runtime !== "dsh" || !inTurn(s.status)) continue;
      this.settleLeftovers(s.id, { approvals: true, restart: true });
      this.setStatus(s.id, "interrupted");
    }
  }

  // ---- operations -------------------------------------------------------------------------------------------------

  async getGoal(sessionId: Id): Promise<SessionGoalState> {
    const session = this.requireSession(sessionId);
    if (session.runtime !== "dsh") return { goal: null, unavailable: "这个 Agent 尚未接入 DSH Goal。" };
    if (session.archivedAt) return { goal: session.goal ?? null, capabilities: DSH_GOAL_CAPABILITIES, note: DSH_GOAL_NOTE };
    const live = await this.ensureLive(session);
    return this.readGoal(sessionId, live);
  }

  setGoal(sessionId: Id, input: SessionGoalUpdate, beforeDispatch?: () => void): Promise<SessionGoalState> {
    const stop = this.goalStops.get(sessionId) ?? 0;
    return this.goalMutation(sessionId, async () => {
      if (input.tokenBudget !== undefined) throw Object.assign(new Error("DSH 原生 Goal 使用续跑轮数预算，不支持 Token 预算。"), { code: "bad_request" });
      const session = this.writable(sessionId);
      if (session.runtime !== "dsh") throw Object.assign(new Error("这不是 DSH 会话。"), { code: "bad_request" });
      if (input.status !== "paused" && inTurn(session.status) && ["inquiry", "notification"].includes(currentMessagePurpose(this.store, sessionId))) throw Object.assign(new Error("当前询问或通知尚未结束，请等这一轮结束后再开启 Goal。"), { code: "bad_request" });
      // Pausing must still reach an existing Goal after its thread has lost permission to start new work.
      const existing = input.status === "paused" ? this.live.get(sessionId) : undefined;
      const live = existing ?? await this.ensureLive(session);
      const selectedPermission = dshPermissionMode(this.requireSession(sessionId).options.permission);
      if (input.status !== "paused" && live.permission !== selectedPermission && selectedPermission !== "danger-full-access" && live.permission !== "read-only") throw Object.assign(new Error("DSH 保存的是会话创建时的权限，不能用更严格的新权限开启 Goal；请新建对应权限的会话。"), { code: "read_only" });
      await this.applyOptions(sessionId, live);
      if (input.status !== "paused") await this.verifyDeliveryTools(this.requireSession(sessionId), live, "work", false);
      this.writable(sessionId);
      beforeDispatch?.();
      if (input.status !== "paused") this.assertNativeAccess(this.requireSession(sessionId), live);
      if (input.status !== "paused" && stop !== (this.goalStops.get(sessionId) ?? 0)) throw Object.assign(new Error("会话已停止，这次待开启的 Goal 已取消。"), { code: "bad_request" });
      if (input.status !== "paused") queueMessagePurpose(this.store, sessionId, "work", inTurn(this.requireSession(sessionId).status));
      const bridge = this.goalBridges.get(live.conn);
      if (!bridge) throw new Error("当前 DSH 未提供原生 Goal 桥接。");
      live.goalVersion = (live.goalVersion ?? 0) + 1;
      try { await bridge.call("set", input); }
      finally {
        // A lost response is not evidence that create failed; Stop must fence and compensate that case too.
        if (input.status !== "paused" && stop !== (this.goalStops.get(sessionId) ?? 0)) await this.pauseNativeGoal(sessionId);
      }
      if (input.status !== "paused" && stop !== (this.goalStops.get(sessionId) ?? 0)) throw Object.assign(new Error("会话已停止，这次待开启的 Goal 已取消。"), { code: "bad_request" });
      if (input.status === "paused" && live.auto) { live.auto.stopping = true; this.armAutoEnd(sessionId, live); }
      const state = await this.readGoal(sessionId, live, true);
      this.pollGoal(sessionId, live);
      return state;
    });
  }

  clearGoal(sessionId: Id): Promise<SessionGoalState> {
    this.goalStops.set(sessionId, (this.goalStops.get(sessionId) ?? 0) + 1);
    return this.goalMutation(sessionId, async () => {
      const session = this.writable(sessionId), live = this.live.get(sessionId) ?? await this.ensureLive(session);
      this.writable(sessionId);
      const bridge = this.goalBridges.get(live.conn);
      if (!bridge) throw new Error("当前 DSH 未提供原生 Goal 桥接。");
      live.goalVersion = (live.goalVersion ?? 0) + 1;
      await bridge.call("clear");
      return this.readGoal(sessionId, live, true);
    });
  }

  private goalMutation<T>(sessionId: Id, fn: () => Promise<T>): Promise<T> {
    const pending = (this.goalMutations.get(sessionId) ?? Promise.resolve()).then(fn, fn);
    this.goalMutations.set(sessionId, pending);
    void pending.finally(() => { if (this.goalMutations.get(sessionId) === pending) this.goalMutations.delete(sessionId); }).catch(() => undefined);
    return pending;
  }

  private readGoal(sessionId: Id, live: Live, fresh = false): Promise<SessionGoalState> {
    if (!fresh && live.goalReading) return live.goalReading;
    const version = live.goalVersion ?? 0;
    const pending = (async (): Promise<SessionGoalState> => {
      const bridge = this.goalBridges.get(live.conn);
      if (!bridge) return { goal: null, unavailable: "当前 DSH 未提供原生 Goal 桥接。", capabilities: DSH_GOAL_CAPABILITIES };
      try {
        const state = dshGoalState(live.acpId, await bridge.call("get"));
        if (this.live.get(sessionId) !== live || version !== (live.goalVersion ?? 0)) return { goal: this.store.getSession(sessionId)?.goal ?? null, capabilities: DSH_GOAL_CAPABILITIES, note: DSH_GOAL_NOTE };
        if (state.goal?.status === "active" && live.idleTimer) { clearTimeout(live.idleTimer); live.idleTimer = null; }
        if (JSON.stringify(this.requireSession(sessionId).goal ?? null) !== JSON.stringify(state.goal)) {
          this.updateSession(sessionId, { goal: state.goal });
          this.publish({ type: "session.goal", sessionId, goal: state.goal });
        }
        return state;
      } catch (error) {
        if (/ENOENT|ECONNREFUSED|尚未就绪/.test(String(error))) return { goal: null, unavailable: "当前 DSH 未加载 Goal 桥接；请更新 DSH，并在会话空闲后重新开启会话。", capabilities: DSH_GOAL_CAPABILITIES };
        throw error;
      }
    })();
    live.goalReading = pending;
    void pending.finally(() => { if (live.goalReading === pending) live.goalReading = undefined; }).catch(() => undefined);
    return pending;
  }

  private pollGoal(sessionId: Id, live: Live): void {
    if (live.goalTimer) clearTimeout(live.goalTimer);
    if (this.closing || this.live.get(sessionId) !== live) return;
    live.goalTimer = setTimeout(() => {
      void this.readGoal(sessionId, live).catch((error: unknown) => this.emit("log", `DSH Goal read failed: ${String(error)}`)).finally(() => this.pollGoal(sessionId, live));
    }, this.store.getSession(sessionId)?.goal?.status === "active" || live.inflight || live.auto ? 1000 : 10000);
    live.goalTimer.unref();
  }

  private async pauseNativeGoal(sessionId: Id): Promise<void> {
    this.goalStops.set(sessionId, (this.goalStops.get(sessionId) ?? 0) + 1);
    const live = this.live.get(sessionId);
    if (!live) return;
    const bridge = this.goalBridges.get(live.conn);
    if (!bridge) return;
    bridge.stopPendingActivations();
    live.goalVersion = (live.goalVersion ?? 0) + 1;
    const native = await bridge.call("get");
    if (native?.phase === "active") await bridge.call("set", { status: "paused" });
    await this.readGoal(sessionId, live, true);
  }

  async startSession(input: Parameters<SessionRuntimeApi["startSession"]>[0]): Promise<Session> {
    const profile = this.profile(input.profileId);
    // A channel's own model when none was picked (DSH's catalog id, `deepseek-official/<model>`).
    const options = this.sessionPolicy.newChatOptions(this.store, input.taskId, profile.id, "dsh", { ...(profile.model && !input.options?.model ? { model: profile.model } : {}), ...input.options });
    const bot = this.sessionPolicy.isBotTask(this.store, input.taskId);
    input.beforeStart?.();
    const scope = { taskId: input.taskId, options, ...input.managedPeer };
    const permission = this.launchPermission(scope);
    const readOnly = permission === "read-only";
    const cwd = input.cwd ?? input.workspace.path;
    const extra = bot || readOnly || this.workspaceOnly(scope) || taskExecutionPermission(this.store, input.taskId) || this.sessionPolicy.taskExecutor(this.store, input.taskId) ? { list: [], key: "", skipped: [] } : this.extraMcp({ workspaceId: input.workspace.id, cwd, ...(options.mcp ? { mcp: options.mcp } : {}) });
    const conn = this.spawn(cwd, profile, permission, `new-${Date.now()}`, options.model);
    const token = this.options.identities?.issue(bot, this.channelIds.has(conn) ? "vision" : undefined);
    let session: Session;
    let image = false;
    let initialModel: string | undefined;
    let amoMcp: HttpMcpLaunch | null = null;
    try {
      image = (await this.initialize(conn)).image;
      input.beforeDispatch?.();
      this.assertLaunchAccess(scope, permission, extra);
      amoMcp = this.amoMcpLaunch(token);
      const created = await this.connectWithExtras(extra, servers => conn.request<{ sessionId: string; configOptions?: ConfigOption[] }>("session/new", { cwd, mcpServers: [...this.mcpServers(amoMcp), ...servers] }));
      this.remember(conn, created.configOptions, profile);
      initialModel = selectedModel(created.configOptions);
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
    if (token) this.options.identities!.bind(token, session.id);
    // DSH persists its original sandbox in its own session. Options alone cannot prove an old session is read-only.
    this.recordStart(session, permission);
    const live = this.adopt(session, conn, {}, permission, image, options.model, amoMcp);
    live.initialModel = initialModel;
    live.mcpKey = extra.key;
    this.reportSkipped(session.id, extra);
    await this.applyOptions(session.id, live);
    if (input.text) await this.sendMessage(session.id, input.text, [], { purpose: input.firstMessagePurpose, ...(input.communication ? { communication: input.communication } : {}), beforeDispatch: input.beforeDispatch, confirmedEarly: input.confirmedEarly });
    return this.store.getSession(session.id)!;
  }

  async sendMessage(sessionId: Id, text: string, images: readonly Attachment[] = [], options: SendOptions = {}): Promise<{ mode: SendMode }> {
    const session = this.writable(sessionId);
    this.checkGoalPurpose(session, options.purpose);
    this.assertInquiryReadOnly(session, options.purpose);
    // Read the images first: a missing file fails the send before anything is shown or queued.
    const blocks = imageBlocks(images);
    if (!session.title) this.updateSession(sessionId, { title: (text || "图片").slice(0, 60) });
    const shown = images.map((a) => ({ id: a.id, path: a.path }));
    return this.deliver(session, blocks, text, options, (mode, live, delivery) => {
      const item = { type: "user" as const, text, ...(options.fromPerson ? { fromPerson: true } : {}), ...(options.purpose ? { messagePurpose: options.purpose } : {}), ...(options.communication ? { communication: options.communication } : {}), ...(options.responsibilityFollowUp ? { responsibilityFollowUp: options.responsibilityFollowUp } : {}), ...(shown.length ? { images: shown } : {}), ...(delivery ? { delivery } : {}) };
      // Queued: shown in the running turn (as Claude's queued messages are), so that turn still reads as running.
      return this.appendItem(sessionId, item, mode === "queue" ? { method: "user/queued", ...live.transcript.turnRef() } : { method: "user" }).id;
    });
  }

  /**
   * One message into the session's process: a turn starts, or it waits for the running one to end (`waiting`). `item`
   * makes its row (or brings one back, for 重新发送 and Studio's inbox) and returns its id. `now` (立即发送 from the
   * composer, or B's): the running turn gives way to it (sendNow).
   */
  private async deliver(session: Session, blocks: ImageBlock[], text: string, options: SendOptions, item: (mode: SendMode, live: Live, delivery: UserDelivery | undefined) => Id): Promise<{ mode: SendMode }> {
    this.checkGoalPurpose(session, options.purpose);
    const sessionId = session.id;
    this.assertExecutionReady(sessionId, options.purpose, options.confirmedEarly);
    let live = await this.ensureLive(session, options.purpose ?? "work", options.confirmedEarly);
    if (blocks.length && !live.inflight) {
      options.beforeDispatch?.();
      live = await this.takesImages(session, live);
    }
    options.beforeDispatch?.();
    this.checkGoalPurpose(this.requireSession(session.id), options.purpose);
    if (live.inflight) {
      const itemId = item("queue", live, "waiting");
      live.queue.push({ itemId, text, images: blocks, question: blocks.length ? options.skillText : undefined });
      if (options.now === true) await this.sendNow(sessionId, itemId);
      return { mode: "queue" };
    }
    // DSH going on by itself: that turn ends here; DSH takes the message in when its step is done.
    if (live.auto) this.endAuto(sessionId, live, "end_turn", true);
    const itemId = item("start", live, "held");
    await this.prompt(sessionId, live, text, blocks, [itemId], options.beforeDispatch, options.confirmedEarly, options.skillText);
    return { mode: "start" };
  }

  /**
   * 立即发送 on a waiting message (2026-11-04; ACP cannot steer a running turn): the turn is cancelled — DSH's own
   * cancel, as 停止 does, approvals waiting are cancelled with it — and the waiting messages go at once as the next turn.
   */
  async sendNow(sessionId: Id, itemId: Id): Promise<void> {
    this.writable(sessionId);
    const live = this.live.get(sessionId);
    if (!live?.inflight || !live.queue.some((q) => q.itemId === itemId)) return;
    this.assertCurrentMessage(sessionId, itemId);
    for (const w of live.waiting.values()) this.settleWaiting(sessionId, live, w, "cancelled");
    live.conn.notify("session/cancel", { sessionId: live.acpId });
  }

  /** 重新发送 a message DSH never read (没送到), or one of Studio's inbox: the same row goes again, with its `images`. */
  async resend(sessionId: Id, itemId: Id, images: readonly Attachment[] = [], options: SendOptions = {}): Promise<{ mode: SendMode }> {
    const session = this.writable(sessionId);
    const it = this.store.getItem(itemId);
    if (it?.type !== "user" || it.sessionId !== sessionId) throw Object.assign(new Error(`message ${itemId} not found`), { code: "not_found" });
    this.checkGoalPurpose(session, it.messagePurpose ?? options.purpose);
    this.assertInquiryReadOnly(session, it.messagePurpose ?? options.purpose);
    if (it.delivery !== "unsent" && it.delivery !== "held") return { mode: this.live.get(sessionId)?.inflight ? "queue" : "start" };
    if ((it.images?.length ?? 0) !== images.length || images.some((image, i) => image.id !== it.images?.[i]?.id)) throw visionError("原消息的图片不完整，请重新添加图片。");
    return this.deliver(session, imageBlocks(images), it.text, options, (_mode, _live, delivery) => {
      this.assertCurrentMessage(sessionId, itemId);
      this.updateItem(itemId, (x) => (x.type === "user" ? withDelivery(x, delivery) : x));
      return itemId;
    });
  }

  /** DSH resumes the sandbox saved with its session; a message flag cannot safely narrow an older writable one. */
  private assertInquiryReadOnly(session: Session, purpose?: SendOptions["purpose"]): void {
    // A channel handoff clears pendingHandoff before sendMessage. A new native thread
    // is checked again in prompt(), after its read-only launch has been recorded.
    if (!session.runtimeRef && this.readOnlyTask(session)) return;
    const isReadOnlyThread = !!session.runtimeRef && this.launchPermission(session) === "read-only" &&
      (this.store.getKv(`dsh-session-readonly:${session.id}`)?.value === session.runtimeRef || this.store.getKv(`dsh-lead-readonly:${session.id}`)?.value === session.runtimeRef);
    if (session.runtimeRef && this.readOnlyTask(session) && !isReadOnlyThread) {
      throw Object.assign(new Error("当前任务已收紧为只读，原有可写 DSH 线程无法可靠收紧，请新开只读会话继续。"), { code: "read_only" });
    }
    if ((purpose === "inquiry" || currentMessagePurpose(this.store, session.id) === "inquiry") && !isReadOnlyThread) {
      throw Object.assign(new Error("这个 DSH 会话保存的是可写权限，无法保证本轮只读询问；消息未发送。请在只读 DSH 会话中询问，或由主控明确以 work/reopen 继续工作。"), { code: "read_only" });
    }
  }

  private checkGoalPurpose(session: Session, purpose?: SendOptions["purpose"]): void {
    if (session.goal?.status === "active" && (purpose === "inquiry" || purpose === "notification")) throw Object.assign(new Error("Goal 正在持续执行，请先暂停，再处理只读询问或通知。"), { code: "bad_request" });
  }

  /** Never substitute the built-in key or endpoint for a relay, or an API key for a desktop sign-in. */
  private imageChannel(profile: ModelProfile, explicitApi = false): VisionChannel | undefined {
    if ((!explicitApi && this.usesAccount(profile)) || !profile.credentialId) return;
    const key = this.options.credentials.read(profile.credentialId);
    if (!key) return;
    if (!profile.custom) return { id: profile.id, key, baseUrl: DEEPSEEK_API, models: ["deepseek-flash", "deepseek-v4-pro"] };
    const provider = profile.provider && this.options.providers?.[profile.provider];
    if (!provider || !provider.baseUrl) return;
    return { id: profile.id, key, baseUrl: provider.baseUrl, models: provider.models ?? ["deepseek-flash", "deepseek-v4-pro"], implicitModels: !provider.models };
  }

  private fallbackFor(session: Session): VisionChannel | undefined {
    const source = this.profile(session.profileId);
    const grant = source.custom && source.provider && this.options.providers?.[source.provider]?.visionFallback;
    if (!grant || grant.profileId === source.id) return;
    const target = this.options.profiles.find((p) => p.id === grant.profileId && (p.id === "dsh-deepseek" || p.custom && p.runtime === "dsh"));
    const fallback = target && this.imageChannel(target, true);
    return fallback?.baseUrl === grant.baseUrl ? fallback : undefined;
  }

  private visionOptions(session: Session, live: Live, followUp = false) {
    const fallback = this.fallbackFor(session);
    return { fallback, followUp, validate: () => {
      this.checkImageSession(session, live);
      const current = this.fallbackFor(session);
      if (fallback && (!current || visionId(current) !== visionId(fallback))) throw visionError("备用看图渠道已更改，请重新发送图片。");
    } };
  }

  private imageTarget(session: Session, live: Live) {
    const profile = this.profile(session.profileId);
    const channel = this.imageChannel(profile);
    if ((channel && visionId(channel)) !== live.visionChannel) throw visionError("当前渠道配置已变更，请在本轮结束后重新发送图片。");
    const route = session.options.model && this.routeAllowed(profile, session.options.model) ? session.options.model : live.initialModel ?? profile.model;
    const model = (route ?? "").replace(/^deepseek-official\//, "");
    const own = this.ownModels(profile);
    if (own && !own.includes(model)) throw visionError("当前型号已不在渠道列表中，请重新选择型号后发送图片。");
    return { channel, model };
  }

  /** Only refresh this idle agent when its handshake was for another model or a newly discovered alias. */
  private async takesImages(session: Session, live: Live): Promise<Live> {
    const profile = this.profile(session.profileId);
    const channel = this.imageChannel(profile);
    const changed = (channel && visionId(channel)) !== live.visionChannel;
    if (changed && (live.auto || session.goal?.status === "active")) throw visionError("渠道配置已变更，请先暂停 Goal 再发送图片。");
    if (changed) {
      await this.release(session.id);
      live = await this.ensureLive(this.writable(session.id));
    }
    const { model } = this.imageTarget(session, live);
    if (profile.custom && channel && model) {
      if (live.visionRequest) throw visionError("正在处理另一张图片，请稍后重试。");
      const controller = live.visionRequest = new AbortController();
      try { await this.vision.supports(channel, model, controller.signal); controller.signal.throwIfAborted(); }
      catch (error) { if (controller.signal.aborted) throw visionError("已停止图片检测。"); throw error; }
      finally { if (live.visionRequest === controller) live.visionRequest = undefined; }
      this.checkImageSession(session, live);
    }
    const discovered = channel && this.ownModels(profile) && !live.images && !live.declaredImages && this.vision.cached(channel, model) === true;
    if ((session.options.model !== live.model || discovered) && !live.inflight && !live.auto && session.goal?.status !== "active") {
      await this.release(session.id);
      live = await this.ensureLive(this.writable(session.id));
    }
    this.checkImageSession(session, live);
    if (!channel && (!live.images || live.model !== session.options.model)) throw visionError(`${model || "这个型号"} 不收图片，请换成能看图的型号，例如 DeepSeek-V4.1-Flash，再发。`);
    return live;
  }

  private checkImageSession(session: Session, live: Live): void {
    const current = this.writable(session.id);
    if (this.closing || this.live.get(session.id) !== live || !live.conn.alive || session.options.model !== current.options.model || current.profileId !== session.profileId || session.cwd !== current.cwd || session.workspaceId !== current.workspaceId) throw visionError("看图期间会话或型号已变更，请重新发送。");
    this.imageTarget(current, live);
  }

  /** Also used for a focused follow-up or a screenshot the agent saved inside its workspace. */
  async viewImage(sessionId: Id, args: Record<string, unknown>): Promise<string> {
    const session = this.writable(sessionId), live = this.live.get(sessionId);
    if (session.runtime !== "dsh" || !live || (!live.inflight && !live.auto) || live.visionRequest || this.sessionPolicy.isBotTask(this.store, session.taskId)) throw visionError("只能在当前 DSH 会话工作时查看图片。");
    const { channel, model } = this.imageTarget(session, live);
    if (!channel || !model) throw visionError("当前登录方式没有可用的同渠道视觉助手。");
    const input = visionToolSchema.parse(args);
    this.assertExecutionReady(sessionId, currentMessagePurpose(this.store, sessionId));
    const images = visionFiles(this.store, session, input.images, channel.baseUrl);
    const controller = live.visionRequest = new AbortController();
    try {
      const result = await this.vision.describe(channel, model, images, input.question, controller.signal, this.visionOptions(session, live, true));
      this.checkImageSession(session, live);
      return result;
    } finally { if (live.visionRequest === controller) live.visionRequest = undefined; }
  }

  private readonly modelProbes = new Map<ModelProfile, { route: string; ready: Promise<unknown> }>();

  async choices(profileId: Id, refresh = false): Promise<ProfileChoices> {
    const profile = this.profile(profileId);
    const own = this.ownModels(profile);
    let config = refresh && !own ? null : this.cachedOptions(profile);
    const base = { profileId, permissions: DSH_PERMISSIONS, defaultPermission: DSH_DEFAULT_PERMISSION };
    // Older Hosts could cache the other sign-in's catalog when a probe finished after a switch.
    if (config && !own) {
      const models = this.modelsOf(profile, config);
      if (models.length) return { ...base, models, source: "cli" };
      config = null;
    }
    if (!config) {
      // Asked on this profile's own sign-in (a third-party channel's key, or the built-in one's account or key).
      const route = this.optionsKey(profile);
      let pending = this.modelProbes.get(profile);
      if (!pending || pending.route !== route) {
        const ready = this.probe(profile).finally(() => {
          if (this.modelProbes.get(profile)?.ready === ready) this.modelProbes.delete(profile);
        });
        pending = { route, ready };
        this.modelProbes.set(profile, pending);
      }
      try { await pending.ready; }
      catch (err) { if (refresh && !own) throw this.explain(err); }
      config = this.cachedOptions(profile);
    }
    // A channel with its own model names: those (the efforts are DSH's).
    if (own) return { ...base, models: channelModels(own, profile.model, config), source: "builtin" };
    return { ...base, models: config ? this.modelsOf(profile, config) : [], source: config ? "cli" : "builtin" };
  }

  /**
   * Model and effort go to DSH before the next turn. A new permission restarts the session's process (at once when it
   * is idle, else once the running turn ends), which is all an older DSH needed. DSH 0.2 writes the permission a session
   * starts with into the session itself and keeps it across restarts (2026-10-22: a session switched to 完全访问 went on
   * asking after a stop and 继续), so: 完全访问 applies only to subsequent processes, keeping earlier approvals pending.
   * A stricter permission cannot reach a session that
   * has started, and the session says so.
   */
  async setOptions(sessionId: Id, options: SessionOptions): Promise<Session> {
    return this.goalMutation(sessionId, () => this.setGoalOptions(sessionId, options));
  }

  private async setGoalOptions(sessionId: Id, options: SessionOptions): Promise<Session> {
    const before = this.requireSession(sessionId);
    options = this.sessionPolicy.updatedChatOptions(this.store, before, options);
    const from = dshPermissionMode(before.options.permission);
    const to = dshPermissionMode(options.permission);
    if (from !== to && to !== "danger-full-access" && before.runtimeRef) {
      throw Object.assign(new Error("DSH 已启动的会话无法可靠收紧权限，请使用较低权限新开会话。"), { code: "conflict" });
    }
    const updated = this.updateSession(sessionId, { options });
    const live = this.live.get(sessionId);
    if (from !== to && before.runtimeRef) {
      const message = "已切到完全访问，下一轮生效。本轮已有的申请仍需单独处理。";
      this.appendItem(sessionId, { type: "notice", level: "info", message }, { method: "dsh/permission", ...(live?.inflight ? live.transcript.turnRef() : {}) });
    }
    if (!live) return updated;
    // ACP's modelControl applies from the next model step, including the native driver's automatic rounds.
    // Waiting for endAuto is too late: another native round can start without returning through Studio.
    if (before.goal?.status === "active") {
      if (from !== to && to !== "danger-full-access") await this.pauseNativeGoal(sessionId);
      try { await this.applyOptions(sessionId, live); }
      catch (error) { await this.pauseNativeGoal(sessionId).catch(() => undefined); throw error; }
    }
    // Not while DSH goes on by itself either: a restart would cut it off (it restarts when that turn ends).
    if (!live.inflight && !live.auto) {
      if (live.permission !== to) await this.release(sessionId);
      else await this.applyOptions(sessionId, live).catch((err: unknown) => this.emit("log", `dsh set options failed for ${sessionId}: ${String(err)}`));
    }
    return updated;
  }

  async usage(): Promise<AccountUsage | null> {
    return null;
  }

  /** ACP has no titles: only Studio's changes. */
  async rename(sessionId: Id, title: string): Promise<Session> {
    this.requireSession(sessionId);
    return this.updateSession(sessionId, { title });
  }

  async interrupt(sessionId: Id, options: { expectedTurnId?: string } = {}): Promise<void> {
    if (options.expectedTurnId && this.live.get(sessionId)?.transcript.turnRef().turnId !== options.expectedTurnId) return;
    this.live.get(sessionId)?.visionRequest?.abort();
    // Goal pause is independent of ACP's prompt queue and cancels DSH's native continuation authority.
    if (!options.expectedTurnId) {
      try { await this.pauseNativeGoal(sessionId); } catch (error) { this.emit("log", `DSH Goal pause failed during stop: ${String(error)}`); }
    }
    const live = this.live.get(sessionId);
    // The native driver may have started before ACP's first visible update; cancel the exact session regardless.
    if (options.expectedTurnId && live?.transcript.turnRef().turnId !== options.expectedTurnId) return;
    if (live?.conn.alive) live.conn.notify("session/cancel", { sessionId: live.acpId });
    // A turn DSH runs by itself: session/cancel without a prompt stops DSH's own work (its ACP cancel()). The turn
    // ends shortly after DSH's last update, so what it still sends while stopping stays in it.
    if (live?.auto && !live.inflight) {
      for (const w of live.waiting.values()) this.settleWaiting(sessionId, live, w, "cancelled");
      live.conn.notify("session/cancel", { sessionId: live.acpId });
      live.auto.stopping = true;
      this.armAutoEnd(sessionId, live);
      return;
    }
    if (!live?.inflight) return;
    // What waits for the turn goes on after it, as with Claude and Codex (the user, 2026-11-02: 停止 sends what waits).
    for (const w of live.waiting.values()) this.settleWaiting(sessionId, live, w, "cancelled");
    live.conn.notify("session/cancel", { sessionId: live.acpId });
    // 停止's fallback (2026-11-04): a DSH stuck in a command or a model call that does not end the prompt has its
    // process closed; what waited for the turn becomes 没送到 (a process that had to be killed may be stuck again).
    const grace = this.options.stopGraceMs ?? STOP_GRACE_MS;
    const turn = live.turnSeq;
    this.armStopGrace(sessionId, grace, () => this.live.get(sessionId) === live && live.inflight && live.turnSeq === turn, () => {
      live.killedOnStop = true;
      this.appendItem(sessionId, { type: "notice", level: "warning", message: `点了停止 ${Math.round(grace / 1000)} 秒后 DSH 还没停下（它可能卡在某个命令上），Studio 关掉了它的进程。发一条消息即可接着对话。` }, { method: "dsh/stop", ...live.transcript.turnRef() });
      live.conn.kill();
    }, "closing its process");
  }

  async fork(): Promise<Session> {
    throw Object.assign(new Error("DSH 会话不能分支（DSH 的 ACP 不支持 fork）"), { code: "bad_request" });
  }

  async archive(sessionId: Id): Promise<Session[]> {
    const ids = new Set<Id>([sessionId]);
    for (let size = -1; size !== ids.size;) { size = ids.size; for (const s of this.store.listSessions()) if (s.parentId && ids.has(s.parentId)) ids.add(s.id); }
    for (const id of ids) if (this.live.has(id)) await this.pauseNativeGoal(id);
    const changed = this.archiveTree(sessionId);
    await this.finishArchive(changed);
    return changed;
  }

  async finishArchive(sessions: readonly Session[]): Promise<void> {
    for (const s of sessions) await this.release(s.id);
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
    if (!live || !w) throw new Error(`approval ${approvalId} is not pending`);
    this.settleWaiting(sessionId, live, w, decision === "accept" && this.canApprove(this.requireSession(sessionId), live) ? "allow" : "reject");
  }

  async answerQuestion(): Promise<void> {
    throw new Error("DSH sessions ask no questions through Studio");
  }

  async attachInfo(): Promise<{ url: string; token: string; threadId: string }> {
    throw Object.assign(new Error("DSH 会话不能在终端打开"), { code: "bad_request" });
  }

  setWriter(sessionId: Id, writer: Session["writer"]): Session {
    return this.updateSession(sessionId, { writer });
  }

  /**
   * 设置 → 模型 →「检查」: starts DSH, initializes, opens a session in a scratch folder and closes it. No model call.
   * The result (and the models DSH offers) is kept.
   */
  async check(): Promise<DshCheck> {
    const resolved = this.options.agent ? null : resolveDsh(this.store);
    const launch = resolved && !("error" in resolved) ? resolved : null;
    const at = this.now().toISOString();
    const result = (ok: boolean, message: string): DshCheck => {
      const c: DshCheck = { ok, at, message, version: launch?.version ?? null, commit: launch?.commit ?? null, ...(launch ? { kind: launch.kind } : {}) };
      this.store.setKv(DSH_CHECK_KEY, JSON.stringify(c));
      return c;
    };
    if (resolved && "error" in resolved) return result(false, resolved.error);
    try {
      const { protocolVersion, models } = await this.probe(null);
      const how = this.usesAccount(null) ? " · 用桌面版登录的 DeepSeek 账号" : "";
      return result(true, `可用 · ACP ${protocolVersion} · ${models} 个型号${how}`);
    } catch (err) {
      return result(false, `不能用：${this.explain(err).message}`);
    }
  }

  /** Starts DSH for `profile` (null: the built-in one) and opens a session, no model call; keeps the models it offers. */
  private async probe(profile: ModelProfile | null): Promise<{ protocolVersion: number; models: number }> {
    if (!this.options.agent && readDshSource(this.store) !== "clone") {
      await prepareDshDesktop(this.options.env ?? process.env, readDshDesktopPath(this.store));
      if (this.closing) throw new Error("Host 正在关闭。");
    }
    const probe = join(this.options.dir, "probe");
    mkdirSync(probe, { recursive: true });
    let conn: AcpConnection | null = null;
    try {
      conn = this.spawn(probe, profile, "workspace-write", "check");
      const init = await this.initialize(conn);
      const created = await conn.request<{ sessionId: string; configOptions?: ConfigOption[] }>("session/new", { cwd: probe, mcpServers: [] }, 60_000);
      this.remember(conn, created.configOptions, profile);
      await conn.request("session/close", { sessionId: created.sessionId }, 30_000).catch(() => undefined);
      return { protocolVersion: init.protocolVersion, models: created.configOptions ? this.modelsOf(profile, created.configOptions).length : 0 };
    } finally {
      await conn?.close(5_000);
    }
  }

  /** Host shutdown: every DSH process ends (its sessions resume on the next message). */
  async closeAll(): Promise<void> {
    this.closing = true;
    await Promise.all([...this.live.keys()].map((id) => this.release(id)));
    this.subagents.close();
  }

  /** A DSH subagent's session is shown from DSH's log: its parent talks to it (DSH's send_message). */
  protected override writable(id: Id): Session {
    const s = super.writable(id);
    if (s.kind === "sub") throw Object.assign(new Error("DSH 的子 agent 不能单独接收消息，请在父会话里继续"), { code: "read_only" });
    return s;
  }

  // ---- processes --------------------------------------------------------------------------------------------------

  private spawn(cwd: string, profile: ModelProfile | null, permission: DshPermissionMode, label: string, model?: string): AcpConnection {
    const env: NodeJS.ProcessEnv = agentNetworkEnv(this.store, { ...shellHelpEnv(this.store), ...withoutHostEnv(this.options.env ?? process.env), [DSH_HOME_ENV]: join(this.options.dir, "home"), [DSH_PERMISSION_ENV]: permission });
    // A model of the other sign-in (picked before 设置 changed it) is not asked for: the agent starts on its default.
    const usable = model && this.routeAllowed(profile, model) ? model : undefined;
    let patch: string | null;
    const catalogOwner = this.optionsKey(profile);
    if (catalogOwner === DSH_ACCOUNT_OPTIONS_KEY) {
      // The DSH desktop app's DeepSeek account (2026-11-03): its credentials file, no key.
      const file = dshAccountFile(this.options.env ?? process.env);
      if (!dshAccountSignedIn(file)) throw Object.assign(new Error(ACCOUNT_SIGN_IN), { code: "bad_request" });
      patch = this.accountPatch(file, usable);
    } else {
      const credentialId = this.credentialOf(profile);
      const key = credentialId ? this.options.credentials.read(credentialId) : null;
      if (key) env[DSH_KEY_ENV] = key;
      else if (profile?.credentialId) throw Object.assign(new Error(profile.custom ? `这个渠道还没有 Key（设置 → 模型 →「${profile.label}」→ 编辑）` : NO_KEY), { code: "bad_request" });
      // A third-party channel: its address. (DSH reads it from the launch environment, which outranks a project's .env.)
      const baseUrl = profile?.provider ? this.options.providers?.[profile.provider]?.baseUrl : undefined;
      if (baseUrl) env[DSH_BASE_URL_ENV] = baseUrl;
      patch = profile ? (this.catalogPatch(profile, usable) ?? (usable ? this.modelPatch(usable) : null)) : null;
    }
    let command: string;
    let args: string[];
    if (this.options.agent) {
      command = this.options.agent.command;
      args = [...this.options.agent.args];
    } else {
      const launch = resolveDsh(this.store, env, false);
      if ("error" in launch) throw Object.assign(new Error(launch.error), { code: "bad_request" });
      command = launch.command;
      args = [...launch.args, ...DSH_ACP_ARGS];
      Object.assign(env, launch.env);
    }
    this.sessionPolicy.guardAgentShell(this.store, cwd, env);
    const goalBridge = new DshGoalBridge(this.options.dir, patch);
    env[DSH_GOAL_BRIDGE_ENV] = goalBridge.environment();
    if (!this.options.agent) args.push("--patch", goalBridge.patch);
    else if (patch) args.push("--patch", patch);
    const logFile = join(this.options.dir, "logs", `${label}.log`);
    rotateLog(logFile);
    const conn = new AcpConnection({ command, args, cwd, env, logFile }, (method, params) => this.onRequest(method, params));
    this.catalogOwners.set(conn, catalogOwner);
    this.goalBridges.set(conn, goalBridge);
    const channel = profile && this.imageChannel(profile);
    if (channel) this.channelIds.set(conn, { id: visionId(channel), declaredImages: this.vision.cached(channel, (usable ?? profile?.model ?? "").replace(/^deepseek-official\//, "")) === true });
    conn.on("exit", () => goalBridge.close());
    return conn;
  }

  /** ACP's handshake; `image`: whether the agent takes inline images (for the model it starts on). */
  private async initialize(conn: AcpConnection): Promise<{ protocolVersion: number; image: boolean }> {
    const init = await conn.request<{ protocolVersion: number; agentCapabilities?: { promptCapabilities?: { image?: boolean } } }>("initialize", { protocolVersion: ACP_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, 120_000);
    if (init.protocolVersion !== ACP_VERSION) throw new Error(`DSH 说的是 ACP ${init.protocolVersion}，Studio 只会 ACP ${ACP_VERSION}`);
    return { protocolVersion: init.protocolVersion, image: init.agentCapabilities?.promptCapabilities?.image === true };
  }

  private recordStart(session: Session, permission: DshPermissionMode) {
    if (!session.runtimeRef) return;
    if (permission === "danger-full-access") this.store.setKv(`dsh-full-access:${session.id}`, session.runtimeRef);
    if (permission === "workspace-write") this.store.setKv(`dsh-workspace-write:${session.id}`, session.runtimeRef);
    if (permission !== "read-only") return;
    this.store.setKv(`dsh-lead-readonly:${session.id}`, session.runtimeRef);
    this.store.setKv(`dsh-session-readonly:${session.id}`, session.runtimeRef);
  }

  /** DSH persists the original sandbox. A new environment or edited session options cannot narrow it. */
  private assertNativeAccess(session: Session, live?: Live): void {
    if (!session.runtimeRef) return;
    const read = this.store.getKv(`dsh-lead-readonly:${session.id}`)?.value === session.runtimeRef;
    const workspace = this.store.getKv(`dsh-workspace-write:${session.id}`)?.value === session.runtimeRef;
    if (this.readOnlyTask(session) && (!read || live && live.permission !== "read-only")) {
      throw Object.assign(new Error("原 DSH 线程无法可靠收紧权限，请新开只读会话继续。"), { code: "read_only" });
    }
    if (this.workspaceOnly(session) && (!read && !workspace || live?.permission === "danger-full-access" || live?.mcpKey)) {
      throw Object.assign(new Error("无法核实原 DSH 线程按标准开发限制运行，请新开工作区可写会话。"), { code: "read_only" });
    }
  }

  /** The session's process, started and resumed when there is none. */
  private ensureLive(session: Session, purpose?: SendOptions["purpose"], confirmedEarly?: readonly Id[]): Promise<Live> {
    const existing = this.live.get(session.id);
    this.assertNativeAccess(session, existing);
    if (existing?.conn.alive) return Promise.resolve(existing);
    const pending = this.starting.get(session.id);
    if (pending) return pending;
    const p = (async () => {
      const workspace = this.store.getWorkspace(session.workspaceId);
      if (!workspace) throw new Error(`workspace ${session.workspaceId} not found`);
      const cwd = session.cwd ?? workspace.path;
      const permission = this.launchPermission(session);
      const extra = this.extraMcp(session.id);
      const conn = this.spawn(cwd, this.profile(session.profileId), permission, session.id, session.options.model);
      let image = false;
      let initialModel: string | undefined;
      let active = session;
      let amoMcp: HttpMcpLaunch | null = null;
      try {
        image = (await this.initialize(conn)).image;
        if (purpose || session.goal?.status === "active") this.assertExecutionReady(session.id, session.goal?.status === "active" ? "work" : purpose, confirmedEarly);
        const latest = this.requireSession(session.id);
        this.assertNativeAccess(latest);
        this.assertLaunchAccess(latest, permission, extra);
        const token = this.options.identities?.tokenFor(session.id, this.sessionPolicy.isBotTask(this.store, session.taskId));
        amoMcp = this.amoMcpLaunch(token);
        if (!session.runtimeRef) {
          const created = await this.connectWithExtras(extra, servers => conn.request<{ sessionId: string; configOptions?: ConfigOption[] }>("session/new", { cwd, mcpServers: [...this.mcpServers(amoMcp), ...servers] }));
          this.remember(conn, created.configOptions, this.profile(session.profileId));
          initialModel = selectedModel(created.configOptions);
          active = this.updateSession(session.id, { runtimeRef: created.sessionId });
          this.recordStart(active, permission);
        } else {
          const resumed = await this.connectWithExtras(extra, servers => conn.request<{ configOptions?: ConfigOption[] }>("session/resume", { sessionId: session.runtimeRef, cwd, mcpServers: [...this.mcpServers(amoMcp), ...servers] }));
          this.remember(conn, resumed.configOptions, this.profile(session.profileId));
          initialModel = selectedModel(resumed.configOptions);
        }
      } catch (err) {
        conn.kill();
        throw this.explain(err);
      }
      const live = this.adopt(active, conn, {}, permission, image, active.options.model, amoMcp);
      live.initialModel = initialModel;
      live.mcpKey = extra.key;
      this.reportSkipped(active.id, extra);
      await this.applyOptions(active.id, live);
      return live;
    })().finally(() => this.starting.delete(session.id));
    this.starting.set(session.id, p);
    return p;
  }

  private adopt(session: Session, conn: AcpConnection, applied: Live["applied"], permission: DshPermissionMode, images: boolean, model: string | undefined, amoMcp: HttpMcpLaunch | null): Live {
    const live: Live = { conn, acpId: session.runtimeRef!, permission, applied, inflight: false, turnSeq: 0, queue: [], images, model, transcript: new DshTranscript(this.makeCore(), session.id, this.folderOf(session.id), this.subagents), waiting: new Map(), idleTimer: null, measuredAt: 0, auto: null, mcpKey: "", amoMcp };
    this.live.set(session.id, live);
    const channel = this.channelIds.get(conn);
    live.visionChannel = channel?.id;
    live.declaredImages = channel?.declaredImages;
    this.goalBridges.get(conn)?.bind(live.acpId, conn.pid);
    this.pollGoal(session.id, live);
    conn.on("notification", (method, params) => {
      if (method !== "session/update") return;
      const p = params as { sessionId?: string; update?: AcpUpdate };
      if (this.live.get(session.id) !== live || p.sessionId !== live.acpId || !p.update) return;
      if (live.inflight && ["agent_message_chunk", "agent_thought_chunk", "tool_call"].includes(p.update.sessionUpdate)) live.acknowledge?.();
      if (!live.inflight) this.autonomous(session.id, live, p.update);
      live.transcript.update(p.update);
      if (live.auto) this.armAutoEnd(session.id, live);
      // DSH could not set its sandbox up on the folder: the fix is offered.
      if (p.update.sessionUpdate === "tool_call_update" && p.update.status === "failed") {
        const failed = grantFailurePath(`${toolOutput(p.update.content)}\n${typeof p.update.rawOutput === "string" ? p.update.rawOutput : JSON.stringify(p.update.rawOutput ?? "")}`);
        if (failed) this.offerFolderFix(session.id, failed);
      }
      // Now and then while a turn runs, its speed so far. 2026-10-27: on any update, not only usage_update — DSH sends
      // that about once a turn, at its start (the log still empty), so a long turn showed no speed until it ended.
      if ((live.inflight || live.auto) && Date.now() - live.measuredAt >= MEASURE_EVERY_MS) this.measure(live, live.transcript.turnItemId());
    });
    conn.on("exit", (code) => {
      live.visionRequest?.abort();
      if (live.goalTimer) clearTimeout(live.goalTimer);
      if (this.live.get(session.id) === live) this.live.delete(session.id);
      this.goalProcessStopped(session.id);
      // Its subagents ran in this process: what they last wrote is read, those still running stopped with it.
      this.subagents.stopTree(session.id);
      if (live.idleTimer) clearTimeout(live.idleTimer);
      if (!this.closing && live.inflight) this.emit("log", `DSH process of ${session.id} exited mid-turn (${code})`);
      // A turn DSH ran by itself is cut off with its process (a Host shutdown leaves it to the next start).
      if (!this.closing && live.auto) this.endAuto(session.id, live, "cancelled");
    });
    this.armIdle(session.id, live);
    // Before its first command: the folder's permissions let DSH set its write sandbox up.
    if (permission === "workspace-write") void this.checkFolder(session.id);
    return live;
  }

  // ---- the folder's permissions for DSH's write sandbox (folder-access.ts, 2026-10-23) ----------------------------

  private folderOf(sessionId: Id): string | undefined {
    const session = this.store.getSession(sessionId);
    return session?.cwd ?? (session ? this.store.getWorkspace(session.workspaceId)?.path : undefined);
  }

  private async checkFolder(sessionId: Id): Promise<void> {
    const path = this.folderOf(sessionId);
    if (!this.folderAccess || !path || this.folderNotices.has(sessionId)) return;
    let check = this.folderChecks.get(path);
    if (!check) this.folderChecks.set(path, (check = this.folderAccess.check(path)));
    const state = await check;
    if (state && (!state.ok || !this.folderRecord(path))) this.offerFolderFix(sessionId, path, state.ok ? "label" : "full-control");
  }

  /** The notice with 「修复文件夹权限」, once per session (DSH's error repeats on every command). */
  private offerFolderFix(sessionId: Id, failed: string, why: "full-control" | "label" = "full-control"): void {
    const path = this.folderOf(sessionId);
    // Only the session's own folder is fixed from here.
    if (!this.folderAccess || !path || path.toLowerCase() !== failed.toLowerCase()) return;
    const known = this.folderNotices.get(sessionId);
    const current = known ? this.store.getItem(known) : undefined;
    if (current?.type === "notice" && (current.action?.state === "offered" || current.action?.state === "running")) return;
    const body = { type: "notice" as const, level: "warning" as const, key: "folder-access", message: folderAccessMessage("offered", path, why), action: { kind: "folder-access" as const, path, state: "offered" as const } };
    if (current?.type === "notice") this.updateItem(current.id, (it) => (it.type === "notice" ? { ...it, ...body } : it));
    else this.folderNotices.set(sessionId, this.appendItem(sessionId, body, { method: "dsh/folder-access", ...(this.live.get(sessionId)?.transcript.turnRef() ?? {}) }).id);
  }

  /** 「设置权限」 on a session's notice: sets the session's folder up (setupFolder). */
  async fixFolderAccess(sessionId: Id): Promise<void> {
    const path = this.folderOf(sessionId);
    const notice = [...this.store.listItems(sessionId)].reverse().find((i) => i.type === "notice" && i.action?.kind === "folder-access");
    if (!this.folderAccess || !path || notice?.type !== "notice" || notice.action?.path.toLowerCase() !== path.toLowerCase()) {
      throw Object.assign(new Error("这个会话没有要修的文件夹权限"), { code: "bad_request" });
    }
    if (notice.action.state === "running" || notice.action.state === "done") return;
    if (!this.folderNotices.has(sessionId)) this.folderNotices.set(sessionId, notice.id);
    this.setupFolder(path);
  }

  /** Whether folders can be read and set up here (Windows). */
  get foldersAvailable(): boolean {
    return this.folderAccess !== null;
  }

  private folderRecord(path: string): FolderRecord | null {
    const kv = this.store.getKv(`dsh-folder:${path.toLowerCase()}`);
    if (!kv) return null;
    try {
      return JSON.parse(kv.value) as FolderRecord;
    } catch {
      return null;
    }
  }

  /** A folder as DSH's write sandbox needs it, or the setup or scan running or failed on it (FolderAccessStatus). */
  async folderStatus(path: string): Promise<Omit<FolderAccessStatus, "workspaceId" | "name" | "path">> {
    const job = this.folderJobs.get(path.toLowerCase());
    const record = this.folderRecord(path);
    const last = record ? { exes: record.exes, scannedAt: record.scannedAt, ...(record.backup ? { backup: record.backup } : {}) } : {};
    if (job?.state === "running") return { state: "running", job: job.job, ...last };
    if (!this.folderAccess) return { state: "unknown", ...last };
    // Read anew each time it is asked: the person may have changed them by hand.
    const check = this.folderAccess.check(path);
    this.folderChecks.set(path, check);
    const state = await check;
    const read = state ? { fullControl: state.ok, labelled: state.labelled } : {};
    if (job?.state === "failed") return { state: "failed", job: job.job, ...(job.error ? { error: job.error } : {}), ...read, ...last };
    return { state: !state ? "unknown" : state.ok && record ? "ready" : "unprepared", ...read, ...last };
  }

  /** Runs a setup or a scan on a folder, once at a time; the sessions on it whose notice offers the setup follow it. */
  private folderJob(path: string, job: "setup" | "scan" | "revert", work: (fa: FolderAccess) => Promise<string>): void {
    const fa = this.folderAccess;
    if (!fa) throw Object.assign(new Error("这台机器上 Studio 不处理文件夹权限（只在 Windows 上）"), { code: "bad_request" });
    const key = path.toLowerCase();
    if (this.folderJobs.get(key)?.state === "running") return;
    this.folderJobs.set(key, { job, state: "running" });
    const show = (state: "running" | "done" | "failed", extra = "") => {
      for (const id of this.folderNotices.values()) {
        const it = this.store.getItem(id);
        if (it?.type !== "notice" || it.action?.path.toLowerCase() !== key || it.action.state === "done") continue;
        this.updateItem(id, (x) => (x.type === "notice" && x.action ? { ...x, level: state === "done" ? "info" : "warning", message: folderAccessMessage(state, path, extra), action: { ...x.action, state } } : x));
      }
    };
    if (job === "setup") show("running");
    void work(fa)
      .then((done) => {
        this.folderJobs.set(key, { job, state: "done" });
        if (job === "setup") show("done", done);
      })
      .catch((err: unknown) => {
        this.folderChecks.delete(path);
        const error = err instanceof Error ? err.message : String(err);
        this.folderJobs.set(key, { job, state: "failed", error });
        if (job === "setup") show("failed", error);
        else this.emit("log", `dsh folder scan failed for ${path}: ${error}`);
      });
  }

  /**
   * Sets a folder up for DSH's write sandbox (folder-access.ts): the person's inherited full control (old permissions
   * saved first) when missing, DSH's Low label passed on, and every .exe back to Medium.
   */
  setupFolder(path: string): void {
    this.folderJob(path, "setup", async (fa) => {
      const before = await fa.check(path);
      if (!before) throw new Error(`读不到「${path}」的权限`);
      const backup = before.ok ? undefined : await fa.grant(path);
      // Just granted, the label DSH may have set on the folder alone can now reach what is in it.
      if (backup || !before.labelled) await fa.label(path);
      const exes = await fa.exes(path);
      const after = await fa.check(path);
      this.folderChecks.set(path, Promise.resolve(after));
      if (!after?.ok) throw new Error(`改过之后读回来，你对这个文件夹仍然没有可继承的完全控制${backup ? `（原来的权限备份在 ${backup}）` : ""}`);
      const at = new Date().toISOString();
      const old = this.folderRecord(path);
      const keep = backup ?? old?.backup;
      this.store.setKv(`dsh-folder:${path.toLowerCase()}`, JSON.stringify({ setupAt: at, scannedAt: at, exes, ...(keep ? { backup: keep } : {}) } satisfies FolderRecord));
      return `${exes ? `，项目里的 ${exes} 个 exe 已设回正常` : ""}${backup ? `。原来的权限备份在 ${backup}（在上一级文件夹里用 icacls /restore 可以放回去）` : ""}`;
    });
  }

  /**
   * 恢复原来的权限 (2026-10-26): undoes the setup (FolderAccess.revert) — DSH's sandbox entries and the Low label go,
   * and the full control Studio granted (when its backup says it did). The folder is no longer set up. A 工作区可写
   * session in it later sets DSH's own entry and label again.
   */
  revertFolder(path: string): void {
    const record = this.folderRecord(path);
    this.folderJob(path, "revert", async (fa) => {
      const backup = await fa.revert(path, !!record?.backup);
      this.store.setKv(`dsh-folder:${path.toLowerCase()}`, "");
      return backup;
    });
  }

  /** Scans a set-up folder for .exe files again (new ones from a build or a pull) and sets them back to Medium. */
  scanFolder(path: string): void {
    const record = this.folderRecord(path);
    if (!record) throw Object.assign(new Error("这个项目还没设置过权限，先「设置权限」"), { code: "bad_request" });
    this.folderJob(path, "scan", async (fa) => {
      const exes = await fa.exes(path);
      this.store.setKv(`dsh-folder:${path.toLowerCase()}`, JSON.stringify({ ...(this.folderRecord(path) ?? record), scannedAt: new Date().toISOString(), exes } satisfies FolderRecord));
      return "";
    });
  }

  /** After a write session's turn: a set-up folder not scanned for a while is scanned again (new .exe files). */
  private autoScan(sessionId: Id, live: Live): void {
    const path = this.folderOf(sessionId);
    if (!this.folderAccess || !path || live.permission !== "workspace-write") return;
    const record = this.folderRecord(path);
    if (!record || Date.now() - Date.parse(record.scannedAt) < (this.options.folderScanEveryMs ?? AUTO_SCAN_MS)) return;
    try {
      this.scanFolder(path);
    } catch {
      // Not set up after all: nothing to scan.
    }
  }

  /** Ends the session's process (when it is idle or archived, or for a new permission). */
  private async release(sessionId: Id): Promise<void> {
    const live = this.live.get(sessionId);
    if (!live) return;
    this.live.delete(sessionId);
    live.visionRequest?.abort();
    if (live.idleTimer) clearTimeout(live.idleTimer);
    if (live.goalTimer) clearTimeout(live.goalTimer);
    for (const w of live.waiting.values()) this.settleWaiting(sessionId, live, w, "cancelled");
    // Archived or the Host closing mid-turn: what waited for the turn goes with the process.
    this.unsent(live);
    if (live.conn.alive) {
      await live.conn.request("session/close", { sessionId: live.acpId }, 15_000).catch(() => undefined);
      await live.conn.close();
    }
    this.goalProcessStopped(sessionId);
  }

  private goalProcessStopped(sessionId: Id): void {
    const session = this.store.getSession(sessionId);
    if (session?.goal?.status === "active") {
      const goal = { ...session.goal, status: "paused" as const, lastReason: "DSH 进程已关闭，需明确继续目标。" };
      this.updateSession(sessionId, { goal });
      this.publish({ type: "session.goal", sessionId, goal });
    }
  }

  private armIdle(sessionId: Id, live: Live): void {
    if (live.idleTimer) clearTimeout(live.idleTimer);
    live.idleTimer = null;
    if (live.inflight || live.auto || this.store.getSession(sessionId)?.goal?.status === "active") return;
    live.idleTimer = setTimeout(() => {
      if (!live.inflight && !live.auto && this.store.getSession(sessionId)?.goal?.status !== "active" && this.live.get(sessionId) === live) void this.release(sessionId);
    }, this.options.idleMs ?? 20 * 60_000);
    live.idleTimer.unref();
  }

  // ---- turns ------------------------------------------------------------------------------------------------------

  /**
   * DSH has no system prompt, so the launch instructions (shared worktree, lead rules, Bot identity and skills) ride on a
   * prompt. They used to lead every prompt (~1 KB each turn); since 2026-12-10 they go again only when they changed, the
   * DSH session changed, or the context shrank since the last turn (DSH compacted it and may have summarized them away).
   * Returns undefined when this prompt need not carry them; revert() makes the next prompt send them again.
   */
  private launchDue(session: Session, parts: readonly (string | undefined)[]): { revert(): void } | undefined {
    const content = parts.filter(Boolean).join("\n\n");
    if (!content) return undefined;
    const key = `dsh-launch-delivered:${session.id}`; // kv: fingerprint and context use of the last launch note sent
    const turn = this.store.findItems(session.id, "turn", {}, { newest: true, limit: 5 })
      .find((item) => item.type === "turn" && typeof item.usage?.context === "number");
    const context = turn?.type === "turn" ? turn.usage?.context : undefined;
    let last: { version?: string; context?: number } = {};
    try { last = JSON.parse(this.store.getKv(key)?.value ?? "{}") as typeof last; } catch { /* resend below */ }
    const version = createHash("sha256").update(communicationEpoch(this.store, session)).update(content).digest("hex");
    const compacted = context !== undefined && last.context !== undefined && context < last.context;
    const value = JSON.stringify({ version, ...(context !== undefined ? { context } : {}) });
    this.store.setKv(key, value);
    if (last.version === version && !compacted) return undefined;
    return { revert: () => { if (this.store.getKv(key)?.value === value) this.store.deleteKv(key); } };
  }

  private async prompt(sessionId: Id, live: Live, text: string, images: readonly ImageBlock[] = [], sent: readonly Id[] = [], beforeDispatch?: () => void, confirmedEarly?: readonly Id[], question?: string): Promise<void> {
    live.inflight = true;
    live.turnSeq++;
    live.killedOnStop = false;
    if (live.idleTimer) clearTimeout(live.idleTimer);
    await this.applyOptions(sessionId, live).catch((err: unknown) => this.emit("log", `dsh set options failed for ${sessionId}: ${String(err)}`));
    // Role or archive may have changed while the CLI was applying options. Check again with no await before prompt.
    let botParts: readonly string[] | undefined;
    let imageNote = "";
    let imageRefs = "";
    let origin: string | undefined;
    try {
      const purpose = mergeMessagePurposes(sent.map((id) => {
        const row = this.store.getItem(id);
        return row?.type === "user" ? row.messagePurpose ?? "work" : "work";
      }));
      await this.verifyDeliveryTools(this.writable(sessionId), live, purpose, true);
      botParts = await this.botContextParts(sessionId, sent);
      if (images.length) {
        const session = this.writable(sessionId);
        for (const id of sent) this.assertCurrentMessage(sessionId, id, confirmedEarly);
        beforeDispatch?.();
        this.checkImageSession(session, live);
        const { channel, model } = this.imageTarget(session, live);
        if (channel) origin = visionOrigin(session, channel.baseUrl);
        if (session.options.model && this.routeAllowed(this.profile(session.profileId), session.options.model) && live.applied.model !== session.options.model) throw visionError("DSH 未完成型号切换，图片未发送，请重试。");
        const native = live.images && live.model === session.options.model && (!channel || this.vision.cached(channel, model) !== false);
        if (native && channel && live.amoMcp && !this.sessionPolicy.isBotTask(this.store, session.taskId)) {
          // When the person later switches to Pro, the native history no longer contains image pixels.
          imageRefs = `${imageReferences(this.store, sent)}\n\n`;
        }
        if (!native) {
          if (!channel || !model) throw visionError("当前型号无法接收图片，请换用支持看图的型号。");
          const controller = live.visionRequest = new AbortController();
          this.setStatus(sessionId, "running");
          try {
            const observation = await this.vision.describe(channel, model, images, question ?? "", controller.signal, this.visionOptions(session, live));
            controller.signal.throwIfAborted();
            this.checkImageSession(session, live);
            const refs = live.amoMcp && !this.sessionPolicy.isBotTask(this.store, session.taskId) ? imageReferences(this.store, sent) : "";
            imageNote = `\n\n${refs}\n${observation}`;
            images = [];
          } catch (error) {
            if (controller.signal.aborted) throw visionError("已停止看图，原消息可重新发送。");
            throw error;
          } finally { if (live.visionRequest === controller) live.visionRequest = undefined; }
        }
      }
      const current = this.writable(sessionId);
      for (const id of sent) this.assertCurrentMessage(sessionId, id, confirmedEarly);
      beforeDispatch?.();
      for (const id of sent) { const row = this.store.getItem(id); this.checkGoalPurpose(current, row?.type === "user" ? row.messagePurpose : undefined); }
      if (sent.length) {
        const rows = sent.map((id) => this.store.getItem(id));
        queueMessagePurpose(this.store, sessionId, purpose, false, rows.every(isBotConversationInput));
      }
      this.assertInquiryReadOnly(current, purpose);
      this.assertNativeAccess(current, live);
    } catch (err) {
      live.inflight = false;
      this.unsent(live);
      this.armIdle(sessionId, live);
      const reason = err instanceof Error ? err.message : String(err);
      let failed = false;
      for (const id of sent) this.updateItem(id, (row) => {
        if (row.type !== "user" || row.delivery === "expired") return row;
        failed = true;
        return { ...withDelivery(row, "unsent"), deliveryReason: reason };
      });
      this.setStatus(sessionId, failed ? "error" : "idle");
      throw err;
    }
    for (const id of sent) this.updateItem(id, (it) => {
      if (it.type !== "user") return it;
      const delivered = withDelivery(it, undefined);
      return origin && it.images?.length ? { ...delivered, images: it.images.map((image) => ({ ...image, visionOrigin: origin })) } : delivered;
    });
    for (const id of sent) this.messagePurposeConsumed(sessionId, id);
    live.transcript.openTurn();
    bindCommunicationTurn(this.store, sessionId, sent, live.transcript.turnItemId());
    for (const id of sent.filter(tracksInboxTurn)) {
      this.updateItem(id, (it) => ({ ...it, raw: { runtime: "dsh", method: it.raw?.method ?? "user/inbox", itemId: id, ...live.transcript.turnRef() } }));
    }
    const session = this.requireSession(sessionId);
    const persona = this.sessionPolicy.botTaskInstructions(this.store, session.taskId);
    const saved = this.sessionPolicy.botSessionPrompt(this.store, sessionId);
    // Bot chats keep the persona in their saved launch prompt already; add it only when it is missing there.
    // ACP may read server instructions before its session token has been bound to the role card.
    const launch = [saved, persona && !sent.some((id) => id.startsWith("bot-request:")) && !saved?.includes(persona) ? persona : undefined,
      missingWorkGuidance("dsh", readExecutionPlanMode(this.store), saved, subagentGuidance(subagentPolicy(this.store, session), readSubagentLimit(this.store)))].filter(Boolean).join("\n\n");
    const { stable, reference } = splitBotReferences(botParts ?? [], launch);
    const botBlock = botContextBlock(stable, launch);
    const due = this.launchDue(session, [launch, botBlock]);
    if (due && launch) text = `${launch}\n\n${text}`;
    const bot = [due && botBlock, reference].filter(Boolean).join("\n\n");
    this.setStatus(sessionId, "running");
    // A resume accepts an environment even when the persisted sandbox differs. Only a matching creation
    // record and an answer from this ACP session establish which sandbox handled this prompt.
    const read = live.permission === "read-only", full = live.permission === "danger-full-access";
    const key = read ? "dsh-lead-readonly:" : full ? "dsh-full-access:" : "dsh-workspace-write:";
    const verified = !!live.acpId && live.acpId === session.runtimeRef && this.store.getKv(key + session.id)?.value === live.acpId && (full || !live.mcpKey);
    const escalate = !read && !full && this.canApprove(session, live);
    const record = captureExecution(this.store, session, this.profile(session.profileId), live.transcript.turnItemId(), {
      mode: read ? "read-only" : full ? "full" : escalate ? "standard" : "limited", sandbox: live.permission,
      approval: escalate ? "on-request" : "never", reviewer: escalate ? "user" : undefined,
    }, { model: live.applied.model ?? live.initialModel, effort: live.applied.effort }, this.updateItem.bind(this));
    const acknowledge = () => record?.(verified);
    live.acknowledge = acknowledge;
    live.conn
      .request<{ stopReason?: string }>("session/prompt", { sessionId: live.acpId, prompt: [...(imageRefs ? [{ type: "text", text: imageRefs }] : []), ...(text ? [{ type: "text", text }] : []), ...(imageNote ? [{ type: "text", text: imageNote }] : []), ...(bot ? [{ type: "text", text: bot }] : []), ...images] }, 0)
      .then(
        (r) => {
          if (r.stopReason && r.stopReason !== "cancelled") acknowledge();
          return this.endTurn(sessionId, live, r.stopReason ?? "end_turn");
        },
        (err: unknown) => { due?.revert(); return this.endTurn(sessionId, live, "error", this.explain(err).message); },
      )
      .catch((err: unknown) => this.emit("log", `dsh turn end failed for ${sessionId}: ${String(err)}`));
    this.emit("message-delivered", sessionId, text);
  }

  private async endTurn(sessionId: Id, live: Live, stopReason: string, error?: string): Promise<void> {
    live.acknowledge = undefined;
    live.visionRequest?.abort();
    // The Host is closing: the turn is cut off, not failed — the next start settles it (and its waiting messages were
    // marked 没送到 by release).
    if (this.closing) return;
    // Closed after 停止 went unanswered (interrupt): a stopped turn, not an error.
    if (error && live.killedOnStop) {
      stopReason = "cancelled";
      error = undefined;
    }
    for (const w of live.waiting.values()) this.settleWaiting(sessionId, live, w, "cancelled");
    const turnItem = live.transcript.turnItemId();
    live.transcript.closeTurn(stopReason, error);
    // The turn's tokens and speed, from DSH's log; read again shortly in case its last lines were still being written.
    this.measure(live, turnItem);
    setTimeout(() => this.measure(live, turnItem), 2000).unref?.();
    live.inflight = false;
    this.autoScan(sessionId, live);
    if (error) {
      // 2026-11-04: they were dropped unseen; now 没送到, sent again by the person (重新发送).
      this.unsent(live);
      this.appendItem(sessionId, { type: "error", message: error }, { method: "session/prompt" });
      this.setStatus(sessionId, "error");
      this.armIdle(sessionId, live);
      return;
    }
    // A permission changed during the turn: its process ends now; the next message (or the queue) resumes it anew.
    const session = this.store.getSession(sessionId);
    // So did its MCP servers (MCP 设置): DSH takes them only at session/new or resume.
    if (session && (live.permission !== this.launchPermission(session) || this.mcpChanged(sessionId, live)) && this.live.get(sessionId) === live) {
      const queued = live.queue.splice(0);
      await this.release(sessionId);
      if (!queued.length) return this.setStatus(sessionId, "idle");
      try {
        for (const pending of queued) this.assertCurrentMessage(sessionId, pending.itemId);
        const first = this.store.getItem(queued[0]!.itemId);
        const fresh = await this.ensureLive(session, first?.type === "user" ? first.messagePurpose ?? "work" : "work");
        fresh.queue.push(...queued);
        const next = takeQueue(fresh)!;
        await this.promptQueued(sessionId, fresh, next);
      } catch (err) {
        // The new process did not come up: the messages are 没送到 and the session says why.
        for (const q of queued) this.updateItem(q.itemId, (it) => (it.type === "user" && it.delivery === "waiting" ? withDelivery(it, "unsent") : it));
        this.appendItem(sessionId, { type: "error", message: this.explain(err).message }, { method: "session/resume" });
        this.setStatus(sessionId, "error");
      }
      return;
    }
    if (live.queue.length && live.conn.alive && this.live.get(sessionId) === live) {
      const next = takeQueue(live)!;
      await this.promptQueued(sessionId, live, next);
      return;
    }
    // The process went (or was replaced) with messages still waiting: never read.
    this.unsent(live);
    this.setStatus(sessionId, "idle");
    this.armIdle(sessionId, live);
  }

  private async promptQueued(sessionId: Id, live: Live, next: NonNullable<ReturnType<typeof takeQueue>>): Promise<void> {
    try {
      if (next.images.length) {
        for (const id of next.items) this.assertCurrentMessage(sessionId, id);
        live = await this.takesImages(this.writable(sessionId), live);
      }
      await this.prompt(sessionId, live, next.text, next.images, next.items, undefined, undefined, next.question);
    } catch (error) {
      const reason = this.explain(error).message;
      for (const id of next.items) this.updateItem(id, (it) => it.type === "user" && it.delivery === "waiting" ? { ...withDelivery(it, "unsent"), deliveryReason: reason } : it);
      this.appendItem(sessionId, { type: "error", message: reason }, { method: "session/prompt" });
      this.setStatus(sessionId, "error");
    }
  }

  /** Messages waiting for the turn that this process will never send: 没送到 (重新发送 sends them again). */
  private unsent(live: Live): void {
    for (const q of live.queue.splice(0)) this.updateItem(q.itemId, (it) => (it.type === "user" && it.delivery === "waiting" ? withDelivery(it, "unsent") : it));
  }

  /**
   * DSH works with no prompt of Studio's running (2026-11-03, 问题 #13): a goal's next round starts by itself once the
   * turn before has ended. Before, those rows had no turn: the turn before kept them, its answer folded away with the
   * work after it, the session read as idle (no 停止, nothing in Focus) and its process was closed after the idle time
   * mid-goal. Now each such round is a turn: one opens on DSH's first update with none running; a reply followed
   * straight by a new model call (no tool between; a DSH turn ends on a message without tool calls) ends it and opens
   * the next; the last ends after a quiet spell (armAutoEnd), on the person's next message, 停止, or the process ending.
   */
  private autonomous(sessionId: Id, live: Live, u: AcpUpdate): void {
    const work = ((u.sessionUpdate === "agent_message_chunk" || u.sessionUpdate === "agent_thought_chunk") && !!blockText(u.content)) || (u.sessionUpdate === "tool_call" && !!u.toolCallId);
    if (!work) return;
    if (live.auto && !live.auto.stopping && live.transcript.endsRound(u)) this.endAuto(sessionId, live, "end_turn", true);
    if (live.auto) return;
    live.auto = { timer: null };
    if (live.idleTimer) clearTimeout(live.idleTimer);
    live.idleTimer = null;
    live.transcript.openTurn();
    this.setStatus(sessionId, "running");
  }

  /** When a turn DSH runs by itself is taken to be over, from its latest update on. */
  private armAutoEnd(sessionId: Id, live: Live): void {
    const auto = live.auto;
    if (!auto) return;
    if (auto.timer) clearTimeout(auto.timer);
    const ms = auto.stopping ? AUTO_STOP_MS : live.transcript.lastWasReply() ? (this.options.autoQuietMs ?? AUTO_QUIET_MS) : (this.options.autoStallMs ?? AUTO_STALL_MS);
    auto.timer = setTimeout(() => {
      if (live.auto !== auto) return;
      // A command still running or a question to the person: not over (their own updates arm this again).
      if (!auto.stopping && (live.waiting.size || live.transcript.toolsRunning())) return void this.armAutoEnd(sessionId, live);
      this.endAuto(sessionId, live, auto.stopping ? "cancelled" : "end_turn");
    }, ms);
    auto.timer.unref?.();
  }

  /** Ends the turn DSH ran by itself; `next`: another turn (DSH's next round, or the person's message) follows at once. */
  private endAuto(sessionId: Id, live: Live, stopReason: string, next = false): void {
    const auto = live.auto;
    if (!auto) return;
    if (auto.timer) clearTimeout(auto.timer);
    live.auto = null;
    const turnItem = live.transcript.turnItemId();
    live.transcript.closeTurn(stopReason);
    this.measure(live, turnItem);
    setTimeout(() => this.measure(live, turnItem), 2000).unref?.();
    if (next) return;
    // Idle after 停止 too, as after a stopped turn of Studio's (the turn itself says 已停止).
    this.setStatus(sessionId, "idle");
    if (this.live.get(sessionId) !== live) return;
    // A permission changed meanwhile: the process ends now (as after a turn of Studio's).
    const session = this.store.getSession(sessionId);
    if (session && live.permission !== this.launchPermission(session)) return void this.release(sessionId);
    this.armIdle(sessionId, live);
  }

  private async applyOptions(sessionId: Id, live: Live): Promise<void> {
    const session = this.store.getSession(sessionId);
    const opts = session?.options ?? {};
    const profile = (session && this.options.profiles.find((p) => p.id === session.profileId)) ?? null;
    // A channel with its own names: a model it does not list (picked before the list was set) stays on its default.
    const own = profile ? this.ownModels(profile) : null;
    const listed = !own || !opts.model || own.some((m) => `deepseek-official/${m}` === opts.model);
    // A model of the other sign-in (picked before 设置 changed it, 2026-11-03) stays on the default too.
    if (opts.model && listed && this.routeAllowed(profile, opts.model) && opts.model !== live.applied.model) {
      const value = dshModelValue(opts.model, this.cachedOptions(profile));
      const r = await live.conn.request<{ configOptions?: ConfigOption[] }>("session/set_config_option", { sessionId: live.acpId, configId: DSH_MODEL_OPTION, value });
      live.applied.model = opts.model;
      this.remember(live.conn, r.configOptions, profile);
    }
    if (opts.effort && opts.effort !== live.applied.effort) {
      const r = await live.conn.request<{ configOptions?: ConfigOption[] }>("session/set_config_option", { sessionId: live.acpId, configId: DSH_EFFORT_OPTION, value: opts.effort });
      live.applied.effort = opts.effort;
      this.remember(live.conn, r.configOptions, profile);
    }
  }

  /** `logs/` was never cleaned (2026-11-04, 架构整理第 6 步): see pruneDshLogs. */
  pruneLogs(now = Date.now()): number {
    return pruneDshLogs(join(this.options.dir, "logs"), now);
  }

  /**
   * Turns that ended without their tokens and speed (2026-10-27: until then Studio read only the first frame of DSH's
   * logs, so every DSH turn had none): read once from each session's log, matched to its turns by start time. One
   * session at a time, `gapMs` apart, so a Host just started is not held up. No model is called.
   */
  async backfillStats(gapMs = 200, stopping?: () => boolean): Promise<number> {
    const home = join(this.options.dir, "home");
    let filled = 0;
    for (const s of this.store.listSessions()) {
      if (s.runtime !== "dsh" || !s.runtimeRef) continue;
      const missing = this.store.findItems(s.id, "turn").filter((t) => t.type === "turn" && t.state !== "running" && !t.decode);
      if (!missing.length) continue;
      await new Promise((r) => setTimeout(r, gapMs));
      if (stopping?.()) break;
      try {
        const text = dshLogText(home, s.runtimeRef);
        if (text === null) continue;
        const stats = allTurnStats(text);
        const transcript = new DshTranscript(this.makeCore(), s.id);
        for (const t of missing) {
          if (t.type !== "turn") continue;
          const at = Date.parse(t.startedAt);
          const best = stats.reduce<DshTurnStats | null>((b, x) => (Math.abs(x.startedAt - at) < Math.abs((b?.startedAt ?? Infinity) - at) ? x : b), null);
          if (!best || Math.abs(best.startedAt - at) > BACKFILL_SLACK_MS || !best.decode) continue;
          transcript.applyStats(t.id, best);
          filled++;
        }
      } catch (err) {
        this.emit("log", `dsh stats backfill failed for ${s.id}: ${String(err)}`);
      }
    }
    return filled;
  }

  /** A turn's tokens and speed from DSH's own session log (ACP tells only the context size). */
  private measure(live: Live, turnItem: Id | null): void {
    if (!turnItem) return;
    live.measuredAt = Date.now();
    try {
      const stats = dshTurnStats(join(this.options.dir, "home"), live.acpId);
      if (stats) live.transcript.applyStats(turnItem, stats);
    } catch (err) {
      this.emit("log", `dsh turn stats failed for ${live.acpId}: ${String(err)}`);
    }
  }

  // ---- approvals --------------------------------------------------------------------------------------------------

  private async onRequest(method: string, params: unknown): Promise<unknown> {
    if (method !== "session/request_permission") throw new AcpError(`Studio does not handle ${method}`, -32601);
    const p = params as { sessionId?: string; toolCall?: { toolCallId?: string; title?: string; rawInput?: unknown }; options?: Array<{ optionId: string; kind: string; name?: string }> };
    const entry = [...this.live.entries()].find(([, l]) => l.acpId === p.sessionId);
    if (!entry) return { outcome: { outcome: "cancelled" } };
    const [sessionId, live] = entry;
    const session = this.requireSession(sessionId);
    if (!this.canApprove(session, live)) {
      const reject = (p.options ?? []).find((o) => o.kind === DSH_REJECT);
      return { outcome: reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" } };
    }
    const shown = live.transcript.approvalText(p.toolCall?.toolCallId, p.toolCall);
    const problem = shown.kind === "command" && this.sessionPolicy.agentCommandProblem(this.store, session.cwd, shown.summary);
    if (problem) {
      this.appendItem(sessionId, { type: "notice", level: "warning", message: problem }, { method });
      return { outcome: { outcome: "cancelled" } };
    }
    const approvalId = newId("ap");
    // A saved permission may only take effect when the old process has quit.
    const allow = (p.options ?? []).find((o) => o.kind === DSH_ALLOW);
    if (allow && live.permission === "danger-full-access" && dshPermissionMode(this.store.getSession(sessionId)?.options.permission) === "danger-full-access") {
      this.appendItem(sessionId, { type: "approval", approvalId, kind: shown.kind, summary: shown.summary, detail: [shown.detail, "完全访问：Studio 已直接同意"].filter(Boolean).join(" · "), state: "accepted" }, { method, ...(p.toolCall?.toolCallId ? { itemId: p.toolCall.toolCallId } : {}), ...live.transcript.turnRef() });
      return { outcome: { outcome: "selected", optionId: allow.optionId } };
    }
    return new Promise((resolve) => {
      const item = this.appendItem(sessionId, { type: "approval", approvalId, kind: shown.kind, summary: shown.summary, ...(shown.detail ? { detail: shown.detail } : {}), state: "pending" }, { method, ...(p.toolCall?.toolCallId ? { itemId: p.toolCall.toolCallId } : {}), ...live.transcript.turnRef() });
      live.waiting.set(approvalId, { approvalId, itemId: item.id, options: p.options ?? [], answer: resolve });
      this.setStatus(sessionId, "awaiting-approval");
    });
  }

  private settleWaiting(sessionId: Id, live: Live, w: Waiting, how: "allow" | "reject" | "cancelled"): void {
    live.waiting.delete(w.approvalId);
    const kind = how === "allow" ? DSH_ALLOW : DSH_REJECT;
    const option = w.options.find((o) => o.kind === kind);
    w.answer(how === "cancelled" || !option ? { outcome: { outcome: "cancelled" } } : { outcome: { outcome: "selected", optionId: option.optionId } });
    this.updateItem(w.itemId, (it) => (it.type === "approval" && it.state === "pending" ? { ...it, state: how === "allow" ? "accepted" : "declined" } : it));
    if (!live.waiting.size && (live.inflight || live.auto) && this.store.getSession(sessionId)?.status === "awaiting-approval") this.setStatus(sessionId, "running");
  }

  // ---- helpers ----------------------------------------------------------------------------------------------------

  private readOnlyTask(session: Pick<Session, "taskId" | "options" | "startedBy">): boolean {
    return session.options.permission === "read-only" || nonCodexLimit(this.store, session) === "read-only" ||
      this.sessionPolicy.isReadOnlyTask(this.store, session.taskId, "dsh", session.options);
  }

  private workspaceOnly(session: Pick<Session, "taskId" | "options" | "startedBy">): boolean {
    const mode = nonCodexLimit(this.store, session);
    return mode === "standard" || mode === "limited";
  }

  private launchPermission(session: Pick<Session, "taskId" | "options" | "startedBy">): DshPermissionMode {
    return this.readOnlyTask(session) ? "read-only" : this.workspaceOnly(session) ? "workspace-write" : dshPermissionMode(session.options.permission);
  }

  private assertLaunchAccess(session: Pick<Session, "taskId" | "options" | "startedBy">, permission: DshPermissionMode, extra: DshExtras): void {
    if (this.launchPermission(session) !== permission || extra.list.length && this.workspaceOnly(session)) {
      throw Object.assign(new Error("DSH 启动期间执行权限已变化，请重试。"), { code: "read_only" });
    }
  }

  private canApprove(session: Session, live: Live): boolean {
    try {
      this.assertNativeAccess(session, live);
      return live.permission !== "read-only" && !this.readOnlyTask(session) && nonCodexLimit(this.store, session) !== "limited" &&
        !taskExecutionPermission(this.store, session.taskId) && currentMessagePurpose(this.store, session.id) !== "inquiry";
    } catch { return false; }
  }

  /** The session's other MCP servers in ACP's shape, and a key to tell a change. */
  private async connectWithExtras<T>(extra: DshExtras, connect: (servers: unknown[]) => Promise<T>): Promise<T> {
    // Only DSH's exact diagnostic for an optional server can trigger another attempt.
    // Never expose raw ACP error data or silently remove the AMO endpoint.
    for (;;) {
      try { return await connect(extra.list.map(entry => entry.server)); }
      catch (err) {
        const detail = err instanceof AcpError ? (err.data as { details?: unknown } | null)?.details : undefined;
        const name = typeof detail === "string" && /^mcp-client\(([\w-]{1,32})\): initial connection or tool synchronization failed$/.exec(detail)?.[1];
        const index = name && name !== "amo" ? extra.list.findIndex(entry => entry.server.name === name) : -1;
        if (index < 0) throw err;
        extra.skipped.push(extra.list.splice(index, 1)[0]!.name);
      }
    }
  }

  private reportSkipped(sessionId: Id, extra: DshExtras) {
    if (extra.skipped.length) this.appendItem(sessionId, { type: "notice", level: "warning",
      message: `以下附加 MCP 未能启动，已跳过：${extra.skipped.join("、")}。请在设置 → MCP 检查命令路径或连接。` }, { method: "dsh/mcp" });
  }

  private extraMcp(target: Id | { workspaceId: Id; cwd: string; mcp?: Record<string, boolean> }, forLaunch = true): DshExtras {
    if (typeof target === "string") {
      const session = this.store.getSession(target);
      if (session && (this.workspaceOnly(session) || this.sessionPolicy.isBotTask(this.store, session.taskId) || this.readOnlyTask(session) || taskExecutionPermission(this.store, session.taskId) || this.sessionPolicy.taskExecutor(this.store, session.taskId))) return { list: [], key: "", skipped: [] };
    }
    let plan: McpLaunch | undefined;
    try {
      plan = this.options.mcpServers?.launch(target, false);
    } catch (err) {
      this.emit("log", `MCP servers for a DSH session could not be read: ${String(err)}`);
      return { list: [], key: "", skipped: [] };
    }
    if (!plan) return { list: [], key: "", skipped: [] };
    const cwd = typeof target === "string" ? this.folderOf(target) : target.cwd;
    const names = Object.keys(plan.explicit).sort();
    const extra: DshExtras = { key: names.length ? JSON.stringify(names.map(n => [n, plan.explicit[n]])) : "", list: [], skipped: [] };
    if (!forLaunch) return extra;
    const used = new Set(["amo", ...names.filter(n => /^[\w-]{1,32}$/.test(n))]);
    for (const name of names) {
      if (name === "amo") throw new Error("附加 MCP 不能使用保留名称 amo");
      let wire = name;
      if (!/^[\w-]{1,32}$/.test(name)) {
        // Match DSH's existing tool namespace so that prior tool references keep working.
        const slug = name.normalize("NFKD").replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 20) || "server";
        const prefix = slug + "_";
        wire = prefix + createHash("sha256").update(name).digest("hex").slice(0, 8);
        for (let i = 1; used.has(wire); i++) wire = prefix + createHash("sha256").update(name + ":" + i).digest("hex").slice(0, 10);
        used.add(wire);
      }
      try { extra.list.push({ name, server: acpServer(wire, plan.explicit[name]!, this.options.env ?? process.env, cwd) }); }
      catch (error) {
        if (!(error instanceof MissingMcpCommand)) throw error;
        extra.skipped.push(name);
      }
    }
    return extra;
  }

  private mcpChanged(sessionId: Id, live: Live): boolean {
    // A changed command is validated when the next process starts, so it cannot break the current turn's cleanup.
    return !!this.options.mcpServers && this.extraMcp(sessionId, false).key !== live.mcpKey;
  }

  /** MCP 设置: a change reaches the process when it next starts — now if it is idle, else once the turn ends. */
  async refreshMcp(sessionId: Id): Promise<McpApply> {
    const live = this.live.get(sessionId);
    if (!live) return "next-message";
    if (!this.mcpChanged(sessionId, live)) return "now";
    if (live.inflight || live.auto) return "after-turn";
    await this.release(sessionId);
    return "next-message";
  }

  private amoMcpLaunch(token: string | undefined): HttpMcpLaunch | null {
    const mcp = this.options.mcp?.();
    return mcp && token ? { url: mcp.url, token: mcp.token, sessionToken: token } : null;
  }

  private mcpServers(amoMcp: HttpMcpLaunch | null): unknown[] {
    if (!amoMcp) return [];
    return [{ type: "http", name: "amo", url: amoMcp.url, headers: [{ name: "Authorization", value: `Bearer ${amoMcp.token}` }, { name: MCP_SESSION_HEADER, value: amoMcp.sessionToken }] }];
  }

  private async verifyDeliveryTools(session: Session, live: Live, purpose: SendOptions["purpose"] | undefined, preTurn: boolean): Promise<void> {
    const tools = requiredDeliveryTools(this.store, session, purpose);
    if (!tools.length) return;
    const endpoint = this.options.mcp?.();
    const sessionToken = this.options.identities?.boundToken(session.id);
    if (!sameHttpMcpLaunch(live.amoMcp, endpoint, sessionToken)) {
      if (this.live.get(session.id) === live && !live.auto && (preTurn || !live.inflight)) await this.release(session.id);
      throw new DeliveryToolsError(tools, [], endpoint && sessionToken ? "DSH 会话进程未加载最新 AMO MCP，请重试" : "AMO MCP 未绑定会话");
    }
    await verifyHttpDeliveryTools(tools, endpoint, sessionToken, session, () => requiredDeliveryTools(this.store, this.writable(session.id), purpose));
  }

  /** Keeps what DSH offers, for the pickers; not from a channel with its own catalog (that is not DSH's own list). */
  private remember(conn: AcpConnection, config: ConfigOption[] | undefined, profile: ModelProfile | null): void {
    // A running ACP process keeps the sign-in it started with, even when the person changes Settings.
    const key = this.catalogOwners.get(conn);
    if (key && config?.length && !(profile && this.ownModels(profile)) && key === this.optionsKey(profile)) this.store.setKv(key, JSON.stringify(config));
  }

  /** Where the options DSH offers are kept: on the desktop app's account they are other models than with a key. */
  private optionsKey(profile: ModelProfile | null): string {
    return this.usesAccount(profile) ? DSH_ACCOUNT_OPTIONS_KEY : DSH_OPTIONS_KEY;
  }

  /** DSH's models on the profile's sign-in: the account's route on the account, the others with a key. */
  private modelsOf(profile: ModelProfile | null, config: readonly ConfigOption[]): ModelOption[] {
    const account = this.usesAccount(profile);
    return dshModels(config).filter((m) => m.id.startsWith(`${DSH_ACCOUNT_PROVIDER}/`) === account);
  }

  /** The site's own model names of a channel profile, or null (DSH's built-in catalog). */
  private ownModels(profile: ModelProfile): string[] | null {
    const models = profile.provider ? this.options.providers?.[profile.provider]?.models : undefined;
    return models?.length ? models : null;
  }

  /** A channel's catalog as a DSH patch file (written fresh for each process), or null when it has none. */
  private catalogPatch(profile: ModelProfile, selected?: string): string | null {
    const models = this.ownModels(profile);
    if (!models) return null;
    const own = (selected ?? profile.model)?.replace(/^deepseek-official\//, "");
    const first = own && models.includes(own) ? own : models[0]!;
    const channel = this.imageChannel(profile);
    const yaml = catalogPatchYaml(profile.label, models, first, (name) => channel ? this.vision.cached(channel, name) : knownImageInput(name));
    const dir = join(this.options.dir, "patches");
    mkdirSync(dir, { recursive: true });
    // Concurrent sessions on the same channel can start on different models.
    const file = join(dir, `${profile.provider}-${createHash("sha256").update(yaml).digest("hex").slice(0, 16)}.yml`);
    writeFileSync(file, yaml);
    return file;
  }

  /** The key of `profile` (null: 「检查」, which checks the first DSH profile, the built-in one). */
  private credentialOf(profile: ModelProfile | null): string | undefined {
    return profile?.credentialId ?? this.options.profiles.find((p) => p.runtime === "dsh" && p.credentialId)?.credentialId;
  }

  /**
   * Whether `profile` signs in with the DSH desktop app's account (设置 → 模型 → DeepSeek, 2026-11-03): only the
   * built-in DeepSeek (null: 「检查」, which checks it); a third-party channel always uses its own key.
   */
  private usesAccount(profile: ModelProfile | null): boolean {
    if (profile?.custom) return false;
    const credentialId = this.credentialOf(profile);
    let keySaved = false;
    try {
      keySaved = !!(credentialId && this.options.credentials.read(credentialId));
    } catch {
      keySaved = false;
    }
    return readDshAuth(this.store, keySaved) === "account";
  }

  /** Whether a model id belongs to the profile's sign-in: the account's route on the account, any other with a key. */
  private routeAllowed(profile: ModelProfile | null, id: string): boolean {
    return id.startsWith(`${DSH_ACCOUNT_PROVIDER}/`) === this.usesAccount(profile);
  }

  /** The desktop app's credentials and the ACP agent on the account's `model` (its default when none), as a DSH patch file. */
  private accountPatch(file: string, model: string | undefined): string {
    const name = model ? model.slice(DSH_ACCOUNT_PROVIDER.length + 1) : DSH_ACCOUNT_DEFAULT_MODEL;
    const dir = join(this.options.dir, "patches");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `account-${name.replace(/[^A-Za-z0-9._-]+/g, "_")}.yml`);
    writeFileSync(path, accountPatchYaml(file, name));
    return path;
  }

  /** The session's model as the ACP agent's default (DSH then says whether it takes images), as a DSH patch file. */
  private modelPatch(model: string): string | null {
    const cut = model.indexOf("/");
    if (cut <= 0) return null;
    const dir = join(this.options.dir, "patches");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `model-${model.replace(/[^A-Za-z0-9._-]+/g, "_")}.yml`);
    writeFileSync(file, modelPatchYaml(model.slice(0, cut), model.slice(cut + 1)));
    return file;
  }

  private cachedOptions(profile: ModelProfile | null): ConfigOption[] | null {
    try {
      const v = JSON.parse(this.store.getKv(this.optionsKey(profile))?.value ?? "null") as unknown;
      return Array.isArray(v) ? (v as ConfigOption[]) : null;
    } catch {
      return null;
    }
  }

  /** A readable error: DSH's own message, or what went wrong talking to it. */
  private explain(err: unknown): Error {
    if (err instanceof Error && (err as { code?: unknown }).code === "bad_request") return err;
    // DSH puts MCP startup failures in error.data, leaving only "Internal error" in message. Only recognize its
    // known diagnostic; arbitrary data can include request headers or credentials and must not enter the transcript.
    if (err instanceof AcpError && err.data && typeof err.data === "object") {
      const details = (err.data as { details?: unknown }).details;
      const mcp = typeof details === "string" ? /^mcp-client\(([A-Za-z0-9_.-]{1,64})\): initial connection or tool synchronization failed$/.exec(details) : null;
      if (mcp) return Object.assign(new Error(`DSH 的 MCP「${mcp[1]}」连接或同步工具失败：请检查该服务是否可用；暂时不用可在 设置 → MCP 中关闭后重试`), { code: "runtime_error" });
    }
    const message = err instanceof Error ? err.message : String(err);
    return Object.assign(new Error(message.startsWith("DSH") ? message : `DSH：${message}`), { code: "runtime_error" });
  }

  private profile(id: Id): ModelProfile {
    const p = this.options.profiles.find((x) => x.id === id);
    if (!p || (p.runtime !== "dsh" && p.id !== "dsh-deepseek")) throw new Error(`profile ${id} is not a DSH profile`);
    return p;
  }

}

function selectedModel(options?: ConfigOption[]): string | undefined {
  const value = options?.find((c) => c.id === DSH_MODEL_OPTION)?.currentValue;
  return value ? dshModelId(value) : undefined;
}

/** Images as ACP inline blocks, read now (a missing file fails the send before anything is shown or queued). */
function imageBlocks(images: readonly Attachment[]): ImageBlock[] {
  return images.map((a) => ({ type: "image", mimeType: a.mime, data: readFileSync(a.path).toString("base64") }));
}

/**
 * A DSH model value is a JSON route (`["deepseek-official","deepseek-v4-pro"]`); Studio's model id is the route
 * joined with "/" (`deepseek-official/deepseek-v4-pro`), which session options accept.
 */
export function dshModelId(value: string): string {
  try {
    const route = JSON.parse(value) as unknown;
    if (Array.isArray(route) && route.every((p) => typeof p === "string")) return route.join("/");
  } catch {
    // a plain value
  }
  return value;
}

/** The DSH value of a Studio model id: the offered value it stands for, else the route rebuilt from it. */
export function dshModelValue(id: string, config: readonly ConfigOption[] | null): string {
  const model = config?.find((c) => c.id === DSH_MODEL_OPTION);
  const offered = (model?.options ?? []).flatMap((o) => (o.options ? o.options.map((x) => x.value) : o.value ? [o.value] : []));
  // The route is the provider, then the model name, which may itself hold a "/" (a relay's `deepseek/deepseek-v4-pro`).
  const cut = id.indexOf("/");
  return offered.find((v) => dshModelId(v) === id) ?? (cut > 0 ? JSON.stringify([id.slice(0, cut), id.slice(cut + 1)]) : id);
}

/** Messages queued during a turn, as one: their texts one after another, all their images, and their rows. */
function takeQueue(live: Live): { text: string; images: ImageBlock[]; items: Id[]; question: string } | null {
  const queued = live.queue.splice(0);
  if (!queued.length) return null;
  return { text: queued.map((q) => q.text).filter(Boolean).join("\n\n"), images: queued.flatMap((q) => q.images), items: queued.map((q) => q.itemId), question: queued.map((q) => q.question).filter(Boolean).join("\n\n") };
}

/** The DSH patch that starts its ACP agent on `provider`/`model` (names JSON-quoted, which YAML reads as strings). */
export function modelPatchYaml(provider: string, model: string): string {
  return [
    "# Written by AMO Studio: the session's model as the ACP agent's default, so DSH says whether it takes images.",
    "- id: acp",
    "  config:",
    `    provider: ${JSON.stringify(provider)}`,
    `    model: ${JSON.stringify(model)}`,
    "",
  ].join("\n");
}

/**
 * The DSH patch that makes a channel's model names DSH's catalog on its DeepSeek route (`llm-deepseek` has no config
 * of its own to lose) and `first` the ACP agent's default. Names are JSON-quoted, which YAML reads as strings.
 */
export function catalogPatchYaml(label: string, models: readonly string[], first: string, supports = knownImageInput): string {
  return [
    `# Written by AMO Studio for the channel ${JSON.stringify(label)}: the site's own model names. Rewritten on every start.`,
    "- id: llm-deepseek",
    "  config:",
    "    models:",
    ...models.flatMap((m) => [`      - id: ${JSON.stringify(m)}`, ...(supports(m) ? ["        inputModalities: [text, image]"] : [])]),
    "- id: acp",
    "  config:",
    "    provider: deepseek-official",
    `    model: ${JSON.stringify(first)}`,
    "",
  ].join("\n");
}

/** A channel's own model names as Studio's models (`deepseek-official/<name>`), with the efforts DSH offers. */
export function channelModels(models: readonly string[], profileModel: string | null | undefined, config: readonly ConfigOption[] | null): ModelOption[] {
  const effort = config?.find((c) => c.id === DSH_EFFORT_OPTION);
  const efforts = (effort?.options ?? []).map((o) => o.value).filter((v): v is string => !!v);
  const ids = models.map((m) => `deepseek-official/${m}`);
  const def = profileModel && ids.includes(profileModel) ? profileModel : ids[0];
  return ids.map((id, i) => ({ id, label: models[i]!, efforts, ...(effort?.currentValue ? { defaultEffort: effort.currentValue } : {}), ...(id === def ? { isDefault: true } : {}) }));
}

/** DSH's model option as Studio's models; each gets the efforts DSH offers (it lists them for the current model). */
export function dshModels(config: readonly ConfigOption[]): ModelOption[] {
  const model = config.find((c) => c.id === DSH_MODEL_OPTION);
  const effort = config.find((c) => c.id === DSH_EFFORT_OPTION);
  const efforts = (effort?.options ?? []).map((o) => o.value).filter((v): v is string => !!v);
  const flat = (model?.options ?? []).flatMap((o) => (o.options ? o.options : o.value ? [{ value: o.value, name: o.name, description: o.description }] : []));
  return flat.map((o) => ({
    id: dshModelId(o.value),
    label: o.name ?? o.value,
    ...(o.description ? { description: o.description } : {}),
    efforts,
    ...(effort?.currentValue ? { defaultEffort: effort.currentValue } : {}),
    ...(o.value === model?.currentValue ? { isDefault: true } : {}),
  }));
}

interface DshExtras {
  key: string;
  list: Array<{ name: string; server: Record<string, unknown> }>;
  skipped: string[];
}
