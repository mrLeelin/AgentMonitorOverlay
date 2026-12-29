import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import { compileRecipe, observeCompile } from "./resident-compile.js";
import { transitionAssets } from "./resident-transition.js";
import { createHash } from "node:crypto";

it("accepts only the original plugin compile recipe and checked assembly names", () => {
  const spec = { cwd: "", editor: "", commit: "", seconds: 10, runId: "id", automated: true as const, mode: "compile" as const,
    recipe: { kind: "compile" as const, args: ["-batchmode", "-projectPath", "$project", "-logFile", "$log", "-quit"] as const, waitForCompletion: false } };
  const request = { ...spec, recipe: { ...spec.recipe, args: [...spec.recipe.args] } };
  expect(compileRecipe(request)).toBe(true);
  expect(compileRecipe({ ...request, buildTarget: "android" })).toBe(false);
  expect(compileRecipe({ ...request, method: "Other" })).toBe(false);
  expect(compileRecipe({ ...request, noGraphics: true })).toBe(false);
  expect(compileRecipe({ ...request, recipe: { ...request.recipe, args: [...request.recipe.args, "-executeMethod"] } })).toBe(false);
  expect(() => observeCompile("round", [])).toThrow();
  expect(() => observeCompile("round", ["unknown/name"])).toThrow();
});

// Optional local compiler-only check. No Unity process, project, Library or user data.
it.runIf(process.env.AMO_UNITY_ROSLYN_CHECK === "1")("type-checks generated transition commands against the installed Editor assemblies", async () => {
  const data = join(dirname(process.env.AMO_STUDIO_UNITY_EDITOR!), "Data");
  const cwd = mkdtempSync(join(tmpdir(), "amo-compile-api-"));
  const ctx = { pid: 1234, project: cwd, generation: "fixture", version: "6000.3.6f1", buildTarget: "android" as const };
  const commands: string[] = [];
  try {
    mkdirSync(join(cwd, "Assets"));
    const paths = Array.from({ length: 10 }, (_, i) => "Assets/Panel" + i + ".cs");
    let version = "1";
    const write = () => paths.forEach((path, i) => {
      writeFileSync(join(cwd, path), version);
      writeFileSync(join(cwd, path + ".meta"), "guid: " + (i + 1).toString(16).padStart(32, "a"));
    });
    write();
    await transitionAssets(cwd, ctx, paths, "receipt", async code => {
      commands.push(code);
      if (code.includes("StartAssetEditing")) return "frozen";
      if (code.includes("StopAssetEditing")) return "importing";
      if (code.includes('return "compiled"')) return "compiled";
      return paths.flatMap((path, i) => code.includes(Buffer.from(path).toString("base64")) ? [{
        path, guid: (i + 1).toString(16).padStart(32, "a"), hash: createHash("sha256").update(version).digest("hex"),
        assembly: "Assembly-CSharp", dependency: version.repeat(32), loaded: version.repeat(8) + "-1234-4567-89ab-0987654321ab" }] : []);
    }, async () => { version = "2"; write(); }, async () => {}, undefined, true);
    const source = commands.map((code, i) => {
      // The standalone DLLs do not include the project's Test Runner package. The
      // compile commands use none of its types. Resolve the command body with normal CLI imports.
      const body = code.replace(/^using [\w.]+;$/gm, "");
      return "public static object Step" + i + "() {\n" + body + "\n}";
    }).join("\n");
    expect(commands).toHaveLength(7);
    writeFileSync(join(cwd, "Commands.cs"), "using System; using System.Linq; using System.Collections.Generic; using System.IO; using UnityEditor; using UnityEngine; using UnityEngine.SceneManagement;\npublic class Commands {\n" + source + "\n}");
    const dlls = ["UnityEditor.CoreModule", "UnityEngine.CoreModule"].map(n => "-r:" + join(data, "Managed", "UnityEngine", n + ".dll"));
    try {
      execFileSync(join(data, "NetCoreRuntime", "dotnet.exe"), [join(data, "DotNetSdkRoslyn", "csc.dll"), "-nologo", "-target:library",
        "-nostdlib", "-r:" + join(data, "NetStandard", "ref", "2.1.0", "netstandard.dll"), ...dlls, "Commands.cs"], { cwd, windowsHide: true, timeout: 20_000 });
    } catch (e) { throw new Error((e as { stdout?: Buffer }).stdout?.toString() || String(e)); }
  } finally { removeTempDir(cwd); }
}, 30_000);
