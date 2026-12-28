import { createHash } from "node:crypto";
import { teamSchema } from "./team-schema.js";
import { botSchema } from "./bot-schema.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyCanvas, type CanvasDoc, type Session, type SessionGoal, type SessionItem } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { MIGRATIONS } from "./migrations.js";
import { Store, StoreTooNewError } from "./store.js";

const open: Store[] = [];
const dirs: string[] = [];
afterEach(() => {
  while (open.length) open.pop()!.close();
  while (dirs.length) removeTempDir(dirs.pop()!);
});

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "amo-studio-test-store-"));
  dirs.push(dir);
  return join(dir, "studio.db");
}

function makeStore(path = ":memory:"): Store {
  let tick = 0;
  // Deterministic, strictly increasing timestamps keep ordering assertions stable.
  const store = new Store(path, () => new Date(Date.UTC(2026, 9, 12, 10, 0, tick++)));
  open.push(store);
  return store;
}

it("discards provisional delivery data when SQLite rolls back automatically on a full database", () => {
  const store = makeStore(), key = "task-results:full";
  store.setKv(key, "old");
  // Limit just this memory database to its existing pages. Do not consume space on the host disk.
  const pages = Number(store.db.prepare("PRAGMA page_count").get()!.page_count);
  store.db.exec("PRAGMA max_page_count=" + pages);
  expect(() => store.transaction(() => {
    store.setKv(key, "new");
    expect(store.cachedKv(key)?.value).toBe("new");
    store.setKv("large-write", "x".repeat(2 * 1024 * 1024));
  })).toThrow(expect.objectContaining({ errcode: 13 }));
  expect(store.db.isTransaction).toBe(false);
  expect(store.getKv(key)?.value).toBe("old");
  expect(store.cachedKv(key)?.value).toBe("old");
  store.db.exec("PRAGMA max_page_count=" + (pages + 512));
  store.transaction(() => store.setKv(key, "retry"));
  expect(store.cachedKv(key)?.value).toBe("retry");
});

it("reuses the fixed task and session queries while observing writes, deletions and rollbacks", () => {
  const dbPath = tempDbPath(), store = makeStore(dbPath);
  const workspace = store.addWorkspace({ name: "项目", path: dirname(dbPath) });
  const task = store.createTask({ workspaceId: workspace.id, title: "准备" });
  const spy = vi.spyOn(store.db, "prepare");
  try {
    for (let i = 0; i < 12; i++) {
      expect(store.getTask(task.id)?.title).toBe("准备");
      expect(store.listSessions({ taskId: task.id })).toEqual([]);
    }
    expect(spy.mock.calls.filter(([sql]) => sql.includes("WHERE t.id = ?")).length).toBeLessThanOrEqual(1);
    expect(spy.mock.calls.filter(([sql]) => sql.includes("WHERE sessions.task_id = ?")).length).toBeLessThanOrEqual(1);
    store.updateTask(task.id, { title: "新标题" });
    expect(store.getTask(task.id)?.title).toBe("新标题");
    const other = makeStore(dbPath);
    const key = "task-results:" + task.id;
    expect(store.cachedKv(key)).toBeUndefined();
    other.setKv(key, "first");
    expect(store.cachedKv(key)?.value).toBe("first");
    expect(() => store.transaction(() => {
      store.setKv(key, "discarded");
      expect(store.cachedKv(key)?.value).toBe("discarded");
      throw new Error("rollback");
    })).toThrow("rollback");
    expect(store.cachedKv(key)?.value).toBe("first");
    other.deleteKv(key);
    expect(store.cachedKv(key)).toBeUndefined();
  } finally { spy.mockRestore(); }
});

// These fixtures rewind the migration ledger and must drop the corresponding v67 field as well.
function removeCheckoutMode(store: Store): void {
  store.db.exec("ALTER TABLE plane_bot_jobs DROP COLUMN checkout_mode");
}

function removeBotReplyAttentionSchema(store: Store): void {
  removeCheckoutMode(store);
  // These fixtures replay migrations 62 and 63. Keeping the v63 table would add effort twice.
  store.db.exec("DROP TABLE tm_preferences; ALTER TABLE sessions DROP COLUMN previous_attention_at; ALTER TABLE sessions DROP COLUMN reply_reported;");
}

function removePlaneManagedSchema(store: Store): void {
  removeBotReplyAttentionSchema(store);
  store.db.exec(`
    DROP TABLE gorilla_board_dispatches;
    DROP TABLE local_gorilla_board_links;
    ALTER TABLE sessions DROP COLUMN pending_handoff;
    ALTER TABLE tasks DROP COLUMN lead_mode;
    DROP TABLE plane_bot_run_queue;
    ALTER TABLE plane_bot_jobs DROP COLUMN archived_at;
    ALTER TABLE plane_bot_jobs DROP COLUMN start_branch;
    ALTER TABLE plane_bot_jobs DROP COLUMN use_worktree;
    ALTER TABLE plane_bot_jobs DROP COLUMN manual_intake;
    DROP TABLE plane_bot_managed_members;
    DROP TABLE plane_bot_writebacks;
    DROP TABLE plane_bot_approvals;
    DROP INDEX plane_bot_managed_item;
    DROP INDEX plane_bot_root;
    ALTER TABLE plane_bot_jobs DROP COLUMN planned_project_path;
    ALTER TABLE plane_bot_jobs DROP COLUMN approved_plan_hash;
    ALTER TABLE plane_bot_jobs DROP COLUMN root_task_id;
    DELETE FROM schema_migrations WHERE version >= 45;
  `);
}

function removeLeadAppointmentSchema(store: Store): void {
  removePlaneManagedSchema(store);
  store.db.exec(`
    DROP TABLE studio_bot_lead_continuations;
    DROP TABLE studio_bot_lead_acceptances;
    DROP TABLE studio_bot_lead_operations;
    DROP TABLE studio_bot_lead_sessions;
    DROP TABLE studio_bot_lead_terms;
    DELETE FROM schema_migrations WHERE version >= 43;
  `);
}

/** These fixtures start before migration 36 and replay the Bot and Plane migrations when reopened. */
function removeBotSchema(store: Store): void {
  removeLeadAppointmentSchema(store);
  store.db.exec(`
    ALTER TABLE tasks DROP COLUMN first_message_attachments;
    DROP TABLE plane_bot_native_attempts;
    DROP TABLE plane_bot_jobs;
    DROP TABLE studio_bot_group_chats;
    DROP TABLE studio_bot_group_posts;
    DROP TABLE studio_bot_groups;
    DROP TABLE studio_bot_workers;
    DROP TABLE studio_bot_requests;
    DROP TABLE studio_bots;
    DELETE FROM schema_migrations WHERE version >= 36;
  `);
}

function removePlaneBotCheckSchema(store: Store): void {
  removeLeadAppointmentSchema(store);
  store.db.exec(`
    ALTER TABLE plane_bot_jobs DROP COLUMN check_result_id;
    ALTER TABLE plane_bot_jobs DROP COLUMN check_request_id;
    ALTER TABLE tasks DROP COLUMN first_message_attachments;
    DELETE FROM schema_migrations WHERE version >= 40;
  `);
}

function seed(store: Store) {
  const ws = store.addWorkspace({ path: "C:/sandbox/alpha", name: "alpha" });
  const task = store.createTask({ title: "Retry", workspaceId: ws.id });
  const base = { taskId: task.id, topicId: null, runtime: "codex", profileId: "p", workspaceId: ws.id, title: "", status: "idle", writer: "workbench", runtimeRef: null } as const;
  const main = store.createSession({ ...base, parentId: null, kind: "main" });
  const fork = store.createSession({ ...base, parentId: main.id, kind: "fork" });
  const sub = store.createSession({ ...base, parentId: fork.id, kind: "sub" });
  const other = store.createSession({ ...base, parentId: null, kind: "main" });
  return { ws, task, main, fork, sub, other };
}

const GOAL: SessionGoal = { threadId: "thread-goal", objective: "Complete the assigned task", status: "active", tokenBudget: 50000, tokensUsed: 1234, timeUsedSeconds: 42, createdAt: 1794825600, updatedAt: 1794825642 };

describe("Store", () => {
  it("persists the assistant owner and reply target on the initial session insert", () => {
    const path = tempDbPath(), store = makeStore(path);
    const { main } = seed(store);
    const peer = store.createSession({ taskId: main.taskId, topicId: null, workspaceId: main.workspaceId, parentId: null, kind: "main",
      runtime: main.runtime, profileId: main.profileId, status: "idle", writer: "workbench", title: "核查", runtimeRef: null,
      startedBy: main.id, reportTo: main.id, options: { permission: "read-only" } });
    open.pop()!.close();
    expect(makeStore(path).getSession(peer.id)).toMatchObject({ startedBy: main.id, reportTo: main.id, options: { permission: "read-only" } });
  });

  it("keeps the original schema history and its handover signature after splitting by owner", () => {
    for (const [version, sql] of Object.entries({ ...teamSchema, ...botSchema })) {
      expect(MIGRATIONS[Number(version) - 1], "v" + version).toBe(sql);
    }
    // The resident Host compares this exact serialized history before accepting a live handover.
    expect(createHash("sha256").update(JSON.stringify(MIGRATIONS.slice(0, 63))).digest("hex")).toBe("cc45e3e608bc48e809a3d042d530b430e1591ed62ce4dd608a045c43ffe5eb06");
  });

  it("applies migrations once", () => {
    const path = tempDbPath();
    expect(makeStore(path).schemaVersion()).toBe(MIGRATIONS.length);
    open.pop()!.close();
    expect(makeStore(path).schemaVersion()).toBe(MIGRATIONS.length);
  });

  it("indexes existing tool edits on upgrade and tracks replacements in both directions", () => {
    const path = tempDbPath();
    const old = makeStore(path);
    const { ws, main } = seed(old);
    removeCheckoutMode(old);
    old.db.exec("DROP INDEX items_with_files; DELETE FROM schema_migrations WHERE version >= 64");
    const item = old.appendItem({ type: "tool", name: "edit", status: "completed", summary: "change",
      id: "edit", sessionId: main.id, createdAt: "2026-12-23T00:00:00Z",
      files: [{ path: "a.ts", change: "update", added: 1, removed: 1, diff: "-a\n+b" }] });
    if (item.type !== "tool") throw new Error("expected tool");
    expect(old.listEditItems(main.id, false)).toEqual([item]);
    expect(old.listWorkspaceSessionsWithEdits(ws.id).map(s => s.id)).toEqual([main.id]);
    open.pop()!.close();
    const migrated = makeStore(path);
    expect(migrated.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='items_with_files'").get()).toBeTruthy();
    const peers = () => migrated.listWorkspaceSessionsWithEdits(ws.id).map(s => s.id);
    expect(peers()).toEqual([main.id]);
    expect(migrated.listEditItems(main.id, false)).toEqual([item]);
    const { files, ...withoutFiles } = item;
    expect(files).toHaveLength(1);
    migrated.replaceItem(withoutFiles);
    expect(peers()).toEqual([]);
    expect(migrated.listEditItems(main.id, false)).toEqual([]);
    migrated.replaceItem(item);
    expect(peers()).toEqual([main.id]);
    expect(migrated.listEditItems(main.id, false)).toEqual([item]);
  });

  it("upgrades long histories for indexed status checks and ordered outcome discovery", () => {
    const path = tempDbPath(), old = makeStore(path);
    const { main, other } = seed(old);
    removeCheckoutMode(old);
    old.db.exec("DROP INDEX items_kind; DROP INDEX items_plan; DELETE FROM schema_migrations WHERE version >= 65");
    const base = { sessionId: main.id, createdAt: "2026-10-12T10:00:00.000Z" };
    const reply = old.appendItem({ ...base, id: "reply", type: "agent", markdown: "[doc](doc.md)", streaming: false });
    old.appendItem({ ...base, id: "read", type: "tool", name: "read", status: "completed", summary: "x".repeat(100000) });
    old.appendItem({ ...base, id: "other", sessionId: other.id, type: "agent", markdown: "`other.md`", streaming: false });
    const edit = old.appendItem({ ...base, id: "edit", type: "tool", name: "edit", status: "completed", summary: "edit", files: [] });
    open.pop()!.close();
    const store = makeStore(path);
    expect([...store.outcomeItems(main.id)]).toEqual([reply, edit]);
    for (const type of ["agent", "turn", "user", "background", "question", "approval", "notice"]) {
      const plan = store.db.prepare("EXPLAIN QUERY PLAN SELECT * FROM items WHERE session_id = ? AND type = ? ORDER BY seq").all(main.id, type);
      expect(plan.map(row => row.detail).join(" ")).toContain("items_kind");
    }
  });

  it("indexes unfinished items when reopening a v55 database without changing its history", () => {
    const path = tempDbPath();
    const old = makeStore(path);
    removeBotReplyAttentionSchema(old);
    old.db.exec("DROP INDEX IF EXISTS items_unfinished; DELETE FROM schema_migrations WHERE version >= 56;");
    expect(old.schemaVersion()).toBe(55);
    const { main, other } = seed(old);
    const base = { sessionId: main.id, createdAt: "2026-10-12T10:00:00.000Z" };
    const turn = old.appendItem({ ...base, id: "turn", type: "turn", turnId: "t", state: "running", startedAt: base.createdAt });
    const finished = old.appendItem({ ...base, id: "finished", type: "agent", markdown: "done", streaming: false });
    const question = old.appendItem({ ...base, id: "question", type: "question", source: "codex-async", questions: [], state: "pending" });
    const agent = old.appendItem({ ...base, id: "agent", type: "agent", markdown: "partial", streaming: true });
    const tool = old.appendItem({ ...base, id: "tool", type: "tool", name: "read", summary: "reading", status: "running" });
    const queued = old.appendItem({ ...base, id: "queued", type: "user", text: "next", delivery: "waiting" });
    const unrelated = old.appendItem({ ...base, sessionId: other.id, id: "unrelated", type: "user", text: "other", delivery: "waiting" });
    const unfinished = [turn, question, agent, tool, queued];
    expect(old.listUnfinishedItems(main.id)).toEqual(unfinished);
    open.pop()!.close();

    const migrated = makeStore(path);
    expect(migrated.schemaVersion()).toBe(MIGRATIONS.length);
    expect(migrated.db.prepare("SELECT partial FROM pragma_index_list('items') WHERE name = 'items_unfinished'").get()).toEqual({ partial: 1 });
    expect(migrated.listItems(main.id)).toEqual([turn, finished, question, agent, tool, queued]);
    expect(migrated.listUnfinishedItems(main.id)).toEqual(unfinished);
    expect(migrated.listUnfinishedItems(other.id)).toEqual([unrelated]);
    const updated = migrated.replaceItem({ ...finished, type: "agent", streaming: true, markdown: "continuing" });
    migrated.replaceItem({ ...queued, type: "user", delivery: "unsent", text: "next" });
    const remaining = [turn, updated, question, agent, tool];
    expect(migrated.listUnfinishedItems(main.id)).toEqual(remaining);
    const history = migrated.listItems(main.id);
    open.pop()!.close();

    const reopened = makeStore(path);
    expect(reopened.schemaVersion()).toBe(MIGRATIONS.length);
    expect(reopened.db.prepare("SELECT total_changes() AS n").get()).toEqual({ n: 0 });
    expect(reopened.listItems(main.id)).toEqual(history);
    expect(reopened.listUnfinishedItems(main.id)).toEqual(remaining);
  });

  it("recovers a declined Bot route from a v58 plan by task key, including reordered cards", () => {
    const path = tempDbPath();
    const old = makeStore(path);
    const { task, ws } = seed(old);
    const other = old.createTask({ title: "Other", workspaceId: ws.id });
    removeBotReplyAttentionSchema(old);
    old.db.exec("DELETE FROM schema_migrations WHERE version >= 59");
    const body = {
      tasks: [{ key: "a", routeBotDeclined: "old-bot", holderReason: "只改文案" }, { key: "b" }],
      created: [{ key: "b", taskId: other.id }, { key: "a", taskId: task.id }],
    };
    old.db.prepare("INSERT INTO task_plans (id, state, created_at, body) VALUES (?, ?, ?, ?)").run("old", "accepted", task.createdAt, JSON.stringify(body));
    open.pop()!.close();
    const migrated = makeStore(path);
    expect(migrated.getTask(task.id)?.holderReason).toBe("只改文案");
    expect(migrated.getTask(other.id)?.holderReason).toBeUndefined();
  });

  it("stops queued 协作流程 stages and drops the flow tables when reopening a v57 database", () => {
    const path = tempDbPath();
    const old = makeStore(path);
    removeBotReplyAttentionSchema(old);
    old.db.exec(`DELETE FROM schema_migrations WHERE version >= 58; ${MIGRATIONS[56] as string}`);
    expect(old.schemaVersion()).toBe(57);
    const { main } = seed(old);
    old.db.exec("INSERT INTO studio_bots (id, name_key, data) VALUES ('bot-flow', 'flow-fixture', '{}')");
    old.db.exec("INSERT INTO studio_bot_flows (id, name_key, data) VALUES ('flow-1', '修缺陷', '{}')");
    const request = (id: string, delivered: number, extra: Record<string, unknown>) => old.db.prepare("INSERT INTO studio_bot_requests (id, bot_id, session_id, created_at, data, delivered) VALUES (?, 'bot-flow', ?, '2026-12-10T00:00:00.000Z', ?, ?)")
      .run(id, delivered ? main.id : null, JSON.stringify({ id, botId: "bot-flow", status: "queued", ...extra }), delivered);
    const flow = { runId: "run-1", title: "修缺陷", heading: "协作流程「修缺陷」· 开发" };
    request("never-sent", 0, { flow });
    request("held", 1, { flow, sessionId: main.id });
    request("running", 1, { flow, sessionId: main.id });
    request("plain", 0, {});
    const base = { sessionId: main.id, createdAt: "2026-12-10T00:00:00.000Z", type: "user" as const };
    old.appendItem({ ...base, id: "bot-request:held", text: "开发阶段", delivery: "held", afterTurn: true });
    old.appendItem({ ...base, id: "bot-request:running", text: "已经发出" });
    open.pop()!.close();

    const migrated = makeStore(path);
    expect(migrated.schemaVersion()).toBe(MIGRATIONS.length);
    expect(migrated.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'studio_bot_flow%'").all()).toEqual([]);
    const row = (id: string) => migrated.db.prepare("SELECT delivered, json_extract(data, '$.status') AS status FROM studio_bot_requests WHERE id = ?").get(id);
    // Never put into a chat: stopped here, so startup recovery does not deliver it as an ordinary request.
    expect(row("never-sent")).toEqual({ delivered: 1, status: "stopped" });
    // Queued in a chat: cancelled like a deleted queued message; the request settles as stopped when next read.
    expect(migrated.getItem("bot-request:held")).toMatchObject({ delivery: "expired", queueCancelled: true, deliveryReason: "协作流程已删除" });
    // Already sent, and requests from other features: untouched.
    expect(migrated.getItem("bot-request:running")).not.toHaveProperty("queueCancelled");
    expect(row("plain")).toEqual({ delivered: 0, status: "queued" });
  });

  it("recovers pending Plane intakes and only the current outstanding feedback from v48", () => {
    const path = tempDbPath();
    const old = makeStore(path);
    const { ws, task } = seed(old);
    old.updateTask(task.id, { column: "done" });
    removeBotReplyAttentionSchema(old);
    old.db.exec("DROP TABLE gorilla_board_dispatches; DROP TABLE local_gorilla_board_links; ALTER TABLE plane_bot_jobs DROP COLUMN start_branch; ALTER TABLE sessions DROP COLUMN pending_handoff; ALTER TABLE tasks DROP COLUMN lead_mode; DROP TABLE plane_bot_run_queue; DELETE FROM schema_migrations WHERE version >= 49;");
    const add = old.db.prepare(`INSERT INTO plane_bot_jobs
      (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data, manual_intake, root_task_id, sent_result_id, archived_at)
      VALUES (?, ?, 'source', 'viewer', ?, 'bot', ?, '', '{}', 1, ?, ?, ?)`);
    add.run("pending", "request-1", "item-1", ws.id, null, null, null);
    add.run("returned", "request-2", "item-2", ws.id, task.id, "result-2", null);
    add.run("archived", "request-3", "item-3", ws.id, null, null, "now");
    const feedback = old.db.prepare("INSERT INTO plane_bot_writebacks (job_id, result_id, started_at, comment_id, rework_text) VALUES ('returned', ?, 'start', 'receipt', 'request')");
    feedback.run("result-1");
    feedback.run("result-2");
    open.pop()!.close();
    const migrated = makeStore(path);
    expect(migrated.db.prepare("SELECT job_id, result_id FROM plane_bot_run_queue ORDER BY rowid").all()).toEqual([
      { job_id: "pending", result_id: null }, { job_id: "returned", result_id: "result-2" },
    ]);
  });

  it("persists an explicitly local coordinator without changing legacy leads on migration", () => {
    const path = tempDbPath();
    const old = makeStore(path);
    const workspace = old.addWorkspace({ path: "C:/sandbox/local", name: "local" });
    const legacy = old.createTask({ title: "旧主控", workspaceId: workspace.id, lead: true });
    removeBotReplyAttentionSchema(old);
    old.db.exec("DROP TABLE gorilla_board_dispatches; DROP TABLE local_gorilla_board_links; ALTER TABLE plane_bot_jobs DROP COLUMN start_branch; ALTER TABLE sessions DROP COLUMN pending_handoff; ALTER TABLE tasks DROP COLUMN lead_mode; DELETE FROM schema_migrations WHERE version >= 50;");
    open.pop()!.close();

    const store = makeStore(path);
    expect(store.getTask(legacy.id)?.leadMode).toBeUndefined();
    const local = store.createTask({ title: "本地主控", workspaceId: workspace.id, lead: true, leadMode: "local" });
    expect(store.updateTask(local.id, { title: "本地主控目标" }).leadMode).toBe("local");
    open.pop()!.close();

    const restarted = makeStore(path);
    expect(restarted.getTask(local.id)).toMatchObject({ lead: true, leadMode: "local" });
    expect(restarted.getTask(legacy.id)?.leadMode).toBeUndefined();
  });

  it("reopens a v44 independent Plane worker with its original task, approval and migrated comment receipt", () => {
    const path = tempDbPath();
    const old = makeStore(path);
    const { ws, task } = seed(old);
    removePlaneManagedSchema(old);
    const approvedAt = "2026-11-28T00:00:00Z";
    old.db.prepare(`INSERT INTO plane_bot_jobs (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data,
      base_commit, plan, plan_hash, approved_at, task_id, sent_result_id, comment_id)
      VALUES ('old-job','old-request','https://plane.test','viewer','issue','bot',?,'prompt','{}','base','old plan','old hash',?,?,'old-result','old-comment')`).run(ws.id, approvedAt, task.id);
    expect(old.schemaVersion()).toBe(44);
    open.pop()!.close();
    const current = makeStore(path);
    expect(current.schemaVersion()).toBe(MIGRATIONS.length);
    expect(current.db.prepare("SELECT task_id, root_task_id, approved_at, plan_hash FROM plane_bot_jobs").get()).toEqual({
      task_id: task.id, root_task_id: null, approved_at: approvedAt, plan_hash: "old hash",
    });
    expect(current.db.prepare("SELECT result_id, comment_id FROM plane_bot_writebacks").get()).toEqual({ result_id: "old-result", comment_id: "old-comment" });
  });

  it("keeps legacy leads unassigned and permits only one current Bot appointment per task across reopen", () => {
    const path = tempDbPath();
    const old = makeStore(path);
    const { task, ws, main, other } = seed(old);
    old.updateTask(task.id, { lead: true });
    removeLeadAppointmentSchema(old);
    open.pop()!.close();

    const store = makeStore(path);
    expect(store.getTask(task.id)?.lead).toBe(true);
    expect(store.db.prepare("SELECT id FROM studio_bot_lead_terms").all()).toEqual([]);
    const bot = store.db.prepare("INSERT INTO studio_bots (id, name_key, data) VALUES (?, ?, '{}')");
    bot.run("whale", "whale");
    bot.run("dolphin", "dolphin");
    const second = store.createTask({ title: "另一项工作", workspaceId: ws.id, lead: true });
    const appoint = store.db.prepare("INSERT INTO studio_bot_lead_terms (id, task_id, bot_id, generation, session_id, snapshot, handoff, started_at) VALUES (?, ?, ?, ?, ?, ?, '', ?)");
    const start = "2026-11-28T00:00:00Z";
    appoint.run("first", task.id, "whale", 1, main.id, '{"name":"小鲸鱼"}', start);
    expect(() => appoint.run("raced", task.id, "dolphin", 2, other.id, "{}", start)).toThrow(/UNIQUE/);
    expect(() => appoint.run("reuse-session", second.id, "whale", 1, main.id, "{}", start)).toThrow(/UNIQUE/);
    appoint.run("parallel", second.id, "whale", 1, null, "{}", start);
    const end = "2026-11-28T01:00:00Z";
    store.db.prepare("UPDATE studio_bot_lead_terms SET ended_at = ? WHERE id = 'first'").run(end);
    appoint.run("next", task.id, "dolphin", 2, other.id, "{}", end);
    open.pop()!.close();

    const reopened = makeStore(path);
    expect(reopened.db.prepare("SELECT bot_id, generation, ended_at, snapshot FROM studio_bot_lead_terms WHERE task_id = ? ORDER BY generation").all(task.id)).toEqual([
      { bot_id: "whale", generation: 1, ended_at: end, snapshot: '{"name":"小鲸鱼"}' },
      { bot_id: "dolphin", generation: 2, ended_at: null, snapshot: "{}" },
    ]);
    expect(reopened.db.prepare("SELECT task_id FROM studio_bot_lead_terms WHERE bot_id = 'whale' AND ended_at IS NULL").all()).toEqual([{ task_id: second.id }]);
  });

  it("projects the card holder from older executor records and a lead's current term without a migration (Bot 持卡, 2026-12-11)", () => {
    const store = makeStore();
    const { ws, task } = seed(store);
    const bot = { id: "bot-ui", name: "UI 助手", profileId: "p", avatar: null };
    store.setKv(`bots.taskExecutor:${task.id}`, JSON.stringify({ bot, profileId: "p", options: {}, prompt: "", skills: [] }));
    const worker = store.getTask(task.id)!;
    expect(worker).toMatchObject({ executorBot: bot, holderBot: bot, holderSource: "person", holderGeneration: 1 });
    expect(worker.holderReason).toBeUndefined();
    expect(worker.modelOverride).toBeUndefined();
    const override = { from: { profileId: "p", model: null }, to: { profileId: "q", model: "m" }, at: "2026-12-11T00:00:00Z" };
    store.setKv(`bots.taskExecutor:${task.id}`, JSON.stringify({ bot, source: "route", reason: "更熟悉动画", generation: 3, modelOverride: override, profileId: "p", options: { model: "m", effort: "medium", fast: false, permission: "full-auto", mcp: { internal: true } }, prompt: "private", skills: [] }));
    expect(store.getTask(task.id)).toMatchObject({ holderBot: bot, holderSource: "route", holderReason: "更熟悉动画", holderGeneration: 3, modelOverride: override });
    const expected = { profileId: "p", options: { model: "m", effort: "medium", fast: false } };
    expect(store.getTask(task.id)?.plannedModel).toEqual(expected);
    expect(store.listTasks().find(row => row.id === task.id)?.plannedModel).toEqual(expected);
    expect(store.updateTask(task.id, { archivedAt: task.createdAt }).plannedModel).toBeUndefined();
    expect(store.updateTask(task.id, { archivedAt: null }).plannedModel).toEqual(expected);
    expect(store.updateTask(task.id, { remote: { account: "a", device: "d", name: "remote", state: "revoked", profiles: [], allowed: [], grantedAt: task.createdAt } }).plannedModel).toBeUndefined();

    // A lead card is held by its current term only; the executor record stays as it was and does not make it a holder.
    const lead = store.createTask({ title: "主控", workspaceId: ws.id, lead: true });
    store.setKv(`bots.taskExecutor:${lead.id}`, JSON.stringify({ bot, profileId: "p", options: {}, prompt: "", skills: [] }));
    expect(store.getTask(lead.id)).toMatchObject({ executorBot: bot });
    expect(store.getTask(lead.id)?.holderBot).toBeUndefined();
    store.db.prepare("INSERT INTO studio_bots (id, name_key, data) VALUES (?, ?, '{}')").run("whale", "whale");
    const appoint = store.db.prepare("INSERT INTO studio_bot_lead_terms (id, task_id, bot_id, generation, snapshot, source, handoff, started_at) VALUES (?, ?, 'whale', ?, ?, ?, '', '2026-12-11T00:00:00Z')");
    const snapshot = JSON.stringify({ name: "小鲸鱼", avatar: "whale.png", profileId: "q", options: { fast: true, permission: "read-only" } });
    appoint.run("term-1", lead.id, 1, snapshot, JSON.stringify({ kind: "plane", jobId: "job" }));
    expect(store.getTask(lead.id)).toMatchObject({ holderBot: { id: "whale", name: "小鲸鱼", profileId: "q", avatar: "whale.png" }, holderSource: "intake", holderGeneration: 1, executorBot: bot });
    expect(store.getTask(lead.id)?.plannedModel).toEqual({ profileId: "q", options: { fast: true } });
    expect(store.listTasks().filter((t) => t.id === lead.id)).toHaveLength(1);
    store.db.prepare("UPDATE studio_bot_lead_terms SET ended_at = '2026-12-11T01:00:00Z' WHERE id = 'term-1'").run();
    appoint.run("term-2", lead.id, 2, snapshot, JSON.stringify({ kind: "task-plan", planId: "plan", taskKey: "t1" }));
    expect(store.getTask(lead.id)).toMatchObject({ holderSource: "lead", holderGeneration: 2 });
    expect(store.listTasks().filter((t) => t.id === lead.id)).toHaveLength(1);
    store.db.prepare("UPDATE studio_bot_lead_terms SET ended_at = '2026-12-11T02:00:00Z' WHERE id = 'term-2'").run();
    appoint.run("term-3", lead.id, 3, snapshot, JSON.stringify({ kind: "user-message", sessionId: "s", messageId: "m" }));
    expect(store.getTask(lead.id)).toMatchObject({ holderSource: "person", holderGeneration: 3 });
    store.db.prepare("UPDATE studio_bot_lead_terms SET ended_at = '2026-12-11T03:00:00Z' WHERE id = 'term-3'").run();
    const ended = store.getTask(lead.id)!;
    expect(ended.holderBot).toBeUndefined();
    expect(ended.plannedModel).toBeUndefined();
    expect(ended.holderSource).toBeUndefined();
    expect(ended.executorBot).toEqual(bot);
  });

  it("migrates the reserved #43 terms and keeps historical session attribution", () => {
    const path = tempDbPath();
    const old = makeStore(path);
    const { task, main } = seed(old);
    old.updateTask(task.id, { lead: true });
    removeLeadAppointmentSchema(old);
    const migration43 = MIGRATIONS[42]!;
    old.db.exec(typeof migration43 === "string" ? migration43 : migration43.sql);
    old.db.exec("INSERT INTO schema_migrations (version, applied_at) VALUES (43, '2026-11-28T00:00:00Z')");
    old.db.exec("INSERT INTO studio_bots (id, name_key, data) VALUES ('bot-43', 'fixture', '{}')");
    old.db.prepare("INSERT INTO studio_bot_lead_terms (id, task_id, bot_id, generation, session_id, snapshot, handoff, started_at) VALUES ('term-43', ?, 'bot-43', 1, ?, '{\"name\":\"旧机器人\"}', '旧交接', '2026-11-28T00:00:00Z')").run(task.id, main.id);
    open.pop()!.close();
    const migrated = makeStore(path);
    expect(migrated.getSession(main.id)?.botLeadTerm).toEqual({ termId: "term-43", generation: 1, botId: "bot-43", name: "旧机器人" });
    expect(migrated.db.prepare("SELECT run_state, handoff FROM studio_bot_lead_terms WHERE id = 'term-43'").get()).toEqual({ run_state: "needs-reconciliation", handoff: "旧交接" });
    expect(migrated.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("requires a fresh analysis for a legacy Plane intake without a base and preserves dispatched work", () => {
    const path = tempDbPath();
    const store = makeStore(path);
    const { task, ws } = seed(store);
    removePlaneBotCheckSchema(store);
    store.db.exec(`
      ALTER TABLE plane_bot_jobs DROP COLUMN base_commit;
      ALTER TABLE plane_bot_jobs DROP COLUMN plan;
      ALTER TABLE plane_bot_jobs DROP COLUMN plan_hash;
      ALTER TABLE plane_bot_jobs DROP COLUMN approved_at;
      ALTER TABLE plane_bot_jobs DROP COLUMN declined_at;
      DELETE FROM schema_migrations WHERE version = 39;
    `);
    const insert = store.db.prepare(`INSERT INTO plane_bot_jobs
      (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data, task_id, sent_result_id, comment_id)
      VALUES (?, ?, 'plane', 'actor', ?, 'bot', ?, 'plan', '{}', ?, ?, ?)`);
    insert.run("pending", "request-pending", "item-pending", ws.id, null, null, null);
    insert.run("sent", "request-sent", "item-sent", ws.id, task.id, "result", "comment");
    open.pop()!.close();

    const migrated = makeStore(path);
    const job = migrated.db.prepare("SELECT * FROM plane_bot_jobs WHERE id = ?");
    expect(job.get("pending")).toMatchObject({ base_commit: null, plan: null, plan_hash: null, approved_at: null, declined_at: null, error: expect.stringContaining("请重试接单") });
    expect(job.get("sent")).toMatchObject({ task_id: task.id, sent_result_id: "result", comment_id: "comment", approved_at: null, error: null });
  });

  it("adds delivery check references to Plane Bot jobs in migration 40 without changing existing rows", () => {
    const path = tempDbPath();
    const store = makeStore(path);
    const { task, ws } = seed(store);
    removePlaneBotCheckSchema(store);
    expect(store.schemaVersion()).toBe(39);
    store.db.prepare(`INSERT INTO plane_bot_jobs
      (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data, task_id, sent_result_id, comment_id, base_commit, plan, plan_hash, approved_at)
      VALUES ('job', 'request', 'plane', 'actor', 'item', 'bot', ?, 'prompt', '{}', ?, 'result', 'comment', 'base', 'plan', 'hash', 'approved')`).run(ws.id, task.id);
    const existing = store.db.prepare("SELECT * FROM plane_bot_jobs WHERE id = 'job'").get();
    open.pop()!.close();

    const migrated = makeStore(path);
    expect(migrated.schemaVersion()).toBe(MIGRATIONS.length);
    expect(migrated.db.prepare("SELECT * FROM plane_bot_jobs WHERE id = 'job'").get()).toEqual({ ...existing, check_result_id: null, check_request_id: null, root_task_id: null, approved_plan_hash: null, planned_project_path: null, manual_intake: 0, use_worktree: 1, archived_at: null, start_branch: null, checkout_mode: null });
  });

  it("adds deferred first-message attachment storage without changing existing task data", () => {
    const path = tempDbPath();
    const store = makeStore(path);
    const { task } = seed(store);
    store.updateTask(task.id, { firstMessage: "留待首个会话" });
    removeLeadAppointmentSchema(store);
    store.db.exec("ALTER TABLE tasks DROP COLUMN first_message_attachments; DELETE FROM schema_migrations WHERE version >= 41;");
    open.pop()!.close();

    const migrated = makeStore(path);
    expect(migrated.schemaVersion()).toBe(MIGRATIONS.length);
    expect(migrated.getTask(task.id)).toMatchObject({ title: task.title, firstMessage: "留待首个会话" });
    expect(migrated.getTask(task.id)?.firstMessageAttachments).toBeUndefined();
  });

  it("removes orphaned Plane worker jobs on upgrade and keeps pending and live jobs", () => {
    const path = tempDbPath();
    const store = makeStore(path);
    const { task, ws } = seed(store);
    removeLeadAppointmentSchema(store);
    store.db.exec("DELETE FROM schema_migrations WHERE version >= 42;");
    const insert = store.db.prepare(`INSERT INTO plane_bot_jobs
      (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data, task_id)
      VALUES (?, ?, 'plane', 'actor', ?, 'bot', ?, 'prompt', '{}', ?)`);
    insert.run("live", "r-live", "i-live", ws.id, task.id);
    insert.run("pending", "r-pending", "i-pending", ws.id, null);
    insert.run("orphaned", "r-orphaned", "i-orphaned", ws.id, "deleted-task");
    open.pop()!.close();

    const migrated = makeStore(path);
    expect(migrated.db.prepare("SELECT id FROM plane_bot_jobs ORDER BY id").all().map((row) => row.id)).toEqual(["live", "pending"]);
  });

  it("preserves the archived Plane reference while allowing a new draft per submission", () => {
    const path = tempDbPath();
    const store = makeStore(path);
    const { ws, task } = seed(store);
    store.updateTask(task.id, { archivedAt: "2026-11-24T00:00:00Z" });
    removeBotSchema(store);
    store.db.exec("DROP TABLE local_team_board_links; DELETE FROM schema_migrations WHERE version = 35;");
    for (const migration of MIGRATIONS.slice(31, 34)) store.db.exec(typeof migration === "string" ? migration : migration.sql);
    const source = "https://plane.example/api/v1/amo-team-board/workspaces/team/projects/project";
    const context = JSON.stringify({ number: "TEAM-14", title: "团队原单", creator: "提出人" });
    store.db.prepare("INSERT INTO local_team_board_links (task_id, server, account, ticket_id, plane_context) VALUES (?, ?, ?, ?, ?)").run(task.id, source, "actor", "item", context);
    open.pop()!.close();

    const migrated = makeStore(path);
    const fresh = migrated.createTask({ title: "新的个人任务", workspaceId: ws.id });
    const second = migrated.createTask({ title: "另一次提交", workspaceId: ws.id });
    const insert = migrated.db.prepare("INSERT INTO local_team_board_links (task_id, server, account, ticket_id, request_id) VALUES (?, ?, ?, ?, ?)");
    insert.run(fresh.id, source, "actor", "item", "submit-1");
    expect(() => insert.run(second.id, source, "actor", "item", "submit-1")).toThrow(/UNIQUE/);
    insert.run(second.id, source, "actor", "item", "submit-2");
    expect(migrated.db.prepare("SELECT plane_context FROM local_team_board_links WHERE task_id = ?").get(task.id)).toEqual({ plane_context: context });
    expect(migrated.getTask(task.id)?.archivedAt).toBe("2026-11-24T00:00:00Z");
  });

  it("migrates unassigned legacy tasks without guessing managers and persists transfers across reopen", () => {
    const path = tempDbPath();
    const store = makeStore(path);
    const { ws, task } = seed(store);
    removeBotSchema(store);
    store.db.exec("DROP TABLE local_team_board_links; DROP TABLE local_team_tickets; DROP INDEX tasks_manager; ALTER TABLE tasks DROP COLUMN manager_task_id; ALTER TABLE tasks DROP COLUMN review_entered_at; ALTER TABLE sessions DROP COLUMN goal; ALTER TABLE sessions DROP COLUMN cwd;");
    store.db.prepare("DELETE FROM schema_migrations WHERE version >= ?").run(26);
    open.pop()!.close();
    const migrated = makeStore(path);
    expect(migrated.getTask(task.id)).toMatchObject({ title: "Retry", managerTaskId: null });
    const first = migrated.createTask({ title: "first", workspaceId: ws.id, lead: true });
    const second = migrated.createTask({ title: "second", workspaceId: ws.id, lead: true });
    const child = migrated.createTask({ title: "child", workspaceId: ws.id, managerTaskId: first.id, description: "  first-turn scope  " });
    expect(child.description).toBe("first-turn scope");
    expect(migrated.getTask(child.id)?.description).toBe("first-turn scope");
    expect(migrated.getTask(child.id)?.managerTaskId).toBe(first.id);
    migrated.updateTask(child.id, { managerTaskId: second.id });
    migrated.updateTask(task.id, { managerTaskId: first.id });
    migrated.updateTask(task.id, { managerTaskId: null });
    open.pop()!.close();
    const reopened = makeStore(path);
    expect(reopened.getTask(child.id)?.managerTaskId).toBe(second.id);
    expect(reopened.getTask(child.id)?.description).toBe("first-turn scope");
    expect(reopened.getTask(task.id)?.managerTaskId).toBeNull();
  });

  it("removes only legacy canvas collaboration once, preserving management, dependencies, labels and layout", () => {
    const path = tempDbPath();
    const store = makeStore(path);
    const { ws, task } = seed(store);
    store.updateTask(task.id, { lead: true });
    const worker = store.createTask({ title: "执行", workspaceId: ws.id, managerTaskId: task.id });
    const doc: CanvasDoc = {
      ...emptyCanvas("legacy"), version: 8,
      groups: [{ id: "group", title: "保留分工", workspaceId: null, rect: { x: 10, y: 20, w: 400, h: 600 } }],
      nodes: [
        { id: "lead", kind: "task", taskId: task.id, groupId: "group", pos: { x: 30, y: 60 } },
        { id: "worker", kind: "task", taskId: worker.id, groupId: "group", pos: { x: 30, y: 300 } },
      ],
      edges: [{ id: "dependency", kind: "depends", from: task.id, to: worker.id }],
      links: [{ id: "ordinary", from: "lead", to: "worker", fromSide: "right", toSide: "left", label: "保留普通说明" }],
    };
    const collaboration = { id: "old-collaboration", kind: "collaboration", from: "worker", to: "lead", fromSide: "left", toSide: "right", label: "已移除协作" };
    store.putCanvas({ ...doc, links: [...doc.links!, collaboration] } as CanvasDoc);
    store.putCanvas({ ...emptyCanvas("only-collaboration"), links: [collaboration] } as CanvasDoc);
    store.putCanvas({ ...doc, id: "unchanged" });
    removeBotSchema(store);
    store.db.exec("DROP TABLE local_team_board_links; DROP TABLE local_team_tickets; ALTER TABLE tasks DROP COLUMN review_entered_at; ALTER TABLE sessions DROP COLUMN goal; ALTER TABLE sessions DROP COLUMN cwd;");
    store.db.prepare("DELETE FROM schema_migrations WHERE version >= ?").run(27);
    open.pop()!.close();
    const upgraded = makeStore(path);
    expect(upgraded.getCanvas("legacy")).toMatchObject({ ...doc, version: 9, updatedAt: expect.any(String) });
    expect(upgraded.getCanvas("legacy")?.updatedAt).not.toBe(doc.updatedAt);
    expect(upgraded.getCanvas("only-collaboration")?.links).toEqual([]);
    expect(upgraded.getCanvas("unchanged")).toEqual({ ...doc, id: "unchanged" });
    expect(upgraded.getTask(worker.id)?.managerTaskId).toBe(task.id);
    expect(upgraded.getTask(task.id)?.lead).toBe(true);
    open.pop()!.close();
    const reopened = makeStore(path);
    expect(reopened.getCanvas("legacy")?.version).toBe(9);
    expect(reopened.getCanvas("legacy")?.links).toEqual(doc.links);
  });

  it("refuses data a newer Studio migrated, says so for the person, and leaves the file alone (2026-10-28)", () => {
    const path = tempDbPath();
    const store = makeStore(path);
    store.db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(MIGRATIONS.length + 3, "2026-10-28T00:00:00.000Z");
    open.pop()!.close();
    let caught: unknown;
    try {
      makeStore(path);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(StoreTooNewError);
    expect((caught as StoreTooNewError).message).toBe(
      `这份数据（${dirname(path)}）被更新版本的 AMO Studio 用过（数据库版本 ${MIGRATIONS.length + 3}，这个版本只认识到 ${MIGRATIONS.length}）。请先把 Studio 更新到新版本再打开。`,
    );
    // Closed again (the temp dir can be removed) and unchanged: nothing was migrated or written.
    const db = new DatabaseSync(path);
    expect((db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number }).v).toBe(MIGRATIONS.length + 3);
    db.close();
  });

  it("persists native Goal snapshots across reopen and preserves them through unrelated updates", () => {
    const path = tempDbPath();
    const store = makeStore(path);
    const { main, fork } = seed(store);
    expect(store.getSession(main.id)?.goal).toBeUndefined();
    const loop = { at: "2026-11-16T03:00:00.000Z", reason: "continue", prompt: "/loop go on" };
    store.updateSession(main.id, { options: { model: "gpt", effort: "high" }, wake: { loop }, goal: GOAL });
    store.updateSession(main.id, { title: "Renamed", status: "running" });
    expect(store.getSession(fork.id)?.goal).toBeUndefined();
    open.pop()!.close();
    const reopened = makeStore(path);
    expect(reopened.getSession(main.id)).toMatchObject({ title: "Renamed", status: "running", options: { model: "gpt", effort: "high" }, wake: { loop }, goal: GOAL, endedAt: null });
    const cleared = reopened.updateSession(main.id, { goal: null });
    expect(cleared.goal).toBeNull();
    expect(reopened.getSession(main.id)).toMatchObject({ goal: null, wake: { loop }, options: { model: "gpt", effort: "high" }, endedAt: null });
    expect(reopened.updateSession(main.id, { title: "Still cleared" }).goal).toBeNull();
  });

  it("keeps explicit Goal snapshots in remote copies and accepts older copies without a snapshot", () => {
    const store = makeStore();
    const { main } = seed(store);
    const remote = { ...main, id: "remote-goal", runtime: "remote" as const, goal: GOAL };
    expect(store.putRemoteSession(remote).goal).toEqual(GOAL);
    expect(store.putRemoteSession({ ...remote, goal: null }).goal).toBeNull();
    store.putRemoteSession(remote);
    const { goal: _goal, ...legacy } = remote;
    expect(store.putRemoteSession(legacy).goal).toBeUndefined();
  });

  it("ignores damaged Goal snapshots rather than keeping a task permanently active", () => {
    const store = makeStore();
    const { main } = seed(store);
    for (const value of ["broken-json", JSON.stringify({ status: "active" }), JSON.stringify({ ...GOAL, status: "unknown" })]) {
      store.db.prepare("UPDATE sessions SET goal = ? WHERE id = ?").run(value, main.id);
      expect(store.getSession(main.id)?.goal).toBeUndefined();
    }
  });

  it("keeps a session's wake until it is cleared (stage 15)", () => {
    const store = makeStore();
    const { main } = seed(store);
    expect("wake" in store.getSession(main.id)!).toBe(false);
    const loop = { at: "2026-10-16T03:00:00.000Z", reason: "兜底", prompt: "/loop go on" };
    store.updateSession(main.id, { wake: { loop } });
    expect(store.getSession(main.id)!.wake).toEqual({ loop });
    // Other changes leave it alone.
    expect(store.updateSession(main.id, { status: "running" }).wake).toEqual({ loop });
    expect(store.getSession(main.id)!.wake).toEqual({ loop });
    // Cleared by null, or by one with nothing in it.
    store.updateSession(main.id, { wake: {} });
    expect("wake" in store.getSession(main.id)!).toBe(false);
    store.updateSession(main.id, { wake: { loop } });
    expect("wake" in store.updateSession(main.id, { wake: null })).toBe(false);
    expect("wake" in store.getSession(main.id)!).toBe(false);
  });

  it("creates, reads and updates workspaces, tasks and sessions", () => {
    const store = makeStore();
    const { ws, task, main } = seed(store);
    expect(store.findWorkspaceByPath("C:/sandbox/alpha")?.id).toBe(ws.id);
    expect(store.updateTask(task.id, { column: "doing" }).column).toBe("doing");
    expect(store.getTask(task.id)?.column).toBe("doing");
    const topic = store.createTopic({ title: "掉落表重构", workspaceIds: [ws.id] });
    expect(store.updateTask(task.id, { topicId: topic.id }).topicId).toBe(topic.id);
    expect(store.updateTopic(topic.id, { title: "掉落表" })).toMatchObject({ title: "掉落表", workspaceIds: [ws.id], archivedAt: null });
    expect(store.listTopics().map((t) => t.id)).toEqual([topic.id]);
    store.updateSession(main.id, { status: "running", runtimeRef: "thread-1" });
    expect(store.findSessionByRuntimeRef("codex", "thread-1")?.id).toBe(main.id);
    expect(store.listSessions({ taskId: task.id })).toHaveLength(4);
  });

  it("rejects a duplicate workspace path and removing a workspace in use", () => {
    const store = makeStore();
    const { ws } = seed(store);
    expect(() => store.addWorkspace({ path: "C:/sandbox/alpha", name: "again" })).toThrow();
    expect(() => store.removeWorkspace(ws.id)).toThrow(/still used/);
    const spare = store.addWorkspace({ path: "C:/sandbox/spare", name: "spare" });
    store.removeWorkspace(spare.id);
    expect(store.getWorkspace(spare.id)).toBeUndefined();
  });

  it("archives and restores a session together with its forks and subagents", () => {
    const store = makeStore();
    const { main, fork, sub, other } = seed(store);
    const archived = store.archiveSubtree(main.id);
    expect(archived.map((s) => s.id)).toEqual([main.id, fork.id, sub.id]);
    expect(archived.every((s) => s.writer === "archived" && s.archivedAt)).toBe(true);
    expect(store.getSession(other.id)?.archivedAt).toBeNull();

    // Archiving again changes nothing; restoring a subtree restores only that subtree.
    expect(store.archiveSubtree(main.id)).toEqual([]);
    expect(store.unarchiveSubtree(fork.id).map((s) => s.id)).toEqual([fork.id, sub.id]);
    expect(store.getSession(main.id)?.archivedAt).not.toBeNull();
    expect(store.getSession(sub.id)?.writer).toBe("workbench");
  });

  it("keeps when a session's turn ended: only a status that ends a turn writes it (2026-11-04)", () => {
    const store = makeStore();
    const { main } = seed(store);
    expect(store.getSession(main.id)?.endedAt).toBeNull();
    store.updateSession(main.id, { status: "running" });
    expect(store.getSession(main.id)?.endedAt).toBeNull();
    const done = store.updateSession(main.id, { status: "idle" });
    const ended = done.endedAt!;
    expect(ended).toBe(done.updatedAt);
    // Renaming, settings, the same status again, archiving and restoring leave it.
    store.updateSession(main.id, { title: "改个名", options: { model: "x" }, status: "idle" });
    store.archiveSubtree(main.id);
    store.unarchiveSubtree(main.id);
    const s = store.getSession(main.id)!;
    expect(s.endedAt).toBe(ended);
    expect(s.updatedAt > ended).toBe(true);
  });

  it("assigns monotonic item seq per session and replaces bodies in place", () => {
    const store = makeStore();
    const { main, fork } = seed(store);
    const at = "2026-10-12T10:00:00.000Z";
    const a = store.appendItem({ id: "i-a", sessionId: main.id, createdAt: at, type: "user", text: "hi" });
    const b = store.appendItem({ id: "i-b", sessionId: main.id, createdAt: at, type: "agent", markdown: "he", streaming: true });
    const c = store.appendItem({ id: "i-c", sessionId: fork.id, createdAt: at, type: "user", text: "fork" });
    expect([a.seq, b.seq, c.seq]).toEqual([1, 2, 1]);

    const done = store.replaceItem({ ...(b as Extract<SessionItem, { type: "agent" }>), markdown: "hello", streaming: false });
    expect(done.seq).toBe(2);
    expect(store.listItems(main.id)).toEqual([a, done]);
    expect(store.listItems(main.id, 1)).toEqual([done]);
    expect(() => store.replaceItem({ ...a, sessionId: fork.id })).toThrow(/cannot change/);
    expect(() => store.appendItem({ id: "i-a", sessionId: main.id, createdAt: at, type: "user", text: "dup" })).toThrow();
  });

  it("keeps a global monotonic event log", () => {
    const store = makeStore();
    const { task } = seed(store);
    const e1 = store.appendEvent({ type: "task.upserted", task });
    const e2 = store.appendEvent({ type: "item.delta", sessionId: "s", itemId: "i", append: "x" });
    expect(e2.seq).toBeGreaterThan(e1.seq);
    expect(store.listEvents(e1.seq)).toEqual([e2]);
    expect(store.lastEventSeq()).toBe(e2.seq);
  });

  it("keeps only the newest events when pruned, and goes on counting (2026-10-20)", () => {
    const store = makeStore();
    const { task } = seed(store);
    const seqs = Array.from({ length: 10 }, () => store.appendEvent({ type: "task.upserted", task }).seq);
    expect(store.pruneEvents(3)).toBe(7);
    expect(store.listEvents(0).map((e) => e.seq)).toEqual(seqs.slice(-3));
    expect(store.appendEvent({ type: "task.upserted", task }).seq).toBe(seqs.at(-1)! + 1);
    expect(store.pruneEvents(100)).toBe(0);
  });

  it("finds items by type and body fields, and the ones still under way, without reading the session (2026-10-20)", () => {
    const store = makeStore();
    const { main, other } = seed(store);
    const at = "2026-10-12T10:00:00.000Z";
    const add = (id: string, body: Record<string, unknown>, sessionId = main.id) => store.appendItem({ id, sessionId, createdAt: at, ...body } as never);
    add("t1", { type: "turn", turnId: "a", state: "completed", raw: { turnId: "a" } });
    add("t2", { type: "turn", turnId: "b", state: "running", raw: { turnId: "b" } });
    add("g1", { type: "agent", markdown: "one", streaming: false });
    add("g2", { type: "agent", markdown: "two", streaming: true });
    add("q1", { type: "question", state: "pending", source: "codex-async", questions: [] });
    add("b1", { type: "background", taskId: "bg-1", state: "running", command: "x" });
    add("x1", { type: "turn", turnId: "a", state: "running" }, other.id);
    expect(store.findItems(main.id, "turn", { turnId: "a" }).map((i) => i.id)).toEqual(["t1"]);
    expect(store.findItems(main.id, "turn", { "raw.turnId": "b" }).map((i) => i.id)).toEqual(["t2"]);
    expect(store.findItems(main.id, "agent", {}, { newest: true, limit: 1 }).map((i) => i.id)).toEqual(["g2"]);
    expect(store.findItems(main.id, "agent", { streaming: false }).map((i) => i.id)).toEqual(["g1"]);
    expect(store.findItems(main.id, "question", { source: "codex-async", state: "pending" }).map((i) => i.id)).toEqual(["q1"]);
    expect(store.findItems(main.id, "background", { taskId: "bg-1" }).map((i) => i.id)).toEqual(["b1"]);
    expect(() => store.findItems(main.id, "turn", { "a') OR 1=1 --": "x" })).toThrow(/bad item field/);
    expect(store.listUnfinishedItems(main.id).map((i) => i.id)).toEqual(["t2", "g2", "q1", "b1"]);
  });

  it("stores annotations, canvas and todos", () => {
    const store = makeStore();
    const { main } = seed(store);
    const at = "2026-10-12T10:00:00.000Z";
    store.putAnnotation({ id: "a1", sessionId: main.id, itemId: "i", quote: "q", start: 0, end: 1, prefix: "", suffix: "", note: "n", createdAt: at, sentAt: null });
    store.putAnnotation({ id: "a1", sessionId: main.id, itemId: "i", quote: "q", start: 0, end: 1, prefix: "", suffix: "", note: "edited", createdAt: at, sentAt: null });
    expect(store.listAnnotations(main.id).map((a) => a.note)).toEqual(["edited"]);
    const canvas = { id: "main", version: 1, groups: [], nodes: [{ id: "n1", kind: "note" as const, text: "x", groupId: null, pos: { x: 1, y: 2 } }], edges: [], updatedAt: at };
    store.putCanvas(canvas);
    expect(store.getCanvas("main")).toEqual(canvas);
    store.putTodo({ id: "t1", text: "later", done: false, workspaceId: null, taskId: null, createdAt: at });
    expect(store.listTodos()).toHaveLength(1);
  });

  it("stores key/value settings", () => {
    const store = makeStore();
    expect(store.getKv("scratchpad")).toBeUndefined();
    store.setKv("scratchpad", "first");
    const second = store.setKv("scratchpad", "second");
    expect(store.getKv("scratchpad")).toEqual(second);
    expect(second.value).toBe("second");
  });

  it("keeps data across a restart", () => {
    const path = tempDbPath();
    const first = makeStore(path);
    const { main } = seed(first);
    first.appendItem({ id: "i-1", sessionId: main.id, createdAt: "2026-10-12T10:00:00.000Z", type: "user", text: "persist me" });
    first.archiveSubtree(main.id);
    const seq = first.appendEvent({ type: "workspace.removed", workspaceId: "x" }).seq;
    open.pop()!.close();

    const second = makeStore(path);
    expect(second.listWorkspaces()).toHaveLength(1);
    expect(second.listSessions().filter((s: Session) => s.archivedAt)).toHaveLength(3);
    expect(second.listItems(main.id).map((i) => i.type === "user" && i.text)).toEqual(["persist me"]);
    expect(second.lastEventSeq()).toBe(seq);
  });
});
