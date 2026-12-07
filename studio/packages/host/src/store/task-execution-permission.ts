import { TASK_PLAN_EXECUTION_PERMISSIONS, type Id, type TaskPlanExecutionPermission } from "@amo-studio/protocol";
import type { Store } from "./store.js";

const executionPermissionKey = (taskId: Id) => `task.execution-permission:${taskId}`;
const executionNetworkKey = (taskId: Id) => `task.execution-network:${taskId}`;

export function taskExecutionPermission(store: Store, taskId: Id | null): TaskPlanExecutionPermission | undefined {
  const value = taskId ? store.getKv(executionPermissionKey(taskId))?.value : undefined;
  if (value === "full-access") return "workspace-write";
  return TASK_PLAN_EXECUTION_PERMISSIONS.find((permission) => permission === value);
}

export function setTaskExecutionPermission(store: Store, taskId: Id, permission: TaskPlanExecutionPermission): void {
  store.setKv(executionPermissionKey(taskId), permission);
}

export function taskExecutionNetworkAccess(store: Store, taskId: Id | null, workspaceId?: Id): boolean {
  const task = taskId ? store.getTask(taskId) : undefined;
  if (!task?.managerTaskId || task.lead || task.remote || (workspaceId !== undefined && workspaceId !== task.workspaceId)) return false;
  if (store.getKv(executionNetworkKey(task.id))?.value !== task.managerTaskId) return false;
  const manager = store.getTask(task.managerTaskId);
  return !!manager?.lead && !manager.archivedAt && taskExecutionPermission(store, task.id) === "workspace-write";
}

export function setTaskExecutionNetworkAccess(store: Store, taskId: Id, managerTaskId: Id | null): void {
  if (managerTaskId) store.setKv(executionNetworkKey(taskId), managerTaskId);
  else store.deleteKv(executionNetworkKey(taskId));
}
