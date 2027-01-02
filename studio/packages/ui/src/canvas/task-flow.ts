import type { SessionStatus, Task, TaskResult, TaskWorkflowSummaryRow } from "@amo-studio/protocol";

export interface TaskFlow {
  state: "running" | "submitted" | "blocked" | "returned" | "waiting" | "error" | "accepted" | "ready";
  label: string;
  direction?: "forward";
}

/** Delivery records, rather than an idle/completed session, establish acceptance. */
export function managementFlow(task: Task, status: SessionStatus | null, result?: Pick<TaskResult, "managerTaskId" | "state">, hasQuestion = false, blocker?: string): TaskFlow | null {
  if (task.archivedAt) return null;
  if (hasQuestion) return { state: "waiting", label: "待主控答复" };
  if (status === "awaiting-approval" || status === "awaiting-answer" || status === "awaiting-review") return { state: "waiting", label: status === "awaiting-approval" ? "待批准" : status === "awaiting-answer" ? "等待回答" : "待审阅" };
  if (status === "error" || status === "interrupted") return { state: "error", label: status === "error" ? "运行出错" : "已中断" };
  const current = result?.managerTaskId === task.managerTaskId ? result : undefined;
  if (current?.state === "submitted") return blocker ? { state: "blocked", label: "验收受阻" } : { state: "submitted", label: "待主控验收" };
  if (current?.state === "returned") return status === "running"
    ? { state: "running", label: "重新执行中", direction: "forward" }
    : { state: "returned", label: "退回修改" };
  if (status === "running") return { state: "running", label: "执行中", direction: "forward" };
  if (current?.state === "accepted" && task.column === "done") return { state: "accepted", label: "已验收" };
  return null;
}

/** Cards, lines and radar must agree even while the summary is catching up with a task event. */
export function canvasDelivery(task: Task, status: SessionStatus | null, row: TaskWorkflowSummaryRow | undefined, pendingUserReview: boolean, hasQuestion: boolean) {
  const result = row?.latestResult;
  const current = result && !result.withdrawn && result.managerTaskId === (task.managerTaskId ?? null) && row.column === task.column ? result : undefined;
  const submitted = task.managerTaskId && current?.state === "submitted" && task.column === "review";
  const blocker = submitted ? row?.checkBlocker : undefined;
  const deliveryLabel = task.finalDelivery?.checking ? "核对交付中" : current?.state === "delivered" && task.column === "done" ? current.recognizedAt ? "已认可" : "已交付"
    : pendingUserReview && task.column === "review" ? "待你验收" : blocker ? "验收受阻" : submitted ? "待主控验收" : current && row?.acceptedCurrent ? "已验收" : undefined;
  const flow = task.managerTaskId ? managementFlow(task, status, current, hasQuestion, blocker?.message) : null;
  return { flow, deliveryLabel, blocker };
}

/**
 * `waiting` (2026-11-17, plans/done/task-dependencies.md): the Host's word on whether `from` is finished for `to` — a managed one
 * once its own direct manager accepted it, one without a manager once done; until that is known, its column decides.
 */
export function dependencyFlow(from: Task, to: Task, status: SessionStatus | null, waiting?: boolean): TaskFlow | null {
  if (from.archivedAt || to.archivedAt || to.column === "done") return null;
  // A downstream task can run independently; do not imply an unfinished prerequisite has handed over.
  if (waiting ?? from.column !== "done") return { state: "waiting", label: "等待前置" };
  if (status === "running") return { state: "running", label: "后续执行中", direction: "forward" };
  return { state: "ready", label: "前置已完成" };
}

export function latestTaskResults(results: readonly TaskResult[]): Map<string, TaskResult> {
  const latest = new Map<string, TaskResult>();
  for (const result of results) {
    const old = latest.get(result.taskId);
    if (!old || result.createdAt >= old.createdAt) latest.set(result.taskId, result);
  }
  return latest;
}
