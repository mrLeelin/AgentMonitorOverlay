import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { eligibleChanges, transitionAssets } from "./resident-transition.js";
import { editModeLayout, editModeProjection } from "./external-editmode.js";

let cwd: string;
const guid = "abcdef0123456789".repeat(2);
const nonce = "attempt";
const scriptPath = "Assets/Tests/Test.cs";
const prefabPath = "Assets/Widget.prefab";
const packageRoot = "Packages/com.example.tests";
const packageScript = packageRoot + "/Tests/PlayMode/Render.cs";
const packageDefinition = packageRoot + "/Tests/Render.asmdef";
const metadata = "fileFormatVersion: 2\nguid: " + guid + "\n";

beforeEach(() => {
  cwd = mkdtempSync(join(realpathSync(tmpdir()), "amo-transition-"));
  mkdirSync(join(cwd, "Assets/Tests"), { recursive: true });
  for (const path of [scriptPath, prefabPath]) {
    writeFileSync(join(cwd, path), "v1");
    writeFileSync(join(cwd, path + ".meta"), metadata);
  }
});
afterEach(() => removeTempDir(cwd));

it.each(["clean", "already-loaded", "wrong-assembly", "still-loaded"])("verifies projected NUnit assembly presence across both reloads: %s", async fault => {
  const file = "UnityTests/EditMode/Entry.cs";
  const layout = editModeLayout("", file);
  const generated = editModeProjection("", { file, assemblyReferences: [] }, Buffer.from("class Entry {}"));
  const ctx = { pid: 1234, project: cwd, generation: "gen", version: "6000.3.6f1" };
  let installed = false;
  const send = vi.fn(async (script: string) => {
    if (script.includes("StartAssetEditing")) return "frozen";
    if (script.includes("StopAssetEditing")) {
      expect(script).toContain("AssetDatabase.Refresh");
      expect(script).not.toContain("new [] {  }");
      return "importing";
    }
    if (script.includes('return "absent"')) {
      expect(script).toContain("GetAssemblies()");
      return fault === (installed ? "still-loaded" : "already-loaded") ? "loaded" : "absent";
    }
    const path = layout.projectedFile;
    return [{ path, hash: generated.frozen.sha256, guid: /guid: (\w+)/.exec(generated.files.get(path + ".meta")!.toString())![1],
      dependency: "d".repeat(32), loaded: "11111111-3429-4439-a8de-4144d33b0258", assembly: fault === "wrong-assembly" ? "Other" : layout.assembly }];
  });
  const sync = vi.fn(async () => {
    if (installed) return;
    mkdirSync(join(cwd, layout.folder));
    for (const [name, data] of generated.files) writeFileSync(join(cwd, name), data);
    installed = true;
  });
  const move = (remove: boolean) => transitionAssets(cwd, ctx, [layout.projectedFile], nonce, send, sync, async () => {}, { ...layout, remove });
  if (fault === "already-loaded" || fault === "wrong-assembly") {
    await expect(move(false)).rejects.toThrow(/独立测试/);
    expect(sync).toHaveBeenCalledTimes(fault === "already-loaded" ? 0 : 1);
    return;
  }
  await move(false);
  if (fault === "still-loaded") await expect(move(true)).rejects.toThrow(/移除/);
  else await move(true);
  expect(sync).toHaveBeenCalledTimes(2);
});

function fixture(paths: string[], reject?: "freeze" | "reply-lost" | "disk" | "mvid" | "attachment" | "assembly" | "dependency" | "metadata" | "no-op" | "sync" | "reload" | "foreignPackage" | "definition") {
  const phases: string[] = [];
  let before = true;
  const send = vi.fn(async (script: string) => {
    if (script.includes("StartAssetEditing")) { phases.push("freeze"); return reject === "freeze" ? "dirty" : "frozen"; }
    if (script.includes("StopAssetEditing")) {
      phases.push("import");
      if (reject === "reply-lost") throw new Error("Pipeline listener restarted");
      return "importing";
    }
    phases.push(before ? "before" : "after");
    return paths.filter(path => script.includes(Buffer.from(path).toString("base64"))).map(path => {
      const bytes = readFileSync(join(cwd, path));
      const value = before || reject === "mvid" ? "1" : "2";
      const loaded = path.endsWith(".cs") ? value.repeat(8) + "-3429-4439-a8de-4144d33b0258" : value.repeat(64);
      return { path, hash: createHash("sha256").update(bytes).digest("hex"), guid: !before && reject === "attachment" ? "e".repeat(32) : guid,
        dependency: (before || reject === "dependency" ? "c" : "d").repeat(32), loaded,
        ...(path === packageScript && { resolvedPath: join(cwd, reject === "foreignPackage" ? "Library/PackageCache/com.example.tests" : packageRoot),
          definition: !before && reject === "definition" ? "Assets/Other.asmdef" : packageDefinition }),
        assembly: path === prefabPath ? "" : !before && reject === "assembly" ? "Changed" : "User.Tests" };
    });
  });
  const sync = vi.fn(async () => {
    phases.push("sync");
    if (reject === "sync") throw new Error("incomplete");
    if (reject === "no-op") return;
    for (const path of paths) {
      writeFileSync(join(cwd, path), "v2");
      if (reject === "metadata") writeFileSync(join(cwd, path + ".meta"), metadata + "order: 0\n");
    }
  });
  const wait = vi.fn(async () => {
    phases.push("reload");
    before = false;
    if (reject === "reload") throw new Error("stale");
  });
  const ctx = { pid: 1234, project: cwd, generation: "gen", version: "6000.3.6f1" };
  return { phases, send, sync, run: () => transitionAssets(cwd, ctx, paths, nonce, send, sync, wait) };
}

it("rejects out-of-scope files, aliases, duplicates and oversized batches", () => {
  for (const paths of [[], ["../x.cs"], ["Assets/sub/../y.cs"], ["Assets/a\\b.cs"], ["Assets/.x.cs"], ["Assets/a.cs.meta"],
    ["Assets/sub:/x.cs"], ["Assets/S.cs", "Assets/s.cs"], ["Packages/a.cs"], [packageRoot + "/Runtime/App.cs"], [packageRoot + "/Tests/Widget.prefab"],
    ["Packages/com.example@1.0/Tests/Test.cs"], [packageScript, scriptPath], [packageScript, packageRoot + "/Tests/Another.cs"],
    [packageRoot + "/Tests/../Runtime/Other.cs"], Array.from({ length: 33 }, (_, i) => "Assets/" + i + ".cs")])
    expect(eligibleChanges(paths)).toBe(false);
  expect(eligibleChanges(["Assets/测试/奖励.prefab", "Assets/A B.cs"])).toBe(true);
});

it("budgets 32 business scripts independently of a single owned projection", () => {
  const projection = { ...editModeLayout("", "UnityTests/EditMode/Entry.cs"), remove: false };
  const paths = Array.from({ length: 32 }, (_, i) => "Assets/Tests/Ref" + i + ".cs");
  expect(eligibleChanges(paths)).toBe(true);
  expect(eligibleChanges([...paths, projection.projectedFile])).toBe(false);
  expect(eligibleChanges([...paths, projection.projectedFile], projection)).toBe(true);
  expect(eligibleChanges([...paths, scriptPath, projection.projectedFile], projection)).toBe(false);
  expect(eligibleChanges([...paths.slice(0, 8), prefabPath])).toBe(false);
  expect(eligibleChanges([...paths.slice(0, 7), prefabPath])).toBe(true);
  expect(eligibleChanges(["Assets/" + "x".repeat(211) + ".cs"])).toBe(false);
});

it.each([9, 10, 32])("verifies all %i scripts in bounded replies with a single sync and reload", async count => {
  const paths = Array.from({ length: count }, (_, i) => "Assets/Tests/脚本" + i + ".cs");
  for (const path of paths) {
    writeFileSync(join(cwd, path), "v1");
    writeFileSync(join(cwd, path + ".meta"), metadata);
  }
  const { phases, run, sync, send } = fixture(paths);
  await run();
  expect(sync).toHaveBeenCalledOnce();
  expect(phases.filter(p => p === "reload")).toHaveLength(1);
  expect(phases.filter(p => p === "before")).toHaveLength(Math.ceil(count / 8));
  expect(phases.filter(p => p === "after")).toHaveLength(Math.ceil(count / 8));
  expect(send.mock.calls.find(([s]) => s.includes("StopAssetEditing"))![0]).toContain(Buffer.from(paths.join("\n")).toString("base64"));
});

it("requires an embedded package and the same resolved test assembly before and after the reload", async () => {
  mkdirSync(join(cwd, packageRoot, "Tests/PlayMode"), { recursive: true });
  writeFileSync(join(cwd, packageScript), "v1");
  writeFileSync(join(cwd, packageScript + ".meta"), metadata);
  const define = (name: string) => writeFileSync(join(cwd, packageDefinition), JSON.stringify({ name, optionalUnityReferences: ["TestAssemblies"] }));
  define("Other.Tests");
  const mismatch = fixture([packageScript]);
  await expect(mismatch.run()).rejects.toThrow(/冻结版本/);
  expect(mismatch.sync).not.toHaveBeenCalled();
  define("User.Tests");
  const foreign = fixture([packageScript], "foreignPackage");
  await expect(foreign.run()).rejects.toThrow(/冻结版本/);
  expect(foreign.sync).not.toHaveBeenCalled();
  const f = fixture([packageScript]);
  await f.run();
  expect(f.phases).toEqual(["before", "freeze", "sync", "import", "reload", "after"]);
  for (const index of [0, 3]) {
    const command = f.send.mock.calls[index]![0];
    expect(command).toContain("PackageInfo.FindForAssetPath(path)");
    expect(command).toContain("PackageSource.Embedded");
    expect(command).toContain("GetAssemblyDefinitionFilePathFromScriptPath");
  }
  for (const issue of ["definition", "mvid", "assembly", "dependency"] as const) {
    writeFileSync(join(cwd, packageScript), "v1");
    const failed = fixture([packageScript], issue);
    await expect(failed.run()).rejects.toThrow();
    expect(failed.sync).toHaveBeenCalledOnce();
  }
});

it("finishes both the managed module and prefab handshakes before a new Git version is reusable", async () => {
  const f = fixture([scriptPath, prefabPath], "reply-lost");
  await f.run();
  expect(f.phases).toEqual(["before", "freeze", "sync", "import", "reload", "after"]);
  const cmds = f.send.mock.calls.map(([source]) => source);
  expect(cmds[1]).toContain("LockReloadAssemblies");
  expect(cmds[1]).toContain("DisallowAutoRefresh");
  expect(cmds[2]).toContain("AllowAutoRefresh");
  expect(cmds[2]).toContain("UnlockReloadAssemblies");
  expect(cmds[3]).toContain("ModuleVersionId");
  expect(cmds[3]).toContain("GetAssetDependencyHash");
  expect(cmds[3]).toContain("PrefabAssetType.Regular");
});

it.each(["freeze", "mvid", "attachment", "assembly", "dependency", "metadata", "no-op", "sync", "reload"] as const)(
  "never accepts an incomplete transition (%s)", async issue => {
    const f = fixture([scriptPath, prefabPath], issue);
    await expect(f.run()).rejects.toThrow();
    if (issue === "freeze") expect(f.sync).not.toHaveBeenCalled();
    if (issue === "sync") expect(f.phases).not.toContain("import");
  });

it("cannot start a sync without existing metadata for both versions", async () => {
  writeFileSync(join(cwd, scriptPath + ".meta"), "");
  const f = fixture([scriptPath]);
  await expect(f.run()).rejects.toThrow();
  expect(f.send).not.toHaveBeenCalled();
  expect(f.sync).not.toHaveBeenCalled();
});
