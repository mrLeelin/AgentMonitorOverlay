import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { unityEditorEnv } from "./editor-env.js";
import { runSequenceEditor, verifySequenceResults } from "./shared-sequence.js";

const version = "6000.3.6f1";
const exec = promisify(execFile);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const marker = ".amo-unity-self-test-v1";
const folders = ["project", "bootstrap", "resident", "runs"];
const busy = new Set<string>();

// The workload is compiled into the plugin distribution. No request can supply source, a URL or an Editor argument.
const edit = String.raw`using NUnit.Framework;
using UnityEditor;
using UnityEngine;
using UnityEngine.TestTools;
using System;
using System.Collections;
using System.IO;
public class SampleSelf {
    static string Context() {
        Assert.IsTrue(Application.isBatchMode);
        Assert.IsFalse(Application.isPlaying);
        var dir = Environment.GetEnvironmentVariable("AMO_UNITY_EVIDENCE_DIR");
        Assert.AreEqual(Path.GetFileName(dir), Environment.GetEnvironmentVariable("AMO_UNITY_RUN_ID"));
        Assert.IsFalse(string.IsNullOrEmpty(Environment.GetEnvironmentVariable("AMO_UNITY_COMMIT")));
        return dir;
    }
    [Test] public void Check1() { Context(); Assert.AreEqual(42, 6 * 7); }
    [Test] public void Check2() { Context(); Assert.AreEqual(5f, new Vector2(3f,4f).magnitude, 0.001f); }
    [Test] public void Check3() { Context(); Assert.AreEqual(3f, Mathf.Clamp(5f, 1f, 3f)); }
    [Test] public void Check4() { Context(); Assert.IsNotNull(AssetDatabase.LoadAssetAtPath<MonoScript>("Assets/Edit/SampleSelf.cs")); }
    [Test] public void Check5() { Context(); Assert.AreEqual(BuildTarget.StandaloneWindows64, EditorUserBuildSettings.activeBuildTarget); }
    [Test] public void Reject() { Context(); Assert.Fail("AMO_SELF_TEST_EXPECTED_FAILURE"); }
    [UnityTest] public IEnumerator Hold() {
        var dir = Context();
        var marker = Path.Combine(dir, "sample.entered");
        var receipt = "stop/" + Path.GetFileName(dir) + "/" + System.Diagnostics.Process.GetCurrentProcess().Id;
        File.WriteAllText(marker + ".tmp", receipt);
        File.Move(marker + ".tmp", marker);
        Debug.Log("AMO_SELF_TEST_HOLD_STARTED " + receipt);
        var watch = System.Diagnostics.Stopwatch.StartNew();
        while (watch.Elapsed.TotalSeconds < 120) yield return null;
        Debug.Log("AMO_SELF_TEST_HOLD_COMPLETE " + receipt);
    }
}`;
const play = String.raw`using UnityEngine;
using NUnit.Framework;
using System.IO;
using System;
public class SampleGraphics {
    static string earlyRun;
    [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.BeforeSceneLoad)]
    static void BeforeSceneLoad(){ earlyRun=Environment.GetEnvironmentVariable("AMO_UNITY_RUN_ID"); }
    [Test] public void Bootstrap() { Assert.IsTrue(Application.isPlaying); }
    [Test] public void A() { Draw(Color.red, -16f); }
    [Test] public void B() { Draw(Color.blue, 20f); }
    static void Draw(Color color, float angle) {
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
            File.WriteAllBytes(Path.Combine(dir,"frames","frame-0000.png"),frame.EncodeToPNG());
            Debug.Log("AMO_UNITY_RUN_READY");
            Debug.Log("AMO_UNITY_CHECK {\"index\":1,\"passed\":true,\"observed\":\"center pixel "+ ColorUtility.ToHtmlStringRGB(observed) +"\"}");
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


const files = {
  ".gitignore": "/Library/\n/Logs/\n/Temp/\n/UserSettings/\n/obj/\n",
  "ProjectSettings/ProjectVersion.txt": "m_EditorVersion: " + version + "\n",
  "Packages/manifest.json": JSON.stringify({ dependencies: {
    "com.unity.pipeline": "1.1.0", "com.unity.test-framework": "1.6.0", "com.unity.modules.jsonserialize": "1.0.0",
    "com.unity.modules.uielements": "1.0.0", "com.unity.modules.screencapture": "1.0.0",
  } }),
  "Assets/Edit/Sample.Edit.asmdef": JSON.stringify({ name: "Sample.Edit", optionalUnityReferences: ["TestAssemblies"], includePlatforms: ["Editor"] }),
  "Assets/Edit/SampleSelf.cs": edit,
  "Assets/Play/Sample.Play.asmdef": JSON.stringify({ name: "Sample.Play", optionalUnityReferences: ["TestAssemblies"] }),
  "Assets/Play/SampleGraphics.cs": play,
};

async function editorPath() {
  // SharedUnityReviews owns the self-test service. Defer the shared lookup to avoid a module init cycle.
  const { unityEditorCandidates } = await import("./shared-review.js");
  for (const file of unityEditorCandidates(version)) {
    if (!isAbsolute(file) || basename(file).toLowerCase() !== "unity.exe") continue;
    const path = await realpath(file).catch(() => undefined);
    if (!path || !path.split(/[\\/]/).includes(version) || basename(path).toLowerCase() !== "unity.exe" ||
        !await lstat(path).then(stat => stat.isFile(), () => false)) continue;
    return path;
  }
  throw new Error("未找到 Unity " + version + "，请检查 Unity Hub 安装位置或 AMO_STUDIO_UNITY_EDITOR。");
}

function invalid(): never { throw new Error("无法确认自检目录归属，已保留现场。"); }

function batchKey(root: string) {
  if (!isAbsolute(root) || !uuid.test(basename(root)) || root.split(/[\\/]/).some(part => part === "." || part === "..")) invalid();
  const key = resolve(root);
  return process.platform === "win32" ? key.toLowerCase() : key;
}

async function identity(dir: string) {
  const info = await lstat(dir, { bigint: true });
  if (!info.isDirectory() || relative(dir, await realpath(dir))) invalid();
  return [info.dev, info.ino, info.birthtimeNs].join("/");
}

async function optionalStat(file: string) {
  return lstat(file).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? undefined : Promise.reject(error));
}

// Same mapping as ensureUnityShortPath. Only remove a junction if it still targets our own physical project.
function shortPath(project: string) {
  if (process.platform !== "win32" || project.length <= 90) return;
  const key = createHash("sha256").update(project.toLowerCase()).digest("hex").slice(0, 12);
  return join(parse(project).root, "amo-u", key);
}

async function ownership(root: string) {
  const ids: Record<string, string> = {};
  for (const name of folders) ids[name] = await identity(join(root, name));
  return JSON.stringify({ format: marker, root: resolve(root), batch: await identity(root), ids });
}

async function create(root: string) {
  await identity(dirname(root));
  await mkdir(root); // Exclusive: never adopt a previous run, even if the folder appears empty.
  const created = [root];
  try {
    const alias = shortPath(join(root, "project"));
    if (alias) {
      if (await optionalStat(dirname(alias))) await identity(dirname(alias));
      if (await optionalStat(alias)) throw new Error("自检短路径已被占用，未更改原有文件。");
    }
    for (const name of folders) {
      const dir = join(root, name);
      await mkdir(dir);
      created.push(dir);
    }
    await writeFile(join(root, marker), await ownership(root), { flag: "wx" });
  } catch (error) {
    // No marker yet: only unwind the empty directories created by this call.
    for (const dir of created.reverse()) await rmdir(dir).catch(() => {});
    throw error;
  }
}

// Never inherit a caller's GIT_DIR, index, hook configuration, filters, signing setup, or credential helper.
async function freeze(path: string, signal: AbortSignal) {
  const env = { ...unityEditorEnv(), GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
  const git = async (...args: string[]) => (await exec("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
    "-c", "user.name=AMO", "-c", "user.email=self-test@amo.invalid", "-c", "commit.gpgsign=false", ...args],
  { cwd: path, env, signal, windowsHide: true, timeout: 30_000 })).stdout.trim();
  if (await optionalStat(join(path, ".git"))) invalid();
  await git("init", "--template=", "-qb", "main");
  await git("config", "--local", "core.autocrlf", "false");
  await git("add", "--", ".gitignore", "Assets", "Packages", "ProjectSettings");
  await git("commit", "-qm", "AMO Unity self-test");
  const commit = await git("rev-parse", "--verify", "HEAD");
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) throw new Error("自检工程未生成有效的 Git 版本。");
  return commit;
}

/** The caller holds the normal machine-wide Editor lease throughout bootstrap. */
export async function prepareSelfTestProject(root: string, signal: AbortSignal, onStart: (pid: number, editor: string) => Promise<void>): Promise<{ path: string; commit: string; editor: string }> {
  const key = batchKey(root);
  signal.throwIfAborted();
  if (busy.has(key)) throw new Error("该自检批次仍在使用。");
  busy.add(key);
  try {
    const editor = await editorPath(), path = join(root, "project"), output = join(root, "bootstrap");
    signal.throwIfAborted();
    await create(root);
    for (const child of ["ProjectSettings", "Packages", "Assets", "Assets/Edit", "Assets/Play"]) await mkdir(join(path, child));
    for (const [name, text] of Object.entries(files)) await writeFile(join(path, name), text, { flag: "wx", signal });

    // The first PlayMode run lets Unity itself generate the GUIDs, package lock and scene-template settings.
    // It performs no rendering or gameplay and must finish before a stable Git baseline can be recorded.
    const test = "SampleGraphics.Bootstrap";
    const cancel = AbortSignal.any([signal, AbortSignal.timeout(240_000)]);
    await runSequenceEditor(output, { editor, cwd: path, automated: true, noGraphics: true, commit: "bootstrap", runId: basename(root), seconds: 60,
      mode: "test", buildTarget: "win64", method: "UnityTests.PlayMode." + test,
      recipe: { kind: "test", waitForCompletion: false, args: ["-batchmode", "-projectPath", "$project", "-logFile", "$log",
        "-buildTarget", "$target", "-runTests", "-testPlatform", "PlayMode", "-testFilter", "$test", "-testResults", "$results"] } },
    test, pid => onStart(pid, editor), cancel);
    signal.throwIfAborted();
    await verifySequenceResults(join(output, "tests.xml"), test);
    signal.throwIfAborted();
    const commit = await freeze(path, signal);
    signal.throwIfAborted();
    return { path, commit, editor };
  } finally { busy.delete(key); }
}

async function checkOwnership(root: string) {
  const file = join(root, marker);
  const info = await optionalStat(file);
  if (!info?.isFile() || info.nlink !== 1 || info.size > 4096 || await readFile(file, "utf8") !== await ownership(root)) invalid();
}

async function checkContents(root: string) {
  const pending = [root];
  while (pending.length) {
    const dir = pending.pop()!;
    const location = relative(root, dir);
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (!location && item.name !== marker && !folders.includes(item.name)) invalid();
      if (location === "runs" && (!item.isDirectory() || !uuid.test(item.name))) invalid();
      if (location === "resident" && (!item.isFile() || !item.name.endsWith(".log") || !uuid.test(item.name.slice(0, -4)))) invalid();
      if (item.isDirectory()) pending.push(join(dir, item.name));
      else if (!item.isFile()) invalid();
    }
  }
}

export async function cleanSelfTestProject(root: string): Promise<void> {
  const key = batchKey(root);
  if (busy.has(key)) throw new Error("该自检批次仍在使用。");
  busy.add(key);
  try {
    if (!await optionalStat(root)) return;
    await identity(root);
    await checkOwnership(root);
    await checkContents(root);
    const project = join(root, "project");
    const { lockEditor } = await import("./shared-review.js");
    lockEditor(project);
    const alias = shortPath(project);
    if (alias && await optionalStat(alias)) {
      await identity(dirname(alias));
      if (!(await lstat(alias)).isSymbolicLink() || relative(project, await realpath(alias))) invalid();
      await unlink(alias);
    }
    await checkOwnership(root);
    await rm(root, { recursive: true, force: false, maxRetries: 3, retryDelay: 150 });
  } finally { busy.delete(key); }
}
