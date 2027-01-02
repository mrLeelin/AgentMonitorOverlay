import type { DecisionRequest, Id, Session, Task, Timestamp } from "./entities.js";
import type { BotLeadAttribution, BotLeadTaskState } from "./bot-leads.js";
import type { ContextBasis, ContextResolution } from "./shared-context.js";
import type { TaskWorktreeEvidence, WorktreeIntegrationRequirement } from "./worktree-integrations.js";
import { retainsDelivery } from "./task-management.js";

/** The valid top-level lead of a management tree; layout and links never grant ownership. */
export function managementRoot(tasks: readonly Task[] | ((id: Id) => Task | undefined), taskId: Id, { includeCompletedArchives = false } = {}): Task | null {
  // A single live check only needs its chain of managers. Snapshot callers still validate against their own rows.
  const byId = typeof tasks === "function" ? { get: tasks } : new Map(tasks.map((task) => [task.id, task]));
  let current = byId.get(taskId);
  const seen = new Set<Id>();
  while (current) {
    if (seen.has(current.id) || !(includeCompletedArchives ? retainsDelivery(current) : !current.archivedAt && !current.remote)) return null;
    seen.add(current.id);
    if (!current.managerTaskId) return current.lead ? current : null;
    const manager = byId.get(current.managerTaskId);
    if (!manager?.lead || manager.topicId !== current.topicId || (!current.topicId && manager.workspaceId !== current.workspaceId)) return null;
    current = manager;
  }
  return null;
}

export type VerifiedRun = { project: string; version: string; method: string; entry: string; sampleVersion: string; environment: string };
export type TaskFilePin = { path: string; digest: string };

/** Each result records the submitter's evidence, gap or specific action requested of the reviewer. */
export interface TaskAcceptanceCheck {
  requiredId?: string;
  criterion: string;
  status: "verified" | "failed" | "unverified" | "needs-human";
  detail: string;
  /** Only a shared candidate can resolve this pending runtime check. Sources are assigned by Host. */
  deferTo?: "shared" | "shared-unity";
  /** Legacy key for a visual check. Cite this run’s screenshot or GIF frames. */
  videoStep?: string;
  deferredFrom?: { resultId: Id; index: number }[];
  nonBindingReason?: string;
  /** Retained for re-submission. The detail also presents these observations to existing reviewers. */
  testEvidence?: {
    isolation: string;
    diffReview: string;
    /** Additional project-relative inputs tested by this card, including read-only dependencies. */
    paths?: string[];
    receipt?: { provider: string; runId: string };
    /** Resolved by Host, never taken from the caller. */
    verifiedRun?: VerifiedRun;
    /** Backward compatible with the original editor-only submission. */
    editModeRunId?: string;
    /** Host snapshot of the assigned checkout at submission. It does not establish that a test ran. */
    source?: { version: string; changedCount: number; changedPaths: string[]; fileDigests?: (string | null)[]; scope?: TaskFilePin[] };
    editMode?: VerifiedRun;
    binding?: { entry: string; sameDisplayReason?: string; samples: Array<{ input: string; expected?: string; display: string }> };
  };
}

/** Each part of a delivery's lessons is at most this many characters. */
export const TASK_LESSON_MAX = 2000;

export interface TaskResultLessons {
  project?: string;
  general?: string;
  specialties?: { botId: Id; text: string }[];
}

/** Host-owned, attached to the implementing delivery. A pass still needs lead review. */
/** A single test in the approved fixture subtree. The Host supplies its Editor-only assembly in the frozen candidate. */
export interface OrderEditModeTest {
  file: string;
  method: string;
  assemblyReferences?: string[];
  /** Exact digest of the optional Host-supplied UI preview source. */
  uiKit?: string;
  logicOnly?: true;
}

export interface OrderUnityCandidate {
  candidateId: Id;
  jobId: Id;
  termId: Id;
  generation: number;
  method: string;
  file: string;
  state: "pending" | "passed" | "failed" | "blocked" | "deferred";
  /** Persists a failed check across escalation. Environmental holds and duplicate submissions have no failure. */
  failure?: "test" | "fixture" | "review";
  /** Only a lead's explicit start may release an automatic retry hold on this pin. */
  manualStart?: true;
  pin?: { branch: string; local: string; target: string; commit: string; remote: boolean };
  retryable?: true;
  retryOf?: Id;
  runId?: Id;
  message?: string;
}

/** Public copy authored by the order lead. Verification, file selection and pass/fail remain Host-owned. */
export interface OrderReportContent {
  summary?: string;
  highlights?: string[];
  scope?: string;
  checks?: { index: number; operation: string; expected: string; actual: string }[];
  pictures?: { index: number; title: string; group?: string }[];
  demo?: { from: number; to: number; action: string; x: number; y: number; width: number; height: number }[];
}

/** A submitted delivery is separate from a session ending and from a manager accepting it. */
export interface TaskResult {
  /** Host-owned local delivery. Only an explicit decision can write to the original project. */
  botDelivery?: { status: "pending" | "adopted" | "discarded"; digest: string; fileCount: number; archiveDigest?: string; archiveDirectory?: string; issue?: string };
  /** Latest delivered report from each same-card assistant when the executor submitted. No reply text is copied. */
  assistantReportIds?: Id[];
  /** Local lead only. Frozen, sorted set of the accepted descendants' result ids at submission. */
  includedResultIds?: Id[];
  /** Captured at submission/review. Older records cannot infer either value from current settings. */
  effort?: string | null;
  reviewedByBot?: { id: Id; name: string; avatar?: string };
  /** One human grant, stored on the original inspection. Never inferred from a title or a historical return. */
  recheck?: {
    planId: Id; sourceTaskId: Id; sourceResultId: Id; managerSessionId: Id; checkerGeneration: number;
    scope: string; requestedAt: Timestamp; targetResultId?: Id; stopped?: string;
  };
  recheckOf?: { checkId: Id; targetResultId: Id };
  recheckFiles?: { path: string; digest: string }[];
  correction?: { checkId: Id; previousReview?: string; at: string };
  /** The user-approved Plane scope in force when this delivery was filed. */
  planePlanHash?: string;
  id: Id;
  taskId: Id;
  sessionId: Id;
  managerTaskId: Id | null;
  summary: string;
  /** Complete Markdown explicitly submitted for this version. */
  deliveryBody?: string;
  publicReport?: OrderReportContent;
  verification: string;
  acceptanceChecks?: TaskAcceptanceCheck[];
  unityEditModeTest?: OrderEditModeTest;
  /** Exact PlayMode test selected for automatic shared Unity verification of this delivery. */
  unityPlayModeTest?: string;
  /** Existing Editor entry explicitly chosen instead of the automatic PlayMode runner. */
  unityEditorMethod?: string;
  unityAdditionalTests?: string[];
  unityRequireFramework?: true;
  unityTestSource?: string;
  unityReuse?: import("./team-board.js").UnityReuse;
  /** Host verified a read-only order at its approved base or changes confined to an independent sibling project. */
  independentVerification?: true;
  /** An unchanged work order submitted for human review of a report, with outstanding checks preserved. */
  reportOnly?: true;
  /** Captured by the Host from the actual submitting session. */
  submittedByLead?: BotLeadAttribution;
  /** Bot holding the card when it was submitted (lead term or executor record); never changes after a handover. Absent before 2026-12. */
  submittedByBotId?: Id;
  /** Immutable contributors for this delivery, independent of the current roster and management authority. */
  participatingBots?: { id: Id; name: string }[];
  /** Channel of the submitting session; kept when the card later changes model. Absent before 2026-12. */
  profileId?: Id;
  /** Model the submitting session ran (its channel's default when none was picked). Absent before 2026-12. */
  model?: string | null;
  /** 主控派工组 route that dispatched the card ("fallback" for the fallback lane). Absent when not routed or before 2026-12. */
  routeKey?: string;
  /** The person had changed the holding Bot's model on this card when it was submitted. */
  modelOverridden?: true;
  /**
   * Bot 持卡 step 5b (2026-12-11): what the submitting Bot learned, for this project and in general. Only a Bot's delivery
   * carries it; on acceptance the project part goes to the Bot's 工程笔记 and the general part to its 待确认经验.
   */
  lessons?: TaskResultLessons;
  practiceUses?: import("./experience.js").ExperienceUse[];
  worktrees?: TaskWorktreeEvidence[];
  planeWorkerResultIds?: Id[];
  earlyUnity?: OrderUnityCandidate;
  /** Accepted read-only worker to cross-check the frozen candidate while PlayMode runs. */
  unityReviewTaskId?: Id;
  planeBotVerification?: { documentId?: Id; acceptanceChecks?: TaskAcceptanceCheck[]; resumedAt?: Timestamp };
  contextBasis?: ContextBasis;
  prerequisiteResultIds?: Id[];
  /** Submission is saved even when its declared evidence needs a manager's decision. */
  contextMismatch?: string;
  contextResolution?: ContextResolution;
  state: "submitted" | "accepted" | "returned" | "manual" | "delivered";
  /** Frozen before asynchronous verification. Changing a review preference must never bind a different turn. */
  submissionBasis?: {
    source: "manual" | "agent"; turnItemId?: Id; workspaceId: Id; topicId: Id | null; generation?: number;
    scope: string; operationIds?: Id[];
  };
  /** Only the Host can file a local delivery without awarding acceptance. Never inferred for historical reports. */
  autoFinish?: { turnItemId?: Id; workspaceId: Id; topicId: Id | null; generation?: number; issue?: string };
  /** Kept on reopen for history. Never counts as a review or an accepted prerequisite. */
  manuallyCompletedAt?: Timestamp;
  /** The task resumed work after this delivery. Older Hosts saved only the system review text. */
  reopened?: true;
  /** Closing formal review invalidates the submission without a reviewer's request for changes. */
  withdrawn?: true;
  review?: string;
  /** Automatic order checks do not count as the user's decision. */
  reviewedBy?: "user" | "manager" | "automation";
  /** A new instruction in the original chat superseded this submission. No reviewer verdict was cast. */
  chatRevision?: true;
  /** Optional feedback on this delivery in its original chat. Carries no review or adoption authority. */
  recognizedAt?: Timestamp;
  /** Retained on reopen, just like userReview, without claiming a human accepted this result. */
  automaticReview?: { reviewedAt: Timestamp; jobId: Id; planHash: string; leadTermId: Id; workerResultIds: Id[] };
  /** Recorded only by Host when the direct manager actually read and accepted this version during its worker's preview. */
  previewReview?: { sessionId: Id; turnItemId: Id; termId?: Id };
  /** Original human decision, retained if subsequent work invalidates this result. Never inferred from board moves. */
  userReview?: { state: "accepted" | "returned"; review: string; reviewedAt: Timestamp };
  reviewImages?: { workspaceId: Id; ids: Id[] };
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export const REOPENED_DELIVERY = "交付后任务重新开始，须重新提交验证和验收。";

/** A local coordinator can be finishing its last turn or verifying the snapshot. Neither needs an acceptance click. */
export function checkingDelivery(result?: Pick<TaskResult, "autoFinish" | "state"> | null) {
  return result?.state === "submitted" && !!result.autoFinish && !result.autoFinish.issue;
}

/** Only a previous human/manual completion can be closed again. A user return still needs revision. */
export function reopenedCompletion(result: TaskResult): boolean {
  return result.state === "returned" && !result.reviewedBy && !result.withdrawn && !result.managerTaskId &&
    !!(result.userReview?.state === "accepted" || result.manuallyCompletedAt) && !!(result.reopened || result.review === REOPENED_DELIVERY);
}

/** Only projected by the local workflow endpoint. The text comes from the original relay, never the injected prompt. */
export interface DispatchEvent {
  id: Id;
  kind: "work" | "reopen" | "retry" | "resend" | "notice";
  at: Timestamp;
  sessionId?: Id;
  text?: string;
  attempt?: number;
}
export interface DispatchHistory {
  pending: DispatchEvent[];
  rounds: Record<Id, { events: DispatchEvent[]; bot?: { name: string; avatar?: string | null } }>;
}

export interface TaskWorkflow {
  /** Local display only. Replies do not replace submissions or verification evidence. */
  submissionReplies?: Record<Id, string>;
  /** The live task badge requests only the current result per card, retaining the root version number. */
  rootResultCount?: number;
  /** The current desktop workflow. A published update in an ongoing work turn is never acceptance evidence. */
  runningProgress?: Record<Id, { sessionId: Id; itemId: Id; at: Timestamp; text: string }>;
  /** First failed review precondition per submitted result, never reused on a later version. */
  checkBlockers?: Record<Id, string>;
  dispatchHistory?: Record<Id, DispatchHistory>;
  /** Local review only, one accepted instruction per card, shared by its revisions. */
  assignments?: Record<Id, string>;
  rootReviewGate?: { resultId: Id; blockers: string[]; nextTasks?: Array<{ taskId: Id; title: string }>; continuationIds?: Id[];
    dependentTasks?: Array<{ taskId: Id; title: string }>; supplement?: true };
  /** Only populated by the local workflow endpoint. A stale report still belongs in history. */
  staleResultIds?: Id[];
  rootTaskId: Id | null;
  results: TaskResult[];
  decisions: DecisionRequest[];
  deliveryIssues: Array<{ id: Id; taskId: Id; detail: string }>;
  /** Durable transport history. Expired notices are historical, never delivery failures. */
  deliveryNotices?: Array<{ id: Id; taskId: Id; state: "waiting" | "delivered" | "expired" | "failed"; detail: string; replacesNoticeId?: Id }>;
}

export interface TaskResultHeader extends Omit<TaskResult, "summary" | "deliveryBody" | "publicReport" | "verification" | "acceptanceChecks" | "review" | "userReview" | "contextMismatch" | "contextResolution" | "worktrees"> {
  userReview?: Omit<NonNullable<TaskResult["userReview"]>, "review">;
  /** Host-recorded worktree version for scoped local checks. The full evidence retains the paths. */
  testSource?: { version: string; changedCount: number };
  hasContextMismatch: boolean;
  hasContextResolution: boolean;
  textLengths: { summary: number; verification: number; review: number; userReview: number };
}

/** Complete TaskResult as JSON; concatenate text chunks before parsing. Offsets count UTF-16 code units. */
export interface TaskResultPage {
  result: TaskResultHeader;
  latest: boolean;
  acceptedCurrent: boolean;
  text: string;
  nextOffset: number | null;
  length: number;
  /** Checks verified by the matching shared Unity run, returned with the first page. */
  verifiedAcceptanceChecks?: TaskAcceptanceCheck[];
}

/** Query on a root route. Omitted parentTaskId starts with the root and its direct children. */
export interface TaskWorkflowSummaryQuery {
  parentTaskId?: Id;
  limit?: number;
  cursor?: string;
}

export interface TaskCheckBlocker {
  criterion: string;
  message: string;
}

export interface TaskWorkflowSummaryRow {
  taskId: Id;
  title: string;
  managerTaskId: Id | null;
  lead: boolean;
  column: Task["column"];
  botLead?: BotLeadTaskState;
  directTaskCount: number;
  latestResult: TaskResultHeader | null;
  /** First blocking check on this row's current submission, without evidence or history. */
  checkBlocker?: TaskCheckBlocker;
  /** Live descendants across all pages, including subordinate leads. */
  branchProgress?: { total: number; accepted: number; blocked: number; unverified: number; firstBlocker?: TaskCheckBlocker };
  acceptedCurrent: boolean;
  prerequisiteResultIds: readonly Id[];
  waitingForTaskIds: readonly Id[];
  waitingForWorktree?: WorktreeIntegrationRequirement[];
  /** The selected main session only. History is read on demand. */
  session: Pick<Session, "id" | "status" | "createdAt"> | null;
}

export interface TaskWorkflowSummaryPage {
  rootTaskId: Id;
  parentTaskId: Id | null;
  nextCursor: string | null;
  tasks: TaskWorkflowSummaryRow[];
  /** Direct children of the root and unique execution descendants of the root, independent of the page. */
  counts: { directTasks: number; executionTasks: number; acceptedExecutionTasks: number };
  /** IDs point to the same decisions and result version used by the task and Focus views. */
  decisions: Array<Pick<DecisionRequest, "id" | "taskId" | "sessionId" | "createdAt">>;
  pendingUserReviewResultId: Id | null;
}

export interface TaskResultPageQuery { offset?: number }

export type RecoveryKind = "network" | "restart" | "review" | "command" | "stopped" | "error";
export interface RecoveryIssue {
  id: Id;
  taskId: Id;
  sessionId: Id;
  kind: RecoveryKind;
  since: Timestamp;
  detail: string;
  /** A blocker also prevents a manual send. */
  blocked?: string;
  automaticAt?: Timestamp;
  manualReason?: string;
  ignored?: boolean;
  relatedTaskIds?: Id[];
}
export interface RecoveryRecord {
  id: Id;
  issueId: Id;
  taskId: Id;
  sessionId: Id;
  kind: RecoveryKind;
  at: Timestamp;
  automatic: boolean;
  outcome: "sending" | "queued" | "sent" | "failed" | "ignored" | "unknown";
  detail: string;
}
export interface RecoverySnapshot {
  enabledSince: Timestamp | null;
  checkedAt: Timestamp;
  issues: RecoveryIssue[];
  history: RecoveryRecord[];
}
export type RecoveryAction = { action: "configure"; enabled: boolean } | { action: "recover" | "ignore"; issueId: Id };

export type DeliveryReturnTarget = { team: true } | {
  team: false; revision: string; title: string; sessionTitle: string; project: string; cwd: string; paused: boolean; lead: boolean;
  bot?: { id: Id; name: string; avatar?: string | null }; model: NonNullable<Task["plannedModel"]> & { runtime: Session["runtime"] };
};

export interface TaskWorkflowRoutes {
  "GET /api/tasks/:id/workflow/return-target/:resultId": { req: void; res: DeliveryReturnTarget };
  "GET /api/task-recovery": { req: void; res: RecoverySnapshot };
  "POST /api/task-recovery": { req: RecoveryAction; res: RecoverySnapshot };
  "GET /api/tasks/:id/workflow/summary": { req: void; res: TaskWorkflowSummaryPage };
  "GET /api/tasks/:id/workflow/results/:resultId": { req: void; res: TaskResultPage };
}
