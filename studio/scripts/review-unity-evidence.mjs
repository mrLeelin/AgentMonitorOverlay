import { mkdir, mkdtemp, readFile, realpath, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { readUnityChecks, readUnityTimings } from "../packages/host/dist/features/unity/shared-process.js";
import { encodeSequence, sequenceTestName, validateSequenceIndex, verifySequenceResults } from "../packages/host/dist/features/unity/shared-sequence.js";
import { kitReceipt } from "../packages/host/dist/features/unity/acceptance-kit.js";
import { inspectVisual } from "../packages/host/dist/features/unity/visual-review.js";
import { inspectScreenshots, screenshotLabels } from "../packages/host/dist/features/unity/screenshots.js";
import { unityVisualFile } from "../packages/host/dist/core/unity-test-plan.js";

async function main() {
  const [directory, commit, count, ...rest] = process.argv.slice(2);
  const rebuild = rest.length === 2 && rest[0] === "--recheck" && rest[1] === "--reencode";
  const recheck = rebuild || rest.length === 1 && rest[0] === "--recheck";
  if (!directory || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit ?? "") || !/^(?:[1-9]\d?|100)$/.test(count ?? "") || (rest.length && !recheck)) {
    throw new Error("用法 node scripts/review-unity-evidence.mjs <运行目录> <候选完整提交> <完成条件数> [--recheck [--reencode]]");
  }
  const dir = resolve(directory);
  const file = (name) => join(dir, name);
  const read = (name) => readFile(file(name), "utf8");
  const launch = JSON.parse(await read("launch.json"));
  if (launch.commit !== commit) throw new Error("运行提交与指定候选提交不匹配。");
  if (launch.expectedChecks !== undefined && launch.expectedChecks !== Number(count)) throw new Error("完成条件数与本轮启动记录不匹配。");
  const test = sequenceTestName(launch.method);
  if (!test) throw new Error("本轮未使用指定 PlayMode 用例的序列帧验收。");
  const status = JSON.parse(await read("status.json"));
  const artifact = unityVisualFile(status);
  if (!recheck && (status.state !== "ready" || !artifact)) throw new Error(status.message || "本轮没有生成可核对的图片。");
  if (recheck && !["ready", "failed"].includes(status.state)) throw new Error("本轮尚未结束。");
  if (launch.requireFramework && !launch.kit) throw new Error("缺少框架的启动记录。");
  const loaded = launch.kit && await kitReceipt(dir, launch.kit, launch.runId, commit, test, !!launch.requireFramework || !!status.kitLoaded);
  const labels = screenshotLabels(dir);
  // A failing assertion can stop the fixture before its first capture. Surface the NUnit
  // failure deterministically instead of racing a missing index against the XML reader.
  const [timings, from, to, checks] = await Promise.all([
    readUnityTimings(dir), stat(file("launch.json")), stat(file("status.json")),
    readUnityChecks(file("editor.log"), true, Number(count)), verifySequenceResults(file("tests.xml"), test, launch.additionalTests, true),
  ]);
  const index = await read("frame-index.tsv").catch(error => {
    if (error.code === "ENOENT" && (rebuild || labels || status.image === "png")) return null;
    throw error;
  });
  if (labels && index !== null) throw new Error("独立截图和连续帧清单不能同时使用。");
  const frames = labels?.length ?? (index === null ? 1 : validateSequenceIndex(index));
  let audit;
  if (artifact && labels) {
    if (status.image !== "png" || !status.visualAudit?.screenshots) throw new Error("本轮独立截图与清单不一致。");
    audit = await inspectScreenshots(dir, labels, { published: true });
  } else if (artifact) audit = await inspectVisual(file(artifact), frames);
  if (status.visualAudit && JSON.stringify(status.visualAudit) !== JSON.stringify(audit)) throw new Error("文件与原始画面核验记录不匹配。");
  if (!checks.complete || checks.checks.length !== Number(count) || checks.checks.some((row) => !row.passed)) {
    throw new Error(`本轮缺少完整的通过断言（记录 ${checks.checks.length} 项，预期 ${count} 项）。`);
  }
  let rebuilt;
  if (rebuild) {
    if (artifact || status.state !== "failed" || launch.recipe?.kind !== "sequence") throw new Error("只为已失败且没有图片产物的序列帧运行另存诊断图片。");
    const base = resolve(import.meta.dirname, "../test-results");
    await mkdir(base, { recursive: true });
    if (relative(base, await realpath(base))) throw new Error("诊断目录不能指向其他位置。");
    const out = await mkdtemp(join(base, "unity-diagnostic-"));
    const format = await encodeSequence(dir, scan => { rebuilt = { frames: scan.frames, warnings: scan.warnings }; }, out);
    if (rebuilt) rebuilt.path = join(out, "runtime." + format);
    if (rebuilt?.frames !== frames) throw new Error("重新编码期间帧索引已变化。");
  }
  console.log(JSON.stringify({ commit, test, additionalTests: launch.additionalTests, frames, checks: checks.checks, rebuilt,
    frameworkLoaded: loaded, visualWarnings: audit?.warnings, screenshots: labels,
    ...(recheck && { diagnosticOnly: true, originalState: status.state, imageChecked: !!status.image && !!audit, videoChecked: !!status.video && !!audit, note: "只读重核，不改变原结论。未核对的画面、工作树及审批仍须单独确认。" }), timings: {
    launchToArtifactsSeconds: Math.round((to.mtimeMs - from.mtimeMs) / 1000),
    nunitSeconds: timings.testMs === undefined ? null : timings.testMs / 1000,
    initialAssetRefreshSeconds: timings.importMs === undefined ? null : timings.importMs / 1000,
  } }, null, 2));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
