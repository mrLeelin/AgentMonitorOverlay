import { execFile, spawn, type ChildProcess } from "node:child_process";
import { access, open, readFile, rename, stat, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import type { PlaneUnityBuildTarget, PlaneUnityRun, PlaneUnityTimings, UnityImageFormat } from "@amo-studio/protocol";
import type { UnityRecipe, UnityRunEvidence } from "../../plugins/unity.js";
import { UNITY_COMPLETE, UNITY_READY, UnityCheckReader } from "../../plugins/unity-checks.js";
import { inspectVisual } from "./visual-review.js";
import { readUnityFailureDiagnostics, UnityBuildFailure } from "./diagnostics.js";
import { encodeSequence, NUnitInspectionError, runSequenceEditor, sequenceEditorArgs, sequenceEditorEnv, sequenceTestName, verifySequenceResults } from "./shared-sequence.js";
import { archiveSequenceEditorOutput, restoreTrackedEditorModifications } from "./generated.js";
import { KitError, kitReceipt, verifyKit, type Kit } from "./acceptance-kit.js";

export type UnityLaunch = { recipe: UnityRecipe; kit?: Kit; requireFramework?: true; mode?: PlaneUnityRun["mode"]; runId?: string; cwd: string; editor: string; buildTarget?: PlaneUnityBuildTarget; method?: string; additionalTests?: string[]; seconds: number; commit: string; automated?: true; expectedChecks?: number };
export type UnityProcessState = { state: "opening" | "recording" | "playing" | "ready" | "failed"; kitLoaded?: boolean; visualAudit?: PlaneUnityRun["visualAudit"]; editorPid?: number; image?: UnityImageFormat; video?: true; awaitingRecord?: true; message?: string; failureStage?: PlaneUnityRun["failureStage"]; timings?: PlaneUnityTimings; evidence?: UnityRunEvidence };
const exec = promisify(execFile);
const shell = (code: string) => exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", code], { windowsHide: true, timeout: 8000 });
const pid = (child: ChildProcess) => child.pid ?? 0;
const alive = (child: ChildProcess) => child.exitCode === null && child.signalCode === null && !!child.pid;
const mainWindow = async (editor: ChildProcess) => {
  const window = await shell(`$p = Get-Process -Id ${pid(editor)} -ErrorAction SilentlyContinue; if ($p.MainWindowHandle) { $p.MainWindowHandle.ToInt64().ToString() }`).catch(() => null);
  const hwnd = window?.stdout.trim() ?? "";
  return /^[1-9]\d*$/.test(hwnd) ? hwnd : "";
};


export async function readUnityTimings(dir: string): Promise<PlaneUnityTimings> {
  const timings: PlaneUnityTimings = {};
  try {
    const file = await open(join(dir, "tests.xml"), "r");
    try {
      const head = Buffer.alloc(8192), { bytesRead } = await file.read(head);
      const seconds = /<test-run\b[^>]*\bduration="(\d+(?:\.\d+)?)"/.exec(head.toString("utf8", 0, bytesRead))?.[1];
      if (seconds !== undefined) timings.testMs = Number(seconds) * 1000;
    } finally { await file.close(); }
  } catch { /* The Editor can exit before NUnit writes a result. */ }
  const stream = createReadStream(join(dir, "editor.log"), { encoding: "utf8", end: 32 * 1024 * 1024 });
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      const seconds = /^Asset Pipeline Refresh .*?Total: (\d+(?:\.\d+)?) seconds.*InitialRefreshV2/.exec(line)?.[1];
      if (seconds !== undefined) { timings.importMs = Number(seconds) * 1000; break; }
      if (line.startsWith(UNITY_READY)) break;
    }
  } catch { /* The Editor can exit before writing a log. */ }
  finally { stream.destroy(); }
  return timings;
}

export async function readUnityChecks(path: string, ordered = false, expected?: number) {
  const reader = new UnityCheckReader(ordered);
  const stream = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of lines) reader.line(line);
  return reader.result(expected);
}

export function readyLog(path: string, expected = UNITY_READY): () => Promise<boolean> {
  const marker = Buffer.from(expected);
  let offset = 0;
  let ready = false;
  return async () => {
    if (ready) return true;
    const file = await open(path, "r").catch(() => null);
    if (!file) return false;
    try {
      const { size } = await file.stat();
      if (offset > size) offset = 0;
      const block = Buffer.alloc(64 * 1024);
      while (offset < size) {
        const { bytesRead } = await file.read(block, 0, Math.min(block.length, size - offset), offset);
        if (block.subarray(0, bytesRead).includes(marker)) return ready = true;
        if (bytesRead < marker.length) break;
        offset += bytesRead - marker.length + 1;
      }
      return false;
    } finally { await file.close(); }
  };
}

async function captureScreenshot(editor: ChildProcess, dir: string): Promise<void> {
  const hwnd = await mainWindow(editor);
  if (!hwnd || !alive(editor)) throw new Error("找不到当前隔离 Editor 的窗口。");
  // Request exactly one frame from this Editor's GPU surface, never the screen or a timed recording.
  const partial = join(dir, "runtime.partial.png");
  const shot = await exec("ffmpeg", ["-nostdin", "-hide_banner", "-y", "-f", "lavfi", "-i",
    `gfxcapture=hwnd=${hwnd}:capture_cursor=0:width=-2:height=-2,hwdownload,format=bgra`,
    "-frames:v", "1", "-threads", "2", "-update", "1", partial],
    { windowsHide: true, timeout: 18_000, maxBuffer: 2 * 1024 * 1024 });
  await writeFile(join(dir, "capture.log"), shot.stderr);
  await inspectVisual(partial, 1);
  await rename(partial, join(dir, "runtime.png"));
}

export async function runUnityReviewProcess(dir: string): Promise<void> {
  const lock = await open(join(dir, "owner.json"), "wx").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") return null;
    throw error;
  });
  if (!lock) return;
  await lock.writeFile(JSON.stringify({ pid: process.pid }));
  await lock.close();
  const spec = JSON.parse(await readFile(join(dir, "launch.json"), "utf8")) as UnityLaunch;
  const log = join(dir, "editor.log");
  const write = async (value: UnityProcessState) => {
    const file = join(dir, "status.json");
    await writeFile(file + ".tmp", JSON.stringify(value));
    await rename(file + ".tmp", file);
  };
  let editor: ChildProcess | undefined, image: UnityImageFormat | undefined, message: string | undefined, failureStage: PlaneUnityRun["failureStage"];
  let sequenceStarted = false;
  const evidence: UnityRunEvidence = { nunitPassed: false, logVerified: false, video: false, completion: false, assertions: null };
  let sequenceEncoding = false;
  let editorMs: number | undefined, encodingMs: number | undefined, kitLoaded: boolean | undefined, visualAudit: PlaneUnityRun["visualAudit"];
  try {
    const test = sequenceTestName(spec.method);
    if (spec.mode && (spec.mode === "compile" ? !!spec.method : !test)) throw new Error("Unity 验证模式与测试方法不匹配。");
    const recipe = spec.recipe;
    if (!recipe) throw new Error("本轮缺少已授权的 Unity 执行方案，请重新排队。");
    const batch = recipe.kind === "compile" || recipe.kind === "test" || recipe.kind === "sequence";
    if (spec.requireFramework && !spec.kit) throw new KitError("本轮缺少必需的公共测试框架。");
    if (spec.kit) {
      if (!test || !batch || !spec.runId || !spec.automated || !recipe.framework) throw new KitError("公共框架只允许用于已登记的自动 PlayMode Test。");
      await verifyKit(spec.kit).catch(() => { throw new KitError("公共框架内容与本轮启动记录不一致。"); });
    }
    if (batch) {
      const started = Date.now();
      try {
        await runSequenceEditor(dir, spec, test, (editorPid) => {
          sequenceStarted = true;
          return write({ state: "opening", editorPid, message: test ? `正在运行 PlayMode 用例 ${test}。` : "正在共享树检查脚本编译。" });
        });
      } finally { if (sequenceStarted) editorMs = Date.now() - started; }
      if (test) {
        await verifySequenceResults(join(dir, "tests.xml"), test, spec.additionalTests, recipe.kind === "sequence");
        evidence.nunitPassed = true;
        if (spec.kit) kitLoaded = await kitReceipt(dir, spec.kit, spec.runId!, spec.commit, test, !!spec.requireFramework);
      }
      if (recipe.kind !== "sequence") {
        if (!(await stat(log)).size) throw new Error("本轮没有可核对的 Editor 日志。");
        const diagnostics = await readUnityFailureDiagnostics(dir);
        if (diagnostics?.category === "compile" || diagnostics?.category === "environment") throw new Error(diagnostics.summary);
        evidence.logVerified = true;
      } else {
        const outcome = await readUnityChecks(log, true, spec.expectedChecks);
        evidence.assertions = { complete: outcome.complete, count: outcome.checks.length, passed: outcome.checks.every(row => row.passed) };
        if (spec.expectedChecks !== undefined && outcome.checks.length !== spec.expectedChecks) {
          throw new Error(`本轮记录了 ${outcome.checks.length} 项断言，候选交付固定了 ${spec.expectedChecks} 项。${outcome.protocolError ?? ""}`);
        }
        if (!outcome.complete || !outcome.checks.length || outcome.checks.some((row) => !row.passed)) {
          throw new Error(outcome.protocolError ?? "本轮 Editor 日志缺少完整且通过的逐项实测回执。");
        }
        sequenceEncoding = true;
        await write({ state: "recording", message: "正在核对本轮渲染的截图并生成图片证据。" });
        const encodingAt = Date.now();
        try { image = await encodeSequence(dir, audit => { visualAudit = audit; }); } finally { encodingMs = Date.now() - encodingAt; }
      }
    } else {
      const filters = await exec("ffmpeg", ["-hide_banner", "-filters"], { windowsHide: true, timeout: 8000 });
      if (!/\bgfxcapture\b/.test(filters.stdout)) throw new Error("本机 FFmpeg 缺少 Windows 窗口截图滤镜 gfxcapture。");
      const args = sequenceEditorArgs(dir, spec, spec.cwd);
      editor = spawn(spec.editor, args, { cwd: spec.cwd, stdio: "ignore", windowsHide: false, env: sequenceEditorEnv(dir, spec) });
      await new Promise<void>((resolve, reject) => { editor!.once("spawn", resolve); editor!.once("error", reject); });
      await write({ state: "opening", editorPid: pid(editor) });
      let hwnd = "";
      const ready = readyLog(log);
      const until = Date.now() + 45 * 60_000;
      while (alive(editor) && Date.now() < until) {
        hwnd = await mainWindow(editor);
        if (hwnd && (recipe.kind === "manual" || await ready())) break;
        hwnd = "";
        await wait(1500);
      }
      if (!hwnd) throw new Error(spec.method ? "没有收到运行入口的 AMO_UNITY_RUN_READY，请查看 Editor 日志。" : "找不到此验收 Editor 的窗口，请查看 Editor 日志。");
      if (recipe.kind === "manual") {
        await write({ state: "playing", editorPid: pid(editor), awaitingRecord: true, message: "在隔离 Editor 中进入要验证的画面，再回工单点击「保存截图」。" });
        while (alive(editor) && !await access(join(dir, "record")).then(() => true, () => false)) await wait(750);
        if (!alive(editor) || !(hwnd = await mainWindow(editor))) throw new Error("隔离 Editor 已关闭，没有保存试玩截图。");
      }
      await write({ state: "recording", editorPid: pid(editor) });
      // A manual capture should match the click. Only a newly launched automatic entry needs to settle.
      if (recipe.kind !== "manual") await wait(2000);
      try { await captureScreenshot(editor, dir); }
      catch (error) {
        if (!alive(editor)) throw error;
        await wait(1800);
        await captureScreenshot(editor, dir);
      }
      image = "png";
      if (recipe.waitForCompletion) {
        const completed = readyLog(log, UNITY_COMPLETE);
        const deadline = Date.now() + 180_000;
        while (alive(editor) && Date.now() < deadline && !await completed()) await wait(500);
        if (!await completed()) throw new Error("游戏运行未输出完成回执 AMO_UNITY_RUN_COMPLETE，请查看 Unity 日志。");
        evidence.completion = true;
      }
    }
  } catch (error) {
    if (error instanceof UnityBuildFailure || error instanceof KitError || error instanceof NUnitInspectionError ||
        (error instanceof Error && (["Unity PlayMode 测试超时。", "Unity 编译超时。"].includes(error.message) ||
          /^(?:spawn ffmpeg (?:ENOENT|EACCES|EPERM)|本机 FFmpeg 缺少)/.test(error.message)))) failureStage = "environment";
    message = error instanceof Error ? error.message.slice(0, 1200) : "无法运行 Unity 或获取窗口截图。";
    if (sequenceStarted && !sequenceEncoding && spec.recipe?.kind === "sequence") {
      const outcome = await readUnityChecks(log, true).catch(() => undefined);
      // Keep the images for diagnosis even when the verifier could not start. The run stays failed.
      const inspectFailed = error instanceof NUnitInspectionError;
      if (outcome?.complete && (outcome.checks.some((row) => !row.passed) ||
          inspectFailed && outcome.checks.length > 0 && outcome.checks.length === spec.expectedChecks)) {
        try {
          await write({ state: "recording", message: inspectFailed ? "NUnit 核验未完成，正在保存诊断图片。" : "本轮断言未通过，正在保存诊断图片。" });
          image = await encodeSequence(dir, audit => { visualAudit = audit; });
        } catch (error) {
          const detail = error instanceof Error ? error.message.slice(0, 400) : String(error).slice(0, 400);
          message += ` 诊断图片未能保存：${detail}`;
        }
      }
    }
  }
  if (spec.method && editor && alive(editor)) await shell(`$p = Get-Process -Id ${pid(editor)} -ErrorAction SilentlyContinue; if ($p) { [void]$p.CloseMainWindow() }`).catch(() => {});
  if (editor && alive(editor)) {
    await write({ state: "playing", editorPid: pid(editor), ...(image && { image }),
      message: message ? `${message} 关闭本次验收 Editor 后会释放验收树。` : "截图已保存。关闭本次验收 Editor 后会释放验收树。" });
    const closeDeadline = Date.now() + 30_000;
    while (alive(editor)) {
      if (spec.automated && Date.now() > closeDeadline) {
        message = [message, "隔离 Editor 未正常退出，已结束本轮验收进程。"].filter(Boolean).join(" ");
        editor.kill();
      }
      await wait(1500);
    }
  }
  if (image && editor && editor.exitCode !== 0) {
    message = [message, `Editor 异常退出（${editor.exitCode ?? editor.signalCode}）。请结合截图与 Editor 日志复核。`].filter(Boolean).join(" ");
  }
  // Run after either Editor path has exited, including failed tests and screenshots. Until then the queue still owns the tree.
  if (sequenceStarted || editor?.pid) {
    try {
      await archiveSequenceEditorOutput(spec.cwd, spec.commit, dir);
      await restoreTrackedEditorModifications(spec.cwd, spec.commit, join(dir, "editor-modified"));
    }
    catch (error) {
      const detail = error instanceof Error ? error.message.slice(0, 600) : String(error).slice(0, 600);
      if (!message) failureStage = "environment";
      message = [message, `共享验收树的 Unity 生成物归档失败：${detail}`].filter(Boolean).join(" ");
    }
    if ((!image && !evidence.logVerified) || message) {
      const diagnostics = await readUnityFailureDiagnostics(dir).catch(() => undefined);
      if (diagnostics) {
        if (diagnostics.category === "environment") failureStage = "environment";
        if (!message?.includes(diagnostics.summary)) {
          message = [message, diagnostics.summary].filter(Boolean).join("\n").slice(0, 1400);
        }
      }
    }
  }
  const timings = sequenceStarted ? { editorMs, encodingMs, ...await readUnityTimings(dir) } : undefined;
  if (image) evidence.image = image;
  // The state describes runner completion for existing diagnostics readers. Host publishes the verdict after plugin assessment.
  await write({ state: (image || evidence.logVerified) && !message ? "ready" : "failed", evidence, kitLoaded, visualAudit,
    ...(image && { image }), ...(failureStage ? { failureStage } : {}), ...(timings && { timings }), message });
}

if (process.argv[1] && process.argv[2] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  void runUnityReviewProcess(process.argv[2]).catch((error: unknown) => { console.error(error); process.exitCode = 1; });
}
