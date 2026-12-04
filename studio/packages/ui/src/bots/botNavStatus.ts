import type { BotSidebarData, DecisionRequest, Id, PlaneBotAttention, Session, Task } from "@amo-studio/protocol";
import { workflowRoots } from "../canvas/useTaskFlow.js";
import type { useLeadWorkStatus } from "../focus/leadAttention.js";
import { needsPerson } from "../lib/status.js";
import { planeBotArchiveReason, planeBotNeedsReplan, planeBotTaskIds } from "../teamtasks/planeBotAttention.js";

export const BOT_NAV_STATUS_LABELS = { idle: "空闲", working: "工作中", help: "需要你", review: "待验收", archivable: "待归档", waiting: "等发起人", queued: "排队中", paused: "已暂停" } as const;
export type BotNavStatus = keyof typeof BOT_NAV_STATUS_LABELS;
const priority: Record<BotNavStatus, number> = { idle: 0, paused: 1, waiting: 2, queued: 3, working: 4, archivable: 5, review: 6, help: 7 };

type TicketStatus = Exclude<BotNavStatus, "idle">;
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
    else if (planeBotNeedsReplan(job)) entry = ["help", "基准变化待处理"];
    else if (job.state === "awaiting-user" && job.awaitingRequester) entry = ["waiting", "等发起人回复"];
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

export function botNavStatuses(tasks: readonly Task[], sessions: readonly Session[], workers: BotSidebarData["workers"], decisions: readonly DecisionRequest[], leadWork: ReturnType<typeof useLeadWorkStatus>, planeJobs: readonly PlaneBotAttention[], tickets: ReadonlyMap<Id, readonly BotNavTicket[]>) {
  const states = new Map<Id, BotNavStatus>();
  function show(botId: Id | undefined, status: BotNavStatus) {
    if (botId && priority[status] > priority[states.get(botId) ?? "idle"]) states.set(botId, status);
  }

  const local = new Map(tasks.filter((task) => !task.archivedAt && !task.remote).map((task) => [task.id, task]));
  const owners = new Map<Id, Id>();
  const leadReviewIds = new Set(leadWork.reviews.map(({ task }) => task.id));
  const planeTasks = planeBotTaskIds(planeJobs);
  for (const worker of workers) {
    const task = local.get(worker.taskId);
    if (!task) continue;
    owners.set(task.id, worker.botId);
    if (!planeTasks.has(task.id) && task.column === "doing") show(worker.botId, "working");
  }
  for (const task of local.values()) {
    if (task.botId) owners.set(task.id, task.botId);
    const lead = task.botLead;
    if (lead?.kind !== "appointed") continue;
    const { botId, runState } = lead.term;
    owners.set(task.id, botId);
    if (planeTasks.has(task.id)) continue;
    if (leadReviewIds.has(task.id)) show(botId, "review");
    else if (runState === "failed" || runState === "needs-reconciliation") show(botId, "help");
    else if (runState !== "paused" && (task.column === "doing" || runState === "pending" || runState === "starting" || runState === "running" || leadWork.unfinished.has(task.id))) show(botId, "working");
  }

  const roots = workflowRoots(tasks);
  const owner = (taskId: Id) => owners.get(taskId) ?? owners.get(roots.get(taskId) ?? "");
  const liveSessions = new Set<Id>();
  for (const session of sessions) {
    if (!session.taskId || session.archivedAt || !local.has(session.taskId) || session.writer === "terminal-handoff" || session.writer === "archived") continue;
    liveSessions.add(session.id);
    if (needsPerson(session.status)) show(owner(session.taskId), "help");
    else if (session.status === "running") show(owners.get(session.taskId), "working");
  }
  for (const decision of decisions) {
    if (decision.audience === "plane-requester" && decision.planeDelivery?.state === "posted") continue;
    if (decision.taskId && liveSessions.has(decision.sessionId)) show(owner(decision.taskId), "help");
  }

  for (const [taskId, rows] of tickets) show(local.get(taskId)?.botId, rows[0]!.status);
  return states;
}
