// 从 studio 运行 node scripts/compare-managed-tasks.mjs --help。只读本机记录，不调用 Host 或模型。
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { editorObservations, summarizeEditors } from "./editor-usage.mjs";

const help = `node scripts/compare-managed-tasks.mjs --a 任务ID,任务ID --b 任务ID,任务ID [--db studio.db]
指定两组互不重叠的完整任务 ID。按当前管理树纳入下辖卡片，只输出统计字段和会话配置。
时间单位 ms，从任务创建到末版正式通过。未通过的观测截至查询时，手动完成或缺少结束记录不推算通过时间。
并发和 idleMs 按执行卡的回合区间统计，含工具时间。allIdleMs 还扣除主控工作。pendingIdleMs 是执行空档与待决区间的交集，不能据此断定停工原因。
firstRecordedEditMs 只看标记为完成的编辑工具记录，未识别的修改不推算。resubmissionMs 累加正式退回到下一次提交的历时，尚未重提的标为未知。
交付中位数仅统计已通过的任务。模型配置是当前会话快照，默认值未知或配置不同不能按同配置比较。请另行核对需求与验收标准。
editors 按引擎和工程分组，限观测期内已结束的记录。新版保留最近 1024 条，旧版仅纳入有明确获取和释放回执的样本。等待只统计排队后取得使用权的区间，可与独立工作重叠。结果后耗时从首次回报起算，含复测和恢复。空值代表缺少样本。`;
const time = (s) => Date.parse(s);

// 同一会话可能有相邻或交叠的回合，先合并，避免把一个执行者算两次。
function sweep(start, end, sessions, decisions) {
  const events = [[end, 0, 0, 0]];
  for (const { lead, intervals } of sessions) {
    let until = start;
    for (const [a, b] of intervals.sort(([x], [y]) => x - y)) {
      const lo = Math.max(until, a), hi = Math.min(end, b);
      if (hi <= lo) continue;
      events.push([lo, lead ? 0 : 1, 1, 0], [hi, lead ? 0 : -1, -1, 0]);
      until = hi;
    }
  }
  for (const [a, b] of decisions) {
    const lo = Math.max(a, start), hi = Math.min(end, b);
    if (hi > lo) events.push([lo, 0, 0, 1], [hi, 0, 0, -1]);
  }
  let last = start, active = 0, total = 0, pending = 0;
  let sessionMs = 0, parallelMs = 0, idleMs = 0, allIdleMs = 0, pendingIdleMs = 0;
  for (const [at, delta, any, questions] of events.sort(([a], [b]) => a - b)) {
    const ms = at - last;
    sessionMs += ms * active;
    if (active > 1) parallelMs += ms;
    if (!total) allIdleMs += ms;
    if (!active) {
      idleMs += ms;
      if (pending) pendingIdleMs += ms;
    }
    last = at;
    active += delta;
    total += any;
    pending += questions;
  }
  return { sessionMs, parallelMs, idleMs, allIdleMs, pendingIdleMs, meanConcurrency: Number((sessionMs / (end - start)).toFixed(2)) };
}

// 仅提取数值、时间、状态和模型标识。原始说明、命令、验收内容和问题正文均留在 SQLite 内。
function sample(db, id, seen, now, observations) {
  const tasks = db.prepare(`WITH RECURSIVE tree(id) AS (
    SELECT id FROM tasks WHERE id=? UNION SELECT t.id FROM tasks t JOIN tree ON t.manager_task_id=tree.id
  ) SELECT id, lead, column_name, created_at, archived_at FROM tasks JOIN tree USING(id)`).all(id);
  const root = tasks.find(t => t.id === id);
  if (!root) throw new Error("指定的任务不存在，请核对完整任务 ID 和数据库。");
  for (const t of tasks) {
    if (seen.has(t.id)) throw new Error("所选任务重复或管理树有重叠。");
    seen.add(t.id);
  }
  const results = db.prepare(`SELECT r.value ->> '$.state' state, r.value ->> '$.createdAt' created,
      r.value ->> '$.updatedAt' updated, r.value ->> '$.reopened' reopened, r.value ->> '$.withdrawn' withdrawn
    FROM kv k, json_each(k.value) r WHERE k.key=? ORDER BY r.key`);
  const history = results.all("task-results:" + id);
  const latest = history.at(-1);
  const start = time(root.created_at);
  const accepted = latest?.state === "accepted" ? time(latest.updated) : NaN;
  const end = Number.isFinite(accepted) ? accepted : latest?.state === "manual" ? time(latest.updated)
    : root.archived_at ? time(root.archived_at) : root.column_name === "done" ? NaN : now;
  const offset = t => t >= start && t <= now ? t - start : null;
  const returned = r => r.state === "returned" && !r.reopened && !r.withdrawn;
  const retries = history.flatMap((r, i) => returned(r) ? [time(history[i + 1]?.created) - time(r.updated)] : []);
  const sessions = db.prepare(`SELECT id,profile_id,options ->> '$.model' model,options ->> '$.effort' effort,options ->> '$.fast' fast
    FROM sessions WHERE task_id=? AND created_at<=?`);
  const turns = db.prepare(`SELECT body ->> '$.startedAt' started, body ->> '$.endedAt' ended, body ->> '$.state' state,
      body ->> '$.usage.input' input, body ->> '$.usage.cachedInput' cached, body ->> '$.usage.output' output
    FROM items WHERE session_id=? AND type='turn'`);
  const edit = db.prepare(`SELECT min(created_at) at FROM items WHERE session_id=? AND type='tool'
    AND body ->> '$.kind'='edit' AND body ->> '$.status'='completed'`);
  const questions = db.prepare(`SELECT created_at, state, body ->> '$.answeredAt' answered FROM decisions WHERE task_id=?`);
  const work = [], pending = [], configs = new Map(), editors = [];
  const tokens = { inputUncached: 0, cached: 0, output: 0, coveredTurns: 0, turns: 0 };
  let firstEdit = Infinity, missingTimes = 0, childReturns = 0;
  const validWindow = end > start && end <= now;
  for (const t of tasks) {
    if (t.id !== id) childReturns += results.all("task-results:" + t.id).filter(r => returned(r) && time(r.updated) >= start && time(r.updated) <= end).length;
    if (!validWindow) continue;
    for (const d of questions.all(t.id)) {
      const a = time(d.created_at), b = d.state === "open" ? end : time(d.answered);
      if (a >= end) continue;
      if (b >= a) pending.push([a, b]);
      else missingTimes++;
    }
    for (const s of sessions.all(t.id, new Date(end).toISOString())) {
      const { id: sid, ...options } = s;
      editors.push(...observations(sid, t.id, start, end));
      const config = { role: t.lead ? "lead" : "worker", ...options, fast: options.fast == null ? null : !!options.fast };
      configs.set(JSON.stringify(config), config);
      const intervals = [];
      for (const row of turns.all(sid)) {
        const a = time(row.started), b = row.state === "running" ? end : time(row.ended);
        if (a >= end || b < start) continue;
        if (b >= a) intervals.push([a, b]);
        else missingTimes++;
        tokens.turns++;
        // 统计已完整落在窗口内的回合。input 包含缓存，与 Studio 统计页口径一致。
        if (a >= start && b <= end && row.state !== "running" && row.input + row.output > 0) {
          const cached = Math.min(row.input ?? 0, row.cached ?? 0);
          tokens.inputUncached += (row.input ?? 0) - cached;
          tokens.cached += cached;
          tokens.output += row.output ?? 0;
          tokens.coveredTurns++;
        }
      }
      if (intervals.length) work.push({ lead: t.lead, intervals });
      const at = time(edit.get(sid).at);
      if (at >= start && at <= end) firstEdit = Math.min(firstEdit, at);
    }
  }
  return {
    id, status: latest?.state ?? (root.column_name === "done" ? "done-without-result" : "no-result"),
    firstSubmissionMs: offset(time(history[0]?.created)), acceptedMs: offset(accepted), firstRecordedEditMs: offset(firstEdit),
    firstPass: !latest || latest.state === "manual" || latest.withdrawn || latest.reopened ? null
      : latest.state === "accepted" ? history.length === 1 : retries.length ? false : null,
    rootReturns: retries.length, childReturns: validWindow ? childReturns : null,
    resubmissionMs: retries.every(ms => ms >= 0) ? retries.reduce((sum, ms) => sum + ms, 0) : null,
    observedMs: validWindow ? end - start : null, missingTimes,
    execution: work.some(s => !s.lead) && !missingTimes ? sweep(start, end, work, pending) : null,
    tokens: tokens.turns ? tokens : null, configs: [...configs.values()], editors,
  };
}

function summarize(rows) {
  const accepted = rows.filter(r => r.acceptedMs != null);
  const median = (key) => {
    const values = accepted.map(r => r[key]).filter(Number.isFinite).sort((a, b) => a - b);
    const n = values.length;
    return n ? (values[Math.floor((n - 1) / 2)] + values[Math.floor(n / 2)]) / 2 : null;
  };
  return { count: rows.length, accepted: accepted.length, passedFirstTry: accepted.filter(r => r.firstPass).length,
    medianFirstSubmissionMs: median("firstSubmissionMs"), medianAcceptedMs: median("acceptedMs"),
    editors: summarizeEditors(rows.flatMap(r => r.editors)), rows: rows.map(r => ({ ...r, editors: summarizeEditors(r.editors) })) };
}

export function compare(db, a, b, now = Date.now()) {
  if (![a, b].every(g => g.length && g.every(id => /^task-[\w-]+$/.test(id)))) throw new Error(help);
  const seen = new Set();
  const observations = editorObservations(db);
  const groups = [a, b].map(g => summarize(g.map(id => sample(db, id, seen, now, observations))));
  const all = groups.flatMap(g => g.rows);
  const profiles = all.map(r => r.configs.map(c => JSON.stringify(c)).sort().join("\n"));
  const unknown = all.some(r => !r.configs.length || r.configs.some(c => Object.values(c).some(v => v == null)));
  return { measuredAt: new Date(now).toISOString(), configuration: new Set(profiles).size > 1 ? "different" : unknown ? "unknown" : "matching-snapshot",
    note: "仅比较当前会话配置。不同任务、验收标准或未完成记录不能用于推断提速比例。", a: groups[0], b: groups[1] };
}

if (import.meta.main) {
  let db;
  try {
    const { values } = parseArgs({ options: { a: { type: "string" }, b: { type: "string" }, db: { type: "string" }, help: { type: "boolean" } } });
    if (values.help) console.log(help);
    else {
      const path = values.db || join(process.env.AMO_STUDIO_DATA_DIR || join(import.meta.dirname, "../.data"), "studio.db");
      db = new DatabaseSync(path, { readOnly: true });
      db.exec("PRAGMA query_only=ON; BEGIN");
      console.log(JSON.stringify(compare(db, (values.a ?? "").split(","), (values.b ?? "").split(",")), null, 2));
    }
  } catch (err) {
    console.error(err.code ? "无法读取对照数据，请检查参数和 Studio 数据库。\n" + help : err.message);
    process.exitCode = 1;
  } finally { db?.close(); }
}
