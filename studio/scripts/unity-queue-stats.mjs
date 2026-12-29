// Run inside studio. No Host connection or Editor startup, even with an empty queue.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";

function distribution(values) {
  const list = values.filter(x => Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  const n = list.length;
  if (!n) return { n };
  return { n, p50: Math.round((list[Math.floor((n - 1) / 2)] + list[Math.floor(n / 2)]) / 2), p90: Math.round(list[Math.ceil(n * .9) - 1]) };
}

export function queueStats(db, until = Date.now(), hours = 24) {
  if (!Number.isSafeInteger(until) || !Number.isFinite(hours) || hours <= 0 || hours > 24 * 365) throw new Error("时间范围无效");
  const since = until - hours * 3600_000;
  function rows(key) {
    const stored = JSON.parse(db.prepare("SELECT value FROM kv WHERE key=?").get(key)?.value ?? "[]");
    if (!Array.isArray(stored)) throw new Error("验收记录格式错误");
    return stored;
  }
  const runs = rows("plane-unity.runs").filter(r => r.queuedAt >= since && r.queuedAt <= until && r.finishedAt >= r.queuedAt &&
    r.finishedAt <= until && r.report?.pid && r.report.execution && !r.reusedFrom);
  const groups = Object.entries(Object.groupBy(runs, r => r.mode + "/" + r.report.execution)).map(([kind, list]) => {
    const passed = list.filter(r => r.state === "ready");
    return {
      kind, count: list.length, passed: passed.length, failed: list.filter(r => r.state === "failed").length,
      queueMs: distribution(list.map(r => r.timings?.queueMs)),
      passedSlotMs: distribution(passed.map(r => r.finishedAt - r.preparingAt)),
      passedTotalMs: distribution(passed.map(r => r.finishedAt - r.requestedAt)),
      transitionMs: distribution(list.map(r => r.timings?.transitionMs)), cleanupMs: distribution(list.map(r => r.cleanupMs)),
    };
  });
  const events = rows("unity.acceptance.editor-events").filter(e => e.at >= since && e.at <= until);
  return { from: new Date(since).toISOString(), until: new Date(until).toISOString(), completed: runs.length,
    reused: runs.filter(r => r.report.execution === "reused").length, groups, retainedEvents: events.length,
    exitCounts: Object.fromEntries(Object.entries(Object.groupBy(events.filter(e => e.event === "exit"),
      e => e.cause ?? (e.execution === "batch" && e.code === 0 ? "batch-completed" : "unknown"))).map(([k, list]) => [k, list.length])),
    events };
}

if (import.meta.main) {
  let db;
  try {
    const { values } = parseArgs({ options: { hours: { type: "string" }, until: { type: "string" }, db: { type: "string" }, events: { type: "boolean" } } });
    db = new DatabaseSync(values.db || join(process.env.AMO_STUDIO_DATA_DIR || join(import.meta.dirname, "../.data"), "studio.db"), { readOnly: true });
    db.exec("PRAGMA query_only=ON; BEGIN");
    const result = queueStats(db, values.until ? Date.parse(values.until) : Date.now(), Number(values.hours ?? 24));
    if (!values.events) delete result.events;
    console.log(JSON.stringify(result, null, 2));
  } catch {
    console.error("无法读取 Unity 验收记录。请检查 Studio 数据库和时间范围。用法 node scripts/unity-queue-stats.mjs [--hours 24] [--until ISO时间] [--events] [--db 文件]");
    process.exitCode = 1;
  } finally { db?.close(); }
}
