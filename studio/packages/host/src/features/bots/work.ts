import { captureOrigin, freezeBrief, repairChecks, type RepairContract } from "../botdata/task-brief.js";
import { workActivitySnapshot } from "./work-activity.js";
import { parseTestScope, setTaskOwnership } from "../../store/task-ownership.js";
import { createHash, randomUUID } from "node:crypto";
import { TASK_DESCRIPTION_MAX, topicWorkspaceIds, type BotAssignment, type BotAssignmentCandidate, type BotAssignmentPreview, type BotHomeWorkDraft, type BotHomeWorkPreview, type BotLeadAppointmentInput, type BotLeadOperationReceipt, type ModelProfile } from "@amo-studio/protocol";
import { assignmentData, assignmentFingerprint, validateMaterials, worktreeChoice } from "./assignment.js";
import { BOT_FOLLOW_WHEN, DEFAULT_BOT_PREFERENCES, activeWorkSession, botCanSeeProject, botItemClosed, hasFormalReview, ownsBotWork, splitAnnotationRefs, splitRoleUpdate, teamWork,
  independentBotWork, readExecutionPlan, type BotWorkCommission, type BotWorkStartReceipt, type BotWorkStartState, type BotWorkRetryReceipt, type SessionItem, type BotReminder, type BotFollow, type BotInput, type BotWorkBoard, type BotWorkBrief, type BotWorkCard, type BotWorkRole, type BotWorkStart,
  type Id, type Session, type StudioBot, type Task, type TaskResult, type Workspace } from "@amo-studio/protocol";
import { boundedText, HostError } from "../../core/shared.js";
import { BotLeadStore } from "../../store/bot-leads.js";
import { BOT_COMMISSION_PREFIX } from "../../store/kv-keys.js";
import { collaborationContact, personalChatContact, rememberContact } from "../../store/responsibility.js";
import type { Store } from "../../store/store.js";
import { checkingDelivery, EXECUTION_HINTS, EXECUTION_LABELS, NEW_BOT_CONVERSATION, responsibilityForest, sessionExecutionMode, supportsIsolatedReply } from "@amo-studio/protocol";
import { pendingRequests } from "../../store/pending-requests.js";
import { currentTightenEpoch, isTaskEffectivelyReadOnly, projectExecutionRule, saveTaskExecutionSetting } from "../../store/execution-policy.js";
import { botWorkOptions, botsEnabled, homeModel } from "../botdata/data.js";
import { homeContext, resolveConversation, workMessage, type HomeChoice } from "./home-conversation.js";
import { assertLocalCommitAvailable, markLocalCommit } from "../botdata/group-dispatch.js";
import { commissionReply, displayAnswer } from "./commission-reply.js";
import { trialInstruction } from "../botdata/proposal-trial.js";
import type { BotsFeature } from "./service.js";
import { botDeliverySource, registerBotDelivery } from "../checkout/bot-delivery-state.js";
import { commitContainsDelivery } from "../checkout/local-apply.js";

const prefix = "bots.work:";
class MissingPredecessor extends HostError {
  constructor() { super("conflict", "无法确认当前 Git 提交包含上次采用的改动，已停止自动开工。请核对前置版本后再交办。"); }
}
const missing = () => new HostError("not_found", "没有可读取的本机任务。请检查项目范围或选择其他任务。");
const text = (value: string, max: number) => value.replace(/\s+/gu, " ").trim().slice(0, max);
const date = () => new Date().toISOString();
export const workSearchKey = (v: string) => v.normalize("NFKC").toLowerCase().replace(/[\s._-]+/gu, "");
const normal = workSearchKey;
type Start = Pick<BotWorkStart, "operationId" | "sessionId" | "sourceItemId" | "workspaceId" | "testScope" | "readOnly"> & {
  worktreeCommit?: string;
  taskId: Id; autonomous: boolean; fingerprint: string; sourceTaskId?: Id; resultId?: Id;
  /**
   * The complete commission, kept beyond the task's truncated description (2026-12-20, task 01.1). The attachment ids
   * also keep the files alive: unreferenced-attachment cleanup scans the kv table this record lives in.
   */
  title: string; text: string; attachments?: Id[]; topicId?: Id;
  replacedImages?: { index: number; previous: Id; replacement: Id; at: string }[];
  createdAt: string;
  /** Progress of the first message: carded → started (a session took it) → delivered (a session has the work input). */
  startedAt?: string; deliveredAt?: string;
  failedAt?: string; error?: string;
};
type Follow = BotFollow & { baseline: string; grant?: string };
type Supplement = { operationId: Id; fingerprint: string; taskId: Id; destination: Id; previousInput?: Id; state: "unknown" | "started" | "delivered" };
type HomeGrant = { workspaceId: Id; kind: "execute" | "lead"; scope: string; token?: string; readOnly?: boolean; useWorktree?: boolean };
type HomeReceipt = { operationId: Id; binding: string; sessionId: Id; taskId: Id } &
  ({ kind: "execute" | "lead"; sourceItemId?: Id; grantToken?: string; onceScope?:string } | { kind: "append"; title: string; requirement?:string; attachments?:Id[]; readOnly?:boolean;
    reopened?:{resultId:Id;queued?:boolean} });
type Saved = { follows: Follow[]; starts: Start[]; supplements?: Supplement[]; homeGrants?: HomeGrant[]; homeReceipts?: HomeReceipt[];
  manualLeads?: { taskId: Id; workspaceId: Id; sessionId: Id; sourceItemId: Id }[] };
type Principal = Pick<StudioBot, "id" | "taskId" | "homeSessionId" | "preferences" | "workspaceId" | "profileId" | "permission" | "executionMode" | "assignmentPolicy" | "enabled">;
type Callbacks = {
  workflow: Pick<import("../../core/feature.js").HostCore, "stopping" | "trackWorkflow" | "publish" | "runtime" | "commonWorkspace">;
  notify(item: SessionItem): void;
  profile(id: Id): ModelProfile;
  append(sessionId: Id, data: BotAssignment, check: () => void, source?:Extract<SessionItem,{type:"user"}>["responsibilityFollowUp"]): Promise<{ mode: string }>;
  imageAvailable(id: Id): boolean;
  images(ids: Id[]): import("@amo-studio/protocol").Attachment[];
  latest(id: Id): TaskResult | undefined;
  accepted(task: Task, result: TaskResult, tasks: Task[]): boolean;
  projectHead(workspaceId: Id): Promise<string | null>;
  create(bot: StudioBot, data: BotWorkStart & { worktreeCommit?: string }, record: (task: Task) => void, beforeDispatch?: () => void, personal?: boolean): Promise<unknown>;
  /** Resume a commission on its own card: send the kept first message to its idle session or start one (2026-12-20, task 01.1). */
  resume(bot: StudioBot, taskId: Id, data: BotWorkStart & { worktreeCommit?: string }): Promise<{ sessionId: Id }>;
  log(message: string): void;
};

function grant(bot: Principal, path: string) {
  return createHash("sha256").update(JSON.stringify([bot.profileId, bot.permission ?? null, path, ...(bot.assignmentPolicy ? [bot.assignmentPolicy] : [])])).digest("hex");
}
// Older MCP clients can use their existing grant. An obsolete mode never authorizes this path.
const legacyDirect = (bot: Principal) => !!bot.preferences?.directWork && !("homeWorkMode" in bot.preferences);
function homeScope(store: Store, bot: Principal, workspace: Workspace) {
  const rule = bot.executionMode ?? projectExecutionRule(store, workspace.id);
  const policy = bot.assignmentPolicy;
  const epoch = currentTightenEpoch(store, workspace.id);
  if (!policy && !rule && !epoch) return assignmentFingerprint([grant(bot, workspace.path), workspace.id, bot.workspaceId]);
  return assignmentFingerprint([bot.id, bot.profileId, workspace.id, workspace.path, rule, epoch, policy?.mode,
    policy?.workspaceIds.includes(workspace.id), policy?.mode === "project" || policy?.mode === "read-only" ? null : bot.permission]);
}
const homeItem = "bot-home-work:";
const homeBinding = ({ conversationId: _decision, ...draft }:BotHomeWorkDraft) => assignmentFingerprint(draft);
const conversationBinding = ({ useWorktree:_location, ...draft }:BotHomeWorkDraft) => homeBinding(draft);
const staleConversation = () => new HostError("conflict","聊天内容、工作目标或权限已变化。草稿已保留，请核对后再发送。");
function rootFor(task: Task, visible: Map<Id, Task>) {
  const visited = new Set<Id>();
  let root: Task | undefined = task;
  while (root?.managerTaskId && !visited.has(root.id)) {
    visited.add(root.id);
    root = visible.get(root.managerTaskId);
  }
  return root?.lead && root.topicId && root.holderBot && !root.managerTaskId ? root.id : undefined;
}

/** Key the source by the delivered local message, never by a forwarded request, group turn or a cached MCP client. */
export function directWorkMessage(store: Store, sessionId: Id) {
  const chat = store.getSession(sessionId);
  if (!chat?.taskId || !homeModel(store, chat) || store.getTask(chat.taskId)?.archivedAt) return;
  const item = store.findItems(sessionId, "user", {}, { newest: true, limit: 1 })[0];
  if (item?.type !== "user" || !item.fromPerson || item.delivery || item.botLetter || item.relayFromSessionId || item.answersDecisionId ||
    item.queuedFromDevice || item.id.startsWith("bot-request:") || item.id.startsWith(homeItem) || item.delegationReport || item.queueCancelled) return;
  const body = splitAnnotationRefs(splitRoleUpdate(item.text).text).text.trim();
  if (body) return { id: item.id, text: body, images: !!item.images?.length };
}

export function workActivity(task: Task, sessions: readonly Session[], result: TaskResult | undefined, accepted: boolean, paused = false): Pick<BotWorkCard, "activity" | "status"> {
  const latest = sessions[0];
  if (paused) return { activity: "paused", status: "已暂停" };
  if (sessions.some(s => s.status === "awaiting-approval" || s.status === "awaiting-answer" || s.status === "awaiting-review"))
    return { activity: "waiting", status: "等你处理" };
  if (accepted) return { activity: "accepted", status: "验收通过" };
  if (result?.state === "manual" && task.column === "done") return { activity: "done", status: "用户手动完成" };
  if (result?.state === "delivered" && task.column === "done") return { activity: "done", status: result.recognizedAt ? "已认可" : "已交付" };
  if (checkingDelivery(result)) return { activity: "waiting", status: "核对交付中" };
  if (result?.state === "submitted" && task.column === "review")
    return { activity: "review", status: task.managerTaskId ? "等主控验收" : "等你验收" };
  if (sessions.some(s => s.status === "running")) return { activity: "running", status: "执行中" };
  if (latest?.status === "error" || latest?.status === "interrupted") return { activity: "error", status: latest.status === "error" ? "执行失败" : "已中断" };
  if (result?.recheck?.targetResultId) return { activity: "idle", status: "依据已更新，待复验" };
  if (result?.state === "returned" && !result.withdrawn) return result.chatRevision ?
    {activity:"idle",status:"已提出修改"} : {activity:"returned",status:"已退回"};
  if (task.column === "done") return hasFormalReview(task) ? { activity: "error", status: "交付需复核" } : { activity: "done", status: "已完成" };
  if (hasFormalReview(task) && (task.column === "review" || independentBotWork(task) && task.column === "doing" && latest && !result))
    return { activity: "idle", status: "尚未提交交付" };
  if (task.column === "review") return { activity: "review", status: "待审阅" };
  if (task.column === "todo") return { activity: "pending", status: "待开始" };
  if (task.lead) return { activity: "waiting", status: "等待进展" };
  return { activity: "idle", status: latest ? "尚未继续" : "未启动" };
}

function stamp(card: BotWorkCard) {
  return JSON.stringify([card.column, card.activity, card.ownerId, card.managerTaskId, card.evidence?.id, card.evidence?.state, card.progress?.accepted, card.progress?.total,
    card.checklist?.completed, card.checklist?.total, card.decision?.id, card.latestNote?.createdAt]);
}
function reached(f: Follow, card: BotWorkCard) {
  switch (f.when) {
    case "review": return card.activity === "review";
    case "accepted": return card.activity === "accepted";
    case "done": return card.column === "done" && (!card.formalReview || card.activity === "accepted" || card.activity === "done");
    case "change": return stamp(card) !== f.baseline;
  }
}

function publicFollow({ baseline, grant: savedGrant, ...follow }: Follow): BotFollow {
  return follow;
}

/** Work is a projection. Only commitments and their delivery receipts live here, never a second task status. */
export class BotWork {
  private readonly decisions=new Map<string,{botId:string;binding:string;stamp:string;workspaceId?:string;sessionId:string;requestKey:string;materialStamp?:string;choice:HomeChoice;until:number}>();
  private readonly resolving=new Map<string,{botId:Id;sessionId:Id;controller:AbortController}>();
  cancelResolution(id:Id, requestId:unknown) {
    const key=assignmentFingerprint([id,boundedText(requestId,"消息编号",100)]);
    this.resolving.get(key)?.controller.abort();
    for (const [token,decision] of this.decisions) if (decision.requestKey===key) this.decisions.delete(token);
    return {ok:true as const};
  }
  stopResolutions() {
    for (const {controller} of this.resolving.values()) controller.abort();
    this.decisions.clear();
  }
  private readonly subscribed = new Map<Id, Set<Id>>();
  private readonly unreadReminders = new Set<Id>();
  private readonly pending = new Set<Id>();
  private scheduled = false;
  constructor(private readonly bots: BotsFeature, private readonly cb: Callbacks) {}
  private get store() { return this.bots.store; }

  private read(id: Id): Saved {
    const raw = this.store.getKv(prefix + id);
    if (!raw) return { follows: [], starts: [] };
    try {
      const data = JSON.parse(raw.value) as Saved;
      if (Array.isArray(data.follows) && Array.isArray(data.starts)) return data;
    } catch { /* Preserve the record instead of overwriting it. */ }
    throw new HostError("conflict", "工作记录无法读取，请先恢复记录。");
  }

  protectedChats(id: Id): Set<Id> {
    // Include tasks outside today's visible projects. A scope change must not discard their source chats.
    const data = this.read(id);
    const protectedIds = new Set<Id>();
    for (const row of [...data.starts, ...(data.homeReceipts ?? []), ...(data.manualLeads ?? []), ...data.follows.filter(f => f.state !== "stopped")]) {
      if (!row.sessionId) continue;
      const task = this.store.getTask(row.taskId);
      if (task && !task.archivedAt) protectedIds.add(row.sessionId);
    }
    return protectedIds;
  }

  private index(id: Id, data: Saved) {
    const tasks = new Set(data.follows.filter(f => f.state === "watching" || f.delivery && f.state === "notified").map(f => f.taskId));
    if (data.follows.some(f => f.state === "notified" && !f.seen && !f.invalid && !f.delivery)) this.unreadReminders.add(id);
    else this.unreadReminders.delete(id);
    if (tasks.size) this.subscribed.set(id, tasks);
    else this.subscribed.delete(id);
  }

  /** Invalidate write grants synchronously. A revoke and a later re-grant can occur before the queued event check. */
  scopeChanged(bot: Principal, project?: Workspace) {
    const saved = this.read(bot.id);
    let changed = false;
    if (saved.homeGrants?.length) {
      const kept = saved.homeGrants.filter(g => {
        if (project && project.id !== g.workspaceId) return true;
        const current = project ?? this.store.getWorkspace(g.workspaceId);
        return !!current && botCanSeeProject(bot, current) && g.scope === homeScope(this.store, bot, current);
      });
      if (kept.length !== saved.homeGrants.length) { saved.homeGrants = kept; changed = true; }
    }
    for (const f of saved.follows) {
      if (f.state !== "watching" || project && f.workspaceId !== project.id) continue;
      const current = project ?? this.store.getWorkspace(f.workspaceId);
      if (current && botCanSeeProject(bot, current) && (!f.afterAcceptance || f.grant === grant(bot, current.path))) continue;
      this.finish(f, f.afterAcceptance ? "原工作范围或权限已变化，未启动后续任务。" : "原工作范围已变化，已停止跟进。");
      f.invalid = true;
      delete f.delivery;
      changed = true;
    }
    if (changed) this.save(bot.id, saved);
  }

  projectChanged(project: Workspace) {
    for (const { id } of this.bots.list()) {
      try { this.scopeChanged(this.principal(id), project); }
      catch (error) { this.cb.log(`Cannot verify Bot work scope for ${id}: ${String(error)}`); }
    }
    this.schedule();
  }

  private save(id: Id, data: Saved) {
    this.store.setKv(prefix + id, JSON.stringify(data));
    this.index(id, data);
    this.bots.publish({ type: "bots.changed" });
  }

  /** Serialize a Bot's start and retry operations: two concurrent clicks must not file two cards or send twice. */
  private readonly runs = new Map<Id, Promise<unknown>>();
  private serial<T>(id: Id, action: () => Promise<T>): Promise<T> {
    const result = (this.runs.get(id) ?? Promise.resolve()).catch(() => {}).then(action);
    const release = () => { if (this.runs.get(id) === result) this.runs.delete(id); };
    this.runs.set(id, result);
    void result.then(release, release);
    return result;
  }

  /**
   * Where the commission stands right now, read from the task and its sessions — never from the saved record alone.
   * An uncertain state (a running session without confirmed input) is reported as such instead of resending blindly.
   */
  private stateOf(start: Start): { state: BotWorkStartState; sessionId?: Id; status?: string } {
    const task = this.store.getTask(start.taskId);
    if (!task || task.remote) return { state: "failed", status: "原任务已不可用。" };
    if (task.archivedAt) return { state: "failed", status: "原任务已归档，请先恢复任务。" };
    // Even an archived session can prove receipt. An unrelated follow-up cannot.
    const sessions = this.store.listSessions({ taskId: task.id });
    const mains = sessions.filter(s => s.kind === "main" && !s.parentId);
    const images = [...new Set(start.attachments ?? [])];
    for (const s of mains) {
      const first = this.store.findItems(s.id, "user", {}, { limit: 1 })[0];
      if (first?.type !== "user" || first.queueCancelled || splitRoleUpdate(first.text).text !== start.text ||
        (first.images?.length ?? 0) !== images.length || !images.every((id, n) => first.images?.[n]?.id === id)) continue;
      if (!first.delivery) return { state: "delivered", sessionId: s.id };
    }
    if (start.deliveredAt || start.startedAt && !mains.length || mains.length > 1 || sessions.some(s => !activeWorkSession(s) || s.status !== "idle" || this.store.findItems(s.id, "user", {}, { limit: 1 }).length))
      return { state: "unknown", status: "尚未确认原要求是否送达，请核对原卡，暂不补发。" };
    if (mains.length) return { state: "started", sessionId: mains[0]!.id, status: "会话已启动，首条要求未投递。" };
    if (start.failedAt) return { state: "failed", status: start.error || "启动未成功，请重试。" };
    return { state: "carded", status: "任务卡已建立，尚未启动会话。" };
  }

  clear(id: Id) {
    this.store.deleteKv(prefix + id);
    this.subscribed.delete(id);
    this.unreadReminders.delete(id);
    this.pending.delete(id);
  }

  private principal(id: Id): Principal {
    const row = this.store.db.prepare("SELECT data, task_id, home_session_id FROM studio_bots WHERE id = ? AND json_extract(data, '$.deletedAt') IS NULL").get(id) as { data: string; task_id: Id | null; home_session_id: Id | null } | undefined;
    if (!row) throw new HostError("not_found", "机器人已删除。");
    return { ...JSON.parse(row.data) as BotInput, id, taskId: row.task_id, homeSessionId: row.home_session_id };
  }

  caller(sessionId: Id) {
    const message = directWorkMessage(this.store, sessionId);
    const row = this.store.db.prepare("SELECT id FROM studio_bots WHERE home_session_id = ?").get(sessionId) as { id: Id } | undefined;
    if (!message || !row || !this.bots.localPeerTask(this.store.getSession(sessionId)?.taskId ?? null)) throw new HostError("read_only", "请在本机主聊天直接交代工作。转发、群聊和其他设备不能使用此入口。");
    const bot = this.principal(row.id);
    this.assertActive(bot);
    return { bot, message };
  }

  private assertActive(bot: Principal) {
    if (!botsEnabled(this.store) || !bot.enabled || (bot.taskId && this.store.getTask(bot.taskId)?.archivedAt))
      throw new HostError("read_only", "请先恢复机器人。");
  }

  private project(bot: Principal, id: Id) {
    const workspace = this.store.getWorkspace(id);
    if (!workspace || !botCanSeeProject(bot, workspace)) throw new HostError("read_only", "项目不在当前工作范围内，请核对档案中的可见项目和项目的可接卡 Bot 名单。");
    return workspace;
  }

  private checkTopic(data: BotWorkStart, createdId?: Id) {
    if (!data.topicId) return;
    const topic = this.store.getTopic(data.topicId);
    if (!topic || topic.archivedAt) throw new HostError("conflict", "专题已移除或归档，请重新选择。");
    // The card being filed must not establish the very association that authorizes it.
    const ids = topicWorkspaceIds(topic, this.store.listTasks().filter(t => t.id !== createdId), this.store.listWorkspaces());
    if ((ids.length || data.linkedProject) && !ids.includes(data.workspaceId))
      throw new HostError("conflict", "专题关联的执行项目已变化，请重新选择。草稿已保留。");
  }

  assertProject(botId: Id, id: Id) {
    this.project(this.principal(botId), id);
  }

  // Keep manual tasks in the originating conversation without recording a grant for future messages.
  recordManualLead(botId: Id, sessionId: Id, task: Task) {
    const saved = this.read(botId);
    const notice = this.store.appendItem({ type: "notice", id: "bot-assignment:" + task.id, sessionId,
      level: "info", message: "已创建机器人任务", createdAt: date() });
    (saved.manualLeads ??= []).push({ taskId: task.id, workspaceId: task.workspaceId, sessionId, sourceItemId: notice.id });
    this.save(botId, saved);
    this.cb.notify(notice);
  }

  sameTitleTasks(workspaceId: Id, title: string) {
    const key = normal(title);
    return this.store.listTasks().filter(t => !t.remote && !t.botId && !t.archivedAt && t.workspaceId === workspaceId &&
      normal(t.title) === key && (!t.topicId || !this.store.getTopic(t.topicId)?.archivedAt));
  }

  /** A holder or a participant alone does not make its private chat the commissioning session. */
  planReviewer(task: Task, botId: Id) {
    const saved = this.read(botId);
    const receipt = saved.homeReceipts?.find(r => r.taskId === task.id && r.kind === (task.lead ? "lead" : "execute"));
    const start = saved.starts.find(r => r.taskId === task.id && r.workspaceId === task.workspaceId);
    if (start?.operationId.startsWith("group:")) return;
    const id = receipt?.sessionId ?? start?.sessionId;
    if (!id) return;
    this.assertProject(botId, task.workspaceId);
    this.homeBot(botId, id);
    return id;
  }

  directTarget(bot:Principal) {
    if (!legacyDirect(bot) || !bot.workspaceId) return;
    const project=this.store.getWorkspace(bot.workspaceId);
    return project && !project.builtin && !project.archivedAt && botCanSeeProject(bot,project) ? project.id : undefined;
  }

  private assertDirectWork(bot: Principal, data: BotWorkStart) {
    if (!data.sourceItemId) return;
    if (!legacyDirect(bot)) throw new HostError("read_only", "请在主聊天确认开工，或在工作页交办任务。");
    const message = data.sessionId && data.sessionId === bot.homeSessionId && directWorkMessage(this.store, data.sessionId);
    if (!message || message.id !== data.sourceItemId || message.text !== data.text || message.images)
      throw new HostError("read_only", "主聊天委托已变化，请核对本人最新一条文字消息。");
    this.project(bot,data.workspaceId);
  }

  private homeDraft(raw: Record<string, unknown>): BotHomeWorkDraft {
    const images=raw.attachments;
    if (images!==undefined && (!Array.isArray(images) || images.length>10 || images.some(i=>typeof i!=="string" || !i || i.length>200) || new Set(images).size!==images.length))
      throw new HostError("bad_request","请核对图片，最多附 10 张。");
    return { sessionId: boundedText(raw.sessionId, "主聊天编号", 200), text: boundedText(raw.text, "聊天消息", 20_000),
      ...worktreeChoice(raw),
      operationId: boundedText(raw.operationId, "操作编号", 160),
      ...(Array.isArray(images) && images.length ? {attachments:images} : {}),
      ...(raw.conversationId!==undefined ? { conversationId:boundedText(raw.conversationId,"本轮工作编号",80) } : {}),
      ...(raw.workspaceId ? { workspaceId: boundedText(raw.workspaceId, "项目编号", 200) } : {}) };
  }

  private homeBot(id: Id, sessionId: Id) {
    const bot = this.bots.bot(id);
    this.assertActive(bot);
    const session = this.store.getSession(sessionId);
    if (!session || session.id !== bot.homeSessionId || !homeModel(this.store, session) || !this.bots.localPeerTask(session.taskId))
      throw new HostError("read_only", "请从本机当前机器人主聊天交办。");
    return bot;
  }

  private temporaryChat(id:Id,sessionId:Id) {
    const session=this.store.getSession(sessionId);
    if (!session || session.archivedAt || session.botLeadTerm || session.holderRetired || session.writer!=="workbench" ||
        personalChatContact(this.store,sessionId)?.id!==id || !this.bots.localPeerTask(session.taskId)) return false;
    const first=this.store.findItems(sessionId,"user",{},{limit:1})[0];
    const [opening]=this.store.findItems(sessionId,"notice",{"botConversation.botId":id},{limit:1});
    if (opening?.type==="notice" && opening.id.startsWith("bot-dialogue:") && (opening.botConversation?.kind==="answer" || opening.botConversation?.kind==="clarify") && (!first || opening.seq<first.seq)) return true;
    return first?.type==="user" && first.id.startsWith("bot-chat:") && first.desktopInput && first.fromPerson && !first.queuedFromDevice ||
      this.read(id).homeReceipts?.some(r=>r.kind!=="append" && r.sessionId===sessionId && !!r.onceScope);
  }

  private personalBot(id:Id,sessionId:Id) {
    const bot=this.bots.bot(id);
    if (bot.homeSessionId===sessionId) return this.homeBot(id,sessionId);
    this.assertActive(bot);
    if (sessionId===NEW_BOT_CONVERSATION ? bot.taskId && !this.bots.localPeerTask(bot.taskId) : !this.temporaryChat(id,sessionId))
      throw new HostError("read_only","仅能在本人从本机发起的机器人单聊中交办。");
    return bot;
  }

  private dialogueId(id:Id,draft:BotHomeWorkDraft) {
    return "bot-dialogue:"+assignmentFingerprint([id,draft.operationId]);
  }

  private conversationContext(bot:StudioBot,draft:BotHomeWorkDraft,exclude?:Id) {
    const history=this.read(bot.id);
    const context=homeContext(this.store,bot,draft,exclude,task=>this.commissionAnswer(bot,task,draft.sessionId,history,
      this.store.listSessions({taskId:task.id}).filter(activeWorkSession))?.answer);
    // Freeze the actual recipient before asking the model. Only recompute this opaque fact on later checks.
    const recipients=context.jobs.filter(job=>job.pending || job.delivered).map(job=>{
      try {
        const result=this.cb.latest(job.id);
        const target=result && this.bots.chatRevisionTarget?.(job.id,result.id);
        return target && !target.team ? target.revision : null;
      } catch { return null; }
    });
    return {...context,stamp:assignmentFingerprint([context.stamp,recipients])};
  }

  // Only the send action calls this method. Typing previews never contact the model.
  // The renderer can refer to a decision by its key, but cannot supply its scope or handoff.
  async resolveHome(id:Id,raw:Record<string,unknown>):Promise<BotHomeWorkPreview> {
    const draft=this.homeDraft(raw);
    delete draft.conversationId;
    const opening=draft.sessionId===NEW_BOT_CONVERSATION;
    if (!opening && this.bots.bot(id).homeSessionId!==draft.sessionId && !this.temporaryChat(id,draft.sessionId)) return {kind:"chat"};
    const bot=this.personalBot(id,draft.sessionId);
    const main=bot.homeSessionId===draft.sessionId;
    const saved=this.read(id).homeReceipts?.some(r=>r.operationId===draft.operationId);
    if (saved || this.store.getItem(this.dialogueId(id,draft))) return this.planHomeWork(id,draft);
    const key=assignmentFingerprint([id,raw.requestId===undefined?randomUUID():boundedText(raw.requestId,"消息编号",100)]);
    if (this.resolving.has(key)) throw new HostError("conflict","正在核对这条消息，请勿重复发送。");
    // Another window can send a correction before either message is persisted. An unsent decision must not survive that send.
    if (!opening) {
      for (const pending of this.resolving.values()) if (pending.botId===id && pending.sessionId===draft.sessionId) pending.controller.abort();
      for (const [token,pending] of this.decisions) if (pending.botId===id && pending.sessionId===draft.sessionId) this.decisions.delete(token);
    }
    const host=this.cb.workflow,session=opening ? undefined : this.store.getSession(draft.sessionId);
    const profile=this.cb.profile(main ? bot.profileId : session?.profileId??bot.profileId);
    if (host.stopping) throw staleConversation();
    // A native chat can take queued input or use its own tools. No text classifier runs on that path.
    if (!host.runtime.replyOnly || profile.unavailable || profile.hidden || !supportsIsolatedReply(profile.runtime) || session && session.runtime!==profile.runtime ||
        session?.status==="running" || session?.goal?.status==="active") return {kind:"chat"};
    const context=this.conversationContext(bot,draft);
    const images=draft.attachments?.length ? this.cb.images(draft.attachments) : undefined;
    const controller=new AbortController();
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(60000)]);
    this.resolving.set(key,{botId:id,sessionId:draft.sessionId,controller});
    const check=()=>{
      signal.throwIfAborted();
      const current=this.personalBot(id,draft.sessionId);
      if (host.stopping || current.profileId!==bot.profileId || this.conversationContext(current,draft).stamp!==context.stamp)
        throw staleConversation();
    };
    try {
      const result=await host.trackWorkflow(()=>resolveConversation(context,draft,async(instructions,input)=>{
        check();
        return host.runtime.replyOnly!({cwd:host.commonWorkspace().path,profileId:profile.id,signal,images,
          options:session && !main ? {model:session.options.model,effort:session.options.effort} :
            {model:bot.model??undefined,effort:bot.effort??undefined},instructions,text:JSON.stringify(input)}).catch(error=>{
            if (signal.aborted || error instanceof HostError) throw error;
            throw new HostError("conflict","本次没有收到模型答复，未发出委托。草稿已保留。");
          });
      }));
      check();
      if (!result) throw new HostError("conflict","本次没有收到可用的模型决定，未发出委托。草稿已保留。");
      if (result==="project") return {kind:"project"};
      if (result==="chat") return {kind:"chat"};
      const conversationId=randomUUID();
      for (const [key,d] of this.decisions) if (d.until<Date.now() || this.decisions.size>=128) this.decisions.delete(key);
      const materialStamp=this.materialStamp(bot,result.workspaceId,result.choice);
      this.decisions.set(conversationId,{botId:id,sessionId:draft.sessionId,requestKey:key,materialStamp,binding:conversationBinding(draft),stamp:context.stamp,...result,until:Date.now()+15*60_000});
      return {...this.planHomeWork(id,this.homeDraft({...draft,conversationId})),conversationId};
    } catch(error) {
      if (signal.aborted) throw new HostError("conflict",controller.signal.aborted ? "这条消息已取消。" : "核对超时，未发送消息。草稿已保留。");
      throw error;
    } finally { this.resolving.delete(key); }
  }

  // Validate every original file block separately. Adding a summary to the end of the message must not hide a reference.
  private materialStamp(bot:StudioBot,workspaceId:Id|undefined,choice:HomeChoice) {
    if (!workspaceId || !("materials" in choice)) return;
    const workspace=this.project(bot,workspaceId);
    const profile=this.cb.profile(bot.profileId);
    const files=choice.materials.map((text,i)=>validateMaterials(workspace,{text,attachments:i===0 ? choice.attachments:undefined},profile,bot.model,this.cb.imageAvailable));
    return assignmentFingerprint(files);
  }

  private decision(bot:StudioBot,draft:BotHomeWorkDraft,exclude?:Id) {
    if (!draft.conversationId) return;
    const current=this.decisions.get(draft.conversationId);
    if (!current || current.until<Date.now() || current.botId!==bot.id || current.binding!==conversationBinding(draft)) throw staleConversation();
    const fresh=this.conversationContext(bot,draft,exclude);
    const project=fresh.projects.find(w=>w.id===current.workspaceId);
    if ((!project && current.choice.kind!=="clarify" && current.choice.kind!=="answer") || current.stamp!==fresh.stamp) throw staleConversation();
    if (current.materialStamp!==this.materialStamp(bot,current.workspaceId,current.choice)) throw staleConversation();
    return {choice:current.choice,project};
  }

  private homeOperation(id: Id, operationId: Id) {
    return homeItem + assignmentFingerprint([id, operationId]);
  }

  homePreview(id: Id, raw: Record<string, unknown>): BotHomeWorkPreview {
    return this.planHomeWork(id, this.homeDraft(raw));
  }

  homeGrants(id: Id) {
    const bot = this.principal(id);
    return (this.read(id).homeGrants ?? []).flatMap(g => {
      const project = this.store.getWorkspace(g.workspaceId);
      return project && botCanSeeProject(bot, project) && g.scope === homeScope(this.store, bot, project)
        ? [{ workspaceId: project.id, kind: g.kind }] : [];
    });
  }

  currentCommission(id:Id,taskId:Id,sessionId:Id,operation:string) {
    const saved=this.read(id);
    const receipt=saved.homeReceipts?.find(r=>r.taskId===taskId && r.sessionId===sessionId && r.kind!=="append");
    const task=this.store.getTask(taskId);
    if (!task || !receipt || receipt.kind==="append" || this.homeOperation(id,receipt.operationId)!==operation) return false;
    const bot=this.personalBot(id,sessionId);
    const scope=homeScope(this.store,bot,this.project(bot,task.workspaceId));
    if (receipt.onceScope ? receipt.onceScope!==scope : !saved.homeGrants?.some(g=>g.scope===scope && g.token===receipt.grantToken && g.kind===receipt.kind)) return false;
    // The in-flight message may change the assignment. Later completed exchanges belong in the model's context.
    if ([...this.resolving.values()].some(p=>p.botId===id && p.sessionId===sessionId)) return false;
    const origin=this.store.getItem("bot-assignment:"+taskId);
    return origin?.type==="notice" && origin.sessionId===sessionId && (!receipt.sourceItemId || receipt.sourceItemId===origin.id);
  }

  revokeHomeGrant(id: Id, input: Record<string, unknown>) {
    this.principal(id);
    const data = this.read(id);
    const kept = data.homeGrants?.filter(g => g.workspaceId !== input.workspaceId || g.kind !== input.kind);
    if (kept && kept.length !== data.homeGrants?.length) this.save(id, { ...data, homeGrants: kept });
    return { ok: true as const };
  }

  private planHomeWork(id: Id, draft: BotHomeWorkDraft, exclude?: Id): BotHomeWorkPreview {
    const saved = this.read(id);
    const previous = saved.homeReceipts?.find(entry => entry.operationId === draft.operationId);
    const dialogue=this.store.getItem(this.dialogueId(id,draft));
    const bot=draft.conversationId || previous || dialogue ? this.personalBot(id,draft.sessionId) : this.homeBot(id,draft.sessionId);
    if (dialogue && !previous) {
      if (dialogue.type!=="notice" || !dialogue.botConversation || dialogue.botConversation.binding!==homeBinding(draft) ||
          draft.sessionId!==NEW_BOT_CONVERSATION && dialogue.sessionId!==draft.sessionId || dialogue.botConversation.botId!==id) throw staleConversation();
      if (dialogue.botConversation.workspaceId) this.project(bot,dialogue.botConversation.workspaceId);
      if (draft.sessionId===NEW_BOT_CONVERSATION) this.personalBot(id,dialogue.sessionId);
      const answer=dialogue.botConversation;
      return {kind:"reply",receipt:{taskId:answer.kind==="append" && answer.returned || answer.kind==="progress" && answer.recognized ? answer.taskId : bot.taskId!,repeated:true,...(draft.sessionId===NEW_BOT_CONVERSATION?{contactSessionId:dialogue.sessionId}:{})}};
    }
    if (previous) {
      if (previous.binding !== homeBinding(draft)) throw new HostError("conflict", "操作编号已用于其他要求。");
      const task = this.store.getTask(previous.taskId);
      if (!task || task.archivedAt || task.remote) throw missing();
      this.project(bot, task.workspaceId);
      if (previous.kind === "append") {
        if (previous.reopened) {
          const contact=collaborationContact(this.store,task,draft.sessionId);
          if (contact.kind!=="bot" || contact.id!==id || contact.sessionId!==draft.sessionId) throw staleConversation();
          const state=previous.reopened.queued===undefined ? "unknown" : previous.reopened.queued ? "started" : "delivered";
          return {kind:"existing",receipt:{taskId:task.id,repeated:true,state,status:state==="unknown"?"重开请求已登记，请在原任务核对送达情况。":undefined}};
        }
        const { receipt } = this.preview(id, { ...draft, workspaceId: task.workspaceId, operationId: this.homeOperation(id, draft.operationId),
          title: previous.title, text:previous.requirement??draft.text, attachments: previous.attachments??draft.attachments??[],readOnly:previous.readOnly });
        return { kind: "existing", receipt };
      }
      const original = saved.starts.find(s => s.taskId === task.id);
      if (draft.sessionId===NEW_BOT_CONVERSATION) this.personalBot(id,previous.sessionId);
      return { kind: previous.kind, receipt: { taskId: task.id, repeated: true, ...(draft.sessionId===NEW_BOT_CONVERSATION ? {contactSessionId:previous.sessionId} : {}),
        ...(original ? this.stateOf(original) : { state: "carded" }) } };
    }
    const resolved=this.decision(bot,draft,exclude);
    const choice=resolved?.choice;
    if (draft.attachments && !choice) return {kind:"chat"};
    if (choice?.kind==="clarify" || choice?.kind==="answer") return {kind:"reply",revision:assignmentFingerprint([id,draft,choice])};
    if (!resolved?.project) return {kind:"chat"};
    if (choice?.kind==="progress" || choice?.kind==="recognize")
      return {kind:"reply",project:{id:resolved.project.id,name:resolved.project.name},revision:assignmentFingerprint([id,draft,choice])};
    if (resolved && choice?.kind==="append") {
      const task=this.store.getTask(choice.taskId);
      if (!task || task.workspaceId!==resolved.project.id || task.holderBot?.id!==id) throw staleConversation();
      const restricted=isTaskEffectivelyReadOnly(this.store,task.id);
      const report=this.cb.latest(task.id);
      if (report && (task.column==="review" && report.state==="submitted" || task.column==="done" && report.state==="delivered") &&
          !report.withdrawn && !report.reopened && !checkingDelivery(report) && restricted!==choice.changesAllowed) {
        const target=this.bots.chatRevisionTarget?.(task.id,report.id);
        if (!target || target.team || target.bot?.id!==id) throw staleConversation();
        return {kind:"reply",project:{id:task.workspaceId,name:resolved.project.name},revision:assignmentFingerprint([id,draft,choice,report.id,target.revision])};
      }
      const {target,reason}=this.appendTarget(bot,task,{operationId:this.homeOperation(id,draft.operationId),workspaceId:task.workspaceId,
        title:task.title,text:choice.requirement??draft.text,attachments:choice.attachments??[],readOnly:!choice.changesAllowed});
      const latest=task.column==="done" && !choice.attachments?.length ? this.cb.latest(task.id) : undefined;
      const reopenResultId=latest && !latest.reopened && !latest.withdrawn && (latest.state==="delivered" || latest.state==="accepted") ? latest.id : undefined;
      const readOnly=restricted || !task.lead && !!target && sessionExecutionMode(this.store.getSession(target.sessionId)?.options??{})==="read-only";
      const conflict=choice.changesAllowed && readOnly ? "原任务只读，无法追加项目改动。" :
        !choice.changesAllowed && !readOnly ? "原任务允许写入。要保留只读限制，请单独交办只读工作。" : undefined;
      const canAppend=!!target && !conflict;
      const candidate={taskId:task.id,title:task.title,canAppend,workspaceId:task.workspaceId,project:resolved.project.name,
        reopenResultId:conflict ? undefined : reopenResultId,reason:conflict??(reopenResultId ? "原任务已交付，确认后在原卡重新开工。" : reason)};
      return {kind:"existing",project:{id:task.workspaceId,name:resolved.project.name},candidates:[candidate],context:choice.requirement,
        appendTaskId:canAppend ? task.id : undefined,revision:assignmentFingerprint([id,draft,choice,candidate,target?.revision])};
    }
    const work=choice?.kind==="execute" || choice?.kind==="lead" ? choice : undefined;
    // Preview replays a previously chosen action. An unsubmitted draft cannot infer a task.
    if (!work) return {kind:"chat"};
    const workspace=resolved.project;
    const project = { id: workspace.id, name: workspace.name };
    const matches=this.store.listTasks().filter(t=>t.id!==exclude && !t.botId && !t.remote && !t.archivedAt && t.workspaceId===workspace.id &&
      t.column!=="done" && normal(t.title)===normal(work.title) && (!t.topicId || !this.store.getTopic(t.topicId)?.archivedAt));
    const scope = homeScope(this.store, bot, workspace);
    const revision = (choice: string, basis: unknown) => assignmentFingerprint([id, draft, project, scope, choice,
      bot.profileId, bot.model, bot.effort, bot.fast, bot.routingGroupId, basis]);
    if (matches.length) {
      // A title collision grants neither access nor permission to turn a new job into a follow-up.
      const candidates=matches.flatMap(task=>{
        const contact=collaborationContact(this.store,task,draft.sessionId);
        return !task.managerTaskId && task.holderBot?.id===id && contact.kind==="bot" && contact.id===id && contact.sessionId===draft.sessionId
          ? [{taskId:task.id,title:task.title,canAppend:false,reason:"有同名工作。可在原对话中继续，或换个标题新建。"}] : [];
      });
      return {kind:"existing",project,duplicateTitle:true,revision:revision("existing",candidates),candidates};
    }
    // Intent decides the action. A prior approval only determines whether to ask before that action.
    const kind=work.kind;
    const execution={path:workspace.path,readOnly:!work.changesAllowed,useWorktree:draft.useWorktree??work.useWorktree??work.changesAllowed};
    if (work?.trial && (!execution.useWorktree || execution.readOnly)) throw new HostError("conflict","试稿需要在独立工作树内生成文件，不会改用原项目目录。");
    if (work?.localCommit) {
      assertLocalCommitAvailable(this.store,workspace.id,exclude);
      if (draft.useWorktree || execution.readOnly) throw new HostError("conflict","本地提交只能在有写入权限的原项目目录进行。");
      execution.useWorktree=false;
    }
    const separate=bot.homeSessionId!==draft.sessionId || !!work?.localCommit;
    // An audit in the source directory cannot authorize future writes or a different checkout.
    // Legacy grants were made for ordinary tasks or leads in separate worktrees.
    const active = separate ? undefined : saved.homeGrants?.find(g => g.workspaceId === workspace.id && g.kind === kind && g.scope === scope &&
      (g.readOnly ?? false) === execution.readOnly && (g.useWorktree ?? (kind === "lead")) === execution.useWorktree);
    // An existing grant covers a smaller trial. A first trial never grants later implementation.
    const once=separate || !!work?.trial && !active;
    const mode = kind === "lead" ? bot.executionMode ?? projectExecutionRule(this.store, workspace.id)?.mode :
      sessionExecutionMode(botWorkOptions(this.store, bot, workspace.id, this.cb.profile(bot.profileId).runtime));
    if (work?.trial && mode==="read-only") throw new HostError("read_only","我在这个项目只有查看权限，不能生成试稿文件。可以在项目群里让有权限的成员试做。");
    const fileAccess = execution.readOnly ? "只读审查，执行任务不能修改文件。" : kind === "lead"
      ? "主控只负责管理与验收。下级按各自的权限执行。"
      : mode === "read-only" ? "只读。此机器人在该项目只能查看，不能修改文件。" :
        mode ? EXECUTION_LABELS[mode] + "。" + EXECUTION_HINTS[mode] : "项目未设置文件权限，沿用原有限制。";
    return { kind, project, title: work.title, confirmation: !active, fileAccess, execution,
      ...(work?.preview ? {context:work.preview} : {}),...(once ? {once:true} : {}),...(work?.trial ? {trial:true} : {}),
      revision: revision(kind, [work.title, !active, active?.token, fileAccess, execution,...(work ? [work] : [])]) };
  }

  dispatchHome(id: Id, raw: Record<string, unknown>, appoint: (input: BotLeadAppointmentInput, record: (receipt: BotLeadOperationReceipt) => void) => BotLeadOperationReceipt) {
    const draft = this.homeDraft(raw);
    const operationId = this.homeOperation(id, draft.operationId);
    return this.serial(operationId, async (): Promise<BotWorkStartReceipt> => {
      const plan = this.planHomeWork(id, draft);
      if (plan.receipt) return plan.receipt;
      const action = raw.action;
      const allowed = plan.kind === action && (action === "execute" || action === "lead" || action==="reply") || plan.kind === "existing" && action === "append";
      const candidate = action === "append" ? plan.candidates?.find(row => row.taskId === raw.taskId &&
        (row.canAppend && raw.reopenResultId===undefined || raw.confirm===true && !!row.reopenResultId && row.reopenResultId===raw.reopenResultId)) : undefined;
      const projectId = candidate?.workspaceId ?? plan.project?.id;
      if (!allowed || raw.revision !== plan.revision || plan.confirmation && raw.confirm !== true)
        throw new HostError("conflict", "发送后果或授权已变化，请重新核对主聊天草稿。");
      const owner=this.personalBot(id,draft.sessionId);
      const current=draft.conversationId ? this.decisions.get(draft.conversationId) : undefined;
      const choice=current?.choice;
      if (action==="reply" && (choice?.kind==="clarify" || choice?.kind==="answer")) {
        const opening=draft.sessionId===NEW_BOT_CONVERSATION;
        const sessionId=opening ? (await this.bots.startCommissionChat(id,draft.text)).id : draft.sessionId;
        if (opening && this.planHomeWork(id,draft).revision!==plan.revision) throw staleConversation();
        const row=this.store.appendItem({type:"notice",id:this.dialogueId(id,draft),sessionId,level:"info",createdAt:date(),message:draft.text,
          botConversation:{botId:id,workspaceId:current?.workspaceId,binding:homeBinding(draft),...choice,attachments:draft.attachments}});
        this.cb.notify(row);
        return {taskId:this.bots.bot(id).taskId!,repeated:false,...(opening?{contactSessionId:sessionId}:{})};
      }
      if (!projectId) throw staleConversation();
      const initialScope = homeScope(this.store, owner, this.project(owner, projectId));
      const dialogue=(answer:{kind:"progress"|"append";taskId:string;resultVersion?:number;reply?:string;returned?:true;recognized?:true})=>{
        const row=this.store.appendItem({type:"notice",id:this.dialogueId(id,draft),sessionId:draft.sessionId,level:"info",createdAt:date(),message:draft.text,
          ...(choice?.kind==="append" && {botContextIds:choice.contextIds}),
          botConversation:{botId:id,workspaceId:projectId,binding:homeBinding(draft),...answer}});
        this.cb.notify(row);
      };
      if (action==="reply") {
        if (choice?.kind==="append" || choice?.kind==="recognize") {
          const report=this.cb.latest(choice.taskId);
          if (!report || report.withdrawn || report.reopened || checkingDelivery(report)) throw staleConversation();
          const task=this.store.getTask(choice.taskId);
          const target=this.bots.chatRevisionTarget?.(choice.taskId,report.id);
          const contact=task && collaborationContact(this.store,task,draft.sessionId);
          if (!task || !target || target.team || target.bot?.id!==id ||
              contact?.kind!=="bot" || contact.id!==id || contact.sessionId!==draft.sessionId) throw staleConversation();
          const job=this.conversationContext(owner,draft).jobs.find(job=>job.id===task.id);
          if (!job?.version || !job.pending && !job.delivered) throw staleConversation();
          const version=job.version;
          if (choice.kind==="recognize") {
            if (!job.delivered || version!==choice.resultVersion || !this.bots.recognizeDelivery) throw staleConversation();
            this.bots.recognizeDelivery(task.id,report.id,target.revision,()=>dialogue({
              kind:"progress",taskId:task.id,resultVersion:version,recognized:true,reply:`第 ${version} 版已认可。`}));
            return {taskId:task.id,repeated:false};
          }
          if (!this.bots.requestChatRevision) throw staleConversation();
          const body=choice.requirement??draft.text,images=choice.attachments??[];
          for (const text of choice.materials) this.bots.validateChatMaterials(this.project(owner,projectId),{text,attachments:images},target.model);
          this.bots.requestChatRevision(task.id,report.id,target.revision,body,images,()=>{
            dialogue({kind:"append",taskId:task.id,resultVersion:version,returned:true});
            this.recordAddition(id,task.id,body,draft.sessionId);
          });
          return {taskId:task.id,repeated:false};
        } else if (choice && choice.kind==="progress") dialogue(choice);
        else throw staleConversation();
        return {taskId:owner.taskId!,repeated:false};
      }
      if (action === "append") {
        if (!candidate || !choice || choice.kind!=="append" || choice.taskId!==candidate.taskId) throw new HostError("conflict", "原任务不能接收追加，请打开原卡核对。");
        const supplement=choice;
        if (candidate.reopenResultId) {
          const resultId=candidate.reopenResultId;
          if (!this.bots.reopenPersonalWork || choice.attachments?.length) throw staleConversation();
          const sent=await this.bots.reopenPersonalWork(id,draft.sessionId,choice.taskId,resultId,assignmentFingerprint([id,draft.operationId]),
            choice.requirement??draft.text,()=>{
              const saved=this.read(id);
              (saved.homeReceipts??=[]).push({kind:"append",taskId:choice.taskId,title:candidate.title,sessionId:draft.sessionId,
                operationId:draft.operationId,binding:homeBinding(draft),reopened:{resultId}});
              this.save(id,saved);
            });
          const fresh=this.read(id), previous=fresh.homeReceipts?.find(r=>r.operationId===draft.operationId);
          if (previous?.kind==="append" && previous.reopened) {
            previous.reopened.queued=sent.queued;
            this.save(id,fresh);
          }
          if (owner.homeSessionId!==draft.sessionId) this.recordAddition(id,choice.taskId,choice.requirement??draft.text,draft.sessionId);
          return {taskId:choice.taskId,repeated:false,state:sent.queued?"started":"delivered",status:sent.queued?"追加要求已排队":"已发给原任务负责人"};
        }
        const assignment = { operationId, workspaceId: projectId, title: candidate.title, text: supplement.requirement??draft.text, attachments: supplement.attachments??draft.attachments??[],readOnly:!supplement.changesAllowed };
        const preview = this.preview(id, assignment);
        const receipt=await this.dispatch(id, { ...assignment, revision: preview.revision, appendTo: candidate.taskId }, saved => {
          if (this.planHomeWork(id,draft).revision!==plan.revision) throw staleConversation();
          (saved.homeReceipts ??= []).push({ kind: "append", title: assignment.title, operationId: draft.operationId,
            binding: homeBinding(draft), sessionId: draft.sessionId, taskId: candidate.taskId,
            readOnly:!supplement.changesAllowed,requirement:supplement.requirement,attachments:supplement.attachments });
        },draft.sessionId);
        if (receipt.state==="started" || receipt.state==="delivered") {
          this.recordAddition(id,candidate.taskId,assignment.text,draft.sessionId);
          if (choice && !receipt.repeated) dialogue({kind:"append",taskId:candidate.taskId});
        }
        return receipt;
      }
      const recheck = (exclude?: Id) => {
        if (this.planHomeWork(id, draft, exclude).revision !== plan.revision)
          throw new HostError("conflict", "工作范围或同名任务已变化，请重新核对草稿。");
      };
      if (!plan.title || (action !== "execute" && action !== "lead")) throw new HostError("conflict", "工作内容已变化。");
      const work=choice && (choice.kind==="lead" || choice.kind==="execute") ? choice : undefined;
      const instruction=work?.trial ? trialInstruction(work.trial) : work?.localCommit ? "仅提交本人指定的本地改动，先核对分支、暂存区和范围。不得推送、改写历史或丢弃其他改动。完成后核对结果并提交交付。" :
        plan.execution?.readOnly ? "只执行本人要求的只读工作，不修改项目。需要画面时交付实际取得的截图。核对结果并提交交付。" :
        "只完成本人明确交办的工作。不得自行提交 Git、推送或发布。核对结果后提交正式交付，说明改动和验证情况。";
      const message=work ? workMessage(draft.text,[work.context??"",instruction],work.materials) : draft.text;
      if (message.length>20000) throw new HostError("bad_request","本次要求连同上文过长，请精简后发送。");
      if (action === "lead" && plan.execution?.useWorktree && !(await this.cb.projectHead(projectId))) throw new HostError("conflict", "项目没有可用的 Git 提交，无法创建独立工作树。请改用原项目目录。");
      const opening=draft.sessionId===NEW_BOT_CONVERSATION;
      if (opening && (!work || !plan.once || raw.confirm!==true)) throw staleConversation();
      recheck();
      const contactSessionId=opening ? (await this.bots.startCommissionChat(id,plan.title)).id : draft.sessionId;
      const token = plan.confirmation ? randomUUID() : this.read(id).homeGrants?.find(g =>
        g.workspaceId === projectId && g.kind === action && g.scope === initialScope)?.token;
      let source: SessionItem | undefined;
      const record = (taskId: Id) => {
        const bot = this.personalBot(id, draft.sessionId);
        const workspace = this.project(bot, projectId);
        const saved = this.read(id);
        if (action === "lead") {
          const created = this.store.getTask(taskId);
          if (created) {
            const origin=captureOrigin(this.store,contactSessionId,projectId,draft.text,work?.answerId);
            freezeBrief(this.store,created,origin,repairChecks(work?.contract,origin));
          }
        }
        if (plan.confirmation && !plan.once) {
          saved.homeGrants = (saved.homeGrants ?? []).filter(g => g.workspaceId !== projectId || g.kind !== action);
          saved.homeGrants.push({ workspaceId: projectId, kind: action, scope: homeScope(this.store, bot, workspace), token,
            readOnly: plan.execution?.readOnly, useWorktree: plan.execution?.useWorktree });
        }
        (saved.homeReceipts ??= []).push({ kind: action, grantToken: token, operationId: draft.operationId, binding: homeBinding(draft),
          ...(plan.once ? {onceScope:initialScope} : {}),
          taskId, sessionId: contactSessionId, ...(source ? { sourceItemId: source.id } : {}) });
        if (action === "lead") rememberContact(this.store, taskId, { kind: "bot", id, sessionId: contactSessionId });
        this.save(id, saved);
      };
      if (action === "execute") {
        const receipt=await this.start(id, { ...draft,sessionId:contactSessionId,text:message,attachments:work?.attachments, useWorktree: plan.execution?.useWorktree, operationId, title: plan.title, workspaceId: projectId }, undefined, () => recheck(), task => { recheck(task.id); record(task.id); },
          () => {
            const bot = this.personalBot(id, contactSessionId);
            const workspace = this.project(bot, projectId);
            if (homeScope(this.store, bot, workspace) !== initialScope ||
              !plan.once && !this.read(id).homeGrants?.some(g => g.kind === action && g.workspaceId === projectId && g.scope === initialScope && g.token === token))
              throw new HostError("read_only", "自动开工授权已撤销，请核对原任务。");
          },work ? {kind:"personal",readOnly:!!plan.execution?.readOnly,original:draft.text,contract:work.contract,answerId:work.answerId,contextIds:work.contextIds,localCommit:work.localCommit} : undefined);
        if (work && !work.localCommit && !plan.execution?.readOnly && !receipt.repeated && !receipt.startupFailed && receipt.state!=="unknown")
          this.bots.completion.watch(receipt.taskId,operationId,message);
        return opening ? {...receipt,contactSessionId} : receipt;
      }
      recheck();
      const receipt = appoint({ intent: "create", operationId, source: { kind: "manual" }, sourceUse: "new-goal",
        useWorktree: plan.execution?.useWorktree, readOnly: plan.execution?.readOnly,
        botId: id, workspaceId: projectId, topic: { topicTitle: plan.title }, title: plan.title,
        description: draft.text.slice(0, TASK_DESCRIPTION_MAX), firstMessage: message, firstMessageAttachments:work?.attachments, start: true }, result => {
        source = this.store.appendItem({ type: "notice", id: "bot-assignment:" + result.taskId, sessionId: contactSessionId,
          level: "info", message: draft.text, botContextIds:work?.contextIds, createdAt: date() });
        record(result.taskId);
        this.cb.notify(source);
      });
      if (work && !plan.execution?.readOnly) this.bots.completion.watch(receipt.taskId,operationId,message);
      return { taskId: receipt.taskId, repeated: false, state: "carded", status: "已建主控任务，正在安排启动。",...(opening?{contactSessionId}:{}) };
    });
  }

  recordAddition(botId: Id, taskId: Id, body: string, sessionId?: Id) {
    const original=this.store.getItem("bot-assignment:"+taskId);
    const bot=this.bots.bot(botId);
    if (original?.type!=="notice" || original.sessionId!==(sessionId??bot.homeSessionId) || personalChatContact(this.store,original.sessionId)?.id!==botId) return;
    const task=this.store.getTask(taskId);
    if (!task || task.archivedAt || task.remote) return;
    const contact=collaborationContact(this.store,task,original.sessionId);
    if (contact.kind!=="bot" || contact.id!==botId || contact.sessionId!==original.sessionId) return;
    const item=this.store.replaceItem({...original,latestAddition:text(body,320)});
    this.cb.workflow.publish({type:"item.updated",item});
  }

  /** The same task relationships as the personal work list, without loading every task and session per event. */
  hasCheckRole(botId: Id, task: Task) {
    if (task.holderBot?.id === botId || task.capabilityBots?.some(b => b.id === botId)) return true;
    const saved = this.read(botId);
    return saved.starts.some(s => s.taskId === task.id && s.workspaceId === task.workspaceId) ||
      saved.follows.some(f => f.taskId === task.id && f.workspaceId === task.workspaceId && f.state !== "stopped" && !f.invalid);
  }

  watchedTaskIds() {
    return [...new Set([...this.subscribed.values()].flatMap(ids => [...ids]))];
  }

  /** Focus reads explicitly requested notifications only. Delivery updates already have their own rows. */
  reminders(): BotReminder[] {
    if (!this.unreadReminders.size || !botsEnabled(this.store)) return [];
    const rows: BotReminder[] = [];
    const projects = new Map(this.store.listWorkspaces().map(w => [w.id, w]));
    for (const botId of this.unreadReminders) {
      let bot: Principal;
      try { bot = this.principal(botId); }
      catch (err) {
        if (!(err instanceof HostError && err.code === "not_found")) throw err;
        continue;
      }
      if (!bot.enabled || (bot.taskId && this.store.getTask(bot.taskId)?.archivedAt)) continue;
      for (const f of this.read(botId).follows) {
        if (f.state !== "notified" || f.seen || f.invalid || f.delivery) continue;
        const project = projects.get(f.workspaceId);
        if (!project || !botCanSeeProject(bot, project)) continue;
        const task = this.store.getTask(f.taskId);
        if (!task || task.remote || task.botId || task.archivedAt || task.workspaceId !== f.workspaceId ||
          task.topicId && this.store.getTopic(task.topicId)?.archivedAt) continue;
        rows.push({ id: f.id, when: f.when, taskId: task.id, workspaceId: project.id, botId });
      }
    }
    return rows;
  }

  followingCounts() {
    const counts: Record<Id, number> = {};
    for (const botId of this.subscribed.keys()) {
      const count = this.read(botId).follows.filter(f => f.state === "watching" && !f.delivery).length;
      if (count) counts[botId] = count;
    }
    return counts;
  }

  /** A private, read-only brief for the person. Query tasks in this Bot's scope only, never peers' private follow records. */
  brief(id: Id, workspaceId?: Id) {
    const bot = this.principal(id);
    const allowed = new Set(this.store.listWorkspaces().filter(w => (!workspaceId || w.id === workspaceId) && botCanSeeProject(bot, w)).map(w => w.id));
    const topics = new Set(this.store.listTopics().filter(t => !t.archivedAt).map(t => t.id));
    const tasks = this.store.listTasks().filter(t => !t.archivedAt && !t.remote && !t.botId && allowed.has(t.workspaceId) && (!t.topicId || topics.has(t.topicId)) &&
      t.holderBot);
    const review = new Set(tasks.filter(t => {
      if (t.managerTaskId || !hasFormalReview(t) || t.column !== "review") return false;
      const result = this.cb.latest(t.id);
      return result?.state === "submitted" && !checkingDelivery(result);
    }).map(t => t.id));
    const groups = teamWork(tasks, this.store.sessionsForTasks(tasks.map(t => t.id)), this.store.listDecisions({ state: "open" }), review);
    return Object.fromEntries(Object.entries(groups).map(([key, rows]) => [key, { count: rows.length, recent: rows.slice(0, 8) }]));
  }

  private addProgress(cards: BotWorkCard[], groups: Map<Id, Session[]>) {
    if (!cards.length) return;
    const byId = new Map(cards.map(c => [c.taskId, c]));
    const ids = JSON.stringify([...byId.keys()]);
    // Only the current holder's single execution session can supply a chat excerpt. Earlier turns and
    // partial streamed messages must not be mistaken for a result after a retry or interruption.
    const replies = cards.filter(c => !c.formalReview && c.executionSessionId && (c.activity === "review" || c.activity === "done"))
      .map(c => c.executionSessionId);
    if (replies.length) {
      const rows = this.store.db.prepare(`SELECT s.task_id AS id,
        (SELECT substr(json_extract(a.body,'$.markdown'),1,480) FROM items a WHERE a.session_id=s.id AND a.type='agent'
         AND a.seq>turn.seq AND json_valid(a.body) AND json_extract(a.body,'$.streaming')=0 ORDER BY a.seq DESC LIMIT 1) AS reply
        FROM json_each(?) target JOIN sessions s ON s.id=target.value JOIN tasks t ON t.id=s.task_id AND t.workspace_id=s.workspace_id
        JOIN items turn ON turn.rowid=(SELECT rowid FROM items WHERE session_id=s.id AND type='turn' ORDER BY seq DESC LIMIT 1)
        WHERE json_valid(turn.body) AND json_extract(turn.body,'$.state')='completed'`).all(JSON.stringify(replies)) as { id: Id; reply: string | null }[];
      for (const row of rows) if (row.reply) byId.get(row.id)!.replyPreview = text(row.reply, 220);
    }
    // Codex moves a stopped main session back to idle. Only the last turn distinguishes an interrupt from a reply.
    const sessions = cards.flatMap(c => {
      const active = groups.get(c.taskId) ?? [];
      return c.activity === "idle" ? active.slice(0, 1) : active.filter(s => s.status === "running");
    });
    if (sessions.length) {
      const turns = this.store.db.prepare(`SELECT s.task_id AS id, json_extract(i.body, '$.startedAt') AS at, json_extract(i.body, '$.state') AS state,
        (SELECT p.body FROM items p WHERE p.session_id = s.id AND p.seq > i.seq AND json_valid(p.body)
          AND ((p.type = 'tool' AND json_extract(p.body, '$.name') = 'update_plan') OR
            (p.type = 'agent' AND substr(ltrim(json_extract(p.body, '$.markdown')), 1, 11) = '\`\`\`amo-plan'))
          ORDER BY p.seq DESC LIMIT 1) AS plan
        FROM json_each(?) t JOIN sessions s ON s.id = t.value JOIN items i ON i.rowid =
        (SELECT rowid FROM items WHERE session_id = t.value AND type = 'turn' ORDER BY seq DESC LIMIT 1)
        WHERE json_valid(i.body)`).all(JSON.stringify(sessions.map(s => s.id))) as { id: Id; at: string; state: string; plan: string | null }[];
      for (const t of turns) {
        const c = byId.get(t.id)!;
        if (c.activity === "running" && t.state === "running" && t.at && (!c.runningSince || t.at < c.runningSince)) c.runningSince = t.at;
        if (c.activity === "idle" && (t.state === "interrupted" || t.state === "failed")) {
          c.activity = "error";
          c.status = t.state === "failed" ? "执行失败" : "已中断";
        }
        if (t.plan && (groups.get(t.id) ?? []).filter(s => s.status === "running").length <= 1) {
          const plan = readExecutionPlan(JSON.parse(t.plan) as SessionItem);
          if (plan?.steps.length) {
            const current = t.state === "running" && plan.steps.find(step => step.status === "in-progress");
            c.plan = { completed: plan.completed, total: plan.steps.length, ...(current ? { current: text(current.title, 140) } : {}) };
          }
        }
      }
    }
    const notes = this.store.db.prepare(`SELECT n.task_id AS id, n.created_at AS at, substr(json_extract(n.body, '$.text'), 1, 220) AS note
      FROM json_each(?) t JOIN task_notes n ON n.rowid = (SELECT rowid FROM task_notes WHERE task_id = t.value ORDER BY created_at DESC, rowid DESC LIMIT 1)
      WHERE json_valid(n.body)`).all(ids) as { id: Id; at: string; note: string }[];
    for (const n of notes) {
      const card = byId.get(n.id)!;
      card.latestNote = { text: text(n.note, 220), createdAt: n.at };
      if (n.at > card.updatedAt) card.updatedAt = n.at;
    }
    const steps = this.store.db.prepare(`SELECT task_id AS id, json_extract(body, '$.done') AS done, substr(json_extract(body, '$.text'), 1, 160) AS title,
      json_extract(body, '$.doneAt') AS at FROM checklist_items WHERE task_id IN (SELECT value FROM json_each(?)) AND json_valid(body) ORDER BY task_id, position`)
      .all(ids) as { id: Id; done: number; title: string; at: string | null }[];
    for (const step of steps) {
      const card = byId.get(step.id)!;
      const checklist = card.checklist ??= { completed: 0, total: 0 };
      checklist.total++;
      if (step.done) checklist.completed++;
      else checklist.next ??= text(step.title, 160);
      if (step.at && step.at > card.updatedAt) card.updatedAt = step.at;
    }
    for (const card of cards) {
      if (card.activity === "idle" && card.status === "未启动" && (card.latestNote || card.checklist?.completed)) card.status = "暂无运行会话";
    }
    for (const d of this.store.listDecisions({ state: "open" })) {
      const card = d.taskId ? byId.get(d.taskId) : undefined;
      if (!card || !groups.get(card.taskId)?.some(s => s.id === d.sessionId)) continue;
      const recipient = d.routedToTaskId ? "lead" : d.audience === "plane-requester" ? "requester" : "person";
      if (card.decision?.recipient === "person") continue;
      card.decision = { id: d.id, question: text(d.question, 160), recipient };
      if (card.activity !== "paused") {
        card.activity = "waiting";
        delete card.runningSince;
        card.status = recipient === "person" ? "等你决定" : recipient === "lead" ? "等主控决定" : "等发起人";
      }
      if (d.createdAt > card.updatedAt) card.updatedAt = d.createdAt;
    }
  }

  /** The sidebar and work list show the same pending state as the original chat, even when a child is asking.
   * Resolve once for the batch. No command or question text is copied into another Bot's work data. */
  private pendingWork(tasks: Task[], shown: ReadonlySet<Id>) {
    const pending = new Map<Id, Set<Id>>();
    if (!shown.size) return pending;
    const forest = responsibilityForest(tasks);
    const ids = [...forest.byId.values()].filter(t => !t.archivedAt && !t.holderSwitch && !forest.invalid.has(t.id) &&
      shown.has(forest.roots.get(t.id)!)).map(t => t.id);
    if (!ids.length) return pending;
    const sessions = this.store.sessionsForTasks(ids).filter(s => s.taskId && s.workspaceId === forest.byId.get(s.taskId)?.workspaceId);
    const requests = pendingRequests(this.store, sessions, []);
    for (const session of sessions) {
      if (!session.taskId || !requests.has(session.id)) continue;
      const root = forest.roots.get(session.taskId)!;
      const sources = pending.get(root) ?? new Set<Id>();
      sources.add(session.taskId);
      pending.set(root, sources);
    }
    return pending;
  }

  private showPending(cards: BotWorkCard[], pending: Map<Id, Set<Id>>, visible: Map<Id, Task>) {
    for (const card of cards) {
      if (card.activity === "paused" || card.column === "done" || card.decision?.recipient === "person") continue;
      const sources = pending.get(card.taskId);
      if (!sources || ![...sources].some(id => visible.has(id))) continue;
      card.activity = "waiting";
      card.status = "等你处理";
      delete card.runningSince;
    }
  }

  /** A person's group card uses the same progress rules, without exposing private follow or commission data. */
  groupCards(roots: Task[], tasks: Task[], projects: Map<Id, string>): BotWorkCard[] {
    const groups = this.sessionGroups(roots.map(t => t.id));
    const visible = new Map(tasks.filter(t => !t.archivedAt && !t.remote && !t.botId && projects.has(t.workspaceId)).map(t => [t.id, t]));
    const cards = roots.map(t => this.card(null, t, projects.get(t.workspaceId)!, { starts: [], follows: [] }, tasks, visible, groups.get(t.id) ?? []));
    this.addProgress(cards, groups);
    this.showPending(cards, this.pendingWork(tasks, new Set(roots.map(t => t.id))), visible);
    for (const card of cards) {
      if (card.activity !== "running") continue;
      const running = groups.get(card.taskId)?.filter(s => s.status === "running");
      if (running?.length === 1) card.live = workActivitySnapshot(this.store, running[0]!);
    }
    return cards;
  }

  private card(bot: Principal | null, task: Task, project: string, data: Saved, tasks: Task[], visible: Map<Id, Task>, sessions: Session[], topic?: string): BotWorkCard {
    const manager = task.managerTaskId && visible.get(task.managerTaskId);
    const origin = data.starts.find(r => r.taskId === task.id && r.workspaceId === task.workspaceId);
    const homeLead = task.lead && data.homeReceipts?.find(r => r.taskId === task.id && r.kind === "lead");
    const manualLead = task.lead && data.manualLeads?.find(r => r.taskId === task.id && r.workspaceId === task.workspaceId);
    const watch = data.follows.find(f => f.taskId === task.id && f.workspaceId === task.workspaceId && f.state !== "stopped");
    const roles: BotWorkRole[] = [];
    if (bot && task.holderBot?.id === bot.id) roles.push(task.lead ? "lead" : "execute");
    if (bot && !roles.length && task.capabilityBots?.some(member => member.id === bot.id)) roles.push("member");
    if (watch && (!roles.length || !watch.delivery && !roles.includes("execute"))) roles.push("follow");
    const latest = hasFormalReview(task) ? this.cb.latest(task.id) : undefined;
    const result = latest && (latest.managerTaskId ?? null) === (task.managerTaskId ?? null) ? latest : undefined;
    const term = task.lead && new BotLeadStore(this.store).currentTerm(task.id);
    let state = workActivity(task, sessions, result, !!result && result.state === "accepted" && this.cb.accepted(task, result, tasks), !!term && term.runState === "paused");
    // A commission that has not reached its session yet is shown as its own state, never as a silent idle card (2026-12-20, task 01.1).
    const commission: BotWorkCommission | undefined = origin ? {
      operationId: origin.operationId, state: this.stateOf(origin).state, createdAt: origin.createdAt ?? task.createdAt,
      ...(!origin.text ? { missingOriginal: true, error: "旧卡未保存完整委托，请打开任务核对历史。" } : origin.error ? { error: origin.error } : {}),
      ...(origin.attachments?.length ? { imageCount: origin.attachments.length } : {}),
      ...(origin.deliveredAt ? { deliveredAt: origin.deliveredAt } : {}),
    } : undefined;
    if (commission && origin && !origin.failedAt && !origin.deliveredAt && origin.text &&
        commission.state!=="delivered" && sessions.length<=1 && sessions.every(s=>s.status==="idle" || s.status==="running")) {
      const until=Date.parse(origin.createdAt)+15000;
      if (until>Date.now()) commission.startingUntil=new Date(until).toISOString();
    }
    if (commission && commission.state !== "delivered" && (state.activity === "idle" || state.activity === "pending")) {
      state = commission.startingUntil ? {activity:"pending",status:"正在启动"} : commission.state === "failed" || commission.state === "unknown"
        ? { activity: "error", status: commission.state === "failed" ? "启动失败" : "状态待核对" }
        : { activity: "pending", status: commission.state === "carded" ? "已建卡 · 未启动" : "已启动 · 等待送达" };
    }
    if (term && (state.activity === "waiting" && state.status === "等待进展" || state.activity === "idle" || state.activity === "pending")) {
      if (term.runState === "failed" || term.runState === "needs-reconciliation") { state.activity = "error"; state.status = "主控需要处理"; }
      else if (term.runState === "pending" || term.runState === "starting") { state.activity = "pending"; state.status = "主控启动中"; }
      else if (term.runState === "running") { state.activity = "running"; state.status = "带队中"; }
    }
    const direct = task.lead ? [...visible.values()].filter(t => t.managerTaskId === task.id) : [];
    if (bot && term && term.runState === "idle" && !direct.length && state.status === "等待进展"
        && sessions.some(s => s.id === term.sessionId && s.status === "idle")) {
      state = { activity: "idle", status: "待继续" };
    }
    const accepted = direct.filter(child => {
      const last = this.cb.latest(child.id);
      return last?.state === "accepted" && this.cb.accepted(child, last, tasks);
    }).length;
    const source = origin?.sourceTaskId && visible.get(origin.sourceTaskId);
    const basis = source && this.cb.latest(source.id);
    const prerequisite = source && source.workspaceId === task.workspaceId && origin?.resultId ? {
      taskId: source.id, title: source.title, resultId: origin.resultId,
      current: !!basis && basis.id === origin.resultId && basis.state === "accepted" && this.cb.accepted(source, basis, tasks),
    } : undefined;
    const executions = bot && independentBotWork(task) && task.holderBot?.id === bot.id && !task.holderSwitch
      ? sessions.filter(s => s.kind === "main" && !s.parentId && s.writer === "workbench") : [];
    return { taskId: task.id, title: task.title, workspaceId: task.workspaceId, project, roles, column: task.column,
      ...(executions.length === 1 ? { executionSessionId: executions[0]!.id } : {}),
      ...(state.activity === "accepted" && result ? { acceptedAt: result.userReview?.reviewedAt ?? result.updatedAt } : {}),
      formalReview: hasFormalReview(task), leadTaskId: rootFor(task, visible),
      ...(prerequisite ? { prerequisite } : {}),
      updatedAt: [task.updatedAt, sessions[0]?.updatedAt ?? "", result?.updatedAt ?? ""].sort().at(-1)!, ...state,
      ...(task.topicId && topic ? { topic, topicId: task.topicId } : {}),
      ...(manager ? { managerTaskId: manager.id, manager: manager.holderBot?.name ?? manager.title } : {}),
      ...(task.holderBot ? { owner: task.holderBot.name, ownerId: task.holderBot.id } : {}),
      ...(direct.length ? { progress: { accepted, total: direct.length } } : {}),
      ...(result && result.state !== "manual" && (state.activity === "accepted" || state.activity === "returned" || result.state === "delivered" || result.state === "submitted" && (state.activity === "review" || checkingDelivery(result))) ?
        { evidence: { id: result.id, state: result.state, summary: text(result.summary, 220), verification: text(result.verification, 220) } } : {}),
      ...(origin ? { origin: origin.autonomous ? "autonomous" : "assigned", sourceSessionId: origin.sessionId, sourceItemId: origin.sourceItemId }
        : homeLead && homeLead.kind === "lead" ? { origin: "lead", sourceSessionId: homeLead.sessionId, sourceItemId: homeLead.sourceItemId }
        : manualLead ? { origin: "lead", sourceSessionId: manualLead.sessionId, sourceItemId: manualLead.sourceItemId }
        : task.holderSource === "intake" || task.holderSource === "lead" ? { origin: task.holderSource } : {}),
      ...(commission ? { commission } : {}),
      ...(watch ? { follow: { ...publicFollow(watch),
        ...(watch.continuedTaskId && visible.get(watch.continuedTaskId)?.workspaceId !== task.workspaceId ? { continuedTaskId: undefined } : {}) } } : {}) };
  }

  private sessionGroups(ids: Id[]) {
    const groups = new Map<Id, Session[]>();
    for (const session of this.store.sessionsForTasks(ids)) {
      if (!session.taskId || !activeWorkSession(session)) continue;
      const group = groups.get(session.taskId) ?? [];
      group.push(session);
      groups.set(session.taskId, group);
    }
    return groups;
  }

  // Read the directory in one batch. Only the holder/participant or an explicit follow can surface a task.
  directory(ids: Id[]): Record<Id, BotWorkBrief[]> {
    if (!ids.length) return {};
    const tasks = this.store.listTasks();
    const projects = this.store.listWorkspaces();
    const topics = new Set(this.store.listTopics().filter(t => !t.archivedAt).map(t => t.id));
    const local = tasks.filter(t => !t.archivedAt && !t.botId && !t.remote && (!t.topicId || topics.has(t.topicId)));
    const participants = new Map<Id, Id[]>();
    for (const t of local) {
      const members = new Set(t.capabilityBots?.map(b => b.id));
      if (t.holderBot) members.add(t.holderBot.id);
      for (const id of members) {
        const list = participants.get(id) ?? [];
        list.push(t.id);
        participants.set(id, list);
      }
    }
    const indices = ids.flatMap(id => {
      try {
        const bot = this.principal(id);
        const saved = this.read(id);
        const names = new Map(projects.filter(w => botCanSeeProject(bot, w)).map(w => [w.id, w.name]));
        const related = new Set(participants.get(id));
        for (const f of saved.follows) if (f.state === "watching" || f.state === "notified" && !f.seen) related.add(f.taskId);
        return related.size ? [{ bot, saved, names, related }] : [];
      } catch (err) { this.cb.log(`Cannot read Bot directory entry ${id}: ${String(err)}`); return []; }
    });
    const relevant = new Set(indices.flatMap(i => [...i.related]));
    const groups = this.sessionGroups([...relevant]);
    const unique = new Map<Id, BotWorkCard>();
    const rows = indices.map(({ bot, names, saved, related }) => {
      const visible = new Map(local.filter(t => names.has(t.workspaceId)).map(t => [t.id, t]));
      const cards: BotWorkCard[] = [];
      for (const id of related) {
        const t = visible.get(id);
        if (!t) continue;
        const card = this.card(bot, t, names.get(t.workspaceId)!, saved, tasks, visible, groups.get(id) ?? []);
        if (!card.roles.length) continue;
        unique.set(id, card);
        cards.push(card);
      }
      return { bot, cards, visible };
    });
    this.addProgress([...unique.values()], groups);
    const pending = this.pendingWork(local, relevant);
    const now = Date.now();
    return Object.fromEntries(rows.map(({ bot, cards, visible }) => {
      const list = cards.map(c => {
        // Child visibility depends on this particular employee's scope. Only share facts of the same task.
        const row = { ...unique.get(c.taskId)! };
        this.showPending([row], pending, visible);
        const { taskId, title, project, activity, status, updatedAt, runningSince, acceptedAt, checklist, decision, latestNote } = row;
        const days = Math.floor((now - Date.parse(updatedAt)) / 86_400_000);
        const stale = ownsBotWork(c) && (activity === "idle" || activity === "waiting" || activity === "pending") && days >= (bot.preferences?.inactiveDays ?? DEFAULT_BOT_PREFERENCES.inactiveDays);
        return { taskId, title, project, activity, status, updatedAt, runningSince, acceptedAt, progress: c.progress, checklist, roles: c.roles, origin: c.origin,
          plan: unique.get(c.taskId)!.plan, unread: c.follow?.state === "notified" && !c.follow.seen, inactiveDays: stale ? days : undefined,
          ...(c.follow?.state === "watching" && !c.follow.delivery ? { hasReminder: true as const } : {}),
          issue: decision?.question ?? latestNote?.text.slice(0, 90) };
      });
      return [bot.id, list];
    }));
  }

  private chatAnswer(bot:Principal,task:Task,card:BotWorkCard,history:Saved,sessions:Session[]) {
    if (!card.sourceSessionId || card.evidence || card.decision || card.activity==="running" || card.activity==="error" || !card.formalReview) return;
    const current=this.commissionAnswer(bot,task,card.sourceSessionId,history,sessions);
    if (current) return {text:displayAnswer(current.answer),sessionId:current.main.id,cwd:current.main.cwd??undefined};
  }

  private commissionAnswer(bot:Principal,task:Task,sourceSessionId:Id,history:Saved,sessions:Session[]) {
    if (!hasFormalReview(task) || task.managerTaskId || task.holderSwitch || task.holderBot?.id!==bot.id || task.column!=="doing") return;
    const contact=collaborationContact(this.store,task,sourceSessionId);
    if (contact.kind!=="bot" || contact.id!==bot.id || contact.sessionId!==sourceSessionId) return;
    const [main,other]=sessions.filter(s=>s.kind==="main" && !s.parentId && s.writer==="workbench" && !s.holderRetired);
    if (!main || other || main.workspaceId!==task.workspaceId || main.taskId!==task.id) return;
    const receipt=history.homeReceipts?.find(r=>r.kind!=="append" && r.taskId===task.id && r.sessionId===contact.sessionId);
    if (!receipt) return;
    const operation=this.homeOperation(bot.id,receipt.operationId);
    const start=history.starts.find(r=>r.operationId===operation && r.taskId===task.id);
    const leadInput=task.lead ? new BotLeadStore(this.store).operation(operation)?.delivery?.messageId : undefined;
    const answer=commissionReply(this.store,main.id,(item,index)=>{
      if (!index) return task.lead ? item.id===leadInput : !!start && splitRoleUpdate(item.text).text===start.text;
      const follow=item.responsibilityFollowUp;
      return follow?.kind==="bot" && follow.id===bot.id && follow.rootId===task.id && !!history.homeReceipts?.some(r=>
        r.kind==="append" && r.taskId===task.id && r.sessionId===contact.sessionId && follow.operationId===assignmentFingerprint([bot.id,r.operationId]));
    });
    if (answer) return {answer,main};
  }

  board(id: Id, options: { search?: string; workspaceId?: string; taskId?: string; offset?: number; onlyWatches?: boolean; versioned?: boolean;conversationReplies?:boolean } = {}): BotWorkBoard & { revision?: string } {
    const bot = this.principal(id);
    const saved = this.read(id);
    const projects = this.store.listWorkspaces().filter(w => botCanSeeProject(bot, w)).map(w => ({
      id: w.id, name: w.name, ...(w.description ? { description: text(w.description, 140) } : {}) }));
    const names = new Map(projects.map(p => [p.id, p.name]));
    const tasks = this.store.listTasks();
    const allTopics = this.store.listTopics().filter(topic => !topic.archivedAt);
    const titles = new Map(allTopics.map(t => [t.id, t.title]));
    const visible = new Map(tasks.filter(t => !t.archivedAt && !t.remote && !t.botId && names.has(t.workspaceId) && (!t.topicId || titles.has(t.topicId))).map(t => [t.id, t]));
    const workspaces = new Map(allTopics.map(t => [t.id, new Set(t.workspaceIds.filter(w => names.has(w)))]));
    for (const t of visible.values()) if (t.topicId) workspaces.get(t.topicId)?.add(t.workspaceId);
    const topics = allTopics.flatMap(t => {
      const ids = [...workspaces.get(t.id)!];
      return ids.length ? [{ id: t.id, title: t.title, workspaceIds: ids }] : [];
    });
    const related = new Set(saved.follows.filter(f => f.state !== "stopped" && (!options.onlyWatches || f.state === "watching" || f.delivery) &&
      visible.get(f.taskId)?.workspaceId === f.workspaceId).map(f => f.taskId));
    const unavailable = saved.follows.filter(f => (f.state === "watching" || f.invalid && !f.seen) && !related.has(f.taskId)).map(f => ({
      id: f.id, reason: f.invalid ? "原任务或工作范围已变化，提醒已失效。" : "原任务暂不可见，提醒仍在等待。可在这里移除。"
    }));
    if (!options.onlyWatches) {
      for (const t of visible.values()) if (t.holderBot?.id === id || t.capabilityBots?.some(b => b.id === id)) related.add(t.id);
      for (const start of saved.starts) if (visible.get(start.taskId)?.workspaceId === start.workspaceId) related.add(start.taskId);
    }
    const query = normal(options.search ?? "");
    const tokens = (options.search ?? "").split(/\s+/u).map(normal).filter(Boolean);
    const offset = options.offset ?? 0;
    const matches = [...visible.values()].filter(t => {
      if (options.workspaceId && options.workspaceId !== t.workspaceId) return false;
      if (options.taskId) return t.id === options.taskId;
      if (options.search === undefined && !options.workspaceId) return related.has(t.id);
      const fields = [t.title, t.id, names.get(t.workspaceId), t.topicId && titles.get(t.topicId), t.holderBot?.name];
      return !query || fields.some(field => field && normal(field).includes(query)) ||
        tokens.length > 1 && tokens.every(term => fields.some(field => field && normal(field).includes(term)));
    }).sort((a,b) => Number(!!query && normal(b.title) === query) - Number(!!query && normal(a.title) === query) || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    const searching = options.search !== undefined || !!options.workspaceId;
    const page = searching ? matches.slice(offset, offset + 40) : matches;
    const groups = this.sessionGroups(page.map(t => t.id));
    const cards = page.map(t => this.card(bot, t, names.get(t.workspaceId)!, saved, tasks, visible, groups.get(t.id) ?? [], t.topicId ? titles.get(t.topicId) : undefined));
    this.addProgress(cards, groups);
    this.showPending(cards, this.pendingWork(tasks, new Set(page.map(t => t.id))), visible);
    if (options.conversationReplies && !searching)
      for (const card of cards) card.conversationReply=this.chatAnswer(bot,visible.get(card.taskId)!,card,saved,groups.get(card.taskId)??[]);
    const now = Date.now();
    for (const card of cards) {
      // Explicit lookups still report age. Only an owner gets inactivity warnings on their own board.
      if (!options.taskId && !searching && !ownsBotWork(card)) continue;
      if (card.activity !== "idle" && card.activity !== "waiting" && card.activity !== "pending") continue;
      const days = Math.floor((now - Date.parse(card.updatedAt)) / 86_400_000);
      if (days >= (bot.preferences?.inactiveDays ?? DEFAULT_BOT_PREFERENCES.inactiveDays)) card.inactiveDays = days;
    }
    if (!searching) cards.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const assigned = cards.filter(ownsBotWork);
    // Search is sorted before slicing. The home view reorders by live activity and has separate ownership/reminder filters.
    const revision = options.versioned && !options.taskId ? createHash("sha256").update(JSON.stringify([
      id, options.workspaceId, options.search, projects, topics, searching ? matches.map(t=>[t.id,t.updatedAt]) :
        cards.map(c=>[c.taskId,c.updatedAt,ownsBotWork(c),c.follow?.id,c.follow?.state,!!c.follow?.delivery]),
    ])).digest("hex") : undefined;
    return { projects, topics, cards, unavailable, ...(revision ? { revision } : {}), load: { running: assigned.filter(c => c.activity === "running").length,
      waiting: assigned.filter(c => c.activity === "waiting" || c.activity === "review").length, pending: assigned.filter(c => c.activity === "pending").length },
      ...(searching && matches.length > offset + cards.length ? { nextOffset: offset + cards.length } : {}) };
  }

  follow(id: Id, raw: Record<string, unknown>, sourceItemId?: Id): BotFollow {
    const bot = this.principal(id);
    this.assertActive(bot);
    const taskId = boundedText(raw.taskId, "任务编号", 200);
    if (typeof raw.when !== "string" || !Object.hasOwn(BOT_FOLLOW_WHEN, raw.when)) throw new HostError("bad_request", "请选择跟进条件。");
    const when = raw.when as BotFollow["when"];
    const sessionId = raw.sessionId ? boundedText(raw.sessionId, "来源聊天", 200) : bot.homeSessionId ?? undefined;
    if (sessionId && (!bot.taskId || this.store.getSession(sessionId)?.taskId !== bot.taskId)) throw new HostError("read_only", "请使用自己的聊天。");
    const card = this.board(id, { taskId }).cards[0];
    if (!card) throw missing();
    if (when === "accepted" && !card.formalReview) throw new HostError("bad_request", "普通任务没有正式验收，请选择待审阅或移到完成时通知。");
    if (raw.readOnly!==undefined && typeof raw.readOnly!=="boolean") throw new HostError("bad_request","请核对后续工作的只读权限。");
    const {useWorktree}=worktreeChoice(raw);
    const readOnly=raw.readOnly===true;
    const after = raw.afterAcceptance === undefined ? undefined : boundedText(raw.afterAcceptance, "验收后工作", 4000);
    if (after && (when !== "accepted" || sourceItemId || bot.preferences?.autonomousWork === false)) throw new HostError("read_only", "请由本人开启自主工作，指定验收通过后要执行的独立任务。");
    const item = raw.itemId === undefined ? undefined : this.bots.items.list(id).find(i => i.id === raw.itemId || i.number === raw.itemId);
    if (raw.itemId !== undefined && (!item || botItemClosed(item.status) || item.status === "needs_you")) throw new HostError("bad_request", "请关联机器人未结束且无需你决定的事项。");
    const saved = this.read(id);
    const existing = saved.follows.find(f => f.taskId === taskId && f.workspaceId === card.workspaceId);
    if (existing && existing.state !== "stopped") {
      if (existing.when === when && (!after || existing.afterAcceptance===after && !!existing.readOnly===readOnly && existing.useWorktree===useWorktree) && (!item || existing.itemId === item.id) &&
          (existing.state === "watching" || sourceItemId && existing.sourceItemId === sourceItemId || existing.baseline === stamp(card) && when !== "change")) return publicFollow(existing);
      if (existing.state === "watching") throw new HostError("conflict", "已在跟进这张卡。要换条件，请先停止原跟进。");
    }
    if (sourceItemId && existing?.state === "stopped" && existing.sourceItemId === sourceItemId)
      throw new HostError("conflict", "这次跟进已停止，请等用户重新交代。");
    if (item && saved.follows.some(f => f.itemId === item.id && f.state === "watching")) throw new HostError("conflict", "这个事项已有跟进任务。");
    if (saved.follows.filter(f => f.state === "watching").length >= 50) throw new HostError("conflict", "已有 50 项跟进，请先结束部分工作。");
    const follow: Follow = { id: randomUUID(), taskId, workspaceId: card.workspaceId, when, state: "watching", baseline: stamp(card), createdAt: date(),
      ...(sessionId ? { sessionId } : {}), ...(sourceItemId ? { sourceItemId } : {}), ...(item ? { itemId: item.id } : {}),
      ...(after ? { afterAcceptance: after, readOnly, useWorktree, grant: grant(bot, this.project(bot, card.workspaceId).path) } : {}) };
    if (after && reached(follow, card)) throw new HostError("conflict", "此任务已经通过，请直接交办下一项工作。");
    saved.follows = [follow, ...saved.follows.filter(f => f.taskId !== taskId)];
    this.save(id, saved);
    this.schedule(id);
    return publicFollow(follow);
  }

  action(id: Id, followId: Id, action: unknown): BotFollow {
    const saved = this.read(id);
    const follow = saved.follows.find(f => f.id === followId);
    if (!follow) throw missing();
    if (action === "stop") {
      if (follow.state === "notified" && !follow.invalid) throw new HostError("conflict", "已通知，原跟进已结束。");
      follow.state = "stopped";
      delete follow.afterAcceptance;
      delete follow.grant;
      delete follow.invalid;
    } else if (action === "seen" && follow.state === "notified") follow.seen = true;
    else throw new HostError("bad_request", "此跟进已更改，请刷新。");
    this.save(id, saved);
    return publicFollow(follow);
  }

  original(id: Id, taskId: Id) {
    const bot = this.principal(id);
    this.assertActive(bot);
    const task = this.store.getTask(taskId);
    const start = this.read(id).starts.find(s => s.taskId === taskId);
    if (!task || task.archivedAt || !start?.text || task.workspaceId !== start.workspaceId || (task.topicId ?? undefined) !== start.topicId ||
      task.holderBot?.id !== id || task.holderSwitch || task.topicId && this.store.getTopic(task.topicId)?.archivedAt) throw missing();
    this.project(bot, task.workspaceId);
    const attachments = start.attachments ?? [];
    const missingImages = attachments.flatMap((image, i) => this.cb.imageAvailable(image) ? [] : [i]);
    return { text: start.text, attachments, ...(missingImages.length ? { missingImages } : {}) };
  }

  private candidate(bot: StudioBot, task: Task, data: BotAssignment): BotAssignmentCandidate {
    const card = this.board(bot.id, { taskId: task.id }).cards[0];
    if (!card) throw missing();
    const prior = this.read(bot.id).starts.find(s => s.taskId === task.id && s.workspaceId === data.workspaceId);
    const image = prior?.attachments?.[0];
    const row: BotAssignmentCandidate = {
      taskId: task.id, project: card.project, topic: card.topic, owner: card.owner,
      updatedAt: card.updatedAt, status: card.decision?.question ?? card.plan?.current ?? card.latestNote?.text ?? card.status,
      ...(image && task.holderBot?.id === bot.id && !task.holderSwitch && this.cb.imageAvailable(image) ? { thumbnail: image } : {}),
      ...this.appendTarget(bot, task, data, prior),
    };
    return row;
  }

  // Home-chat typing previews need eligibility only. Avoid building the entire work board per candidate.
  private appendTarget(bot: StudioBot, task: Task, data: BotAssignment,
    prior = this.read(bot.id).starts.find(s => s.taskId === task.id && s.workspaceId === data.workspaceId)): Pick<BotAssignmentCandidate, "target" | "reason"> {
    const blocked = (row: Task) => {
      const latest = this.cb.latest(row.id);
      return row.column === "done" || !!latest && !latest.withdrawn && !latest.reopened && latest.state !== "returned";
    };
    if (blocked(task)) return { reason: task.column === "done" ? "任务已完成，请打开原任务确认重开。" : "已有正式交付，请先查看交付或退回修改。" };
    if (task.holderSwitch || task.holderBot?.id !== bot.id || prior && this.stateOf(prior).state !== "delivered")
      return { reason: "请先核对原卡负责人和送达情况。" };
    // A managed card always routes to its current manager. Never send directly to the worker.
    const owner = task.managerTaskId ? this.store.getTask(task.managerTaskId) : task;
    if (!owner || owner.archivedAt || owner.remote || owner.holderSwitch || owner.workspaceId !== task.workspaceId ||
        task.managerTaskId && !owner.lead || !owner.lead && !independentBotWork(owner) || blocked(owner) ||
        owner.topicId && this.store.getTopic(owner.topicId)?.archivedAt)
      return { reason: "当前管理关系无法直接追加，请打开原卡核对。" };
    const term = new BotLeadStore(this.store).currentTerm(owner.id);
    if (term && (term.state !== "active" || term.runState === "paused")) return { reason: "主控已暂停或换任，请核对原卡。" };
    const mains = this.store.listSessions({ taskId: owner.id }).filter(s => activeWorkSession(s) && !s.parentId && s.kind === "main" &&
      s.writer === "workbench" && (!term || s.id === term.sessionId));
    const session = mains.length === 1 ? mains[0] : undefined;
    if (!session || session.workspaceId !== task.workspaceId || !["running", "idle", "completed"].includes(session.status))
      return { reason: "无法唯一确定可用会话，请打开原卡选择。" };
    if (data.readOnly && !isTaskEffectivelyReadOnly(this.store,owner.id) && (owner.lead || sessionExecutionMode(session.options)!=="read-only"))
      return {reason:"原工作允许写入。要保留本次只读限制，请选择只读任务或单独开工。"};
    try {
      if (owner.holderBot) {
        const receiver = this.principal(owner.holderBot.id);
        this.assertActive(receiver);
        this.project(receiver, task.workspaceId);
      }
      validateMaterials(this.project(bot, task.workspaceId), data, this.cb.profile(session.profileId), session.options.model, this.cb.imageAvailable);
    } catch { return { reason: "目标会话没有权限或无法接收这些材料。" }; }
    const revision = assignmentFingerprint([task.id, task.title, task.topicId, task.holderBot, task.holderGeneration, task.managerTaskId,
      owner.holderBot, owner.holderGeneration, owner.id, owner.topicId, term?.termId, term?.generation, session.id, session.profileId, session.options]);
    return { target: { taskId: owner.id, sessionId: session.id, revision,
      label: owner.lead ? "主控 · " + (owner.holderBot?.name ?? owner.title) : "原会话 · " + (session.title || task.title) } };
  }

  preview(id: Id, raw: Record<string, unknown>): BotAssignmentPreview {
    const data = assignmentData(raw);
    const bot = this.bots.bot(id);
    this.assertActive(bot);
    const workspace = this.project(bot, data.workspaceId);
    const saved = this.read(id);
    const previous = saved.starts.find(s => s.operationId === data.operationId);
    const supplement = saved.supplements?.find(s => s.operationId === data.operationId);
    if (previous || supplement) {
      const task = this.store.getTask((previous ?? supplement)!.taskId);
      if (!task || task.archivedAt || task.remote || task.workspaceId !== workspace.id || task.topicId && this.store.getTopic(task.topicId)?.archivedAt) throw missing();
      if (previous && (!!previous.readOnly!==!!data.readOnly || !!previous.worktreeCommit !== !!data.useWorktree || previous.testScope !== data.testScope || previous.text !== data.text || previous.title !== data.title || previous.topicId !== data.topicId ||
        JSON.stringify(previous.attachments ?? []) !== JSON.stringify(data.attachments)) || supplement && supplement.fingerprint !== assignmentFingerprint(data))
        throw new HostError("conflict", "操作编号已用于其他要求，请核对原卡。");
      const original = previous && this.stateOf(previous);
      let state = original?.state ?? supplement!.state;
      if (supplement && state !== "delivered") {
        const newest = this.store.findItems(supplement.destination, "user", {}, { newest: true, limit: 1 })[0];
        if (newest?.type === "user" && newest.id !== supplement.previousInput && !newest.delivery && !newest.queueCancelled &&
          splitRoleUpdate(newest.text).text === data.text && JSON.stringify(newest.images?.map(i => i.id) ?? []) === JSON.stringify(data.attachments)) state = "delivered";
      }
      return { candidates: [], revision: "", receipt: { taskId: task.id, repeated: true, state, status: original?.status } };
    }
    this.checkTopic(data);
    const profile = this.cb.profile(bot.profileId);
    const files = validateMaterials(workspace, data, profile, bot.model, this.cb.imageAvailable);
    const channelNotice = data.attachments.length && ["antigravity", "dsh", "pi"].includes(profile.runtime)
      ? "此渠道在启动会话时确认图片能力。无法送达时请核对原卡。" : undefined;
    const candidates = this.sameTitleTasks(workspace.id, data.title).map(t => this.candidate(bot, t, data));
    return { candidates, channelNotice, revision: assignmentFingerprint([data, id, bot.name, bot.model, profile.model, profile.runtime, grant(bot, workspace.path), files,
      candidates.map(c => [c.taskId, c.target?.revision]).sort()]) };
  }

  async dispatch(id: Id, raw: Record<string, unknown>, record?: (saved: Saved) => void, personalSession?:Id): Promise<BotWorkStartReceipt> {
    const data = assignmentData(raw);
    const check = () => {
      const preview = this.preview(id, raw);
      if (!preview.receipt && preview.revision !== raw.revision) throw new HostError("conflict", "收件人、材料或同名任务已变化，请重新核对。");
      return preview;
    };
    const preview = check();
    if (preview.receipt) return preview.receipt;
    if (!raw.appendTo) {
      if (preview.candidates.length) throw new HostError("conflict", "已有同名工作，请明确选择原卡或改标题另建。");
      return this.start(id, { ...data }, undefined, () => { check(); });
    }
    return this.serial(id, async () => {
      const current = check();
      if (current.receipt) return current.receipt;
      const row = current.candidates.find(c => c.taskId === raw.appendTo);
      if (!row?.target) throw new HostError("conflict", "原会话不可用，请重新核对。");
      const target = row.target;
      const chatRoute=personalSession && this.bots.personalWorkRoute?.(id,personalSession,row.taskId);
      if (personalSession && (!chatRoute || chatRoute.sessionId!==target.sessionId || target.taskId!==row.taskId)) throw staleConversation();
      const saved = this.read(id);
      const previousInput = this.store.findItems(target.sessionId, "user", {}, { newest: true, limit: 1 })[0]?.id;
      const receipt: Supplement = { operationId: data.operationId, fingerprint: assignmentFingerprint(data), taskId: row.taskId, destination: target.sessionId, previousInput, state: "unknown" };
      // Reserve before the first await. After a transport loss an uncertain append is never sent a second time.
      (saved.supplements ??= []).push(receipt);
      record?.(saved);
      this.save(id, saved);
      const verify = () => {
        if (personalSession && chatRoute && this.bots.personalWorkRoute?.(id,personalSession,row.taskId)?.revision!==chatRoute.revision)
          throw staleConversation();
        const bot = this.bots.bot(id);
        this.assertActive(bot);
        const task = this.store.getTask(row.taskId);
        const workspace = this.project(bot, data.workspaceId);
        this.checkTopic(data);
        if (!task || task.archivedAt || task.remote || task.workspaceId !== workspace.id ||
          this.candidate(bot, task, data).target?.revision !== target.revision) throw new HostError("conflict", "目标会话已变化，请重新核对。");
      };
      try {
        verify();
        const sent = await this.cb.append(target.sessionId, data, verify,chatRoute ? {kind:"bot",id,rootId:row.taskId,
          revision:chatRoute.revision,reopen:false,operationId:data.operationId.slice(homeItem.length)} : undefined);
        receipt.state = sent.mode === "queue" ? "started" : "delivered";
        const fresh = this.read(id);
        const record = fresh.supplements?.find(s => s.operationId === data.operationId);
        if (record) { record.state = receipt.state; this.save(id, fresh); }
      } catch {
        return { taskId: row.taskId, repeated: false, state: "unknown", status: "暂时无法确认追加是否送达，请打开原任务核对。" };
      }
      return { taskId: row.taskId, repeated: false, state: receipt.state };
    });
  }

  async start(id: Id, raw: Record<string, unknown>, continuation?: { followId: Id; source: BotWorkCard }, verify?: () => void, onCreated?: (task: Task) => void, beforeDispatch?: () => void, source?: { kind: "group" | "check" | "outcome"; readOnly: boolean; localCommit?:boolean; contract?:RepairContract } | {kind:"personal";readOnly:boolean;original:string;answerId?:string;contextIds:string[];contract?:RepairContract;localCommit?:true}): Promise<BotWorkStartReceipt> {
    return this.serial(id, async () => {
      const fromGroup = source?.kind === "group";
      const bot = this.bots.bot(id);
      this.assertActive(bot);
      const workspace = this.project(bot, boundedText(raw.workspaceId, "项目编号", 200));
      const requestedSession = raw.sessionId ? boundedText(raw.sessionId, "来源聊天", 200) : undefined;
      const sessionId = fromGroup ? undefined : continuation && requestedSession && !this.store.getSession(requestedSession) ? bot.homeSessionId ?? undefined : requestedSession ?? bot.homeSessionId ?? undefined;
      if (sessionId && (!bot.taskId || this.store.getSession(sessionId)?.taskId !== bot.taskId)) throw new HostError("read_only", "请使用自己的聊天。");
      if (raw.attachments !== undefined && (!Array.isArray(raw.attachments) || raw.attachments.some(id => typeof id !== "string"))) throw new HostError("bad_request", "任务附件无效。");
      if (raw.readOnly!==undefined && typeof raw.readOnly!=="boolean") throw new HostError("bad_request","请核对本次只读选项。");
      const data: BotWorkStart = {
        ...worktreeChoice(raw),
        ...(raw.readOnly===true ? {readOnly:true} : {}),
        ...(raw.testScope !== undefined && { testScope: parseTestScope(raw.testScope) }),
        ...(raw.topicId !== undefined ? { topicId: boundedText(raw.topicId, "专题编号", 200), linkedProject: raw.linkedProject === true } : {}),
        ...(Array.isArray(raw.attachments) && raw.attachments.length ? { attachments: raw.attachments } : {}),
        workspaceId: workspace.id, operationId: boundedText(raw.operationId, "操作编号", 220),
        title: boundedText(raw.title, "标题", 100), text: boundedText(raw.text, "工作要求", 20_000), sessionId,
        ...(raw.sourceItemId ? { sourceItemId: boundedText(raw.sourceItemId, "来源消息", 200) } : {}) };
      this.assertDirectWork(bot, data);
      const fingerprint = createHash("sha256").update(JSON.stringify([data.workspaceId, data.title, data.text, requestedSession, data.sourceItemId, ...(data.topicId || data.attachments ? [data.topicId, data.attachments] : []), ...(data.testScope ? [{ testScope: data.testScope }] : []), ...(data.useWorktree ? [{ useWorktree: true }] : []), ...(data.readOnly ? [{readOnly:true}] : [])])).digest("hex");
      const history = this.read(id);
      if (history.supplements?.some(s => s.operationId === data.operationId)) throw new HostError("conflict", "该操作已经用于追加要求。");
      const already = history.starts.find(s => s.operationId === data.operationId);
      if (already) {
        const task = this.store.getTask(already.taskId);
        if (!task || task.remote || task.workspaceId !== workspace.id || task.archivedAt) throw missing();
        if (already.fingerprint !== fingerprint) throw new HostError("conflict", "这次委托已有任务，不能用同一条消息创建其他工作。");
        // A lost receipt must not send again: report what the task and its sessions really say.
        const current = this.stateOf(already);
        return { taskId: task.id, repeated: true,
          ...(current.state !== "delivered" ? { state: current.state, ...(current.status ? { status: current.status } : {}) } : {}),
          ...(current.state === "failed" ? { startupFailed: true } : {}) };
      }
      verify?.();
      this.checkTopic(data);
      const files = validateMaterials(workspace, data, this.cb.profile(bot.profileId), bot.model, this.cb.imageAvailable);
      const match = this.store.listTasks().find(t => !t.remote && !t.botId && !t.archivedAt && t.workspaceId === workspace.id && t.column !== "done" &&
        normal(t.title) === normal(data.title) && (!t.topicId || !this.store.getTopic(t.topicId)?.archivedAt));
      if (match) throw new HostError("conflict", "项目中已有同名工作，请搜索原卡继续，或换一个能区分目标的标题。");
      const basis = continuation?.source;
      // Only the actual assignment can request a read-only audit. Group quotes and the
      // previous task's evidence must never turn a writable request into in-place work.
      // A read-only successor cannot create its own checkout. Never silently redirect an explicitly pinned request.
      const readOnly = source?.readOnly ?? (!!data.readOnly || !!continuation &&
        sessionExecutionMode(botWorkOptions(this.store, bot, workspace.id, this.cb.profile(bot.profileId).runtime)) === "read-only");
      const autonomous = !!(source && source.kind!=="personal" || continuation || data.sourceItemId);
      // Only a Host-verified local commit needs the original index. Never infer this from a quote or raw request.
      const localCommit=!!source?.localCommit && !readOnly;
      // Group verification can require both a separate checkout and a read-only session.
      const isolate = autonomous ? !localCommit && (!readOnly || fromGroup && data.useWorktree || continuation && data.useWorktree) : data.useWorktree;
      if (basis?.evidence) {
        data.text += `\n\n【前置交付，仅供核对】\n原任务 ${basis.title}（${basis.taskId}）已验收，交付版本 ${basis.evidence.id}。请复核该版本是否仍然有效，原任务的管理权和写入权限不会转移。`;
      }
      let taskId: Id | undefined;
      let startupFailed = false;
      let notice: SessionItem | undefined;
      const worktreeCommit = isolate ? await this.cb.projectHead(workspace.id) ?? undefined : undefined;
      if (isolate && basis?.evidence && basis.workspaceId === workspace.id) {
        const previous = this.cb.latest(basis.taskId);
        const adopted = previous?.botDelivery;
        if (previous?.id === basis.evidence.id && adopted?.status === "adopted" && adopted.fileCount > 0) {
          const task = this.store.getTask(basis.taskId), session = this.store.getSession(previous.sessionId);
          let included = false;
          try {
            const info = task && session && botDeliverySource(this.store, task, session);
            if (info && worktreeCommit) included = await commitContainsDelivery(info, adopted.digest, worktreeCommit);
          } catch { /* Missing evidence cannot authorize a successor based on HEAD. */ }
          if (!included) throw new MissingPredecessor();
        }
      }
      if (isolate && !worktreeCommit) throw new HostError("conflict", "项目没有可用的 Git 提交，无法创建独立工作树。未在原目录开工。");
      await this.cb.create(bot, { ...data, worktreeCommit }, task => {
        // The callback runs in the new task's transaction, before a session can be started.
        if (localCommit) markLocalCommit(this.store,task.id);
        const origin = fromGroup ? undefined : basis ? this.store.getTask(basis.taskId)?.originBrief : captureOrigin(this.store, sessionId, workspace.id,source?.kind==="personal" ? source.original : data.text,source?.kind==="personal" ? source.answerId : data.sourceItemId);
        const required = repairChecks(source?.contract, origin);
        freezeBrief(this.store, task, origin, required);
        if (!fromGroup) rememberContact(this.store, task.id, { kind: "bot", id, sessionId });
        if (readOnly) saveTaskExecutionSetting(this.store, task, { choice: "read-only", includeChildren: true });
        if (worktreeCommit && !readOnly) registerBotDelivery(this.store, task.id);
        if (data.testScope) setTaskOwnership(this.store, task.id, { testScope: data.testScope });
        const saved = this.read(id);
        const current = this.principal(id);
        this.assertActive(current);
        const activeProject = this.project(current, workspace.id);
        if (grant(current, activeProject.path) !== grant(bot, workspace.path)) throw new HostError("conflict", "工作权限已变化，请重新交办。");
        const activeBot = this.bots.bot(id);
        // Personal assignments require an active bot, independent of @, group and peer reception.
        if (verify && activeBot.model !== bot.model) throw new HostError("conflict", "机器人模型已变化，请重新核对。");
        const currentFiles = validateMaterials(activeProject, data, this.cb.profile(current.profileId), activeBot.model, this.cb.imageAvailable);
        if (assignmentFingerprint(currentFiles) !== assignmentFingerprint(files)) throw new HostError("conflict", "材料已变化，请重新核对。");
        this.assertDirectWork(current, data);
        this.checkTopic(data, task.id);
        if (saved.starts.some(s => s.operationId === data.operationId)) throw new HostError("conflict", "这项工作已经登记，请从工作台打开。");
        // A manual assignment belongs in the transcript without sending another model input or copying private material.
        if (!continuation && requestedSession && !data.sourceItemId) {
          notice = this.store.appendItem({ type: "notice", id: "bot-assignment:" + task.id, sessionId: requestedSession,
            level: "info", message: source?.kind==="personal" ? source.original : data.operationId.startsWith(homeItem) ? data.text : "已创建机器人任务",
            ...(source?.kind==="personal" && {botContextIds:source.contextIds}),createdAt: date() });
        }
        saved.starts.unshift({ taskId: task.id, workspaceId: workspace.id, sessionId, sourceItemId: data.sourceItemId ?? notice?.id, operationId: data.operationId, autonomous: !!continuation, fingerprint, worktreeCommit,...(data.readOnly?{readOnly:true}:{}),
          title: data.title, text: data.text, ...(data.testScope && { testScope: data.testScope }), ...(data.attachments ? { attachments: data.attachments } : {}), ...(data.topicId ? { topicId: data.topicId } : {}), createdAt: date(),
          ...(basis?.evidence ? { sourceTaskId: basis.taskId, resultId: basis.evidence.id } : {}) });
        // A read-only group commission can deliver a report without a checkout. Keep the same version history as in private chat.
        this.store.setKv(BOT_COMMISSION_PREFIX + task.id, "1");
        // Keep the fallback for launch failures and blocked work outside a personal chat.
        if (!sessionId) saved.follows.unshift({ id: randomUUID(), workspaceId: task.workspaceId, taskId: task.id, sessionId, sourceItemId: data.sourceItemId,
          when: "review", state: "watching", baseline: "", delivery: true, createdAt: date() });
        if (continuation) {
          const f = saved.follows.find(entry => entry.id === continuation.followId);
          const parent = f && this.board(id, { taskId: f.taskId, workspaceId: workspace.id }).cards[0];
          if (!f || f.state !== "watching" || f.grant !== grant(current, activeProject.path) || current.preferences?.autonomousWork === false ||
              parent?.activity !== "accepted" || !parent.evidence || parent.evidence.id !== basis?.evidence?.id ||
              f.itemId && !this.bots.items.list(id).some(i => i.id === f.itemId && !botItemClosed(i.status)))
            throw new HostError("conflict", "原跟进或验收依据已变化。");
          f.continuedTaskId = task.id;
          this.finish(f, "验收通过，已建立后续任务。");
          f.baseline = stamp(parent);
        }
        taskId = task.id;
        this.save(id, saved);
        onCreated?.(task);
      }, beforeDispatch, !continuation).catch(error => {
        if (!taskId || !this.store.getTask(taskId)) throw error;
        startupFailed = true;
        this.markFailed(id, taskId, String(error instanceof Error ? error.message : error));
        this.cb.log(`Failed starting Bot work ${taskId}: ${String(error)}`);
      });
      if (!taskId) throw new HostError("conflict", "工作未登记，请重新检查任务。");
      if (notice) this.cb.notify(notice);
      if (startupFailed) {
        const current = this.stateOf(this.read(id).starts.find(s => s.taskId === taskId)!);
        return { taskId, repeated: false, ...(current.state === "failed" ? { startupFailed: true } : {}), state: current.state, ...(current.status ? { status: current.status } : {}) };
      }
      // The first session exists and its message is on the way; record how far it went.
      this.markStarted(id, taskId);
      const current = this.stateOf(this.read(id).starts.find(s => s.taskId === taskId)!);
      // startSession returns before its first input is persisted. Only the later receipt can confirm delivery.
      if (current.state==="started" || current.state==="unknown") return {taskId,repeated:false,state:"started"};
      return { taskId, repeated: false, ...(current.state !== "delivered" ? { state: current.state, ...(current.status ? { status: current.status } : {}) } : {}) };
    });
  }

  private markFailed(id: Id, taskId: Id, error: string) {
    const saved = this.read(id);
    const start = saved.starts.find(s => s.taskId === taskId);
    if (!start) return;
    start.failedAt = date();
    start.error = text(error, 220) || "启动未成功。";
    if (this.stateOf(start).state === "delivered") {
      start.deliveredAt ??= date();
      delete start.failedAt;
      delete start.error;
    }
    this.save(id, saved);
    const f = saved.follows.find(row => row.taskId === taskId);
    if (f && f.state === "watching" && this.stateOf(start).state === "failed") this.record(id, f.id, "任务已建立，启动未成功。请打开原任务检查并继续。");
  }

  private markStarted(id: Id, taskId: Id) {
    const saved = this.read(id);
    const start = saved.starts.find(s => s.taskId === taskId);
    if (!start) return;
    start.startedAt ??= date();
    if (this.stateOf(start).state === "delivered") {
      start.deliveredAt ??= date();
      delete start.failedAt;
      delete start.error;
    }
    this.save(id, saved);
  }

  /**
   * Resume a commission on its original card (2026-12-20, task 01.1): after the task, scope, attachments and the existing
   * sessions are verified, the kept first message goes to an idle session or a new one starts on the same card.
   */
  async retry(id: Id, raw: Record<string, unknown>): Promise<BotWorkRetryReceipt> {
    return this.serial(id, async () => {
      const bot = this.bots.bot(id);
      this.assertActive(bot);
      const taskId = boundedText(raw.taskId, "任务编号", 200);
      const saved = this.read(id);
      const start = saved.starts.find(s => s.taskId === taskId);
      if (!start) throw new HostError("not_found", "这不是由本机委托建立的工作，请打开原任务从任务页继续。");
      const task = this.store.getTask(taskId);
      if (!task || task.remote) throw missing();
      if (task.archivedAt) throw new HostError("conflict", "原任务已归档，请先恢复任务。");
      if (task.workspaceId !== start.workspaceId) throw new HostError("conflict", "原任务已移出委托时的项目，请核对后再重试或重新交办。");
      if (!independentBotWork(task)) throw new HostError("conflict", "这张卡不是机器人独立执行，请打开原任务继续。");
      this.project(bot, start.workspaceId);
      if (!start.text || typeof start.text !== "string" || !start.text.trim())
        throw new HostError("conflict", "原始委托没有完整保存，请打开原任务核对说明后继续。");
      const current = this.stateOf(start);
      if (current.state === "delivered") return { taskId, state: "delivered", status: "首条要求已送达原任务，无需重复发送。", ...(current.sessionId ? { sessionId: current.sessionId } : {}) };
      if (current.state === "unknown" || raw.checkOnly === true) return { taskId, ...current };
      const receipt = saved.homeReceipts?.find(r => r.taskId === taskId && r.kind === "execute");
      if (receipt?.kind === "execute" && (receipt.onceScope ? receipt.onceScope!==homeScope(this.store,this.personalBot(id,receipt.sessionId),this.project(bot,start.workspaceId)) :
          !saved.homeGrants?.some(g => g.workspaceId === start.workspaceId && g.kind === "execute" &&
          g.token === receipt.grantToken && g.scope === homeScope(this.store, bot, this.project(bot, start.workspaceId)))))
        throw new HostError("read_only", "独立开工授权已撤销或变更，请打开原卡核对。");
      if (task.holderBot?.id !== bot.id || task.holderSwitch || task.column === "done" || task.column === "review")
        throw new HostError("conflict", "任务已换任或进入交付阶段，请打开原卡核对。");
      if ((task.topicId ?? undefined) !== start.topicId || start.topicId && this.store.getTopic(start.topicId)?.archivedAt)
        throw new HostError("conflict", "原任务的专题已变化，请打开原卡核对。");
      if (start.attachments?.length) {
        const images = start.attachments;
        const replacements = raw.replacements;
        const lost = images.flatMap((image, index) => this.cb.imageAvailable(image) ? [] : [index]);
        if (replacements !== undefined) {
          if (!Array.isArray(replacements) || replacements.length !== images.length || !lost.length ||
            replacements.some((image, i) => typeof image !== "string" || !this.cb.imageAvailable(image) || !lost.includes(i) && image !== images[i]) ||
            JSON.stringify(raw.expected) !== JSON.stringify(images)) throw new HostError("conflict", "委托图片已变化，请重新查看原委托。");
          start.replacedImages = [...(start.replacedImages ?? []), ...lost.map(index => ({ index, previous: images[index]!, replacement: replacements[index] as Id, at: date() }))];
          start.attachments = [...replacements];
          this.save(id, saved);
        } else if (lost.length) throw new HostError("bad_request", "委托图片已不存在，请在「查看原委托」补齐图片并确认。");
      }
      validateMaterials(this.project(bot, start.workspaceId), start, this.cb.profile(bot.profileId), bot.model, this.cb.imageAvailable);
      try {
        const resume = await this.cb.resume(bot, taskId, { workspaceId: start.workspaceId, title: start.title ?? task.title, text: start.text,
          operationId: start.operationId, worktreeCommit: start.worktreeCommit, ...(start.sessionId ? { sessionId: start.sessionId } : {}),
          ...(start.attachments ? { attachments: start.attachments } : {}), ...(start.topicId ? { topicId: start.topicId } : {}) });
        const savedNow = this.read(id);
        const row = savedNow.starts.find(s => s.taskId === taskId);
        if (row) {
          row.startedAt ??= date();
          delete row.failedAt;
          delete row.error;
          if (this.stateOf(row).state === "delivered") row.deliveredAt ??= date();
          const follow = savedNow.follows.find(f => f.taskId === taskId && f.delivery && f.state === "notified");
          if (follow && row.deliveredAt) {
            follow.state = "watching";
            delete follow.report;
            delete follow.reportedAt;
            delete follow.seen;
          }
          this.save(id, savedNow);
        }
        const verified = this.stateOf(row ?? start);
        return { taskId, sessionId: resume.sessionId, ...verified,
          status: verified.state === "delivered" ? "已在原卡重新启动并送达首条要求。" : verified.status };
      } catch (error) {
        this.markFailed(id, taskId, String(error instanceof Error ? error.message : error));
        throw error;
      }
    });
  }

  private finish(f: Follow, report: string) {
    f.state = "notified";
    f.reportedAt = date();
    f.report = report;
    f.seen = false;
    delete f.grant;
    delete f.afterAcceptance;
    delete f.note;
  }

  updates(id: Id): number {
    try {
      const bot = this.principal(id);
      return this.read(id).follows.filter(f => {
        if (f.state !== "notified" || f.seen) return false;
        const task = this.store.getTask(f.taskId);
        const project = this.store.getWorkspace(f.workspaceId);
        return !!project && botCanSeeProject(bot, project) && !!task && !task.archivedAt && !task.remote && !task.botId && task.workspaceId === f.workspaceId &&
          (!task.topicId || !this.store.getTopic(task.topicId)?.archivedAt);
      }).length;
    } catch { return 0; }
  }

  recover() {
    this.unreadReminders.clear();
    for (const { key } of this.store.listKv(prefix)) {
      const id = key.slice(prefix.length);
      try {
        this.index(id, this.read(id));
      } catch (err) { this.cb.log(`Cannot restore Bot work ${id}: ${String(err)}`); }
    }
    this.schedule();
  }

  onTask(taskId: Id, managerId?: Id | null) {
    for (const [botId, watched] of this.subscribed) {
      if (watched.has(taskId) || managerId && watched.has(managerId)) this.schedule(botId);
    }
  }

  /** Coalesce an accepted result, the task upsert and the corresponding session updates after the Host commits. */
  schedule(id?: Id) {
    if (id) this.pending.add(id);
    else for (const botId of this.subscribed.keys()) this.pending.add(botId);
    if (this.scheduled || !this.pending.size) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (this.cb.workflow.stopping) return;
      const ids = [...this.pending];
      this.pending.clear();
      for (const botId of ids) {
        if (!this.subscribed.has(botId)) continue;
        try { this.check(botId); }
        catch (err) { this.cb.log(`Cannot update Bot work ${botId}: ${String(err)}`); }
      }
    });
  }

  /** Reuse the active grant and scope checks. Never include a passive reminder in the approval preview. */
  afterAcceptancePreview(taskId: Id) {
    const task = this.store.getTask(taskId);
    const preview: { id: Id; title: string }[] = [];
    if (!task || !hasFormalReview(task)) return preview;
    for (const [id, ids] of this.subscribed) {
      if (!ids.has(taskId)) continue;
      for (const f of this.read(id).follows) {
        if (f.taskId !== taskId || f.state !== "watching" || !f.afterAcceptance || f.invalid || f.workspaceId !== task.workspaceId) continue;
        try {
          const bot = this.principal(id);
          this.assertActive(bot);
          if (bot.preferences?.autonomousWork === false || grant(bot, this.project(bot, f.workspaceId).path) !== f.grant) continue;
          if (f.itemId && !this.bots.items.list(id).some(item => item.id === f.itemId && !botItemClosed(item.status))) continue;
          preview.push({ id: f.id, title: text(f.afterAcceptance, 80) });
        } catch (error) {
          if (!(error instanceof HostError)) throw error;
        }
      }
    }
    return preview.sort((a, b) => a.id.localeCompare(b.id));
  }

  private check(id: Id) {
    const bot = this.principal(id);
    const paused = !botsEnabled(this.store) || !bot.enabled || bot.taskId && this.store.getTask(bot.taskId)?.archivedAt;
    const { cards } = this.board(id, { onlyWatches: true });
    for (const follow of this.read(id).follows.filter(f => f.state === "watching" || f.delivery && f.state === "notified")) {
      const card = cards.find(c => c.follow?.id === follow.id);
      const item = follow.itemId && this.bots.items.list(id).find(i => i.id === follow.itemId);
      if (follow.itemId && (!item || botItemClosed(item.status))) {
        this.action(id, follow.id, "stop");
        continue;
      }
      if (!card || follow.afterAcceptance && (!card.formalReview || grant(bot, this.project(bot, follow.workspaceId).path) !== follow.grant)) {
        // Do not carry a write authorisation through revocation, a project transfer or a change in permissions.
        const saved = this.read(id);
        const current = saved.follows.find(f => f.id === follow.id)!;
        this.finish(current, current.afterAcceptance ? "原工作范围或权限已变化，未启动后续任务。" : "原任务已不可用，已停止跟进。");
        current.invalid = true;
        delete current.delivery;
        this.save(id, saved);
        continue;
      }
      if (paused) continue;
      // An older ordinary reply stays a reply receipt, never a formal acceptance.
      const ordinary = follow.delivery && !card.formalReview && this.store.getKv(BOT_COMMISSION_PREFIX + card.taskId)?.value === "ordinary";
      // Saving a receipt emits another work event. Re-arming an unchanged error here would spin forever.
      if (follow.delivery && follow.state === "notified" && !card.formalReview &&
          (card.activity === "error" || ordinary && card.activity === "review")) {
        if (follow.baseline !== stamp(card)) this.record(id, follow.id, card.activity === "error" ? `${card.status}，请打开原任务查看原因。` : card.status, card);
        continue;
      }
      if (follow.delivery && card.activity === "done" && card.evidence?.state === "delivered") {
        // The original chat owns the unread version. Clear any obsolete review/error banner below,
        // without hiding explicit subscriptions or creating a second notification in the bot's private chat.
        const task=this.store.getTask(card.taskId);
        if (task && collaborationContact(this.store,task,follow.sessionId??"").kind==="task") {
          if (follow.state !== "notified" || follow.baseline !== card.evidence.id)
            this.record(id, follow.id, "已交付 · " + card.evidence.summary, card);
          continue;
        }
      }
      if (follow.delivery && follow.state === "notified") {
        // An old review banner must disappear on a return or acceptance. A resubmission gets its own receipt.
        if (card.activity === "review" && card.evidence?.state === "submitted" && follow.baseline !== card.evidence.id) {
          this.record(id, follow.id, [card.status, card.evidence.summary].join(" · "), card);
        } else if (!card.formalReview || card.activity === "accepted" || card.activity === "done" || card.activity === "returned" || card.activity === "running" ||
                   follow.baseline && !card.evidence && card.activity === "idle") {
          const saved = this.read(id);
          const f = saved.follows.find(row => row.id === follow.id)!;
          if (card.activity === "accepted") {
            f.seen = true;
            f.report = "已验收 · " + (card.evidence?.summary ?? card.title);
            delete f.delivery;
          } else {
            f.state = "watching";
            delete f.report;
            delete f.reportedAt;
            delete f.seen;
          }
          this.save(id, saved);
        }
        continue;
      }
      if (follow.delivery && card.activity === "accepted") {
        this.action(id, follow.id, "stop");
        continue;
      }
      if (follow.delivery && card.activity === "error") {
        this.record(id, follow.id, `${card.status}，请打开原任务查看原因。`);
        continue;
      }
      if ((follow.delivery && !card.formalReview && !ordinary) || !reached(follow, card)) continue;
      if (follow.afterAcceptance) {
        if (bot.preferences?.autonomousWork === false) continue;
        const message = follow.afterAcceptance;
        void this.cb.workflow.trackWorkflow(() => this.start(id, { workspaceId: follow.workspaceId, title: text(message, 80), text: message,
          operationId: "after-" + follow.id, sessionId: follow.sessionId,readOnly:follow.readOnly,useWorktree:follow.useWorktree }, { followId: follow.id, source: card })).catch(error => {
          if (this.cb.workflow.stopping) return;
          this.record(id, follow.id, error instanceof MissingPredecessor ? error.message : "后续工作未能启动，请核对原卡与权限后处理。", card);
          this.cb.log(`Bot continuation failed for ${follow.id}: ${String(error)}`);
        });
      } else {
        const report = [card.status, card.progress && `已验收 ${card.progress.accepted}/${card.progress.total} 项`,
          card.checklist && `已核对 ${card.checklist.completed}/${card.checklist.total} 项`, card.evidence?.summary ?? card.decision?.question ?? card.replyPreview ?? card.latestNote?.text].filter(Boolean).join(" · ");
        this.record(id, follow.id, report, card);
      }
    }
  }

  private record(id: Id, followId: Id, report: string, card?: BotWorkCard) {
    const saved = this.read(id);
    const f = saved.follows.find(row => row.id === followId);
    if (!f || f.state !== "watching" && !(f.delivery && f.state === "notified")) return;
    if (card) f.baseline = f.delivery && card.evidence ? card.evidence.id : stamp(card);
    this.finish(f, report);
    this.save(id, saved);
  }
}
