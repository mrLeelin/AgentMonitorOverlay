import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it } from "vitest";
import { previewVerification } from "./unity-input.js";

const plan = { action: "plan", method: "Game.Tests.Open", additionalTests: ["Game.Tests.Reset"] };

it("keeps personal business versions separate from exact external C# test names and formal orders", () => {
  const testSource = { file: "UnityTests/EditMode/BoardTests.cs", assemblyReferences: ["Game.Hotfix"] };
  const input = { action: "plan", testSource, method: "UnityTests.EditMode.BoardTests.Open",
    additionalTests: ["UnityTests.EditMode.BoardTests.Reopen"] };
  const preview = (data: object) => previewVerification(data, "original", true, "background");
  expect(preview(input)).toMatchObject({ blocked: [], shared: { plannedLaunches: 1, tests: [input.method, ...input.additionalTests],
    startFields: { mode: "editmode", method: input.method, testSource, additionalTests: input.additionalTests } } });
  expect(preview({ action: "plan", checks: ["compile"], businessSource: "head" })).toMatchObject({
    blocked: [], shared: { startFields: { mode: "compile", businessSource: "head" } } });
  expect(previewVerification(input, "original", false, "foreground").shared?.plannedLaunches).toBe(0);
  expect(() => previewVerification(input, "order")).toThrow(/团队/);
  expect(() => previewVerification({ ...plan, businessSource: "head" }, "order")).toThrow(/团队/);
  expect(() => preview({ ...input, businessSource: "head", snapshotPaths: ["Assets/File.cs"] })).toThrow(/HEAD/);
  expect(() => preview({ ...input, checks: ["visual"] })).toThrow(/EditMode/);
  expect(() => preview({ ...input, editModeFile: "Assets/Example.cs" })).toThrow(/EditMode/);
  expect(() => preview({ ...input, method: "UnityTests.PlayMode.BoardTests.Open" })).toThrow(/混用/);
  for (const file of ["C:/Game.cs", "UnityTests/EditMode/../File.cs", "UnityTests/EditMode/Test.dll", "Assets/Test.cs",
    "UnityTests/EditMode/aux.cs", "UnityTests/EditMode/.git/hidden.cs", "UnityTests/EditMode/test.cs:extra.cs"]) {
    expect(() => preview({ ...input, testSource: { file } })).toThrow();
  }
  for (const assemblyReferences of [["../Library/Example.dll"], ["System.dll"], ["A", "a"], ["-unsafe+"], [""]])
    expect(() => preview({ ...input, testSource: { ...testSource, assemblyReferences } })).toThrow();
});

it("keeps only the requested snapshot paths and the matching primary source in personal plans", () => {
  const snapshotPaths = ["Game/Assets/Panel.cs", "Game/Assets/Tests/PanelTests.cs"];
  const request = { action: "plan", checks: ["source", "editmode"], snapshotPaths };
  const incomplete = previewVerification(request, "worktree", true, "background");
  expect(incomplete).toMatchObject({ previewOnly: true, launches: 0, shared: {
    plannedLaunches: 0, sourcePreflight: "undeclared", startFields: { mode: "editmode", snapshotPaths },
  } });
  expect(incomplete.blocked).toEqual([expect.stringContaining("EditMode")]);
  const edit = { ...request, method: "Game.Tests.Open", editModeFile: snapshotPaths[1] };
  expect(previewVerification(edit, "worktree", true, "background")).toMatchObject({
    launches: 0, blocked: [], shared: { plannedLaunches: 1, sourcePreflight: "pending",
      startFields: { snapshotPaths, method: "UnityTests.EditMode.Game.Tests.Open", editModeFile: snapshotPaths[1] } },
  });
  const foreground = previewVerification(edit, "original", true, "foreground");
  expect(foreground).not.toHaveProperty("foreground");
  expect(foreground.shared?.plannedLaunches).toBe(0);
  expect(foreground.blocked.join("")).toContain("本机用户");
  const play = { ...plan, snapshotPaths, playModeFile: snapshotPaths[1] };
  expect(previewVerification(play, "worktree", true, "background").shared).toMatchObject({ startFields: {
    snapshotPaths, playModeFile: snapshotPaths[1], method: "UnityTests.PlayMode.Game.Tests.Open",
  } });
  expect(() => previewVerification({ ...edit, playModeFile: snapshotPaths[1] }, "worktree", true, "background")).toThrow(/PlayMode/);
  expect(() => previewVerification({ ...plan, snapshotPaths }, "order")).toThrow(/团队/);
  expect(() => previewVerification({ ...plan, editModeFile: snapshotPaths[1] }, "order")).toThrow(/团队/);
});

it("keeps selected foreground and background methods in separate runners and normalizes only matching prefixes", () => {
  const edit = { ...plan, checks: ["editmode"], method: "UnityTests.EditMode.Game.Tests.Open" };
  expect(previewVerification(edit, "original", false, "foreground")).toMatchObject({
    foreground: { tool: "unity_editor_slot", methods: ["Game.Tests.Open", "Game.Tests.Reset"] }, blocked: [], launches: 0,
  });
  expect(previewVerification({ action: "plan", checks: ["compile"] }, "original", false, "foreground")).toMatchObject({
    foreground: { tool: "unity_editor_slot", purpose: "compile" }, launches: 0,
  });
  const isolated = previewVerification(edit, "worktree", false, "background");
  expect(isolated).toMatchObject({ launches: 0, shared: { mode: "editmode", startFields: { method: edit.method }, plannedLaunches: 1 }, blocked: [] });
  expect(isolated).not.toHaveProperty("foreground");
  const visual = previewVerification({ ...plan, checks: ["visual"] }, "original", false, "foreground");
  expect(visual.shared?.plannedLaunches).toBe(0);
  expect(visual.blocked.join("")).toContain("本机用户");
  expect(() => previewVerification({ ...edit, method: "UnityTests.PlayMode.Game.Tests.Open" }, "original", false, "foreground")).toThrow(/混用/);
  expect(() => previewVerification({ ...edit, additionalTests: [edit.method] }, "worktree", false, "background")).toThrow(/重复/);
});

it("keeps declared personal source paths in the plan without attaching them to compile or formal orders", () => {
  const playModeFile = "Game/Assets/Tests/Open.cs";
  expect(previewVerification({ ...plan, playModeFile }, "worktree")).toMatchObject({ launches: 0, shared: { startFields: { playModeFile } } });
  expect(previewVerification({ ...plan, playModeFile }, "original", true).shared).not.toHaveProperty("startFields");
  expect(() => previewVerification({ action: "plan", checks: ["compile"], playModeFile }, "worktree")).toThrow(/PlayMode/);
  expect(() => previewVerification({ ...plan, playModeFile }, "order")).toThrow(/团队/);
});

it("routes the same independent batch to one local test or a full order with no launch at planning time", () => {
  expect(previewVerification(plan, "worktree")).toMatchObject({ launches: 0, shared: { plannedLaunches: 1,
    startFields: { mode: "test", method: "UnityTests.PlayMode.Game.Tests.Open", additionalTests: plan.additionalTests } } });
  expect(previewVerification({ ...plan, checks: ["compile", "visual"] }, "original").shared?.mode).toBe("visual");
  expect(previewVerification({ ...plan, checks: ["source"] }, "order")).toMatchObject({ launches: 0,
    shared: { mode: "visual", plannedLaunches: 1, submissionFields: { unityPlayModeTest: plan.method, unityAdditionalTests: plan.additionalTests } } });
  expect(previewVerification({ action: "plan", checks: ["editmode"] }, "original", true)).toMatchObject({ editMode: expect.any(String), blocked: [] });
  expect(previewVerification({ action: "plan", checks: ["compile"] }, "worktree").shared?.mode).toBe("compile");
  expect(previewVerification({ action: "plan", checks: ["source"] }, "worktree").shared).toBeUndefined();
});

it("does not replace a missing entry or dirty working copy with a different version", () => {
  expect(previewVerification(plan, "original", true).shared).not.toHaveProperty("startFields");
  expect(previewVerification({ action: "plan", checks: ["editmode"] }, "worktree").blocked).toHaveLength(1);
  expect(previewVerification({ action: "plan" }, "order").shared?.plannedLaunches).toBe(0);
  expect(() => previewVerification({ ...plan, additionalTests: [plan.method] }, "order")).toThrow(/重复/);
  expect(() => previewVerification({ ...plan, seconds: 20 }, "original")).toThrow();
  expect(() => previewVerification({ ...plan, logic: { sources: ["../A.cs"], cases: [{ method: "A.F", args: [], expected: false }] } }, "order")).toThrow();
});

it.skipIf(process.platform !== "win32")("runs independent C# cases in one external process without touching the sources, and rejects false passes", () => {
  const cwd = mkdtempSync(join(tmpdir(), "amo-check-logic-"));
  const cs = "public static class Calc { public static int Twice(int x) { return x*2; } public static string Echo(string value) { return value; } public static bool Flag() { return false; } }";
  const cases = [{ method: "Calc.Twice", args: [3], expected: 6 }, { method: "Calc.Twice", args: [-7], expected: -14 },
    { method: "Calc.Echo", args: ["a' $b\n@'"], expected: "a' $b\n@'" }, { method: "Calc.Flag", args: [], expected: false }];
  function invoke(rows: unknown[], target: "order" | "worktree") {
    const result = previewVerification({ action: "plan", logic: { sources: ["Calc.cs"], cases: rows } }, target);
    const script = result.logic!.powershell;
    expect(script).not.toContain("Unity.exe");
    return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
      { encoding: "utf8", cwd, timeout: 10000, windowsHide: true, stdio: "pipe" });
  }
  try {
    writeFileSync(join(cwd, "Calc.cs"), cs);
    for (const target of ["order", "worktree"] as const) {
      const result = JSON.parse(invoke(cases, target));
      expect(result).toMatchObject({ passed: true, unity: false, kind: "dotnet-precheck", sources: { "Calc.cs": expect.stringMatching(/^[A-F0-9]{64}$/) } });
      expect(result.results.map((row: { actual: unknown }) => row.actual)).toEqual([6, -14, "a' $b\n@'", false]);
    }
    expect(() => invoke([{ ...cases[0], expected: "6" }], "order")).toThrow();
    expect(() => invoke([{ ...cases[0], method: "Calc.Missing" }], "worktree")).toThrow();
    expect(readFileSync(join(cwd, "Calc.cs"), "utf8")).toBe(cs);
    expect(readdirSync(cwd)).toEqual(["Calc.cs"]);
  } finally { removeTempDir(cwd); }
}, 30000);
