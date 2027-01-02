// Host API: REST requests/responses and the WS event stream. Host listens on 127.0.0.1 only.
import type { AccountUsage, Annotation, FolderAccessStatus, CanvasDoc, ChecklistItem, ScheduleProposal, DecisionRequest, Id, MailMessage, MailRecipient, ModelProfile, Point, TaskNetworkAccess, TaskNote, TodoItem, Session, SessionItem, SessionOptions, Task, TaskColumn, TaskPlan, PlannedTask, Relay, Timestamp, Topic, TopicDoc, Workspace } from "./entities.js";
import type { StudioModules } from "./studio-modules.js";
import type { InternalPluginChange, InternalPluginStatus } from "./internal-plugins.js";
import type { ExternalChange, ExternalInvocation, ExternalPreview, ExternalResponse, ExternalSignal, ExternalStatus } from "./external-plugins.js";
export { studioModules, type StudioModules } from "./studio-modules.js";
import type { CanvasRoutes } from "./canvas.js";
import type { TaskManagement } from "./task-management.js";
import type { TaskResult, TaskWorkflow, TaskWorkflowRoutes } from "./task-workflow.js";
import type { SharedContextView, SharedContext, TaskContextBinding, ContextReceipt, ContextSaveInput, ContextApplyInput, ContextSubmissionInput } from "./shared-context.js";
import type { ChannelRoutes } from "./channels.js";
import type { ChatFileRoutes } from "./chatfiles.js";
import type { CliRoutes } from "./cli.js";
import type { DataRoutes } from "./datamgmt.js";
import type { DutyRoutes } from "./duty.js";
import type { BotRecipient, BotRoutes } from "./bots.js";
import { splitFileRefItems, withFileRefs } from "./fileRefs.js";
import type { BotLeadOperationReceipt, BotLeadRoutes, BotLeadTaskState, BotLeadTermSummary } from "./bot-leads.js";
import type { WorktreeIntegrationRequirement, WorktreeIntegrationRoutes } from "./worktree-integrations.js";
import type { WorktreeCheckoutMode, WorktreeRoutes, WorktreeSettings } from "./worktrees.js";
import type { FileRoutes } from "./files.js";
import type { GitReviewRoutes } from "./gitreview.js";
import type { MaintenanceRoutes } from "./maintenance.js";
import type { DeviceRoutes } from "./devices.js";
import type { MarkRoutes } from "./marks.js";
import type { McpRoutes } from "./mcp.js";
import type { OpenInRoutes } from "./openin.js";
import type { PromptTemplateRoutes } from "./prompt-templates.js";
import type { QuestionRoutes } from "./questions.js";
import type { ResponsibilityRoutes } from "./responsibility.js";
import type { RemoteRoutes } from "./remote.js";
import type { TeamBoardBadgeSettings, TeamBoardHostRoutes } from "./team-board.js";
import type { GorillaRoutes } from "./gorilla.js";
import type { ViewPackRoutes } from "./viewpacks.js";
import type { SessionGoal, SessionGoalState, SessionGoalUpdate } from "./goals.js";
import type { LeadFilePolicy } from "./lead-policy.js";
import type { RoutingConfig, RoutingGenerateInput, RoutingGenerateResult } from "./routing.js";

export interface SkinGenerateInput {
  prompt: string;
  mode: "new" | "refine";
  currentSkin?: Record<string, unknown>;
  profileId?: Id;
}

export interface SkinGenerateResult {
  skin: Record<string, unknown>;
  summary: string;
  generatedBy: { profileId: Id; model: string | null };
}

export const HOST_DEFAULT_PORT = 47900;

/**
 * What a Host that cannot start sends its shell over the IPC channel before it exits (2026-10-28): `message` is for the
 * person, shown as it is (e.g. the data was migrated by a newer Studio).
 */
export const HOST_START_FAILED = "amo:host-start-failed";
export interface HostStartFailedMessage {
  type: typeof HOST_START_FAILED;
  message: string;
}

export interface StateSnapshot {
  /** Includes the common space (`builtin: "common"`), which the UI does not list as a project. */
  workspaces: Workspace[];
  topics: Topic[];
  tasks: Task[];
  sessions: Session[];
  profiles: ModelProfile[];
  /** Last event sequence included in this snapshot; subscribe to the event stream after it. */
  eventSeq: number;
}

/** Both sides reconstruct the same opening. Keep the filed message and its image order authoritative. */
export interface TodoSupplement {
  bodyLength: number | null;
  supplement: string;
  addedImages: number;
  recipients?: BotRecipient[];
}

export const TODO_CONTEXT = "请根据当前任务的标题和说明开始处理。如有关联原单，请先核对最新要求。";

export function composeTodoOpening(original: string, { bodyLength, supplement }: TodoSupplement): string {
  const filed = splitAnnotationRefs(bodyLength === null ? TODO_CONTEXT : original);
  const base = splitFileRefItems(filed.text);
  const extra = splitFileRefItems(supplement);
  const at = bodyLength ?? base.text.length;
  const text = [base.text.slice(0, at), extra.text.trim(), base.text.slice(at).trimStart()].filter(Boolean).join("\n\n");
  return composeAnnotationRefs(withFileRefs(text, [...base.refs, ...extra.refs]), filed.refs);
}

export interface NewSessionInput {
  /** Revision shown to the person choosing an explicit mode in the new-session form. */
  executionRevision?: string;
  /** Personal todo start. text already includes the supplement before any reference blocks. */
  todoStart?: "context" | { insertAt: number } | TodoSupplement;
  profileId: Id;
  /** Topic sessions only: one of the topic's projects; the common space when omitted. Task sessions use the task's. */
  workspaceId?: Id;
  /** First user message; when present the session starts a turn right away. */
  text?: string;
  /** Explicit first-message intent; omitted keeps legacy work behavior. Internal notification is not public. */
  purpose?: "inquiry" | "work" | "reopen";
  /** Images uploaded with POST /api/attachments that go with the first message (2026-10-19). */
  attachments?: Id[];
  /** Model, effort and permissions; the profile's defaults otherwise. */
  options?: SessionOptions;
  /**
   * 接续已有会话 (2026-11-05, plans/done/resume-cli-sessions.md): the id of a Claude session started outside Studio (a terminal,
   * the Claude desktop app; GET /api/claude/outside-sessions). The session goes on from a copy of it, its conversation
   * imported; the original is left as it is. Claude subscription only.
   */
  resumeFrom?: string;
  /**
   * The person confirmed starting a task whose prerequisites are not finished (2026-11-17, plans/done/task-dependencies.md):
   * without it the task's first session is refused. GET /api/tasks/:id/prerequisites says which wait.
   */
  confirmed?: boolean;
}

/** Either file a personal task for later, or start its first session in the selected project. */
export type NewTaskInput = {
  /** Desktop opt-in, recorded before opening the first work turn. */
  requireUserReview?: boolean;
  /** Reference expertise in the task's own sessions, without appointing a holder. */
  capabilityBotIds?: Id[];
  title?: string; description?: string; workspaceId?: Id | null; topicId?: Id | null; managerTaskId?: Id | null;
  /** World coordinates picked on this topic's canvas, for the card's centre when work starts. */
  canvasCenter?: Point;
  column?: TaskColumn; lead?: boolean; leadMode?: "local"; routingGroupId?: Id | null; firstSession?: NewSessionInput;
  /** Start a local task with this Bot's saved settings. Requires firstSession. */
  executorBotId?: Id;
  /** A plain sentence for old callers, or a filed first message with uploaded images. Older Hosts reject the object. */
  firstMessage?: string | { text: string; attachments: Id[] };
  /** An explicit mode wins over project and global settings. */
  worktree?: { branch?: string; commit?: string; sparse?: boolean };
  /** Advisory only. Freeze the roster when this local root is filed. */
  preferredBotGroupId?: Id;
  /** A top local lead (leadMode "local") gets one shared tree for itself and its cards unless this is false (2026-12-02). */
  leadWorktree?: boolean;
  /** Only applies to the home project of this new top lead. */
  leadCheckoutMode?: WorktreeCheckoutMode;
  /** The selected local branch of the top lead's project. Omit to use the current checkout. */
  leadBranch?: string;
  /** Optional task-level execution permission exception confirmed by the person (2026-12-28). */
  executionSetting?: import("./execution-permissions.js").NewTaskExecutionSetting;
};

/** 接续已有会话 (2026-11-05): a Claude session started outside Studio, as GET /api/claude/outside-sessions lists it. */
export interface OutsideSession {
  /** Claude Code's session id. */
  id: string;
  /** Its title (/rename), else Claude Code's summary or first prompt. */
  title: string;
  firstPrompt?: string;
  /** The folder it worked in. */
  cwd: string;
  /** The project whose folder is that one or holds it (the deepest); null when none does. */
  workspaceId: Id | null;
  /** Where it was started: `cli` (a terminal), `desktop` (the Claude desktop app), `other` (an IDE, …). */
  source: "cli" | "desktop" | "other";
  lastModified: Timestamp;
  createdAt?: Timestamp;
  /** Size of its transcript in bytes. */
  bytes?: number;
  gitBranch?: string;
}

export interface OutsideSessionList {
  sessions: OutsideSession[];
  /** Why nothing can be listed (the Claude subscription does not use the local Claude Code login); absent when it can. */
  unavailable?: string;
}

/** The end of an outside session's conversation, for recognising it before 接续. */
export interface OutsideSessionPreview {
  /** The last messages (text only), oldest first. */
  messages: Array<{ role: "user" | "assistant"; text: string }>;
  /** How many messages the conversation has since its last compaction (what is imported). */
  total: number;
  /** It was compacted: what comes before the last compaction is not imported. */
  compacted: boolean;
}

/** A model a profile can run, as its CLI lists it. */
export interface ModelOption {
  id: string;
  label: string;
  description?: string;
  /** Reasoning efforts this model takes (CLI values: low, medium, high, xhigh, max…); empty when it has none. */
  efforts: string[];
  defaultEffort?: string;
  /** What the profile runs when no model is chosen. */
  isDefault?: boolean;
  /**
   * Codex models with a fast speed tier (stage 13): the tier id to send (`priority`) and Codex's own note on it
   * ("2x speed, increased usage"). Absent when the model has none (DeepSeek, GLM, Claude).
   */
  fast?: { tier: string; description?: string };
}

/** One permission setting, as the runtime's CLI names it. */
export interface PermissionOption {
  id: string;
  label: string;
  description: string;
  /** Set when it cannot work on this machine (e.g. a Codex sandbox mode under an unusable Windows sandbox). */
  unavailable?: string;
}

/** What a profile offers: its models (with efforts) and its permission settings. */
export interface ProfileChoices {
  profileId: Id;
  /** A relay's GPT reference catalog timed out or failed; retry before caching these choices. */
  effortsPending?: boolean;
  models: ModelOption[];
  /** Hidden from pickers, still available for settings and existing sessions. */
  hiddenModels?: ModelOption[];
  permissions: PermissionOption[];
  defaultPermission: string;
  /** Studio enables Fast for new sessions on models that support it. */
  defaultFast?: boolean;
  /** Where the model list came from ("cli", or "builtin" when the CLI could not be asked). */
  source: "cli" | "builtin";
}

/**
 * 设置 → 模型: a profile's model order, visibility and new-session defaults. Ids the CLI no longer offers are ignored.
 */
export interface ModelPrefs {
  order?: string[];
  hidden?: string[];
  model?: string;
  effort?: string;
  /** Enable Fast by default for supported models on a Codex channel. */
  fast?: boolean;
  /** Offer native persistent reasoning for supported Codex models, independent of Goal. */
  continuousMode?: boolean;
  /** Codex only. Ordered, explicitly authorized backup channels. */
  failover?: boolean;
  fallbackProfiles?: string[];
}

/** Switching a saved model/effort combination never changes execution permissions. */
export interface SessionPreset {
  id: Id;
  name: string;
  profileId: Id;
  options: SessionOptions;
}

export type ApprovalDecision = "accept" | "decline";

/** One page of the scratchpad: its text and the images pasted into it (attachment ids, in order). */
export interface ScratchpadPage {
  text: string;
  attachments: string[];
}

/** The scratchpad (便签, stage 11): numbered pages shared by every window, kept by the Host. */
export interface Scratchpad {
  /** The pages shown; `pages.length` is the page count (1–9). */
  pages: ScratchpadPage[];
  /** Index into `pages` of the page every window shows. */
  activePage: number;
  /** Pages beyond the count that still hold something (1-based): lowering the count hides pages, never deletes them. */
  keptPages: number[];
  /** Null until first saved. */
  updatedAt: string | null;
}

export interface NewAnnotationInput {
  itemId: Id;
  quote: string;
  start: number;
  end: number;
  prefix?: string;
  suffix?: string;
  note: string;
}

/** What "open in terminal" produced. The token travels only through the named env var, never in `command`. */
export interface TerminalAttach {
  command: string;
  envVar: string | null;
  /** False in test mode or when the caller asked only for the command. */
  launched: boolean;
}

/**
 * A file Studio keeps for a conversation or the scratchpad: an image pasted or dropped in, stored in the data folder
 * (`attachments/`), never in a project. `path` is where agents read it.
 */
export interface Attachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  path: string;
  createdAt: string;
}

/** Image types Studio accepts as attachments. */
export const ATTACHMENT_MIMES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
/** Largest attachment, in bytes. */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

/** Features the person can turn off (设置 → 功能): their pages, panels and agent tools go away; their data stays. */
export type OptionalFeature = "planning" | "botGroupWork";

export const OPTIONAL_FEATURES: readonly { id: OptionalFeature; label: string; hint: string }[] = [
  { id: "planning", label: "调度提案", hint: "在看板上查看、批准或拒绝调度 agent 的开工提案" },
  { id: "botGroupWork", label: "群聊交办", hint: "在机器人群里选方案、建主控任务或追加要求。关闭后仍可查看已有任务，群聊和执行中的工作不受影响。" },
];

/**
 * 设置 → 测试功能 (2026-11-01, the user: 设置里加个测试功能页，这个功能加个开关): features still being tried out. The
 * opposite of OPTIONAL_FEATURES: off until the person turns one on, and the settings list the ones turned on.
 */
export type ExperimentalFeature = "panorama";

export const EXPERIMENTAL_FEATURES: readonly { id: ExperimentalFeature; label: string; hint: string }[] = [
  {
    id: "panorama",
    label: "全景",
    hint: "左边栏「全部任务」下面多一个「全景」：把所有专题画成一张地图，每个专题一块区域，每个任务一条路，会话是路上的节点，等你处理的会话立着牌子，点「N 件等你」依次飞过去。还在测试，只读不改数据，样子和内容以后会变。",
  },
];

/** Studio-wide settings kept by the Host (the look of the UI is per install, in the UI itself). */
export interface NetworkSettings {
  mode: "inherit" | "manual" | "direct";
  proxyUrl: string;
}

export interface NetworkTestResult {
  proxy: string;
  checks: Array<{ name: string; ok: boolean; message: string }>;
}

export const PLANE_WORKTREE_RETENTION_DAYS = [1, 3, 7, 14, 30, 90] as const;
export type PlaneWorktreeRetentionDays = typeof PLANE_WORKTREE_RETENTION_DAYS[number];

export type ExecutionPlanMode = "off" | "smart" | "required";
export type SubagentMode = "manual" | "proactive";
export const DEFAULT_SUBAGENT_LIMIT = 4;
export const MAX_SUBAGENT_LIMIT = 10;

export interface StudioSettings {
  /** Missing on a Host without the internal plugin manager. */
  readonly internalPlugins?: readonly InternalPluginStatus[];
  readonly externalPlugins?: readonly ExternalStatus[];
  readonly modules?: StudioModules;
  /** Global conversation checklist policy. Older Hosts omit this setting. */
  executionPlanMode?: ExecutionPlanMode;
  /** Global AMO helper policy. Older Hosts omit this setting. */
  subagentMode?: SubagentMode;
  /** Per personal request and concurrently per parent. Older Hosts omit this setting. */
  subagentLimit?: number;
  network?: NetworkSettings;
  /**
   * The common space: the built-in workspace where tasks without a project, the scheduler and topic sessions without
   * a project run. Always present (by default `common/` in the data folder).
   */
  commonWorkspace: Workspace;
  /** 常用预设: shown next to the composer of sessions on the same profile. */
  presets: SessionPreset[];
  /** Optional features turned off. */
  disabledFeatures: OptionalFeature[];
  /** This installation shows the team board and allows its Host routes and MCP tools. */
  teamTasksEnabled?: boolean;
  /** 左栏「团队任务」数字角标设置（我的 / 当前连接机器人 / 自定义列）。 */
  teamBoardBadge?: TeamBoardBadgeSettings;
  /** Days after local topic archive. Null means retain the execution worktrees. */
  planeWorktreeRetentionDays?: PlaneWorktreeRetentionDays | null;
  /** Only generated PNGs from successful Unity reviews. null keeps them indefinitely. */
  unityFrameRetentionDays?: PlaneWorktreeRetentionDays | null;
  /** 工作树创建、分支命名与自动清理设置（2026-12-07，支持按项目覆盖）。 */
  worktrees?: WorktreeSettings;
  botsEnabled?: boolean;
  confirmBotHomeReset?: boolean;
  /** Features still being tried out that the person turned on (设置 → 测试功能); off by default. */
  experimentalFeatures: ExperimentalFeature[];
  /**
   * 总主控的共享执行树 (2026-12-02): this Host gives a new top lead one shared tree per project and takes the person's
   * 「使用独立工作树」 choice. An older Host leaves it out, and the UI then offers no such choice.
   */
  leadTrees?: true;
  /** Supports choosing the starting branch of a top local lead. */
  leadBranches?: true;
  planeIntakeBranches?: true;
  /**
   * 设置 → 测试功能 → 开发界面目录 (2026-11-05, the user: iterate 全景's view without a release each time): a folder holding
   * a UI build (its index.html) the Host serves instead of the installed one; null when off. Kept in memory only, so
   * restarting Studio (the Host) goes back to the installed UI.
   */
  devUiDir: string | null;
  /**
   * 设置 → 功能 → 命令行适配 (2026-11-06, the user: Studio does it for everyone, with a switch to turn it off): agents get
   * PYTHONUTF8 / PYTHONIOENCODING and a few lines on Windows command lines in their instructions (sessions started from
   * then on; Codex from its next start). On by default.
   */
  shellHelp: boolean;
  /** Global shortcut that shows and hides the scratchpad window, as an Electron accelerator; "" when off. */
  scratchpadShortcut: string;
  /**
   * 便签「复制」: true joins the lines into one with spaces (安全换行, for pasting into a terminal CLI); false (the
   * default) keeps the lines, with Windows line breaks.
   */
  scratchpadSafeNewlines: boolean;
  /** How the Claude subscription signs in (设置 → 模型); sessions keep the way they were started. */
  /** The person's own Claude Code config dir and whether it holds a login (null: cannot tell on this system). */
  claudeLocal: { dir: string; signedIn: boolean | null };
  /** Claude 多账号 (2026-11-03): the accounts the Claude subscription can run on and which one it runs on now. */
  claudeAccounts: ClaudeAccountsState;
  /** Per profile id: model order and defaults (设置 → 模型). */
  modelPrefs: Record<string, ModelPrefs>;
  /** Per profile id: where its quota (subscription use or balance) shows (设置 → 额度); absent = the defaults. */
  quotaDisplay: Record<string, QuotaDisplay>;
  /**
   * 快速选择 (设置 → 模型): the model tiles of the new-task page, Quick Start and the new-session form, in order (Alt 1–6).
   * Empty: the models used last, then each profile's default.
   */
  quickModels: QuickModel[];
  /**
   * 自动压缩点 (设置 → 模型, 2026-10-17): the context size, in tokens, at which Claude and Codex sessions summarise their
   * conversation by themselves; null leaves it to each CLI (near the model's whole window).
   */
  autoCompactTokens: number | null;
  /** S18: channels (profile ids) with their own 自动压缩点, set on their page in 设置 → 模型; the rest use the above. */
  autoCompactProfiles: Record<string, AutoCompactChoice>;
  /** 项目分组 (2026-10-22): the left column's project groups, in order. */
  projectGroups: ProjectGroup[];
  /** 专题分组 (2026-10-27): the left column's topic groups, in order, like the project groups. */
  topicGroups: TopicGroup[];
  /** 设置 → 主控派工组 (2026-12-05): shared behavior pool & routing groups for lead dispatch. */
  routingConfig: RoutingConfig;
  leadFilePolicy?: LeadFilePolicy;
  executionPolicy?: import("./execution-permissions.js").ExecutionPolicy;
  executionPolicyRevision?: string;
}

/**
 * 项目分组 (2026-10-22): projects gathered under a name in the left column, only for the person to keep them in order
 * (unlike a topic, nothing else hangs on it and agents do not read it). A project is in at most one group.
 */
export interface ProjectGroup {
  id: Id;
  name: string;
  /** The person's own note; "" for none. */
  description: string;
  workspaceIds: Id[];
}

export const MAX_PROJECT_GROUPS = 50;

/** 专题分组 (2026-10-27): topics gathered under a name in the left column, for the person only; a topic is in at most one. */
export interface TopicGroup {
  id: Id;
  name: string;
  /** The person's own note; "" for none. */
  description: string;
  topicIds: Id[];
}

/** A channel's own 自动压缩点: tokens, or "cli" to leave it to the CLI. */
export type AutoCompactChoice = number | "cli";

/** The 自动压缩点 a channel's sessions get: its own, else the shared one; null = the CLI decides. */
export function autoCompactFor(s: Pick<StudioSettings, "autoCompactTokens" | "autoCompactProfiles">, profileId: string): number | null {
  const own = s.autoCompactProfiles?.[profileId];
  return own === "cli" ? null : (own ?? s.autoCompactTokens);
}

/** 自动压缩点 by default: the person's choice (2026-10-17), well below the 1M windows the CLIs would otherwise wait for. */
export const DEFAULT_AUTO_COMPACT_TOKENS = 272_000;
export const AUTO_COMPACT_MIN = 50_000;
export const AUTO_COMPACT_MAX = 1_000_000;

/** A profile and one of its models (null: the profile's default model). */
export interface QuickModel {
  profileId: Id;
  model: string | null;
}

export const MAX_QUICK_MODELS = 6;

/** Where one account's quota shows: the bottom of the left column (default on) and the Focus window (default off). */
export interface QuotaDisplay {
  footer: boolean;
  focus: boolean;
}

export const DEFAULT_QUOTA_DISPLAY: QuotaDisplay = { footer: true, focus: false };

/**
 * Where a Claude session runs. "local": the person's Claude Code login and ~/.claude (the Claude subscription, always,
 * since 2026-10-27). "token": Studio's own config dir — API-key channels, and in tests the subscription on a test token;
 * the person can no longer save a `claude setup-token` token (the person's call: Studio keeps no Claude.ai credential).
 */
export type ClaudeLogin = "token" | "local";

/**
 * Claude 多账号 (2026-11-03, the user): Claude Code keeps one login per config dir (CLAUDE_CONFIG_DIR, its documented
 * way to use several accounts). "default" is the person's own Claude Code dir (~/.claude, what a terminal uses); each
 * account added in 设置 → 模型 gets its own dir under ~/.claude-accounts, which shares the default dir's conversation
 * records (projects), skills, plugins, CLAUDE.md and settings.json, so a session can go on under another account.
 * Claude subscription sessions run on the current account; switching waits until no Claude session is at work.
 */
export interface ClaudeAccount {
  id: Id;
  /** The person's name for it, or the account's email when they gave none. */
  label: string;
  dir: string;
  /** The person's own Claude Code dir (cannot be removed). */
  isDefault: boolean;
  /** Whether the dir holds a login (Windows: `.credentials.json`); null when this system cannot tell. */
  signedIn: boolean | null;
  /** From `claude auth status` (read after signing in and now and then). */
  email: string | null;
  /** "max", "pro", … */
  plan: string | null;
  /** A sign-in under way in Studio (设置 → 模型 → 添加账号 / 重新登录). */
  login: ClaudeAccountLogin | null;
}

export interface ClaudeAccountLogin {
  state: "waiting" | "failed";
  /** The sign-in page, when the browser did not open by itself. */
  url: string | null;
  /** Why it failed. */
  error: string | null;
}

export interface ClaudeAccountsState {
  current: Id;
  accounts: ClaudeAccount[];
  /** Why switching is not possible now (a Claude session is at work); null when it is. */
  switchBlocked: string | null;
}

/**
 * 设置 → 模型 (2026-10-24): the Claude Code that Claude sessions run on. The portable build ships none: the person's own
 * install is used, and without one the channels on Claude Code are `unavailable`. `source`: "bundled" = the copy that
 * comes with the SDK (a source checkout), "installed" = the person's, "env" = AMO_STUDIO_CLAUDE.
 */
export interface ClaudeCodeStatus {
  path: string | null;
  source: "bundled" | "installed" | "env" | null;
  version: string | null;
  /** The Claude Code version Studio's Agent SDK was built with. */
  sdkVersion: string | null;
  /** `version` is older than `sdkVersion`: some of what Studio asks of it may be missing. */
  outdated: boolean;
}

/** A model credential the profiles use: whether it is stored, never its value. */
/**
 * 设置 → 模型 → DeepSeek Harness (stage 17): the DSH source clone DeepSeek sessions run on. `built`: its CLI is built
 * (`apps/cli/lib/bin.js`). `check`: the last 「检查」 (starts DSH over ACP and opens a session, no model call).
 */
export interface DshStatus {
  /** DeepSeek engine: "api" = direct official API; "auto" = installed desktop app, else clone; "clone" = clone. */
  source: "auto" | "clone" | "api";
  /**
   * The installed desktop app, if any, and where it was found (2026-11-02): AMO_STUDIO_DSH_DESKTOP, the folder chosen
   * in 设置, the usual folder, or where the registry says it was installed.
   */
  desktop: { path: string; version: string | null; from: "env" | "chosen" | "default" | "registry" } | null;
  /** The usual folder of the desktop app (or AMO_STUDIO_DSH_DESKTOP's). */
  desktopDir: string | null;
  /** The desktop app's folder chosen in 设置 (installed somewhere else), or null: looked for. */
  desktopChosen: string | null;
  /** What sessions run on now; null when nothing usable (`unavailable` says why). */
  active: { kind: "desktop" | "clone" | "api"; version: string | null } | null;
  unavailable: string | null;
  /** The source clone's folder (used when source is "clone", or when no desktop app is installed). */
  path: string | null;
  version: string | null;
  /** Short hash and date of the clone's checked-out commit. */
  commit: string | null;
  commitDate: string | null;
  built: boolean;
  /** The Node that runs DSH and its version (DSH needs 22.19 or newer). */
  node: { path: string; version: string | null } | null;
  check: DshCheck | null;
  /**
   * How the built-in DeepSeek signs in (2026-11-03): "account" — the DeepSeek account signed in in the DSH desktop app
   * (no key); "key" — the API key saved in Studio. Third-party DeepSeek channels always use their own key.
   */
  auth: "account" | "key";
  /** The desktop app's credentials file and whether a DeepSeek account is signed in there. */
  account: { file: string; signedIn: boolean };
  /** Whether the built-in DeepSeek's API key is saved. */
  keySaved: boolean;
  /**
   * API 直连一轮回复最多输出多少 token（2026-11-30，人：撞到上限要能自己调）：设置里的值，没设置时是默认的 16384。
   * 这个数只是发给接口的 `max_tokens`；型号真正能写多长由它决定。
   */
  maxOutputTokens: number;
}

export interface DshCheck {
  ok: boolean;
  at: Timestamp;
  /** What failed, or e.g. "可用 · ACP 1 · 3 个型号". */
  message: string;
  /** The version and commit it checked. */
  version: string | null;
  commit: string | null;
  /** Which DSH it checked (absent on checks from before 2026-10-26: the clone). */
  kind?: "desktop" | "clone" | "api";
}

/**
 * 设置 → 统计 (2026-10-27): tokens per local day and model, counted again from every turn's usage each time it is asked
 * for. A model is a profile (a channel: Claude, GPT, GLM, a third-party one); subagents and delegated sessions count
 * under the model they ran on. `input` here is what was not read from the cache (the runtimes' input minus cachedInput).
 */
export interface TokenStatsDay {
  /** YYYY-MM-DD in the Host's time zone, from the turn's start. */
  date: string;
  profileId: string;
  input: number;
  cached: number;
  output: number;
  turns: number;
}

export interface TokenStatsModel {
  profileId: string;
  label: string;
  runtime: import("./entities.js").SessionRuntime | null;
  model: string | null;
  /** No longer among the profiles (a channel that was deleted): still counted, under its old id. */
  removed: boolean;
}

export interface TokenStats {
  /** Counted locally. No task information or conversation text is sent to the usage plugin. */
  communication?: import("./communication.js").CommunicationStats;
  /** Turn start in [from, to), UTC ISO timestamps at minute precision. Absent for all history. */
  range?: { from: Timestamp; to: Timestamp };
  generatedAt: Timestamp;
  /** How long counting took. */
  ms: number;
  /** Turns with usage that were counted. */
  turns: number;
  days: TokenStatsDay[];
  models: TokenStatsModel[];
}

/** Review counts per participating Bot. Historical counters carry no individual timestamps or reasoning levels. */
export interface DeliveryCounts {
  accepted: number;
  returned: number;
}
export interface DeliveryStats {
  totals: DeliveryCounts;
  bots: (DeliveryCounts & { botId: Id; name: string; avatar?: string | null })[];
  projects: (DeliveryCounts & { workspaceId: Id; name: string })[];
  models: (DeliveryCounts & { profileId?: Id; model?: string | null })[];
  routes: (DeliveryCounts & { routeKey?: string; name?: string })[];
}

export interface CredentialStatus {
  id: string;
  /** The profiles that use it, e.g. "Claude 订阅". */
  usedBy: string[];
  saved: boolean;
  /** Only the Claude subscription token can be saved from Studio; API keys come from old AMO's settings. */
  writable: boolean;
}

export interface SessionForkRequest {
  profileId?: Id;
  /** A sibling uses the source's parent. With no parent this creates a new main conversation. */
  placement?: "sibling" | "child";
  title?: string;
  options?: Pick<SessionOptions, "model" | "effort" | "permission" | "fast">;
  /** Studio's item id of the completed turn to fork through. */
  turnItemId?: Id;
  newWorktree?: boolean;
  /** Local branch to check out in the new worktree. Omit to use the source checkout's HEAD. */
  branch?: string;
}

export interface SessionForkOptions {
  permissionLocked?: boolean;
  siblingLocked?: boolean;
  git: { branch: string | null; head: string | null; branches: string[] } | null;
}

/**
 * Every REST route as `"METHOD /path"` with its request body and response. `:id` segments are path params. The routes
 * of a topic with a protocol file of its own are declared there (8b, 2026-11-06: remote.ts's RemoteRoutes and the
 * like); the shared ones (workspaces, tasks, topics, sessions, settings…) are here. Host's `route()` checks each
 * route against this (packages/host/src/http/route.ts).
 */
export interface HostRoutes
  extends CanvasRoutes,
    ResponsibilityRoutes,
    ChannelRoutes,
    ChatFileRoutes,
    CliRoutes,
    DataRoutes,
    DutyRoutes,
    BotRoutes,
    BotLeadRoutes,
    FileRoutes,
    GitReviewRoutes,
    MaintenanceRoutes,
    DeviceRoutes,
    WorktreeRoutes,
    MarkRoutes,
    McpRoutes,
    OpenInRoutes,
    PromptTemplateRoutes,
    QuestionRoutes,
    RemoteRoutes,
    TeamBoardHostRoutes,
    GorillaRoutes,
    TaskWorkflowRoutes,
    ViewPackRoutes,
    WorktreeIntegrationRoutes {
  "GET /api/state": { req: void; res: StateSnapshot };
  /**
   * Whether the Host answers (the shell's keepalive). No token needed (2026-10-28). `running`: sessions at work, counted
   * as the board's 进行中 (running, waiting for the person mid-turn, about to go on by itself, or in a terminal), for the
   * AMO platform to ask before it updates Studio. `version` (2026-10-29): the Studio that started this Host ("dev" from
   * the sources), so the platform can tell a Host older than the Studio it has installed.
   */
  "GET /api/health": { req: void; res: { ok: true; pid: number; running: number; version: string } };
  /**
   * Stops the Host (2026-10-29: the tray's 完全退出, the platform's 重启 Studio). Token needed. With sessions at work it
   * answers 409 `{ ok: false, running }` unless `interrupt` is true (the person agreed to cut them). Accepted, the Host
   * writes host-exit.json and stops; a shell on it quits too.
   */
  "POST /api/shutdown": { req: { interrupt?: boolean; expectedPid?: number }; res: { ok: true; running: number } };
  "POST /api/workspaces": { req: { path: string; name?: string }; res: Workspace };
  "DELETE /api/workspaces/:id": { req: void; res: { ok: true } };
  /** Local Git branches available for a new task's checkout. */
  "GET /api/workspaces/:id/git-options": { req: void; res: SessionForkOptions };
  /** 编辑项目: its name in Studio (the folder keeps its own) and its note; an empty note clears it. */
  /** allowedBotIds: the project's 可接卡 Bot 名单 (Bot 持卡 step 5); [] clears it, left out keeps it. */
  "PATCH /api/workspaces/:id": { req: { name?: string; description?: string; allowedBotIds?: Id[] }; res: Workspace };
  /** Archives the project with all its tasks (and their sessions); the common space cannot be archived. */
  "POST /api/workspaces/:id/archive": { req: void; res: { workspace: Workspace; tasks: Task[] } };
  /** Restores the project and the tasks that were archived with it. */
  "POST /api/workspaces/:id/unarchive": { req: void; res: { workspace: Workspace; tasks: Task[] } };
  "GET /api/settings": { req: void; res: StudioSettings };
  "POST /api/settings/network/test": { req: NetworkSettings; res: NetworkTestResult };
  "POST /api/settings/network/apply": { req: void; res: { ok: boolean } };
  /** The Claude Code that Claude sessions run on (2026-10-24). */
  "GET /api/claude-code": { req: void; res: ClaudeCodeStatus };
  /** Looks for it again (e.g. just installed); the channels on Claude Code follow (`profiles.updated`). */
  "POST /api/claude-code/check": { req: void; res: ClaudeCodeStatus };
  /** The DSH clone DeepSeek · DSH sessions use (stage 17). */
  "GET /api/dsh": { req: void; res: DshStatus };
  "GET /api/sessions/:id/choices": { req: void; res: ProfileChoices };
  /** Sets (or with null clears) the clone's folder; it must hold a DSH checkout (`apps/cli`). */
  "PUT /api/dsh": { req: { path?: string | null; source?: "auto" | "clone" | "api"; desktopPath?: string | null; auth?: "account" | "key"; maxOutputTokens?: number | null }; res: DshStatus };
  /** Starts DSH over ACP and opens a session in a scratch folder, without a model call; the result is kept. */
  "POST /api/dsh/check": { req: void; res: DshStatus };
  /**
   * A DSH session's folder-access notice (NoticeAction): gives the person inherited full control of the session's
   * folder (the old permissions saved first), so DSH's write sandbox can be set up there. Answers at once; the notice
   * shows how it went.
   */
  "POST /api/sessions/:id/folder-access": { req: void; res: { ok: true } };
  /** A human may decide on the stored preview only. The request never supplies a file path or replacement text. */
  "POST /api/sessions/:id/lead-operations/:itemId": { req: { decision: "approve" | "reject"; version: string }; res: SessionItem };
  "POST /api/sessions/:id/lead-patches/:itemId": { req: { decision: "apply" | "reject"; baseHash: string; resultHash: string }; res: SessionItem };
  /**
   * 设置 → 项目与目录 (2026-10-23): each project's folder, read for what DSH's write sandbox needs. `available` is
   * false where Studio cannot read or fix them (not Windows).
   */
  "GET /api/dsh/folders": { req: void; res: { available: boolean; folders: FolderAccessStatus[] } };
  /** One project's folder (the hint under 工程内写 asks before a DSH session starts there); 404 where not available. */
  "GET /api/dsh/folders/:workspaceId": { req: void; res: FolderAccessStatus };
  /** Sets one project's folder up (as the session notice does); answers at once with `running`, GET follows it. */
  "POST /api/dsh/folders/:workspaceId/fix": { req: void; res: FolderAccessStatus };
  /** Scans a set-up folder for .exe files again (after a build made new ones) and sets them back to Medium. */
  "POST /api/dsh/folders/:workspaceId/scan": { req: void; res: FolderAccessStatus };
  /** 恢复原来的权限 (2026-10-26): DSH's sandbox entries, the Low label and the full control Studio granted go. */
  "POST /api/dsh/folders/:workspaceId/revert": { req: void; res: FolderAccessStatus };
  /**
   * Quota use of the subscriptions (GPT through the Codex login, Claude through its token). `?refresh=1` asks the
   * accounts now (GPT: may start its app-server); otherwise the last numbers read.
   */
  "GET /api/usage": { req: void; res: AccountUsage[] };
  /**
   * 接续已有会话 (2026-11-05): Claude sessions started outside Studio (a terminal, the Claude desktop app) that are not
   * Studio's and were not taken on yet, most recent first. Start one with `firstSession.resumeFrom` (POST /api/tasks).
   */
  "GET /api/claude/outside-sessions": { req: void; res: OutsideSessionList };
  "GET /api/claude/outside-sessions/:id/preview": { req: void; res: OutsideSessionPreview };
  /** Claude 多账号 (2026-11-03): the accounts (also in `settings.claudeAccounts`, which follows every change). */
  "GET /api/claude-accounts": { req: void; res: ClaudeAccountsState };
  /** 添加账号: a new account dir, and Claude Code's sign-in started for it (the browser opens; `login.url` otherwise). */
  "POST /api/claude-accounts": { req: { label?: string; /** Test runs only (AMO_STUDIO_TEST=1): no sign-in started. */ signIn?: false }; res: ClaudeAccountsState };
  /** 重新登录: the sign-in again for an account (expired or signed out). */
  "POST /api/claude-accounts/:id/login": { req: void; res: ClaudeAccountsState };
  /** The code the sign-in page shows, when the browser could not hand it back by itself. */
  "POST /api/claude-accounts/:id/login/code": { req: { code: string }; res: ClaudeAccountsState };
  /** Stops a sign-in; a new account that never signed in goes with it. */
  "DELETE /api/claude-accounts/:id/login": { req: void; res: ClaudeAccountsState };
  /** Reads email and plan again (`claude auth status`). */
  "POST /api/claude-accounts/:id/refresh": { req: void; res: ClaudeAccountsState };
  /** Renames an account. */
  "PATCH /api/claude-accounts/:id": { req: { label: string }; res: ClaudeAccountsState };
  /** 切换: the Claude subscription runs on this account from now on; refused (conflict) while a Claude session is at work. */
  "PUT /api/claude-accounts/current": { req: { id: Id }; res: ClaudeAccountsState };
  /** Removes an added account: its login and dir (the shared records stay with the default account). Not the default or current one. */
  "DELETE /api/claude-accounts/:id": { req: void; res: ClaudeAccountsState };
  /** Raw bytes in the body (not JSON), the type in `content-type`, the file name in `?name=`. */
  "POST /api/attachments": { req: void; res: Attachment };
  /** The file itself; also accepts `?token=` so an <img> can load it. */
  "GET /api/attachments/:id": { req: void; res: Blob };
  /** `commonDir`: moves the common space to this folder (created if missing; it must not be a registered project). */
  "PUT /api/settings": { req: { network?: NetworkSettings; commonDir?: string; devUiDir?: string | null; presets?: SessionPreset[]; disabledFeatures?: OptionalFeature[]; experimentalFeatures?: ExperimentalFeature[]; teamTasksEnabled?: boolean; teamBoardBadge?: TeamBoardBadgeSettings; planeWorktreeRetentionDays?: PlaneWorktreeRetentionDays | null; unityFrameRetentionDays?: PlaneWorktreeRetentionDays | null; worktrees?: WorktreeSettings; expectedWorktrees?: WorktreeSettings; expectedPlaneWorktreeRetentionDays?: PlaneWorktreeRetentionDays | null; botsEnabled?: boolean; confirmBotHomeReset?: boolean; executionPlanMode?: ExecutionPlanMode; subagentMode?: SubagentMode; subagentLimit?: number; shellHelp?: boolean; scratchpadShortcut?: string; modelPrefs?: Record<string, ModelPrefs | null>; scratchpadSafeNewlines?: boolean; quotaDisplay?: Record<string, QuotaDisplay | null>; quickModels?: QuickModel[]; autoCompactTokens?: number | null; autoCompactProfiles?: Record<string, AutoCompactChoice | null>; projectGroups?: Array<Omit<ProjectGroup, "id"> & { id?: Id }>; topicGroups?: Array<Omit<TopicGroup, "id"> & { id?: Id }>; routingConfig?: RoutingConfig; leadFilePolicy?: { expected: LeadFilePolicy; value: LeadFilePolicy } }; res: StudioSettings };
    /** AI-assisted generation of a lead routing group from a natural-language description (2026-12-05). */
  "POST /api/routing/generate": { req: RoutingGenerateInput; res: RoutingGenerateResult };
  /** AI-assisted generation of a custom appearance skin from a natural-language description (2026-12-15). */
  "POST /api/skin/generate": { req: SkinGenerateInput; res: SkinGenerateResult };
  /** Models (with reasoning efforts) and permission settings of a profile, asked from its CLI. */
  "GET /api/profiles/:id/choices": { req: void; res: ProfileChoices };
  "GET /api/credentials": { req: void; res: CredentialStatus[] };
  "GET /api/stats/tokens": { req: void; res: TokenStats };
  "GET /api/stats/deliveries": { req: void; res: DeliveryStats };
  "PUT /api/internal-plugins/:id": { req: InternalPluginChange; res: StudioSettings };
  "POST /api/internal-plugins/robot-office/layout": { req: import("./internal-plugins.js").RobotOfficeRequest; res: import("./internal-plugins.js").RobotOfficeLayout };
  "POST /api/internal-plugins/refs-storage": { req: import("./internal-plugins.js").RefsStorageRequest; res: import("./internal-plugins.js").RefsStorageStatus };
  "POST /api/internal-plugins/refs-drive": { req: import("./internal-plugins.js").RefsDriveRequest; res: import("./internal-plugins.js").RefsDriveStatus };
  "GET /api/unity/summary": { req: void; res: import("./unity-console.js").UnitySummary };
  "GET /api/unity/console": { req: void; res: import("./unity-console.js").UnityConsole };
  "GET /api/unity/tasks/:taskId/runs": { req: void; res: import("./unity-console.js").UnityConsoleRun[] };
  "GET /api/unity/tasks/:taskId/runs/:runId": { req: void; res: import("./unity-console.js").UnityRunDetail };
  "GET /api/unity/tasks/:taskId/runs/:runId/:kind": { req: void; res: Blob };
  "GET /api/unity/storage": { req: void; res: import("./unity-storage.js").UnityStorage };
  "POST /api/unity/control": { req: import("./unity-console.js").UnityControl; res: import("./unity-console.js").UnityConsole };
  "POST /api/desktop-assistant/plan": { req: import("./internal-plugins.js").DesktopAssistantRequest; res: import("./internal-plugins.js").DesktopAssistantPlan };
  "POST /api/external-plugins/preview": { req: { source: string }; res: ExternalPreview };
  "PUT /api/external-plugins/:id": { req: ExternalChange; res: StudioSettings };
  "POST /api/external-plugins/:id/invoke": { req: ExternalInvocation; res: ExternalResponse };
  "POST /api/external-plugins/:id/confirm": { req: { revision: string; proposalId: string }; res: { taskId: string } };
  /** Saves a writable credential (the Claude subscription token) in the Windows Credential Manager. */
  "PUT /api/credentials/:id": { req: { secret: string }; res: CredentialStatus[] };
  "DELETE /api/credentials/:id": { req: void; res: CredentialStatus[] };
  /**
   * `workspaceId` null or absent: the common space. `topicId`: put it in that topic. Without `firstSession` the task is
   * only filed (column `todo` unless given); with it, the first session starts.
   */
  "POST /api/tasks": {
    /** `firstMessage`: filed without a session (放进待办), its first-session text or text plus uploaded image ids. */
    req: NewTaskInput;
    res: { task: Task; session: Session | null };
  };
  /** File a note selection once, or recover its receipt without starting a session. */
  "POST /api/tasks/from-note": {
    req: { operationId: string; workspaceId: string; action: "check" | "confirm"; text: string; attachments: string[] };
    res: { taskId?: string; repeated: boolean };
  };
  /** A separate route ensures an older Host cannot silently start a plain model session. */
  "POST /api/tasks/with-capabilities": { req: NewTaskInput & { capabilityBotIds: Id[] }; res: { task: Task; session: Session | null } };
  "PATCH /api/tasks/:id/capabilities": { req: { add: Id } | { remove: Id }; res: Task };
  "POST /api/tasks/execute-with-bot": {
    req: NewTaskInput & { executorBotId: Id };
    res: { task: Task; session: Session | null };
  };
  /**
   * `workspaceId` (null: the common space) only while the task has no sessions. `topicId` moves the task to another
   * topic or out of its topic (null); its place, group and dependencies on the old topic's canvas are removed.
   */
  "PATCH /api/tasks/:id": { req: { title?: string; description?: string; firstMessage?: string; lead?: boolean; routingGroupId?: Id | null; managerTaskId?: Id | null; relayAuto?: boolean; column?: TaskColumn; workspaceId?: Id | null; topicId?: Id | null }; res: Task };
  "GET /api/tasks/:id/management": { req: void; res: TaskManagement };
  "GET /api/tasks/:id/network-access": { req: void; res: TaskNetworkAccess };
  "POST /api/execution-policy/preview": { req: { value: import("./execution-permissions.js").ExecutionPolicy }; res: import("./execution-permissions.js").ExecutionPolicyPreview };
  "PUT /api/execution-policy": { req: { expected: import("./execution-permissions.js").ExecutionPolicy; value: import("./execution-permissions.js").ExecutionPolicy; revision?: string }; res: StudioSettings };
  "GET /api/tasks/:id/execution-setting": { req: void; res: import("./execution-permissions.js").TaskExecutionView };
  "PUT /api/tasks/:id/execution-setting": { req: import("./execution-permissions.js").TaskExecutionUpdate; res: import("./execution-permissions.js").TaskExecutionView };
  "GET /api/tasks/:id/execution": { req: void; res: import("./execution-permissions.js").ExecutionBatch };
  "PATCH /api/tasks/:id/execution": { req: import("./execution-permissions.js").ExecutionChange; res: import("./execution-permissions.js").ExecutionBatch };
  "PATCH /api/tasks/:id/network-access": { req: { enabled: boolean }; res: TaskNetworkAccess };
  "GET /api/tasks/:id/workflow": { req: void; res: TaskWorkflow };
  "PATCH /api/tasks/:id/workflow/commissioned-review": { req: { enabled: boolean; pendingResultId?: Id }; res: Task };
  "PATCH /api/tasks/:id/workflow/delivery-mode": { req: { mode: "delivery" | "strict" | "auto"; pendingResultId?: Id }; res: Task };
  "POST /api/tasks/:id/workflow/manual-complete": { req: { resultId: Id }; res: Task };
  /** The task's prerequisites not finished yet (2026-11-17, plans/done/task-dependencies.md). */
  "GET /api/tasks/:id/prerequisites": { req: void; res: Task[] };
  /** Every live task still waiting for prerequisites: task id → their ids (the board, the task page, the canvas). */
  "GET /api/prerequisites": { req: void; res: Record<Id, Id[]> };
  "POST /api/tasks/:id/workflow/retry-notice": { req: { noticeId: Id }; res: { ok: true } };
  "POST /api/tasks/:id/workflow/submit": { req: { sessionId: Id } & Pick<TaskResult, "summary" | "deliveryBody" | "verification" | "acceptanceChecks" | "worktrees" | "unityPlayModeTest"> & ContextSubmissionInput; res: TaskResult };
  "POST /api/tasks/:id/workflow/review": { req: { sessionId: Id; resultId: Id; accept: boolean; review: string; contextExplanation?: string }; res: TaskResult };
  /** Studio user only, guarded by the REST credential, never exposed as an AI tool. */
  "POST /api/tasks/:id/workflow/user-review": { req: { resultId: Id; accept: boolean; botDecision?: "adopt" | "discard"; review: string; contextExplanation?: string; continuationIds?: Id[]; dependentIds?: Id[]; returnRevision?: string; attachments?: Id[] }; res: TaskResult };
  "POST /api/tasks/:id/workflow/confirm-delivered": { req: { resultId: Id; review: string; contextExplanation?: string; continuationIds: Id[]; dependentIds: Id[] }; res: TaskResult };
  "GET /api/tasks/:id/context": { req: void; res: SharedContextView };
  "POST /api/shared-context/save": { req: ContextSaveInput & { sessionId: Id }; res: SharedContext };
  "POST /api/shared-context/publish": { req: { sessionId: Id; contextId: Id; baseRevision: number }; res: SharedContext };
  "POST /api/shared-context/apply": { req: ContextApplyInput & { sessionId: Id }; res: TaskContextBinding[] };
  "POST /api/shared-context/adopt": { req: { sessionId: Id; contextId: Id; version: number }; res: ContextReceipt };
  /** Archives the task and all its sessions; returns the task. */
  "POST /api/tasks/:id/archive": { req: void; res: Task };
  "POST /api/tasks/:id/unarchive": { req: void; res: Task };
  "POST /api/topics": { req: { title: string; workspaceIds?: Id[] }; res: Topic };
  "PATCH /api/topics/:id": { req: { title?: string; workspaceIds?: Id[]; description?: string }; res: Topic };
  /** A topic's documents (stage 16), oldest first. */
  "GET /api/settings/topic-memory": { req: void; res: import("./topic-memory.js").TopicMemoryPreferences };
  "PUT /api/settings/topic-memory": { req: { topicId: string | null; options: import("./topic-memory.js").TopicMemoryOptions | null }; res: import("./topic-memory.js").TopicMemoryPreferences };
  "GET /api/topics/:id/memory": { req: void; res: import("./topic-memory.js").TopicMemoryView };
  "POST /api/topics/:id/memory": { req: import("./topic-memory.js").TopicMemoryAction; res: { ok: true } };
  "GET /api/topics/:id/docs": { req: void; res: TopicDoc[] };
  "POST /api/topics/:id/docs": { req: { title: string; body?: string }; res: TopicDoc };
  "PATCH /api/topic-docs/:id": { req: { title?: string; body?: string }; res: TopicDoc };
  "DELETE /api/topic-docs/:id": { req: void; res: { ok: true } };
  /** 主控's proposals (stage 16): the open ones, and those decided in the last day. */
  "GET /api/task-plans": { req: void; res: TaskPlan[] };
  /**
   * Accepts a proposal with the person's changes: the tasks kept (each may be edited) are made, put on the topic's
   * canvas with their dependencies. Returns the committed decision. With `run`, eligible first sessions start in
   * the background as their prerequisites are met. Otherwise, the tasks wait in 待办.
   */
  "POST /api/task-plans/:id/accept": { req: { tasks: Array<PlannedTask & { include?: boolean }>; run: boolean }; res: TaskPlan };
  "POST /api/task-plans/:id/dismiss": { req: { note?: string }; res: TaskPlan };
  /** 传话 (stage 16): the pending ones, and those decided in the last day. */
  "GET /api/relays": { req: void; res: Relay[] };
  "POST /api/relays/:id/deliver": { req: void; res: Relay };
  "POST /api/relays/:id/dismiss": { req: void; res: Relay };
  /** Archives the topic with its sessions and all its tasks (and their sessions). */
  "POST /api/topics/:id/archive": { req: void; res: { topic: Topic; tasks: Task[] } };
  /** Restores the topic and the tasks that were archived with it. */
  "POST /api/topics/:id/unarchive": { req: void; res: { topic: Topic; tasks: Task[] } };
  /** A topic session (专题会话): coordinates the topic's tasks; runs in one of its projects or the common space. */
  "POST /api/topics/:id/sessions": { req: NewSessionInput; res: Session };
  "POST /api/tasks/:id/sessions": { req: NewSessionInput; res: Session };
  /** Latest assistant text per switchable session, for the task header's local search. */
  "GET /api/tasks/:id/session-replies": { req: void; res: Record<Id, string> };
  /** `?after=<seq>`: only later ones. `?tail=<n>`: the last n plus any earlier pending questions and approvals.
   * `?before=<seq>&tail=<n>`: up to n (1–1000) items strictly before seq, oldest first, no extras. Mutually exclusive with after.
   * Use the oldest of the last n rows (ignoring extra pending items) as the first backward cursor.
   * `?edits=1`: only items with recorded file edits, independent of paging. Add `&first=1` to stop at the first match. */
  "GET /api/sessions/:id/items": { req: void; res: SessionItem[] };
  "GET /api/sessions/:id/work-alerts": { req: void; res: { failed: number; paths: string[] } };
  /** Starts a turn when idle, steers the running turn otherwise. */
  /** `queue`: a Claude session was mid-turn; the message runs as the next turn. Codex steers the running turn instead. */
  /**
   * `attachments`: ids of images uploaded with POST /api/attachments, sent along (Codex `localImage`, Claude image
   * blocks); `text` may then be empty. Steered and queued messages carry them too.
   */
  /** `annotations`: annotations of this session the message refers to (批注1…); they go after the text, see composeAnnotationRefs. */
  /**
   * `now` (立即发送, 2026-11-02; Claude and Codex): while a turn runs, the model reads the message at once — the turn's
   * current step gives way (Ctrl+Enter); `mode` stays what the message would have been without it.
   */
  "POST /api/sessions/:id/messages": { req: { text: string; attachments?: Id[]; annotations?: Id[]; now?: boolean; afterTurn?: boolean; purpose?: "inquiry" | "work" | "reopen"; restartClaudeRef?: string }; res: { mode: "start" | "steer" | "queue" | "memory" } };
  "POST /api/sessions/:id/interrupt": { req: void; res: { ok: true } };
  /** 立即发送 on a message still waiting (delivery `waiting`): the running turn gives way and the model reads it now. Nothing when it is not waiting any more. */
  "POST /api/sessions/:id/items/:itemId/send-now": { req: void; res: { ok: true } };
  "PATCH /api/sessions/:id/items/:itemId/queued": { req: { text: string; originalText: string }; res: { ok: true } };
  "PATCH /api/sessions/:id/queue": { req: { original: Id[]; order: Id[] }; res: { ok: true } };
  "DELETE /api/sessions/:id/items/:itemId/queued": { req: void; res: { ok: true } };
  /** 重新发送 a message its process never read (delivery `unsent`): the same item goes again. */
  "POST /api/sessions/:id/items/:itemId/resend": { req: void; res: { mode: "start" | "steer" | "queue" } };
  /** Claude (stage 15): stop the session's loop, or switch going on by itself after a usage limit (Session.wake). */
  "POST /api/sessions/:id/wake": { req: { stopLoop: true } | { autoContinue: boolean }; res: Session };
  "PATCH /api/sessions/:id/card-execution": { req: { revision: string; mode: import("./execution-permissions.js").TaskExecutionMode }; res: import("./execution-permissions.js").SessionExecutionStatus };
  "GET /api/sessions/:id/lead-file-status": { req: void; res: import("./execution-permissions.js").SessionExecutionStatus };
  "PATCH /api/sessions/:id/lead-file-status": { req: { fixed: boolean }; res: import("./execution-permissions.js").SessionExecutionStatus };
  "GET /api/sessions/:id/goal": { req: void; res: SessionGoalState };
  "PUT /api/sessions/:id/goal": { req: SessionGoalUpdate; res: SessionGoalState };
  "DELETE /api/sessions/:id/goal": { req: void; res: SessionGoalState };
  /** 任务页侧栏「环境与上下文」(2026-11-18)：上下文分项；只有 Claude 给得出，其他运行时只有 unavailable。 */
  "GET /api/sessions/:id/context-usage": { req: void; res: import("./context-usage.js").SessionContextUsage };
  "GET /api/sessions/:id/fork-options": { req: void; res: SessionForkOptions };
  "POST /api/sessions/:id/fork": { req: SessionForkRequest; res: Session };
  /** Cross-runtime handoff: starts a continuation session on another profile/runtime in the same task & worktree with recent conversation context. */
  "POST /api/sessions/:id/switch-profile": { req: { profileId: Id; model?: string; note?: string }; res: Session };
  /** Renames the session in its runtime too (Codex thread name, Claude session title). */
  "PATCH /api/sessions/:id": { req: { title: string }; res: Session };
  /** Switches the session's model, effort or permissions (null clears back to the default). Codex: from the next turn. */
  "PATCH /api/sessions/:id/options": { req: { model?: string | null; effort?: string | null; permission?: string | null; fast?: boolean | null; executionRevision?: string }; res: Session };
  /** Archives the session together with its forks and subagents; returns every session changed. */
  "POST /api/sessions/:id/archive": { req: void; res: Session[] };
  "GET /api/tasks/:id/archive-children": { req: void; res: Session[] };
  "POST /api/tasks/:id/archive-children": { req: { days: number; selected: { id: string; updatedAt: string }[] }; res: Session[] };
  "POST /api/tasks/:id/restore-children": { req: { selected: { id: string; updatedAt: string }[] }; res: Session[] };
  "POST /api/sessions/:id/unarchive": { req: void; res: Session[] };
  "POST /api/sessions/:id/terminal": { req: { launch: boolean }; res: TerminalAttach };
  "POST /api/sessions/:id/reclaim": { req: void; res: Session };
  "POST /api/approvals/:approvalId": { req: { sessionId: Id; decision: ApprovalDecision }; res: { ok: true } };
  "GET /api/sessions/:id/annotations": { req: void; res: Annotation[] };
  "POST /api/sessions/:id/annotations": { req: NewAnnotationInput; res: Annotation };
  /** `note` only while unsent; `pinned` keeps it at the top of the panel, sent or not. */
  "PATCH /api/annotations/:id": { req: { note?: string; pinned?: boolean }; res: Annotation };
  "DELETE /api/annotations/:id": { req: void; res: { ok: true } };
  /** Sends every unsent annotation of the session as one user message, in reply order, then marks them sent. */
  "POST /api/sessions/:id/annotations/send": { req: void; res: { mode: "start" | "steer" | "queue"; sent: Annotation[] } };
  /** The global scratchpad (便签): one shared document of pages; the text of stage 2's draft area is its page 1. */
  "GET /api/scratchpad": { req: void; res: Scratchpad };
  /** Switches the page every window shows (0-based) and/or sets the page count (1–9). */
  "PATCH /api/scratchpad": { req: { activePage?: number; pageCount?: number }; res: Scratchpad };
  /** Replaces a page's text and/or its images (`:page` is 1-based; pages beyond the count can be written too). */
  "PUT /api/scratchpad/pages/:page": { req: { text?: string; attachments?: string[] }; res: Scratchpad };
  /** Whole-picture todos (global, not tied to a task until converted in stage 7). */
  "GET /api/todos": { req: void; res: TodoItem[] };
  "POST /api/todos": { req: { text: string; workspaceId?: Id | null }; res: TodoItem };
  "PATCH /api/todos/:id": { req: { text?: string; done?: boolean; workspaceId?: Id | null }; res: TodoItem };
  "DELETE /api/todos/:id": { req: void; res: { ok: true } };
  /**
   * Turns a todo into a task (in its workspace unless one is given) with one session; `text` starts it, otherwise no
   * model is called. With `topicId` (converted on a topic's canvas) the task joins that topic, in the group bound to
   * its workspace if the canvas has one. The todo is marked done.
   */
  "POST /api/todos/:id/convert": { req: { workspaceId?: Id; profileId: Id; text?: string; topicId?: Id }; res: { todo: TodoItem; task: Task; session: Session } };
  /** Progress notes and handoff summaries on a task, oldest first. The person can add notes too. */
  "GET /api/tasks/:id/notes": { req: void; res: TaskNote[] };
  "POST /api/tasks/:id/notes": { req: { text: string }; res: TaskNote };
  /**
   * Mail, filtered by `?sessionId=`, `?taskId=`, `?topicId=` (any matches) and `?state=` (comma separated);
   * `?forTask=` / `?forTopic=` give everything left for a task or topic or any of its own sessions.
   */
  "GET /api/mail": { req: void; res: MailMessage[] };
  "POST /api/mail": { req: { to: MailRecipient; text: string }; res: MailMessage };
  "PATCH /api/mail/:id": { req: { state: "read" | "dismissed" }; res: MailMessage };
  /** Puts the message into a session's conversation as a user message; for mail to a task, name the session. */
  "POST /api/mail/:id/forward": { req: { sessionId?: Id }; res: MailMessage };
  "GET /api/resource-queues": { req: void; res: import("./resource-queue.js").ResourceQueueEntry[] };
  "POST /api/resource-queues/:provider/retry": { req: { failureId: string }; res: { ok: true } };
  "POST /api/resource-queues/:provider/cancel": { req: { failureId: string }; res: { ok: true } };
  /** Decision requests, `?state=open` for the pending ones. */
  "GET /api/decisions": { req: void; res: DecisionRequest[] };
  /** Answers a decision; the answer goes back to the asking session as mail. */
  "POST /api/decisions/:id/answer": { req: { answer: string }; res: DecisionRequest };
  /** Checklist items, `?taskId=` for one task; ordered by task, then position. */
  "GET /api/checklist": { req: void; res: ChecklistItem[] };
  "PATCH /api/checklist/:id": { req: { done: boolean }; res: ChecklistItem };
  /** One scheduler round, started by the person: a session in the "调度" task that may only propose. */
  "POST /api/scheduler/run": { req: { profileId: Id }; res: { task: Task; session: Session } };
  /** Scheduler proposals, `?state=pending` for the ones waiting for the person. */
  "GET /api/proposals": { req: void; res: ScheduleProposal[] };
  "POST /api/proposals": { req: { todoId: Id; workspaceId?: Id; profileId: Id; prompt: string; reason?: string }; res: ScheduleProposal };
  /** Approves (optionally with an edited prompt or model): the todo becomes a task and its first session starts. */
  "POST /api/proposals/:id/approve": { req: { prompt?: string; profileId?: Id }; res: { proposal: ScheduleProposal; task: Task; session: Session } };
  "POST /api/proposals/:id/reject": { req: void; res: ScheduleProposal };
  "POST /api/ui/open": { req: { sessionId: Id }; res: { taskId: Id; sessionId: Id } };
}

export type HostRoute = keyof HostRoutes;
export type RouteRequest<R extends HostRoute> = HostRoutes[R]["req"];
export type RouteResponse<R extends HostRoute> = HostRoutes[R]["res"];

export interface HostErrorBody {
  error: { code: HostErrorCode; message: string; details?: HostErrorDetails };
}
export type HostErrorCode = "bad_request" | "not_found" | "conflict" | "read_only" | "runtime_error" | "internal";

/** Keep the existing HTTP error codes and actionable messages for older clients. */
export type HostErrorDetails =
  | { reason: "claude-history-missing"; ref: string }
  | { reason: "appointment-required"; taskId?: Id; action: "select-bot" }
  | { reason: "stale-term"; taskId: Id; current: BotLeadTermSummary | null }
  | { reason: "operation-conflict"; operationId: Id }
  | { reason: "source-already-accepted"; receipt: BotLeadOperationReceipt }
  | { reason: "management-wait-cycle"; taskIds: Id[] }
  | { reason: "required-management-card"; topicId: Id; taskIds: Id[] }
  | { reason: "worktree-integration-pending"; taskId: Id; waiting: WorktreeIntegrationRequirement[] }
  | { reason: "reviewer-is-submitter"; taskId: Id; resultId: Id }
  | { reason: "stale-workflow-page"; rootTaskId: Id }
  | { reason: "plane-plan-changed"; jobId: Id; planHash: string | null; baseCommit: string | null };

/** Events on `ws://127.0.0.1:<port>/api/events?since=<eventSeq>`. `seq` is global and monotonic. */
export type HostEvent = { seq: number } & (
  | { type: "bots.changed" }
  | { type: "bot-chat-approval.changed"; sessionId: Id }
  | { type: "bot-lead.changed"; taskId: Id; topicId: Id | null; state: BotLeadTaskState | null }
  | { type: "gorilla.intake.changed" }
  | { type: "gorilla.card.read"; requestId: string }
  | { type: "gorilla.chat.changed" }
  | { type: "plane.bot.changed"; itemId: Id; taskId: Id | null; rootTaskId?: Id | null }
  | { type: "bot-files.changed"; botId: Id }
  | { type: "bot.notification"; botId: Id; botName: string; notice: "approval" | "completed" | "failed" }
  | { type: "bot-folders.changed" }
  | { type: "bot-groups.changed" }
  | { type: "bot-group-posts.changed"; groupId: Id }
  | { type: "workspace.upserted"; workspace: Workspace }
  | { type: "workspace.removed"; workspaceId: Id }
  | { type: "task.upserted"; task: Task }
  | { type: "resource-queues.changed" }
  | { type: "topic.upserted"; topic: Topic }
  | { type: "topicdoc.upserted"; doc: TopicDoc }
  | { type: "topicdoc.removed"; topicId: Id; docId: Id }
  | { type: "taskplan.upserted"; plan: TaskPlan }
  | { type: "relay.upserted"; relay: Relay }
  | { type: "session.upserted"; session: Session }
  | { type: "session.goal"; sessionId: Id; goal: SessionGoal | null }
  | { type: "item.appended"; item: SessionItem }
  /** Full replacement, e.g. a finished agent message or an approval that changed state. */
  | { type: "item.updated"; item: SessionItem }
  /** Streaming text appended to an agent item; not persisted as a separate event. */
  | { type: "item.delta"; sessionId: Id; itemId: Id; append: string }
  /**
   * Many items of a session were written at once (a remote copy catching up after being away, 2026-11-01): read the
   * session's items again instead of one item.appended each.
   */
  | { type: "items.reloaded"; sessionId: Id }
  | { type: "annotation.upserted"; annotation: Annotation }
  | { type: "annotation.removed"; sessionId: Id; annotationId: Id }
  | { type: "scratchpad.updated"; scratchpad: Scratchpad }
  | { type: "canvas.updated"; canvas: CanvasDoc; actorSessionId?: Id }
  | { type: "canvas.returns.updated"; topicId: Id }
  | { type: "callout.upserted"; callout: import("./entities.js").CanvasCallout }
  | { type: "todo.upserted"; todo: TodoItem }
  | { type: "todo.removed"; todoId: Id }
  | { type: "task.note.added"; note: TaskNote }
  | { type: "mail.upserted"; mail: MailMessage }
  | { type: "decision.upserted"; decision: DecisionRequest }
  | { type: "checklist.upserted"; item: ChecklistItem }
  | { type: "proposal.upserted"; proposal: ScheduleProposal }
  | { type: "settings.updated"; settings: StudioSettings }
  | { type: "plugin.refresh"; pluginId: string }
  | ExternalSignal
  /** The model profiles changed: a channel was added, edited or removed, or one was hidden or shown (设置 → 模型). */
  | { type: "profiles.updated"; profiles: ModelProfile[] }
  /** File marks (S12-D) changed: one was added, edited or removed (`workspaceId` is its project, null for 其他). */
  | { type: "marks.changed"; markId: Id; workspaceId: Id | null; topicId?: Id | null }
  /** 提示词模板 (2026-10-31): one was added, edited or removed. */
  | { type: "prompt-templates.changed"; templateId: Id }
  /** MCP 设置 (2026-11-04): a server, the global or a project's choices changed, or a session reported statuses. */
  | { type: "mcp.changed"; workspaceId?: Id; sessionId?: Id }
  /** Something failed inside the Host outside any one request; it logged the details and keeps running. */
  | { type: "host.error"; message: string }
  | { type: "ui.open"; taskId: Id; sessionId: Id; at: Timestamp }
  /** 外部打开 Review (2026-10-18): the main window opens a review window on this (events older than a minute are stale). */
  | {
      type: "review.open";
      target: import("./gitreview.js").ReviewOpenTarget;
      at: Timestamp;
      /**
       * 远程 Reviewer (2026-11-02), on the computer a granted task runs on: the turn was started from the device it is
       * granted to, which shows it; shown here too only when 「我也关心」 is ticked for this task.
       */
      onlyIfAlsoMine?: Id;
    }
  /** 查看包 (2026-10-23): a pack was made or grew; `open` asks the workbench to show it (new, or sent to again). */
  | { type: "viewpack.upserted"; pack: import("./viewpacks.js").ViewPack }
  | {
      type: "viewpack.open";
      packId: Id;
      sessionId?: Id;
      /** Open without activating the window when requested by an agent. */
      background?: boolean;
      at: Timestamp;
      /** The item this open added (or joined): shown first. */
      itemId?: Id;
      /** 远程 Reviewer (2026-11-02), on B: the pack is this remote task's, read from the computer it runs on. */
      remote?: Id;
      /** 远程 Reviewer: shown only when 「我也关心」 is ticked here for this task (as review.open). */
      onlyIfAlsoMine?: Id;
    }
  /** Deleted for good from 设置 → 数据管理: drop them from every list. */
  | { type: "data.purged"; workspaceIds: Id[]; topicIds: Id[]; taskIds: Id[]; sessionIds: Id[] }
  /** 远程 (2026-10-29): the connection, the paired devices or the pairing requests changed. Not kept in the log. */
  | { type: "remote.updated"; remote: import("./remote.js").RemoteState }
  /** 远程 step 3: how far a file being fetched from a paired device has come (`fetchId` as POST /api/remote/files was given). Not kept in the log. */
  | { type: "remote.file"; fetchId: string; received: number; total: number }
  /**
   * 远程 Reviewer (2026-11-02): what a remote task's Reviewer windows show came from its computer just now (`stale`
   * null), or is the copy from last time because that computer cannot be reached (`stale` says so). Not kept in the log.
   */
  | { type: "remote.view"; taskId: Id; stale: string | null }
  /** 远程 (2026-10-30): a paired device says what may be picked creating a task on it changed (RemoteCatalog). Not kept in the log. */
  | { type: "remote.catalog"; account: string; device: string; catalog: import("./remote.js").RemoteCatalog }
  /** 值守 (2026-10-31): its items, runs or what runs now changed. Not kept in the log. */
  | { type: "duty.updated"; duty: import("./duty.js").DutyState }
);

export type HostEventType = HostEvent["type"];

/** Longest quote kept in a summary message; the rest is elided. */
export const ANNOTATION_QUOTE_LIMIT = 300;

// A message that refers to annotations (2026-10-15, like quoting in a chat app): the person's text, then one block the
// model reads as plain text and the conversation shows as small 「批注1」 tags.
const REFS_HEAD = "【引用的批注】";
const REF_LINE = /^【批注(\d+)】针对你回复中的这段：$/;

/** The person's text followed by the annotations it refers to, in their numbers' order. */
export function composeAnnotationRefs(text: string, refs: ReadonlyArray<{ n: number; quote: string; note: string }>): string {
  if (!refs.length) return text;
  const parts = [...refs]
    .sort((a, b) => a.n - b.n)
    .map((a) => {
      const quote = a.quote.length > ANNOTATION_QUOTE_LIMIT ? `${a.quote.slice(0, ANNOTATION_QUOTE_LIMIT)}…` : a.quote;
      return `【批注${a.n}】针对你回复中的这段：\n${quote.split("\n").map((line) => `> ${line}`).join("\n")}\n我的批注：${a.note.trim()}`;
    });
  return `${text.trim() ? `${text.trim()}\n\n` : ""}${REFS_HEAD}\n${parts.join("\n\n")}`;
}

/** The other way: the person's text and the annotations a sent message referred to (none: the text as it is). */
export function splitAnnotationRefs(message: string): { text: string; refs: Array<{ n: number; quote: string; note: string }> } {
  const at = message.startsWith(`${REFS_HEAD}\n`) ? 0 : message.indexOf(`\n\n${REFS_HEAD}\n`);
  if (at < 0) return { text: message, refs: [] };
  const block = message.slice(at === 0 ? REFS_HEAD.length + 1 : at + REFS_HEAD.length + 3);
  const refs: Array<{ n: number; quote: string; note: string }> = [];
  for (const entry of block.split(/\n\n(?=【批注\d+】)/)) {
    const lines = entry.split("\n");
    const head = REF_LINE.exec(lines[0] ?? "");
    const noteAt = lines.findIndex((l) => l.startsWith("我的批注："));
    if (!head || noteAt < 1) return { text: message, refs: [] };
    refs.push({
      n: Number(head[1]),
      quote: lines.slice(1, noteAt).map((l) => l.replace(/^> ?/, "")).join("\n"),
      note: [lines[noteAt]!.slice("我的批注：".length), ...lines.slice(noteAt + 1)].join("\n"),
    });
  }
  return { text: at === 0 ? "" : message.slice(0, at), refs };
}

// What changed about a session's place in AMO since it was last told (2026-10-17): the task joined a topic, was
// referenced on another canvas, became a 主控, got a new 说明… The Host adds one block after the next message the
// session gets; the model reads it as plain text, the conversation shows a small 「AMO 更新」 tag.
const ROLE_UPDATE_HEAD = "【AMO：你的任务有变化】";

/** The message followed by the update block (`lines`: one change each). */
export function composeRoleUpdate(text: string, lines: readonly string[]): string {
  if (!lines.length) return text;
  return `${text.trim() ? `${text.trimEnd()}\n\n` : ""}${ROLE_UPDATE_HEAD}\n${lines.map((l) => `- ${l}`).join("\n")}\n（要看完整的角色卡，调 amo_whoami。）`;
}

/** The other way: the message and the update block it ended with (null: none). */
export function splitRoleUpdate(message: string): { text: string; update: string | null } {
  const at = message.startsWith(`${ROLE_UPDATE_HEAD}\n`) ? 0 : message.lastIndexOf(`\n\n${ROLE_UPDATE_HEAD}\n`);
  if (at < 0) return { text: message, update: null };
  return { text: at === 0 ? "" : message.slice(0, at), update: message.slice(at === 0 ? 0 : at + 2) };
}

// Hidden context handoff prelude prepended when a session switches to another runtime/profile in place (2026-12-07).
// The model reads it before the user's message; the UI strips it so only the person's own message appears in the bubble.
const HANDOFF_OPEN = "【AMO：上下文交接前情】";
const HANDOFF_CLOSE = "【/AMO：上下文交接前情】";

/** Prepends a hidden context handoff block ahead of the person's message. */
export function composeHandoffContext(text: string, digest: string): string {
  const body = digest.trim();
  if (!body) return text;
  const prelude = `${HANDOFF_OPEN}\n${body}\n${HANDOFF_CLOSE}`;
  return text.trim() ? `${prelude}\n\n${text}` : prelude;
}

/** Strips a leading hidden context handoff block, returning the person's visible message and the digest. */
export function splitHandoffContext(message: string): { text: string; handoff: string | null } {
  if (!message.startsWith(`${HANDOFF_OPEN}\n`)) return { text: message, handoff: null };
  const closeAt = message.indexOf(`\n${HANDOFF_CLOSE}`, HANDOFF_OPEN.length);
  if (closeAt < 0) return { text: message, handoff: null };
  const handoff = message.slice(HANDOFF_OPEN.length + 1, closeAt);
  let rest = message.slice(closeAt + 1 + HANDOFF_CLOSE.length);
  if (rest.startsWith("\n\n")) rest = rest.slice(2);
  else if (rest.startsWith("\n")) rest = rest.slice(1);
  return { text: rest, handoff };
}

/**
 * The user message that sends annotations back to a session. Shared by Host (sending) and UI (preview).
 * Annotations must already be in reply order.
 */
export function composeAnnotationMessage(annotations: ReadonlyArray<{ quote: string; note: string }>): string {
  const parts = annotations.map((a) => {
    const quote = a.quote.length > ANNOTATION_QUOTE_LIMIT ? `${a.quote.slice(0, ANNOTATION_QUOTE_LIMIT)}…` : a.quote;
    const quoted = quote.split("\n").map((line) => `> ${line}`).join("\n");
    return `${quoted}\n${a.note.trim()}`;
  });
  return `针对你上面的回复，我有 ${annotations.length} 条批注：\n\n${parts.join("\n\n")}`;
}
