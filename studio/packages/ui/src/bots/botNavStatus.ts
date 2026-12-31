import type { BotSidebarData, DecisionRequest, Id, PlaneBotAttention, Session, Task } from "@amo-studio/protocol";
import { workflowRoots } from "../canvas/useTaskFlow.js";
import type { useLeadWorkStatus } from "../focus/leadAttention.js";
import { needsPerson } from "../lib/status.js";
import { planeBotArchiveReason, planeBotNeedsReplan, planeBotTaskIds } from "../teamtasks/planeBotAttention.js";

export const BOT_NAV_STATUS_LABELS = { idle: "空闲", unread: "有新回复", working: "工作中", help: "需要你", review: "待验收", archivable: "待归档", waiting: "等待中", queued: "待开始", paused: "已暂停" } as const;
export type BotNavStatus = keyof typeof BOT_NAV_STATUS_LABELS;
export type ActiveBotStatus = Exclude<BotNavStatus, "idle" | "paused">;
export type BotNavStatusEntry = { status: ActiveBotStatus; count: number };
export type BotNavStatusDetail = {
  primary: BotNavStatus;
  entries: readonly BotNavStatusEntry[];
  segments: readonly ActiveBotStatus[];
  total: number;
};
const priority: Record<BotNavStatus, number> = { idle: 0, paused: 1, waiting: 2, queued: 3, unread: 4, working: 5, archivable: 6, review: 7, help: 8 };
const MAX_RING_SEGMENTS = 6;

type TicketStatus = Exclude<BotNavStatus, "idle" | "unread">;
const jobLabels: Partial<Record<PlaneBotAttention["state"], [TicketStatus, string]>> = {
  planning: ["working", "分析中"], starting: ["working", "启动中"], executing: ["working", "执行中"], sending: ["working", "回写中"],
  "awaiting-approval": ["help", "等你确认计划"], "awaiting-user": ["help", "等你答复"], failed: ["help", "需要处理"],
  review: ["review", "等你验收"], paused: ["paused", "已暂停"], queued: ["queued", "排队中"],
};
const summaryLabels: Record<TicketStatus, string> = { working: "执行中", help: "等你处理", review: "等你验收", queued: "排队中", waiting: "等发起人", archivable: "待归档", paused: "已暂停" };
export type BotNavTicket = { job: PlaneBotAttention; status: TicketStatus; label: string };

export function botNavTickets(jobs: readonly PlaneBotAttention[]) {
  const byTask = new Map<Id, BotNavTicket[]>();
  for (const job of jobs) {
    if (job.state === "archived" || job.state === "declined") continue;
    let entry = jobLabels[job.state];
    if (planeBotArchiveReason(job)) entry = ["archivable", "待归档"];
    else if (job.state === "review" && job.reportOnly) entry = ["review", "交付有未完成项"];
    else if (planeBotNeedsReplan(job)) entry = ["help", "基准变化待处理"];
    else if (job.state === "paused" && job.systemPauseReason) entry = ["help", "执行暂停待处理"];
    else if (job.state === "awaiting-user" && job.awaitingRequester) entry = ["waiting", "等发起人回复"];
    else if (job.unityEnvironment) entry = ["help", "验收环境异常"];
    else if (job.unityFailure && job.state === "awaiting-user") entry = ["help", "验收失败，等你决定"];
    else if (job.unityFailure && job.state === "executing") entry = ["working", "验收未通过，返工中"];
    else if (job.unityFailure && job.state === "failed") entry = ["help", "验收未通过"];
    else if (job.state === "sent" && job.requesterReview === "waiting") entry = ["waiting", "等发起人确认"];
    if (!entry) continue;
    const [status, label] = entry;
    const tickets = byTask.get(job.botTaskId) ?? [];
    tickets.push({ job, status, label });
    byTask.set(job.botTaskId, tickets);
  }
  for (const tickets of byTask.values()) tickets.sort((a, b) => priority[b.status] - priority[a.status]);
  return byTask;
}

export function botTicketSummary(tickets: readonly BotNavTicket[], compact = false) {
  const first = tickets[0];
  if (!first) return "";
  const count = tickets.filter(({ status }) => status === first.status || (first.status === "help" && status === "review")).length;
  return compact ? `${tickets.length} 单 · ${count} ${summaryLabels[first.status]}` : `${tickets.length} 张工单 · ${count} 张${summaryLabels[first.status]}`;
}

function buildRingSegments(entries: readonly BotNavStatusEntry[], total: number, maxSegments = MAX_RING_SEGMENTS): ActiveBotStatus[] {
  if (total <= 0) return [];
  const cap = Math.max(1, maxSegments);
  if (total <= cap) {
    const segs: ActiveBotStatus[] = [];
    for (const { status, count } of entries) {
      for (let i = 0; i < count; i++) segs.push(status);
    }
    return segs;
  }
  // 活跃会话超过上限时按比例压缩到上限段数，且保证每种存在的活跃状态至少显示 1 段。
  const base = entries.slice(0, cap).map(({ status, count }) => ({ status, count, slots: 1 }));
  let left = cap - base.length;
  while (left > 0) {
    let pick = base[0]!;
    for (const item of base) {
      if (item.count / item.slots > pick.count / pick.slots) pick = item;
    }
    pick.slots++;
    left--;
  }
  const segs: ActiveBotStatus[] = [];
  for (const { status, slots } of base) {
    for (let i = 0; i < slots; i++) segs.push(status);
  }
  return segs;
}

/** 汇总每个机器人所有活跃聊天（主聊天会话、带队任务、工单、Worker）的状态分布，供折叠态分段环与展开态芯片组共用。 */
export function botNavStatusDetails(tasks: readonly Task[], sessions: readonly Session[], workers: BotSidebarData["workers"], decisions: readonly DecisionRequest[], leadWork: ReturnType<typeof useLeadWorkStatus>, planeJobs: readonly PlaneBotAttention[], tickets: ReadonlyMap<Id, readonly BotNavTicket[]>, maxSegments = MAX_RING_SEGMENTS, reviewSessionIds?: ReadonlySet<Id>) {
  const perBot = new Map<Id, Map<string, BotNavStatus>>();
  function record(botId: Id | undefined, slot: string, status: BotNavStatus) {
    if (!botId) return;
    let slots = perBot.get(botId);
    if (!slots) {
      slots = new Map();
      perBot.set(botId, slots);
    }
    if (priority[status] > priority[slots.get(slot) ?? "idle"]) slots.set(slot, status);
  }

  const local = new Map(tasks.filter((task) => !task.archivedAt && !task.remote).map((task) => [task.id, task]));
  const owners = new Map<Id, Id>();
  const homeTaskBot = new Map<Id, Id>();
  const leadReviewIds = new Set(leadWork.reviews.map(({ task }) => task.id));
  const managers = new Set([...local.values()].map(task => task.managerTaskId).filter(Boolean));
  const idleSessions = new Set(sessions.filter(s => !s.archivedAt && !s.holderRetired && s.status === "idle").map(s => s.id));
  const planeTasks = planeBotTaskIds(planeJobs);
  const planeTaskSlot = new Map<Id, string>();
  for (const job of planeJobs) {
    const slot = `ticket:${job.id}`;
    if (job.taskId) planeTaskSlot.set(job.taskId, slot);
    if (job.rootTaskId) planeTaskSlot.set(job.rootTaskId, slot);
  }

  for (const worker of workers) {
    const task = local.get(worker.taskId);
    if (!task) continue;
    owners.set(task.id, worker.botId);
    if (!planeTasks.has(task.id) && task.column === "todo") record(worker.botId, `task:${task.id}`, "queued");
  }
  for (const task of local.values()) {
    if (task.holderBot && !task.lead) {
      owners.set(task.id, task.holderBot.id);
      if (!planeTasks.has(task.id) && task.commissionedReview) record(task.holderBot.id, `task:${task.id}`, "review");
      if (!planeTasks.has(task.id) && task.column === "todo") record(task.holderBot.id, `task:${task.id}`, "queued");
    }
    if (task.botId) {
      owners.set(task.id, task.botId);
      homeTaskBot.set(task.id, task.botId);
    }
    const lead = task.botLead;
    if (lead?.kind !== "appointed") continue;
    const { botId, runState } = lead.term;
    owners.set(task.id, botId);
    if (planeTasks.has(task.id)) continue;
    if (leadReviewIds.has(task.id)) record(botId, `task:${task.id}`, "review");
    else if (runState === "failed" || runState === "needs-reconciliation") record(botId, `task:${task.id}`, "help");
    else if (runState === "pending" || runState === "starting") record(botId, `task:${task.id}`, "queued");
    else if (runState === "running") record(botId, `task:${task.id}`, "working");
    else if (runState === "paused") record(botId, `task:${task.id}`, "paused");
    else if (runState === "idle" && lead.term.sessionId && idleSessions.has(lead.term.sessionId) && !managers.has(task.id)) continue;
    else if (task.column === "doing" || leadWork.unfinished.has(task.id)) record(botId, `task:${task.id}`, "waiting");
  }

  const roots = workflowRoots(tasks);
  const owner = (taskId: Id) => owners.get(taskId) ?? owners.get(roots.get(taskId) ?? "");
  const slotFor = (taskId: Id, sessionId?: Id) => {
    const rootId = roots.get(taskId);
    const ticketSlot = planeTaskSlot.get(taskId) ?? (rootId ? planeTaskSlot.get(rootId) : undefined);
    if (ticketSlot) return ticketSlot;
    if (homeTaskBot.has(taskId) && sessionId) return `session:${sessionId}`;
    return `task:${rootId ?? taskId}`;
  };

  const liveSessions = new Set<Id>();
  for (const session of sessions) {
    if (!session.taskId || session.archivedAt || session.holderRetired || !local.has(session.taskId) || session.writer === "terminal-handoff" || session.writer === "archived") continue;
    liveSessions.add(session.id);
    if (needsPerson(session.status)) record(owner(session.taskId), slotFor(session.taskId, session.id), "help");
    else if (session.status === "running") record(owners.get(session.taskId), slotFor(session.taskId, session.id), "working");
    else if (reviewSessionIds?.has(session.id)) record(owners.get(session.taskId), slotFor(session.taskId, session.id), session.status === "error" || session.status === "interrupted" ? "help" : "unread");
  }
  for (const decision of decisions) {
    if (decision.routedToTaskId || decision.audience === "plane-requester" && decision.planeDelivery?.state === "posted") continue;
    if (decision.taskId && liveSessions.has(decision.sessionId)) record(owner(decision.taskId), slotFor(decision.taskId, decision.sessionId), "help");
  }

  for (const [taskId, rows] of tickets) {
    const botId = local.get(taskId)?.botId;
    for (const row of rows) record(botId, `ticket:${row.job.id}`, row.status);
  }

  const details = new Map<Id, BotNavStatusDetail>();
  for (const [botId, slots] of perBot) {
    let primary: BotNavStatus = "idle";
    const counts = new Map<ActiveBotStatus, number>();
    let total = 0;
    for (const status of slots.values()) {
      if (priority[status] > priority[primary]) primary = status;
      if (status !== "idle" && status !== "paused") {
        counts.set(status, (counts.get(status) ?? 0) + 1);
        total++;
      }
    }
    const entries: BotNavStatusEntry[] = [...counts.entries()]
      .map(([status, count]) => ({ status, count }))
      .sort((a, b) => priority[b.status] - priority[a.status]);
    details.set(botId, { primary, entries, segments: buildRingSegments(entries, total, maxSegments), total });
  }
  return details;
}

export function botNavStatuses(tasks: readonly Task[], sessions: readonly Session[], workers: BotSidebarData["workers"], decisions: readonly DecisionRequest[], leadWork: ReturnType<typeof useLeadWorkStatus>, planeJobs: readonly PlaneBotAttention[], tickets: ReadonlyMap<Id, readonly BotNavTicket[]>, reviewSessionIds?: ReadonlySet<Id>) {
  const details = botNavStatusDetails(tasks, sessions, workers, decisions, leadWork, planeJobs, tickets, MAX_RING_SEGMENTS, reviewSessionIds);
  const states = new Map<Id, BotNavStatus>();
  for (const [botId, detail] of details) {
    if (detail.primary !== "idle") states.set(botId, detail.primary);
  }
  return states;
}
