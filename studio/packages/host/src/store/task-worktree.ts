import type { Id, WorktreeCheckoutMode } from "@amo-studio/protocol";
import { keptInPlace, leadTreeOwner, leadTreeRoot } from "./lead-tree.js";
import type { Store } from "./store.js";
import { workOrder, type WorkOrder } from "./work-order.js";

export const TASK_WORKTREE_PREFIX = "taskplans.worktree:";
export const sharedTreeKey = (scope: WorkOrder): Id => `${scope.rootTaskId}:${scope.planHash}`;
export function leadTreeKey(rootId: Id, workspaceId: Id): Id {
  return `lead:${rootId}:${workspaceId}`;
}
export function resolvedLeadTreeKey(store: Store, rootId: Id, workspaceId: Id): Id {
  return leadTreeKey(leadTreeOwner(store, rootId, workspaceId), workspaceId);
}

/** Allocation and instructions must resolve the same owner, including checkouts retained from older leads. */
export function taskWorktreeOwner(store: Store, taskId: Id): Id {
  const root = leadTreeRoot(store, taskId);
  // A card made top lead keeps its old checkout as evidence and reads in its new shared tree.
  if (store.getKv(TASK_WORKTREE_PREFIX + taskId) && root?.id !== taskId) return taskId;
  const scope = workOrder(store, taskId);
  if (scope?.sharedTree) {
    const member = scope.hasMember(taskId);
    // A pre-2026-12-02 shared checkout leaves its leads in the project. A lead's tree includes them.
    if (scope.leadTree ? member || taskId === scope.rootTaskId : member && !store.getTask(taskId)?.lead) return sharedTreeKey(scope);
  }
  const task = store.getTask(taskId);
  if (root && task && (task.id === root.id || !keptInPlace(store, taskId))) return resolvedLeadTreeKey(store, root.id, task.workspaceId);
  if (!root && task && !task.managerTaskId && !task.lead) {
    // A relay may have attached this ordinary task's checkout to a shared manager.
    const shared = leadTreeKey(task.id, task.workspaceId);
    if (store.getKv(TASK_WORKTREE_PREFIX + shared)) return shared;
  }
  return taskId;
}

/** Older records only have sparsePaths (including []). A missing record may mean the task stayed in place. */
export function readTaskCheckoutMode(store: Store, taskId: Id): WorktreeCheckoutMode | undefined {
  const value = store.getKv(TASK_WORKTREE_PREFIX + taskWorktreeOwner(store, taskId))?.value;
  if (!value) return;
  const spec = JSON.parse(value) as { mode?: WorktreeCheckoutMode; sparsePaths?: string[] };
  return spec.mode ?? (Array.isArray(spec.sparsePaths) ? "sparse" : "full");
}
