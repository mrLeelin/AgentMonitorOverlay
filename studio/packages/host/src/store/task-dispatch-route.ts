import type { Id } from "@amo-studio/protocol";
import type { Store } from "./store.js";

// Bot 持卡 step 1 (2026-12-11): the 主控派工组 route a lead picked for a card, kept so each delivery records which
// route produced it (交付统计按「Bot + 模型 + 路线」). Written once at acceptance; an unrouted card has none.
const dispatchRouteKey = (taskId: Id) => `task.dispatch-route:${taskId}`;
export const ROUTE_DECLINE_KEY = "task.route-decline:";

export function taskDispatchRoute(store: Store, taskId: Id): string | undefined {
  return store.getKv(dispatchRouteKey(taskId))?.value || undefined;
}

export function setTaskDispatchRoute(store: Store, taskId: Id, key: string, declineReason?: string): void {
  store.setKv(dispatchRouteKey(taskId), key);
  if (declineReason) store.setKv(ROUTE_DECLINE_KEY + taskId, declineReason);
}

// Store the accepted assignment before the start queue consumes firstMessage. Never include injected
// agent context, runtime instructions or dependency reports in the local review UI.
const assignmentKey = (taskId: Id) => `task.assignment:${taskId}`;
export function saveAssignment(store: Store, taskId: Id, text: string): void {
  store.setKv(assignmentKey(taskId), text);
}

export function assignmentOf(store: Store, taskId: Id): string | undefined {
  return store.getKv(assignmentKey(taskId))?.value;
}
