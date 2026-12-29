import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { queueStats } from "./unity-queue-stats.mjs";

it("separates dispatch kinds, excludes replays and never invents missing timings or exit reasons", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT)");
    const insert = db.prepare("INSERT INTO kv VALUES (?,?)");
    const base = { mode: "editmode", state: "ready", queuedAt: 20, preparingAt: 100, finishedAt: 300, report: { pid: 8, execution: "resident" } };
    insert.run("plane-unity.runs", JSON.stringify([base, { ...base, finishedAt: 200 }, { ...base, state: "failed" },
      { ...base, report: { pid: 8, execution: "reused" } }, { ...base, finishedAt: 501 }, { ...base, reusedFrom: { runId: "old" } },
      { ...base, report: undefined }, { ...base, mode: "compile", report: { pid: 9, execution: "batch" } }]));
    insert.run("unity.acceptance.editor-events", JSON.stringify([{ at: 101, event: "release", cause: "growth" },
      { at: 200, event: "exit", cause: "growth" }, { at: 300, event: "exit" }, { at: 501, event: "exit" }]));
    db.exec("PRAGMA query_only=ON");
    const result = queueStats(db, 500);
    expect(result).toMatchObject({ completed: 5, reused: 1, retainedEvents: 3, exitCounts: { growth: 1, unknown: 1 } });
    expect(result.groups[0]).toMatchObject({ kind: "editmode/resident", count: 3, passed: 2, failed: 1,
      passedSlotMs: { n: 2, p50: 150, p90: 200 }, passedTotalMs: { n: 0 }, queueMs: { n: 0 } });
    expect(() => queueStats(db, 500, 0)).toThrow();
  } finally { db.close(); }
});
