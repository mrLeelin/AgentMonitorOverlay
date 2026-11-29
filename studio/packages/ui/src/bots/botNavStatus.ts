import type { BotSidebarData, DecisionRequest, Id, PlaneBotAttention, Session, Task } from "@amo-studio/protocol";
import { workflowRoots } from "../canvas/useTaskFlow.js";
import type { useLeadWorkStatus } from "../focus/leadAttention.js";
import { needsPerson } from "../lib/status.js";
import { planeBotTaskIds } from "../teamtasks/planeBotAttention.js";

export const BOT_NAV_STATUS_LABELS = { idle: "空闲", working: "工作中", help: "需要你", review: "待验收", accepted: "验收通过" } as const;
export type BotNavStatus = keyof typeof BOT_NAV_STATUS_LABELS;
const priority: Record<BotNavStatus, number> = { idle: 0, working: 1, accepted: 2, review: 3, help: 4 };

export function botNavStatuses(tasks: readonly Task[], sessions: readonly Session[], workers: BotSidebarData["workers"], decisions: readonly DecisionRequest[], leadWork: ReturnType<typeof useLeadWorkStatus>, planeJobs: readonly PlaneBotAttention[]) {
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
    if (decision.taskId && liveSessions.has(decision.sessionId)) show(owner(decision.taskId), "help");
  }

  for (const job of planeJobs) {
    const botId = local.get(job.botTaskId)?.botId;
    if (job.state === "awaiting-approval" || job.state === "awaiting-user" || job.state === "failed") show(botId, "help");
    else if (job.state === "review" || (job.state === "sent" && job.requesterReview === "waiting")) show(botId, "review");
    else if (job.state === "sent" && job.requesterReview === "confirmed") show(botId, "accepted");
    else if (job.state === "planning" || job.state === "starting" || job.state === "executing" || job.state === "sending") show(botId, "working");
  }
  return states;
}
