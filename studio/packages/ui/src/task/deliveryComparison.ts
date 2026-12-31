import { diffLines } from "diff";
import type { TaskResult, TaskWorkflow } from "@amo-studio/protocol";

export function deliveryText(result: TaskResult, workflow: Pick<TaskWorkflow, "submissionReplies">) {
  const body = result.deliveryBody || workflow.submissionReplies?.[result.id];
  return body?.trim() ? { source: body, label: result.deliveryBody ? "交付正文" : "原任务回复" } : { source: result.summary, label: "交付摘要" };
}

export interface DeliveryChange { before: string; after: string; changed: boolean }

// 相邻的删除和新增属于同一次改写。按连续段落对齐，避免长文逐行挂载数万个节点。
export function compareDeliveryText(before: string, after: string): DeliveryChange[] | null {
  const normalize = (value: string) => value.replace(/\r\n?/g, "\n");
  const left = normalize(before), right = normalize(after);
  if (left === right) return [{ before: left, after: right, changed: false }];
  // 大量完全不同的行会让精确比较占住界面。超限时仍可并排查看原文。
  if (left.length + right.length > 500_000) return null;
  const changes = diffLines(left, right, { maxEditLength: 2000, timeout: 80 });
  if (!changes) return null;
  const rows: DeliveryChange[] = [];
  for (const change of changes) {
    const changed = !!(change.added || change.removed);
    const prev = rows.at(-1);
    const row = prev && changed && prev.changed ? prev : { before: "", after: "", changed };
    if (row !== prev) rows.push(row);
    if (!change.added) row.before += change.value;
    if (!change.removed) row.after += change.value;
  }
  return rows;
}
