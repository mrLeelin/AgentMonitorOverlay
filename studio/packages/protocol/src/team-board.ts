import type { DecisionRequest, FileDiff, Session, SessionItem, Task } from "./entities.js";
import type { NewTaskInput } from "./api.js";
import type { BotRequest } from "./bots.js";
import type { BotLeadTopicTarget } from "./bot-leads.js";
import type { TaskWorktreeEvidence } from "./worktree-integrations.js";
import type { TaskAcceptanceCheck } from "./task-workflow.js";
import { taskManagement } from "./task-management.js";
import type { TeamTaskFile, TeamTaskFileInput, TeamTaskIdentity, TeamTaskStatus } from "./team-tasks.js";

export const TEAM_BOARD_PORT = 47121;

/** The whole topic can be archived from a Bot work item only while all its live tasks still belong to that item. */
export function planeBotTopicTaskCount(tasks: readonly Task[], rootTaskId: string, topicId: string): number {
  const members = tasks.filter((task) => !task.archivedAt && task.topicId === topicId);
  const root = members.find((task) => task.id === rootTaskId);
  if (!root?.lead || root.remote || root.managerTaskId) return 0;
  const treeSize = 1 + taskManagement(members, rootTaskId).descendants.length;
  return members.length === treeSize ? treeSize : 0;
}
export type TeamBoardAction = "deliver" | "accept" | "return" | "withdraw" | "note";
export type TeamBoardEvent = { id: number | string; actor: string; actorId?: string | null; action: TeamBoardAction | "create" | "claim" | "release"; text: string; at: number; files: TeamTaskFile[] };
export type TeamBoardSummary = { id: string; title: string; creator: string; creatorId?: string | null; assignee: string | null; assigneeId?: string | null; status: TeamTaskStatus; revision: number; updatedAt: number };
export type TeamBoardTicket = TeamBoardSummary & { description: string; events: TeamBoardEvent[]; webUrl?: string; intakeTodo?: boolean };
export type TeamBoardNotice = { ticketId: string; title: string; actor: string; at: number; unread: boolean };
export type TeamBoardSnapshot = { name: string | null; viewerId?: string; source?: string; writable?: boolean; intake?: "todo"; tickets: Array<TeamBoardSummary & { localTaskId?: string }>; notices: TeamBoardNotice[]; unclaimProject?: string; linkedTaskIds?: string[] };
export type NewTeamBoardTicket = { requestId: string; title: string; description: string; assignee?: string | null; files?: TeamTaskFileInput[] };
export type TeamBoardChange = { action: TeamBoardAction; revision: number; source?: string; text?: string; files?: TeamTaskFileInput[] };
export type TeamBoardClaim = { ticket: TeamBoardTicket; claimId: string | null };

export type PlaneBoardIdentity = { id: string; name: string };
export type PlaneTaskReference = { url: string; number?: string; title?: string; creator?: string; creatorAvatarUrl?: string | null };
export type PlanePersonalDraft = Pick<NewTaskInput, "title" | "lead" | "firstMessage" | "firstSession" | "worktree">;
export type PlanePersonalTask = { task: Task; session: Session | null; existing: boolean; assignee: string };
export type PlaneBotIntake = { source: string; viewerId: string; botId: string; workspaceId: string; topicId?: string; useWorktree?: boolean; startBranch?: string };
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
export type PlaneBotDelivery = { resultId: string; state: "submitted" | "accepted"; summary: string; verification: string; acceptanceChecks?: TaskAcceptanceCheck[]; sessionId: string | null; baseCommit?: string };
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
export type PlaneUnityTimings = { freezeMs?: number; queueMs?: number; checkoutMs?: number; editorMs?: number; importMs?: number; testMs?: number };
export type PlaneUnityRun = {
  id: string; resultId: string; commit: string; item: string; state: "queued" | "preparing" | "opening" | "recording" | "playing" | "ready" | "failed";
  seconds: number; method?: string; editor: string; buildTarget?: PlaneUnityBuildTarget; project?: string; video?: true; awaitingRecord?: true; message?: string;
  failureStage?: "environment" | "candidate";
  evidenceFiles?: PlaneUnityEvidenceFile[];
  timings?: PlaneUnityTimings;
};
export type PlaneUnityReview = { occupant?: Pick<PlaneUnityRun, "id" | "item" | "state">; current?: PlaneUnityRun; history: PlaneUnityRun[]; position?: number; usesSharedRunner?: true; requiresRecording?: true; editorHint?: string; buildTargetHint?: PlaneUnityBuildTarget; projectDirectory?: string; blocked?: string; botVerification?: true; botReport?: PlaneUnityBotReport };
export type PlaneUnityReviewInput = { resultId: string; commit: string; editor: string; buildTarget?: PlaneUnityBuildTarget; method?: string; seconds?: number };
export type PlaneOriginalReview = {
  resultId: string; branch: string; target: string | null; commit?: string;
  state: "pending" | "blocked" | "ready" | "testing" | "stale" | "integrating" | "integrated";
  message?: string; canReturn?: boolean; needsCheckoutConfirmation?: boolean; localEdits?: string[]; evidence?: PlaneReviewEvidence;
  evidenceSource?: "manual" | "automatic" | "unity";
  unity?: PlaneUnityReview;
  selfTest?: PlaneReviewSelfTest;
  previousSelfTests?: PlaneReviewSelfTest[];
  previous?: Array<{ resultId: string; commit: string; evidence: PlaneReviewEvidence; selfTest?: PlaneReviewSelfTest }>;
};
export type PlaneOriginalReviewAction = { resultId: string } & (
  | { action: "prepare"; branch?: string }
  | { action: "evidence"; commit: string; evidence: PlaneReviewEvidence }
  | { action: "switch" | "back" | "integrate" | "self-test"; commit: string }
  | { action: "return"; commit?: string; text: string }
);
export type PlaneBotCheck = { resultId: string; status: BotRequest["status"]; opinion?: string; error?: string; taskId: string | null; sessionId: string | null };
export type PlaneBotOriginalArchiveReason = "done" | "cancelled" | "original-archived" | "original-missing";
export type PlaneBotArchiveReason = "requester-confirmed" | PlaneBotOriginalArchiveReason;
export type PlaneBotJob = {
  jobId?: string; botId: string; workspaceId: string; itemId: string; botTaskId: string | null; botSessionId: string | null;
  state: "planning" | "awaiting-approval" | "queued" | "starting" | "declined" | "executing" | "awaiting-user" | "paused" | "review" | "sending" | "sent" | "failed" | "archived";
  item: { number: string; title: string }; check?: PlaneBotCheck;
  plan?: string; planHash?: string; baseCommit?: string; behind?: number;
  project?: { name: string; path: string };
  originalReview?: PlaneOriginalReview;
  baseDrift?: { head: string | null; reason: string };
  reapproval?: { planHash: string; baseCommit: string; plan: string; workspaceId: string; projectPath: string; remainingTasks: number };
  error?: string; failureStage?: "execution" | "writeback"; canRetry?: boolean; canArchiveFailed?: boolean;
  writeback?: PlaneBotWriteback;
  writebackHistory?: PlaneBotWriteback[];
  requesterReview?: "waiting" | "confirmed";
  /** True when the only open blocker on an awaiting-user job is already posted to Plane for the external requester. */
  awaitingRequester?: boolean;
  unityFailure?: { runId: string; message: string };
  archiveReason?: PlaneBotArchiveReason;
  /** Native prompts from these managed tasks are answered in the receiving Bot's work item. */
  requestTaskIds?: string[];
  manualIntake?: boolean;
  useWorktree?: boolean;
  startBranch?: string;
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
export type PlaneBotAttention = Pick<PlaneBotJob, "state" | "taskId" | "item" | "failureStage" | "mode" | "rootTaskId" | "requesterReview" | "awaitingRequester" | "unityFailure" | "archiveReason" | "manualIntake" | "requestTaskIds" | "baseDrift"> & { id: string; botName: string; botAvatar?: string | null; botTaskId: string; botSessionId: string | null };
export type PlaneBoardProject = { id: string; name: string; writable: boolean; missing: string[] };
export type PlaneBoardWorkspace = { slug: string; name: string; projects: PlaneBoardProject[] };
export type PlaneBoardCatalog = { identity: PlaneBoardIdentity; workspaces: PlaneBoardWorkspace[] };
export type PlaneBoardSelection = { workspace: string; project: string };
export type PlaneBoardConnection = {
  available: boolean;
  legacy: boolean;
  server: string | null;
  selected: PlaneBoardSelection | null;
  catalog: PlaneBoardCatalog | null;
  error?: string;
};
export type TeamBoardUnclaim = { revision: number; reason: string };
export type PlaneTaskDraft = { title: string; description: string; stateId?: string; publishing?: { requestId: string; source: string; viewerId: string } };
export type PlanePriority = "urgent" | "high" | "medium" | "low" | "none";
export type PlaneState = { id: string; name: string; color: string; group: string; default: boolean };
export type PlaneLabel = { id: string; name: string; color: string };
export type PlaneWorkItem = {
  id: string; number: string; title: string; stateId: string | null; priority: PlanePriority;
  assigneeIds: string[]; labelIds: string[]; startDate: string | null; dueDate: string | null; revision: number; archived: boolean;
};
export type PlaneWorkItemDetail = PlaneWorkItem & {
  description: string; creator: string; creatorAvatarUrl?: string | null; url: string;
  canDelete: boolean; files: TeamTaskFile[];
  comments: Array<{ id: string; author: string; at: number; text: string; isBotWorkflow?: boolean; canEdit: boolean; canDelete: boolean; files: TeamTaskFile[] }>;
};
export const PLANE_CONTEXT_SECTIONS = ["children", "relations", "comments", "activity", "files", "links", "description", "comment"] as const;
export type PlaneContextSection = typeof PLANE_CONTEXT_SECTIONS[number];
export type PlaneContextQuery = { section?: PlaneContextSection; offset?: number; commentId?: string };
export type PlaneContextItem = { id: string; url: string; number: string; title: string; state: string | null; assignees: string[] };
export type PlaneItemContext = {
  viewerId: string;
  readAt: number;
  item: PlaneContextItem;
  [section: string]: unknown;
};
export type PlaneProjectBoard = {
  name: string; viewerId: string; source: string; writable: boolean;
  states: PlaneState[]; members: PlaneBoardIdentity[]; labels: PlaneLabel[]; items: PlaneWorkItem[];
};
export type PlaneWorkItemEdit = { title?: string; description?: string; stateId?: string; priority?: PlanePriority; assigneeIds?: string[]; labelIds?: string[]; startDate?: string | null; dueDate?: string | null; beforeId?: string | null };
export type PlaneWorkItemChange = { source: string; revision: number } & (
  { action: "edit"; fields: PlaneWorkItemEdit } |
  { action: "archive" | "restore" | "delete" } |
  { action: "comment"; text: string; commentId?: string } |
  { action: "delete-comment"; commentId: string }
);
export type LinkedTeamBoardTicket = { ticket: TeamBoardTicket; name: string; viewerId?: string; writable?: boolean };
export const PLANE_BOARD_API = "/api/v1/amo-team-board";
export const PLANE_WORK_ITEM_DRAG = "application/x-amo-plane-work-item";
const PLANE_BOT_COMMENT_SOURCE = "AMO Studio";
type PlaneCommentReceipt = { id: string; actor: string; external_id: string | null; external_source: string | null };

export class TeamBoardError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** The standalone service uses the same operations from the browser and the Studio Host. */
export class TeamBoardClient {
  constructor(readonly base = "", readonly key?: string, private readonly prefix = "/api/board", private readonly plane = false) {}

  get source(): string { return this.plane ? this.base + this.prefix : this.base; }

  private headers(): Record<string, string> {
    if (!this.key) return {};
    return this.plane ? { "x-api-key": this.key } : { authorization: `Bearer ${this.key}` };
  }

  private async call<T>(method: string, path: string, body?: unknown, prefix = this.prefix): Promise<T> {
    const response = await fetch(`${this.base}${prefix}${path}`, {
      method, redirect: "error", headers: { ...this.headers(), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    });
    const value = await response.json().catch(() => null) as (T & { message?: string; error?: string }) | null;
    if (!response.ok || value === null) throw new TeamBoardError(response.status, (typeof value?.message === "string" ? value.message : this.plane && [401, 403].includes(response.status) ? "Plane 授权无效或没有访问权限" : typeof value?.error === "string" ? value.error : "团队看板服务返回了无效响应"));
    return value;
  }

  login(name: string, password: string): Promise<{ name: string }> { return this.call("POST", "/login", { name, password }); }
  logout(): Promise<{ ok: true }> { return this.call("POST", "/logout", {}); }
  identity(): Promise<TeamTaskIdentity> { return this.call("GET", "/identity"); }
  catalog(): Promise<PlaneBoardCatalog> { return this.call("GET", "/catalog/"); }
  resolve(workspace: string, identifier: string, number: number): Promise<{ project: string; ticketId: string }> {
    return this.call("GET", `/workspaces/${encodeURIComponent(workspace)}/resolve/${encodeURIComponent(identifier)}/${number}`);
  }
  snapshot(): Promise<TeamBoardSnapshot> { return this.call("GET", ""); }
  statuses(ids: string[]): Promise<{ viewerId: string; tickets: Array<{ id: string; status: TeamTaskStatus; intakeTodo: boolean; assigneeId: string | null }> }> {
    return this.call("POST", "/statuses", { ids });
  }
  detail(id: string): Promise<TeamBoardTicket> { return this.call("GET", `/tickets/${encodeURIComponent(id)}`); }
  projectBoard(): Promise<Omit<PlaneProjectBoard, "source">> { return this.call("GET", "/work-items"); }
  workItem(id: string): Promise<PlaneWorkItemDetail> { return this.call("GET", `/work-items/${encodeURIComponent(id)}`); }
  workItemContext(id: string, query: PlaneContextQuery): Promise<PlaneItemContext> {
    const params = new URLSearchParams();
    if (query.section) params.set("section", query.section);
    if (query.offset !== undefined) params.set("offset", String(query.offset));
    if (query.commentId) params.set("commentId", query.commentId);
    return this.call("GET", `/work-items/${encodeURIComponent(id)}/context?${params}`);
  }
  async contextFile(id: string, fileId: string): Promise<{ viewerId: string | null; name: string; bytes: ArrayBuffer }> {
    const response = await fetch(`${this.base}${this.prefix}/work-items/${encodeURIComponent(id)}/context/files/${encodeURIComponent(fileId)}`, {
      headers: this.headers(), redirect: "error", signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { message?: string } | null;
      throw new TeamBoardError(response.status, body?.message ?? "无法读取 Plane 附件");
    }
    return { viewerId: response.headers.get("x-plane-viewer"), name: decodeURIComponent(response.headers.get("x-plane-filename") ?? "file"), bytes: await response.arrayBuffer() };
  }
  createWorkItem(input: NewTeamBoardTicket & { stateId?: string }): Promise<PlaneWorkItem> { return this.call("POST", "/work-items", input); }
  changeWorkItem(id: string, input: PlaneWorkItemChange): Promise<{ item: PlaneWorkItemDetail | null }> {
    return this.call("POST", `/work-items/${encodeURIComponent(id)}`, input);
  }
  private async botWorkItem<T>(id: string, input: { action: "bot-start" | "bot-finish" | "bot-feedback" | "bot-question"; viewerId: string; resultId?: string; questionId?: string; text?: string }): Promise<T> {
    try { return await this.call<T>("POST", `/work-items/${encodeURIComponent(id)}`, input); }
    catch (error) {
      if (error instanceof TeamBoardError && error.status === 400 && error.message === "不支持的工作项操作") {
        throw new TeamBoardError(400, "当前 Plane 服务未安装机器人工单流程更新，请更新团队任务接口后重试。");
      }
      throw error;
    }
  }
  async startBotItem(id: string, viewerId: string, resultId?: string): Promise<void> {
    const reply = await this.botWorkItem<{ id: string }>(id, { action: "bot-start", viewerId, resultId });
    if (reply.id !== id) throw new TeamBoardError(502, "Plane 未确认工单已进入进行中。");
  }
  async finishBotItem(id: string, viewerId: string, resultId: string, text: string): Promise<string> {
    const reply = await this.botWorkItem<{ id: string }>(id, { action: "bot-finish", viewerId, resultId, text });
    if (typeof reply.id !== "string" || !reply.id) throw new TeamBoardError(502, "Plane 未返回工单交付回执。");
    return reply.id;
  }
  async botFeedback(id: string, viewerId: string, resultId: string): Promise<{ status: "waiting" | "confirmed"; commentId?: string }> {
    const reply = await this.botWorkItem<{ status: string; commentId?: string }>(id, { action: "bot-feedback", viewerId, resultId });
    if (reply.status === "waiting") return { status: "waiting" };
    if (reply.status === "confirmed" && typeof reply.commentId === "string" && reply.commentId) return { status: "confirmed", commentId: reply.commentId };
    throw new TeamBoardError(502, "Plane 未返回有效的发起人验收回执。");
  }
  async botQuestion(id: string, viewerId: string, questionId: string, text: string): Promise<{ commentId: string; answer: string } | null> {
    const reply = await this.botWorkItem<{ status: string; commentId?: string; answer?: string }>(id, { action: "bot-question", viewerId, questionId, text });
    if (reply.status === "waiting") return null;
    if (reply.status === "answered" && typeof reply.commentId === "string" && reply.commentId && typeof reply.answer === "string" && reply.answer.trim()) {
      return { commentId: reply.commentId, answer: reply.answer };
    }
    throw new TeamBoardError(502, "Plane 未返回有效的发起人答复。");
  }
  async postAcceptedResult(id: string, viewerId: string, resultId: string, text: string): Promise<string> {
    const reply = await this.call<{ id: string }>("POST", `/work-items/${encodeURIComponent(id)}`, { action: "bot-comment", viewerId, resultId, text });
    if (typeof reply.id !== "string" || !reply.id) throw new TeamBoardError(500, "Plane 未返回回写评论编号");
    return reply.id;
  }
  private nativeComments(id: string): string {
    if (!this.plane || !this.prefix.startsWith(PLANE_BOARD_API + "/workspaces/")) throw new TeamBoardError(400, "请先连接 Plane 并选择项目");
    return `${this.prefix.slice(PLANE_BOARD_API.length)}/work-items/${encodeURIComponent(id)}/comments/`;
  }
  async acceptedResultReceipt(id: string, viewerId: string, resultId: string): Promise<string | null> {
    const path = this.nativeComments(id);
    const query = new URLSearchParams({ per_page: "100", fields: "id,actor,external_id,external_source" });
    for (let page = 0; page < 50; page++) {
      const reply = await this.call<{ results: PlaneCommentReceipt[]; next_page_results: boolean; next_cursor: string | null }>("GET", `${path}?${query}`, undefined, "/api/v1");
      if (!Array.isArray(reply.results) || typeof reply.next_page_results !== "boolean") break;
      const receipt = reply.results.find((comment) => comment?.external_source === PLANE_BOT_COMMENT_SOURCE && comment.external_id === resultId);
      if (receipt) {
        if (receipt.actor === viewerId && typeof receipt.id === "string" && receipt.id) return receipt.id;
        throw new TeamBoardError(409, "Plane 已有同一交付编号的评论，无法确认评论归属。");
      }
      if (!reply.next_page_results) return null;
      if (typeof reply.next_cursor !== "string" || !reply.next_cursor || reply.next_cursor === query.get("cursor")) break;
      query.set("cursor", reply.next_cursor);
    }
    throw new TeamBoardError(502, "未能完整核对 Plane 原单评论。");
  }
  async postNativeAcceptedResult(id: string, resultId: string, text: string): Promise<string> {
    const escaped = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const reply = await this.call<PlaneCommentReceipt>("POST", this.nativeComments(id), {
      access: "INTERNAL", external_id: resultId, external_source: PLANE_BOT_COMMENT_SOURCE,
      comment_html: escaped.split(/\r?\n\r?\n/).map((section) => `<p>${section.replace(/\r?\n/g, "<br>")}</p>`).join(""),
    }, "/api/v1");
    if (typeof reply.id !== "string" || !reply.id || reply.external_id !== resultId || reply.external_source !== PLANE_BOT_COMMENT_SOURCE) {
      throw new TeamBoardError(502, "Plane 返回的评论缺少交付回执。");
    }
    return reply.id;
  }
  create(input: NewTeamBoardTicket): Promise<TeamBoardTicket> { return this.call("POST", "/tickets", input); }
  change(id: string, input: TeamBoardChange): Promise<TeamBoardTicket> { return this.call("POST", `/tickets/${encodeURIComponent(id)}/change`, input); }
  unclaim(id: string, input: TeamBoardUnclaim): Promise<TeamBoardTicket> { return this.call("POST", `/tickets/${encodeURIComponent(id)}/change`, { action: "unclaim", revision: input.revision, text: input.reason }); }
  claim(id: string, revision: number): Promise<TeamBoardClaim> { return this.call("POST", `/tickets/${encodeURIComponent(id)}/claim`, { revision }); }
  release(id: string, claimId: string): Promise<{ ok: true }> { return this.call("POST", `/tickets/${encodeURIComponent(id)}/release`, { claimId }); }
  readNotice(id: string): Promise<{ ok: true }> { return this.call("POST", `/notices/${encodeURIComponent(id)}/read`, {}); }
  fileUrl(id: string, fileId: string): string { return `${this.base}${this.prefix}/tickets/${encodeURIComponent(id)}/files/${encodeURIComponent(fileId)}`; }
  async file(id: string, fileId: string): Promise<ArrayBuffer> {
    const response = await fetch(this.fileUrl(id, fileId), { headers: this.headers(), redirect: "error", signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new TeamBoardError(response.status, "无法下载团队任务附件");
    return response.arrayBuffer();
  }
}

export const GORILLA_BOARD_ORIGIN = "https://workbench.dxx.cn";
export const GORILLA_SOURCE_PREFIX = `${GORILLA_BOARD_ORIGIN}/ai/board/projects/`;
export const GORILLA_PROJECT_ID_PATTERN = /^pj_[a-z0-9]{6,24}$/;
export const GORILLA_ITEM_ID_PATTERN = /^cd_[a-z0-9]{6,24}$/;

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

export interface GorillaRobotStatus {
  robot: { id: string; name: string } | null;
  projects: GorillaBoardProject[];
  error: string;
}

export interface GorillaCardSelection {
  projectId: string;
  itemId: string;
  key: string;
  title: string;
  role: string;
  assignee: { id: string; kind: string; name: string } | null;
}

export interface GorillaCardIntakeCheck {
  projectId: string;
  robotId: string;
  botId: string;
  workspaceId: string;
  useWorktree?: boolean;
  startBranch?: string;
}

export interface TeamBoardHostRoutes {
  "POST /api/team-board/gorilla/connect": { req: { key: string }; res: GorillaRobotStatus };
  "GET /api/team-board/gorilla/status": { req: void; res: GorillaRobotStatus };
  "POST /api/team-board/gorilla/cards/:itemId/validate": { req: GorillaCardIntakeCheck; res: { ok: true; needsAssign: boolean; existing: boolean } };
  "GET /api/team-board/gorilla/projects": { req: void; res: { projects: GorillaBoardProject[] } };
  "GET /api/team-board/gorilla/local/:id/reference": { req: void; res: GorillaBoardReference | null };
  "GET /api/team-board": { req: void; res: TeamBoardSnapshot };
  "GET /api/team-board/plane": { req: void; res: PlaneBoardConnection };
  "POST /api/team-board/plane/connect": { req: { server: string; token: string }; res: PlaneBoardConnection };
  "POST /api/team-board/plane/select": { req: PlaneBoardSelection; res: PlaneBoardConnection };
  "POST /api/team-board/plane/disconnect": { req: void; res: PlaneBoardConnection };
  "GET /api/team-board/plane/draft": { req: void; res: PlaneTaskDraft | null };
  "PUT /api/team-board/plane/draft": { req: Omit<PlaneTaskDraft, "publishing">; res: PlaneTaskDraft };
  "POST /api/team-board/plane/publish": { req: Omit<PlaneTaskDraft, "publishing">; res: Pick<PlaneWorkItem, "id" | "title"> };
  "GET /api/team-board/plane/work-items": { req: void; res: PlaneProjectBoard };
  "POST /api/team-board/plane/resolve-item": { req: { url: string }; res: { id: string; source: string; number: string; title: string } };
  "GET /api/team-board/plane/work-items/:id": { req: void; res: PlaneWorkItemDetail };
  "POST /api/team-board/plane/work-items/:id": { req: PlaneWorkItemChange; res: { item: PlaneWorkItemDetail | null } };
  "POST /api/team-board/plane/work-items/:id/copy": { req: { source: string; workspaceId: string | null; viewerId: string; topicId?: string; draft?: PlanePersonalDraft; requestId?: string }; res: PlanePersonalTask };
  "GET /api/team-board/plane/work-items/:id/bot": { req: void; res: PlaneBotJob | null };
  "POST /api/team-board/plane/work-items/:id/bot": { req: PlaneBotIntake; res: PlaneBotJob };
  "POST /api/team-board/plane/work-items/:id/bot/approve": { req: PlaneBotApproval; res: PlaneBotJob };
  "POST /api/team-board/plane/work-items/:id/bot/decline": { req: PlaneBotDecision; res: PlaneBotJob };
  "GET /api/team-board/plane/bots/:id/jobs": { req: void; res: PlaneBotJob[] };
  "GET /api/team-board/plane/bots/:id/jobs/:jobId": { req: void; res: PlaneBotJob | null };
  "POST /api/team-board/plane/bots/:id/jobs/:jobId/decision": { req: PlaneBotPlanChoice; res: PlaneBotJob };
  "POST /api/team-board/plane/bots/:id/jobs/:jobId/retry": { req: void; res: PlaneBotJob };
  "POST /api/team-board/plane/bots/:id/jobs/:jobId/replan": { req: PlaneBotReplan; res: PlaneBotJob };
  "POST /api/team-board/plane/bots/:id/jobs/:jobId/feedback": { req: { resultId: string; text: string }; res: PlaneBotJob };
  "POST /api/team-board/plane/bots/:id/jobs/:jobId/archive": { req: { resultId?: string; scope?: "topic" } | { scope: "failed"; resultId?: never }; res: { ok: true } };
  "GET /api/team-board/plane/bot-attention": { req: void; res: PlaneBotAttention[] };
  "GET /api/team-board/local/:id/bot": { req: void; res: PlaneBotJob | null };
  "POST /api/team-board/local/:id/bot/retry": { req: void; res: PlaneBotJob };
  "POST /api/team-board/local/:id/bot/check": { req: { resultId: string }; res: PlaneBotJob };
  "POST /api/team-board/local/:id/bot/original-review": { req: PlaneOriginalReviewAction; res: PlaneBotJob };
  "POST /api/team-board/local/:id/bot/unity-review": { req: PlaneUnityReviewInput; res: PlaneBotJob };
  "POST /api/team-board/local/:id/bot/unity-review/:runId/record": { req: void; res: PlaneBotJob | null };
  "GET /api/team-board/local/:id/bot/unity-review/:runId/:kind": { req: void; res: Blob };
  "GET /api/team-board/local/:id/bot/review-files/:resultId": { req: void; res: FileDiff[] };
  "GET /api/team-board/:id": { req: void; res: TeamBoardTicket };
  "GET /api/team-board/:id/file/:fileId": { req: void; res: { base64: string } };
  "POST /api/team-board/:id/change": { req: TeamBoardChange; res: TeamBoardTicket };
  "POST /api/team-board/:id/read": { req: void; res: { ok: true } };
  "POST /api/team-board/:id/import": { req: { workspaceId: string; topicId?: string; revision: number; source?: string }; res: { task: Task; ticket: TeamBoardTicket; existing: boolean } };
  "GET /api/team-board/local/:id": { req: void; res: LinkedTeamBoardTicket | null };
  "GET /api/team-board/local/:id/file/:fileId": { req: void; res: { base64: string } };
  "POST /api/team-board/local/:id/change": { req: TeamBoardChange; res: TeamBoardTicket };
  "POST /api/team-board/local/:id/link": { req: { url: string }; res: { url: string } };
  "GET /api/team-board/local/:id/reference": { req: void; res: PlaneTaskReference | null };
  "DELETE /api/team-board/local/:id/reference": { req: void; res: { ok: true } };
}
