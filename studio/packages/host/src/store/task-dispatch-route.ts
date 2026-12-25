import type { DispatchEvent, DispatchHistory, Id, SessionItem, TaskResult } from "@amo-studio/protocol";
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

const historyKey = (taskId: Id) => `task.dispatch-history:${taskId}`;

export function dispatchHistory(store: Store, taskId: Id): DispatchHistory | undefined {
  const value = store.getKv(historyKey(taskId))?.value;
  return value ? JSON.parse(value) : undefined;
}

export function recordDispatch(store: Store, taskId: Id, event: DispatchEvent, resultId?: Id): void {
  const history = dispatchHistory(store, taskId) ?? { pending: [], rounds: {} };
  const events = resultId ? (history.rounds[resultId] ??= { events: [] }).events : history.pending;
  if (events.some(e => e.id === event.id) || Object.values(history.rounds).some(round => round.events.some(e => e.id === event.id))) return;
  events.push(event);
  store.setKv(historyKey(taskId), JSON.stringify(history));
}

/** Only delivered work enters a round. A queued relay may arrive after a submission or expire altogether. */
export function observeDispatch(store: Store, item: SessionItem): void {
  if (item.type === "user" && item.id.startsWith("i-relay-") && (!item.delivery || item.delivery === "waiting")) {
    const relay = store.getRelay(item.id.slice("i-relay-".length).split("-context-")[0]!);
    if (!relay || (relay.purpose !== "work" && relay.purpose !== "reopen") || !assignmentOf(store, relay.toTaskId)) return;
    recordDispatch(store, relay.toTaskId, { id: relay.id, sessionId: item.sessionId, kind: relay.purpose, text: relay.text, at: new Date().toISOString() });
  } else if (item.type === "turn" && item.retry && item.messagePurpose !== "inquiry" && item.messagePurpose !== "notification") {
    const session = store.getSession(item.sessionId);
    if (!session?.taskId || session.kind !== "main" || session.startedBy || !assignmentOf(store, session.taskId)) return;
    recordDispatch(store, session.taskId, { id: item.id + "/" + item.retry.attempt, sessionId: item.sessionId, kind: "retry", attempt: item.retry.attempt, at: new Date().toISOString() });
  }
}

/** Runs inside the submission transaction. Resubmission and holder changes cannot move earlier records. */
export function closeDispatchRound(store: Store, result: TaskResult, owner?: { name: string; avatar?: string | null }): void {
  const existing = dispatchHistory(store, result.taskId);
  if (!existing && !owner && !assignmentOf(store, result.taskId)) return;
  const history: DispatchHistory = existing ?? { pending: [], rounds: {} };
  if (history.rounds[result.id]) return;
  history.rounds[result.id] = { events: history.pending, ...(owner && { bot: { name: owner.name, avatar: owner.avatar } }) };
  history.pending = [];
  store.setKv(historyKey(result.taskId), JSON.stringify(history));
}
