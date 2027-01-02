import type { Id, Task, TaskResult } from "@amo-studio/protocol";
import type { RootDeliveryHook, RootDeliverySummary } from "./RootDeliveryReview.js";

export function rootReviewGate(delivery: RootDeliveryHook, resultId: Id | undefined) {
  const gate = delivery.workflow.rootReviewGate;
  return gate?.resultId === resultId ? gate : undefined;
}

export function reviewableDelivery(delivery: RootDeliverySummary, resultId: Id | null): TaskResult | null {
  const pending = delivery.pendingReview;
  return delivery.isRoot && pending && pending.id === resultId ? pending : null;
}

/** Only the open dialog may offer to apply the latest isolated changes. This is never pending work. */
export function optionalAdoption(delivery: RootDeliverySummary): TaskResult | null {
  const { root, latestRootResult: report } = delivery;
  return delivery.isRoot && root?.column === "done" && !root.remote && !root.archivedAt && !root.managerTaskId &&
    report?.taskId === root.id && report.state === "delivered" && !report.withdrawn && !report.reopened &&
    report.botDelivery?.status === "pending" ? report : null;
}

export function deliveryChildRows(delivery: RootDeliveryHook) {
  const stale = new Set(delivery.workflow.staleResultIds);
  const pinnedIds = delivery.pendingReview?.includedResultIds;
  const pinned = new Set(pinnedIds);
  const submitted = new Map(delivery.pendingReview?.worktrees?.flatMap(tree => tree.resultId ? [[tree.taskId, tree.resultId] as const] : []));
  const versions = new Map<Id, number>();
  const counts = new Map<Id, number>();
  for (const result of delivery.workflow.results) {
    const count = (counts.get(result.taskId) ?? 0) + 1;
    counts.set(result.taskId, count);
    versions.set(result.id, count);
    if (pinned.has(result.id)) submitted.set(result.taskId, result.id);
  }
  return delivery.childLatest.map(({ task, result }) => {
    const submittedId = submitted.get(task.id);
    const original = submittedId && submittedId !== result?.id ? delivery.workflow.results.find(item => item.id === submittedId) : undefined;
    let blocker = "";
    if (result?.reopened || (result?.state === "returned" && task.column !== "done" && result.reviewedBy !== "manager")) blocker = "任务已重开，原交付已失效";
    else if (!result) blocker = "尚未提交交付";
    else if (result.managerTaskId !== task.managerTaskId || stale.has(result.id) || result.withdrawn) blocker = "交付依据或归属已失效，须由主控重新核对";
    else if (result.state === "returned") blocker = "已退回，等待下级重新提交";
    else if (result.state !== "accepted" || (pinnedIds && result.reviewedBy !== "manager")) blocker = "尚未由直属主控验收";
    else if (task.column !== "done") blocker = "任务已重开，原交付已失效";
    else if ((submittedId && submittedId !== result.id) || (pinnedIds && !pinned.has(result.id))) blocker = "交付依据或归属已失效，须由主控重新核对";
    return { task, result, blocker, version: result ? versions.get(result.id) : undefined, originalVersion: original ? versions.get(original.id) : undefined };
  });
}

export function resultChecks(result: TaskResult | null | undefined) {
  return result?.planeBotVerification?.acceptanceChecks ?? result?.acceptanceChecks;
}

export function rootAcceptanceBlockers(delivery: RootDeliveryHook): string[] {
  const current = delivery.pendingReview;
  if (!current) return [];
  const blockers = new Set(rootReviewGate(delivery, current.id)?.blockers);
  if (delivery.error) blockers.add("交付状态读取失败，请重新核对后再确认");
  if (delivery.workflow.staleResultIds?.includes(current.id)) blockers.add("本版交付依据已失效，请主控重新提交");
  const checkResult = (task: Task | null, result: TaskResult | null) => {
    for (const check of resultChecks(result) ?? []) {
      if (check.status === "failed") blockers.add(`${task?.title || "本次交付"} · ${check.criterion}未通过`);
      else if (!check.detail?.trim()) blockers.add(`${task?.title || "本次交付"} · ${check.criterion}缺少核验说明`);
    }
  };
  checkResult(delivery.root, current);
  for (const child of deliveryChildRows(delivery)) {
    if (child.blocker) blockers.add(`${child.task.title || "未命名任务"} · ${child.blocker}`);
    else checkResult(child.task, child.result);
  }
  return [...blockers];
}
