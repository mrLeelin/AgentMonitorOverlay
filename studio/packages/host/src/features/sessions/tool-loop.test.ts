import { expect, it, vi } from "vitest";
import type { SessionItem, ToolFields } from "@amo-studio/protocol";
import { ToolLoopWatch } from "./tool-loop.js";

function fixture() {
  const remind = vi.fn(() => true), watch = new ToolLoopWatch(remind);
  const createdAt = new Date().toISOString();
  let seq = 0;
  const emit = (item: SessionItem, update = false) => watch.observe({ seq: item.seq, type: update ? "item.updated" : "item.appended", item });
  function start(sessionId = "s") {
    const turn = { sessionId, seq: ++seq, id: "row" + seq, type: "turn", turnId: "turn" + seq, state: "running", startedAt: createdAt, createdAt } as const;
    emit(turn);
    return turn;
  }
  function call(fields: Partial<ToolFields> = {}, sessionId = "s") {
    const row: SessionItem = { sessionId, seq: ++seq, id: "item" + seq, type: "tool", name: "read", kind: "read",
      status: "completed", summary: "private-path", detail: "private-result", createdAt, ...fields };
    emit({ ...row, status: "running" });
    emit(row, true);
    emit(row, true);
    return row;
  }
  function page(offset: number, runId = "private-run", detail = "content" + offset) {
    call({ name: "amo.team_unity_verification", kind: "mcp", summary: "team_unity_verification",
      input: JSON.stringify({ action: "log", file: "nunit", runId, offset, limit: 32000 }), detail });
  }
  return { remind, start, turn: start(), call, page, emit, watch };
}

it("recognizes three distinct retraced pages of the same run without counting ordinary pagination or a single retry", () => {
  const { page, remind, turn } = fixture();
  page(0);
  for (let i = 0; i < 228; i++) page(i * 32000);
  page(0, "another");
  page(32000, "another");
  page(64000, "another");
  page(0, undefined, "updated");
  page(0);
  page(32000);
  expect(remind).not.toHaveBeenCalled();
  page(64000);
  for (let i = 3; i < 228; i++) page(i * 32000);
  expect(remind).toHaveBeenCalledExactlyOnceWith("s", turn.id, "pagination", expect.stringContaining("续页标记"));
  expect(JSON.stringify(remind.mock.calls)).not.toContain("private");
});

it.each([256, 257, 300, 2048])("retains the beginning of a %i page result across a full pass", length => {
  const { page, remind, turn } = fixture();
  for (let i = 0; i < length; i++) page(i);
  page(0);
  page(1);
  expect(remind).not.toHaveBeenCalled();
  page(2);
  expect(remind).toHaveBeenCalledExactlyOnceWith("s", turn.id, "pagination", expect.any(String));
});

it("compares the most recent output for each position and keeps distinct sources separate", () => {
  const { page, remind } = fixture();
  for (const detail of ["a", "b", "c", "a", "b", "c"]) page(0, "revisions", detail);
  for (const run of ["one", "two"]) for (let i = 0; i < 320; i++) page(i, run);
  page(0, "one");
  page(1, "one");
  page(2, "two");
  expect(remind).not.toHaveBeenCalled();
  page(0, "two");
  page(1, "two");
  expect(remind).toHaveBeenCalledTimes(1);
});

it.each([
  { kind: "command", name: "shell", input: "npm test", exitCode: 1, detail: "1 failed, 5 passed" },
  { kind: "command", name: "shell", input: "npm test | rg FAIL", exitCode: 1, detail: "Expected 1, got 0" },
  { kind: "command", name: "shell", input: "npm test", exitCode: 1, detail: "" },
  { kind: "search", name: "shell", input: "rg foo", exitCode: 1, detail: "permission denied" },
  { kind: "mcp", name: "amo.team_unity_verification", input: '{"action":"status","runId":"invalid"}', detail: "运行号无效" },
  { kind: "mcp", name: "mcp__amo__session_wait", input: '{"id":"missing"}', detail: "会话不存在" },
  { kind: "edit", name: "edit", input: "same patch", detail: "Invalid context" },
] satisfies Partial<ToolFields>[])("counts matching $name failures for $input but resets after progress", fields => {
  const { call, remind, turn } = fixture();
  const fail = () => call({ ...fields, status: "failed" });
  fail(); fail();
  call({ name: "amo.team_unity_verification", kind: "mcp", input: '{"action":"status"}' });
  fail(); fail();
  expect(remind).not.toHaveBeenCalled();
  fail(); fail();
  expect(remind).toHaveBeenCalledExactlyOnceWith("s", turn.id, "failure", expect.any(String));
});

it("ignores ordinary no-match exit codes even across identical consecutive calls", () => {
  const { call, remind } = fixture();
  for (const input of ["rg abc", "git grep xyz", "Get-Content sample.txt | Select-String xyz"]) {
    for (let n = 0; n < 5; n++) call({ kind: "command", name: "shell", input, status: "failed", exitCode: 1, detail: "" });
  }
  expect(remind).not.toHaveBeenCalled();
});

it("counts identical finished reads once per item and requires matching arguments, output and cwd", () => {
  const { call, remind, turn } = fixture();
  for (let i = 0; i < 20; i++) {
    call({ input: "read " + i });
    call({ detail: "revision " + i });
    call({ cwd: "folder" + i });
  }
  for (let i = 0; i < 3; i++) call();
  expect(remind).not.toHaveBeenCalled();
  for (let i = 0; i < 10; i++) call();
  expect(remind).toHaveBeenCalledExactlyOnceWith("s", turn.id, "repeat", expect.any(String));
  expect(JSON.stringify(remind.mock.calls)).not.toContain("private");
});

it("requires consecutive matching errors and ignores normal search exits, waits and successful mutations", () => {
  const { call, remind } = fixture();
  const failed = { name: "shell", kind: "command", input: "run", detail: "error", status: "failed" } as const;
  for (let i = 0; i < 12; i++) {
    call({ ...failed, exitCode: 1, kind: "search", detail: "No matches found" });
    call({ ...failed, input: "run " + i });
    call({ name: "amo.team_unity_verification", kind: "mcp", input: '{"action":"status","runId":"a"}' });
    call({ name: "mcp__amo__session_wait", kind: "mcp" });
    call({ name: "mcp__amo__task_send", kind: "mcp" });
    call({ name: "shell", input: "git status", kind: "list" });
  }
  call(failed);
  call(failed);
  call({ kind: "edit" });
  call(failed);
  call(failed);
  expect(remind).not.toHaveBeenCalled();
  call(failed);
  call(failed);
  expect(remind).toHaveBeenCalledExactlyOnceWith("s", expect.any(String), "failure", expect.any(String));
});

it("treats reordered JSON keys as one request and expires the reminder with the turn", () => {
  const { call, start, remind, turn, emit } = fixture();
  const query = (i: number) => call({ kind: "mcp", name: "mcp__amo__task_get", input: i % 2 ? '{"taskId":"a","limit":10}' : '{"limit":10,"taskId":"a"}' });
  for (let i = 0; i < 8; i++) query(i);
  emit({ ...turn, state: "completed" }, true);
  for (let i = 0; i < 8; i++) query(i);
  expect(remind).toHaveBeenCalledTimes(1);
  const next = start();
  for (let i = 0; i < 4; i++) query(i);
  expect(remind).toHaveBeenCalledTimes(2);
  expect(remind).toHaveBeenLastCalledWith("s", next.id, "repeat", expect.any(String));
});

it("isolates sessions and turns, clearing history on progress, late updates, completion and purge", () => {
  const { call, remind, start, turn, emit, watch } = fixture();
  start("b");
  for (let i = 0; i < 3; i++) { call(); call({}, "b"); }
  call({ scriptWrites: [{ path: "file", result: "changed" }] });
  call();
  emit({ ...turn, state: "completed" }, true);
  const next = start();
  for (let i = 0; i < 4; i++) emit({ ...call({}, "other"), sessionId: "s", raw: { runtime: "codex", method: "tool", turnId: turn.turnId } }, true);
  watch.observe({ seq: 100, type: "data.purged", sessionIds: ["b"], taskIds: [], topicIds: [], workspaceIds: [] });
  call({}, "b");
  for (let i = 0; i < 3; i++) call();
  expect(remind).not.toHaveBeenCalled();
  call();
  expect(remind).toHaveBeenCalledExactlyOnceWith("s", next.id, "repeat", expect.any(String));
});
