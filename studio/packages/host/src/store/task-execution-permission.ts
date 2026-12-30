import { TASK_PLAN_EXECUTION_PERMISSIONS, type Id, type Session, type TaskPlanExecutionPermission } from "@amo-studio/protocol";
import type { Store } from "./store.js";
import { AUTO_ASSISTANT_PREFIX, TASK_EXECUTOR_PREFIX } from "./kv-keys.js";

const executionPermissionKey = (taskId: Id) => `task.execution-permission:${taskId}`;
const executionNetworkKey = (taskId: Id) => `task.execution-network:${taskId}`;

/** AMO assistants are main sessions, unlike a runtime's native subagents. A conversation opened for the person has no startedBy. */
export function isManagedPeer(store: Store, session: Pick<Session, "taskId" | "startedBy"> & { id?: Id }): boolean {
  if (!session.taskId || !session.startedBy) return false;
  // An automatic assistant keeps the same read-only tools, even on an otherwise unmanaged task.
  if (session.id && store.getKv(AUTO_ASSISTANT_PREFIX + session.id)) return true;
  const task = store.getTask(session.taskId);
  return !!task?.managerTaskId && !task.lead;
}

/** The launcher and the session UI must agree about which Claude processes load external MCP servers. */
export function claudeAmoOnly(store: Store, session: Pick<Session, "runtime" | "taskId" | "startedBy" | "botLeadTerm">): boolean {
  if (session.runtime !== "claude" || !session.taskId) return false;
  const task = store.getTask(session.taskId);
  return !!(task?.lead || task?.botId || session.botLeadTerm || store.getKv(TASK_EXECUTOR_PREFIX + session.taskId) ||
    taskExecutionPermission(store, session.taskId) || isManagedPeer(store, session));
}

export function taskExecutionPermission(store: Store, taskId: Id | null): TaskPlanExecutionPermission | undefined {
  const value = taskId ? store.getKv(executionPermissionKey(taskId))?.value : undefined;
  if (value === "full-access") return "workspace-write";
  return TASK_PLAN_EXECUTION_PERMISSIONS.find((permission) => permission === value);
}

/** One indexed prefix range for a checkout-wide conflict check, instead of one query per card. */
export function writableExecutionTaskIds(store: Store): Set<Id> {
  const prefix = executionPermissionKey("");
  return new Set(store.listKv(prefix).filter(row => row.value === "workspace-write" || row.value === "full-access").map(row => row.key.slice(prefix.length)));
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
