import { expect, it } from "vitest";
import type { DecisionRequest, Session, Task } from "@amo-studio/protocol";
import { navTasks } from "./navTasks.js";

const task = (id: string, patch: Partial<Task>): Task => ({
  id, title: id, workspaceId: "w", topicId: null, column: "doing", createdAt: "0", updatedAt: "0", archivedAt: null, ...patch,
});
const bot = { id: "b", name: "小白", profileId: "p" };
const tasks = [
  task("lead", { title: "主控", lead: true }),
  task("one", { managerTaskId: "lead", holderBot: bot, column: "review" }),
  task("two", { managerTaskId: "lead", executorBot: bot }),
  task("chat", { botId: "b" }),
  task("old", { archivedAt: "1", managerTaskId: "lead" }),
];
const session = (id: string, status: Session["status"], patch: Partial<Session> = {}) =>
  ({ taskId: "one", id, status, kind: "main", updatedAt: id, ...patch }) as Session;
const decision = { state: "open", taskId: "one", sessionId: "1" } as DecisionRequest;

it("separates urgency and latest human destination, falls back to task for delegated-only rows", () => {
  const sessions = [session("1", "error"), session("2", "idle", { kind: "fork" }), session("3", "running", { startedBy: "1" }),
    session("4", "awaiting-approval", { kind: "sub" }), session("5", "idle", { botConversation: true }), session("6", "idle", { reportTo: "1" }),
    session("7", "awaiting-approval", { archivedAt: "7" }), session("8", "interrupted", { taskId: "two", startedBy: "1" })];
  const rows = navTasks(tasks, sessions, []).projects.get("w")!;
  expect(rows.map(r => [r.task.id, r.status, r.recent?.id])).toEqual([["lead", null, undefined], ["one", "awaiting-approval", "2"], ["two", "interrupted", undefined]]);
  expect(navTasks(tasks, [sessions[6]!], []).projects.get("w")![1]).toMatchObject({ status: null, recent: undefined });
});

it("deduplicates per owner/category and globally, drops archived and resolved signals on refresh", () => {
  const errors = [session("4", "error", { taskId: "two" }), session("5", "interrupted", { taskId: "two" })];
  const first = navTasks(tasks, [session("1", "awaiting-answer"), session("2", "awaiting-review"), ...errors, session("6", "error", { taskId: "old" })], [decision, decision]);
  expect(first.total).toBe(2);
  expect(first.groups.map(g => g.key)).toEqual(["lead/lead", "bot/b"]);
  for (const g of first.groups) expect(Object.values(g.rows).map(rows => rows.map(row => row.task.id))).toEqual([["one"], ["one"], ["two"]]);
  const next = navTasks(tasks.map(t => ({ ...t, column: "doing" })), [session("1", "idle", { archivedAt: "1" })], [decision, { ...decision, state: "answered" }]);
  expect(next.groups).toEqual([]);
  expect(next.total).toBe(0);
});
