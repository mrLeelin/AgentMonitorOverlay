import { TASK_PLAN_EXECUTION_PERMISSIONS, type Id, type TaskPlanExecutionPermission } from "@amo-studio/protocol";
import type { Store } from "./store.js";

const executionPermissionKey = (taskId: Id) => `task.execution-permission:${taskId}`;

export function taskExecutionPermission(store: Store, taskId: Id | null): TaskPlanExecutionPermission | undefined {
  const value = taskId ? store.getKv(executionPermissionKey(taskId))?.value : undefined;
  if (value === "full-access") return "workspace-write";
  return TASK_PLAN_EXECUTION_PERMISSIONS.find((permission) => permission === value);
}

export function setTaskExecutionPermission(store: Store, taskId: Id, permission: TaskPlanExecutionPermission): void {
  store.setKv(executionPermissionKey(taskId), permission);
}
