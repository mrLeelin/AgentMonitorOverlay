// Read the same local receipts as the Unity console. Never open the project or its database.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const duration = value => Number.isFinite(value) && value >= 0 ? value : undefined;
const seconds = ms => duration(ms) === undefined ? "—" : Number((ms / 1000).toFixed(3));
const stages = { preflight: "预检", queue: "排队", preparing: "准备", execution: "运行", cleanup: "清理" };

export function summarize(history, limit) {
  const rows = history.filter(r => r.actual === "background" && !r.selfTest && !r.reusedFrom).slice(0, limit).map(r => {
    const t = r.timings ?? {}, a = r.accounting;
    // Old Hosts overwrote queuedAt at admission. A failed preflight has no reliable start time.
    const legacy = r.startedAt && r.queuedAt && t.queueMs != null && r.finishedAt >= r.queuedAt &&
      t.preflightMs != null && t.preflightWaitMs != null ? r.finishedAt - r.queuedAt + t.preflightMs + t.preflightWaitMs : undefined;
    return { id: r.id, mode: r.mode, target: r.buildTarget, state: r.state, execution: r.report?.execution,
      elapsedMs: duration(a?.elapsedMs ?? legacy), ...t, finalizeMs: a?.finalizeMs, cleanupMs: a?.cleanupMs,
      invalidatedAt: a?.invalidatedAt, retryOf: a?.retryOf, previousElapsedMs: a?.previousElapsedMs };
  });
  const measured = rows.filter(r => r.elapsedMs != null);
  const sum = list => list.reduce((total, r) => total + r.elapsedMs, 0);
  const classified = rows.filter(r => r.finalizeMs != null || r.invalidatedAt || r.retryOf);
  return { rows, measured: measured.length, meanMs: measured.length ? sum(measured) / measured.length : undefined,
    invalidatedMs: classified.length ? sum(measured.filter(r => r.invalidatedAt)) : undefined,
    retryMs: classified.length ? sum(measured.filter(r => r.retryOf)) : undefined };
}

async function main() {
  const { values } = parseArgs({ options: { json: { type: "boolean" }, limit: { type: "string", default: "10" } } });
  const limit = Number(values.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("请用 --limit 指定 1 到 100 的条数。");
  const dir = process.env.AMO_STUDIO_DATA_DIR || fileURLToPath(new URL("../.data", import.meta.url));
  const url = new URL(JSON.parse(readFileSync(join(dir, "host.json"), "utf8")).url);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") throw new Error("需要本机 Studio Host。");
  const token = readFileSync(join(dir, "host-token"), "utf8").trim();
  const res = await fetch(url.origin + "/api/unity/console", { redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { authorization: "Bearer " + token } });
  if (!res.ok) throw new Error("无法读取 Unity 验收记录，HTTP " + res.status);
  const report = summarize((await res.json()).history, limit);
  if (values.json) return console.log(JSON.stringify(report, null, 2));
  console.table(report.rows.map(r => ({
    运行: r.id.slice(0, 8), 模式: r.mode, 目标: r.target ?? "默认", 结果: r.state === "ready" ? "通过" : "未通过",
    总计: seconds(r.elapsedMs), 冻结: seconds(r.freezeMs), 预检等待: seconds(r.preflightWaitMs), 预检: seconds(r.preflightMs),
    排队: seconds(r.queueMs), 同步: seconds(r.checkoutMs), 首次预热: seconds(r.warmupMs), Editor: seconds(r.editorMs),
    导入: seconds(r.importMs), 编译: seconds(r.compileMs), 测试: seconds(r.testMs), 收尾: seconds(r.finalizeMs),
    清理: seconds(r.cleanupMs), 失效: stages[r.invalidatedAt] ?? "—", 重跑来源: r.retryOf?.slice(0, 8) ?? "—",
  })));
  console.log("单位为秒。总计从预检申请到结果落盘，冻结另列。导入、编译、测试与 Editor 有重叠，清理包含在收尾内。");
  console.log("有总耗时记录", report.measured, "轮，平均", seconds(report.meanMs), "秒。已标记失效", seconds(report.invalidatedMs),
    "秒，同范围后续重跑", seconds(report.retryMs), "秒。各轮可能重叠，缺失项显示 —。");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch(error => { console.error("读取后台验收耗时失败。", error.message); process.exitCode = 1; });
