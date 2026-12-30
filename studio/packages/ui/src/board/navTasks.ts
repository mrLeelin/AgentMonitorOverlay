import type { DecisionRequest, Session, Task } from "@amo-studio/protocol";
import { taskStatus } from "../lib/status.js";

export const attentionLabels = { decision: "待决策", review: "待审核", issue: "异常" };
export type Attention = keyof typeof attentionLabels;
export type NavTask = { task: Task; status: ReturnType<typeof taskStatus>; recent?: Session };
export type AttentionGroup = {
  key: string; title: string; bot?: { id: string; name: string; avatar?: string | null };
  rows: Record<Attention, NavTask[]>;
};

export function navTasks(tasks: readonly Task[], sessions: readonly Session[], decisions: readonly DecisionRequest[]) {
  const live = new Map(tasks.filter(t => !t.archivedAt && !t.botId).map(t => [t.id, t]));
  const byTask = new Map<string, Session[]>();
  const archived = new Set<string>();
  for (const session of sessions) {
    if (session.archivedAt) { archived.add(session.id); continue; }
    if (!session.taskId || !live.has(session.taskId)) continue;
    const list = byTask.get(session.taskId) ?? [];
    list.push(session);
    byTask.set(session.taskId, list);
  }
  const questions = new Set(decisions.filter(d => d.state === "open" && !archived.has(d.sessionId)).map(d => d.taskId));
  const projects = new Map<string, NavTask[]>();
  const groups = new Map<string, AttentionGroup>();
  let total = 0;
  for (const task of live.values()) {
    const list = byTask.get(task.id) ?? [];
    // A delegated main session can be newer than the person's own main or fork.
    const recent = list.reduce<Session | undefined>((last, s) => s.kind === "sub" || s.startedBy || s.reportTo || s.botConversation || s.botLeadTerm || s.holderRetired ||
      (last && last.updatedAt >= s.updatedAt) ? last : s, undefined);
    const row = { task, recent, status: taskStatus(list) };
    const rows = projects.get(task.workspaceId) ?? [];
    rows.push(row);
    projects.set(task.workspaceId, rows);

    const term = task.botLead?.kind === "appointed" ? task.botLead.term : undefined;
    const bot = task.holderBot ?? task.executorBot ?? (term && { ...term, id: term.botId });
    const manager = task.managerTaskId ? live.get(task.managerTaskId) : task.lead ? task : undefined;
    const kinds: Attention[] = [];
    if (questions.has(task.id) || list.some(s => s.status === "awaiting-answer" || s.status === "awaiting-approval")) kinds.push("decision");
    if (!task.managerTaskId && !task.finalDelivery?.checking && (task.column === "review" || task.finalDelivery?.pendingId || task.commissionedReview) || list.some(s => s.status === "awaiting-review")) kinds.push("review");
    if (term?.runState === "failed" || term?.runState === "needs-reconciliation" || list.some(s => s.status === "error" || s.status === "interrupted")) kinds.push("issue");
    if (!kinds.length || (!manager && !bot)) continue;
    total++;
    // A card can have distinct issues. Within each column it counts only once per owner.
    function include(key: string, title: string, identity?: AttentionGroup["bot"]) {
      const group: AttentionGroup = groups.get(key) ?? { key, title, bot: identity, rows: { decision: [], review: [], issue: [] } };
      for (const kind of kinds) group.rows[kind].push(row);
      groups.set(key, group);
    }
    if (manager) include("lead/" + manager.id, manager.title || "未命名主控");
    if (bot) include("bot/" + bot.id, bot.name, bot);
  }
  return { projects, total, groups: [...groups.values()].sort((a, b) => Number(!!a.bot) - Number(!!b.bot)) };
}
