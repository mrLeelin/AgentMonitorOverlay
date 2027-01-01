import type { DecisionRequest, FileDiff, Session, SessionItem, Task } from "./entities.js";
import type { BotAutoIntake, BotRequest, IntakeDelivery } from "./bots.js";
import type { BotLeadTopicTarget } from "./bot-leads.js";
import type { TaskWorktreeEvidence } from "./worktree-integrations.js";
import type { WorktreeCheckoutMode } from "./worktrees.js";
import type { TaskAcceptanceCheck } from "./task-workflow.js";
import { taskManagement } from "./task-management.js";
const PLANE_TICKET_CHAT_PREFIX = "s-plane-ticket-";
// A retry can find the chat even if Host stopped immediately after the runtime saved it.
export const planeTicketChatId = (jobId: string) => PLANE_TICKET_CHAT_PREFIX + jobId;
export const planeTicketChatJobId = (sessionId: string) => sessionId.startsWith(PLANE_TICKET_CHAT_PREFIX) ? sessionId.slice(PLANE_TICKET_CHAT_PREFIX.length) : undefined;

/** The whole topic can be archived from a Bot work item only while all its live tasks still belong to that item. */
export function planeBotTopicTaskCount(tasks: readonly Task[], rootTaskId: string, topicId: string): number {
  const members = tasks.filter((task) => !task.archivedAt && task.topicId === topicId);
  const root = members.find((task) => task.id === rootTaskId);
  if (!root?.lead || root.remote || root.managerTaskId) return 0;
  const treeSize = 1 + taskManagement(members, rootTaskId).descendants.length;
  return members.length === treeSize ? treeSize : 0;
}
export type PlaneTaskReference = { url: string; number?: string; title?: string; creator?: string; creatorAvatarUrl?: string | null };
export type PlaneBotIntake = { source: string; viewerId: string; botId: string; workspaceId: string; topicId?: string; useWorktree?: boolean; startBranch?: string; checkoutMode?: WorktreeCheckoutMode; expectedDelivery?: IntakeDelivery | null };
/** Missing selection preserves the independent workflow for existing clients and approved work. */
export type PlaneBotExecutionChoice =
  | { mode: "independent" }
  | { mode: "managed"; operationId: string; baseCommit: string; topic?: BotLeadTopicTarget };
export type PlaneBotDecision = Pick<PlaneBotIntake, "source" | "viewerId"> & { planHash: string };
export type PlaneBotApproval = PlaneBotDecision & { execution?: PlaneBotExecutionChoice };
export type PlaneBotPlanChoice = { planHash: string } & (
  | { approve: true; execution?: PlaneBotExecutionChoice }
  | { approve: false; execution?: never }
);
export type PlaneReportDecision = { resultId: string; action: "submit" | "local" | "reopen"; text?: string };
export type PlaneBotDelivery = { resultId: string; state: "submitted" | "accepted" | "manual"; summary: string; verification: string; acceptanceChecks?: TaskAcceptanceCheck[]; sessionId: string | null; baseCommit?: string; reportOnly?: true };
export type PlaneReviewEvidence = { environment: string; tested: string; untested: string; artifacts: string; commandLog?: string };
export type PlaneUnityBotReport = { docId: string; passed: boolean; verdict: string };
export const UNITY_PLAYMODE_TEST_NAME = /^(?:[A-Za-z_]\w*\.)+[A-Za-z_]\w*$/;
export type PlaneReviewCheckCommand = { command: string; cwd: string; exitCode: number | null; completed: boolean; check: boolean };
export type PlaneReviewSelfTest = {
  state: "running" | "passed" | "failed" | "blocked" | "unverified"; taskId?: string; sessionId?: string; message?: string; evidence?: PlaneReviewEvidence;
  commands?: PlaneReviewCheckCommand[]; verification?: { commit: string; specId: string; checks: Array<Pick<PlaneReviewCheckCommand, "command" | "cwd">> };
};
export const PLANE_UNITY_BUILD_TARGETS = { android: "Android", ios: "iOS", win64: "Windows", osxuniversal: "macOS", linux64: "Linux", webgl: "WebGL", tvos: "tvOS", windowsstoreapps: "UWP", visionos: "visionOS" } as const;
export type PlaneUnityBuildTarget = keyof typeof PLANE_UNITY_BUILD_TARGETS;
export type PlaneUnityEvidenceFile = "nunit" | "frame-index" | "observations";
export type PlaneUnityTimings = { freezeMs?: number; queueMs?: number; editorWaitMs?: number; checkoutMs?: number; warmupMs?: number; editorMs?: number; importMs?: number; testMs?: number; frameworkMs?: number; encodingMs?: number; preflightWaitMs?: number; preflightMs?: number;
  /** Transition is part of checkout, test preparation is part of Editor time. Unity's log counters may overlap both. */
  transitionMs?: number; testReadyMs?: number; compileMs?: number; reloadMs?: number };
export type TaskUnityMode = "compile" | "editmode" | "test" | "visual";
/** Wall clock starts at admission to preflight. Finalization includes cleanup.
 * The previous invalidated run can overlap this request's queue wait. */
export type UnityRunAccounting = {
  elapsedMs: number;
  finalizeMs?: number;
  cleanupMs?: number;
  invalidatedAt?: "preflight" | "queue" | "preparing" | "execution" | "cleanup";
  retryOf?: string;
  previousElapsedMs?: number;
};
export type UnityVisualAudit = { frames: number; changes: string; warnings: { first: number; last: number; issue: "white" | "flat" }[];
  screenshots?: { label: string; sha256: string }[] };
export type UnityCheckState = "passed" | "failed" | "unverified";
/** Stage outcomes are independent. Only the plugin and final checkout checks can approve a run. */
export interface UnityRunReport {
  execution?: "batch" | "resident" | "reused";
  pid?: number;
  released?: boolean;
  reason?: string;
  reuseReason?: string;
  environment?: UnityCheckState;
  nunit?: UnityCheckState;
  nunitCount?: number;
  assertions?: { state: UnityCheckState; total: number; passed: number; samples?: { total: number; matched: number } };
  visual?: UnityCheckState;
  visualIssue?: string;
}
/** Both tasks opt in only for deterministic, offline fixtures with shareable evidence. */
export type UnityReuse = { sampleVersion: string; environment: string };
export type UnityCriterion = { criterion: string; entry?: string; sameDisplayReason?: string; videoStep?: string; nonBindingReason?: string };
export type UnityTestPlan = { additionalTests?: string[]; reuse?: UnityReuse; criteria?: UnityCriterion[]; requireFramework?: true };
export type UnityImageFormat = "png" | "gif";
export type PlaneUnityRun = {
  warmup?: { pid?: number; exceptionLines?: number; firstException?: string };
  report?: UnityRunReport;
  visualAudit?: UnityVisualAudit;
  framework?: { version: string; id: string; loaded: boolean; required: boolean };
  additionalTests?: string[];
  reusedFrom?: { runId: string; commit: string };
  mode?: TaskUnityMode;
  id: string; resultId: string; commit: string; item: string; state: "queued" | "preparing" | "opening" | "recording" | "playing" | "ready" | "failed";
  seconds: number; method?: string; editor: string; buildTarget?: PlaneUnityBuildTarget; project?: string; awaitingRecord?: true; message?: string;
  image?: UnityImageFormat;
  /** Older runs only. No new capture requires or produces a video. */
  video?: true;
  failureStage?: "environment" | "candidate";
  waitReason?: "preflight" | "checkout" | "externalEditor" | "foreground" | "paused";
  ephemeral?: true;
  position?: number;
  sourcePreflight?: "undeclared" | "checked";
  evidenceFiles?: PlaneUnityEvidenceFile[];
  timings?: PlaneUnityTimings;
  accounting?: UnityRunAccounting;
};
export type PlaneUnityReview = { occupant?: Pick<PlaneUnityRun, "id" | "item" | "state">; current?: PlaneUnityRun; history: PlaneUnityRun[]; position?: number; usesSharedRunner?: true; requiresVisual?: true; requiresRecording?: true; editorHint?: string; buildTargetHint?: PlaneUnityBuildTarget; projectDirectory?: string; blocked?: string; botVerification?: true; botReport?: PlaneUnityBotReport };
export type PlaneUnityReviewInput = UnityTestPlan & { resultId: string; commit: string; editor: string; buildTarget?: PlaneUnityBuildTarget; method?: string; seconds?: number };
export type PlaneOriginalReview = {
  resultId: string; branch: string; target: string | null; commit?: string;
  state: "pending" | "blocked" | "ready" | "testing" | "stale" | "integrating" | "integrated";
  message?: string; canReturn?: boolean; needsCheckoutConfirmation?: boolean; localEdits?: string[]; evidence?: PlaneReviewEvidence;
  /** Local business commit. The full candidate remains the identity of the Unity proof and report. */
  integrationCommit?: string;
  /** Frozen repository-relative changes excluded from the business delivery by the target's fixture policy. */
  fixtureFiles?: string[];
  /** Approval publishes only the reviewed delta on origin. The local development branch stays untouched. */
  preserveLocal?: boolean;
  evidenceSource?: "manual" | "automatic" | "unity";
  unity?: PlaneUnityReview;
  selfTest?: PlaneReviewSelfTest;
  previousSelfTests?: PlaneReviewSelfTest[];
  previous?: Array<{ resultId: string; commit: string; evidence: PlaneReviewEvidence; selfTest?: PlaneReviewSelfTest }>;
};
export type PlaneOriginalReviewAction = { resultId: string } & (
  | { action: "prepare"; branch?: string }
  | { action: "evidence"; commit: string; evidence: PlaneReviewEvidence }
  | { action: "switch" | "back" | "self-test"; commit: string }
  | { action: "integrate"; commit: string; preserveLocal?: boolean }
  | { action: "return"; commit?: string; text: string }
);
export type PlaneBotCheck = { resultId: string; status: BotRequest["status"]; opinion?: string; error?: string; taskId: string | null; sessionId: string | null };
export type PlaneBotOriginalArchiveReason = "done" | "cancelled" | "original-archived" | "original-missing";
export type PlaneBotArchiveReason = "requester-confirmed" | PlaneBotOriginalArchiveReason;
export type PlaneWorkerActivity = {
  taskId: string; title: string; stage: "observe" | "reminded" | "reviewed" | "switching" | "blocked" | "waiting";
  /** Counts in the current observation window, reset when an edit is observed. */
  since?: number; calls?: number; compactions?: number; readOnly?: boolean;
};
export type PlaneBotJob = {
  jobId?: string; botId: string; workspaceId: string; itemId: string; botTaskId: string | null; botSessionId: string | null;
  state: "planning" | "awaiting-approval" | "queued" | "starting" | "declined" | "executing" | "awaiting-user" | "paused" | "review" | "reported" | "sending" | "sent" | "failed" | "archived";
  item: { number: string; title: string }; check?: PlaneBotCheck;
  /** Absent for a manual stop and for older Hosts that did not track the cause. */
  systemPauseReason?: string;
  /** Instructions from the dedicated ticket chat waiting for the person to resume this lead. */
  queuedInstructions?: number;
  /** Stopped execution owners. A lead resume cannot stand in for the person's instruction to each worker. */
  pausedWorkers?: { taskId: string; sessionId: string; title: string }[];
  plan?: string; planHash?: string; baseCommit?: string; behind?: number;
  project?: { name: string; path: string };
  originalReview?: PlaneOriginalReview;
  baseDrift?: { head: string | null; reason: string };
  reapproval?: { planHash: string; baseCommit: string; plan: string; workspaceId: string; projectPath: string; remainingTasks: number };
  error?: string; failureStage?: "execution" | "rework" | "writeback"; canRetry?: boolean; canArchiveFailed?: boolean;
  writeback?: PlaneBotWriteback;
  writebackHistory?: PlaneBotWriteback[];
  requesterReview?: "waiting" | "confirmed";
  /** True when the only open blocker on an awaiting-user job is already posted to Plane for the external requester. */
  awaitingRequester?: boolean;
  /** A personal one-time operation is waiting in the order's responsibility panel. No operation contents leave that panel. */
  pendingOperation?: true;
  unityEnvironment?: { runId: string; message: string };
  unityFailure?: { runId: string; message: string };
  activity?: { startedAt: string; workers: PlaneWorkerActivity[]; consecutiveFailures: number;
    earlyUnity?: { state: "pending" | "passed" | "failed" | "blocked" | "deferred"; run?: Pick<PlaneUnityRun, "state" | "waitReason" | "failureStage"> } };
  archiveReason?: PlaneBotArchiveReason;
  /** Managed tasks with a native prompt or personal operation covered by this work item's reminder. */
  requestTaskIds?: string[];
  manualIntake?: boolean;
  deliveryTarget?: IntakeDelivery;
  useWorktree?: boolean;
  startBranch?: string;
  checkoutMode?: WorktreeCheckoutMode;
  topicId?: string | null;
  decisions?: DecisionRequest[];
  requests?: Array<Extract<SessionItem, { type: "approval" | "question" }>>;
} & (
  | { mode?: "independent"; taskId: string | null; rootTaskId?: never; delivery?: PlaneBotDelivery }
  | { mode: "managed"; taskId: null; rootTaskId: string | null; planHash: string; baseCommit: string; delivery?: PlaneBotManagedDelivery }
);
export type PlaneBotManagedDelivery = PlaneBotDelivery & {
  rootTaskId: string;
  sessionId: null;
  worktrees: TaskWorktreeEvidence[];
  integratedWorktree?: TaskWorktreeEvidence;
};
export type PlaneBotWriteback = { resultId: string; startedAt?: string } & (
  | { state: "pending"; reason?: string }
  | { state: "sent"; commentId: string; sentAt?: string }
);
export type PlaneBotReplan = { planHash: string; workspaceId?: string };
export type PlaneBotAttention = Pick<PlaneBotJob, "state" | "systemPauseReason" | "taskId" | "item" | "failureStage" | "mode" | "rootTaskId" | "requesterReview" | "awaitingRequester" | "pendingOperation" | "unityFailure" | "unityEnvironment" | "archiveReason" | "manualIntake" | "requestTaskIds" | "baseDrift"> & { reportOnly?: true; id: string; botName: string; botAvatar?: string | null; botTaskId: string; botSessionId: string | null };
export type PlanePriority = "urgent" | "high" | "medium" | "low" | "none";
export type PlaneWorkItem = {
  id: string; number: string; title: string; stateId: string | null; priority: PlanePriority;
  assigneeIds: string[]; labelIds: string[]; startDate: string | null; dueDate: string | null; revision: number; archived: boolean;
};
export type TeamTaskFile = { id: string; name: string; size: number };
export type PlaneWorkItemDetail = PlaneWorkItem & {
  description: string; creator: string; creatorAvatarUrl?: string | null; url: string;
  canDelete: boolean; files: TeamTaskFile[];
  comments: Array<{ id: string; author: string; at: number; text: string; isBotWorkflow?: boolean; canEdit: boolean; canDelete: boolean; files: TeamTaskFile[] }>;
};
export const TEAM_CONTEXT_SECTIONS = ["comments", "description", "comment", "details"] as const;
export type PlaneContextSection = typeof TEAM_CONTEXT_SECTIONS[number];
export type PlaneContextQuery = { section?: PlaneContextSection; offset?: number; commentId?: string };
export type PlaneContextItem = { id: string; url: string; number: string; title: string; state: string | null; assignees: string[] };
export type PlaneItemContext = {
  viewerId: string;
  readAt: number;
  item: PlaneContextItem;
  [section: string]: unknown;
};
export const GORILLA_BOARD_ORIGIN = "https://workbench.dxx.cn";
export const GORILLA_BOARD_PATH = "/ai/board/";
export const GORILLA_GUIDE_PATH = "/ai/api/board/files/BOARD.md";
export const GORILLA_GUIDE_URL = GORILLA_BOARD_ORIGIN + GORILLA_GUIDE_PATH;
export const GORILLA_SOURCE_PREFIX = GORILLA_BOARD_ORIGIN + GORILLA_BOARD_PATH + "projects/";
export const GORILLA_PROJECT_ID_PATTERN = /^pj_[a-z0-9]{6,24}$/;
export const GORILLA_ITEM_ID_PATTERN = /^cd_[a-z0-9]{6,24}$/;
export const GORILLA_FILE_ID_PATTERN = /^bf_[a-zA-Z0-9_-]+$/;
export type GorillaDesktopRead = { projectId: string; itemId: string; file?: { id: string; size: number } };

export function gorillaCardUrl(projectId: string, itemId: string): string {
  return `${GORILLA_BOARD_ORIGIN}${GORILLA_BOARD_PATH}?project=${encodeURIComponent(projectId)}&card=${encodeURIComponent(itemId)}`;
}

/** The embedded board allows subpages. A saved task reference must match the board's exact path. */
export function gorillaCardIds(page: URL) {
  const projectId = page.searchParams.get("project") ?? "";
  const itemId = page.searchParams.get("card") ?? "";
  return GORILLA_PROJECT_ID_PATTERN.test(projectId) && GORILLA_ITEM_ID_PATTERN.test(itemId) ? { projectId, itemId } : null;
}

export function gorillaBoardSource(projectId: string): string {
  return `${GORILLA_SOURCE_PREFIX}${projectId}`;
}

export function gorillaProjectFromSource(source: string): string | null {
  if (!source.startsWith(GORILLA_SOURCE_PREFIX)) return null;
  const projectId = source.slice(GORILLA_SOURCE_PREFIX.length);
  return GORILLA_PROJECT_ID_PATTERN.test(projectId) ? projectId : null;
}

export interface GorillaBoardProject {
  id: string;
  name: string;
}

export interface GorillaBoardReference {
  projectId: string;
  projectName: string;
  itemId: string;
  key: string;
  title: string;
}

export function parseGorillaReference(reference: PlaneTaskReference | null | undefined): GorillaBoardReference | null {
  const page = reference?.url ? URL.parse(reference.url) : null;
  if (!reference || !page || page.origin !== GORILLA_BOARD_ORIGIN || page.pathname !== GORILLA_BOARD_PATH) return null;
  const ids = gorillaCardIds(page);
  return ids && { ...ids, projectName: "", key: reference.number ?? "", title: reference.title ?? "" };
}

export interface GorillaCardBinding {
  taskId: string;
  projectId: string;
  itemId: string;
  title: string;
  column: Task["column"];
  archivedAt: string | null;
  kind: "todo" | "bot";
  scopeKind: "workspace" | "topic" | "none";
  scopeName: string;
  workspaceId?: string;
  topicId?: string;
  botId?: string;
  botName?: string;
}

export interface GorillaRobotStatus {
  robot: { id: string; name: string } | null;
  projects: GorillaBoardProject[];
  error: string;
}

export const TEAM_BOARD_BADGE_ROLES = ["todo", "doing", "review", "done"] as const;
export type TeamBoardBadgeRole = (typeof TEAM_BOARD_BADGE_ROLES)[number];

/** 左栏「团队任务」数字角标设置（2026-12-26 用户定：我的 + 当前连接机器人，合并显示数字，支持按看板自定义列）。 */
export interface TeamBoardBadgeSettings {
  enabled: boolean;
  includeMine: boolean;
  includeRobot: boolean;
  /** 未单独配置自定义列的看板，按这里勾选的列角色统计。 */
  roles: TeamBoardBadgeRole[];
  /** 按看板覆盖统计列：projectId -> 选中的列 id 列表；存在该 key 时按自定义列统计，空数组表示忽略该看板。 */
  projectColumns: Record<string, string[]>;
}

export const DEFAULT_TEAM_BOARD_BADGE: TeamBoardBadgeSettings = {
  enabled: true,
  includeMine: true,
  includeRobot: true,
  roles: ["todo", "doing"],
  projectColumns: {},
};

const VALID_BADGE_ROLES = new Set<string>(TEAM_BOARD_BADGE_ROLES);

export function normalizeTeamBoardBadge(raw: unknown): TeamBoardBadgeSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_TEAM_BOARD_BADGE, roles: [...DEFAULT_TEAM_BOARD_BADGE.roles], projectColumns: {} };
  }
  const input = raw as Record<string, unknown>;
  const enabled = typeof input.enabled === "boolean" ? input.enabled : DEFAULT_TEAM_BOARD_BADGE.enabled;
  const includeMine = typeof input.includeMine === "boolean" ? input.includeMine : DEFAULT_TEAM_BOARD_BADGE.includeMine;
  const includeRobot = typeof input.includeRobot === "boolean" ? input.includeRobot : DEFAULT_TEAM_BOARD_BADGE.includeRobot;
  const roles = Array.isArray(input.roles)
    ? TEAM_BOARD_BADGE_ROLES.filter((role) => input.roles instanceof Array && input.roles.includes(role))
    : [...DEFAULT_TEAM_BOARD_BADGE.roles];
  const projectColumns: Record<string, string[]> = {};
  if (input.projectColumns && typeof input.projectColumns === "object" && !Array.isArray(input.projectColumns)) {
    for (const [projectId, cols] of Object.entries(input.projectColumns as Record<string, unknown>)) {
      if (!GORILLA_PROJECT_ID_PATTERN.test(projectId) || !Array.isArray(cols)) continue;
      const cleaned: string[] = [];
      const seen = new Set<string>();
      for (const col of cols) {
        if (typeof col !== "string") continue;
        const id = col.trim();
        if (!id || id.length > 120 || seen.has(id)) continue;
        seen.add(id);
        cleaned.push(id);
      }
      projectColumns[projectId] = cleaned;
    }
  }
  return { enabled, includeMine, includeRobot, roles, projectColumns };
}

export function validateTeamBoardBadgeInput(raw: unknown): TeamBoardBadgeSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("团队任务角标设置格式无效。");
  const input = raw as Record<string, unknown>;
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") throw new Error("enabled 必须是布尔值。");
  if (input.includeMine !== undefined && typeof input.includeMine !== "boolean") throw new Error("includeMine 必须是布尔值。");
  if (input.includeRobot !== undefined && typeof input.includeRobot !== "boolean") throw new Error("includeRobot 必须是布尔值。");
  if (input.roles !== undefined && (!Array.isArray(input.roles) || input.roles.some((r) => typeof r !== "string" || !VALID_BADGE_ROLES.has(r)))) {
    throw new Error("默认统计列角色无效。");
  }
  if (input.projectColumns !== undefined) {
    if (!input.projectColumns || typeof input.projectColumns !== "object" || Array.isArray(input.projectColumns)) {
      throw new Error("按看板自定义列设置格式无效。");
    }
    for (const [projectId, cols] of Object.entries(input.projectColumns as Record<string, unknown>)) {
      if (!GORILLA_PROJECT_ID_PATTERN.test(projectId)) throw new Error(`看板 ID 无效：${projectId}`);
      if (!Array.isArray(cols) || cols.some((c) => typeof c !== "string" || !c.trim() || c.trim().length > 120)) {
        throw new Error(`看板 ${projectId} 的列选择格式无效。`);
      }
    }
  }
  return normalizeTeamBoardBadge(raw);
}

export interface GorillaBoardColumn {
  id: string;
  name: string;
  role?: string;
}

export interface GorillaBoardProjectColumns {
  id: string;
  name: string;
  columns: GorillaBoardColumn[];
}

export interface GorillaBoardCardSnapshot {
  id: string;
  columnId?: string;
  role?: string;
  archived?: boolean;
  assignee?: { id: string; kind?: string; name?: string } | null;
}

export interface GorillaBoardSnapshot {
  id: string;
  name: string;
  columns: GorillaBoardColumn[];
  cards: GorillaBoardCardSnapshot[];
}

export interface GorillaBadgeQuery {
  settings: TeamBoardBadgeSettings;
  robotId?: string | null;
}

export interface GorillaBadgeSummary {
  status: "ready" | "login" | "unavailable";
  total: number;
  mine: number;
  robot: number;
  projects: GorillaBoardProjectColumns[];
}

export function countGorillaBadge(
  boards: readonly GorillaBoardSnapshot[],
  opts: { settings: TeamBoardBadgeSettings; meId?: string | null; robotId?: string | null },
): { total: number; mine: number; robot: number } {
  const { settings, meId, robotId } = opts;
  if (!settings.enabled || (!settings.includeMine && !settings.includeRobot)) return { total: 0, mine: 0, robot: 0 };
  const roleSet = new Set<string>(settings.roles);
  const totalIds = new Set<string>();
  const mineIds = new Set<string>();
  const robotIds = new Set<string>();

  for (const board of boards) {
    const hasCustom = Object.prototype.hasOwnProperty.call(settings.projectColumns, board.id);
    const customCols = hasCustom ? new Set(settings.projectColumns[board.id] ?? []) : null;
    if (customCols && customCols.size === 0) continue;
    const columnRoleById = new Map(board.columns.map((col) => [col.id, col.role]));

    for (const card of board.cards) {
      if (!card.id || card.archived === true) continue;
      if (customCols) {
        if (!card.columnId || !customCols.has(card.columnId)) continue;
      } else {
        const effectiveRole = (card.columnId ? columnRoleById.get(card.columnId) : undefined) ?? card.role;
        if (!effectiveRole || !roleSet.has(effectiveRole)) continue;
      }
      const assignee = card.assignee;
      if (!assignee?.id) continue;
      const isMine = settings.includeMine && !!meId && assignee.id === meId && assignee.kind !== "robot";
      const isRobot = settings.includeRobot && !!robotId && assignee.id === robotId && assignee.kind === "robot";
      if (isMine) {
        mineIds.add(card.id);
        totalIds.add(card.id);
      }
      if (isRobot) {
        robotIds.add(card.id);
        totalIds.add(card.id);
      }
    }
  }
  return { total: totalIds.size, mine: mineIds.size, robot: robotIds.size };
}

/** Studio decides what enters the inbox and which checkout to use before consulting any Bot. */
export interface IntakeScope {
  id: string;
  workspaceId: string;
  conditions: BotAutoIntake;
}

export interface IntakeAssignment {
  scopeId: string;
  routes: { keywords: string[]; botId: string }[];
  fallback: "manual" | "fixed" | "smart";
  botId: string;
  dispatcherBotId: string;
  candidateBotIds: string[];
}

export interface BoardReplySettings {
  pollSeconds: number;
  mergeSeconds: number;
  recipient: "reviewer" | "all" | "creator";
}
export const DEFAULT_BOARD_REPLIES: BoardReplySettings = { pollSeconds: 25, mergeSeconds: 60, recipient: "reviewer" };

export interface IntakeCenter {
  version: 2;
  enabled: boolean;
  scopes: IntakeScope[];
  assignments: IntakeAssignment[];
}

/** Pausing automatic intake does not change the branch for an explicit manual handoff. */
export function intakeDeliveryForProject(settings: IntakeCenter, projectId: string): (IntakeDelivery & { workspaceId: string }) | undefined {
  const scope = settings.scopes.find(({ conditions: c }) => c.enabled && c.delivery && c.projectIds.length === 1 && c.projectIds[0] === projectId);
  if (scope?.conditions.delivery) return { workspaceId: scope.workspaceId, ...scope.conditions.delivery };
}

export function manualAssignment(scopeId: string): IntakeAssignment {
  return { scopeId, routes: [], fallback: "manual", botId: "", dispatcherBotId: "", candidateBotIds: [] };
}

export interface IntakeCenterView {
  revision: string;
  settings: IntakeCenter;
  warning?: string;
  /** Same intake check failed on consecutive attempts. Skipped rounds do not count. */
  persistentError?: string;
  pending: { id: string; scopeId: string; key: string; title: string; reason: string }[];
  bots: { id: string; name: string; blocked?: string; canDispatch: boolean }[];
  lastCheck: { checkedAt: number; message?: string; eventAt?: number } | null;
}

export interface GorillaCardSelection {
  projectId: string;
  itemId: string;
  key: string;
  title: string;
  description?: string;
  role: string;
  assignee: { id: string; kind: string; name: string } | null;
}

export interface GorillaCardIntakeCheck {
  projectId: string;
  expectedDelivery?: IntakeDelivery | null;
  robotId: string;
  botId: string;
  workspaceId: string;
  useWorktree?: boolean;
  startBranch?: string;
  checkoutMode?: WorktreeCheckoutMode;
}

export interface TeamBoardHostRoutes {
  "GET /api/team-board/gorilla/reads/:id": { req: void; res: GorillaDesktopRead | null };
  "POST /api/team-board/gorilla/reads/:id": { req: Blob; res: { ok: boolean } };
  "POST /api/team-board/gorilla/cards/:itemId/todo": {
    req: Pick<GorillaCardSelection, "projectId" | "key" | "title" | "description"> & ({ workspaceId: string } | { topicId: string; workspaceId?: string });
    res: { taskId: string; existing: boolean };
  };
  "POST /api/team-board/gorilla/connect": { req: { key: string }; res: GorillaRobotStatus };
  "GET /api/team-board/gorilla/status": { req: void; res: GorillaRobotStatus };
  "POST /api/team-board/gorilla/cards/:itemId/validate": { req: GorillaCardIntakeCheck; res: { ok: true; needsAssign: boolean; existing: boolean } };
  "GET /api/team-board/gorilla/projects": { req: void; res: { projects: GorillaBoardProject[] } };
  "GET /api/team-board/gorilla/links": { req: void; res: Record<string, GorillaCardBinding[]> };
  "GET /api/team-board/gorilla/local/:id/reference": { req: void; res: GorillaBoardReference | null };
  "GET /api/team-board/local/references": { req: void; res: Record<string, GorillaBoardReference> };
  "GET /api/team-board/gorilla/cards/:id/bot": { req: void; res: PlaneBotJob | null };
  "POST /api/team-board/gorilla/cards/:id/bot": { req: PlaneBotIntake; res: PlaneBotJob };
  "POST /api/team-board/gorilla/cards/:id/bot/approve": { req: PlaneBotApproval; res: PlaneBotJob };
  "POST /api/team-board/gorilla/cards/:id/bot/decline": { req: PlaneBotDecision; res: PlaneBotJob };
  "GET /api/team-board/intake-center": { req: void; res: IntakeCenterView };
  "GET /api/team-board/reply-settings": { req: void; res: BoardReplySettings };
  "PUT /api/team-board/reply-settings": { req: BoardReplySettings; res: BoardReplySettings };
  "POST /api/team-board/intake-center/assign": { req: { revision: string; id: string; botId: string }; res: IntakeCenterView };
  "PUT /api/team-board/intake-center": { req: Pick<IntakeCenterView, "revision" | "settings">; res: IntakeCenterView };
  "GET /api/team-board/bots/:id/auto-intake": { req: void; res: { checkedAt: number; message?: string; eventAt?: number } | null };
  "GET /api/team-board/bots/:id/jobs": { req: void; res: PlaneBotJob[] };
  "GET /api/team-board/bots/:id/jobs/:jobId": { req: void; res: PlaneBotJob | null };
  "POST /api/team-board/bots/:id/jobs/:jobId/decision": { req: PlaneBotPlanChoice; res: PlaneBotJob };
  "POST /api/team-board/bots/:id/jobs/:jobId/retry": { req: void; res: PlaneBotJob };
  "POST /api/team-board/bots/:id/jobs/:jobId/replan": { req: PlaneBotReplan; res: PlaneBotJob };
  "POST /api/team-board/bots/:id/jobs/:jobId/feedback": { req: { resultId: string; text: string }; res: PlaneBotJob };
  "POST /api/team-board/bots/:id/jobs/:jobId/archive": { req: { resultId?: string; scope?: "topic" } | { scope: "failed"; resultId?: never }; res: { ok: true } };
  "GET /api/team-board/bot-attention": { req: void; res: PlaneBotAttention[] };
  "GET /api/team-board/local/:id/bot": { req: void; res: PlaneBotJob | null };
  "POST /api/team-board/local/:id/bot/retry": { req: void; res: PlaneBotJob };
  "POST /api/team-board/local/:id/bot/check": { req: { resultId: string }; res: PlaneBotJob };
  "POST /api/team-board/local/:id/bot/report-decision": { req: PlaneReportDecision; res: PlaneBotJob };
  "POST /api/team-board/local/:id/bot/original-review": { req: PlaneOriginalReviewAction; res: PlaneBotJob };
  "POST /api/team-board/local/:id/bot/unity-review": { req: PlaneUnityReviewInput; res: PlaneBotJob };
  "POST /api/team-board/local/:id/bot/unity-review/:runId/record": { req: void; res: PlaneBotJob | null };
  "GET /api/team-board/local/:id/bot/unity-review/:runId/:kind": { req: void; res: Blob };
  "GET /api/team-board/local/:id/bot/review-files/:resultId": { req: void; res: FileDiff[] };
  "GET /api/team-board/local/:id/reference": { req: void; res: PlaneTaskReference | null };
  "DELETE /api/team-board/local/:id/reference": { req: void; res: { ok: true } };
}
