import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it, vi } from "vitest";
import * as sequence from "./plane-unity-sequence.js";
import { sequenceTestName, validateSequenceIndex, verifySequenceResults } from "./plane-unity-sequence.js";
import { archiveSequenceEditorOutput } from "./plane-unity-generated.js";
import { readUnityChecks, runUnityReviewProcess } from "./plane-unity-process.js";

const method = "Game.Tests.CoinRollAndAlignment";
const header = "index\tunityFrame\tseconds\tamount\ttext";
const rows = [header, "0\t14\t0.000000\t999900\t999.9K", "1\t18\t0.066667\t1999800\t2M"];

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

it("archives a failed PlayMode run before the shared checkout is reused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-failed-output-"));
  const project = join(dir, "checkout"), report = join(dir, "run");
  const git = (...args: string[]) => execFileSync("git", ["-C", project, ...args], { encoding: "utf8", windowsHide: true }).trim();
  const editor = vi.spyOn(sequence, "runSequenceEditor").mockImplementation(async (_dir, _spec, _test, started) => {
    await started(process.pid);
    writeFileSync(join(project, "Generated.csproj"), "generated");
    mkdirSync(join(project, "LogData"));
    writeFileSync(join(project, "LogData", "2026_12_02-20_40_32.log"), "compiler error");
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
    expect(JSON.parse(readFileSync(join(report, "status.json"), "utf8"))).toMatchObject({ state: "failed", message: "Unity 测试退出码为 2" });
    expect(git("status", "--porcelain", "--ignored=matching")).toBe("");
    expect(readFileSync(join(report, "editor-generated", "Generated.csproj"), "utf8")).toBe("generated");
    expect(readFileSync(join(report, "editor-generated", "LogData", "2026_12_02-20_40_32.log"), "utf8")).toBe("compiler error");
  } finally {
    editor.mockRestore();
    removeTempDir(dir);
  }
});
