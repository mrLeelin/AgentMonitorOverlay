import type { Id, StateSnapshot, Task } from "@amo-studio/protocol";
import { useTaskFlow } from "../canvas/useTaskFlow.js";
import type { HostLink } from "../host/client.js";

export type LeadReviewAttention = { task: Task; resultId: Id; sessionId: Id };

export function useLeadAttention(link: HostLink, state: StateSnapshot | null): LeadReviewAttention[] {
  return useLeadWorkStatus(link, state).reviews;
}

export function useLeadWorkStatus(link: HostLink, state: StateSnapshot | null) {
  const tasks = state?.tasks ?? [];
  const roots = tasks.filter((task) => task.column === "review" && task.lead && !task.managerTaskId && !task.archivedAt && !task.remote && task.botLead?.kind === "appointed" && !!task.topicId &&
    state?.topics.some((topic) => topic.id === task.topicId && !topic.archivedAt));
  const flow = useTaskFlow(link, tasks, null, roots.map((root) => root.id));
  const reviews: LeadReviewAttention[] = [];
  const unfinished = new Set<Id>();
  for (const task of roots) {
    const resultId = flow.homes.get(task.id)?.pendingUserReviewResultId;
    const row = flow.rows.get(task.id);
    if (resultId && row?.latestResult?.id === resultId) reviews.push({ task, resultId, sessionId: row.latestResult.sessionId });
    else if (row && row.latestResult?.state !== "accepted") unfinished.add(task.id);
  }
  return { reviews, unfinished };
}
