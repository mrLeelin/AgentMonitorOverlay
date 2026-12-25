import { afterEach, expect, it, vi } from "vitest";
import { WorkerWatch } from "./worker-watch.js";

const base = { sessionId: "worker", createdAt: "2026-12-24T00:00:00Z", seq: 2 };
const turn = { ...base, seq: 1, type: "turn", state: "running", turnId: "turn", startedAt: base.createdAt, id: "item" } as const;
const read = { ...base, type: "tool", status: "completed", name: "read", kind: "read", summary: "" } as const;
function setup() {
  vi.useFakeTimers();
  const notify = vi.fn(), watch = new WorkerWatch(notify);
  watch.start(turn);
  return { notify, watch };
}
afterEach(() => vi.useRealTimers());

const compaction = { ...base, type: "compaction", state: "completed", trigger: "auto", id: "compact" } as const;

it.each([true, false])("never infers a stall from time, counters, returns or compaction alone (read-only %s)", async readOnly => {
  const { watch, notify } = setup();
  watch.start(turn, "previous-return", readOnly);
  await Promise.resolve();
  for (let i = 0; i < 857; i++) {
    const item = { ...read, id: String(i), summary: "file", input: String(i) };
    watch.observe({ ...item, status: "running" });
    watch.observe(item);
    watch.observe(item);
    if (i % 100 === 0) watch.observe({ ...compaction, id: "c" + i });
  }
  vi.advanceTimersByTime(86400_000);
  expect(watch.status("worker")).toMatchObject({ stage: "observe", calls: 857, compactions: 9 });
  expect(notify).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([1, 120_000, 3_600_000])("compares exact evidence across commands and compaction at any pace (%d ms)", interval => {
  const { watch, notify } = setup();
  const query = { ...read, id: "one", summary: "Guide.cs", input: "lines 4-9", detail: "old" };
  watch.observe(query);
  vi.advanceTimersByTime(interval);
  watch.observe(compaction);
  watch.observe({ ...query, id: "range", input: "lines 12-15" });
  watch.observe({ ...query, id: "new", detail: "new" });
  watch.observe({ ...query, id: "cmd", kind: "command" });
  expect(notify).not.toHaveBeenCalled();
  watch.observe({ ...query, id: "back" });
  expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stage: "review", evidence: { previous: "one", current: "back", kind: "read" } }));
  for (let i = 0; i < 100; i++) watch.observe({ ...query, id: "more-" + i });
  vi.advanceTimersByTime(86400_000);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(watch.watching(turn)).toBe(true);
});

it("distinguishes a retraced investigation from repeated polling and never requests a stop", () => {
  const { watch, notify } = setup();
  const poll = { ...read, kind: "command" as const, summary: "status" };
  for (let i = 0; i < 99; i++) watch.observe({ ...poll, id: "p" + i });
  expect(notify).not.toHaveBeenCalled();
  for (const [i, summary] of ["A", "B", "A", "B"].entries()) watch.observe({ ...read, summary, id: "q"+i });
  expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stage: "remind" }));
  watch.observe(compaction);
  watch.observe({ ...read, id: "retry", summary: "B" });
  expect(notify.mock.calls.map(([s]) => s.stage)).toEqual(["remind", "review"]);
});

it("reports a return to the same investigation after steering, including mixed commands", () => {
  const { watch, notify } = setup();
  for (const [i, summary] of ["A", "B", "A", "B", "A", "B"].entries()) {
    watch.observe({ ...read, id: "file-" + i, summary });
    watch.observe({ ...read, id: "cmd-" + i, kind: "command", summary: "git status" });
  }
  expect(notify.mock.calls.map(([s]) => s.stage)).toEqual(["remind", "review"]);
  expect(notify.mock.calls[1]![0].evidence).toMatchObject({ previous: "file-3", current: "file-5" });
  expect(watch.watching(turn)).toBe(true);
});

it("does not treat manual or failed compaction as a context change", () => {
  const { watch, notify } = setup();
  watch.observe({ ...read, id: "read", summary: "target" });
  watch.observe({ ...compaction, id: "manual", trigger: "manual" });
  watch.observe({ ...compaction, id: "fail", state: "failed" });
  watch.observe({ ...read, id: "same", summary: "target" });
  expect(watch.status("worker")).toMatchObject({ stage: "observe", compactions: 0 });
  expect(notify).not.toHaveBeenCalled();
});

it("compares command output across automatic compaction without classifying routine polling", () => {
  const { watch, notify } = setup();
  const command = { ...read, kind: "command" as const, summary: "list tests", detail: "no matching tests", exitCode: 0 };
  for (let i = 0; i < 100; i++) watch.observe({ ...command, id: "poll" + i });
  watch.observe(compaction);
  watch.observe({ ...command, id: "different", detail: "one result" });
  watch.observe({ ...command, id: "unknown", detail: "" });
  expect(notify).not.toHaveBeenCalled();
  watch.observe({ ...command, id: "repeated" });
  expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stage: "review", evidence: { previous: "poll99", current: "repeated", kind: "command" } }));
  expect(watch.watching(turn)).toBe(true);
});

it("reports a repeated frozen-history failure only for the same operation, ref, path and output", () => {
  const { watch, notify } = setup();
  const failed = { ...read, name: "mcp__amo__git_history", kind: "mcp" as const, status: "failed" as const,
    input: JSON.stringify({ operation: "show", ref: "a", path: "Missing.cs" }), detail: "not found" };
  watch.start(turn, undefined, true);
  watch.observe({ ...failed, id: "one" });
  watch.observe({ ...failed, input: JSON.stringify({ operation: "show", ref: "b", path: "Missing.cs" }), id: "other" });
  watch.observe({ ...failed, name: "mcp__amo__task_get", id: "poll1" });
  watch.observe({ ...failed, name: "mcp__amo__task_get", id: "poll2" });
  expect(notify).not.toHaveBeenCalled();
  watch.observe({ ...failed, id: "two" });
  expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stage: "review", evidence: { previous: "one", current: "two", kind: "mcp" } }));
  expect(watch.watching(turn)).toBe(true);
});

it("distinguishes identical failed operations from different diagnostics", () => {
  const { watch, notify } = setup();
  const failed = { ...read, kind: "command" as const, status: "failed" as const, summary: "test", detail: "Missing dependency" };
  watch.observe({ ...failed, id: "first" });
  watch.observe({ ...failed, id: "other", detail: "Compilation error" });
  expect(notify).not.toHaveBeenCalled();
  watch.observe({ ...failed, id: "same" });
  expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stage: "review", evidence: { previous: "first", current: "same", kind: "command" } }));
});

it("only notifies about an appointment, ignores read-only requests and invalidates revoked reviews", () => {
  const { watch, notify } = setup();
  watch.start(turn, undefined, true);
  watch.requestSwitch("worker", "appointment");
  expect(notify).not.toHaveBeenCalled();
  watch.start(turn);
  watch.requestSwitch("worker", "appointment");
  watch.requestSwitch("worker", "appointment");
  const snapshot = watch.current("worker")!;
  for (let i = 0; i < 100; i++) watch.observe({ ...read, id: "query" + i, summary: "same" });
  vi.advanceTimersByTime(86400_000);
  expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stage: "review" }));
  watch.requestSwitch("worker");
  expect(watch.watching(turn, snapshot.cycle)).toBe(false);
  expect(watch.status("worker")).toMatchObject({ stage: "observe", calls: 0 });
});

it("retries a suppressed signal on settlement without polling or replaying stale evidence", () => {
  const { watch, notify } = setup();
  notify.mockReturnValueOnce(false);
  watch.requestSwitch("worker", "appointment");
  vi.advanceTimersByTime(3_600_000);
  expect(notify).toHaveBeenCalledTimes(1);
  watch.observe({ ...read, id: "complete" });
  expect(notify).toHaveBeenCalledTimes(2);
  expect(watch.status("worker")?.stage).toBe("reviewed");
  notify.mockReturnValueOnce(false);
  watch.requestSwitch("worker", "new");
  watch.observe({ ...read, id: "edit", scriptWrites: [{ path: "file", result: "changed" }] });
  watch.retry("worker");
  expect(notify).toHaveBeenCalledTimes(3);
  expect(watch.status("worker")?.stage).toBe("observe");
});

it("clears old evidence and current approvals at progress, new instructions and turn end", () => {
  const { watch, notify } = setup();
  const reset = watch.invalidated = vi.fn();
  watch.observe({ ...read, id: "before", summary: "same" });
  watch.observe(compaction);
  watch.observe({ ...base, type: "user", fromPerson: true, id: "instruction", text: "更正" });
  watch.observe({ ...read, id: "after", summary: "same" });
  watch.observe({ ...read, id: "edit", kind: "edit" });
  expect(watch.status("worker")).toMatchObject({ stage: "observe", calls: 0, compactions: 0 });
  watch.observe({ ...turn, id: "new", seq: 5 });
  expect(watch.status("worker")).toBeUndefined();
  watch.start(turn);
  watch.observe({ ...turn, state: "completed" });
  expect(reset).toHaveBeenCalledTimes(4);
  expect(notify).not.toHaveBeenCalled();
  watch.stop();
});
