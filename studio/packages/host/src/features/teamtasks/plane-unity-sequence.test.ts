import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it, vi } from "vitest";
import * as sequence from "./plane-unity-sequence.js";
import { ensureUnityShortPath, sequenceTestName, validateSequenceIndex, verifySequenceResults } from "./plane-unity-sequence.js";
import { readUnityFailureDiagnostics, readUnityRunFile } from "./plane-unity-diagnostics.js";
import { archiveSequenceEditorOutput, restoreRegeneratedUnityFiles } from "./plane-unity-generated.js";
import { readUnityChecks, readUnityTimings, runUnityReviewProcess } from "./plane-unity-process.js";

const method = "Game.Tests.CoinRollAndAlignment";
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
  } finally { removeTempDir(dir); }
});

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

it("requires one ordered PlayMode assertion sequence from ready to complete", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-checks-"));
  try {
    const path = join(dir, "editor.log");
    const ready = "AMO_UNITY_RUN_READY", complete = "AMO_UNITY_RUN_COMPLETE";
    const row = (index: number) => `AMO_UNITY_CHECK ${JSON.stringify({ index, passed: true, observed: "画面实际读值" })}`;
    const inspect = (markers: string[]) => { writeFileSync(path, markers.join("\n")); return readUnityChecks(path, true); };
    await expect(inspect([ready, row(1), row(2), complete])).resolves.toMatchObject({ complete: true });
    for (const markers of [[row(1), complete], [ready, row(2), row(1), complete], [ready, row(1), complete, complete], [ready, row(1), ready, complete]]) {
      await expect(inspect(markers)).resolves.toMatchObject({ complete: false });
    }
  } finally { removeTempDir(dir); }
});

it.skipIf(process.platform !== "win32")("requires a passing NUnit case for the exact PlayMode test selected by the candidate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-sequence-"));
  try {
    const path = join(dir, "tests.xml");
    const writeResult = (name: string, result: string, platform = "PlayMode") => writeFileSync(path,
      `<test-run result="${result}" total="1" passed="${result === "Passed" ? 1 : 0}" failed="${result === "Failed" ? 1 : 0}"><test-suite result="${result}"><properties><property name="platform" value="${platform}"/></properties><test-case fullname="${name}" result="${result}" /></test-suite></test-run>`);
    writeResult(method, "Passed");
    await verifySequenceResults(path, method);
    writeResult(method + "Other", "Passed");
    await expect(verifySequenceResults(path, method)).rejects.toThrow();
    writeResult(method, "Failed");
    await expect(verifySequenceResults(path, method)).rejects.toThrow();
    writeResult(method, "Passed", "EditMode");
    await expect(verifySequenceResults(path, method)).rejects.toThrow();
  } finally { removeTempDir(dir); }
});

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

it("archives the TALUO-46 Editor rewrites while preserving actual catalog changes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-editor-regenerated-"));
  const project = join(dir, "checkout", "Game"), report = join(dir, "run");
  const catalog = "Assets/PSDLayoutTool2Settings/PsdCommonAssetCatalog.asset";
  const es3 = "Assets/Plugins/Easy Save 3/Resources/ES3/ES3Defaults.asset";
  const entry = (key: string, guid: string) => "  - key: " + key + "\n    guid: " + guid + "\n";
  const a = entry("Btn_GreenWide_1_506x128", "first"), b = entry("Btn_GreenWide_1_506x111", "second");
  const yaml = (prefabs: string) => "%YAML 1.1\nMonoBehaviour:\n  prefabs:\n" + prefabs + "  textures:\n  - key: Level\n    guid: third\n";
  const assemblies = "  assemblyNames:\n    - CutsceneEngine\n    - CutsceneEngine.Samples\n    - DOTween.Modules\n";
  const regeneratedAssemblies = assemblies.replace("    - CutsceneEngine.Samples\n", "");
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
    writeFileSync(join(project, catalog), swapped);
    writeFileSync(join(project, es3), regeneratedAssemblies.replace("DOTween.Modules", "Another.Assembly"));
    const archive = join(dir, "unsafe");
    await restoreRegeneratedUnityFiles(project, commit, archive);
    expect(existsSync(archive)).toBe(false);
    expect(readFileSync(join(project, catalog), "utf8")).toBe(swapped);
    expect(git("status", "--short")).toContain("ES3Defaults.asset");
  } finally { removeTempDir(dir); }
});

it.each([false, true])("archives a failed PlayMode run before the shared checkout is reused (completed checks: %s)", async (complete) => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-failed-output-"));
  const project = join(dir, "checkout"), report = join(dir, "run");
  const git = (...args: string[]) => execFileSync("git", ["-C", project, ...args], { encoding: "utf8", windowsHide: true }).trim();
  const encode = vi.spyOn(sequence, "encodeSequence").mockImplementation(async (output) => {
    writeFileSync(join(output, "runtime.mp4"), "diagnostic video fixture");
  });
  const editor = vi.spyOn(sequence, "runSequenceEditor").mockImplementation(async (_dir, _spec, _test, started) => {
    await started(process.pid);
    writeFileSync(join(project, "Generated.csproj"), "generated");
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
    git("add", "--", ".gitignore");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", "baseline");
    writeFileSync(join(report, "launch.json"), JSON.stringify({ cwd: project, commit: git("rev-parse", "HEAD"), method: "UnityTests.PlayMode." + method }));
    await runUnityReviewProcess(report);
    expect(JSON.parse(readFileSync(join(report, "status.json"), "utf8"))).toEqual({ state: "failed", message: "Unity 测试退出码为 2",
      ...(complete && { video: true }), timings: { editorMs: expect.any(Number) } });
    expect(encode).toHaveBeenCalledTimes(complete ? 1 : 0);
    expect(existsSync(join(report, "runtime.mp4"))).toBe(complete);
    expect(git("status", "--porcelain", "--ignored=matching")).toBe("");
    expect(readFileSync(join(report, "editor-generated", "Generated.csproj"), "utf8")).toBe("generated");
    expect(readFileSync(join(report, "editor-generated", "LogData", "2026_12_02-20_40_32.log"), "utf8")).toBe("compiler error");
  } finally {
    encode.mockRestore();
    editor.mockRestore();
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
    writeFileSync(join(report, "launch.json"), JSON.stringify({ cwd: project, commit: git("rev-parse", "HEAD"), method: "UnityTests.PlayMode." + method }));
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
