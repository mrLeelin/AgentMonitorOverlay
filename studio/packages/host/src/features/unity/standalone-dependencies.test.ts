import { expect, it } from "vitest";
import { checkJsonDependency, importsJson, missingJsonReference } from "./standalone-dependencies.js";
import type { FrozenInputs } from "./offline-precheck-git.js";
import type { UnityReviewRun } from "./shared-review.js";
import { editModeProjection } from "./external-editmode.js";

it("distinguishes unconditional imports from comments, strings, aliases and conditional code", () => {
  for (const code of ["using Newtonsoft.Json;", "using Newtonsoft.Json.Linq;", "global using J = global::Newtonsoft.Json;",
    "using static Newtonsoft.Json.JsonConvert;", "using System; using Newtonsoft.Json;", "class X { global::Newtonsoft.Json.Linq.JObject value; }"])
    expect(importsJson(code), code).toBe(true);
  for (const code of ["// using Newtonsoft.Json;", "/* using Newtonsoft.Json; */", 'string s = "using Newtonsoft.Json;";',
    "using Newtonsoft.JsonPlus;", "using Newtonsoft = Local;\nusing Newtonsoft.Json;", "#if EDITOR\nusing Newtonsoft.Json;\n#endif",
    "namespace Newtonsoft.Json {}\nusing Newtonsoft.Json;", "using UnityEngine;"])
    expect(importsJson(code), code).toBe(false);
});

function previous(): UnityReviewRun {
  const testSource = editModeProjection("Game", { file: "UnityTests/EditMode/Haptics.cs", assemblyReferences: ["Game.Runtime"] },
    Buffer.from("using Newtonsoft.Json;")).frozen;
  const commit = "a".repeat(40);
  return { id: "old", key: "project", taskId: "task", jobId: "job", path: "source", resultId: "result", item: "fixture", commit,
    state: "failed", mode: "editmode", editor: "Unity.exe", seconds: 30, started: 1, buildTarget: "android", unityTestSource: testSource.projectedFile,
    snapshot: { ephemeral: true, source: "working-tree-snapshot", taskId: "task", sessionId: "session", snapshotId: "old",
      commit, head: "b".repeat(40), tree: "c".repeat(40), worktree: "source", directory: "Game", digest: "digest", changedPaths: ["Game/Assets/Panel.cs"], testSource },
    report: { pid: 10, nunit: "unverified" },
    message: "Unity 脚本编译失败：\nL1240: " + testSource.projectedFile.slice(5).replaceAll("/", "\\") +
      "(12,7): error CS0246: The type or namespace name 'Newtonsoft' could not be found (are you missing a using directive or an assembly reference?)" };
}

it("matches an actual standalone compiler diagnostic only within the same frozen dependency context", () => {
  const old = previous(), current = previous();
  expect(missingJsonReference([old], current)).toBe(true);
  expect(missingJsonReference([{ ...old, message: old.message!.replaceAll("\\", "/") }], current)).toBe(true);
  for (const item of [{ ...old, key: "another" }, { ...old, editor: "unknown" }, { ...old, buildTarget: "ios" as const },
    { ...old, started: undefined }, { ...old, report: undefined }, { ...old, message: old.message!.replace("Tests.cs", "Wrong.cs") },
    { ...old, snapshot: { ...old.snapshot!, head: "d".repeat(40) } }, { ...old, snapshot: { ...old.snapshot!, changedPaths: ["Game/Packages/manifest.json"] } }])
    expect(missingJsonReference([item], current)).toBe(false);
  expect(missingJsonReference([old, { ...old, state: "ready", report: { pid: 11, nunit: "passed" } }], current)).toBe(false);
  current.snapshot!.testSource!.assemblyReferences!.push("Game.Serialization");
  expect(missingJsonReference([old], current)).toBe(false);
});

it("does not block a changed provider, incomplete evidence, or an unresolved binary dependency", async () => {
  const code = "using Newtonsoft.Json;", source = previous().snapshot!.testSource!;
  const fixture = (content: string, dll = false) => ({
    prefix: "Game/",
    changed: async () => ["Game/Assets/Panel.cs"],
    projectFiles: async () => ["Game/Assets/Panel.cs", ...(dll ? ["Game/Assets/Plugin.dll"] : [])],
    entries: async (paths: string[]) => new Map(paths.map(p => [p, "blob"])),
    blobs: async (entries: Map<string, string>) => new Map([...entries.keys()].map(p => [p, p.endsWith(".json") ? '{"dependencies":{}}' : content])),
  }) as unknown as FrozenInputs;
  for (const content of ["namespace /* external */ Newtonsoft.Json {}", "version https://git-lfs.github.com/spec/v1"]) {
    for (const seen of [true, false])
      await expect(checkJsonDependency(fixture(content), source, code, () => seen)).resolves.toContain("尚未确认");
  }
  await expect(checkJsonDependency(fixture("", true), source, code, () => false)).resolves.toContain("尚未确认");
  await expect(checkJsonDependency(fixture(""), source, code, () => { throw new Error("unknown"); })).resolves.toContain("尚未确认");
  await expect(checkJsonDependency(fixture(""), source, "// using Newtonsoft.Json;", () => true)).resolves.toBeUndefined();
});
