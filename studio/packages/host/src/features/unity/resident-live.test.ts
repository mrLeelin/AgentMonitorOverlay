import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, parse, relative } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it } from "vitest";
import { Store } from "../../store/store.js";
import { reviewGit } from "../repository/review-repository.js";
import { capacityWarning, EditorLease } from "./background.js";
import { bindUnityTestPlugin } from "./plugin.test-support.js";
import { queryUnityCapacity } from "./process-metrics.js";
import { builtHost, controlScript, exerciseStopAndResume } from "./resident-lifecycle.test-support.js";
import { runSequenceEditor, verifySequenceResults } from "./shared-sequence.js";
import { UnityVerification } from "./task-review.js";
import { editModeLayout } from "./external-editmode.js";

// Opt in explicitly on a Windows machine with the current CLI, Editor and ffmpeg installed. No env variable
// selects a project. All sources, the Git repository and the Studio database belong solely to this test.
const live = process.platform === "win32" && process.env.AMO_UNITY_RESIDENT_TEST === "1";
const sourceHost = { Store, UnityVerification, reviewGit, EditorLease, capacityWarning, queryUnityCapacity, runSequenceEditor, verifySequenceResults, bindUnityTestPlugin };
const version = "6000.3.6f1";
const prefabPath = "Assets/Widget.prefab", scriptPath = "Assets/Edit/ReadWidget.cs";
const siblingPath = "Assets/Edit/OutsideSnapshot.cs";
const sibling = "public static class OutsideSnapshot { public static int Current() => 42; }";
const edit = 'using NUnit.Framework; using UnityEditor; using UnityEngine; public class SampleTransition {' +
  ' [Test] public void Both() { var prefab = AssetDatabase.LoadAssetAtPath<GameObject>("Assets/Widget.prefab");' +
  ' Assert.AreEqual(42, OutsideSnapshot.Current()); Debug.Log("BASELINE_SCRIPT " + OutsideSnapshot.Current());' +
  ' Assert.IsNotNull(prefab); Assert.AreEqual(1901f, prefab.transform.localPosition.x); Debug.Log("LOADED_ASSET " + prefab.transform.localPosition.x); }' +
  ' [Test] public void Restored() { Both(); } }';
const prefab = `%YAML 1.1
%TAG !u! tag:unity3d.com,2011:
--- !u!1 &123401
GameObject:
  m_ObjectHideFlags: 0
  m_CorrespondingSourceObject: {fileID: 0}
  m_PrefabInstance: {fileID: 0}
  m_PrefabAsset: {fileID: 0}
  serializedVersion: 6
  m_Component:
  - component: {fileID: 123402}
  m_Layer: 0
  m_Name: Widget
  m_TagString: Untagged
  m_Icon: {fileID: 0}
  m_NavMeshLayer: 0
  m_StaticEditorFlags: 0
  m_IsActive: 1
--- !u!4 &123402
Transform:
  m_ObjectHideFlags: 0
  m_CorrespondingSourceObject: {fileID: 0}
  m_PrefabInstance: {fileID: 0}
  m_PrefabAsset: {fileID: 0}
  m_GameObject: {fileID: 123401}
  serializedVersion: 2
  m_LocalRotation: {x: 0, y: 0, z: 0, w: 1}
  m_LocalPosition: {x: 1901, y: 0, z: 0}
  m_LocalScale: {x: 1, y: 1, z: 1}
  m_ConstrainProportionsScale: 0
  m_Children: []
  m_Father: {fileID: 0}
  m_LocalEulerAnglesHint: {x: 0, y: 0, z: 0}
`;
const embedded = "Packages/com.example.amo.tests";
const packageScript = embedded + "/Tests/PlayMode/SampleGraphics.cs";
type Revision = "A" | "B" | "oversize";
const play = (revision?: Revision) => String.raw`using UnityEngine;
using NUnit.Framework;
using System.IO;
using System;
public class SampleGraphics {
    static string earlyRun;
    static readonly string revision = "${revision ?? ""}";
    [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.BeforeSceneLoad)]
    static void BeforeSceneLoad(){ earlyRun=Environment.GetEnvironmentVariable("AMO_UNITY_RUN_ID"); }
    [Test] public void Bootstrap() { Assert.IsTrue(Application.isPlaying); }
    [Test] public void RenderPackage() {
        Debug.Log("PACKAGE_RUN " + revision + " " + earlyRun + " " + typeof(SampleGraphics).Module.ModuleVersionId);
        if (revision=="B") Draw(Color.blue, 20f);
        else Draw(Color.red, -16f);
    }
    [Test] public void A() { Draw(Color.red, -16f); }
    [Test] public void B() { Draw(Color.blue, 20f); }
    [Test] public void RejectColor() { Draw(Color.red, -16f, 0, true, true); }
    [Test] public void Screenshots() { Pair(false); }
    [Test] public void InvalidClock() { Pair(true); }
    static void Pair(bool invalid) {
        var dir = Environment.GetEnvironmentVariable("AMO_UNITY_EVIDENCE_DIR");
        if (invalid) File.WriteAllText(Path.Combine(dir,"frame-index.tsv"),"index\tunityFrame\tseconds\n0\t15\t10.439890\n1\t17\t10.471050\n");
        else File.WriteAllText(Path.Combine(dir,"screenshots.json"),"[\"red\",\"blue\"]");
        Draw(Color.red,-16f,0,false);
        Draw(Color.blue,20f,1,true);
    }
    static void Draw(Color color, float angle, int index=0, bool complete=true, bool reject=false) {
        Assert.IsTrue(Application.isPlaying);
        var dir = Environment.GetEnvironmentVariable("AMO_UNITY_EVIDENCE_DIR");
        var runId = Environment.GetEnvironmentVariable("AMO_UNITY_RUN_ID");
        Assert.AreEqual(Path.GetFileName(dir), runId);
        Assert.AreEqual(runId,earlyRun);
        Assert.IsFalse(string.IsNullOrEmpty(Environment.GetEnvironmentVariable("AMO_UNITY_COMMIT")));
        var cameraObject = new GameObject("SampleCamera");
        var camera = cameraObject.AddComponent<Camera>();
        var cube = GameObject.CreatePrimitive(PrimitiveType.Cube);
        cube.transform.rotation=Quaternion.Euler(20,22,angle);
        cube.transform.localScale = new Vector3(1.5f,.9f,.35f);
        var material = new Material(Shader.Find("Unlit/Color"));
        material.color=color;
        cube.GetComponent<Renderer>().sharedMaterial=material;
        var rt = new RenderTexture(320,180,24);
        var frame = new Texture2D(320,180,TextureFormat.RGB24,false);
        var previous = RenderTexture.active;
        try {
            camera.transform.position = new Vector3(0,0,-2);
            camera.clearFlags=CameraClearFlags.SolidColor;
            camera.backgroundColor=Color.gray;
            camera.targetTexture=rt;
            camera.Render();
            RenderTexture.active=rt;
            frame.ReadPixels(new Rect(0,0,320,180),0,0); frame.Apply();
            var observed=frame.GetPixel(160,90);
            Assert.IsTrue((color==Color.red && observed.r>.8f && observed.b<.2f) || (color==Color.blue && observed.b>.8f && observed.r<.2f));
            Directory.CreateDirectory(Path.Combine(dir,"frames"));
            if (reject) Assert.AreEqual("0000FF",ColorUtility.ToHtmlStringRGB(observed),"AMO_EXPECTED_COLOR_FAILURE");
            File.WriteAllBytes(Path.Combine(dir,"frames","frame-"+index.ToString("D4")+".png"),frame.EncodeToPNG());
            if (!complete) return;
            Debug.Log("AMO_UNITY_RUN_READY");
            var report = "center pixel " + ColorUtility.ToHtmlStringRGB(observed);
            if (revision=="oversize") report=report.PadRight(2399, 'x');
            Debug.Log("AMO_UNITY_CHECK {\"index\":1,\"passed\":true,\"observed\":\""+ report +"\"}");
            if (revision=="B") Debug.Log("AMO_UNITY_CHECK {\"index\":2,\"passed\":true,\"observed\":\"revision B\"}");
            Debug.Log("AMO_UNITY_RUN_COMPLETE");
        } finally {
            RenderTexture.active=previous;
            camera.targetTexture=null;
            UnityEngine.Object.DestroyImmediate(frame);
            UnityEngine.Object.DestroyImmediate(cube);
            UnityEngine.Object.DestroyImmediate(material);
            UnityEngine.Object.DestroyImmediate(cameraObject);
            UnityEngine.Object.DestroyImmediate(rt);
        }
    }
}`;

function writeVersion(project: string, value: "1901" | "1802") {
  writeFileSync(join(project, scriptPath), edit.replace("1901", value));
  writeFileSync(join(project, prefabPath), prefab.replace("1901", value));
}

async function seed(root: string, project: string, editor: string, host: typeof sourceHost, inPackage: boolean) {
  const playDir = inPackage ? embedded + "/Tests/PlayMode" : "Assets/Play";
  for (const child of ["Packages", "ProjectSettings", "Assets/Edit", playDir]) mkdirSync(join(project, child), { recursive: true });
  writeFileSync(join(project, "ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: " + version + "\n");
  writeFileSync(join(project, "Packages/manifest.json"), JSON.stringify({ dependencies: {
    "com.unity.pipeline": "1.1.0", "com.unity.test-framework": "1.6.0", "com.unity.modules.jsonserialize": "1.0.0",
    "com.unity.modules.uielements": "1.0.0", "com.unity.modules.screencapture": "1.0.0",
  } }));
  writeFileSync(join(project, "Assets/Edit/Sample.Edit.asmdef"), JSON.stringify({ name: "Sample.Edit", optionalUnityReferences: ["TestAssemblies"], includePlatforms: ["Editor"] }));
  if (inPackage) writeFileSync(join(project, embedded, "package.json"), JSON.stringify({ name: basename(embedded), version: "1.0.0" }));
  writeFileSync(join(project, playDir, "Sample.Play.asmdef"), JSON.stringify({ name: "Sample.Play", optionalUnityReferences: ["TestAssemblies"],
    ...(inPackage && { autoReferenced: false, defineConstraints: ["UNITY_INCLUDE_TESTS", "UNITY_EDITOR"] }) }));
  writeVersion(project, "1901");
  writeFileSync(join(project, siblingPath), sibling);
  writeFileSync(join(project, "Assets/Edit/SampleControl.cs"), controlScript);
  writeFileSync(join(project, playDir, "SampleGraphics.cs"), play(inPackage ? "A" : undefined));
  writeFileSync(join(project, ".gitignore"), "/Library/\n/Logs/\n/Temp/\n/UserSettings/\n/obj/\n");

  // Generate the default project settings, package lock and GUIDs with Unity itself before freezing baseline A.
  // This is a one-time fixture bootstrap, separate from the Host acceptance requests below.
  const lease = new host.EditorLease(), dir = join(root, "bootstrap");
  mkdirSync(dir);
  let capacity = await host.queryUnityCapacity();
  // Windows can time out the first cold CIM query. Wait past its cache lifetime before retrying.
  if (capacity.commitAvailableBytes === undefined) {
    await new Promise(resolve => setTimeout(resolve, 5100));
    capacity = await host.queryUnityCapacity();
  }
  if (capacity.commitAvailableBytes === undefined || capacity.availableBytes === undefined)
    throw new Error("无法核实可用物理内存或提交额度，已跳过启动真实 Unity。");
  if (capacity.commitAvailableBytes < 5 * 1024 ** 3 || capacity.availableBytes < 8 * 1024 ** 3)
    throw new Error("真实 Unity 样例需要至少 5 GB 可用提交额度和 8 GB 可用物理内存。");
  expect(host.capacityWarning(capacity.availableBytes, capacity.commitAvailableBytes)).toBeUndefined();
  if (!await lease.acquire()) throw new Error(lease.reason ?? "已有后台 Unity 正在运行，不能启动独立样例。");
  try {
    await host.runSequenceEditor(dir, { editor, cwd: project, automated: true, noGraphics: true, commit: "bootstrap", seconds: 60,
      mode: "test", buildTarget: "win64", method: "UnityTests.PlayMode.SampleGraphics.Bootstrap",
      recipe: { kind: "test", waitForCompletion: false, args: ["-batchmode", "-projectPath", "$project", "-logFile", "$log",
        "-buildTarget", "$target", "-runTests", "-testPlatform", "PlayMode", "-testFilter", "$test", "-testResults", "$results"] } },
    "SampleGraphics.Bootstrap", pid => lease.noteEditor(pid, { editor, project, logPath: join(dir, "editor.log"), startedAt: Date.now() }), AbortSignal.timeout(240_000));
    await host.verifySequenceResults(join(dir, "tests.xml"), "SampleGraphics.Bootstrap");
  } finally { lease.release(); }
}

function removeSampleAlias(root: string, project: string) {
  if (project.length <= 90 || !existsSync(project)) return;
  const physical = realpathSync(project);
  if (relative(root, physical).startsWith("..") || isAbsolute(relative(root, physical))) return;
  const key = createHash("sha256").update(physical.toLowerCase()).digest("hex").slice(0, 12);
  const alias = join(parse(physical).root, "amo-u", key);
  if (lstatSync(alias, { throwIfNoEntry: false })?.isSymbolicLink() && !relative(physical, realpathSync(alias))) unlinkSync(alias);
}

async function exerciseResident(scenario: "lifecycle" | "package" | "projection") {
  const editor = process.env.AMO_STUDIO_UNITY_EDITOR;
  if (!editor || !isAbsolute(editor) || basename(editor).toLowerCase() !== "unity.exe" || !lstatSync(editor).isFile() ||
      !editor.split(/[\\/]/).includes(version)) throw new Error("请指定 AMO_STUDIO_UNITY_EDITOR 为已安装的 Unity 6000.3.6f1 编辑器路径。");
  // Check availability before creating any fixture. Seed re-acquires the real lease before launch.
  const probe = new EditorLease();
  try {
    if (!await probe.acquire()) throw new Error(probe.reason ?? "已有后台 Unity 占用验收槽，未创建测试夹具或启动 Editor。");
  } finally { probe.release(); }
  const sandbox = join(tmpdir(), "amo-studio-sandbox");
  mkdirSync(sandbox, { recursive: true });
  const root = mkdtempSync(join(realpathSync(sandbox), "resident-host-"));
  const repo = join(root, "project");
  // Also opt in to AMO_UNITY_RESIDENT_DIST=1 to run against the existing build without rebuilding it.
  const backend = process.env.AMO_UNITY_RESIDENT_DIST === "1" ? "dist" : "src";
  const host = backend === "dist" ? builtHost() : sourceHost;
  const store = new host.Store(join(root, "studio.db"));
  const plugin = host.bindUnityTestPlugin(store);
  const verification = new host.UnityVerification(store);
  const { reviews } = verification;
  const projects = new Set([repo]);
  let keepSample = process.env.AMO_UNITY_KEEP_SAMPLE === "1";
  try {
    await seed(root, repo, editor, host, scenario === "package");
    const git = (...args: string[]) => host.reviewGit(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false",
      "-c", "core.hooksPath=/dev/null", ...args]).trim();
    git("init", "-qb", "main");
    git("config", "core.autocrlf", "false");
    git("add", "--", ".gitignore", "Assets", "Packages", "ProjectSettings");
    git("commit", "-qm", "version A");
    const workspaceId = store.addWorkspace({ name: "隔离样例", path: repo }).id;
    const taskId = store.createTask({ title: "后台验收", workspaceId }).id;
    const session = store.createSession({ workspaceId, taskId, topicId: null, parentId: null, kind: "main", runtime: "codex", runtimeRef: null,
      status: "idle", title: "样例", profileId: "test", writer: "workbench", options: { permission: "workspace-write" } }).id;
    reviews.resume();

    const refs = () => git("for-each-ref", "--format=%(objectname)", "refs/amo-verify/");
    const testFile = "UnityTests/EditMode/Projected.cs";
    const run = async (mode: "editmode" | "visual", method: string, snapshotPaths?: string[], expected?: "clock" | "color" | "oversize", revision?: Revision) => {
      const commit = git("rev-parse", "HEAD");
      if (snapshotPaths) await reviews.control({ action: "pause" });
      const requested = await verification.verifyUnityForTask(session, { action: "start", mode, method, commit, buildTarget: "win64", rerun: true,
        ...(snapshotPaths && { snapshotPaths }),
        ...(scenario === "projection" && { businessSource: "head" as const, testSource: { file: testFile, assemblyReferences: [] } }),
        ...(revision && { playModeFile: packageScript }),
        ...(mode === "editmode" ? { noGraphics: true as const } : { criteria: revision === "B"
          ? [{ criterion: "中心色符合本轮输入" }, { criterion: "运行版本 B" }] : [{ criterion: "中心色符合本轮输入" }] }) });
      if (!("runId" in requested) || !requested.runId) throw new Error("未返回运行号。");
      if (snapshotPaths) {
        expect(requested).toMatchObject({ ephemeral: true, source: "working-tree-snapshot", head: commit, snapshotPaths });
        expect(requested.commit).not.toBe(commit);
        expect(refs()).toBe(requested.commit);
        expect(git("diff", "--name-only", commit, requested.commit).split(/\r?\n/)).toEqual(snapshotPaths);
        expect(git("show", requested.commit + ":" + siblingPath)).toBe(sibling);
        expect(git("show", requested.commit + ":" + scriptPath)).toBe(edit.replace("1901", "1802"));
        expect(reviews.consoleState().queue.find(row => row.id === requested.runId)).toMatchObject({ ephemeral: true, source: "personal" });
        await reviews.control({ action: "resume" });
      } else if (scenario === "projection") expect(requested.commit).not.toBe(commit);
      else expect(requested.commit).toBe(commit);
      if (scenario === "projection" && reviews.consoleState().history.length) {
        // Advance the shared branch while the immutable run is screening. The method and
        // assertions stay in the external fixture, outside Unity's project inputs.
        writeFileSync(join(repo, "README.md"), requested.runId);
        git("add", "--", "README.md");
        git("commit", "-qm", "unrelated documentation");
      }
      const deadline = Date.now() + 180_000;
      while (Date.now() < deadline) {
        const state = reviews.consoleState();
        const row = state.history.find(r => r.id === requested.runId);
        if (row) {
          if (row.project) projects.add(row.project);
          if (revision) console.info("Unity live package", JSON.stringify({ revision, pid: state.pid, editorStartedAt: state.editorStartedAt,
            reason: state.residentReason, log: row.evidenceDirectory && join(row.evidenceDirectory, "editor.log"), row }));
          if (row.state !== (expected ? "failed" : "ready") || !row.evidenceDirectory || !state.resident || !state.pid)
            throw new Error([row.state, row.message, state.residentReason, row.evidenceDirectory].filter(Boolean).join(" / "));
          expect(row.commit).toBe(requested.commit);
          expect(!!row.ephemeral).toBe(!!snapshotPaths || scenario === "projection");
          expect(row.project).not.toBe(repo);
          expect(row.reusedFrom).toBeUndefined();
          const xml = readFileSync(join(row.evidenceDirectory, "tests.xml"), "utf8");
          expect(xml).toContain('name="_PID" value="' + state.pid + '"');
          expect(xml).toContain('fullname="' + method.replace(/^UnityTests\.(?:EditMode|PlayMode)\./, "") + '"');
          expect(row.report).toMatchObject({ pid: state.pid, environment: "passed", nunit: expected === "color" ? "failed" : "passed" });
          if (expected) {
            expect(row.report?.released).toBe(false);
            expect(row.image).toBeUndefined();
            expect(state.state).toBe("idle");
            if (expected === "color") expect(xml).toContain("AMO_EXPECTED_COLOR_FAILURE");
            else if (expected === "oversize") {
              expect(row.message).toContain("2399");
              expect(row.message).not.toContain("COMPLETE");
              expect(row.report?.assertions?.state).toBe("unverified");
            } else {
              expect(row.report?.visual).toBe("failed");
              expect(row.report?.visualIssue).toContain("15 fps");
            }
          }
          if (!snapshotPaths && scenario !== "projection") expect(git("status", "--porcelain")).toBe("");
          if (!revision) console.info("Unity live", method, state.pid, row.id, row.timings?.editorMs, row.state, row.report?.execution, row.timings?.warmupMs);
          return { pid: state.pid, log: readFileSync(join(row.evidenceDirectory, "editor.log"), "utf8"), dir: row.evidenceDirectory, report: row.report, xml,
            runId: row.id, project: row.project!, commit: row.commit, started: state.editorStartedAt, warmupMs: row.timings?.warmupMs, timings: row.timings, accounting: row.accounting };
        }
        if (state.state === "blocked") throw new Error(state.message ?? "后台 Unity 暂不可用。");
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      throw new Error("隔离验收未在三分钟内返回。");
    };

    if (scenario === "projection") {
      mkdirSync(join(repo, "UnityTests/EditMode"), { recursive: true });
      const rounds: Awaited<ReturnType<typeof run>>[] = [];
      const layout = editModeLayout("", testFile);
      for (const value of [17, 29]) {
        writeFileSync(join(repo, testFile), "using NUnit.Framework; public class Projected { [Test] public void Current() { " +
          'UnityEngine.Debug.Log("AMO_PROJECTION_' + value + '"); Assert.AreEqual(' + value + ", " + (value - 1) + " + 1); } }");
        const result = await run("editmode", "UnityTests.EditMode.Projected.Current");
        expect(result.report).toMatchObject({ execution: rounds.length ? "reused" : "resident", released: false, nunitCount: 1 });
        expect(result.log).toContain("AMO_PROJECTION_" + value);
        expect(existsSync(join(result.project, layout.folder))).toBe(false);
        expect(existsSync(join(result.project, layout.folder + ".meta"))).toBe(false);
        const originalHead = git("rev-parse", rounds.length ? "HEAD^" : "HEAD");
        expect(host.reviewGit(result.project, ["rev-parse", "HEAD"]).trim()).toBe(originalHead);
        const currentHead = git("rev-parse", "HEAD");
        const duplicate = await verification.verifyUnityForTask(session, { action: "start", mode: "editmode", method: "UnityTests.EditMode.Projected.Current",
          commit: currentHead, buildTarget: "win64", businessSource: "head", noGraphics: true, testSource: { file: testFile, assemblyReferences: [] } });
        expect(duplicate).toMatchObject({ existingRun: true, runId: result.runId, commit: result.commit, currentHead, head: originalHead });
        expect(result.accounting?.cleanupMs).toBeGreaterThan(0);
        console.info("Unity verified changed baseline", result.runId, result.accounting);
        rounds.push(result);
      }
      expect(rounds[1]!.pid).toEqual(rounds[0]!.pid);
      expect(rounds[1]!.started).toEqual(rounds[0]!.started);
      expect(rounds[1]!.runId).not.toEqual(rounds[0]!.runId);
      expect(rounds[1]!.xml).not.toEqual(rounds[0]!.xml);
      return;
    }
    if (scenario === "package") {
      // Only this declared source changes. The selector stays fixed so stale assemblies cannot pass by dispatching a different method.
      const rounds: Awaited<ReturnType<typeof run>>[] = [];
      let previousModule: string | undefined;
      for (const revision of ["A", "B", "A", "oversize", "B"] as const) {
        if (rounds.length) {
          writeFileSync(join(repo, packageScript), play(revision));
          git("add", "--", packageScript);
          git("commit", "-qm", "embedded version " + revision);
          expect(git("diff", "--name-only", "HEAD^", "HEAD")).toBe(packageScript);
        }
        const result = await run("visual", "UnityTests.PlayMode.SampleGraphics.RenderPackage", undefined, revision === "oversize" ? "oversize" : undefined, revision);
        expect(result.report).toMatchObject({ execution: rounds.length ? "reused" : "resident", released: false });
        expect(result.timings?.testReadyMs).toBeGreaterThan(0);
        expect(result.timings?.testReadyMs).toBeLessThanOrEqual(result.timings!.editorMs!);
        expect(result.started).toBeTruthy();
        if (rounds.length) {
          expect(result.timings?.transitionMs).toBeGreaterThan(0);
          expect(result.timings?.transitionMs).toBeLessThanOrEqual(result.timings!.checkoutMs!);
          expect(result.pid).toBe(rounds[0]!.pid);
          expect(result.started).toBe(rounds[0]!.started);
        }
        const marker = /^PACKAGE_RUN (\w+) ([\da-f-]+) ([\da-f-]+)\r?$/m.exec(result.log);
        expect(marker?.slice(1, 3)).toEqual([revision, result.runId]);
        expect(marker![3]).not.toBe(previousModule);
        previousModule = marker![3];
        expect(result.log).toContain(revision === "B" ? "center pixel 0000FF" : "center pixel FF0000");
        if (revision !== "oversize") {
          expect(result.report?.assertions).toMatchObject({ state: "passed", total: revision === "B" ? 2 : 1 });
          expect(result.report?.visual).toBe("passed");
        }
        rounds.push(result);
      }
      for (const key of ["runId", "dir", "xml"] as const) expect(new Set(rounds.map(item => item[key])).size).toBe(rounds.length);
      const frame = (index: number) => readFileSync(join(rounds[index]!.dir, "runtime.png"));
      expect(frame(0).equals(frame(1))).toBe(false);
      expect(frame(0)).toEqual(frame(2));
      expect(frame(1)).toEqual(frame(4));
      expect(existsSync(join(rounds[3]!.dir, "runtime.png"))).toBe(false);
      return;
    }

    let firstPid: number | undefined;
    for (const value of ["1901", "1802", "1901"] as const) {
      if (firstPid) {
        writeVersion(repo, value);
        git("add", "--", scriptPath, prefabPath);
        git("commit", "-qm", "test version " + value);
      }
      const result = await run("editmode", "UnityTests.EditMode.SampleTransition.Both");
      if (!firstPid) expect(result.warmupMs).toBeGreaterThan(0);
      else expect(result.warmupMs).toBeUndefined();
      firstPid ??= result.pid;
      expect(result.pid).toBe(firstPid);
      expect(result.log).toContain("LOADED_ASSET " + value);
    }

    // HEAD and the selected disk inputs are both valid. Accidentally using the staged script, either
    // version of the sibling or the untracked source will fail the real compiler or NUnit assertion.
    const head = git("rev-parse", "HEAD");
    const stray = "Assets/Edit/NotDeclared.cs";
    writeFileSync(join(repo, scriptPath), edit.replace("1901", "9999"));
    writeFileSync(join(repo, siblingPath), sibling.replace("42", "88"));
    git("add", "--", scriptPath, siblingPath);
    writeVersion(repo, "1802");
    writeFileSync(join(repo, siblingPath), sibling.replace("42", "99"));
    writeFileSync(join(repo, stray), "#error This file must never enter the isolated project.\n");
    const files = [scriptPath, prefabPath, siblingPath, stray];
    const readSource = () => files.map(path => readFileSync(join(repo, path), "utf8"));
    const index = () => readFileSync(join(repo, ".git", "index"));
    const sourceBefore = readSource(), indexBefore = index();
    const snapshot = await run("editmode", "UnityTests.EditMode.SampleTransition.Both", [scriptPath, prefabPath]);
    expect(snapshot.pid).toBe(firstPid);
    expect(snapshot.log).toContain("LOADED_ASSET 1802");
    expect(snapshot.log).toContain("BASELINE_SCRIPT 42");
    expect(readFileSync(join(snapshot.project, siblingPath), "utf8")).toBe(sibling);
    expect(existsSync(join(snapshot.project, stray))).toBe(false);
    expect(readSource()).toEqual(sourceBefore);
    expect(index().equals(indexBefore)).toBe(true);
    expect(git("rev-parse", "HEAD")).toBe(head);
    await reviews.snapshots.drain();
    expect(refs()).toBe("");
    const inspect = () => verification.verifyUnityForTask(session, { action: "status", runId: snapshot.runId });
    const receipt = { ephemeral: true, commit: snapshot.commit, currentHead: head,
      outcome: { id: snapshot.runId, state: "ready", ephemeral: true } };
    expect(await inspect()).toMatchObject({ ...receipt, matchesWorkingTree: true });
    writeFileSync(join(repo, siblingPath), sibling.replace("42", "77"));
    expect(await inspect()).toMatchObject({ ...receipt, matchesWorkingTree: true });
    writeFileSync(join(repo, prefabPath), prefab.replace("1901", "1803"));
    expect(await inspect()).toMatchObject({ ...receipt, matchesWorkingTree: false });
    expect(index().equals(indexBefore)).toBe(true);
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("show", ":" + scriptPath)).toBe(edit.replace("1901", "9999"));
    expect(git("show", ":" + siblingPath)).toBe(sibling.replace("42", "88"));

    // Restore only our own temporary sample, then force a fresh method so A cannot be served from history.
    unlinkSync(join(repo, stray));
    writeVersion(repo, "1901");
    writeFileSync(join(repo, siblingPath), sibling);
    git("add", "--", scriptPath, siblingPath, prefabPath);
    const restored = await run("editmode", "UnityTests.EditMode.SampleTransition.Restored");
    expect(restored.pid).toBe(firstPid);
    expect(restored.commit).toBe(head);
    expect(restored.log).toContain("LOADED_ASSET 1901");
    expect(restored.log).not.toContain("LOADED_ASSET 1802");
    // The idle period must keep the same Editor and the cross-Host lease. Merely observing a
    // live PID on a settled row does not show whether the second Host could launch its own.
    const competing = new host.EditorLease();
    try {
      expect(reviews.consoleState()).toMatchObject({ state: "idle", pid: restored.pid, instance: { completed: 5 } });
      expect(await competing.acquire()).toBe(false);
    } finally { competing.release(); }
    await exerciseStopAndResume({ store, verification, session, workspaceId, firstPid: restored.pid, root, repo, git, backend });
    expect(reviews.consoleState().pid).toBeUndefined();
    await reviews.control({ action: "resume" });
    const red = await run("visual", "UnityTests.PlayMode.SampleGraphics.A");
    const blue = await run("visual", "UnityTests.PlayMode.SampleGraphics.B");
    expect(red.pid).toBe(blue.pid);
    expect(red.log).toContain("center pixel FF0000");
    expect(blue.log).toContain("center pixel 0000FF");
    expect(red.log).not.toContain("center pixel 0000FF");
    expect(blue.log).not.toContain("center pixel FF0000");
    expect(readFileSync(join(red.dir, "runtime.png")).equals(readFileSync(join(blue.dir, "runtime.png")))).toBe(false);
    const invalid = await run("visual", "UnityTests.PlayMode.SampleGraphics.InvalidClock", undefined, "clock");
    const rejected = await run("visual", "UnityTests.PlayMode.SampleGraphics.RejectColor", undefined, "color");
    const pair = await run("visual", "UnityTests.PlayMode.SampleGraphics.Screenshots");
    const again = await run("visual", "UnityTests.PlayMode.SampleGraphics.Screenshots");
    const rounds = [red, blue, invalid, rejected, pair, again];
    expect(new Set(rounds.map(r => r.runId)).size).toBe(rounds.length);
    expect(new Set(rounds.map(r => r.pid)).size).toBe(1);
    expect(red.started).toBeTruthy();
    expect(new Set(rounds.map(r => r.started)).size).toBe(1);
    expect(new Set(rounds.map(r => /AMO_RESIDENT_BEGIN ([\da-f-]+)/.exec(r.log)?.[1])).size).toBe(rounds.length);
    expect(existsSync(join(invalid.dir, "runtime.png"))).toBe(false);
    expect(existsSync(join(invalid.dir, "runtime.gif"))).toBe(false);
    for (const item of [pair, again]) {
      expect(JSON.parse(readFileSync(join(item.dir, "screenshots.json"), "utf8"))).toEqual(["red", "blue"]);
      expect(readFileSync(join(item.dir, "runtime.png"))).toEqual(readFileSync(join(red.dir, "runtime.png")));
      expect(readFileSync(join(item.dir, "runtime-0001.png"))).toEqual(readFileSync(join(blue.dir, "runtime.png")));
    }
    await reviews.control({ action: "release" });
    expect(reviews.consoleState().pid).toBeUndefined();
    // No new request in the database can explain these launches. Verify the exact checkout and
    // process birth before dispatching yet another genuine test to the prewarmed instance.
    const before = reviews.consoleState();
    const projectKey = before.standby!.projects[0]!.key;
    expect(before.standby).toMatchObject({ enabled: false, revision: 0 });
    await reviews.control({ action: "standby", enabled: true, projectKey, revision: 0 });
    expect(reviews.consoleState()).toMatchObject({ paused: true, standby: { enabled: true, projectKey, phase: "waiting" } });
    expect(reviews.consoleState().pid).toBeUndefined();
    const waitFor = async (owner: typeof reviews, ready: boolean, prior?: number) => {
      const limit = Date.now() + 150_000;
      while (Date.now() < limit) {
        const state = owner.consoleState();
        if (ready && state.standby?.phase === "ready" && state.pid && state.pid !== prior) {
          expect(state).toMatchObject({ state: "idle", resident: true, paused: false, waiting: 0,
            instance: { project: again.project, buildTarget: "win64", completed: 0 }, standby: { projectKey } });
          expect(state.editorStartedAt).toBeTruthy();
          console.info("Unity standby ready", state.pid, state.editorStartedAt, state.history.length, state.standby.lastExit);
          return state;
        }
        if (!ready && !state.pid && state.state === "off" && !state.standby?.enabled) return state;
        if (state.standby?.phase === "blocked") throw new Error(state.standby.message);
        await new Promise(resolve => setTimeout(resolve, 400));
      }
      throw new Error(owner.consoleState().standby?.message ?? "常驻状态未在时限内就绪。");
    };
    await reviews.control({ action: "resume" });
    const warm = await waitFor(reviews, true, again.pid);
    expect(warm.history.map(r => r.id)).toEqual(before.history.map(r => r.id));
    const checkIdle = async (when: string) => {
      const begin = Date.now();
      for (;;) {
        const state = reviews.consoleState();
        expect(state.pid).toBe(warm.pid);
        expect(state.editorStartedAt).toBe(warm.editorStartedAt);
        const sample = state.metrics;
        if (state.standby?.phase === "ready" && sample && !sample.stale && sample.cpuPercent != null && sample.sampledAt >= begin + 10_000) {
          console.info("Unity standby idle", when, state.pid, sample.cpuPercent, sample.privateWorkingSetBytes);
          return;
        }
        if (Date.now() - begin > 45_000) throw new Error("未取得常驻状态下的新 CPU 采样。");
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    };
    await checkIdle("before");
    const fresh = await run("visual", "UnityTests.PlayMode.SampleGraphics.Screenshots");
    expect(fresh.pid).toBe(warm.pid);
    expect(fresh.started).toBe(warm.editorStartedAt);
    expect(fresh.runId).not.toBe(again.runId);
    expect(readFileSync(join(fresh.dir, "runtime.png"))).toEqual(readFileSync(join(red.dir, "runtime.png")));
    await checkIdle("after");
    await reviews.control({ action: "standby", enabled: false, projectKey, revision: 1 });
    const stopped = await waitFor(reviews, false);
    expect(stopped.paused).toBe(false);
    expect(stopped.history.length).toBe(before.history.length + 1);
    await reviews.control({ action: "standby", enabled: true, projectKey, revision: 2 });
    const active = await waitFor(reviews, true, fresh.pid);
    // Only the exact ChildProcess created by this isolated fixture may be terminated.
    const instance = reviews["background"].resident["current"];
    if (!instance || instance.cwd !== again.project || instance.started !== active.editorStartedAt || instance.child.pid !== active.pid ||
        !instance.cwd.startsWith(root + "\\")) throw new Error("隔离样例进程身份不符。");
    expect(instance.child.kill()).toBe(true);
    await instance.exited;
    const recovered = await waitFor(reviews, true, active.pid);
    expect(recovered.standby?.lastExit?.reason).toContain("退出");
    expect(recovered.history).toHaveLength(stopped.history.length);
    await reviews.stop();
    const reopened = new host.UnityVerification(store).reviews;
    try {
      reopened.resume();
      const retained = await waitFor(reopened, true, recovered.pid);
      expect(retained.standby).toMatchObject({ enabled: true, projectKey, revision: 3 });
      expect(retained.history).toHaveLength(stopped.history.length);
      await expect(reopened.control({ action: "self-test", scenario: "startup", previousId: "b6ac4d67-7f51-4c5c-9e4f-5d25e639ef18" })).rejects.toThrow("已变化");
      expect(reopened.consoleState().pid).toBe(retained.pid);
      await reopened.control({ action: "self-test", scenario: "startup" });
      const sample = reopened.consoleState().selfTest!;
      projects.add(join(sample.directory, "project"));
      const limit = Date.now() + 300_000;
      while (Date.now() < limit) {
        const self = reopened.consoleState().selfTest;
        if (self?.state === "passed") break;
        if (self?.state === "failed" || self?.state === "canceled") throw new Error(self.message);
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      const self = reopened.consoleState().selfTest;
      expect(self).toMatchObject({ state: "passed", completed: 2, total: 2 });
      const returned = await waitFor(reopened, true, retained.pid);
      expect(returned.history).toHaveLength(stopped.history.length);
      console.info("Unity standby self-test", retained.pid, self?.steps.map(step => step.pid), returned.pid, returned.history.length);
      await expect(reopened.control({ action: "release", expected: { pid: retained.pid, startedAt: retained.editorStartedAt } })).rejects.toThrow("变化");
      expect(reopened.consoleState().pid).toBe(returned.pid);
      await reopened.control({ action: "release", expected: { pid: returned.pid, startedAt: returned.editorStartedAt } });
      expect(reopened.consoleState()).toMatchObject({ state: "paused", paused: true, standby: { enabled: true } });
      expect(reopened.consoleState().pid).toBeUndefined();
      await reopened.control({ action: "clean-self-test", id: sample.id });
      expect(reopened.consoleState().selfTest).toBeUndefined();
      expect(git("status", "--porcelain")).toBe("");
    } finally { await reopened.stop(); }
  } catch (error) {
    if (scenario === "package") {
      keepSample = true;
      const state = reviews.consoleState();
      console.error("Unity package failure", JSON.stringify({ root, reason: state.residentReason, current: state.current ?? state.queue[0] ?? state.history[0] }));
    }
    throw error;
  } finally {
    await reviews.stop();
    await plugin.stop();
    store.close();
    if (keepSample) console.info("Unity live workspace", root);
    else {
      for (const project of projects) removeSampleAlias(root, project);
      removeTempDir(root);
    }
  }
}

it.runIf(live)("runs isolated Host A-B-A reloads, scoped snapshots, in-flight stop, resume and distinct PlayMode frames", () => exerciseResident("lifecycle"), 1_200_000);
it.runIf(live)("reuses a resident embedded PlayMode package across A-B-A and a rejected oversized check", () => exerciseResident("package"), 1_200_000);
it.runIf(live)("reuses one Editor across two independent projected EditMode sources", () => exerciseResident("projection"), 600_000);
