// Core entities shared by Host, app and UI. See docs/next-gen-vision-architecture-2026-10.md and
// studio/design/interaction-notes.md for the meaning of each state.
import type { QuestionFields } from "./questions.js";
import type { SessionGoal } from "./goals.js";
import type { BotLeadAttribution, BotLeadTaskState } from "./bot-leads.js";
import type { PlannedTaskExecution } from "./worktree-integrations.js";
import type { TaskContextHint } from "./shared-context.js";

export type Id = string;
/** ISO-8601 timestamp. */
export type Timestamp = string;

/**
 * A project folder on this machine ("项目"). The common space is a built-in workspace (`builtin: "common"`): tasks and
 * sessions with no project picked run in its folder, and the UI never lists it as a project (design/structure.md).
 */
export interface Workspace {
  id: Id;
  name: string;
  /** Absolute path of the project directory. */
  path: string;
  builtin?: "common";
  createdAt: Timestamp;
  /** Set while the project is archived: hidden from every list, its tasks archived with it. */
  archivedAt?: Timestamp;
  /** The person's note on the project (编辑项目); agents read it through project_context. */
  description?: string;
  /** Bot 持卡 step 5 (2026-12-11): Bots that may hold this project's cards (编辑项目 → 可接卡的 Bot). Absent: every Bot may. */
  allowedBotIds?: Id[];
}

/** Board columns. Moved by the person; Studio itself moves 进行中 ⇄ 待审阅 as sessions stop and start (TasksFeature.watchColumns); agents never move cards. */
export const TASK_COLUMNS = ["todo", "doing", "review", "done"] as const;
export type TaskColumn = (typeof TASK_COLUMNS)[number];

/**
 * Bot 持卡 (2026-12-11, plans/bot-card-holder.md): how the holding Bot got a card. person: the person picked it;
 * route: a routing group route pointing at a Bot; lead: a lead assigned it; takeover: handed over from another
 * holder; intake: a ticket or automation took it; proposal: the person accepted a Bot's own topic proposal.
 */
export const TASK_HOLDER_SOURCES = ["person", "route", "lead", "takeover", "intake", "proposal"] as const;
export type TaskHolderSource = (typeof TASK_HOLDER_SOURCES)[number];
/** Identity of the Bot holding a card, captured when it got the card. */
export interface TaskHolderBot { id: Id; name: string; profileId: Id; avatar?: string | null }
/** null means default effort. Older model-only overrides did not record effort. */
interface TaskModelSelection { profileId: Id; model: string | null; effort?: string | null }
export interface TaskModelOverride { from: TaskModelSelection; to: TaskModelSelection; at: Timestamp }
/**
 * A holder change on an execution card not done yet (Bot 持卡 step 2, 2026-12-11). waiting: for the card's current turn
 * and open requests to end; starting: switched, the new holder's session is being started; failed: stopped, see error.
 * to null: the Bot is taken off the card.
 */
export interface TaskHolderSwitch { operationId: Id; to: TaskHolderBot | null; state: "waiting" | "starting" | "failed"; reason?: string; error?: string; requestedAt: Timestamp;
  /** Who asked (step 3, 2026-12-11): the person, or the card's direct lead (task_holder_set). Absent on older records: the person. */
  by?: "person" | "lead" }

/**
 * A task belongs to one workspace (the common space when no project was picked) and sits in at most one topic.
 */
export interface TaskOrigin {
  workspaceId: Id;
  sessionId: Id;
  taskId: Id;
  itemId?: Id;
  evidenceIds: Id[];
  summary: string;
  goal: string;
}

export interface Task {
  originBrief?: TaskOrigin;
  assignmentMode?: NonNullable<import("./bots.js").BotInput["assignmentPolicy"]>["mode"];
  /** A managed dispatch owns its session permissions. Simply attaching a task to a lead does not. */
  dispatchPermission?: TaskPlanExecutionPermission;
  requiredChecks?: { id: string; criterion: string; runtime?: boolean }[];
  /** Explicitly commissioned from a Bot's work list. Ordinary cards with participants keep delivering in chat. */
  commissionedWork?: true;
  /** The user opted this independent assignment out of formal delivery. Ownership and the original brief stay intact. */
  commissionedReviewDisabled?: true;
  /** Snapshot-only. Points to the actual submitted version in the existing review flow. */
  commissionedReview?: { resultId: Id; sessionId: Id };
  /** Host projection for local deliveries only. A board gesture must name the version it saw. */
  finalDelivery?: { mode: "delivery" | "strict" | "auto"; pendingId?: Id; deliveredId?: Id; reopenedId?: Id; manual?: true; delivered?: true; checking?: true; adoptionPending?:true; recognizedAt?:Timestamp };
  /** Explicit local opt-in for an otherwise conversational task. */
  personalReview?: true;
  /** A separate commissioning entry exists. Always resolve the live destination before navigating. */
  responsibilityLinked?: true;
  id: Id;
  /** Ordered references only. An empty list explicitly revokes previously supplied context. */
  capabilityBots?: { id: Id; name: string; delegated?: true }[];
  /** Bots whose expertise reached an execution turn. Removing a member leaves its contribution intact. */
  botParticipation?: { id: Id; name: string; workspaceId: Id; sessionId: Id; resultId?: Id }[];
  /** Owner of a Bot's conversations. These records back its chats in the Bots area. */
  botId?: Id;
  /**
   * Launch identity of the Bot selected to execute this task on the board. Older field: only present on non-lead cards
   * with an executor record; new code reads holderBot (Bot 持卡 step 1, 2026-12-11). Kept because the UI still tells an
   * execution card by it (SessionTree, TaskPage).
   */
  executorBot?: TaskHolderBot;
  /** The Bot holding this card: a lead card's current term, otherwise its executor record. Absent: no Bot holds it. */
  holderBot?: TaskHolderBot;
  /** The current holder was removed. Keep the snapshot until a replacement takes over. */
  holderRemoved?: true;
  /** Local launch snapshot for a holder or queued dispatch. A live session's own settings take precedence. */
  plannedModel?: { profileId: Id; options: Pick<SessionOptions, "model" | "effort" | "fast"> };
  /** How the holder got the card; absent with holderBot absent. Older executor records read as "person". */
  holderSource?: TaskHolderSource;
  /** Why a lead picked another holder than the route's; shown on the card. */
  holderReason?: string;
  /** The person changed this card's model while the Bot keeps holding it. */
  modelOverride?: TaskModelOverride;
  /** Holder generation: a lead term's generation, or the executor record's (1 for older records). */
  holderGeneration?: number;
  /** An execution card's holder change waiting to finish; absent when none. */
  holderSwitch?: TaskHolderSwitch;
  /** Empty until named; the UI falls back to the first user message. */
  title: string;
  /** Project on the board and default for new sessions. Existing sessions keep their own workspace. */
  workspaceId: Id;
  /** The topic it belongs to; null when it is in none. */
  topicId: Id | null;
  column: TaskColumn;
  /** Latest entry into 待审阅. Only a column transition changes it; local viewing records refer to this round. */
  reviewEnteredAt?: Timestamp | null;
  /** What the task is about (2026-10-17): on its canvas card and task page; the person and agents write it (TASK_DESCRIPTION_MAX). */
  description?: string;
  /**
   * 放进待办 with a first sentence (2026-11-05, the user: where did it go, and a new session did not take it): kept here
   * until the task's first session takes it into its composer (TASK_FIRST_MESSAGE_MAX).
   */
  firstMessage?: string;
  /** Images uploaded with a filed first message, retained until its first session takes them into the composer. */
  firstMessageAttachments?: Id[];
  /** Structural lead flag, also present on legacy trees. Appointment authority is resolved by the Host. */
  lead?: boolean;
  /** A coordinator started with the model selected for a local task. */
  leadMode?: "local";
  /** 设置 → 主控派工组 (2026-12-05): referenced routing group id for a lead task; null/absent uses Bot's group or global default. */
  routingGroupId?: Id | null;
  /** Optional projection in Host snapshots. The task still owns its topic and management relations. */
  botLead?: BotLeadTaskState;
  /** Workbench-only actions for an upgrade of this execution task. */
  leadChange?: { id: Id; sessionId: Id; state: "confirming" | "pending" | "done"; evidence?: string };
  /** On local live task snapshots and upserts. Null means no cue; omission means the projection is unavailable. */
  contextHint?: TaskContextHint | null;
  /** Single direct manager, explicitly assigned; absent/null on tasks created before management was introduced. */
  managerTaskId?: Id | null;
  /** 主控传话不用确认 (stage 16): a 主控's relays go into this task's session without asking the person. */
  relayAuto?: boolean;
  /**
   * 远程 (step 2, 2026-10-29): this computer's copy of a task a paired device granted it — the task and its sessions run
   * there; here they are kept in sync and worked through it. Absent: an ordinary task of this computer.
   */
  remote?: import("./remote.js").TaskRemote;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  /** Archived with its topic (or on its own); read-only while set. */
  archivedAt: Timestamp | null;
  /** An individually archived execution card whose accepted delivery remains usable. */
  completionArchived?: true;
}

/**
 * 专题: the level above tasks. Groups tasks (possibly from several projects) on its own canvas and has its own
 * sessions for coordinating them. Archiving a topic archives its tasks and sessions.
 */
export interface Topic {
  id: Id;
  title: string;
  /** Projects added by hand; the topic's projects are these plus its tasks' workspaces. */
  workspaceIds: Id[];
  /** The person's note on what the topic is about (编辑专题); agents read it with the topic. */
  description?: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  archivedAt: Timestamp | null;
}

/**
 * `dsh`: DeepSeek through a DeepSeek Harness source clone over ACP (stage 17, plans/done/stage-17-dsh.md).
 * `deepseek`: Studio's direct official API client, with its own persisted history and tools; no external CLI.
 * `pi`: the person's installed Pi CLI over RPC, with Pi's own provider login and model configuration.
 * `antigravity`: the person's installed Antigravity CLI (`agy acp`) over ACP, reusing local Antigravity sign-in.
 * `remote` (远程, step 2, 2026-10-29): this computer's copy of a session that runs on a paired device; what is sent to it goes
 * there through the team server (features/remote/).
 */
export type SessionRuntime = import("./runtime-capabilities.js").LocalRuntime | "remote";
export { RUNTIME_LABELS } from "./runtime-capabilities.js";
export type SessionKind = "main" | "fork" | "sub";

/**
 * Updated automatically from runtime events; independent from the task column. `awaiting-answer`: the agent asked the
 * person a question (or for a plan review) and waits (stage 12). `interrupted` (2026-10-27): a subagent's session
 * stopped before it finished (its parent was interrupted or stopped it, or the Host went down); and (2026-10-28) a main
 * session whose turn was cut off from outside — the Host went down, Codex's app-server dropped — so it shows red until
 * a message carries it on. A main session the person stops goes back to `idle`.
 */
export const SESSION_STATUSES = ["running", "awaiting-approval", "awaiting-answer", "awaiting-review", "idle", "completed", "interrupted", "error"] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

/**
 * Who may write to the session.
 * - workbench: only Studio is attached
 * - terminal-shared: a Codex TUI is attached to the same app-server; both sides can write
 * - terminal-handoff: handed to a terminal (Claude); Studio is read-only until reclaimed
 * - archived: read-only
 */
export type WriterState = "workbench" | "terminal-shared" | "terminal-handoff" | "archived";

export interface ModelProfile {
  /** Model IDs returned by a custom Codex channel's upstream catalog on the last successful refresh. */
  upstreamModels?: string[];
  codexOverrides?: import("./channels.js").CodexModelOverride[];
  id: Id;
  label: string;
  runtime: SessionRuntime;
  /** Codex: the model_provider id defined at app-server launch (null = the user's own Codex config). Claude: the provider preset id. */
  provider: string | null;
  /** null = whatever the runtime's own config selects. */
  model: string | null;
  reasoningEffort?: string;
  /** Credential Manager entry `AgentMonitorOverlay/model-provider/<credentialId>`; absent for subscription logins. */
  credentialId?: string;
  /** Left out of the model pickers (设置 → 模型); its sessions keep working. */
  hidden?: boolean;
  /** One of the person's own channels (设置 → 模型 → 添加渠道), not built in. */
  custom?: boolean;
  /** Optional user-selected PNG, JPEG or WebP icon for a custom model channel. */
  icon?: string;
  /** Its site can be asked for the balance (`GET /api/profiles/:id/balance`). */
  balance?: boolean;
  /**
   * Why the profile cannot start sessions now (a DSH profile while no DSH clone is set up in 设置 → 模型); left out of
   * the model pickers meanwhile, its sessions stay readable.
   */
  unavailable?: string;
}

/**
 * A session's choices on top of its profile, as each CLI offers them: the model, the reasoning effort and the
 * permissions (ids from the profile's `ProfileChoices`). Absent fields use the profile's defaults.
 */
export interface SessionOptions {
  /** Host-only provenance for a newly created ordinary session, cleared on manual permission changes. */
  executionMode?: import("./execution-permissions.js").ExecutionMode;
  /** A personal Codex session explicitly kept at standard access under a wider task grant. */
  standardPermissionPinned?: boolean;
  /** User-selected ceiling survives provider changes, even through providers offering only read-only access. */
  executionPin?: import("./execution-permissions.js").ExecutionMode;
  /** The desktop started this session using the task default, with no explicit native override. */
  followsTask?: boolean;
  model?: string;
  effort?: string;
  permission?: string;
  /**
   * Codex: run at the model's fast speed tier (stage 13, 「Fast」; `ModelOption.fast`). Absent = never chosen (the
   * person's own Codex config applies); false = chosen off (standard speed is sent). Ignored by other runtimes.
   */
  fast?: boolean;
  /**
   * MCP 设置 (2026-11-04): the session's own choices by server name (true on, false off); the rest follow its project and
   * the global ones. A new session of a task copies them from the task's latest main session.
   */
  mcp?: Record<string, boolean>;
}

/** Pending cross-runtime handoff queued on the same session until the next message is sent (2026-12-07). */
export interface PendingHandoff {
  fromRuntime: SessionRuntime;
  fromProfileId: Id;
  fromLabel: string;
  fromModel?: string;
  fromRuntimeRef: string | null;
  fromOptions: SessionOptions;
}

/**
 * Every session has exactly one owner: a task or a topic (never both, never none). Forks and subagents keep their
 * parent's owner; the owner never changes.
 */
export interface Session {
  id: Id;
  /** Owner when the session belongs to a task. */
  taskId: Id | null;
  /** Owner when the session belongs to a topic (a 专题会话). */
  topicId: Id | null;
  /** Parent session for forks and subagents; null for main sessions. */
  parentId: Id | null;
  kind: SessionKind;
  /**
   * 委派 (2026-10-22): the session of the same task that started this main session with session_start. It stays a main
   * session in every way (archived on its own, takes relays); only the session list shows it under that one. Absent: none.
   */
  startedBy?: Id;
  /**
   * session_start with report (2026-10-22): the session each of its turns is reported to when it ends — its last reply,
   * that it was stopped, or its error. Absent: none.
   */
  reportTo?: Id;
  runtime: SessionRuntime;
  profileId: Id;
  /** The project chosen when the session started. */
  workspaceId: Id;
  /** The working directory of an isolated session, when different from its project directory. */
  cwd?: string;
  title: string;
  status: SessionStatus;
  /** The current or last native turn handles a team message, an @Bot message or its reply. */
  botConversation?: true;
  /** Historical attribution; only the current term's designated session may manage. */
  botLeadTerm?: BotLeadAttribution;
  /** Bot 持卡: archived by a holder switch; it spoke for an earlier holder and cannot be restored or forked. */
  holderRetired?: true;
  writer: WriterState;
  /** Codex thread id or Claude session id; null until the runtime has created it. */
  runtimeRef: string | null;
  /** Model, effort and permissions chosen for this session (switchable while it lives). */
  options: SessionOptions;
  /** What starts the session's next turn without the person (Claude: its /loop, a usage limit); absent = nothing. */
  wake?: SessionWake | null;
  /** Latest native Goal snapshot; absent on older sessions, null after it is cleared. */
  goal?: SessionGoal | null;
  /** Set while the session is switched to another runtime/profile and awaiting the next message to carry context over. */
  pendingHandoff?: PendingHandoff | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  archivedAt: Timestamp | null;
  /**
   * When its last turn ended (2026-11-04): the status became idle, completed, interrupted or error. Only that writes it,
   * so Focus's 完成待审核 / 出错 follow it, not updatedAt, which renaming, settings, archiving and restoring move too.
   * null: no turn has ended yet. Absent: from a Host before it — readers take updatedAt.
   */
  endedAt?: Timestamp | null;
  /** For a Bot turn reported to its caller, the previous end that still counts for unread indicators. */
  previousAttentionAt?: Timestamp | null;
  /** Host notice in the originating chat. Does not end or start a model turn. */
  collaborationNoticeAt?: Timestamp;
}

/** The statuses a session is in once a turn has ended. */
export const ENDED_STATUSES: readonly SessionStatus[] = ["idle", "completed", "interrupted", "error"];

/**
 * A Claude session that goes on by itself (stage 15, 2026-10-16). Studio keeps its Claude Code process while this is
 * set, so the CLI's own timers (ScheduleWakeup, its wait at a usage limit) are not lost to the idle close.
 */
export interface SessionWake {
  /** The agent's /loop: its latest ScheduleWakeup. Cleared when the loop stops (or the person stops it). */
  loop?: {
    /** When the wakeup fires. */
    at: Timestamp;
    /** The reason the agent gave. */
    reason: string;
    /** The prompt the wakeup sends (the /loop command); Studio sends it itself when the Claude Code process is gone. */
    prompt: string;
  };
  /** The last turn stopped at a claude.ai usage limit. Cleared when a turn starts again. */
  limit?: {
    /** When the limit resets; null when the CLI did not say. */
    resetsAt: Timestamp | null;
    /** The CLI's message ("You've hit your session limit · resets …"). */
    message: string;
    /**
     * Studio sends a message to go on a little after the reset, unless the CLI has gone on by itself. On by default in a
     * loop; the person switches it in the conversation.
     */
    autoContinue: boolean;
  };
}

/**
 * Pointer back to the runtime event an item was derived from, without copying the payload. `turnId` also ties an
 * item to its turn (the `turn` item with the same id carries the turn's timing and usage).
 */
export interface RawRef {
  runtime: SessionRuntime;
  method: string;
  itemId?: string;
  turnId?: string;
}

interface ItemBase {
  id: Id;
  sessionId: Id;
  /** Monotonic per session; the store assigns it on append. */
  seq: number;
  createdAt: Timestamp;
  raw?: RawRef;
}

export type ApprovalKind = "command" | "fileChange" | "permissions";
/** `resolved-elsewhere`: another client (e.g. the attached TUI) answered first. */
export type ApprovalState = "pending" | "accepted" | "declined" | "resolved-elsewhere";
export type ToolStatus = "running" | "completed" | "failed" | "declined";
/** What a tool call did, for its row's icon, title and the activity summary of its group. */
export type ToolKind = "command" | "read" | "search" | "list" | "edit" | "web" | "mcp" | "subagent" | "plan" | "review" | "other";

/** One file touched by an edit, with a unified diff when the runtime gave one. */
export interface FileDiff {
  path: string;
  change: "add" | "delete" | "update";
  added: number;
  removed: number;
  diff?: string;
}

/** Snapshots can capture partial writes even when a later step failed. */
export function recordedFileEdits(item: SessionItem): readonly FileDiff[] {
  if (item.type !== "tool") return [];
  if (item.name === "shell" && item.scriptWrites && (item.status === "completed" || item.status === "failed")) {
    return item.files?.filter(file => item.scriptWrites!.some(write => write.path === file.path && write.result === "changed")) ?? [];
  }
  if (item.status !== "completed") return [];
  const kind = item.kind ?? (item.name === "edit" || item.name === "write" ? "edit" : null);
  return kind === "edit" ? item.files ?? [] : [];
}

export type TurnState = "running" | "completed" | "failed" | "interrupted";

/** Token usage of one turn (all model calls in it). */
export interface TurnUsage {
  input: number;
  cachedInput: number;
  output: number;
  reasoning: number;
  /** The model's largest context, when the runtime tells. */
  contextWindow?: number;
  /** Tokens in the context after the turn's latest model call (its input plus output). */
  context?: number;
}

/** Estimated turn charge from a wallet's API-key usage counters, when those counters match the turn. */
export interface TurnCharge {
  amount: number;
  unit: string;
}

/** Only tokens paired with a timed sample. Billing and total token counts always use TurnUsage. */
export interface TurnDecode {
  ms: number;
  tokens: number;
  /**
   * How `ms` was measured. Absent: from each call's first output token to its end (generation only). "request"
   * (2026-10-27, Claude subagents, whose stream Studio does not get): from the call's request to its last block, so it
   * includes the wait for the first token and reads lower. "stream" estimates speed from matched Codex output deltas.
   */
  basis?: "request" | "stream";
}

/** Allowlisted fields from an acknowledged local turn/start, not the service's actual processing tier. */
export interface TurnRequest {
  /** A missing runtime is a legacy Codex receipt. */
  runtime?: SessionRuntime;
  /** Snapshot of the accepted request, never a prediction from the current task setting. */
  execution?: {
    mode: import("./execution-permissions.js").ExecutionMode;
    sandbox?: string;
    approval?: string;
    reviewer?: string;
    verified: boolean;
    purpose?: MessagePurpose;
    revision?: string;
  };
  profileId: Id;
  channel: string;
  model?: string;
  effort?: string;
  serviceTier?: string;
}

/** Observed by the Host. The four durations partition wallMs. firstOutputMs is a separate, overlapping milestone. */
export interface TurnTiming {
  wallMs: number;
  firstOutputMs?: number;
  decodeMs: number;
  toolMs: number;
  waitMs: number;
  otherMs: number;
  /** Some output or activity could not be matched to its boundaries. */
  incomplete?: boolean;
}

export interface ToolFields {
  name: string;
  summary: string;
  /** Last item present when this tool settled. The tool row keeps the original start sequence. */
  completedAfterSeq?: number;
  /** Output (a command's stdout/stderr, a tool's result), trimmed to its tail. */
  detail?: string;
  status: ToolStatus;
  kind?: ToolKind;
  /** The call's arguments as text (JSON for MCP and generic tools). */
  input?: string;
  exitCode?: number | null;
  durationMs?: number;
  cwd?: string;
  files?: FileDiff[];
  /** Live shell targets, relative to the session root. Only changed targets have a saved FileDiff. */
  scriptWrites?: { path: string; result: "changed" | "unchanged" | "conflict" | "unavailable" }[];
  /**
   * What the call is doing now (stage 12, S12-E): an MCP tool's progress message, input sent to a running command, a
   * retry; or, once done, the CLI's one-line summary of it.
   */
  progress?: string;
  /** Images the call showed (an image file read, viewed or generated), by path. */
  images?: MessageImage[];
}

/** The runtime is retrying a model request that failed (overloaded, disconnected…); cleared once it goes on. */
export interface TurnRetry {
  attempt: number;
  /** Most attempts it will make, when known. */
  max?: number;
  reason: string;
}

export type BackgroundState = "running" | "completed" | "failed" | "stopped";

/**
 * An image on a person's message: `id` is set when it is a Studio attachment (the UI loads it from the Host); an image
 * the runtime reported by path only (e.g. sent from the TUI) has `id: null`.
 */
export interface MessageImage {
  id: Id | null;
  path: string;
  /** DeepSeek view_image may revisit this attachment only from the channel which received it. */
  visionOrigin?: string;
}

/**
 * Where a message stands before the model read it (see the `user` item). `waiting`: sent mid-turn, at the runtime, not
 * read yet (立即发送, 2026-11-02). `unsent`: its process went (or it could not go in) before the model read it; 重新发送
 * sends it again. `held` (2026-11-04, plans/done/message-delivery.md): from an agent or from Studio (中转回复, 值守, 传话,
 * session_send…), in the session's inbox until the session is free — then it goes in by itself.
 */
export type UserDelivery = "waiting" | "unsent" | "held" | "expired";

/** Explicit dispatch intent; absent on older messages means ordinary work. */
export type MessagePurpose = "inquiry" | "work" | "reopen" | "notification";

/**
 * What a notice offers to do (2026-10-23). `folder-access`: DSH's write sandbox cannot be set up on the session's
 * folder for want of the person's full control of it; POST /api/sessions/:id/folder-access gives it. `state` follows
 * the fix (the row is updated in place).
 */
export type NoticeAction = { kind: "folder-access"; path: string; state: "offered" | "running" | "done" | "failed" };

/** A document edit awaiting a person's decision. Never a runtime approval or a reusable session permission. */
export interface LeadOperation {
  action: "stage" | "commit" | "merge" | "push" | "browser";
  taskId: Id;
  cwd: string;
  scope: string;
  version: string;
  branch?: string;
  head?: string;
  paths?: string[];
  message?: string;
  target?: string;
  url?: string;
  clicks?: string[];
  state: "pending" | "running" | "rejected" | "completed" | "failed" | "expired" | "withdrawn";
  result?: string;
  screenshot?: string;
}
export interface LeadPatch {
  taskId: Id;
  cwd: string;
  path: string;
  line: number;
  before: string;
  after: string;
  reason: string;
  baseHash: string;
  resultHash: string;
  /** Binds this preview to its proposing thread, appointment, worktree and delivery version. */
  scope: string;
  state: "pending" | "applied" | "rejected" | "expired" | "unconfirmed";
  decidedAt?: Timestamp;
  detail?: string;
}

/**
 * A project folder as DSH's write sandbox needs it (设置 → 项目与目录 → DSH 沙箱权限, 2026-10-23). Setting it up
 * gives the person inherited full control (so DSH can label the folder and pass its grant on), labels it Low ahead of
 * DSH, and sets every .exe in it back to Medium (a program started from a Low file runs at Low integrity; new files
 * inherit Low wherever they come from, so builds need a new scan).
 *
 * `state`: `ready` — set up by Studio and the person still has inherited full control; `unprepared` — not (yet);
 * `unknown` — its permissions could not be read; `running` — a setup or scan runs (`job`); `failed` — the last one
 * failed (`error`). `fullControl`/`labelled` are what was read; `exes`/`scannedAt` the last scan; `backup` where the
 * last setup saved the old permissions.
 */
export interface FolderAccessStatus {
  workspaceId: Id;
  name: string;
  path: string;
  state: "ready" | "unprepared" | "unknown" | "running" | "failed";
  job?: "setup" | "scan" | "revert";
  fullControl?: boolean;
  labelled?: boolean;
  exes?: number;
  scannedAt?: string;
  error?: string;
  backup?: string;
  /**
   * An archived project whose folder still has DSH's setup (2026-10-30, the user archived a set-up project and found
   * it still Low when it came back): listed so it can be put back; only 恢复原来的权限 is offered.
   */
  archived?: boolean;
}

export interface DelegationReport {
  childSessionId: Id;
  turnId: Id;
  outcome: "completed" | "interrupted" | "failed";
  /** Exact final reply, absent for mail-only notices and turns without a usable answer. */
  replyItemId?: Id;
  /** An explicit delivery request takes precedence even if the runtime deferred it. */
  manual?: true;
  /** Acknowledged in a tool result, without sending another user message into the runtime. */
  readInTurn?: true;
}

export type SessionItem =
  /**
   * `images`: pictures sent with the message (stage 11). `delivery` (立即发送, 2026-11-02): `waiting` — sent while a turn
   * ran and not read by the model yet (Claude reads it after the next tool call or at the turn's end, Codex at its next
   * step); `unsent` — its process went before it was read (it can be sent again). Absent: it reached the model, except
   * for a display-only botLetter.recordOnly that does not start a turn.
   */
  | (ItemBase & { type: "user"; text: string; communication?: import("./communication.js").CommunicationInput; replyRef?: { fromSessionId: Id; itemId: Id }; delegationReport?: DelegationReport; botLetter?: import("./bots.js").BotLetter; images?: MessageImage[]; delivery?: UserDelivery; deliveryReason?: string; deliveryEndedAt?: Timestamp; queueOrder?: number; /** Last session seq before dispatch. The original seq remains the history cursor. */ dispatchAfterSeq?: number; queueCancelled?: boolean; replacesItemId?: Id; messagePurpose?: MessagePurpose; rebaseOnContextUpgrade?: boolean; relayFromSessionId?: Id; reportSources?: { taskId: Id; sessionId: Id; title: string }[]; /** The direct manager's answer to this session's decision (2026-11-17: it may join a running turn). */ answersDecisionId?: Id; /** The person's own message the inbox holds (2026-11-17). */ fromPerson?: boolean; desktopInput?: true; /** Starts a separate turn unless the person chooses 立即发送. */ afterTurn?: boolean; queuedSkillText?: string; queuedFromDevice?: { account: string; device: string };
    /** A manual resend or one recovery of a confirmed empty turn stays independent of an automatic delivery. */
    progressDelivery?: "manual" | "with-answer" | "retry";
    /** Only this Host-generated block may be refreshed before delivery. The body and context remain frozen. */
    queuedRole?: [start: number, end: number];
    /** Most recent confirmed input, even when the first answer was interrupted and a second followed. */
    progressAnswerTurnId?: Id;
    /** Recheck the original task and commissioning route even after a restart or manual resend. */
    responsibilityFollowUp?: { kind: string; id: Id; rootId: Id; operationId: Id; revision: string; reopen: boolean;
      groupPost?: { postId: Id; originalId: Id; stamp: string; changesAllowed: boolean };
      chatReply?: { sessionId: Id; requestId: Id; stamp: string } };
    /** The masked answer belongs only to this pending question in the original Codex session. */
    asyncAnswer?: { itemId: Id; threadId: Id; clientId?: string; answers: import("./questions.js").QuestionAnswer[] } })
  | (ItemBase & { type: "agent"; markdown: string; streaming: boolean; phase?: "commentary" | "final_answer" })
  /** The model's thinking before or between steps. */
  | (ItemBase & { type: "reasoning"; text: string; streaming: boolean; durationMs?: number })
  | (ItemBase & { type: "tool" } & ToolFields)
  /** Metadata of one turn (not shown as a row): when it ran, how it ended, what it used. */
  | (ItemBase & { type: "turn"; turnId: string; state: TurnState; startedAt: Timestamp; endedAt?: Timestamp; interruptedByRestart?: true; persistent?: boolean; usage?: TurnUsage; charge?: TurnCharge; decode?: TurnDecode; timing?: TurnTiming; request?: TurnRequest; error?: string; retry?: TurnRetry; messagePurpose?: MessagePurpose })
  | (ItemBase & { type: "approval"; approvalId: string; kind: ApprovalKind; summary: string; detail?: string; state: ApprovalState })
  /** A question to the person, a form, or a plan to review (stage 12; see questions.ts). */
  | (ItemBase & { type: "question" } & QuestionFields)
  /** `usage`: what the agent spent over all its runs, when the runtime tells (Claude, 2026-10-17). */
  | (ItemBase & { type: "subagent"; childSessionId: Id; summary: string; usage?: TurnUsage })
  /** A regular AMO session dispatched by this turn. Its latest status comes from the child and the report inbox row. */
  | (ItemBase & { type: "delegation"; childSessionId: Id; title: string; profileId: Id; preview?: string })
  | (ItemBase & { type: "error"; message: string })
  /** `key`: notices with the same key (and runtime-repeated ones) update one row; `count` says how often it came. */
  | (ItemBase & { type: "notice"; level: "info" | "warning"; message: string; key?: string; count?: number; action?: NoticeAction; leadPatch?: LeadPatch; leadOperation?: LeadOperation; collaborationDecisionId?: Id; latestAddition?: string;
    /** Earlier exchanges attached to a personal job. An empty list denotes an independent new job. */
    botContextIds?:Id[];
    /** The original message already appears in the native transcript. Render only the tool receipt. */
    botSourceItemId?: Id;
    botConversation?: { botId: Id; workspaceId?: Id; binding: string } & ({ kind: "progress" | "append"; taskId: Id; resultVersion?: number; reply?: string; returned?:true; recognized?:true } | { kind: "clarify"; question: string; attachments?:Id[] } | { kind:"answer"; reply:string; attachments?:Id[]; inspection?:true; operation?:{id:Id;image?:true;taskId?:Id} } |
      { kind:"revision";taskId:Id;resultId:Id;attachments?:Id[];requirement?:string }) })
  /**
   * The conversation's context was summarised to free room (stage 12, S12-E): Claude's compact_boundary, Codex's
   * contextCompaction. `beforeTokens`: the context before it, when known.
   */
  | (ItemBase & { type: "compaction"; state: "running" | "completed" | "failed"; trigger?: "manual" | "auto"; beforeTokens?: number; afterTokens?: number; error?: string })
  /** Output of a CLI command that ran without the model (Claude's /cost, /context…). */
  | (ItemBase & { type: "command"; name: string; output: string })
  /**
   * A command the agent left running in the background (Claude's background Bash). Not a row of its own: the composer
   * lists the running ones; `outputFile` is where the CLI writes its output.
   */
  | (ItemBase & { type: "background"; taskId: string; command: string; description?: string; state: BackgroundState; startedAt: Timestamp; endedAt?: Timestamp; outputFile?: string; summary?: string })
  /** A predicted next message from the person (Claude's prompt suggestions), offered above the composer. */
  | (ItemBase & { type: "suggestion"; text: string })
  /** Context handoff boundary recorded when the session switches to another runtime/profile in place (2026-12-07). */
  | (ItemBase & {
      type: "handoff";
      fromRuntime: SessionRuntime;
      fromProfileId: Id;
      fromLabel: string;
      fromModel?: string;
      toRuntime: SessionRuntime;
      toProfileId: Id;
      toLabel: string;
      toModel?: string;
      digestChars: number;
      initialRequest?: boolean;
      recentTurns: number;
      editedFiles: number;
      omittedTurns: number;
      digestText?: string;
    });

export type SessionItemType = SessionItem["type"];

/** Anchored note on a span of an agent reply, collected and sent back as one user message. */
export interface Annotation {
  id: Id;
  sessionId: Id;
  itemId: Id;
  /** The selected text, kept so the anchor survives re-rendering. */
  quote: string;
  /** Character offsets into the item's markdown source (LF-normalised). */
  start: number;
  end: number;
  /** Up to 24 characters before and after the quote, used to re-find it if the offsets no longer match. */
  prefix: string;
  suffix: string;
  note: string;
  /** 批注 1, 2, … within the session, in the order they were made (2026-10-15); older ones have none. */
  n?: number;
  createdAt: Timestamp;
  /** Set when a message referenced it (last time). A sent one can be referenced again. */
  sentAt: Timestamp | null;
  /** Set while the person keeps it at the top of the panel (2026-10-19), sent or not. */
  pinnedAt?: Timestamp | null;
}

export interface Rect { x: number; y: number; w: number; h: number }
export interface Point { x: number; y: number }
/**
 * A card's size when the person dragged it to one (2026-10-29); absent, the card has its kind's own size (a note grows
 * with its text).
 */
export interface Size { w: number; h: number }

/** A topic's infinite canvas. Coordinates are presentation only; structure lives in groups, nodes and edges. */
export interface CanvasDoc {
  /** The topic's id. */
  id: Id;
  /** Bumped on every save; a save must name the version it was based on (optimistic concurrency). */
  version: number;
  groups: CanvasGroup[];
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  /** 连线 (2026-10-19): lines drawn between any two cards, as on an Obsidian canvas; absent in older documents. */
  links?: CanvasLink[];
  updatedAt: Timestamp;
}

export interface CanvasGroup {
  id: Id;
  title: string;
  workspaceId: Id | null;
  rect: Rect;
  color?: CanvasColor;
}

/**
 * A topic's document (stage 16): what driving its tasks needs to know — plans, decisions, how the parts fit. Kept in
 * Studio; specialised documents stay in the projects (marked with 文件标记) and a topic document can point at them.
 */
export interface TopicDoc {
  id: Id;
  topicId: Id;
  title: string;
  /** Markdown. */
  body: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}
export const TOPIC_DOC_TITLE_MAX = 120;

/**
 * A 主控's proposal to split work into tasks (stage 16, from the stage 15 design: 主控 proposes, the person confirms).
 * Nothing is made until the person accepts it, possibly after changing the tasks; then Studio makes the tasks, puts
 * them on the topic's canvas with their dependencies, and tells the 主控 which tasks they became.
 */
export interface TaskPlan {
  team?: { name: string; roles: import("./bot-team.js").TeamRole[]; signature: string };
  planePlanHash?: string;
  /** Specific object and goal for a new topic; an existing topic is never renamed. */
  topicTitle?: string;
  /** Immutable normalized request fingerprint; accepting edits must not break retry deduplication. */
  requestKey?: string;
  /** The actual originating turn, or a caller-supplied operation key; content alone never identifies an operation. */
  operationId?: string;
  id: Id;
  /** The topic the tasks go into (the 主控's topic); null when the 主控's task is in none (its project's board). */
  topicId: Id | null;
  fromSessionId: Id;
  fromTaskId: Id | null;
  /** What the split is for, in a few lines. */
  summary: string;
  tasks: PlannedTask[];
  state: "open" | "accepted" | "dismissed";
  createdAt: Timestamp;
  decidedAt: Timestamp | null;
  /** The person's note when dismissing (sent to the 主控). */
  note?: string;
  /** What accepting made: each planned task's key and the task it became. */
  created?: Array<{ key: string; taskId: Id }>;
}

export const TASK_PLAN_EXECUTION_PERMISSIONS = ["read-only", "workspace-write"] as const;
export type TaskPlanExecutionPermission = (typeof TASK_PLAN_EXECUTION_PERMISSIONS)[number];

export interface TaskNetworkAccess {
  enabled: boolean;
  eligible: boolean;
}

export const TASK_PLAN_PHASES = ["scaffold", "test-only", "impl", "prod-fix", "review"] as const;
export type TaskPlanPhase = (typeof TASK_PLAN_PHASES)[number];
export const TASK_TEST_SCOPES = ["isolated", "dynamic-ui"] as const;
export type TaskTestScope = (typeof TASK_TEST_SCOPES)[number];

/** The lead selects the runner and the 1-based completion criteria requiring visual proof. */
export interface OrderUnityScope {
  mode: "editmode" | "playmode";
  reason: string;
  visualSteps: number[];
}

export interface PlannedTask {
  capabilityBotIds?: Id[];
  practiceRefs?: import("./experience.js").ExperienceRef[];
  /** Explicit frozen requirement for this task; absent preserves unbound legacy behavior. */
  contextBasis?: import("./shared-context.js").ContextBasis;
  /** The proposal's own name for it, for dependencies ("t1"). */
  key: string;
  title: string;
  workspaceId: Id;
  description?: string;
  /** A domain coordinator that may split and assign its own managed work. */
  lead?: boolean;
  /** Bot selected for a coordinator; older queued proposals may have lead without a selection. */
  leadBotId?: Id;
  completionCriteria?: string;
  execution?: PlannedTaskExecution;
  /** Project-relative inputs needed to start. Does not grant write access or select a different worktree. */
  requiredPaths?: string[];
  /** Optional stage classification for this task (2026-12-06). */
  phase?: TaskPlanPhase;
  /** Evidence required of this execution card, never inferred from a title, file name or engine. */
  testScope?: TaskTestScope;
  unityScope?: OrderUnityScope;
  /** Literal project-relative file or directory paths this execution card is allowed to write (2026-12-06). */
  ownedPaths?: string[];
  /** The first message of its first session when it starts at once. */
  firstMessage?: string;
  /** The model profile to start it with. */
  profileId?: Id;
  /** Permission granted by the proposing lead. Older cards can lack a stored assignment. */
  executionPermission?: TaskPlanExecutionPermission;
  /** Host-derived at proposal. The caller cannot promote a read-only card or select full access. */
  executionRule?: { mode: "limited" | "standard" | "full"; source: "project" | "default" | "tree" };
  requireOffline?: true;
  /** Explicit outbound network grant for a workspace-write Codex execution card. */
  networkAccess?: true;
  /** Concrete startup options for this profile. */
  options?: Pick<SessionOptions, "model" | "effort" | "fast" | "permission">;
  /** RoutingBehavior.id of the 主控派工组 route that picked it, "fallback" for the fallback lane; recorded on its deliveries. */
  routeKey?: string;
  /** Bot the lead named to hold this execution card (Bot 持卡 step 3, 2026-12-11): it runs on the Bot's model, not the route's. */
  holderBotId?: Id;
  /**
   * Why the lead named that Bot; required with holderBotId and shown on the card. A route's Bot gets 「派工组『X』· 行为」;
   * with routeBotDeclined, why the lead kept the route's Bot off the card.
   */
  holderReason?: string;
  /** "route" when the 主控派工组 route handed the card to holderBotId (Bot 持卡 step 4, 2026-12-11); otherwise the lead named it. */
  holderSource?: "route";
  /** The route's Bot the lead turned down with holderBotId: null; the card runs on the group's fallback lane. */
  routeBotDeclined?: Id;
  /** Keys of the planned tasks that must finish first. */
  dependsOn: string[];
}
export const TASK_PLAN_MAX_TASKS = 20;

/**
 * 传话 (stage 16, from the stage 15 design): a 主控 asks Studio to say something in another task's session. The
 * person confirms it first (main window or Focus), unless the task takes relays without asking (relayAuto); then it
 * goes into that task's main session (queued while it runs; a new session when it has none).
 */
export interface Relay {
  id: Id;
  fromSessionId: Id;
  fromTaskId: Id | null;
  toTaskId: Id;
  text: string;
  purpose?: MessagePurpose;
  state: "pending" | "delivered" | "dismissed" | "failed" | "expired";
  createdAt: Timestamp;
  decidedAt: Timestamp | null;
  /** The session it went into. */
  sessionId?: Id;
  /** Why delivering failed. */
  error?: string;
}
export const RELAY_TEXT_MAX = 20_000;

export const TOPIC_DOC_BODY_MAX = 50_000;

/** The longest task description (characters). */
export const TASK_DESCRIPTION_MAX = 2000;
/** A filed task's first sentence: a prompt can be long. */
export const TASK_FIRST_MESSAGE_MAX = 20_000;

/** A mark on a canvas card, note or group (2026-10-17): its outline takes the colour; what it means is the person's. */
export type CanvasColor = "red" | "yellow" | "green" | "blue";
export const CANVAS_COLORS: ReadonlyArray<{ id: CanvasColor; label: string }> = [
  { id: "red", label: "红" },
  { id: "yellow", label: "黄" },
  { id: "green", label: "绿" },
  { id: "blue", label: "蓝" },
];
export const isCanvasColor = (v: unknown): v is CanvasColor => CANVAS_COLORS.some((c) => c.id === v);

/**
 * `task`: a task of the topic (at most one card each). `ref`: a reference card (S11-A) pointing at a task of another
 * topic or of none; the task keeps its own project and topic, and deleting the card never changes it.
 */
export type CanvasNode =
  | { id: Id; kind: "task"; taskId: Id; groupId: Id | null; pos: Point; size?: Size; color?: CanvasColor }
  | { id: Id; kind: "note"; text: string; groupId: Id | null; pos: Point; size?: Size; color?: CanvasColor }
  | { id: Id; kind: "ref"; taskId: Id; groupId: Id | null; pos: Point; size?: Size; color?: CanvasColor }
  | CanvasItem;

/** 审阅条目的状态 (画布审阅, 2026-10-27). */
export type ReviewStatus = "todo" | "confirmed" | "discuss" | "parked" | "done";
export const REVIEW_STATUSES: ReadonlyArray<{ id: ReviewStatus; label: string }> = [
  { id: "todo", label: "待看" },
  { id: "confirmed", label: "已确认" },
  { id: "discuss", label: "要讨论" },
  { id: "parked", label: "搁置" },
  { id: "done", label: "完成" },
];
export const isReviewStatus = (v: unknown): v is ReviewStatus => REVIEW_STATUSES.some((s) => s.id === v);
export const REVIEW_TITLE_MAX = 200;
export const REVIEW_BODY_MAX = 20_000;

/**
 * 审阅条目 (画布审阅, 2026-10-27): one point of a review an agent laid out on its topic's canvas (canvas_items_post),
 * numbered within the canvas. The person and agents change its status; an agent writes the conclusion. `threads`:
 * sessions started to talk this one point over (就这条展开聊).
 */
export interface CanvasItem {
  id: Id;
  kind: "item";
  /** #n on the canvas, never reused. */
  num: number;
  title: string;
  /** Markdown. */
  body?: string;
  status: ReviewStatus;
  conclusion?: string;
  /** Files, commits or links the point is about. */
  refs?: string[];
  /** The session that laid it out; null when the person made it. */
  sessionId: Id | null;
  threads?: Id[];
  groupId: Id | null;
  pos: Point;
  size?: Size;
  color?: CanvasColor;
}

/** Host-owned delivery receipts, separate from the editable canvas document. */
export interface CanvasReturnReceipt {
  itemId: Id;
  targetSessionId: Id | null;
  targetLabel: "主控" | "来源会话";
  state: "returned" | "blocked";
  detail: string;
  at: Timestamp;
}

export interface CanvasReturnStatus {
  receipts: CanvasReturnReceipt[];
  rounds: Array<{ groupId: Id | null; targetSessionId: Id; state: "pending" | "queued" | "sent" | "failed"; retryable: boolean; detail: string }>;
}

/** 说明 (a remark the card is highlighted with) or 问题 (waits for the person's answer). */
export type CalloutKind = "note" | "question";
export const CALLOUT_TEXT_MAX = 2_000;
export const CALLOUT_DETAIL_MAX = 20_000;
export const CALLOUT_OPTIONS_MAX = 6;

/**
 * 画布气泡 (画布审阅, 2026-10-27): an agent's remark or question pinned to a card of its topic's canvas — the W3C Web
 * Annotation idea of a target, a body and a purpose. Kept beside the canvas document (not in it), so an agent's
 * bubbles never race the person's dragging for the canvas version.
 *
 * `target`: a task id (its card), or the id of an item, note, reference card or group. An answer goes to `sessionId` as
 * a message; the bubble then shows small (answered) until the agent or the person closes it.
 */
export interface CanvasCallout {
  id: Id;
  topicId: Id;
  target: Id;
  kind: CalloutKind;
  text: string;
  /** Markdown shown when it is opened. */
  detail?: string;
  /** Answers to pick from (a question only). */
  options?: string[];
  /** The agent finds it too involved for a short answer: the conversation is offered first. */
  deep?: boolean;
  /** Who wrote it; null when the person did. */
  sessionId: Id | null;
  state: "open" | "answered" | "closed";
  answer?: { text: string; at: Timestamp; /** How it reached the session; "none" when the session is gone. */ sent: "start" | "steer" | "queue" | "none" };
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** `from` must be finished before `to` can start; both are task ids. */
export interface CanvasEdge {
  id: Id;
  kind: "depends";
  from: Id;
  to: Id;
}

/** Where a 连线 leaves or meets a card: the middle of one of its sides. */
export type CanvasSide = "top" | "right" | "bottom" | "left";
export const CANVAS_SIDES: readonly CanvasSide[] = ["top", "right", "bottom", "left"];
export const CANVAS_LINK_LABEL_MAX = 200;

/**
 * 连线 (2026-10-19): a line the person drew from one card (task, reference or note) to another, side to side, with an
 * arrow at `to` and an optional label. Unlike a dependency it means only what its label says.
 */
export interface CanvasLink {
  id: Id;
  /** Node ids (not task ids). */
  from: Id;
  fromSide: CanvasSide;
  to: Id;
  toSide: CanvasSide;
  label?: string;
}

/** Global todo, independent of workspaces until converted into a task. */
export interface TodoItem {
  id: Id;
  text: string;
  done: boolean;
  workspaceId: Id | null;
  /** Set once converted into a task. */
  taskId: Id | null;
  createdAt: Timestamp;
}

// Collaboration (stage 5): what sessions leave for people and for each other. Agents write these through the AMO
// MCP, scoped to the session that calls; people read and act on them in the workbench.

/** A progress note or handoff summary on a task. `sessionId` null: written by the person. */
export interface TaskNote {
  id: Id;
  taskId: Id;
  sessionId: Id | null;
  kind: "progress" | "handoff";
  text: string;
  createdAt: Timestamp;
}

/**
 * A scheduler's proposal to start work on a whole-picture todo (stage 7, design/scheduler.md). Nothing starts until the
 * person approves; approving turns the todo into a task and starts its first session with the prompt.
 */
export interface ScheduleProposal {
  id: Id;
  todoId: Id;
  workspaceId: Id;
  profileId: Id;
  prompt: string;
  reason: string;
  state: "pending" | "approved" | "rejected" | "expired";
  /** The scheduler session that proposed it; null when made through the API. */
  sessionId: Id | null;
  /** The task made on approval. */
  taskId: Id | null;
  createdAt: Timestamp;
  decidedAt: Timestamp | null;
}

/** One step of a task's checklist. They came from extension packs' task templates (stage 6); the packs went on 10-31, so
 * nothing makes new ones — old tasks keep theirs, readable and tickable (the 11-03 audit: kept as is, plans/done/cleanup-2026-11.md). */
export interface ChecklistItem {
  id: Id;
  taskId: Id;
  position: number;
  text: string;
  done: boolean;
  /** Who ticked it: a session, or null for the person. */
  doneBySessionId: Id | null;
  doneAt: Timestamp | null;
  /** Where the step came from, e.g. "demo/gameplay" (pack/template). */
  source: string;
}

export type MailRecipient = { kind: "session"; sessionId: Id } | { kind: "task"; taskId: Id } | { kind: "topic"; topicId: Id };

/**
 * A message for another session or task. It never enters a conversation by itself: the person forwards it (or
 * dismisses it), or the recipient's agent reads it with `mailbox_read` on its next turn.
 */
export interface MailMessage {
  id: Id;
  /** Set by the sender on the Host. Older rows without a source must never be attributed by reading the body. */
  origin?: "person" | "manager" | "plane-requester" | "relay" | "dispatch";
  /** Only the receiving session may reopen a preview. The original recipient scope is checked again. */
  receivedBy?: Id;
  /** null means there is no authoring session. Use origin to distinguish replies and system receipts. */
  fromSessionId: Id | null;
  fromTaskId: Id | null;
  /** Set when the sender is a topic session (absent on mail from before topics). */
  fromTopicId?: Id | null;
  to: MailRecipient;
  text: string;
  state: "unread" | "read" | "forwarded" | "dismissed";
  createdAt: Timestamp;
  /** When it was read, forwarded or dismissed. */
  handledAt: Timestamp | null;
}

/** A question an agent puts to the person; the answer goes back to the asking session as mail. */
export interface DecisionRequest {
  id: Id;
  sessionId: Id;
  /** The asking session's owner: its task, or its topic. */
  taskId: Id | null;
  topicId?: Id | null;
  question: string;
  options: string[];
  /** Evidence and background (Markdown, 2026-11-17), shown folded under the question; keeps the question itself short. */
  detail?: string;
  state: "open" | "answered" | "withdrawn";
  answer: string | null;
  createdAt: Timestamp;
  answeredAt: Timestamp | null;
  /** The mail the answer went back as (2026-11-05): still unread once the turn is over, it goes in as a message. */
  mailId?: Id;
  /** A managed business question goes to this lead first; absent/null means it needs the person. */
  routedToTaskId?: Id | null;
  /** Absent on older requests, which are kept in Studio. External posting requires explicit opt-in. */
  audience?: "local" | "plane-requester";
  /** A local answer to an externally posted question does not have this source. */
  answerSource?: "plane-requester";
  /**
   * reviewerId/reviewerName: the Gorilla member the question @-es, recorded before posting; only their reply answers it, and a
   * repost @-es them again even if the card's requester changed. confirmed means a receipt or a read proved the comment was
   * sent, so it is never posted again. sentAt is recorded before each POST, including the one permitted repost, and reposted
   * records that the retry was spent. Every attempted POST counts and gets five minutes of read-only reconciliation (2026-12-09).
   */
  planeDelivery?: ({ state: "pending" | "posted" } | { state: "failed"; error: string }) & { allowAllReplies?: true; reviewerId?: string; reviewerName?: string; confirmed?: true; sentAt?: Timestamp; reposted?: true };
}

/** One quota window of a subscription (e.g. GPT's 5-hour and weekly limits). */
export interface UsageWindow {
  /** "5 小时", "每周", "Opus 每周"… */
  label: string;
  /** 0–100; null when the account did not say. */
  usedPercent: number | null;
  resetsAt: Timestamp | null;
}

/** How much of a subscription is used: the person's own GPT (Codex login) or Claude (setup-token) account. */
export interface AccountUsage {
  profileId: Id;
  /** The account's name as the profiles show it ("GPT", "Claude"). */
  label: string;
  windows: UsageWindow[];
  /** Why there is nothing to show (not logged in, no conversation yet…). */
  note: string | null;
  /** When these numbers were read; null when never. */
  updatedAt: Timestamp | null;
  /**
   * Claude 多账号 (2026-11-03): which of the Claude subscription's accounts this is; one entry per account, the current
   * one first. Absent for every other subscription (and for Claude with a single account).
   */
  account?: { id: Id; label: string; current: boolean };
}
