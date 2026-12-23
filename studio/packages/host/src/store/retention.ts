import { PLANE_WORKTREE_RETENTION_DAYS, type PlaneWorktreeRetentionDays } from "@amo-studio/protocol";
import type { Store } from "./store.js";

export const PLANE_WORKTREE_RETENTION_KEY = "settings:plane-worktree-retention-days";
export const UNITY_FRAME_RETENTION_KEY = "settings:unity-frame-retention-days";
export function unityFrameRetentionDays(store: Store): PlaneWorktreeRetentionDays | null {
  const saved = store.getKv(UNITY_FRAME_RETENTION_KEY)?.value;
  if (saved === undefined) return 30;
  return PLANE_WORKTREE_RETENTION_DAYS.find(days => String(days) === saved) ?? null;
}
export function planeWorktreeRetentionDays(store: Store): PlaneWorktreeRetentionDays | null {
  const saved = store.getKv(PLANE_WORKTREE_RETENTION_KEY)?.value;
  return PLANE_WORKTREE_RETENTION_DAYS.find((days) => String(days) === saved) ?? null;
}

/** Keep evidence when the order is still open or ownership can no longer be matched. */
export function orderRetainsEvidence(store: Store, jobId: string, taskId: string, task = store.getTask(taskId)): boolean {
  const job = store.db.prepare("SELECT root_task_id, archived_at, sent_result_id FROM plane_bot_jobs WHERE id = ?").get(jobId) as { root_task_id?: string; archived_at?: string; sent_result_id?: string } | undefined;
  return !!job && !job.archived_at && (!task || job.root_task_id !== taskId || !task.archivedAt && !job.sent_result_id);
}
