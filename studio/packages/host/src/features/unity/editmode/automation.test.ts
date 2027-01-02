import { withFileRefs } from "@amo-studio/protocol";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import { resumeInjection, stagingFile, planInjection, verifyDestination, installCommands } from "./injection.js";
import { discoverTests, checkChanges } from "./discovery.js";
import { testTreeSnapshot } from "../../checkout/snapshot.js";
import { taskProjects, unitySnapshotInputs } from "../project.js";
import { compilePath, compileTime, evidencePath, inputReader, observedRun, publishInputs, revokeInputs } from "./exchange.js";
import { editModeCommands } from "./unity-editmode.js";
import { importCommands } from "./prepare.js";
import { freezeSamples } from "../../verification/samples.js";

// Marker files stand in for projects. No Editor, packages or project checkout are created.
let root: string, project: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-verification-"));
  for (const key of ["TMP", "TEMP", "TMPDIR"]) vi.stubEnv(key, root);
  project = join(root, "one", "nested");
  if (process.platform === "win32") project = project.toLowerCase();
  mkdirSync(join(project, "Assets", "Code"), { recursive: true });
});
afterEach(() => { vi.unstubAllEnvs(); removeTempDir(root); });

function marker(dir: string) {
  for (const name of ["Packages", "ProjectSettings"]) mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, "ProjectSettings/ProjectVersion.txt"), "fixture");
  writeFileSync(join(dir, "Packages/manifest.json"), '{"dependencies":{"com.unity.test-framework":"fixture"}}');
}

it("selects an accessible test assembly for the target and offers a separate Editor definition only if needed", () => {
  marker(project);
  marker(join(root, "other"));
  const file = "one/nested/Assets/Code/Panel.cs";
  writeFileSync(join(root, file), "");
  expect(taskProjects(root, {title:"Check " + file})).toEqual([]);
  const roots = taskProjects(root, { title: "Check", firstMessage:withFileRefs("请核对",[file]) });
  expect(roots.map(p => p.toLowerCase())).toEqual([project.toLowerCase()]);
  expect(discoverTests(root, file)).toMatchObject({ kind: "inspect" });
  writeFileSync(join(project, "Assets/Code/Client.asmdef"), '{"name":"Client"}');
  const defs = { references: ["Client"], optionalUnityReferences: ["TestAssemblies"], includePlatforms: ["Editor"] };
  const fixture = (name: string, def: object) => {
    const dir = join(project, "Assets", name);
    mkdirSync(dir);
    writeFileSync(join(dir, name + ".asmdef"), JSON.stringify({ name, ...defs, ...def }));
  };
  fixture("Runtime", { includePlatforms: [] });
  fixture("Other", { references: ["OtherModule"] });
  expect(discoverTests(root, file)).toMatchObject({ kind: "create", definition: { ...defs, autoReferenced: false } });
  expect(existsSync(join(project, "Assets/Client.EditModeTests"))).toBe(false);
  fixture("CustomQA", {});
  writeFileSync(join(project, "Assets/CustomQA/Panel.cs"), "void BindTwice() {}");
  expect(discoverTests(root, file, "Check.BindTwice")).toMatchObject({ kind: "reuse", selected: { directory: "Assets/CustomQA", matches: ["Panel.cs"] } });
  expect(() => discoverTests(root, "../outside.cs")).toThrow();
  expect(() => checkChanges(project, [{ path: "Packages/manifest.json", before: null, after: "" }], "before")).toThrow();
  expect(() => checkChanges(project, [{ path: "Assets/Code/Panel.cs", before: null, after: "" }], "before")).toThrow();
});

function invoke(script: string) {
  const simulated = script.replaceAll("unity @target", "Invoke-FakePipeline @target");
  expect(simulated).not.toMatch(/\bunity @target|--mode playmode|test cancel|SaveScene/i);
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", simulated],
    { windowsHide: true, stdio: "pipe", encoding: "utf8", timeout: 20000 });
}

it.runIf(process.platform === "win32")("executes the C# reader and real recipe with fake serialization and CLI, observes two independent fields once", () => {
  const method = "Panel.BindTwice", runId = randomUUID();
  const plan = freezeSamples([{ input: "1", expected: "small:1" }, { input: "2", expected: "large:2" }]);
  publishInputs(project, runId, method, plan);
  const cli = evidencePath(project, runId);
  const recipe = editModeCommands(project, method, undefined, runId, cli).powershell;
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.Web.Extensions -TypeDefinition @'
#define UNITY_EDITOR
#define UNITY_INCLUDE_TESTS
#pragma warning disable 0649
namespace UnityEngine {
  public class Application { public static string dataPath; }
  public class JsonUtility {
    public static T FromJson<T>(string data) { return new System.Web.Script.Serialization.JavaScriptSerializer().Deserialize<T>(data); }
    public static string ToJson(object o) { return new System.Web.Script.Serialization.JavaScriptSerializer().Serialize(o); }
  }
}
public class Fixture {
  ${inputReader}
  public static void Test(string path) {
    UnityEngine.Application.dataPath = System.IO.Path.Combine(path, "Assets");
    AmoData.Run("Panel.BindTwice", item => (item.input == "1" ? "small:" : "large:") + item.input);
  }
}
'@
function Invoke-FakePipeline {
  $global:LASTEXITCODE = 0
  if ($args[3] -eq 'editor') {
    'projectPath: ' + $args[2]
    'playMode: stopped'
    'status: ready'
    'compiling: false'
  } elseif ($args[4] -eq 'run') {
    [Fixture]::Test($args[2])
    'status: running'
  } else {
    'status: completed'
    'summary: {"total":1,"passed":1,"failed":0}'
    'results: [{"fullName":"Panel.BindTwice","status":"Passed","duration":0.5}]'
  }
}
${recipe}`;
  expect(invoke(script)).toContain(runId);
  expect(observedRun(project, runId, method, plan)).toMatchObject({ caseMs: 500, samples: [
    { input: "1", expected: "small:1", display: "small:1" },
    { input: "2", expected: "large:2", display: "large:2" },
  ] });
  revokeInputs(project, runId);
  expect(() => observedRun(project, runId, method, plan)).toThrow();
}, 25000);

it.runIf(process.platform === "win32")("requires a fresh compile confirmation and tolerates one transient reload disconnect", () => {
  const attempt = randomUUID(), receipt = compilePath(project, attempt);
  const path = "Assets/Code/Panel.cs";
  writeFileSync(join(project, path), "fixture");
  const after = createHash("sha256").update(readFileSync(join(project, path))).digest("hex");
  const compile = importCommands(project, attempt, receipt, [{path, after}]).replace("$watch = [System.Diagnostics.Stopwatch]::StartNew()", "$watch = [pscustomobject]@{Elapsed=@{TotalSeconds=33}; ElapsedMilliseconds=33000}");
  const script = `
function Get-FileHash { throw 'optional Windows PowerShell module not installed' }
function Invoke-FakePipeline {
  $global:LASTEXITCODE = 0
  if ($args[3] -eq 'editor') {
    if ($case -eq 'success' -and !$script:initial) { $script:initial = 1; $global:LASTEXITCODE = 1; return }
    'projectPath: ' + $args[2]
    'playMode: stopped'
    'status: ready'
    'compiling: false'
  } elseif ($args[4] -eq 'recompile') { 'status: compiling' }
  elseif ($case -eq 'failed') { 'failed: true' }
  elseif (!$script:seen) { $script:seen = 1; $global:LASTEXITCODE = 1 }
  else { 'status: completed'; 'failed: false'; 'compilationFailed: false' }
}
foreach ($case in @('failed', 'success')) {
  try {
    ${compile}
  } catch { if ($case -ne 'failed') { throw }; 'blocked' }
}`;
  expect(invoke(script)).toContain("blocked");
  expect(compileTime(project, attempt)).toBe(33000);
  expect(() => compileTime(project, randomUUID())).toThrow();
}, 25000);
it.runIf(process.platform === "win32")("installs the prepared guarded test once without selecting a destination, then discovers and reuses it", () => {
  marker(project);
  const target = "one/nested/Assets/Code/Panel.cs", method = "UI.PanelTests.Open";
  writeFileSync(join(root, target), "");
  writeFileSync(join(project, "Assets/Code/Client.asmdef"), '{"name":"Client"}');
  const staged = stagingFile(project, "owner", method);
  const source = "#if UNITY_EDITOR && UNITY_INCLUDE_TESTS\nnamespace UI { class PanelTests { public void Open() {} } }\n#endif";
  const hash = createHash("sha256").update(source).digest("hex");
  writeFileSync(staged, source);
  const plan = planInjection(root, "owner", target, method, hash);
  verifyDestination(root, plan, method);
  checkChanges(project, plan.files, "before");
  const recipe = `
function Invoke-FakePipeline {
  $global:LASTEXITCODE = 0
  if ($args[3] -eq 'editor') {
    'projectPath: ' + $args[2]
    'playMode: stopped'
    'status: ready'
    'compiling: false'
  } else { 'status: completed' }
}
${installCommands(plan)}`;
  writeFileSync(staged, source + "// changed");
  expect(() => invoke(recipe)).toThrow();
  checkChanges(project, plan.files, "before");
  writeFileSync(staged, source);
  expect(invoke(recipe)).toContain("PanelTests.Open.cs");
  checkChanges(project, plan.files, "after");
  expect(() => invoke(recipe)).toThrow();
  expect(discoverTests(root, target, method)).toMatchObject({ kind: "reuse", selected: { matches: ["PanelTests.Open.cs"] } });
  expect(() => planInjection(root, "owner", target, method, hash)).toThrow();
  expect(readFileSync(join(root, target), "utf8")).toBe("");
}, 25000);
it("reuses only the recorded prefix and accepts importer additions only on generated metadata", () => {
  marker(project);
  const target = "one/nested/Assets/Code/Panel.cs", method = "UI.PanelTests.Recover";
  writeFileSync(join(root, target), "");
  writeFileSync(join(project, "Assets/Code/Client.asmdef"), '{"name":"Client"}');
  const source = "#if UNITY_EDITOR && UNITY_INCLUDE_TESTS\nclass PanelTests { void Recover() {} }\n#endif";
  const hash = createHash("sha256").update(source).digest("hex");
  writeFileSync(stagingFile(project, "owner", method), source);
  const original = planInjection(root, "owner", target, method, hash);
  for (const [index, entry] of original.files.entries()) {
    const resume = resumeInjection(original, hash);
    expect(resume.files.filter(f => f.before)).toHaveLength(index);
    verifyDestination(root, resume, method);
    checkChanges(project, resume.files, "before");
    const file = join(project, entry.path);
    mkdirSync(join(file, ".."), { recursive: true });
    const importer = entry.path.endsWith(".asmdef.meta") ? "AssemblyDefinitionImporter" : entry.path.endsWith(".cs.meta") ? "MonoImporter" : "DefaultImporter";
    writeFileSync(file, entry.generatedGuid ? entry.content + importer + ":\n  userData: \n" : entry.content ?? source);
    if (index === 0) expect(() => planInjection(root, "other", target, method, hash)).toThrow();
  }
  checkChanges(project, original.files, "after");
  const first = original.files[0]!;
  const path = join(project, first.path);
  writeFileSync(path, first.content!.replace(first.generatedGuid!, "0".repeat(32)));
  expect(() => resumeInjection(original, hash)).toThrow();
  expect(() => checkChanges(project, original.files, "after")).toThrow();
  writeFileSync(path, first.content!);
  writeFileSync(join(project, original.files.at(-1)!.path), "foreign");
  expect(() => resumeInjection(original, hash)).toThrow();
});

it("requires an explicit rule for equal structured displays before starting", () => {
  const plan = [{ input: "1", expected: '{"a":1,"b":2}' }, { input: "2", expected: '{"b":2,"a":1}' }];
  expect(() => freezeSamples(plan)).toThrow(/sameDisplayReason/);
  expect(freezeSamples(plan, "显示值达到上限")).toHaveLength(2);
});
it("compares declared LFS, hidden, ignored and new files against a real isolated Git index without changing the working checkout", () => {
  // Synthetic Git data only. No remote, worktree add, checkout, LFS process or Editor.
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, windowsHide: true, stdio: "pipe" });
  git("init", "-q");
  for (const [key,value] of [["filter.lfs.process",""], ["filter.lfs.clean",""], ["filter.lfs.required","false"]] as const)
    git("config", "--local", key, value);
  marker(project);
  writeFileSync(join(root, ".gitattributes"), "*.bin filter=lfs\n");
  writeFileSync(join(root, ".gitignore"), "local.txt\n");
  const names = ["Assets/a.bin", "Assets/b.txt", "Assets/c.txt", "Assets/local.txt", "Assets/New.cs"];
  for (const name of names.slice(0,3)) writeFileSync(join(project, name), "before");
  git("add", "--", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false", "-c", "core.hooksPath=.git/no-hooks", "commit", "-qm", "fixture");
  git("update-index", "--assume-unchanged", "one/nested/Assets/b.txt");
  const snapshot = (allowed: string[]) => testTreeSnapshot(project, unitySnapshotInputs, allowed)?.version;
  const before = snapshot(names);
  const full = snapshot([]);
  expect(before).toBeTruthy();
  expect(full).toBeTruthy();
  for (const name of names) writeFileSync(join(project, name), "modified data");
  expect(snapshot(names)).toBe(before);
  expect(snapshot([])).not.toBe(full);
  writeFileSync(join(project, "Assets/extra.txt"), "unexpected");
  expect(snapshot(names)).not.toBe(before);
}, 60000);
