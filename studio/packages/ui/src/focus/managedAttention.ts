import { isManagedBy, managementRoot, planeTicketChatJobId, type DecisionRequest, type PlaneBotAttention, type Session, type StateSnapshot, type StudioBot, type Task } from "@amo-studio/protocol";
import { needsPerson } from "../lib/status.js";
import { planeBotAttentionWord, planeBotTaskIds } from "../teamtasks/planeBotAttention.js";

export function needsMe(state: StateSnapshot): Session[] {
  return state.sessions
    .filter((s) => !s.archivedAt && needsPerson(s.status))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

// Focus 也提醒已发到猩球的提问，工作台仍只把需要本人处理的工单列为待办。
export function focusTicketWord(job: PlaneBotAttention) {
  if (job.pendingOperation) return "待批准";
  return planeBotAttentionWord(job) ?? (job.state === "awaiting-user" && job.awaitingRequester ? "等发起人回复" : undefined);
}

export function focusTicketTarget(job: PlaneBotAttention) {
  const taskId = job.rootTaskId ?? job.taskId;
  return job.pendingOperation && taskId ? { taskId, responsibility: true }
    : { taskId: job.botTaskId, ...(job.botSessionId ? { sessionId: job.botSessionId } : {}) };
}

/** Session and decision events can precede the work item refresh. Keep the actionable prompt throughout. */
export function pendingPrompts(state: StateSnapshot | null, decisions: readonly DecisionRequest[], jobs: readonly PlaneBotAttention[]) {
  // A personal operation can only be answered in the chain or the original session. The same chain also lists the order's other prompts.
  const covered = planeBotTaskIds(jobs.filter(job => job.pendingOperation));
  const waiting = state ? needsMe(state).filter(s => !covered.has(s.taskId ?? "")) : [];
  const live = new Set(state?.sessions.filter((s) => !s.archivedAt).map((s) => s.id));
  const workers = planeBotTaskIds(jobs);
  const asks = state ? decisions.filter((d) => live.has(d.sessionId) && !covered.has(d.taskId ?? "") && decisionNeedsPerson(d, state.tasks)
    && !(d.audience === "plane-requester" && workers.has(d.taskId ?? ""))) : [];
  const local = new Set([...waiting, ...asks].map((item) => item.taskId).filter(Boolean));
  const planeNeeds = jobs.filter((job) => focusTicketWord(job) && (job.state !== "awaiting-user"
    || ![job.rootTaskId ?? job.taskId, ...(job.requestTaskIds ?? [])].some((id) => id && local.has(id))));
  return { waiting, asks, planeNeeds, planeWorkers: workers };
}

export function isBotConversation(session: Session, tasks: readonly Task[], bots?: readonly StudioBot[]): boolean {
  if (session.botConversation) return true;
  const task = tasks.find((t) => t.id === session.taskId && !!t.botId);
  if (!task) return false;
  // Plane 工单聊天由 planeNeeds 单独提示；机器人主聊天走「有新回复」；bots 未加载前保守跳过，避免主聊天闪烁。
  if (planeTicketChatJobId(session.id)) return true;
  const bot = bots?.find((item) => item.id === task.botId);
  if (!bot) return true;
  return session.id === bot.homeSessionId;
}

/** Only an explicitly routed business decision belongs to the manager; legacy and runtime questions stay visible. */
export function decisionNeedsPerson(decision: DecisionRequest, tasks: readonly Task[]): boolean {
  const manager = tasks.find((t) => t.id === decision.routedToTaskId);
  return !manager || !manager.lead || !!manager.archivedAt || !!manager.remote || !decision.taskId || !isManagedBy(tasks, decision.taskId, manager.id);
}

/** A normal managed reply is reviewed by its lead. Failures and blocking runtime requests remain visible. */
export function replyNeedsPerson(session: Session, tasks: readonly Task[], sessions: readonly Session[], bots?: readonly StudioBot[]): boolean {
  if (session.status !== "idle" && session.status !== "completed") return true;
  if (isBotConversation(session, tasks, bots)) return false;
  if (!session.taskId) return true;
  if (tasks.some(t => t.id === session.taskId && (t.finalDelivery?.checking || t.finalDelivery?.delivered))) return false;
  if (tasks.some(t => t.id === session.taskId && t.commissionedReview?.sessionId === session.id)) return false;
  const root = managementRoot(tasks, session.taskId);
  if (!root) return true;
  if (root.id === session.taskId && root.botLead?.kind === "appointed") return false;
  // A coordinator ending a planning/review turn is still waiting for delivery, not asking the person to review it.
  if (root.id === session.taskId) return !tasks.some((t) => t.managerTaskId === root.id && !t.archivedAt) || root.column === "done";
  // Never hide work when its reporting destination has no usable conversation.
  return !sessions.some((s) => s.taskId === root.id && s.kind === "main" && !s.archivedAt && s.writer !== "archived" && s.writer !== "terminal-handoff");
}
