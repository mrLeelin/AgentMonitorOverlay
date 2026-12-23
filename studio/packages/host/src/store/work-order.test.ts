import { afterEach, beforeEach, expect, it } from "vitest";
import { isOrderOwnedTask, orderChatForRoot, orderWorkerSession, orderWorkerWorkspaceId, isOrderSession } from "./work-order-identity.js";
import { gorillaBoardSource, planeTicketChatId } from "@amo-studio/protocol";
import { Store } from "./store.js";
import { activeRootOrder, hasOpenBotOrders, ordersForPatrol, transferRootOrder } from "./work-order.js";

let store: Store;
let workspaceId: string;
beforeEach(() => {
  store = new Store(":memory:");
  workspaceId = store.addWorkspace({ name: "orders", path: "C:/sandbox/orders" }).id;
});
afterEach(() => store.close());

function add(id: string, root: string | null, source = gorillaBoardSource("pj_orders01"), item = "{}", error: string | null = null) {
  store.db.prepare(`INSERT INTO plane_bot_jobs
    (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data, root_task_id, error)
    VALUES (?, ?, ?, 'viewer', ?, 'owner', ?, '', ?, ?, ?)`).run(id, "req-" + id, source, "card-" + id, workspaceId, item, root, error);
}

it("purges only the matching worker and root orders inside the task transaction", () => {
  const root = store.createTask({ title: "root", workspaceId });
  const worker = store.createTask({ title: "worker", workspaceId });
  const retained = store.createTask({ title: "retained", workspaceId });
  add("root-order", root.id);
  add("retained-order", retained.id);
  add("legacy-worker", null);
  store.db.prepare("UPDATE plane_bot_jobs SET task_id = ? WHERE id = 'legacy-worker'").run(worker.id);
  const purge = () => store.purge({ taskIds: [root.id, worker.id], sessionIds: [], workspaceIds: [], topicIds: [] });
  const orders = () => store.db.prepare("SELECT id FROM plane_bot_jobs ORDER BY id").all();
  const before = orders();
  expect(() => store.transaction(() => { purge(); throw new Error("rollback"); })).toThrow("rollback");
  expect(orders()).toEqual(before);
  expect(store.getTask(worker.id)).toBeDefined();
  purge();
  expect(orders()).toEqual([{ id: "retained-order" }]);
  expect(store.getTask(retained.id)).toBeDefined();
  expect(store.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

it("keeps legacy root transfer in the caller's transaction, with no duplicate or declined transfer", () => {
  const task = store.createTask({ title: "Root", workspaceId });
  add("first", task.id, "legacy");
  expect(hasOpenBotOrders(store, "owner")).toBe(false);
  expect(transferRootOrder(store, task.id, "owner")).toBeUndefined();
  expect(() => store.transaction(() => {
    expect(transferRootOrder(store, task.id, "next")).toBe("card-first");
    throw new Error("failed term");
  })).toThrow("failed term");
  expect(activeRootOrder(store, task.id)).toEqual({ id: "first", itemId: "card-first", botId: "owner" });
  expect(transferRootOrder(store, task.id, "next")).toBe("card-first");
  expect(activeRootOrder(store, task.id)?.botId).toBe("next");
  store.db.prepare("UPDATE plane_bot_jobs SET declined_at = 'closed'").run();
  expect(activeRootOrder(store, task.id)).toBeUndefined();
  expect(transferRootOrder(store, task.id, "other")).toBeUndefined();
});

it("protects pending intake and distinguishes topic archival from explicit order archival", () => {
  const topic = store.createTopic({ title: "Intake" });
  const task = store.createTask({ title: "Root", workspaceId, topicId: topic.id });
  add("first", null);
  expect(hasOpenBotOrders(store, "owner")).toBe(true);
  expect(hasOpenBotOrders(store, "other")).toBe(false);
  store.db.prepare("UPDATE plane_bot_jobs SET root_task_id = ?").run(task.id);
  expect(hasOpenBotOrders(store, "owner")).toBe(true);
  store.updateTopic(topic.id, { archivedAt: new Date().toISOString() });
  expect(hasOpenBotOrders(store, "owner")).toBe(false);
  expect(activeRootOrder(store, task.id)?.id).toBe("first");
  store.db.prepare("UPDATE plane_bot_jobs SET archived_at = 'closed'").run();
  expect(activeRootOrder(store, task.id)).toBeUndefined();
  expect(transferRootOrder(store, task.id, "other")).toBeUndefined();
});

it("keeps patrol scoped to the latest ten errors or review tasks even if a title cannot be read", () => {
  for (let i = 0; i < 10; i++) add(String(i), null, undefined, "{}", "error-" + i);
  const task = store.createTask({ title: "Review", workspaceId, column: "review" });
  add("review", task.id, undefined, JSON.stringify({ number: "#31", title: "Check" }));
  add("bad", null, undefined, "{", "missing title");
  add("legacy", null, "legacy", "{}", "ignored");
  add("closed", null, undefined, "{}", "ignored");
  store.db.prepare("UPDATE plane_bot_jobs SET declined_at = 'closed' WHERE id = 'closed'").run();
  const jobs = ordersForPatrol(store, "owner");
  expect(jobs).toHaveLength(10);
  expect(jobs[0]).toEqual({ taskId: null, number: "", title: "", error: "missing title" });
  expect(jobs[1]).toEqual({ taskId: task.id, number: "#31", title: "Check", error: null });
  expect(jobs.at(-1)?.error).toBe("error-2");
  expect(ordersForPatrol(store, "other")).toEqual([]);
});

it("distinguishes the historical worker, its replacement chat and the manual intake conversation", () => {
  const root = store.createTask({ workspaceId, title: "root", lead: true });
  const worker = store.createTask({ workspaceId, title: "worker", managerTaskId: root.id });
  const bot = store.createTask({ workspaceId, title: "home" });
  add("history", root.id);
  store.db.prepare("UPDATE plane_bot_jobs SET task_id = ?, manual_intake = 1").run(worker.id);
  const chat = (taskId: string, id: string, cwd?: string) => store.createSession({
    id, taskId, topicId: null, parentId: null, kind: "main", runtime: "codex", workspaceId,
    profileId: "fixture", title: id, status: "idle", writer: "workbench", runtimeRef: null, cwd,
  });
  const dedicated = chat(bot.id, planeTicketChatId("history"));
  chat(worker.id, "unbound");
  const next = chat(worker.id, "new", "C:/sandbox/worker");
  expect(orderWorkerWorkspaceId(store, root.id)).toBeUndefined();
  expect(orderWorkerWorkspaceId(store, worker.id)).toBe(workspaceId);
  expect(orderWorkerSession(store, worker.id, workspaceId)?.id).toBe(next.id);
  expect(orderWorkerSession(store, worker.id, "other")).toBeUndefined();
  expect(orderChatForRoot(store, root.id)?.id).toBe(dedicated.id);
  expect(isOrderOwnedTask(store, bot.id)).toBe(false);
  expect(isOrderSession(store, dedicated.id)).toBe(true);
  store.db.prepare("UPDATE plane_bot_jobs SET archived_at = 'closed'").run();
  expect(orderChatForRoot(store, root.id)).toBeUndefined();
  expect(isOrderSession(store, next.id)).toBe(true);
  expect(isOrderOwnedTask(store, root.id)).toBe(true);
});
