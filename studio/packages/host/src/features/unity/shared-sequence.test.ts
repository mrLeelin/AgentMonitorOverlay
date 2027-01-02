import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it, vi } from "vitest";
import * as sequence from "./shared-sequence.js";
import { ensureUnityShortPath, sequenceEditorEnv, sequenceTestName, validateSequenceIndex, verifySequenceResults } from "./shared-sequence.js";
import { readUnityFailureDiagnostics, readUnityRunFile, UnityBuildFailure, watchUnityBuild } from "./diagnostics.js";
import * as generatedOutput from "./generated.js";
import { archiveSequenceEditorOutput, restoreRegeneratedUnityFiles } from "./generated.js";
import { readUnityChecks, readUnityTimings, runUnityReviewProcess, type UnityLaunch } from "./shared-process.js";
import unityPlugin from "../../plugins/packages/unity.js";
import { inspectVisual } from "./visual-review.js";
import { inspectRun, runDetailFile } from "./run-detail.js";
import { inspectScreenshots, intactScreenshots, savedScreenshot } from "./screenshots.js";

const method = "Game.Tests.CoinRollAndAlignment";
function fixtureLaunch(input: Pick<UnityLaunch, "cwd" | "commit"> & Partial<Omit<UnityLaunch, "recipe">>): UnityLaunch {
  const { mode, automated, buildTarget } = input;
  const reply = unityPlugin.handlers["unity.planRun"]({ mode, automated: !!automated, hasBuildTarget: !!buildTarget,
    ...(input.teamCheckout && mode === "editmode" && { orderEditMode: true as const }),
    method: mode === "editmode" ? "editmode" : sequenceTestName(input.method) ? "playmode" : input.method ? "editor" : "none" });
  if (!reply.ok) throw new Error("Unity 验证模式与测试方法不匹配。");
  return { editor: "Unity.exe", seconds: 20, ...input, recipe: reply.recipe };
}
it("requires an aborted build and refused PlayMode entry before diagnosing this run's Bee memory failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-build-monitor-"));
  try {
    const log = join(dir, "editor.log"), bee = join(dir, "Library", "Bee");
    mkdirSync(bee, { recursive: true });
    writeFileSync(join(bee, "tundra.log.json"), '{"output":"Failed to load hostfxr.dll, HRESULT: 0x800705AF"}');
    const inspect = watchUnityBuild(dir, dir, 0);
    const broken = "Internal build system error. Read the full binlog without getting a BuildFinishedMessage.\r\n";
    const blocked = "All compiler errors have to be fixed before you can enter playmode!\r\n";
    writeFileSync(log, blocked + broken + blocked.slice(0, 10));
    expect(await inspect()).toBeUndefined();
    writeFileSync(log, blocked + broken + blocked);
    expect((await inspect())?.message).toContain("系统可用内存不足");
    expect((await watchUnityBuild(dir, dir, Date.now() + 60000)())?.message).toContain("构建进程异常中断");
    writeFileSync(log, "Assets/Game.cs(1,2): error CS1234: missing\n" + blocked);
    expect(await watchUnityBuild(dir, dir, 0)()).toBeUndefined();
  } finally { removeTempDir(dir); }
});
it("detects a split Bee collision in the current resident log segment without acting on an older run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-bee-conflict-"));
  try {
    const log = join(dir, "resident.log");
    const collision = "bee_backend: error: More than one copy of bee_backend running in E:\\Unity Project -- PID 26004 waiting\r\n";
    const prior = collision + "user message: " + collision;
    writeFileSync(log, prior);
    const inspect = watchUnityBuild(dir, dir, Date.now(), log, Buffer.byteLength(collision));
    expect(await inspect()).toBeUndefined();
    writeFileSync(log, prior + collision.slice(0, 21));
    expect(await inspect()).toBeUndefined();
    writeFileSync(log, prior + collision + "DisplayProgressbar: Compiling Scripts\n");
    expect((await inspect())?.message).toContain("Bee");
    writeFileSync(join(dir, "editor.log"), collision);
    expect((await watchUnityBuild(dir, dir, Date.now())())?.message).toContain("Bee");
  } finally { removeTempDir(dir); }
});
const header = "index\tunityFrame\tseconds\tamount\ttext";
const rows = [header, "0\t14\t0.000000\t999900\t999.9K", "1\t18\t0.066667\t1999800\t2M"];

it("reads Editor import and NUnit durations from their own artifacts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-timings-"));
  try {
    expect(await readUnityTimings(dir)).toEqual({});
    writeFileSync(join(dir, "editor.log"), "Asset Pipeline Refresh (id=test): Total: 66.504 seconds - Initiated by InitialRefreshV2(Synchronous)\n");
    writeFileSync(join(dir, "tests.xml"), '<test-run result="Failed(Child)" duration="6.7876601"></test-run>');
    const timings = await readUnityTimings(dir);
    expect(timings.importMs).toBe(66504);
    expect(timings.testMs).toBeCloseTo(6787.6601);
    expect(timings.reloadMs).toBeUndefined();
    expect(timings.compileMs).toBeUndefined();
    const summary = (ms: number) => "\t\tScripting: domain reloads=2, domain reload time=3534 ms, compile time=" + ms + " ms, other=211 ms";
    writeFileSync(join(dir, "editor.log"), [
      "Domain Reload Profiling: 812ms",
      "Asset Pipeline Refresh (id=test): Total: 66.999 seconds - Initiated by InitialRefreshV2(ForceSynchronousImport)",
      summary(27778), "Domain Reload Profiling: 4904ms", summary(1),
      "AMO_UNITY_RUN_READY", "AMO_UNITY_RUN_COMPLETE", "Domain Reload Profiling: 5509ms", summary(2),
      "Game: Domain Reload Profiling: 7777ms", "other: compile time=888 ms", "Asset Pipeline Refresh (id=again): Total: 123 seconds - Initiated by InitialRefreshV2(Synchronous)",
    ].join("\r\n"));
    expect(await readUnityTimings(dir)).toMatchObject({ importMs: 66999, reloadMs: 11225, compileMs: 27781 });
    writeFileSync(join(dir, "editor.log"), summary(0));
    expect(await readUnityTimings(dir)).toMatchObject({ compileMs: 0 });
    const build = "Starting: Editor/bee_backend.exe --ipc ScriptAssemblies";
    writeFileSync(join(dir, "editor.log"), [
      build, "*** Tundra requires additional run (0.70 seconds), 2 items updated",
      build, "*** Tundra build success (1.20 seconds), 5 items updated", summary(1), summary(1),
      "Starting: Editor/bee_backend.exe OtherTarget", "*** Tundra build success (4.00 seconds), 2 items updated",
    ].join("\n"));
    expect(await readUnityTimings(dir)).toMatchObject({ compileMs: 1900 });
  } finally { removeTempDir(dir); }
});

it("only quits immediately for compilation and always passes a specific filter for PlayMode", () => {
  const spec = { cwd: "project", editor: "Unity.exe", seconds: 20, commit: "fixture" };
  const compile = sequence.sequenceEditorArgs("run", fixtureLaunch({ ...spec, mode: "compile" }), spec.cwd);
  expect(compile).toEqual(["-batchmode", "-projectPath", spec.cwd, "-logFile", join("run", "editor.log"), "-quit"]);
  for (const mode of ["test", "visual"] as const) {
    const launch = fixtureLaunch({ ...spec, mode, method: "UnityTests.PlayMode." + method });
    const args = sequence.sequenceEditorArgs("run", launch, spec.cwd, method);
    expect(args.slice(-7)).toEqual(["-runTests", "-testPlatform", "PlayMode", "-testFilter", method, "-testResults", join("run", "tests.xml")]);
    expect(args).not.toContain("-quit");
    expect(() => sequence.sequenceEditorArgs("run", launch, spec.cwd)).toThrow(/不匹配/);
    expect(() => fixtureLaunch({ ...spec, mode })).toThrow(/不匹配/);
  }
});

it.each([["editmode", "EditMode"], ["test", "PlayMode"], ["compile", "编译"]] as const)("labels a non-zero batch child exit in %s mode", async (mode, label) => {
  const dir = mkdtempSync(join(tmpdir(), "amo-batch-exit-"));
  try {
    const test = mode === "compile" ? undefined : method;
    const spec = fixtureLaunch({ cwd: dir, commit: "fixture", mode, automated: true, method: test && "UnityTests." + label + "." + test });
    // A disposable Node child rejects -batchmode. Keep the exact plugin recipe and exercise the real exit path.
    spec.editor = process.execPath;
    const started = vi.fn(async () => {});
    await expect(sequence.runSequenceEditor(dir, spec, test, started)).rejects.toThrow("Unity " + label + (test ? " 测试" : "") + "退出码为 ");
    expect(started).toHaveBeenCalledTimes(1);
  } finally { removeTempDir(dir); }
});

const extra = "Game.Tests.Inventory";
it.each(["visual", "test"] as const)("uses one filter for a %s batch and rejects unsafe selections", mode => {
  const launch = fixtureLaunch({ cwd: "project", commit: "fixture", mode, automated: true, method: "UnityTests.PlayMode." + method });
  const args = (additionalTests: string[]) => sequence.sequenceEditorArgs("run", { ...launch, additionalTests }, launch.cwd, method);
  const batch = args([extra, extra + "Other"]);
  expect(batch.filter(value => value === "-testFilter")).toHaveLength(1);
  expect(batch[batch.indexOf("-testFilter") + 1]).toBe([method, extra, extra + "Other"].join(";"));
  for (const invalid of [[method], [extra, extra], ["UnityTests.PlayMode." + extra], ["Bad"], [extra + ";Other.Test"]]) {
    expect(() => args(invalid)).toThrow();
  }
  expect(() => sequence.sequenceEditorArgs("run", fixtureLaunch({ cwd: "project", commit: "fixture", mode: "compile", additionalTests: [extra] }), "project")).toThrow();
});

it.skipIf(process.platform !== "win32")("checks exact unordered PlayMode batch membership and execution against the XML", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-nunit-batch-"));
  try {
    const path = join(dir, "tests.xml");
    const row = (name: string) => `<test-case name="SimpleName" classname="Game.Tests" fullname="${name}" result="Passed"/>`;
    const xml = `<test-run result="Passed" total="2" passed="2" skipped="0"><test-suite result="Passed"><properties><property name="platform" value="PlayMode"/></properties>${row(extra)}${row(method)}<output><![CDATA[${row(extra)}]]></output></test-suite></test-run>`;
    const check = (body: string) => {
      writeFileSync(path, body);
      return verifySequenceResults(path, method, [extra]);
    };
    await check(xml);
    const log = "AMO_UNITY_RUN_READY\nAMO_UNITY_CHECK {}\nAMO_UNITY_RUN_COMPLETE";
    const output = (name: string) => row(name).replace("/>", "><output><![CDATA[" + log + "]]></output></test-case>");
    writeFileSync(join(dir, "editor.log"), log);
    const visual = async (body: string) => {
      writeFileSync(path, body);
      await verifySequenceResults(path, method, [extra], true);
    };
    const correct = xml.replace(row(method), output(method));
    await visual(correct);
    await expect(visual(xml.replace(row(extra), output(extra)))).rejects.toThrow(/主方法/);
    await expect(visual(correct.replace(row(extra), output(extra)))).rejects.toThrow(/主方法/);
    await expect(visual(correct.replace("CHECK {}", "CHECK {1}"))).rejects.toThrow(/主方法/);
    // The Editor reader trims the two boundary markers. Three matching CHECKs alone
    // must not allow another case to supply either boundary.
    const checks = [1, 2, 3].map(index => "AMO_UNITY_CHECK " + JSON.stringify({ index, passed: true, observed: "ok" })).join("\n");
    const paddedLog = " AMO_UNITY_RUN_READY\n" + checks + "\n AMO_UNITY_RUN_COMPLETE";
    writeFileSync(join(dir, "editor.log"), paddedLog);
    expect((await readUnityChecks(join(dir, "editor.log"), true, 3)).complete).toBe(true);
    const split = correct.replace(log, checks).replace(row(extra), output(extra).replace(log, " AMO_UNITY_RUN_READY\n AMO_UNITY_RUN_COMPLETE"));
    await expect(visual(split)).rejects.toThrow(/主方法/);
    await visual(correct.replace(log, paddedLog));
    for (const invalid of [xml.replace(extra, method), xml.replace(extra, extra.toLowerCase()), xml.replace(row(extra), ""),
      xml.replace(row(extra), row(extra) + row(extra + "Other")), xml.replace('skipped="0"', 'skipped="1"'),
      xml.replace(row(extra), row(extra).replace("Passed", "Failed")), xml.replace(row(extra), row(extra).replace("Passed", "Skipped")),
      xml.replace(row(extra), row(extra).replace("/>", ' executed="False"/>')), xml.replace("PlayMode", "EditMode")]) {
      await expect(check(invalid)).rejects.toThrow(/tests.xml/);
    }
  } finally { removeTempDir(dir); }
}, 30000);

it("recognizes the explicit PlayMode selector without changing a normal Editor entry point", () => {
  expect(sequenceTestName("UnityTests.PlayMode." + method)).toBe(method);
  expect(sequenceTestName("MagicWarrior.Editor.StealResultCoinVerification.Run")).toBeUndefined();
});

it("requires the sequence positions, Unity frames and timestamps to describe one 15 fps run", () => {
  expect(validateSequenceIndex(rows.join("\r\n") + "\r\n")).toBe(2);
  for (const last of ["3\t18\t0.066667", "1\t22\t0.066667", "1\t18\t0.6"]) {
    expect(() => validateSequenceIndex([header, rows[1], last + "\t1999800\t2M"].join("\n"))).toThrow();
  }
});

it("shows the first mismatched time or frame and keeps legacy captures separate from declared screenshots", () => {
  expect(() => validateSequenceIndex([header, "0\t15\t10.633210", "1\t17\t10.662520"].join("\n")))
    .toThrow(/预期第 15 帧、0\.000000 秒，实际第 15 帧、10\.63321 秒.*screenshots\.json.*frame-index\.tsv/);
  expect(() => validateSequenceIndex([header, rows[1], "1\t16\t0.066667"].join("\n")))
    .toThrow("预期第 18 帧、0.066667 秒，实际第 16 帧、0.066667 秒");
});

it("never turns a missing, truncated or inconsistent multi-frame index into a passing screenshot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-image-list-"));
  try {
    const folder = join(dir, "frames");
    mkdirSync(folder);
    writeFileSync(join(folder, "frame-0000.png"), "not a PNG");
    await expect(sequence.encodeSequence(dir)).rejects.toThrow("图片格式");
    writeFileSync(join(folder, "frame-0001.png"), "another");
    await expect(sequence.encodeSequence(dir)).rejects.toThrow("frame-index.tsv");
    writeFileSync(join(dir, "frame-index.tsv"), header + "\n0\t42\t0\n");
    await expect(sequence.encodeSequence(dir)).rejects.toThrow("数量或文件名");
    expect(existsSync(join(dir, "runtime.png"))).toBe(false);
    expect(existsSync(join(dir, "runtime.gif"))).toBe(false);
  } finally { removeTempDir(dir); }
});

it("only classifies a clock mismatch after checking the entire index and matching frame set", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-frame-rules-"));
  try {
    const frames = join(dir, "frames"), index = join(dir, "frame-index.tsv");
    mkdirSync(frames);
    const clock = header + "\n0\t15\t10.439890\n1\t17\t10.471050\n";
    const png = readFileSync(fileURLToPath(new URL("../../../../../design/icon/viewfinder-512.png", import.meta.url)));
    writeFileSync(index, clock);
    writeFileSync(join(frames, "frame-0000.png"), png);
    await expect(sequence.encodeSequence(dir)).rejects.toThrow("数量或文件名");
    writeFileSync(join(frames, "frame-0001.png"), png);
    await expect(sequence.encodeSequence(dir)).rejects.toBeInstanceOf(sequence.FrameSamplingError);
    writeFileSync(index, clock.replace("1\t17", "2\t17"));
    await expect(sequence.encodeSequence(dir)).rejects.toThrow("第 2 行序列帧索引无效");
    writeFileSync(index, clock);
    writeFileSync(join(dir, "screenshots.json"), '["first","second"]');
    await expect(sequence.encodeSequence(dir)).rejects.toThrow("不能同时");
    expect(existsSync(join(dir, "runtime.png"))).toBe(false);
    expect(existsSync(join(dir, "runtime.gif"))).toBe(false);
  } finally { removeTempDir(dir); }
});

const localDecoder = spawnSync("ffmpeg", ["-version"], { windowsHide: true, timeout: 5000, stdio: "ignore" }).status === 0;
it.skipIf(!localDecoder)("validates every named screenshot, preserves originals and rejects incomplete, mixed or changed evidence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-pictures-"));
  try {
    const png = readFileSync(fileURLToPath(new URL("../../../../../design/icon/viewfinder-512.png", import.meta.url)));
    const folder = join(dir, "frames"), manifest = join(dir, "screenshots.json"), index = join(dir, "frame-index.tsv");
    mkdirSync(folder);
    const frame = (i: number) => join(folder, "frame-000" + i + ".png");
    const labels = ["首次显示", "刷新", "重开"];
    writeFileSync(frame(0), png);
    writeFileSync(frame(1), png);
    writeFileSync(manifest, JSON.stringify(["显示", ""]));
    await expect(sequence.encodeSequence(dir)).rejects.toThrow("步骤名称");
    writeFileSync(manifest, JSON.stringify(labels));
    await expect(sequence.encodeSequence(dir)).rejects.toThrow("数量或文件名");
    writeFileSync(frame(3), png);
    await expect(sequence.encodeSequence(dir)).rejects.toThrow("数量或文件名");
    unlinkSync(frame(3));
    writeFileSync(frame(2), png);
    writeFileSync(index, "index\tunityFrame\tseconds\n0\t15\t13.4\n");
    await expect(sequence.encodeSequence(dir)).rejects.toThrow("不能同时");
    unlinkSync(index);
    const receive = vi.fn();
    expect(await sequence.encodeSequence(dir, receive)).toBe("png");
    const audit = receive.mock.calls[0]![0];
    expect(audit).toMatchObject({ frames: 3, screenshots: labels.map(label => ({ label, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) })) });
    expect(intactScreenshots(dir, audit)).toBe(true);
    expect(await inspectScreenshots(dir, labels, { published: true })).toEqual(audit);
    const run = { id: "steps", state: "ready" as const, image: "png" as const, mode: "visual" as const, commit: "b".repeat(40), report: { visual: "passed" as const }, visualAudit: audit };
    expect((await inspectRun(dir, run)).pictures.map(p => p.label)).toEqual(labels);
    expect(runDetailFile(dir, run, "picture-3")).toBeUndefined();
    expect(runDetailFile(dir, run, "picture-../1")).toBeUndefined();
    expect(existsSync(join(dir, "runtime.gif"))).toBe(false);
    const second = savedScreenshot(dir, audit, 1)!;
    expect(readFileSync(second.path)).toEqual(png);
    writeFileSync(second.path, Buffer.concat([png, Buffer.from("changed")]));
    expect(intactScreenshots(dir, audit)).toBe(false);
    expect(runDetailFile(dir, run, "picture-1")).toBeUndefined();
    expect((await inspectRun(dir, run)).report.visual).toBe("failed");
    expect(run.report.visual).toBe("passed");
  } finally { removeTempDir(dir); }
}, 20_000);

it.runIf(process.platform === "win32")("tracks initial readiness, test execution and a rejected frame clock separately", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-frame-clock-"));
  try {
    const spec = fixtureLaunch({ cwd: dir, mode: "visual", commit: "a".repeat(40), runId: "sampling", method: "UnityTests.PlayMode." + method, expectedChecks: 1, automated: true });
    const status = () => JSON.parse(readFileSync(join(dir, "status.json"), "utf8"));
    const stages: string[] = [];
    await runUnityReviewProcess(dir, { spec, signal: new AbortController().signal, execution: () => ({ execution: "resident" }),
      async run(_, started, executing) {
        await started(43);
        stages.push(status().state, status().message);
        await executing();
        stages.push(status().state);
        writeFileSync(join(dir, "tests.xml"), '<test-run total="1" result="Passed" passed="1"><test-suite result="Passed"><properties><property name="platform" value="PlayMode"/></properties><test-case fullname="' + method + '" result="Passed"/></test-suite></test-run>');
        writeFileSync(join(dir, "editor.log"), ['AMO_UNITY_RUN_READY','AMO_UNITY_CHECK {"index":1,"passed":true,"observed":"ok"}','AMO_UNITY_RUN_COMPLETE'].join("\n"));
        mkdirSync(join(dir, "frames"));
        const png = readFileSync(fileURLToPath(new URL("../../../../../design/icon/viewfinder-512.png", import.meta.url)));
        for (const i of [0,1,2]) writeFileSync(join(dir, "frames", "frame-000" + i + ".png"), png);
        writeFileSync(join(dir, "frame-index.tsv"), "index\tunityFrame\tseconds\n0\t15\t13.4\n1\t17\t13.43\n2\t19\t13.46\n");
        return "completed";
      },
    });
    expect(stages).toEqual(["opening", expect.stringContaining("尚未执行"), "playing"]);
    expect(status()).toMatchObject({ state: "failed", visualFailure: "sampling", report: { pid: 43, nunit: "passed", environment: "passed", visual: "failed" } });
    expect(status().timings.testReadyMs).toBeGreaterThanOrEqual(0);
    expect(status().timings.testReadyMs).toBeLessThanOrEqual(status().timings.editorMs);
    expect(status().image).toBeUndefined();
  } finally { removeTempDir(dir); }
});

it.runIf(process.platform === "win32")("preserves passed XML, binding samples and raw images on a resident cleanup failure without accepting an invalid animation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-recovery-"));
  const archive = vi.spyOn(generatedOutput, "archiveSequenceEditorOutput").mockResolvedValue(undefined);
  const restore = vi.spyOn(generatedOutput, "restoreTrackedEditorModifications").mockResolvedValue([]);
  try {
    const spec = fixtureLaunch({ cwd: dir, mode: "visual", commit: "a".repeat(40), runId: "recovery", method: "UnityTests.PlayMode." + method, expectedChecks: 1, automated: true });
    const samples = [{ input: "open", expected: "Star|999", display: "Star|999" }, { input: "refresh", expected: "Power|1.05K", display: "Power|1.05K" }];
    const check = { index: 1, passed: true, observed: JSON.stringify({ entry: "Panel.Update", samples }) };
    const png = readFileSync(fileURLToPath(new URL("../../../../../design/icon/viewfinder-512.png", import.meta.url)));
    await runUnityReviewProcess(dir, { spec, signal: new AbortController().signal, execution: () => ({ execution: "reused" }),
      async run(_, started) {
        await started(43);
        writeFileSync(join(dir, "tests.xml"), '<test-run total="1" result="Passed" passed="1"><test-suite result="Passed"><properties><property name="platform" value="PlayMode"/></properties><test-case fullname="' + method + '" result="Passed"/></test-suite></test-run>');
        writeFileSync(join(dir, "editor.log"), ["AMO_UNITY_RUN_READY", "AMO_UNITY_CHECK " + JSON.stringify(check), "AMO_UNITY_RUN_COMPLETE"].join("\n"));
        mkdirSync(join(dir, "frames"));
        for (const i of [0,1,2]) writeFileSync(join(dir, "frames", "frame-000" + i + ".png"), png);
        writeFileSync(join(dir, "frame-index.tsv"), "index\tunityFrame\tseconds\n0\t15\t13.4\n1\t17\t13.43\n2\t19\t13.46\n");
        throw new UnityBuildFailure("环境恢复失败，timeScale 应为 1，实际 0。");
      },
    });
    const status = JSON.parse(readFileSync(join(dir, "status.json"), "utf8"));
    expect(status).toMatchObject({ state: "failed", failureStage: "environment", evidence: { nunitPassed: true, assertions: { complete: true, passed: true, count: 1 } },
      report: { execution: "reused", pid: 43, released: true, environment: "failed", nunit: "passed", visual: "failed", visualIssue: expect.stringContaining("15 fps"),
        assertions: { passed: 1, total: 1, samples: { total: 2, matched: 2 } } } });
    expect(status.message).toContain("timeScale");
    expect(status.visualFailure).toBeUndefined();
    expect(status.image).toBeUndefined();
    const detail = await inspectRun(dir, { ...spec, id: "recovery", ...status });
    expect(detail.pictures).toHaveLength(3);
    expect(detail.pictures.every(p => p.diagnostic)).toBe(true);
    expect(detail.checks).toEqual([check]);
  } finally { archive.mockRestore(); restore.mockRestore(); removeTempDir(dir); }
});
it.skipIf(!localDecoder).each([1, 2, 18])("publishes only a decoded screenshot or GIF for %i real PNGs", async count => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-images-"));
  try {
    const original = readFileSync(fileURLToPath(new URL("../../../../../design/icon/viewfinder-512.png", import.meta.url)));
    const folder = join(dir, "frames");
    mkdirSync(folder);
    for (let i = 0; i < count; i++) writeFileSync(join(folder, `frame-${String(i).padStart(4, "0")}.png`), original);
    if (count > 1) writeFileSync(join(dir, "frame-index.tsv"), [header, ...Array.from({ length: count },
      (_, i) => [i, 400 + i * 4, (i / 15).toFixed(8)].join("\t"))].join("\n"));
    const receive = vi.fn();
    const kind = await sequence.encodeSequence(dir, receive);
    expect(kind).toBe(count === 1 ? "png" : "gif");
    const result = join(dir, "runtime." + kind);
    expect(receive).toHaveBeenCalledWith(expect.objectContaining({ frames: count }));
    expect(await inspectVisual(result, count)).toEqual(receive.mock.calls[0]![0]);
    if (count === 1) expect(readFileSync(result)).toEqual(original);
    else expect(readFileSync(result).subarray(0, 3).toString()).toBe("GIF");
    expect(readdirSync(dir).filter(name => /\.(mp4|webm|mov)$|partial\./i.test(name))).toEqual([]);
  } finally { removeTempDir(dir); }
}, 20_000);

it.each(["oversize", "compile", "environment", "unknown", "nunit", "other", "canceled"] as const)("requests a health check only for a completed resident run with oversized assertions (%s)", async scenario => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-oversize-"));
  const verification = vi.spyOn(sequence, "verifySequenceResults").mockResolvedValue(undefined);
  if (scenario === "nunit") verification.mockRejectedValue(new sequence.NUnitInspectionError("核验进程不可用"));
  const abort = new AbortController();
  try {
    const spec = fixtureLaunch({ cwd: dir, mode: "visual", commit: "a".repeat(40), runId: "oversize", method: "UnityTests.PlayMode." + method, expectedChecks: 1, automated: true });
    const log = join(dir, "editor.log");
    await runUnityReviewProcess(dir, { spec, signal: abort.signal, execution: () => ({ execution: "reused" }),
      async run(_, started, executing) {
        await started(43);
        await executing();
        const observed = "Displayed text: NullReferenceException".padEnd(2399, "x");
        const lines = ["AMO_UNITY_RUN_READY", "AMO_UNITY_CHECK " + JSON.stringify({ index: 1, passed: true, observed }), "AMO_UNITY_RUN_COMPLETE"];
        if (scenario === "compile") lines.push("Assets/Game.cs(1,2): error CS1234: missing");
        if (scenario === "environment") lines.push("Another Unity instance is running");
        if (scenario === "unknown") lines.push("NullReferenceException: missing object");
        if (scenario === "other") lines.push("AMO_UNITY_RUN_COMPLETE");
        if (scenario === "canceled") abort.abort();
        writeFileSync(log, lines.join("\n"));
        return "completed";
      },
    });
    const status = JSON.parse(readFileSync(join(dir, "status.json"), "utf8"));
    expect(status.state).toBe("failed");
    expect(status.image).toBeUndefined();
    expect(status.onlyOversizeChecks).toBe(scenario === "oversize" ? true : undefined);
    if (scenario === "oversize") {
      expect(status).toMatchObject({ evidence: { nunitPassed: true, assertions: { complete: false, count: 0, passed: false } },
        report: { pid: 43, execution: "reused", environment: "passed", nunit: "passed", assertions: { state: "unverified", total: 1, passed: 0 } } });
      expect(status.message).toContain("本轮要求 1 项断言，可核对 0 项");
      expect(status.message).toContain("2399");
      expect(status.message).not.toContain("COMPLETE");
      expect(await readUnityChecks(log, true, 1)).not.toHaveProperty("onlyOversizeChecks");
    }
  } finally { verification.mockRestore(); removeTempDir(dir); }
});

it("requires one ordered PlayMode assertion sequence from ready to complete", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-checks-"));
  try {
    const path = join(dir, "editor.log");
    const ready = "AMO_UNITY_RUN_READY", complete = "AMO_UNITY_RUN_COMPLETE";
    const row = (index: number) => `AMO_UNITY_CHECK ${JSON.stringify({ index, passed: true, observed: "画面实际读值" })}`;
    const inspect = (markers: string[]) => { writeFileSync(path, markers.join("\n")); return readUnityChecks(path, true); };
    await expect(inspect([ready, row(1), row(2), complete])).resolves.toMatchObject({ complete: true });
    const sizes = [213, 1836, 1943, 456, 385, 4105];
    writeFileSync(path, [ready, ...sizes.map((size, i) => row(i + 1).replace("画面实际读值", "字".repeat(size))), complete].join("\n"));
    const failed = await readUnityChecks(path, true, 7);
    expect(failed.checks.map(c => c.index)).toEqual([1]);
    expect(failed.complete).toBe(false);
    expect(failed.protocolError).toMatch(/CHECK 2 .*1836.*CHECK 3 .*1943.*CHECK 6 .*4105.*缺少 CHECK 7/);
    expect(failed.protocolError).not.toContain("顺序错误");
    await inspect([ready, ...sizes.map((_, i) => row(i + 1)), row(7), complete]);
    expect((await readUnityChecks(path, true, 7)).complete).toBe(true);
    for (const markers of [[row(1), complete], [ready, row(2), row(1), complete], [ready, row(1), complete, complete], [ready, row(1), ready, complete]]) {
      await expect(inspect(markers)).resolves.toMatchObject({ complete: false });
    }
  } finally { removeTempDir(dir); }
});

it.skipIf(process.platform !== "win32")("restricts standalone EditMode launches and every NUnit case to the frozen assembly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-editmode-assembly-"));
  try {
    const testAssembly = "Amo.EditMode.Tests.0123456789abcdef", extra = method + "Again";
    const spec = fixtureLaunch({ cwd: dir, commit: "fixture", automated: true, mode: "editmode",
      method: "UnityTests.EditMode." + method, testAssembly, additionalTests: [extra] });
    const args = sequence.sequenceEditorArgs(dir, spec, dir, method);
    expect(args.slice(-2)).toEqual(["-assemblyNames", testAssembly]);
    expect(args[args.indexOf("-testFilter") + 1]).toEqual(method + ";" + extra);
    expect(sequence.sequenceEditorArgs(dir, { ...spec, testAssembly: undefined }, dir, method)).not.toContain("-assemblyNames");
    const file = join(dir, "tests.xml");
    const suite = (assembly: string, name: string) => `<test-suite type="Assembly" name="${assembly}" result="Passed"><properties><property name="platform" value="EditMode"/></properties><test-suite type="TestFixture" result="Passed"><test-case fullname="${name}" result="Passed"/></test-suite></test-suite>`;
    const check = (body: string, count = 1, extras?: string[]) => {
      writeFileSync(file, `<test-run result="Passed" total="${count}" passed="${count}">${body}</test-run>`);
      return verifySequenceResults(file, method, extras, false, "EditMode", testAssembly);
    };
    await check(suite(testAssembly + ".dll", method));
    await check(suite(testAssembly, method) + suite(testAssembly, extra), 2, [extra]);
    await expect(check(suite("OldTests.dll", method))).rejects.toThrow(/冻结的独立测试程序集/);
    await expect(check(suite(testAssembly, method).replace('type="Assembly"', 'type="TestFixture"'))).rejects.toThrow(/程序集/);
    await expect(check(suite(testAssembly, method) + suite("OldTests", extra), 2, [extra])).rejects.toThrow(/程序集/);
    await expect(check(suite(testAssembly, method) + suite("OldTests", method), 2)).rejects.toThrow(/用例数/);
    await expect(check("", 0)).rejects.toThrow(/未执行/);
  } finally { removeTempDir(dir); }
}, 25_000);

it.runIf(process.platform === "win32").each(["logic", "image", "missing image", "wrong platform", "no checks", "failed check"])("verifies a frozen order EditMode receipt (%s)", async kind => {
  const dir = mkdtempSync(join(tmpdir(), "amo-team-edit-"));
  try {
    const testAssembly = "Amo.EditMode.Tests.0123456789abcdef";
    const spec = fixtureLaunch({ cwd: dir, commit: "b".repeat(40), mode: "editmode", automated: true, teamCheckout: true,
      expectedChecks: 1, logicOnly: kind === "image" || kind === "missing image" ? undefined : true,
      method: "UnityTests.EditMode." + method, testAssembly });
    expect(spec.recipe).toMatchObject({ kind: "sequence", args: expect.arrayContaining(["EditMode", "-batchmode"]) });
    await runUnityReviewProcess(dir, { spec, signal: new AbortController().signal, async run(_, started, executing) {
      await started(43);
      await executing();
      const receipt = { index: 1, passed: kind !== "failed check", observed: "measured" };
      writeFileSync(join(dir, "editor.log"), kind === "no checks" ? "finished" : "AMO_UNITY_RUN_READY\nAMO_UNITY_CHECK " + JSON.stringify(receipt) + "\nAMO_UNITY_RUN_COMPLETE\n");
      const platform = kind === "wrong platform" ? "PlayMode" : "EditMode";
      writeFileSync(join(dir, "tests.xml"), `<test-run total="1" result="Passed" passed="1"><test-suite type="Assembly" name="${testAssembly}.dll" result="Passed"><properties><property name="platform" value="${platform}"/></properties><test-case fullname="${method}" result="Passed"/></test-suite></test-run>`);
      if (kind === "image") {
        mkdirSync(join(dir, "frames"), { recursive: true });
        writeFileSync(join(dir, "frames/frame-0000.png"), readFileSync(fileURLToPath(new URL("../../../../../design/icon/viewfinder-512.png", import.meta.url))));
      }
      return "completed";
    } });
    const result = JSON.parse(readFileSync(join(dir, "status.json"), "utf8"));
    const ok = kind === "logic" || kind === "image";
    expect(result.state, result.message).toBe(ok ? "ready" : "failed");
    if (!ok) return;
    expect(result).toMatchObject({ verifiedAssembly: testAssembly, report: { nunit: "passed", nunitCount: 1, assertions: { state: "passed", passed: 1 } } });
    const detail = await inspectRun(dir, { ...spec, ...result, id: "test", orderTestAssembly: testAssembly });
    expect(detail.checks).toMatchObject([{ index: 1, passed: true }]);
    expect(detail.report.nunit).toBe("passed");
    expect(detail.pictures.length).toBe(kind === "image" ? 1 : 0);
  } finally { removeTempDir(dir); }
}, 15000);

it.runIf(process.platform === "win32").each(["matching", "old"])("binds the runner receipt to the %s EditMode assembly in tests.xml", async kind => {
  const dir = mkdtempSync(join(tmpdir(), "amo-test-receipt-"));
  try {
    const testAssembly = "Amo.EditMode.Tests.0123456789abcdef";
    const spec = fixtureLaunch({ cwd: dir, commit: "a".repeat(40), mode: "editmode", automated: true,
      method: "UnityTests.EditMode." + method, testAssembly });
    await runUnityReviewProcess(dir, { spec, signal: new AbortController().signal, async run(_, started, executing) {
      await started(43);
      await executing();
      writeFileSync(join(dir, "editor.log"), "test run finished");
      const name = kind === "matching" ? testAssembly : "OldAssembly";
      writeFileSync(join(dir, "tests.xml"), `<test-run total="1" result="Passed" passed="1"><test-suite type="Assembly" name="${name}.dll" result="Passed"><properties><property name="platform" value="EditMode"/></properties><test-case fullname="${method}" result="Passed"/></test-suite></test-run>`);
      return "completed";
    } });
    const result = JSON.parse(readFileSync(join(dir, "status.json"), "utf8"));
    if (kind === "matching") {
      expect(result).toMatchObject({ state: "ready", verifiedAssembly: testAssembly, report: { nunit: "passed" } });
    } else {
      expect(result).toMatchObject({ state: "failed", report: { nunit: "unverified" }, evidence: { nunitPassed: false } });
      expect(result.verifiedAssembly).toBeUndefined();
    }
  } finally { removeTempDir(dir); }
}, 15_000);

it.skipIf(process.platform !== "win32")("requires a passing NUnit case for the exact PlayMode test selected by the candidate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-sequence-"));
  try {
    const path = join(dir, "tests.xml");
    const writeResult = (name: string, result: string, platform = "PlayMode") => writeFileSync(path,
      `<test-run result="${result}" total="1" passed="${result === "Passed" ? 1 : 0}" failed="${result === "Failed" ? 1 : 0}"><test-suite result="${result}"><properties><property name="platform" value="${platform}"/></properties><test-case name="Run" classname="Game.Tests" fullname="${name}" result="${result}" /></test-suite></test-run>`);
    writeResult(method, "Passed");
    await verifySequenceResults(path, method);
    writeFileSync(path, '<test-run testcasecount="0" result="Passed" total="0" passed="0" failed="0"><test-suite result="Passed"><properties><property name="platform" value="PlayMode"/></properties></test-suite></test-run>');
    await expect(verifySequenceResults(path, method)).rejects.toThrow(/tests.xml 未执行任何用例/);
    writeResult(method + "Other", "Passed");
    await expect(verifySequenceResults(path, method)).rejects.toThrow();
    writeResult(method, "Failed");
    await expect(verifySequenceResults(path, method)).rejects.toThrow(/未证实指定 PlayMode/);
    writeResult(method, "Passed", "EditMode");
    await expect(verifySequenceResults(path, method)).rejects.toThrow();
    writeFileSync(path, "<test-run>");
    await expect(verifySequenceResults(path, method)).rejects.toThrow(/XML 格式无效/);
  } finally { removeTempDir(dir); }
});

it.runIf(process.platform === "win32")("only identifies confirmed failures of the requested NUnit case as a failed test", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-nunit-failure-proof-"));
  try {
    const path = join(dir, "tests.xml");
    const xml = '<test-run total="1" failed="1" passed="0" result="Failed(Child)"><test-suite result="Failed(Child)">' +
      '<properties><property name="platform" value="EditMode"/></properties><test-case result="Failed" fullname="' + method + '">' +
      '<failure><message>expected 1, got 2</message></failure></test-case></test-suite></test-run>';
    const verify = async (source: string) => {
      writeFileSync(path, source);
      return verifySequenceResults(path, method, undefined, false, "EditMode");
    };
    await expect(verify(xml)).rejects.toBeInstanceOf(sequence.NUnitResultError);
    for (const source of [xml.replace(method, extra), xml.replace("EditMode", "PlayMode"), xml.replace('failed="1"', 'failed="0"'),
      xml.replace('result="Failed"', 'result="Skipped"'), xml.replace("<test-case ", '<test-case executed="False" '),
      xml.replace("<test-case ", '<test-case label="Error" '), xml.replace(/<failure>.*<\/failure>/, "")]) {
      const error = await verify(source).catch(e => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(sequence.NUnitResultError);
      expect(error).not.toBeInstanceOf(sequence.NUnitInspectionError);
    }
    const run = { id: "a", method: "UnityTests.EditMode." + method, mode: "editmode" as const, commit: "c", state: "failed" as const };
    writeFileSync(join(dir, "launch.json"), JSON.stringify({ runId: run.id, commit: run.commit, method: run.method, mode: run.mode }));
    expect((await inspectRun(dir, run)).report.nunit).toBe("unverified");
    writeFileSync(path, xml);
    expect((await inspectRun(dir, run)).report.nunit).toBe("failed");
    expect((await inspectRun(dir, { ...run, commit: "unrelated" })).report.nunit).toBeUndefined();
  } finally { removeTempDir(dir); }
}, 30_000);

it("archives ignored editor output and preserves tracked changes and unknown assets for the final check", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-output-"));
  const project = join(dir, "checkout", "Game"), report = join(dir, "run");
  const git = (...args: string[]) => execFileSync("git", ["-C", project, ...args], { encoding: "utf8", windowsHide: true }).trim();
  try {
    mkdirSync(project, { recursive: true });
    mkdirSync(report);
    git("init", join(dir, "checkout"));
    writeFileSync(join(project, ".gitignore"), "*.csproj\n/Library/\n/LogData/\n/Assets/Temp/\n/Assets/Unsafe/\n");
    writeFileSync(join(project, "Tracked.csproj"), "tracked");
    git("add", "--", ".gitignore");
    git("add", "-f", "--", "Tracked.csproj");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-m", "baseline");
    const commit = git("rev-parse", "HEAD");
    mkdirSync(join(project, "Assets", "Temp", "Empty"), { recursive: true });
    mkdirSync(join(project, "Assets", "Unsafe"));
    mkdirSync(join(project, "Library"));
    mkdirSync(join(project, "LogData"));
    writeFileSync(join(project, "Library", "asset"), "cache");
    writeFileSync(join(project, "Tracked.csproj"), "modified");
    writeFileSync(join(project, "Assets", "Unsafe", "visual.asset"), "unexpected asset");
    writeFileSync(join(project, "Generated.csproj"), "generated");
    writeFileSync(join(project, "LogData", "2026_12_02-20_40_32.log"), "editor log");
    await expect(archiveSequenceEditorOutput(project, "wrong commit", report)).rejects.toThrow();
    expect(existsSync(join(project, "Generated.csproj"))).toBe(true);
    await archiveSequenceEditorOutput(project, commit, report);
    for (const path of ["Generated.csproj", "Assets/Temp/Empty", "LogData/2026_12_02-20_40_32.log"]) {
      expect(existsSync(join(report, "editor-generated", path))).toBe(true);
      expect(existsSync(join(project, path))).toBe(false);
    }
    expect(existsSync(join(project, "Assets", "Unsafe", "visual.asset"))).toBe(true);
    expect(existsSync(join(project, "Library", "asset"))).toBe(true);
    expect(git("status", "--short")).toContain("M Tracked.csproj");
  } finally { removeTempDir(dir); }
});

it("archives a gitignored asset paired with an orphaned tracked meta and restores guid-only meta rewrites", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-orphan-meta-"));
  const project = join(dir, "checkout", "Game"), report = join(dir, "run");
  const git = (...args: string[]) => execFileSync("git", ["-C", project, ...args], { encoding: "utf8", windowsHide: true }).trim();
  const metaBody = (guid: string, extra = "") => `fileFormatVersion: 2\nguid: ${guid}\nNativeFormatImporter:\n  externalObjects: {}\n${extra}`;
  try {
    mkdirSync(join(project, "Assets", "Editor", "Log"), { recursive: true });
    mkdirSync(report);
    git("init", join(dir, "checkout"));
    writeFileSync(join(project, ".gitignore"), "Assets/Editor/Log/LogChannelSettings.asset\nAssets/Editor/Log/ChangedSettings.asset\n");
    writeFileSync(join(project, "Assets", "Editor", "Log", "LogChannelSettings.asset.meta"), metaBody("41cbd5a1b2f2c694780abf5fc7900702"));
    writeFileSync(join(project, "Assets", "Editor", "Log", "ChangedSettings.asset.meta"), metaBody("11111111111111111111111111111111"));
    git("add", "--", ".gitignore", "Assets/Editor/Log/LogChannelSettings.asset.meta", "Assets/Editor/Log/ChangedSettings.asset.meta");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-m", "baseline");
    const commit = git("rev-parse", "HEAD");
    // Unity recreates the gitignored asset and rewrites only the orphaned meta's guid.
    writeFileSync(join(project, "Assets", "Editor", "Log", "LogChannelSettings.asset"), "auto-generated settings");
    writeFileSync(join(project, "Assets", "Editor", "Log", "LogChannelSettings.asset.meta"), metaBody("57c19ad901587d74e870f3beae1f878c").replace(/\n/g, "\r\n"));
    // Non-guid meta edits must still be preserved for the final tree check to reject.
    writeFileSync(join(project, "Assets", "Editor", "Log", "ChangedSettings.asset"), "auto-generated settings");
    writeFileSync(join(project, "Assets", "Editor", "Log", "ChangedSettings.asset.meta"), metaBody("22222222222222222222222222222222", "  userData: modified\n"));
    await archiveSequenceEditorOutput(project, commit, report);
    expect(existsSync(join(project, "Assets", "Editor", "Log", "LogChannelSettings.asset"))).toBe(false);
    expect(existsSync(join(report, "editor-generated", "Assets", "Editor", "Log", "LogChannelSettings.asset"))).toBe(true);
    expect(readFileSync(join(project, "Assets", "Editor", "Log", "LogChannelSettings.asset.meta"), "utf8")).toContain("41cbd5a1b2f2c694780abf5fc7900702");
    expect(JSON.parse(readFileSync(join(report, "editor-generated.json"), "utf8"))).toMatchObject({
      paths: [join("Assets", "Editor", "Log", "LogChannelSettings.asset")],
      restoredMeta: [join("Assets", "Editor", "Log", "LogChannelSettings.asset.meta")],
    });
    expect(existsSync(join(project, "Assets", "Editor", "Log", "ChangedSettings.asset"))).toBe(true);
    expect(git("status", "--short")).toContain("ChangedSettings.asset.meta");
    expect(git("status", "--short")).not.toContain("LogChannelSettings.asset.meta");
  } finally { removeTempDir(dir); }
});

it("restores only missing native meta for absent ignored assets without staged edits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-missing-meta-"));
  const project = join(dir, "checkout");
  const git = (...args: string[]) => execFileSync("git", ["-C", project, ...args], { encoding: "utf8", windowsHide: true }).trim();
  const settings = "Assets/Editor/Settings.asset";
  const other = "Assets/Editor/Other.asset";
  const tracked = "Assets/Editor/Tracked.asset";
  const suffix = ".meta";
  const meta = "fileFormatVersion: 2\nguid: 41cbd5a1b2f2c694780abf5fc7900702\nNativeFormatImporter:\n  externalObjects: {}\n";
  try {
    mkdirSync(join(project, "Assets", "Editor"), { recursive: true });
    git("init");
    writeFileSync(join(project, ".gitignore"), `/${settings}\n/${tracked}\n`);
    writeFileSync(join(project, ".gitattributes"), "*.meta text eol=crlf\n");
    writeFileSync(join(project, tracked), "tracked asset");
    for (const asset of [settings, other, tracked]) writeFileSync(join(project, asset + suffix), meta);
    git("add", ".");
    git("add", "-f", "--", tracked);
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-m", "baseline");
    const commit = git("rev-parse", "HEAD");
    for (const file of [settings + suffix, other + suffix, tracked, tracked + suffix]) unlinkSync(join(project, file));
    const report = join(dir, "run");
    await archiveSequenceEditorOutput(project, commit, report);
    expect(readFileSync(join(project, settings + suffix), "utf8").replace(/\r\n/g, "\n")).toBe(meta);
    expect(git("status", "--porcelain=v1", "--", settings + suffix)).toBe("");
    expect(git("status", "--porcelain=v1", "--", other + suffix)).toBe(`D ${other}${suffix}`);
    expect(git("status", "--porcelain=v1", "--", tracked + suffix)).toBe(`D ${tracked}${suffix}`);
    git("rm", "--", settings + suffix);
    await archiveSequenceEditorOutput(project, commit, join(dir, "staged"), { recovery: true });
    expect(existsSync(join(project, settings + suffix))).toBe(false);
    expect(git("diff", "--cached", "--name-status")).toBe(`D\t${settings}${suffix}`);
  } finally { removeTempDir(dir); }
});

it("archives Editor-generated lists while preserving changes to their surrounding settings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-editor-regenerated-"));
  const project = join(dir, "checkout", "Game"), report = join(dir, "run");
  const catalog = "Assets/PSDLayoutTool2Settings/PsdCommonAssetCatalog.asset";
  const es3 = "Assets/Plugins/Easy Save 3/Resources/ES3/ES3Defaults.asset";
  const entry = (key: string, guid: string) => "  - key: " + key + "\n    guid: " + guid + "\n";
  const a = entry("Btn_GreenWide_1_506x128", "first"), b = entry("Btn_GreenWide_1_506x111", "second");
  const yaml = (prefabs: string) => "%YAML 1.1\nMonoBehaviour:\n  prefabs:\n" + prefabs + "  textures:\n  - key: Level\n    guid: third\n";
  const assemblies = "MonoBehaviour:\n  settings:\n    assemblyNames:\n    - Game.Runtime\n    - Legacy.Runtime\n    typeChecking: 1\n";
  const regeneratedAssemblies = assemblies.replace("    - Legacy.Runtime\n", "    - Game.Tests.PlayMode\n");
  const git = (...args: string[]) => execFileSync("git", ["-C", project, ...args], { encoding: "utf8", windowsHide: true }).trim();
  try {
    mkdirSync(join(project, "Assets", "PSDLayoutTool2Settings"), { recursive: true });
    mkdirSync(join(project, "Assets", "Plugins", "Easy Save 3", "Resources", "ES3"), { recursive: true });
    git("init", join(dir, "checkout"));
    writeFileSync(join(project, catalog), yaml(a + b));
    writeFileSync(join(project, es3), assemblies);
    git("add", "--", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-m", "baseline");
    const commit = git("rev-parse", "HEAD");
    writeFileSync(join(project, catalog), yaml(b + a));
    writeFileSync(join(project, es3), regeneratedAssemblies);
    await archiveSequenceEditorOutput(project, commit, report);
    expect(git("status", "--short")).toBe("");
    for (const [path, generated] of [[catalog, yaml(b + a)], [es3, regeneratedAssemblies]] as const) {
      expect(readFileSync(join(report, "editor-regenerated", path), "utf8")).toBe(generated);
    }
    // The same lines in different entries do not describe the same references.
    const swapped = yaml(entry("Btn_GreenWide_1_506x128", "second") + entry("Btn_GreenWide_1_506x111", "first"));
    const unsafeAssemblies = regeneratedAssemblies.replace("typeChecking: 1", "typeChecking: 0");
    writeFileSync(join(project, catalog), swapped);
    writeFileSync(join(project, es3), unsafeAssemblies);
    const archive = join(dir, "unsafe");
    await restoreRegeneratedUnityFiles(project, commit, archive);
    expect(existsSync(archive)).toBe(false);
    expect(readFileSync(join(project, catalog), "utf8")).toBe(swapped);
    expect(readFileSync(join(project, es3), "utf8")).toBe(unsafeAssemblies);
  } finally { removeTempDir(dir); }
});

it.each([false, true])("archives a failed PlayMode run before the shared checkout is reused (completed checks: %s)", async (complete) => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-failed-output-"));
  const project = join(dir, "checkout"), report = join(dir, "run");
  const es3 = "Assets/Plugins/Easy Save 3/Resources/ES3/ES3Defaults.asset", es3File = join(project, es3);
  const settings = "MonoBehaviour:\n  settings:\n    assemblyNames:\n    - Base.Runtime\n    typeChecking: 1\n";
  const generated = settings.replace("    - Base.Runtime\n", "    - Base.Runtime\n    - Tests.Runtime\n");
  const git = (...args: string[]) => execFileSync("git", ["-C", project, ...args], { encoding: "utf8", windowsHide: true }).trim();
  const encode = vi.spyOn(sequence, "encodeSequence").mockImplementation(async (output) => {
    writeFileSync(join(output, "runtime.gif"), "diagnostic image fixture");
    return "gif" as const;
  });
  const editor = vi.spyOn(sequence, "runSequenceEditor").mockImplementation(async (_dir, _spec, _test, started) => {
    await started(process.pid);
    writeFileSync(join(project, "Generated.csproj"), "generated");
    writeFileSync(es3File, generated);
    mkdirSync(join(project, "LogData"));
    writeFileSync(join(project, "LogData", "2026_12_02-20_40_32.log"), "compiler error");
    if (complete) writeFileSync(join(report, "editor.log"), 'AMO_UNITY_RUN_READY\nAMO_UNITY_CHECK {"index":1,"passed":false,"observed":"奖励未显示"}\nAMO_UNITY_RUN_COMPLETE\n');
    throw new Error("Unity 测试退出码为 2");
  });
  try {
    mkdirSync(project);
    mkdirSync(report);
    git("init", "-q");
    writeFileSync(join(project, ".gitignore"), "*.csproj\n/LogData/\n");
    mkdirSync(dirname(es3File), { recursive: true });
    writeFileSync(es3File, settings);
    git("add", "--", ".gitignore", es3);
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", "baseline");
    writeFileSync(join(report, "launch.json"), JSON.stringify(fixtureLaunch({ cwd: project, commit: git("rev-parse", "HEAD"), method: "UnityTests.PlayMode." + method })));
    await runUnityReviewProcess(report);
    expect(JSON.parse(readFileSync(join(report, "status.json"), "utf8"))).toEqual({ state: "failed", message: "Unity 测试退出码为 2",
      report: expect.objectContaining({ execution: "batch", pid: process.pid, nunit: "unverified" }),
      ...(complete && { image: "gif" }), timings: { editorMs: expect.any(Number) },
      evidence: { nunitPassed: false, logVerified: false, video: false, ...(complete && { image: "gif" }), completion: false, assertions: complete ? { count: 1, complete: true, passed: false } : null } });
    expect(encode).toHaveBeenCalledTimes(complete ? 1 : 0);
    expect(existsSync(join(report, "runtime.gif"))).toBe(complete);
    expect(existsSync(join(report, "runtime.mp4"))).toBe(false);
    expect(git("status", "--porcelain", "--ignored=matching")).toBe("");
    expect(readFileSync(es3File, "utf8").replaceAll("\r\n", "\n")).toBe(settings);
    expect(readFileSync(join(report, "editor-regenerated", es3), "utf8")).toBe(generated);
    expect(readFileSync(join(report, "editor-generated", "Generated.csproj"), "utf8")).toBe("generated");
    expect(readFileSync(join(report, "editor-generated", "LogData", "2026_12_02-20_40_32.log"), "utf8")).toBe("compiler error");
  } finally {
    encode.mockRestore();
    editor.mockRestore();
    removeTempDir(dir);
  }
});

it("keeps each interrupted recovery attempt and leaves ambiguous ignored files alone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-interrupted-recovery-"));
  const project = join(dir, "checkout"), report = join(dir, "recovery");
  const git = (...args: string[]) => execFileSync("git", ["-C", project, ...args], { encoding: "utf8", windowsHide: true }).trim();
  try {
    mkdirSync(join(project, "LogData"), { recursive: true });
    mkdirSync(join(project, "nested"));
    mkdirSync(join(project, "empty"));
    git("init", "-q");
    writeFileSync(join(project, ".gitignore"), "*.csproj\n/LogData/\n/nested/\n/empty/\n");
    git("add", "--", ".gitignore");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", "baseline");
    const commit = git("rev-parse", "HEAD");
    writeFileSync(join(project, "nested", "Owned.csproj"), "local project");
    writeFileSync(join(project, "LogData", "notes.txt"), "local notes");
    const generated = join(project, "Game.csproj");
    for (const contents of ["first attempt", "second attempt"]) {
      writeFileSync(generated, contents);
      await archiveSequenceEditorOutput(project, commit, report, { recovery: true });
      expect(existsSync(generated)).toBe(false);
    }
    const archived = readdirSync(report).map((attempt) => readFileSync(join(report, attempt, "editor-generated", "Game.csproj"), "utf8"));
    expect(archived.sort()).toEqual(["first attempt", "second attempt"]);
    expect(readFileSync(join(project, "nested", "Owned.csproj"), "utf8")).toBe("local project");
    expect(readFileSync(join(project, "LogData", "notes.txt"), "utf8")).toBe("local notes");
    expect(existsSync(join(project, "empty"))).toBe(true);
  } finally { removeTempDir(dir); }
});

it("retains diagnostic frames on a verifier failure without reporting a candidate failure or accepting the run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-checker-error-"));
  const editor = vi.spyOn(sequence, "runSequenceEditor").mockImplementation(async (_dir, _spec, _test, started) => {
    await started(process.pid);
    writeFileSync(join(dir, "editor.log"), 'AMO_UNITY_RUN_READY\nAMO_UNITY_CHECK {"index":1,"passed":true,"observed":"complete"}\nAMO_UNITY_RUN_COMPLETE\n');
  });
  const nunit = vi.spyOn(sequence, "verifySequenceResults").mockRejectedValue(new sequence.NUnitInspectionError("核验进程不可用"));
  const encode = vi.spyOn(sequence, "encodeSequence").mockResolvedValue("gif");
  const cleanup = vi.spyOn(generatedOutput, "archiveSequenceEditorOutput").mockResolvedValue(undefined);
  try {
    writeFileSync(join(dir, "launch.json"), JSON.stringify(fixtureLaunch({ cwd: dir, commit: "fixture", method: "UnityTests.PlayMode." + method, expectedChecks: 1 })));
    await runUnityReviewProcess(dir);
    const status = JSON.parse(readFileSync(join(dir, "status.json"), "utf8"));
    expect(status).toMatchObject({ state: "failed", failureStage: "environment", image: "gif", evidence: { nunitPassed: false, completion: false } });
    expect(status.message).toContain("核验进程不可用");
    expect(encode).toHaveBeenCalledOnce();
  } finally {
    cleanup.mockRestore(); encode.mockRestore(); nunit.mockRestore(); editor.mockRestore();
    removeTempDir(dir);
  }
});

it.each([true, false])("classifies an archive failure without masking the PlayMode outcome (passed: %s)", async (passed) => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-archive-error-"));
  const editor = vi.spyOn(sequence, "runSequenceEditor").mockImplementation(async (_dir, _spec, _test, started) => {
    await started(process.pid);
    writeFileSync(join(dir, "editor.log"), `AMO_UNITY_RUN_READY\nAMO_UNITY_CHECK {"index":1,"passed":${passed},"observed":"fixture assertion"}\nAMO_UNITY_RUN_COMPLETE\n`);
    if (!passed) throw new Error("PlayMode assertion failed");
  });
  const nunit = vi.spyOn(sequence, "verifySequenceResults").mockResolvedValue(undefined);
  const encode = vi.spyOn(sequence, "encodeSequence").mockResolvedValue("gif");
  const cleanup = vi.spyOn(generatedOutput, "archiveSequenceEditorOutput").mockRejectedValue(new Error("archive unavailable"));
  try {
    writeFileSync(join(dir, "launch.json"), JSON.stringify(fixtureLaunch({ cwd: dir, commit: "fixture", method: "UnityTests.PlayMode." + method })));
    await runUnityReviewProcess(dir);
    const status = JSON.parse(readFileSync(join(dir, "status.json"), "utf8")) as { state: string; failureStage?: string; message: string };
    expect(status.state).toBe("failed");
    expect(status.message).toContain("archive unavailable");
    expect(status.failureStage).toBe(passed ? "environment" : undefined);
    expect(status.message.startsWith("PlayMode assertion failed")).toBe(!passed);
  } finally {
    cleanup.mockRestore();
    encode.mockRestore();
    nunit.mockRestore();
    editor.mockRestore();
    removeTempDir(dir);
  }
});

it.each(["compile", "test", "visual", "compile-error", "test-batch", "visual-batch"] as const)("keeps the evidence requirements separate for %s", async (scenario) => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-mode-"));
  const mode = scenario === "compile-error" ? "compile" : scenario === "test-batch" ? "test" : scenario === "visual-batch" ? "visual" : scenario;
  const additionalTests = scenario.endsWith("-batch") ? [extra] : undefined;
  const editor = vi.spyOn(sequence, "runSequenceEditor").mockImplementation(async (_dir, _spec, _test, started) => {
    await started(process.pid);
    writeFileSync(join(dir, "editor.log"), scenario === "compile-error" ? "Assets/Test.cs(1,2): error CS1002: ; expected" : "Batchmode quit successfully invoked - shutting down!");
  });
  const nunit = vi.spyOn(sequence, "verifySequenceResults").mockResolvedValue(undefined);
  const encode = vi.spyOn(sequence, "encodeSequence").mockResolvedValue("gif");
  const archive = vi.spyOn(generatedOutput, "archiveSequenceEditorOutput").mockResolvedValue(undefined);
  const restore = vi.spyOn(generatedOutput, "restoreTrackedEditorModifications").mockResolvedValue([]);
  try {
    writeFileSync(join(dir, "launch.json"), JSON.stringify(fixtureLaunch({ cwd: dir, mode, additionalTests, automated: true, commit: "fixture", method: mode === "compile" ? undefined : "UnityTests.PlayMode." + method })));
    await runUnityReviewProcess(dir);
    const status = JSON.parse(readFileSync(join(dir, "status.json"), "utf8"));
    expect(status.state).toBe(scenario === "compile-error" || mode === "visual" ? "failed" : "ready");
    expect(status.video).toBeUndefined();
    expect(editor.mock.calls[0]?.[2]).toBe(mode === "compile" ? undefined : method);
    expect(nunit).toHaveBeenCalledTimes(mode === "compile" ? 0 : 1);
    if (additionalTests) {
      expect(editor).toHaveBeenCalledOnce();
      expect(nunit).toHaveBeenCalledWith(join(dir, "tests.xml"), method, additionalTests, mode === "visual", "PlayMode");
    }
    expect(encode).not.toHaveBeenCalled();
    expect(restore).toHaveBeenCalledOnce();
    if (scenario === "compile-error") expect(status.message).toContain("CS1002");
  } finally {
    for (const spy of [editor, nunit, encode, archive, restore]) spy.mockRestore();
    removeTempDir(dir);
  }
});

it("records a failed status when launch.json specifies an invalid PlayMode test name", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-bad-method-"));
  try {
    writeFileSync(join(dir, "launch.json"), JSON.stringify({ cwd: dir, commit: "deadbeef", method: "UnityTests.PlayMode.bad method!" }));
    await runUnityReviewProcess(dir);
    expect(JSON.parse(readFileSync(join(dir, "status.json"), "utf8"))).toMatchObject({
      state: "failed",
      message: expect.stringContaining("PlayMode 测试名称"),
    });
  } finally {
    removeTempDir(dir);
  }
});

it.skipIf(process.platform !== "win32")("reuses one stable short junction path per shared checkout and repairs a stale target", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "amo-unity-shortpath-")));
  const target = join(root, "deeply-nested-workspace-folder-name-to-exceed-ninety-characters-for-windows-path-limit", "UnityProject");
  const other = join(root, "other-project");
  const aliasBase = join(root, "aliases");
  try {
    mkdirSync(target, { recursive: true });
    mkdirSync(other, { recursive: true });
    expect(target.length).toBeGreaterThan(90);
    const first = await ensureUnityShortPath(target, aliasBase);
    const second = await ensureUnityShortPath(target, aliasBase);
    expect(first).toBe(second);
    expect(lstatSync(first).isSymbolicLink()).toBe(true);
    expect(realpathSync(first)).toBe(realpathSync(target));
    // Redirecting the junction to a different target should be repaired automatically.
    unlinkSync(first);
    symlinkSync(other, first, "junction");
    expect(realpathSync(first)).toBe(realpathSync(other));
    const repaired = await ensureUnityShortPath(target, aliasBase);
    expect(repaired).toBe(first);
    expect(realpathSync(repaired)).toBe(realpathSync(target));
  } finally {
    removeTempDir(root);
  }
});

it.runIf(process.platform === "win32").each(["editmode", "test"] as const)("reports the correct platform and assertion on a failed resident %s run", async mode => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-assertion-"));
  const platform = mode === "editmode" ? "EditMode" : "PlayMode";
  const other = mode === "editmode" ? "PlayMode" : "EditMode";
  try {
    const spec = fixtureLaunch({ cwd: dir, commit: "a".repeat(40), mode, automated: true, method: "UnityTests." + platform + ".Fixture.Reject" });
    await runUnityReviewProcess(dir, {
      spec, signal: new AbortController().signal,
      async run(_, started) {
        await started(42);
        writeFileSync(join(dir, "editor.log"), "TEST_FAULT");
        writeFileSync(join(dir, "tests.xml"), '<test-run total="1" failed="1" passed="0" result="Failed(Child)"><test-suite result="Failed(Child)">' +
          '<properties><property name="platform" value="' + platform + '"/></properties><test-case result="Failed" fullname="Fixture.Reject">' +
          '<failure><message><![CDATA[expected 42, got 99]]></message></failure></test-case></test-suite></test-run>');
        return "completed";
      },
    });
    const result = JSON.parse(readFileSync(join(dir, "status.json"), "utf8"));
    expect(result).toMatchObject({ state: "failed", evidence: { nunitPassed: false, logVerified: false } });
    expect(result.message).toContain(platform + " 用例失败");
    expect(result.message).toContain("Fixture.Reject");
    expect(result.message.match(/Fixture\.Reject/g)).toHaveLength(1);
    expect(result.message).not.toContain("未证实指定");
    expect(result.message).toContain("Fixture.Reject\nexpected 42, got 99");
    expect(result.message).not.toContain(other);
    writeFileSync(join(dir, "tests.xml"), '<test-run total="0" />');
    const noTests = await readUnityFailureDiagnostics(dir, mode);
    expect(noTests?.summary).toContain(platform + " 用例数为 0");
    expect(noTests?.summary).not.toContain(other);
  } finally { removeTempDir(dir); }
});

it("extracts compile, NUnit and Bee environment diagnostics and supports paged/queried log reading", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-diag-"));
  try {
    writeFileSync(join(dir, "editor.log"), [
      "Line 1 info",
      "Assets\\Tests\\PlayMode\\HomeTaskScreen.cs(5,7): error CS0246: The type or namespace name 'DG' could not be found",
      "Assets\\Tests\\PlayMode\\HomeTaskScreen.cs(5,7): error CS0246: The type or namespace name 'DG' could not be found",
      "Assets\\Tests\\PlayMode\\HomeTaskViewTests.cs(6,7): error CS0246: The type or namespace name 'DG' could not be found",
    ].join("\n"));
    const compile = await readUnityFailureDiagnostics(dir);
    expect(compile).toMatchObject({ category: "compile", summary: expect.stringContaining("CS0246") });
    expect(compile!.details).toHaveLength(2);

    writeFileSync(join(dir, "editor.log"), "Line 1\nDirectoryNotFoundException: Could not find a part of the path 'E:\\amo-unity-abc123\\project\\Library\\Bee\\x.dll.mvfrm'\n");
    const env = await readUnityFailureDiagnostics(dir);
    expect(env).toMatchObject({ category: "environment", summary: expect.stringContaining("DirectoryNotFoundException") });

    writeFileSync(join(dir, "editor.log"), "Normal log\n");
    writeFileSync(join(dir, "tests.xml"), `<test-run result="Failed" total="1" passed="0" failed="1"><test-case fullname="Game.Tests.Weekly" result="Failed"><failure><message><![CDATA[Expected Day 3 tasks]]></message><stack-trace><![CDATA[at HomeTaskViewTests.cs:42]]></stack-trace></failure></test-case></test-run>`);
    const nunit = await readUnityFailureDiagnostics(dir);
    expect(nunit).toMatchObject({ category: "nunit", summary: expect.stringContaining("Expected Day 3 tasks") });

    const queried = await readUnityRunFile(join(dir, "tests.xml"), { query: "Day 3" });
    expect(queried.matchedLines).toBe(1);
    expect(queried.content).toContain("L1:");
    const tailed = await readUnityRunFile(join(dir, "tests.xml"), { tail: true, limit: 256 });
    expect(tailed.content).toContain("HomeTaskViewTests.cs:42");
  } finally {
    removeTempDir(dir);
  }
});

it("injects standard AMO_UNITY_EVIDENCE_DIR, AMO_UNITY_RUN_ID and AMO_UNITY_COMMIT into the Editor launch env", () => {
  const dir = join(tmpdir(), "amo-unity-env-test", "run-42");
  const env = sequenceEditorEnv(dir, { runId: "run-custom", commit: "0123456789abcdef" }, { TEMP: "temp", PRIVATE_VALUE: "not-for-editor" });
  expect(env).not.toHaveProperty("PRIVATE_VALUE");
  expect(env).toMatchObject({
    TEMP: "temp",
    AMO_UNITY_EVIDENCE_DIR: expect.stringContaining("run-42"),
    AMO_UNITY_RUN_ID: "run-custom",
    AMO_UNITY_COMMIT: "0123456789abcdef",
  });
  expect(sequenceEditorEnv(dir, { commit: "deadbeef" }, {}).AMO_UNITY_RUN_ID).toBe("run-42");
});

it("attaches compile error summary and environment failureStage onto status.json when Unity exits non-zero", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-status-diag-"));
  const project = join(dir, "checkout"), report = join(dir, "run");
  const git = (...args: string[]) => execFileSync("git", ["-C", project, ...args], { encoding: "utf8", windowsHide: true }).trim();
  const editor = vi.spyOn(sequence, "runSequenceEditor").mockImplementation(async (_dir, _spec, _test, started) => {
    await started(process.pid);
    writeFileSync(join(report, "editor.log"), "DirectoryNotFoundException: Could not find path 'E:\\amo-unity-stale\\project\\Library\\Bee\\a.dll.mvfrm'\n");
    throw new Error("Unity PlayMode 测试退出码为 1，请查看 tests.xml 和 Editor 日志。");
  });
  try {
    mkdirSync(project);
    mkdirSync(report);
    git("init", "-q");
    writeFileSync(join(project, "seed.txt"), "ok");
    git("add", "--", "seed.txt");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", "baseline");
    writeFileSync(join(report, "launch.json"), JSON.stringify(fixtureLaunch({ cwd: project, commit: git("rev-parse", "HEAD"), method: "UnityTests.PlayMode." + method })));
    await runUnityReviewProcess(report);
    expect(JSON.parse(readFileSync(join(report, "status.json"), "utf8"))).toMatchObject({
      state: "failed",
      failureStage: "environment",
      message: expect.stringContaining("DirectoryNotFoundException"),
    });
  } finally {
    editor.mockRestore();
    removeTempDir(dir);
  }
});
