import type { DecisionRequest, Id, Session, Task, TaskColumn, Timestamp, Workspace } from "./entities.js";
import type { BotInput } from "./bots.js";
import type { BotCheckRoutes } from "./bot-checks.js";
import type { WorkSearchRoutes } from "./work-search.js";
import type { TeamRoutes } from "./bot-team.js";

export const BOT_WORK_ROLES = { lead: "负责", execute: "负责", member: "协作", follow: "提醒" } as const;
export type BotWorkRole = keyof typeof BOT_WORK_ROLES;

// Keep the delivery and subscription facts on the wire. Only an actual assignment owns work.
export function ownsBotWork(card: Pick<BotWorkCard, "roles">) {
  return card.roles.includes("lead") || card.roles.includes("execute");
}

/** A local execution with a Bot can submit to the person without creating a management tree. */
export function independentBotWork(task: Task): boolean {
  return !!task.commissionedWork && !task.managerTaskId && !task.lead && !task.remote && !task.botId;
}
export function independentBotReview(task: Task): boolean {
  return independentBotWork(task) && !task.commissionedReviewDisabled;
}
export function hasFormalReview(task: Task): boolean {
  return !!task.lead || !!task.managerTaskId || !!task.personalReview || independentBotReview(task);
}

export function activeWorkSession(session: Session) {
  return !session.archivedAt && session.runtime !== "remote" && session.writer !== "archived" && session.writer !== "terminal-handoff" && !session.holderRetired;
}

export type BotWorkLoad = { running: number; waiting: number; pending: number };
export const TEAM_WORK_LABELS = { needs: "需要你", running: "执行中", waiting: "等待中", pending: "待开始", stopped: "待继续", done: "近期交付" } as const;
export type TeamWorkState = keyof typeof TEAM_WORK_LABELS;
export type TeamWorkRow = { taskId: Id; title: string; owner?: string; state: TeamWorkState; updatedAt: Timestamp };

/** The team workload contains assigned tasks only. Search and subscriptions still cover other visible tasks. */
export function teamWork(tasks: readonly Task[], sessions: readonly Session[], decisions: readonly DecisionRequest[], reviewIds: ReadonlySet<Id>) {
  const live = new Set<Id>();
  const running = new Set<Id>();
  const help = new Set<Id>();
  const latest = new Map<Id, Timestamp>();
  for (const s of sessions) {
    if (!s.taskId || !activeWorkSession(s)) continue;
    live.add(s.id);
    if (s.status === "running") running.add(s.taskId);
    if (s.status === "awaiting-approval" || s.status === "awaiting-answer" || s.status === "awaiting-review") help.add(s.taskId);
    if (s.updatedAt > (latest.get(s.taskId) ?? "")) latest.set(s.taskId, s.updatedAt);
  }
  for (const d of decisions) {
    if (d.taskId && d.state === "open" && !d.routedToTaskId && live.has(d.sessionId) && d.audience !== "plane-requester") help.add(d.taskId);
  }
  const groups: Record<TeamWorkState, TeamWorkRow[]> = { needs: [], running: [], waiting: [], pending: [], stopped: [], done: [] };
  for (const t of tasks) {
    if (t.archivedAt || t.remote || t.botId || !t.holderBot) continue;
    const state: TeamWorkState = (help.has(t.id) || reviewIds.has(t.id)) ? "needs" : running.has(t.id) ? "running" :
      t.column === "done" ? "done" : t.column === "todo" ? "pending" : t.lead || t.column === "review" ? "waiting" : "stopped";
    const update = latest.get(t.id);
    groups[state].push({ taskId: t.id, title: t.title, owner: t.holderBot?.name, state, updatedAt: update && update > t.updatedAt ? update : t.updatedAt });
  }
  for (const group of Object.values(groups)) group.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return groups;
}

/** Counts only. Never expose a peer's card titles, other projects or chat history in a dispatch preview. */
export function botWorkLoads(tasks: readonly Task[], sessions: readonly Session[]) {
  const loads = new Map<Id, BotWorkLoad>();
  const states = new Map<Id, keyof BotWorkLoad>();
  for (const s of sessions) {
    if (!s.taskId || !activeWorkSession(s)) continue;
    if (s.status === "awaiting-approval" || s.status === "awaiting-answer" || s.status === "awaiting-review") states.set(s.taskId, "waiting");
    else if (s.status === "running" && !states.has(s.taskId)) states.set(s.taskId, "running");
  }
  for (const t of tasks) {
    if (t.archivedAt || t.remote || t.botId) continue;
    const state = states.get(t.id) ?? (t.column === "todo" ? "pending" : t.column === "review" ? "waiting" : undefined);
    if (!state) continue;
    if (!t.holderBot) continue;
    const id = t.holderBot.id;
    const load = loads.get(id) ?? { running: 0, waiting: 0, pending: 0 };
    load[state]++;
    loads.set(id, load);
  }
  return loads;
}
export const BOT_FOLLOW_WHEN = { review: "提交待审阅时", accepted: "验收通过时", done: "移到完成时", change: "工作状态变化时" } as const;
export type BotFollowWhen = keyof typeof BOT_FOLLOW_WHEN;

export interface BotWorkProject { id: Id; name: string; description?: string }
export interface BotWorkTopic { id: Id; title: string; workspaceIds: Id[] }
/** Local display only. Never send tool inputs, output, diffs or directories to a collaboration card. */
export interface WorkActivity {
  sessionId: Id;
  startedAt?: Timestamp;
  tool?: {
    kind: import("./entities.js").ToolKind;
    status: import("./entities.js").ToolStatus;
    file?: string;
    changes?: { files: number; added: number; removed: number };
  };
}
export interface BotWorkCard {
  taskId: Id;
  title: string;
  workspaceId: Id;
  project: string;
  topic?: string;
  topicId?: Id;
  managerTaskId?: Id;
  owner?: string;
  ownerId?: Id;
  manager?: string;
  column: TaskColumn;
  formalReview: boolean;
  /** A visible top-level lead can receive an explicit follow-up from the person. */
  leadTaskId?: Id;
  roles: BotWorkRole[];
  activity: "running" | "waiting" | "pending" | "review" | "accepted" | "returned" | "done" | "idle" | "paused" | "error";
  status: string;
  updatedAt: Timestamp;
  /** Only a live turn has a start time. A task's last edit is not its elapsed time. */
  runningSince?: Timestamp;
  live?: WorkActivity;
  acceptedAt?: Timestamp;
  /** A single current independent execution, never a managed card or a follower. */
  executionSessionId?: Id;
  /** Execution location chosen for a private commission, including pending lead startup. */
  checkout?: "source" | "isolated";
  inactiveDays?: number;
  progress?: { accepted: number; total: number };
  checklist?: { completed: number; total: number; next?: string };
  /** Session-local steps, never a delivery or acceptance count. */
  plan?: { completed: number; total: number; current?: string };
  latestNote?: { text: string; createdAt: Timestamp };
  /** Short excerpt of a completed independent assignment for its owner. Never an acceptance record. */
  replyPreview?: string;
  /** Desktop-only response tied to the verified source chat. It does not replace a delivery. */
  conversationReply?: {text:string;sessionId:Id;cwd?:string};
  decision?: { id: Id; question: string; recipient: "person" | "lead" | "requester" };
  evidence?: { id: Id; state: "submitted" | "accepted" | "returned" | "delivered"; summary: string; verification: string };
  origin?: "assigned" | "autonomous" | "lead" | "intake";
  prerequisite?: { taskId: Id; title: string; resultId: Id; current: boolean };
  sourceSessionId?: Id;
  sourceItemId?: Id;
  /** The commission recorded when this Bot filed the card; present only for its own assignments. */
  commission?: BotWorkCommission;
  follow?: BotFollow;
}

/** The directory only needs the current task and progress, never the text of a private follow-up or submission. */
export type BotWorkBrief = Pick<BotWorkCard, "taskId" | "title" | "project" | "roles" | "activity" | "status" | "updatedAt" |
  "runningSince" | "acceptedAt" | "checklist" | "plan" | "progress" | "origin" | "inactiveDays"> & { unread?: boolean; issue?: string; hasReminder?: true };

/** Minimal notification identity for Focus, never the private instructions or a transcript. */
export interface BotReminder { id: Id; taskId: Id; workspaceId: Id; botId: Id; when: BotFollowWhen }
export interface BotFollow {
  /** Built-in delivery receipt, separate from explicitly requested reminders. */
  delivery?: boolean;
  /** Scope or permissions changed. The reminder ended without running any authorised follow-up. */
  invalid?: boolean;
  id: Id;
  taskId: Id;
  workspaceId: Id;
  when: BotFollowWhen;
  state: "watching" | "notified" | "stopped";
  createdAt: Timestamp;
  sessionId?: Id;
  sourceItemId?: Id;
  itemId?: Id;
  /** Only the person can authorise starting a new execution after acceptance. */
  afterAcceptance?: string;
  readOnly?: boolean;
  useWorktree?: boolean;
  continuedTaskId?: Id;
  note?: string;
  reportedAt?: Timestamp;
  report?: string;
  seen?: boolean;
}

export interface BotWorkBoard {
  nextOffset?: number;
  projects: BotWorkProject[];
  topics: BotWorkTopic[];
  cards: BotWorkCard[];
  /** Only aggregate availability is shared across projects. */
  load: BotWorkLoad;
  /** Work can be stopped after access is lost without disclosing its previous title. */
  unavailable: { id: Id; reason: string }[];
}

export interface BotWorkStart {
  useWorktree?: boolean;
  readOnly?: boolean;
  testScope?: import("./entities.js").TaskTestScope;
  linkedProject?: boolean;
  topicId?: Id;
  attachments?: Id[];
  workspaceId: Id;
  title: string;
  text: string;
  operationId: Id;
  sessionId?: Id;
  sourceItemId?: Id;
}

/**
 * Where a commission stands between filing its card and its first message reaching the session (2026-12-20, task 01.1):
 * carded (任务卡已建立), started (会话已启动), delivered (首条要求已送达), failed (启动未成功), unknown (结果不明，先核对).
 */
export type BotWorkStartState = "carded" | "started" | "delivered" | "failed" | "unknown";
export interface BotWorkStartReceipt {
  taskId: Id;
  repeated: boolean;
  /** Omitted when the first message is delivered: the default success keeps older callers' exact shape. */
  state?: BotWorkStartState;
  status?: string;
  /** Kept for older UIs: true exactly when the card was filed but its first session failed to start. */
  startupFailed?: boolean;
}
export interface BotWorkRetryReceipt {
  taskId: Id;
  state: BotWorkStartState;
  status?: string;
  sessionId?: Id;
}
/** Facts about the original commission on its own card; never the private text or attachments. */
export interface BotWorkCommission {
  startingUntil?: string;
  missingOriginal?: boolean;
  operationId: Id;
  state: BotWorkStartState;
  error?: string;
  imageCount?: number;
  createdAt: Timestamp;
  deliveredAt?: Timestamp;
}

export interface BotAssignment {
  useWorktree?: boolean;
  readOnly?: boolean;
  testScope?: import("./entities.js").TaskTestScope;
  workspaceId: Id;
  topicId?: Id;
  linkedProject?: boolean;
  title: string;
  text: string;
  attachments: Id[];
  operationId: Id;
}

export interface BotAssignmentCandidate {
  taskId: Id;
  project: string;
  topic?: string;
  owner?: string;
  status: string;
  updatedAt: string;
  thumbnail?: Id;
  target?: { sessionId: Id; taskId: Id; label: string; revision: string };
  reason?: string;
}
export interface BotAssignmentPreview {
  channelNotice?: string;
  revision: string;
  candidates: BotAssignmentCandidate[];
  receipt?: BotWorkStartReceipt;
}

export interface BotHomeWorkDraft {
  /** Binds retries and approvals to one exact tool request in the delivered turn. */
  toolBinding?: string;
  useWorktree?: boolean;
  attachments?: Id[];
  /** Opaque reference to a tool the recipient requested after delivery. */
  conversationId?: Id;
  sessionId: Id;
  text: string;
  workspaceId?: Id;
  operationId: Id;
}

export interface BotHomeWorkPreview {
  /** One local Git operation. Only confirmation determines if a human approval is pending. */
  inlineCommit?: true;
  /** One operation in the current conversation, without a work card or a standing grant. */
  inlineOperation?: "edit"|"run";
  /** The directory policy verified again when the user sends this draft. */
  execution?: { path: string; useWorktree: boolean; readOnly: boolean; branch?: string; commit?: string };
  /** User-facing description of the effective file scope of the proposed task. */
  fileAccess?: string;
  kind: "chat" | "project" | "existing" | "execute" | "lead" | "reply";
  conversationId?: Id;
  /** The complete handoff, including a selected discussion and subsequent constraints. */
  context?: string;
  /** A temporary chat cannot use or create a standing home-chat grant. */
  once?: boolean;
  /** Limited to a first deliverable in an isolated checkout, without approving implementation. */
  trial?: true;
  /** A matching title alone cannot select a recipient. */
  duplicateTitle?: boolean;
  project?: { id: Id; name: string };
  title?: string;
  confirmation?: boolean;
  revision?: string;
  /** Only set for an unambiguous continuation in the same personal chat. */
  appendTaskId?: Id;
  candidates?: Array<{ taskId: Id; title: string; canAppend: boolean; reopenResultId?: Id; project?: string; workspaceId?: Id; reason?: string }>;
  receipt?: BotWorkStartReceipt;
}

export type BotChatApproval = { requestId: Id; request: BotHomeWorkDraft; preview: BotHomeWorkPreview; running?: true };

export interface BotWorkRoutes extends BotCheckRoutes, WorkSearchRoutes, TeamRoutes {
  "GET /api/bots/:id/home-work/grants": { req: void; res: { workspaceId: Id; kind: "execute" | "lead" }[] };
  "POST /api/bots/:id/home-work/revoke": { req: { workspaceId: Id; kind: "execute" | "lead" }; res: { ok: true } };
  "POST /api/bots/:id/home-work/preview": { req: BotHomeWorkDraft; res: BotHomeWorkPreview };
  "GET /api/bots/:id/home-work/pending": { req: void; res: BotChatApproval | null };
  "POST /api/bots/:id/home-work/cancel": { req: {requestId:Id};res:{ok:true} };
  "POST /api/bots/:id/home-work/dispatch": { req: BotHomeWorkDraft & {
    revision: string; action: "execute" | "lead" | "append" | "reply"; confirm?: boolean; taskId?: Id; reopenResultId?:Id;
  }; res: BotWorkStartReceipt };
  "POST /api/bots/:id/work/preview": { req: BotAssignment; res: BotAssignmentPreview };
  "POST /api/bots/:id/work/dispatch": { req: BotAssignment & { revision: string; appendTo?: Id }; res: BotWorkStartReceipt };
  "GET /api/bots/:id/work/:taskId/original": { req: void; res: { text: string; attachments: Id[]; missingImages?: number[] } };
  "GET /api/bot-reminders": { req: void; res: BotReminder[] };
  "GET /api/bots/:id/work": { req: void; res: BotWorkBoard };
  "POST /api/bots/:id/work/follow": { req: { taskId: Id; when: BotFollowWhen; sessionId?: Id; itemId?: Id; afterAcceptance?: string; readOnly?: boolean; useWorktree?: boolean }; res: BotFollow };
  "POST /api/bots/:id/work/:followId/action": { req: { action: "stop" | "seen" }; res: BotFollow };
  "POST /api/bots/:id/work/start": { req: BotWorkStart; res: BotWorkStartReceipt };
  /** Safe retry on the original card: checks the task, scope, attachments and existing sessions before sending again. */
  "POST /api/bots/:id/work/retry": { req: { taskId: Id; checkOnly?: boolean; expected?: Id[]; replacements?: Id[] }; res: BotWorkRetryReceipt };
}

/** The project roster and the Bot's own scope both apply. An explicit empty scope allows no directory access. */
export function botCanSeeProject(bot: Pick<BotInput, "preferences"> & { id: Id }, project: Workspace): boolean {
  return !project.archivedAt && project.builtin !== "common" &&
    (!project.allowedBotIds?.length || project.allowedBotIds.includes(bot.id)) &&
    (!bot.preferences?.workProjectIds || bot.preferences.workProjectIds.includes(project.id));
}
