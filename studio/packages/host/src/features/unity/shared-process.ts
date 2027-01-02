import { open, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { PlaneUnityBuildTarget, PlaneUnityRun, PlaneUnityTimings, UnityImageFormat, UnityRunReport } from "@amo-studio/protocol";
import type { UnityRecipe, UnityRunEvidence } from "../../plugins/unity.js";
import { bindingSamples, UNITY_READY, UnityCheckReader } from "../../plugins/unity-checks.js";
import { readUnityFailureDiagnostics, UnityBuildFailure, UnitySearchStartupFailure } from "./diagnostics.js";
import { batchTestName, encodeSequence, FrameSamplingError, NUnitInspectionError, NUnitResultError, runSequenceEditor, verifySequenceResults } from "./shared-sequence.js";
import { archiveSequenceEditorOutput, restoreTrackedEditorModifications } from "./generated.js";
import { KitError, kitReceipt, verifyKit, type Kit } from "./acceptance-kit.js";

export type UnityLaunch = { archive?: string; teamCheckout?: boolean; logicOnly?: true; testAssembly?: string; recipe: UnityRecipe; kit?: Kit; requireFramework?: true; mode?: PlaneUnityRun["mode"]; runId?: string; cwd: string; editor: string; buildTarget?: PlaneUnityBuildTarget; method?: string; additionalTests?: string[]; seconds: number; commit: string; automated?: true; expectedChecks?: number; noGraphics?: true };
export type UnityProcessState = { verifiedAssembly?: string; state: "opening" | "recording" | "playing" | "ready" | "failed"; kitLoaded?: boolean; visualAudit?: PlaneUnityRun["visualAudit"]; editorPid?: number; image?: UnityImageFormat; video?: true; awaitingRecord?: true; message?: string; failureStage?: PlaneUnityRun["failureStage"]; visualFailure?: "sampling"; onlyOversizeChecks?: true; timings?: PlaneUnityTimings; evidence?: UnityRunEvidence; report?: UnityRunReport };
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
  const stream = createReadStream(join(dir, "editor.log"), { encoding: "utf8" });
  let scriptBuild = false, buildMs: number | undefined;
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      // An incremental Bee build may finish outside the refresh that reports "compile time".
      // Prefer the actual ScriptAssemblies steps, never add the two overlapping measurements.
      if (line.startsWith("Starting: ") && line.includes("bee_backend")) scriptBuild = /\sScriptAssemblies\s*$/.test(line);
      if (scriptBuild && line.startsWith("*** Tundra ")) {
        const seconds = /^\*\*\* Tundra (?:build success|build failed|requires additional run) \((\d+(?:\.\d+)?) seconds\)/.exec(line)?.[1];
        if (seconds !== undefined) buildMs = (buildMs ?? 0) + Math.round(Number(seconds) * 1000);
        scriptBuild = false;
      }
      // Unity can report several refreshes on either side of Play Mode. Reload profiling
      // already includes the domain work in the scripting summary, so count it only once.
      const reload = /^Domain Reload Profiling:\s*(\d+(?:\.\d+)?)\s*ms\s*$/.exec(line)?.[1];
      if (reload !== undefined) timings.reloadMs = (timings.reloadMs ?? 0) + Number(reload);
      const compile = /^\s*Scripting: domain reloads=\d+,.*?\bcompile time=(\d+(?:\.\d+)?)\s*ms\b/.exec(line)?.[1];
      if (compile !== undefined) timings.compileMs = (timings.compileMs ?? 0) + Number(compile);
      if (timings.importMs === undefined) {
        const seconds = /^Asset Pipeline Refresh .*?Total: (\d+(?:\.\d+)?) seconds.*InitialRefreshV2/.exec(line)?.[1];
        if (seconds !== undefined) timings.importMs = Number(seconds) * 1000;
      }
    }
  } catch { /* The Editor can exit before writing a log. */ }
  finally { stream.destroy(); }
  if (buildMs !== undefined) timings.compileMs = buildMs;
  return timings;
}

async function readRunnerChecks(path: string, ordered: boolean, expected?: number) {
  const reader = new UnityCheckReader(ordered);
  const stream = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of lines) reader.line(line);
  return reader.result(expected);
}

export async function readUnityChecks(path: string, ordered = false, expected?: number) {
  const { onlyOversizeChecks: _, ...outcome } = await readRunnerChecks(path, ordered, expected);
  return outcome;
}

export function summarizeAssertions(outcome: Awaited<ReturnType<typeof readUnityChecks>>, expected?: number): UnityRunReport["assertions"] {
  const passed = outcome.checks.filter(row => row.passed).length;
  let total = 0, matched = 0;
  for (const check of outcome.checks) {
    const samples = bindingSamples(check.observed);
    if (samples) { total += samples.total; matched += samples.matched; }
  }
  return { state: !outcome.complete || !outcome.checks.length ? "unverified" : passed === outcome.checks.length ? "passed" : "failed",
    total: expected ?? outcome.checks.length, passed, ...(total > 0 && { samples: { total, matched } }) };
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

export interface ManagedUnityRun {
  searchStartupFailed?(): void;
  record?: import("./editor-events.js").EditorRecorder;
  signal: AbortSignal;
  spec: UnityLaunch;
  started?(pid: number): Promise<void>;
  execution?(pid: number): Pick<UnityRunReport, "execution" | "reason">;
  run(spec: UnityLaunch, started: (pid: number) => Promise<void>, executing: () => Promise<void>): Promise<"completed" | "unsupported">;
}

export async function runUnityReviewProcess(dir: string, managed?: ManagedUnityRun): Promise<void> {
  const lock = await open(join(dir, "owner.json"), "wx").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") return null;
    throw error;
  });
  if (!lock) {
    if (managed) throw new Error("本次运行目录已有所有者，已阻止重复启动。");
    return;
  }
  try { await lock.writeFile(JSON.stringify({ pid: process.pid, ...(managed && { hostRunId: managed.spec.runId }) })); }
  finally { await lock.close(); }
  const spec = managed?.spec ?? JSON.parse(await readFile(join(dir, "launch.json"), "utf8")) as UnityLaunch;
  const log = join(dir, "editor.log");
  const write = async (value: UnityProcessState) => {
    const file = join(dir, "status.json");
    await writeFile(file + ".tmp", JSON.stringify(value));
    await rename(file + ".tmp", file);
  };
  let image: UnityImageFormat | undefined, message: string | undefined, failureStage: PlaneUnityRun["failureStage"];
  let sequenceStarted = false, resident = false, onlyOversizeChecks = false, searchStartup = false;
  let parsedChecks: Awaited<ReturnType<typeof readRunnerChecks>> | undefined;
  const evidence: UnityRunEvidence = { nunitPassed: false, logVerified: false, video: false, completion: false, assertions: null };
  const report: UnityRunReport = {};
  let sequenceEncoding = false;
  let visualFailure: UnityProcessState["visualFailure"];
  const verifyNunit = async (test: string) => {
    report.nunit = "unverified";
    try {
      const xml = join(dir, "tests.xml");
      if (spec.testAssembly) await verifySequenceResults(xml, test, spec.additionalTests, spec.recipe.kind === "sequence", "EditMode", spec.testAssembly);
      else await verifySequenceResults(xml, test, spec.additionalTests, spec.recipe.kind === "sequence", spec.mode === "editmode" ? "EditMode" : "PlayMode");
      evidence.nunitPassed = true;
      report.nunit = "passed";
      report.nunitCount = 1 + (spec.additionalTests?.length ?? 0);
    } catch (error) {
      if (error instanceof NUnitResultError) report.nunit = "failed";
      throw error;
    }
  };
  let genericNunitMessage: string | undefined;
  let editorMs: number | undefined, testReadyMs: number | undefined, encodingMs: number | undefined, kitLoaded: boolean | undefined, visualAudit: PlaneUnityRun["visualAudit"];
  try {
    managed?.signal.throwIfAborted();
    const test = batchTestName(spec.method, spec.mode);
    if (spec.mode && (spec.mode === "compile" ? !!spec.method : !test)) throw new Error("Unity 验证模式与测试方法不匹配。");
    const recipe = spec.recipe;
    if (spec.mode === "editmode" && spec.teamCheckout && (!spec.testAssembly || !spec.expectedChecks || recipe.kind !== "sequence" || !recipe.args.includes("EditMode")))
      throw new Error("工单 EditMode 缺少独立测试程序集、正式断言或运行方案。");
    if (spec.logicOnly && (!spec.teamCheckout || spec.mode !== "editmode")) throw new Error("无效的纯逻辑验收请求。");
    if (!recipe) throw new Error("本轮缺少已授权的 Unity 执行方案，请重新排队。");
    const batch = recipe.kind === "compile" || recipe.kind === "test" || recipe.kind === "sequence";
    if (!batch || !recipe.args.includes("-batchmode")) {
      failureStage = "environment";
      throw new Error("后台验收不能打开可见窗口。请使用批处理编译、EditMode 或 PlayMode 测试入口。");
    }
    if (spec.requireFramework && !spec.kit) throw new KitError("本轮缺少必需的公共测试框架。");
    if (spec.kit) {
      if (!test || !batch || !spec.runId || !spec.automated || !recipe.framework) throw new KitError("公共框架只允许用于已登记的自动 PlayMode Test。");
      await verifyKit(spec.kit).catch(() => { throw new KitError("公共框架内容与本轮启动记录不一致。"); });
    }
    const started = Date.now();
    try {
      const testing = test ? `正在运行 ${spec.mode === "editmode" ? "EditMode" : "PlayMode"} 用例 ${test}。` : "正在共享树检查脚本编译。";
      const onStart = async (editorPid: number) => {
        sequenceStarted = true;
        Object.assign(report, { pid: editorPid }, managed?.execution?.(editorPid) ?? { execution: managed ? "resident" : "batch" });
        await managed?.started?.(editorPid);
        managed?.signal.throwIfAborted();
        const waiting = report.execution === "resident" || report.execution === "reused";
        return write({ state: "opening", editorPid, report, message: waiting ? "正在等待后台 Unity 就绪，尚未执行测试。" : testing });
      };
      resident = !!managed && await managed.run(spec, onStart, () => {
        testReadyMs = Date.now() - started;
        return write({ state: "playing", editorPid: report.pid, report, message: testing });
      }) === "completed";
      if (!resident) await runSequenceEditor(dir, spec, test, onStart, managed?.signal, managed?.record);
      else report.environment = "passed";
      managed?.signal.throwIfAborted();
    } finally { if (sequenceStarted) editorMs = Date.now() - started; }
    if (test) {
      await verifyNunit(test);
      if (spec.kit) kitLoaded = await kitReceipt(dir, spec.kit, spec.runId!, spec.commit, test, !!spec.requireFramework);
    }
    if (recipe.kind !== "sequence" || spec.logicOnly) {
      if (!(await stat(log)).size) throw new Error("本轮没有可核对的 Editor 日志。");
      const diagnostics = await readUnityFailureDiagnostics(dir, spec.mode);
      if (diagnostics?.category === "compile" || diagnostics?.category === "environment") throw new Error(diagnostics.summary);
      evidence.logVerified = true;
    }
    if (recipe.kind === "sequence") {
      const outcome = parsedChecks = await readRunnerChecks(log, true, spec.expectedChecks);
      report.assertions = summarizeAssertions(outcome, spec.expectedChecks);
      evidence.assertions = { complete: outcome.complete, count: outcome.checks.length, passed: outcome.checks.every(row => row.passed) };
      if (spec.expectedChecks !== undefined && outcome.checks.length !== spec.expectedChecks) {
        // This exception still rejects the run. Only a fully completed resident request
        // may ask the Host to check the process, never a diagnostic reread after a failure.
        onlyOversizeChecks = resident && !!report.pid && (report.execution === "resident" || report.execution === "reused") &&
          report.environment === "passed" && report.nunit === "passed" && outcome.onlyOversizeChecks === true;
        throw new Error(`本轮要求 ${spec.expectedChecks} 项断言，可核对 ${outcome.checks.length} 项。${outcome.protocolError ?? ""}`);
      }
      if (!outcome.complete || !outcome.checks.length || outcome.checks.some((row) => !row.passed)) {
        throw new Error(outcome.protocolError ?? "本轮 Editor 日志缺少完整且通过的逐项实测回执。");
      }
      if (!spec.logicOnly) {
        sequenceEncoding = true;
        await write({ state: "recording", message: "正在核对本轮渲染的截图并生成图片证据。" });
        const encodingAt = Date.now();
        try { image = await encodeSequence(dir, audit => { visualAudit = audit; }, dir, managed?.signal); } finally { encodingMs = Date.now() - encodingAt; }
        report.visual = "passed";
      }
    }
  } catch (error) {
    searchStartup = error instanceof UnitySearchStartupFailure && testReadyMs === undefined && sequenceStarted;
    if (error instanceof UnityBuildFailure || error instanceof KitError || error instanceof NUnitInspectionError ||
        (error instanceof Error && (["Unity PlayMode 测试超时。", "Unity EditMode 测试超时。", "Unity 编译超时。"].includes(error.message) ||
          /^(?:spawn ffmpeg (?:ENOENT|EACCES|EPERM)|本机 FFmpeg 缺少)/.test(error.message)))) failureStage = "environment";
    message = error instanceof Error ? error.message.slice(0, 1200) : "后台 Unity 验收失败。";
    if (error instanceof NUnitResultError) genericNunitMessage = message;
    if (sequenceEncoding) { report.visual = "failed"; report.visualIssue = message; }
    if (sequenceEncoding && error instanceof FrameSamplingError) visualFailure = "sampling";
    if (report.execution && report.execution !== "batch" && !resident) {
      report.environment = "failed";
      report.released = true;
      report.reason = message;
    }
    // Cleanup and non-zero process exits can occur after a genuine NUnit result. Inspect it
    // independently without promoting the run or suppressing the original failure.
    if (spec.method && sequenceStarted && !report.nunit && !managed?.signal.aborted) {
      report.nunit = "unverified";
      const test = batchTestName(spec.method, spec.mode);
      if (test && (await stat(join(dir, "tests.xml")).catch(() => undefined))?.isFile()) await verifyNunit(test).catch(() => {});
    }
    if (!managed?.signal.aborted && sequenceStarted && !sequenceEncoding && spec.recipe?.kind === "sequence") {
      const outcome = parsedChecks ?? await readUnityChecks(log, true, spec.expectedChecks).catch(() => undefined);
      if (outcome) {
        report.assertions = summarizeAssertions(outcome, spec.expectedChecks);
        evidence.assertions = { complete: outcome.complete, count: outcome.checks.length, passed: outcome.checks.length > 0 && outcome.checks.every(row => row.passed) };
      }
      // Keep the images for diagnosis even when the verifier could not start. The run stays failed.
      const inspectFailed = error instanceof NUnitInspectionError;
      if (!spec.logicOnly && outcome?.complete && (report.environment === "failed" || outcome.checks.some((row) => !row.passed) ||
          inspectFailed && outcome.checks.length > 0 && outcome.checks.length === spec.expectedChecks)) {
        try {
          await write({ state: "recording", report, message: report.environment === "failed" ? "环境恢复异常，正在核对诊断图片。" :
            inspectFailed ? "NUnit 核验未完成，正在保存诊断图片。" : "本轮断言未通过，正在保存诊断图片。" });
          image = await encodeSequence(dir, audit => { visualAudit = audit; }, dir, managed?.signal);
          report.visual = "passed";
        } catch (error) {
          const detail = error instanceof Error ? error.message.slice(0, 400) : String(error).slice(0, 400);
          report.visual = "failed";
          report.visualIssue = detail;
          message += ` 诊断图片未能保存：${detail}`;
        }
      }
    }
  }
  // The Host validates a live tree without changing files. Only normalize output after the Editor exits.
  if (!resident && sequenceStarted && !spec.teamCheckout) {
    try {
      // Generated directories are renamed atomically on the checkout volume. Evidence stays in AMO data.
      await archiveSequenceEditorOutput(spec.cwd, spec.commit, spec.archive ?? dir);
      await restoreTrackedEditorModifications(spec.cwd, spec.commit, join(dir, "editor-modified"));
    }
    catch (error) {
      searchStartup = false;
      const detail = error instanceof Error ? error.message.slice(0, 600) : String(error).slice(0, 600);
      if (!message) failureStage = "environment";
      message = [message, `共享验收树的 Unity 生成物归档失败：${detail}`].filter(Boolean).join(" ");
    }
  }
  // A resident runner owns the checkout between tests, but its current NUnit file and log
  // belong to this run and should explain a failed assertion just like a one-shot run.
  if (sequenceStarted && !managed?.signal.aborted && ((!image && !evidence.logVerified) || message)) {
    const diagnostics = await readUnityFailureDiagnostics(dir, spec.mode, onlyOversizeChecks).catch(() => { onlyOversizeChecks = false; return undefined; });
    if (diagnostics) {
      searchStartup = false;
      onlyOversizeChecks = false;
      if (diagnostics.category === "environment") failureStage = "environment";
      if (diagnostics.category === "nunit" && genericNunitMessage && genericNunitMessage === message) {
        message = diagnostics.summary;
      } else if (!message?.includes(diagnostics.summary)) {
        message = [message, diagnostics.summary].filter(Boolean).join("\n").slice(0, 1400);
      }
    }
  }
  const timings = sequenceStarted ? { editorMs, testReadyMs, encodingMs, ...await readUnityTimings(dir) } : undefined;
  if (managed?.signal.aborted) {
    message = managed.signal.reason instanceof Error ? managed.signal.reason.message : "后台验收已停止，本轮没有通过。";
    failureStage = "environment";
  }
  if (image) evidence.image = image;
  // The state describes runner completion for existing diagnostics readers. Host publishes the verdict after plugin assessment.
  await write({ state: (image || evidence.logVerified) && !message ? "ready" : "failed", evidence, kitLoaded, visualAudit, visualFailure, report,
    verifiedAssembly: evidence.nunitPassed ? spec.testAssembly : undefined,
    ...(onlyOversizeChecks && !failureStage && { onlyOversizeChecks: true }), ...(image && { image }), ...(failureStage ? { failureStage } : {}), ...(timings && { timings }), message });
  // Never reconstruct permission to retry from a log, a missing XML or a persisted status after a restart.
  if (searchStartup && managed?.searchStartupFailed && report.released && report.nunit === "unverified" && !managed.signal.aborted) {
    const files = await readdir(dir).catch(() => undefined);
    if (files?.includes("editor.log") && files.every(name => ["launch.json", "owner.json", "status.json", "editor.log",
      "editor-generated", "editor-generated.json", "editor-regenerated"].includes(name)) && !managed.signal.aborted)
      managed.searchStartupFailed();
  }
}
