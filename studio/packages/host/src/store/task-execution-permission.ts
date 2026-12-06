import type { Id, TaskPlanExecutionPermission } from "@amo-studio/protocol";
import type { Store } from "./store.js";

const executionPermissionKey = (taskId: Id) => `task.execution-permission:${taskId}`;

export function taskExecutionPermission(store: Store, taskId: Id | null): TaskPlanExecutionPermission | undefined {
  const value = taskId ? store.getKv(executionPermissionKey(taskId))?.value : undefined;
  return value === "read-only" || value === "workspace-write" ? value : undefined;
}

export function setTaskExecutionPermission(store: Store, taskId: Id, permission: TaskPlanExecutionPermission): void {
  store.setKv(executionPermissionKey(taskId), permission);
}
