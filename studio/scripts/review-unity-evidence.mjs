import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readUnityChecks } from "../packages/host/dist/features/teamtasks/plane-unity-process.js";
import { sequenceTestName, validateSequenceIndex, verifySequenceResults } from "../packages/host/dist/features/teamtasks/plane-unity-sequence.js";

async function main() {
  const [directory, commit, count, ...rest] = process.argv.slice(2);
  if (!directory || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit ?? "") || !/^(?:[1-9]\d?|100)$/.test(count ?? "") || rest.length) {
    throw new Error("用法 node scripts/review-unity-evidence.mjs <运行目录> <候选完整提交> <完成条件数>");
  }
  const dir = resolve(directory);
  const file = (name) => join(dir, name);
  const read = (name) => readFile(file(name), "utf8");
  const launch = JSON.parse(await read("launch.json"));
  if (launch.commit !== commit) throw new Error("运行提交与指定候选提交不匹配。");
  const test = sequenceTestName(launch.method);
  if (!test) throw new Error("本轮未使用指定 PlayMode 用例的序列帧验收。");
  const status = JSON.parse(await read("status.json"));
  if (status.state !== "ready" || !status.video) throw new Error(status.message || "本轮没有生成可核对的回放。");
  const [xml, log, index, video, from, to, checks] = await Promise.all([
    read("tests.xml"), read("editor.log"), read("frame-index.tsv"), stat(file("runtime.mp4")), stat(file("launch.json")), stat(file("status.json")),
    readUnityChecks(file("editor.log"), true), verifySequenceResults(file("tests.xml"), test),
  ]);
  const frames = validateSequenceIndex(index);
  if (!video.isFile() || !video.size) throw new Error("本轮回放文件为空或类型不符。");
  if (!checks.complete || checks.checks.length !== Number(count) || checks.checks.some((row) => !row.passed)) {
    throw new Error(`本轮缺少完整的通过断言（记录 ${checks.checks.length} 项，预期 ${count} 项）。`);
  }
  const nunitSeconds = /<test-run\b[^>]*\bduration="([\d.]+)"/.exec(xml)?.[1];
  const initialRefresh = /^Asset Pipeline Refresh [^\r\n]*Total: ([\d.]+) seconds[^\r\n]*InitialRefreshV2/m.exec(log)?.[1];
  console.log(JSON.stringify({ commit, test, frames, checks: checks.checks, timings: {
    launchToArtifactsSeconds: Math.round((to.mtimeMs - from.mtimeMs) / 1000),
    nunitSeconds: nunitSeconds === undefined ? null : Number(nunitSeconds),
    initialAssetRefreshSeconds: initialRefresh === undefined ? null : Number(initialRefresh),
  } }, null, 2));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
