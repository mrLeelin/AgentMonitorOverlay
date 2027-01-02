import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PlaneUnityRun, UnityRunDetail, UnityRunReport } from "@amo-studio/protocol";
import { batchTestName, NUnitResultError, validateSequenceIndex, verifySequenceResults } from "./shared-sequence.js";
import { readUnityChecks, summarizeAssertions } from "./shared-process.js";
import { frameName, maxScreenshots, regularEvidence, savedScreenshot, verifiedScreenshots } from "./screenshots.js";
import { isUnityImage } from "./visual-review.js";

type Run = Pick<PlaneUnityRun, "id" | "method" | "mode" | "additionalTests" | "state" | "commit" | "reusedFrom" | "image" | "visualAudit" | "failureStage" | "message" | "report"> & { expectedChecks?: number; orderTestAssembly?: string; logicOnly?: true; snapshot?: { testSource?: { assembly: string } } };
const isVisual = (run: Run) => !!run.orderTestAssembly && !run.logicOnly || run.mode === "visual" || !run.mode && !!run.method?.startsWith("UnityTests.PlayMode.");
const filenames = { log: "editor.log", nunit: "tests.xml", "frame-index": "frame-index.tsv" };
const limit = { log: 256 * 1024 * 1024, nunit: 64 * 1024 * 1024, "frame-index": 4 * 1024 * 1024 };

function picture(dir: string, run: Run, index: number) {
  if (!Number.isInteger(index) || index < 0 || index >= maxScreenshots) return;
  if (run.image === "png" && run.visualAudit?.screenshots) {
    const file = savedScreenshot(dir, run.visualAudit, index);
    return file && { ...file, label: run.visualAudit.screenshots[index]!.label, diagnostic: run.state === "failed" };
  }
  if (run.image === "gif" || run.image === "png") {
    if (index !== 0) return;
    const file = regularEvidence(join(dir, "runtime." + run.image), 256 * 1024 * 1024);
    if (file && isUnityImage(file.path, run.image)) return { ...file, label: run.image === "gif" ? "连续画面" : "运行截图", diagnostic: run.state === "failed" };
  } else if (run.state === "failed" && !run.reusedFrom && isVisual(run)) {
    // Raw renders from a failed run are diagnostic only. Never publish them as signed-off evidence.
    const file = regularEvidence(join(dir, "frames", frameName(index)));
    if (file && isUnityImage(file.path, "png")) return { ...file, label: "原始截图 " + (index + 1), diagnostic: true };
  }
}

export function runDetailFile(dir: string, run: Run, kind: string) {
  if (kind === "log" || kind === "nunit" || kind === "frame-index") {
    const file = regularEvidence(join(dir, filenames[kind]), limit[kind]);
    return file && { ...file, mime: "text/plain; charset=utf-8" };
  }
  if (!/^picture-(0|[1-9]\d?)$/.test(kind)) return;
  const file = picture(dir, run, Number(kind.slice(8)));
  return file && { ...file, mime: file.path.endsWith(".gif") ? "image/gif" : "image/png" };
}

async function legacyReport(dir: string, run: Run, result: UnityRunDetail) {
  const report = result.report, launch = regularEvidence(join(dir, "launch.json"), 256 * 1024);
  if (!launch || run.reusedFrom) return;
  const spec = JSON.parse(await readFile(launch.path, "utf8"));
  if (spec.runId !== run.id || spec.commit !== run.commit || spec.method !== run.method || spec.mode !== run.mode) return;
  result.historical = true;
  const log = runDetailFile(dir, run, "log"), xml = runDetailFile(dir, run, "nunit");
  if (log) {
    const file = await open(log.path, "r");
    try {
      const read = async (position: number) => {
        const data = await file.read(Buffer.alloc(128 * 1024), 0, 128 * 1024, position);
        return data.buffer.toString("utf8", 0, data.bytesRead);
      };
      const head = await read(0), tail = await read(Math.max(0, log.size - 128 * 1024));
      if (/^AMO_RESIDENT_(BEGIN|STARTED|END) [a-f0-9-]+/m.test(tail)) {
        report.execution = "resident";
        if (/Unity\.Pipeline\.EditorQuit|^Cleanup mono/m.test(tail)) report.released = true;
        if (run.failureStage === "environment" && /场景或时间设置|环境恢复/.test(run.message ?? "")) report.environment = "failed";
      } else if (/^-runTests\r?$/m.test(head)) report.execution = "batch";
    } finally { await file.close(); }
  }
  if (xml && run.method && (!run.additionalTests?.length || log)) {
    const test = batchTestName(run.method, run.mode);
    if (test) {
      try {
        await verifySequenceResults(xml.path, test, run.additionalTests, isVisual(run), run.mode === "editmode" ? "EditMode" : "PlayMode", run.orderTestAssembly ?? run.snapshot?.testSource?.assembly);
        report.nunit = "passed";
        report.nunitCount = 1 + (run.additionalTests?.length ?? 0);
      } catch (error) { report.nunit = error instanceof NUnitResultError ? "failed" : "unverified"; }
      const file = await open(xml.path, "r");
      try {
        const header = await file.read(Buffer.alloc(16384), 0, 16384, 0);
        const pid = /<property name="_PID" value="(\d+)"/.exec(header.buffer.toString("utf8", 0, header.bytesRead))?.[1];
        if (pid && Number.isSafeInteger(Number(pid))) report.pid = Number(pid);
      } finally { await file.close(); }
    }
  }
  if (isVisual(run)) {
    report.visual = run.image && result.pictures.length ? "passed" : "unverified";
    const index = runDetailFile(dir, run, "frame-index");
    if (index) {
      try { validateSequenceIndex(await readFile(index.path, "utf8")); }
      catch (error) {
        report.visual = "failed";
        report.visualIssue = error instanceof Error ? error.message : "截图索引无效。";
      }
    }
  }
}

/** On-demand local inspection never updates a saved verdict, queues work or creates evidence. */
export async function inspectRun(dir: string, run: Run): Promise<UnityRunDetail> {
  const report: UnityRunReport = { ...run.report };
  const result: UnityRunDetail = { report, files: [], pictures: [], checks: [] };
  for (const kind of ["nunit", "log", "frame-index"] as const) if (runDetailFile(dir, run, kind)) result.files.push(kind);
  if (run.image === "png" && run.visualAudit?.screenshots) {
    if (await verifiedScreenshots(dir, run.visualAudit)) {
      result.pictures = run.visualAudit.screenshots.map(({ label }) => ({ label, diagnostic: run.state === "failed" }));
    }
  } else {
    for (let i = 0; i < maxScreenshots; i++) {
      const file = picture(dir, run, i);
      if (!file) break;
      result.pictures.push({ label: file.label, diagnostic: file.diagnostic });
    }
  }
  if (!run.report) await legacyReport(dir, run, result);
  if (result.files.includes("log") && (isVisual(run) || run.orderTestAssembly)) {
    const outcome = await readUnityChecks(join(dir, "editor.log"), true, run.expectedChecks);
    result.checks = outcome.checks;
    report.assertions ??= summarizeAssertions(outcome, run.expectedChecks);
  }
  if (run.image && result.pictures.length !== (run.visualAudit?.screenshots?.length ?? 1)) {
    report.visual = "failed";
    report.visualIssue = "保存的画面缺失、已变化或无法核对。";
    for (const picture of result.pictures) picture.diagnostic = true;
  }
  return result;
}
