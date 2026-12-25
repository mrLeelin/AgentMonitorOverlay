import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { compare } from "./compare-managed-tasks.mjs";
import { summarizeEditors } from "./editor-usage.mjs";

it("accounts for every millisecond, keeping unmeasured and inconsistent legacy waits unknown", () => {
  const [lane] = summarizeEditors([
    { queuedAt: 0, acquiredAt: 119293, waitMs: { occupied: 56144, claimable: 63149 } },
    { queuedAt: 0, acquiredAt: 193309, waitMs: { occupied: 86933 } },
    { queuedAt: 1, acquiredAt: 10 },
    { queuedAt: 0, acquiredAt: 50, waitMs: { playing: 64 } },
  ]);
  expect(lane.waitByReasonMs).toMatchObject({ occupied: 143077, claimable: 63149, unknown: 106435, playing: 0 });
  expect(Object.values(lane.waitByReasonMs).reduce((a,b) => a + b, 0)).toBe(lane.totalWaitMs);
  expect(lane.maxWaitMs).toBe(193309);
});

const at = (ms) => new Date(ms).toISOString();
let db;
function session(id, task, options = { model: "m", effort: "medium", fast: false }) {
  db.prepare("INSERT INTO sessions VALUES (?,?,?,?,?)").run(id, task, at(0), "channel", JSON.stringify(options));
}
function item(s, type, start, fields) {
  db.prepare("INSERT INTO items VALUES (?,?,?,?)").run(s, type, at(start), JSON.stringify({ ...fields, raw: "PRIVATE" }));
}
function turn(s, start, end, usage) {
  item(s, "turn", start, { startedAt: at(start), endedAt: end == null ? null : at(end), state: end == null ? "running" : "completed", usage });
}
function delivery(id, rows) {
  const history = rows.map(([state, start, end, flags]) => ({ state, createdAt: at(start), updatedAt: at(end), ...flags, summary: "PRIVATE" }));
  db.prepare("INSERT INTO kv VALUES (?,?)").run("task-results:" + id, JSON.stringify(history));
}
function read() {
  db.exec("PRAGMA query_only=ON");
  return compare(db, ["task-a"], ["task-b"], 100);
}
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE tasks(id, manager_task_id, lead, column_name, created_at, archived_at);
    CREATE TABLE sessions(id, task_id, created_at, profile_id, options);
    CREATE TABLE items(session_id, type, created_at, body);
    CREATE TABLE kv(key, value);
    CREATE TABLE decisions(task_id, created_at, state, body);`);
  for (const id of ["task-a", "task-b", "task-c"]) {
    db.prepare("INSERT INTO tasks VALUES (?,?,?,?,?,NULL)").run(id, id === "task-c" ? "task-a" : null, id === "task-a" ? 1 : 0, "doing", at(0));
  }
});
afterEach(() => db.close());

it("distinguishes serial and parallel schedules for the same simulated workload and identical review time", () => {
  db.prepare("UPDATE tasks SET lead=1 WHERE id='task-b'").run();
  db.prepare("INSERT INTO tasks VALUES (?,?,?,?,?,NULL)").run("task-d", "task-b", 0, "done", at(0));
  for (const [root, card, parallel] of [["task-a", "task-c", false], ["task-b", "task-d", true]]) {
    session(root, root);
    const finish = parallel ? 35 : 65;
    turn(root, 0, 5);
    for (let i = 0; i < 3; i++) {
      const name = card + i;
      const start = 5 + (parallel ? 0 : i * 20);
      session(name, card);
      turn(name, start, start + 20, { input: 100, output: 30 });
    }
    turn(root, finish, finish + 10);
    delivery(root, [["accepted", finish, finish + 10]]);
  }
  const { a, b, configuration } = read();
  expect(configuration).toBe("matching-snapshot");
  expect(a.rows[0].execution).toMatchObject({ sessionMs: 60, parallelMs: 0 });
  expect(b.rows[0].execution).toMatchObject({ sessionMs: 60, parallelMs: 20 });
  expect(a.rows[0].tokens).toEqual(b.rows[0].tokens);
  expect(a.medianAcceptedMs - b.medianAcceptedMs).toBe(30);
});

it("counts only observed time, merges overlapping turns per session and intersects the union of decisions with idle time", () => {
  session("root", "task-a");
  session("one", "task-c");
  session("two", "task-c");
  turn("root", 0, 15, { input: 40, cachedInput: 12, output: 3 });
  turn("one", 10, 30);
  turn("one", 20, 40);
  turn("two", 30, 50, { input: 50, cachedInput: 20, output: 7 });
  turn("two", 70, 90);
  for (const [start, end] of [[35, 60], [55, 65]]) {
    db.prepare("INSERT INTO decisions VALUES (?,?,?,?)").run("task-c", at(start), "answered", JSON.stringify({ answeredAt: at(end), question: "PRIVATE" }));
  }
  db.prepare("INSERT INTO decisions VALUES (?,?,?,?)").run("task-a", at(78), "open", "{}");
  item("one", "tool", 10, { kind: "edit", status: "failed" });
  item("one", "tool", 12, { kind: "command", status: "completed" });
  item("two", "tool", 35, { kind: "edit", status: "completed" });
  delivery("task-a", [["returned", 51, 55], ["accepted", 72, 80]]);
  delivery("task-c", [["returned", 10, 12, { reopened: true }], ["returned", 20, 25], ["accepted", 30, 50]]);
  const report = read();
  expect(JSON.stringify(report)).not.toContain("PRIVATE");
  expect(report.a).toMatchObject({ accepted: 1, passedFirstTry: 0, medianAcceptedMs: 80, medianFirstSubmissionMs: 51 });
  expect(report.a.rows[0]).toMatchObject({
    observedMs: 80, firstRecordedEditMs: 35, firstPass: false, rootReturns: 1, childReturns: 1, resubmissionMs: 17,
    execution: { sessionMs: 60, idleMs: 30, allIdleMs: 20, pendingIdleMs: 15, parallelMs: 10, meanConcurrency: 0.75 },
    tokens: { turns: 5, coveredTurns: 2, inputUncached: 58, cached: 32, output: 10 },
  });
  expect(report.b.rows[0]).toMatchObject({ firstRecordedEditMs: null, execution: null, tokens: null, acceptedMs: null, firstPass: null });
});

it("excludes running, manual and missing outcomes from acceptance medians", () => {
  session("one", "task-c");
  session("two", "task-b");
  turn("one", 10, null);
  db.prepare("INSERT INTO decisions VALUES (?,?,?,?)").run("task-c", at(5), "open", "{}");
  delivery("task-b", [["manual", 25, 50]]);
  const report = read();
  expect(report.configuration).toBe("matching-snapshot");
  expect(report.a.rows[0]).toMatchObject({ status: "no-result", observedMs: 100, execution: { pendingIdleMs: 5, sessionMs: 90 } });
  expect(report.b.rows[0]).toMatchObject({ status: "manual", firstSubmissionMs: 25, observedMs: 50, firstPass: null });
  expect(report.b.medianAcceptedMs).toBeNull();
  expect(report.b.medianFirstSubmissionMs).toBeNull();
});

it("refuses overlap, invalid IDs and missing tasks, and surfaces configuration drift", () => {
  session("one", "task-c");
  session("two", "task-b", { model: "m", effort: "medium", fast: true });
  delivery("task-a", [["accepted", 20, 60]]);
  expect(() => compare(db, ["task-a"], ["task-c"])).toThrow(/重叠/);
  expect(() => compare(db, ["task-a"], ["task-' OR 1=1"])).toThrow(/任务ID/);
  expect(() => compare(db, ["task-a"], ["task-missing"])).toThrow(/不存在/);
  const report = read();
  expect(report.configuration).toBe("different");
  expect(report.a.passedFirstTry).toBe(1);
});

it("does not infer Fast or a duration from absent fields", () => {
  session("one", "task-c", { model: "m", effort: "high" });
  session("two", "task-b", { model: "m", effort: "high" });
  item("one", "turn", 0, { state: "completed", startedAt: at(0) });
  const report = read();
  expect(report.configuration).toBe("unknown");
  expect(report.a.rows[0]).toMatchObject({ missingTimes: 1, execution: null });
});

it("groups finished editor attempts by engine and project, including child tasks, with honest timing denominators", () => {
  session("one", "task-c");
  session("two", "task-b");
  const base = { taskId: "task-c", sessionId: "one", provider: "unity-editor", resourceId: "same", endReason: "release" };
  db.prepare("INSERT INTO kv VALUES (?,?)").run("editor-usage.v1", JSON.stringify([
    { ...base, queuedAt: 1, offeredAt: 6, acquiredAt: 9, endedAt: 19, check: { resultAt: 12, retestAt: 13, retestResultAt: 18, retestOutcome: "passed" }, timings: { preparedAt: 10, boundAt: 11, commandMs: 4, caseMs: 2, compileMs: 1 } },
    { ...base, acquiredAt: 21, endedAt: 51 },
    { ...base, queuedAt: 52, endedAt: 61, endReason: "timeout" },
    { ...base, queuedAt: 62, endedAt: 63, endReason: "cancel" },
    { ...base, provider: "different-engine", acquiredAt: 64, endedAt: 65 },
    { ...base, resourceId: "different", acquiredAt: 66, endedAt: 70, endReason: "invalidated" },
    { ...base, acquiredAt: 72, endedAt: 102 },
  ]));
  const { a, b } = read();
  expect(a.rows[0].editors).toEqual(a.editors);
  expect(a.editors).toMatchObject([
    { provider: "unity-editor", attempts: 4, legacyPairs: 0, holds: 2, repeatHolds: 1, waits: 1, medianWaitMs: 8, medianWakeToClaimMs: 3,
      successfulRuns: 1, medianSuccessfulHeldMs: 10, maxSuccessfulHeldMs: 10, medianReleaseTailMs: 1, medianBaselineMs: 1, medianPreparationMs: 0, medianCommandMs: 4, medianCaseMs: 2, compilationCount: 1, medianCompileMs: 1,
      totalHeldMs: 40, medianHeldMs: 20, p90HeldMs: 30, reported: 1, medianAfterResultMs: 7, retests: 1, timeouts: 1, cancelled: 1 },
    { provider: "different-engine", holds: 1, medianHeldMs: 1, medianWaitMs: null },
    { resourceId: "different", invalidated: 1, medianAfterResultMs: null },
  ]);
  expect(b.editors).toEqual([]);
});

it("reconstructs only complete legacy claims and does not count duplicate requests, modern receipts or leaked text", () => {
  session("one", "task-c");
  const slot = (start, action, state, extra = {}) => item("one", "tool", start, {
    name: "amo.unity_editor_slot", status: "completed", input: JSON.stringify({ action }),
    detail: JSON.stringify({ state, project: "PRIVATE", note: "acquired PRIVATE", ...extra }),
  });
  slot(1, "acquire", "queued");
  slot(2, "acquire", "queued");
  slot(4, "status", "queued");
  item("one", "user", 5, { id: "i-unity-editor-slot-sample", text: "PRIVATE" });
  slot(9, "acquire", "acquired");
  slot(10, "acquire", "acquired");
  slot(11, "status", "acquired");
  slot(19, "release", "released");
  slot(21, "acquire", "acquired", { heldMs: 0 });
  slot(29, "release", "released");
  slot(32, "acquire", "queued");
  slot(33, "cancel", "released");
  slot(35, "acquire", "acquired");
  item("one", "tool", 39, { name: "amo.unity_editor_slot", status: "completed", input: "truncated", detail: "truncated" });
  const report = read();
  expect(report.a.editors).toMatchObject([{ holds: 1, attempts: 1, legacyPairs: 1, medianWaitMs: 8, medianWakeToClaimMs: 4, medianHeldMs: 10, medianAfterResultMs: null }]);
  expect(JSON.stringify(report)).not.toContain("PRIVATE");
});

it("uses one task per observation, without counting a pending return as a completed retry", () => {
  db.prepare("INSERT INTO tasks VALUES (?,?,?,?,?,NULL)").run("task-d", null, 0, "done", at(0));
  delivery("task-a", [["accepted", 20, 50]]);
  delivery("task-b", [["returned", 60, 70]]);
  delivery("task-d", [["returned", 30, 40], ["returned", 50, 60], ["accepted", 70, 80]]);
  const report = compare(db, ["task-a", "task-d"], ["task-b"], 100);
  expect(report.a).toMatchObject({ count: 2, accepted: 2, passedFirstTry: 1, medianAcceptedMs: 65, medianFirstSubmissionMs: 25 });
  expect(report.a.rows[1].resubmissionMs).toBe(20);
  expect(report.b.rows[0]).toMatchObject({ status: "returned", firstPass: false, acceptedMs: null, resubmissionMs: null });
});
