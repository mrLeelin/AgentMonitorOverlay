import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { UnityLaunch } from "./shared-process.js";
import { finishScript, readyScript, reconnectScript, reloadScript, testScript, type ResidentContext } from "./resident-context.js";
import { residentProjectReason, ResidentUnity } from "./resident-unity.js";

const io = vi.hoisted(() => ({ spawn: vi.fn(), command: vi.fn(), priority: vi.fn() }));
vi.mock("node:child_process", async importOriginal => {
  const api = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  return { ...api, spawn: io.spawn, execFile: Object.assign(vi.fn(), { [promisify.custom]: io.command }) };
});
vi.mock("node:os", async importOriginal => ({ ...await importOriginal<typeof import("node:os")>(), setPriority: io.priority }));
vi.mock("./shared-sequence.js", async importOriginal => ({
  ...await importOriginal<typeof import("./shared-sequence.js")>(), ensureUnityShortPath: async (path: string) => path,
}));

let root: string, cwd: string, editor: string, log: string, activeDir: string, resident: ResidentUnity;
let reconnect: string | undefined, extra: string, finishing: string[];
const manifest = { dependencies: { "com.unity.pipeline": "1.1.0", "com.unity.test-framework": "1.6.0" } };
const locked = { dependencies: {
  "com.unity.pipeline": { source: "registry", url: "https://packages.unity.com", version: "1.1.0" },
  "com.unity.test-framework": { source: "builtin", version: "1.6.0" },
} };
const accepted = "abcdef00-f2f3-4cfc-be83-6a45f3465acc";
const runs = (id: string) => join(root, "runs", id);
function launch(runId: string): UnityLaunch {
  return { editor, cwd, runId, seconds: 60, automated: true, mode: "editmode", method: "UnityTests.EditMode.Group.Widget.Starts", buildTarget: "win64",
    commit: "a".repeat(40), noGraphics: true, recipe: { kind: "test", args: ["-batchmode", "-runTests", "-testPlatform", "EditMode", "-testFilter", "$test"], waitForCompletion: false } };
}
function execute(id: string, signal?: AbortSignal) {
  activeDir = runs(id);
  mkdirSync(activeDir, { recursive: true });
  return resident.run(activeDir, launch(id), async (pid) => { expect(pid).toBe(43); }, signal);
}

class FakeEditor extends EventEmitter {
  pid = 43;
  exitCode: number | null = null;
  signalCode = null;
  kill = vi.fn(() => { this.exitCode = 1; this.emit("exit"); });
  quit() { this.exitCode = 0; this.emit("exit"); }
}
let child: FakeEditor;
const descriptor = () => join(cwd, "Library", "Pipeline", ".unity-pipeline-port");
function advertise(pid = 43, mode = "batchmode") {
  writeFileSync(descriptor(), JSON.stringify({ pid, mode, projectPath: cwd, unityVersion: "6000.3.6f1" }));
}
beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "amo-resident-"));
  reconnect = undefined;
  finishing = [];
  extra = "";
  cwd = join(root, "Project");
  editor = join(root, "Unity.exe");
  vi.stubEnv("LOCALAPPDATA", root);
  vi.stubEnv("AMO_UNITY_RUN_ID", "earlier");
  vi.stubEnv("AMO_STUDIO_HOST_TOKEN", "excluded");
  for (const dir of [join(cwd, "Packages"), join(cwd, "ProjectSettings"), join(cwd, "Library", "Pipeline"), join(root, "Unity", "bin")]) mkdirSync(dir, { recursive: true });
  writeFileSync(editor, "");
  writeFileSync(join(root, "Unity", "bin", "unity.exe"), "");
  writeFileSync(join(cwd, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 6000.3.6f1\n");
  writeFileSync(join(cwd, "ProjectSettings", "SceneTemplateSettings.json"), "{}");
  writeFileSync(join(cwd, "Packages", "manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(cwd, "Packages", "packages-lock.json"), JSON.stringify(locked));
  io.spawn.mockImplementation((path: string, args: string[]) => {
    log = args[args.indexOf("-logFile") + 1]!;
    writeFileSync(log, "startup\n");
    advertise();
    writeFileSync(join(cwd, "Library", "EditorInstance.json"), JSON.stringify({ process_id: 43, app_path: path }));
    return child = new FakeEditor();
  });
  io.command.mockImplementation(async (_: string, args: string[]) => {
    const op = args.at(-1)!;
    if (op === "quit") child.quit();
    else if (op.includes("RequestScriptReload")) return { stdout: '"requested"' };
    else if (op.includes("api.Execute")) {
      const nonce = Buffer.from(/var nonce = .*FromBase64String\("([\w+/=]+)"/.exec(op)![1]!, "base64").toString("utf8");
      appendFileSync(log, "AMO_RESIDENT_BEGIN " + nonce + "\nAMO_RESIDENT_STARTED " + nonce + "\ncase " + activeDir + "\nAMO_RESIDENT_END " + nonce + "\n" + extra);
      writeFileSync(join(activeDir, "tests.xml"), "the original runner's payload");
      return { stdout: JSON.stringify((reconnect ? "reconnect:" : "") + accepted) };
    } else if (op.includes('return "resumed"')) {
      return { stdout: JSON.stringify(reconnect) };
    } else if (op.includes('return "clean"')) return { stdout: JSON.stringify(finishing.shift() ?? "clean") };
    return { stdout: '"ready"' };
  });
  resident = new ResidentUnity();
});
afterEach(async () => {
  await resident.release();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  removeTempDir(root);
});

it("accepts only the tested built-in framework and declared official Pipeline, without installing anything", () => {
  expect(residentProjectReason(cwd)).toBeUndefined();
  const lock = join(cwd, "Packages", "packages-lock.json");
  writeFileSync(lock, JSON.stringify(locked).replace("https://packages.unity.com", "https://other.local"));
  expect(residentProjectReason(cwd)).toContain("单次");
  expect(readFileSync(lock, "utf8")).toContain("other.local");
  writeFileSync(lock, JSON.stringify(locked));
  mkdirSync(join(cwd, "Packages", "com.unity.pipeline"));
  expect(residentProjectReason(cwd)).toContain("单次");
  writeFileSync(join(cwd, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 2022.3.21f1");
  expect(residentProjectReason(cwd)).toContain("版本");
});

it("rejects unknown methods, invalid devices and unsupported PlayMode before spawning", async () => {
  expect(resident.supports({ ...launch("a"), mode: "test" })).toBe(false);
  expect(resident.supports({ ...launch("a"), method: "UnityTests.EditMode.Bad\"name" })).toBe(false);
  expect(await resident.run(runs("a"), { ...launch("a"), mode: "visual" }, async () => {})).toBe("unsupported");
  expect(resident.status).toMatchObject({ state: "closed", reason: expect.stringContaining("图形设备") });
  expect(io.spawn).not.toHaveBeenCalled();
});

it("only considers PlayMode when the existing EditorSettings reload the scene", () => {
  const path = join(cwd, "ProjectSettings", "EditorSettings.asset");
  expect(residentProjectReason(cwd, true)).toContain("单次");
  for (const options of [2, 3]) {
    writeFileSync(path, "  m_EnterPlayModeOptionsEnabled: 1\r\n  m_EnterPlayModeOptions: " + options + "\r\n");
    const original = readFileSync(path, "utf8");
    expect(residentProjectReason(cwd, true)).toContain("播放");
    expect(readFileSync(path, "utf8")).toBe(original);
  }
  writeFileSync(path, "  m_EnterPlayModeOptionsEnabled: 1\r\n  m_EnterPlayModeOptions: 1\r\n");
  expect(residentProjectReason(cwd, true)).toBeUndefined();
  writeFileSync(path, "  m_EnterPlayModeOptionsEnabled: 1\r\n  m_EnterPlayModeOptions: 0\r\n");
  expect(residentProjectReason(cwd, true)).toBeUndefined();
  unlinkSync(join(cwd, "ProjectSettings", "SceneTemplateSettings.json"));
  expect(residentProjectReason(cwd, true)).toContain("场景模板");
  expect(residentProjectReason(cwd, false)).toBeUndefined();
});

it("checks process generation before any operation, requires a genuine domain change and never interpolates raw paths", () => {
  const context: ResidentContext = { pid: 2134, generation: "unique", version: "6000.3.6f1", project: cwd };
  const path = 'a"; EditorApplication.Exit(42); //';
  const script = testScript(context, { directory: path, methods: ["A.B"], nonce: "rnd", mode: "EditMode", env: { AMO_UNITY_EVIDENCE_DIR: path } });
  expect(script).not.toContain(path);
  expect(script).not.toContain("filter.assemblyNames");
  const testAssembly = "Amo.EditMode.Tests.0123456789abcdef";
  const scoped = testScript(context, { directory: path, methods: ["A.B"], nonce: "rnd", mode: "EditMode", env: {}, testAssembly });
  expect(scoped).toContain("filter.assemblyNames = new []");
  expect(scoped).toContain(Buffer.from(testAssembly).toString("base64"));
  expect(scoped.indexOf("filter.assemblyNames")).toBeLessThan(scoped.indexOf("api.Execute"));
  expect(script.indexOf('return "foreign"')).toBeLessThan(script.indexOf("api.Execute"));
  expect(script).toContain("TestRunnerApi.SaveResultToFile");
  expect(script).toContain("SessionState.GetString(key");
  expect(script).toContain("Environment.SetEnvironmentVariable");
  expect(reloadScript(context, "run")).toContain("RequestScriptReload()");
  expect(readyScript(context, 5, "run")).toContain("AppDomain.CurrentDomain.GetData");
  expect(readyScript(context, 5, "run")).toContain("SessionState.GetString");
});

it("sets the test context before launch and requires the very same job, domain and paused first frame before a PlayMode reconnect", () => {
  const context = { pid: 43, generation: "unique", version: "6000.3.6f1", project: cwd };
  const test = { directory: cwd, methods: ["A.B"], nonce: "rnd", mode: "PlayMode" as const, env: { AMO_UNITY_RUN_ID: "run" } };
  const source = testScript(context, test);
  expect(source.indexOf('SetEnvironmentVariable("AMO_UNITY_RUN_ID"')).toBeLessThan(source.indexOf("api.Execute"));
  expect(source.indexOf("ExitingEditMode")).toBeLessThan(source.indexOf("api.Execute"));
  const resume = reconnectScript(context, test, accepted);
  const register = resume.indexOf("TestRunnerApi.RegisterTestCallback");
  for (const text of ["SessionState.GetString(key + \"/execution\"", "AppDomain.CurrentDomain.GetData(key", "!Application.isPlaying",
    "!EditorApplication.isPaused", "Time.frameCount > 1", "Environment.GetEnvironmentVariable(\"AMO_UNITY_RUN_ID\")"]) {
    expect(resume.indexOf(text)).toBeGreaterThan(0);
    expect(resume.indexOf(text)).toBeLessThan(register);
  }
  expect(register).toBeLessThan(resume.indexOf("EditorApplication.isPaused = false"));
  expect(resume).not.toContain("api.Execute");
});

const windows = it.runIf(process.platform === "win32");

it("paces only idle managed batches, suspending the idle delay for the entire test and cleanup", () => {
  const context = { pid: 43, generation: "standby", project: cwd, version: "6000.3.6f1" };
  const ready = readyScript(context, 15);
  expect(ready).toContain('var testSlot = generation + "/test";');
  expect(ready).toContain("Application.isBatchMode && !EditorApplication.isPlayingOrWillChangePlaymode && !EditorApplication.isPaused");
  expect(ready).toContain('!EditorApplication.isCompiling && !EditorApplication.isUpdating && SessionState.GetString(testSlot, "") == ""');
  expect(ready).toContain("System.Threading.Thread.Sleep(50)");
  expect(ready.indexOf('return "foreign"')).toBeLessThan(ready.indexOf("Thread.Sleep"));
  const execute = testScript(context, { mode: "EditMode", env: {}, nonce: "one", directory: root, methods: ["Group.Sample"] });
  expect(execute.indexOf("SessionState.SetString(key, nonce)")).toBeGreaterThan(0);
  expect(execute.indexOf("SessionState.SetString(key, nonce)")).toBeLessThan(execute.indexOf("api.Execute"));
  const end = finishScript(context, "one", accepted);
  expect(end.indexOf("SessionState.EraseString(key)")).toBeGreaterThan(end.indexOf("running.Invoke"));
  expect(ready + execute + end).not.toMatch(/targetFrameRate|vSyncCount|Time\.timeScale\s*=/);
});
it("only inspects the restored scene after the owning Test Runner has finished cleanup", () => {
  const script = finishScript({ pid: 43, generation: "run", version: "6000.3.6f1", project: cwd }, "nonce", accepted);
  expect(script.indexOf('return "other"')).toBeLessThan(script.indexOf("running.Invoke"));
  expect(script).toContain('GetMethod("IsRunning"');
  expect(script.indexOf("running.Invoke")).toBeLessThan(script.indexOf("delayCall"));
  expect(script.indexOf("delayCall")).toBeLessThan(script.indexOf("GetSceneAt"));
  expect(script).toContain("Time.captureDeltaTime");
  expect(script).not.toContain('SessionState.SetString(generation + "/scene"');
});

windows("prewarms with no synthetic test and dispatches to the same Editor after a verified reload", async () => {
  const started = vi.fn(async () => {});
  await resident.warm(root, launch("a"), new AbortController().signal, started);
  expect(started).toHaveBeenCalledWith(43);
  expect(resident.status).toMatchObject({ state: "idle", pid: 43, buildTarget: "win64", runId: undefined });
  expect(existsSync(join(root, "runs"))).toBe(false);
  expect(io.command.mock.calls.some(call => call[1].at(-1).includes("api.Execute"))).toBe(false);
  expect(await execute("first-real-run")).toBe("completed");
  expect(io.spawn).toHaveBeenCalledTimes(1);
  expect(io.command.mock.calls.some(call => call[1].at(-1).includes("RequestScriptReload"))).toBe(true);
  expect(readFileSync(join(runs("first-real-run"), "editor.log"), "utf8")).not.toContain("startup");
});

windows("does not declare standby ready on an interrupted handshake, and only releases its own process", async () => {
  const cancel = new AbortController();
  await expect(resident.warm(root, launch("a"), cancel.signal, async () => cancel.abort())).rejects.toThrow();
  expect(resident.status.state).toBe("closed");
  expect(child.exitCode).not.toBeNull();
  expect(existsSync(join(root, "runs"))).toBe(false);
});

windows("keeps the requested graphics Editor for three runs, waits for cleanup and reports the actual failed baseline", async () => {
  finishing = ["wait:清理中", "wait:等待编辑器更新", "clean", "clean", "clean", "dirty:timeScale 应为 1，实际 0"];
  const graphics = async (id: string) => {
    activeDir = runs(id);
    mkdirSync(activeDir, { recursive: true });
    return resident.run(activeDir, { ...launch(id), noGraphics: undefined }, async () => {});
  };
  for (const id of ["a","b","c"]) {
    await expect(graphics(id)).resolves.toBe("completed");
    expect(resident.status).toMatchObject({ state: "idle", pid: 43, runId: id });
  }
  expect(io.spawn).toHaveBeenCalledOnce();
  expect(io.spawn.mock.calls[0]![1]).not.toContain("-nographics");
  expect(resident.canReuse(launch("d"))).toBe(false);
  await expect(graphics("d")).rejects.toThrow("timeScale 应为 1，实际 0");
  expect(resident.status.state).toBe("closed");
  expect(existsSync(join(runs("d"), "tests.xml"))).toBe(true);
});

windows("reuses a single child on one project and version, freezes each log and never writes a replacement XML", async () => {
  expect(await execute("a")).toBe("completed");
  expect(resident.status).toMatchObject({ state: "idle", pid: 43, runId: "a" });
  expect(resident.canReuse(launch("b"))).toBe(true);
  expect(resident.canReuse({ ...launch("b"), commit: "b".repeat(40) })).toBe(false);
  expect(resident.canReuse({ ...launch("b"), buildTarget: "android" })).toBe(false);
  expect(resident.canReuse({ ...launch("b"), cwd: root })).toBe(false);
  expect(await execute("b")).toBe("completed");
  expect(io.spawn).toHaveBeenCalledOnce();
  const [exe, args, options] = io.spawn.mock.calls[0]!;
  expect(exe).toBe(editor);
  expect(args).toEqual(expect.arrayContaining(["-batchmode", "-nographics", "-silent-crashes", "-noAudio"]));
  for (const option of ["-job-worker-count", "-desiredWorkerCount"]) {
    expect(args.filter((arg: string) => arg === option)).toHaveLength(1);
    expect(args[args.indexOf(option) + 1]).toBe("2");
  }
  expect(args).not.toContain("-runTests");
  expect(options.windowsHide).toBe(true);
  expect(options.env.AMO_STUDIO_HOST_TOKEN).toBeUndefined();
  expect(options.env.AMO_UNITY_RUN_ID).toBeUndefined();
  expect(io.priority).toHaveBeenCalled();
  const a = readFileSync(join(runs("a"), "editor.log"), "utf8");
  const b = readFileSync(join(runs("b"), "editor.log"), "utf8");
  expect(a).toContain(runs("a")); expect(a).not.toContain(runs("b"));
  expect(b).toContain(runs("b")); expect(b).not.toContain(runs("a"));
  expect(readFileSync(join(runs("b"), "tests.xml"), "utf8")).toBe("the original runner's payload");
  for (const [, argv] of io.command.mock.calls) expect(argv).toEqual(expect.arrayContaining(["--project-path", cwd, "--pid", "43"]));
  expect(io.command.mock.calls.some(([, argv]) => argv.at(-1).includes("RequestScriptReload"))).toBe(true);
  const next = { ...launch("c"), commit: "b".repeat(40) };
  expect(await resident.repin(next, launch("a").commit, async () => {})).toBe(true);
  expect(resident.canReuse(launch("a"))).toBe(false);
  expect(resident.canReuse(next)).toBe(true);
  activeDir = runs("c");
  mkdirSync(activeDir);
  await resident.run(activeDir, next, async () => {});
  expect(io.spawn).toHaveBeenCalledOnce();
  expect(io.command.mock.calls.filter(([, argv]) => argv.at(-1).includes("RequestScriptReload"))).toHaveLength(2);
  await resident.release();
  expect(child.kill).not.toHaveBeenCalled();
  expect(resident.status.state).toBe("closed");
});

windows("never contacts a different interactive Editor, even during disposal", async () => {
  await execute("a");
  advertise(44, "editor");
  expect(resident.canReuse(launch("a"))).toBe(false);
  io.command.mockClear();
  await resident.release();
  expect(io.command).not.toHaveBeenCalled();
  expect(child.kill).toHaveBeenCalledOnce();
});

windows("uses a graphics batch for visual PlayMode and leaves the desktop out of the request", async () => {
  writeFileSync(join(cwd, "ProjectSettings", "EditorSettings.asset"), "  m_EnterPlayModeOptionsEnabled: 1\n  m_EnterPlayModeOptions: 1\n");
  const spec: UnityLaunch = { ...launch("a"), mode: "visual", method: "UnityTests.PlayMode.Group.Widget.Render", noGraphics: undefined,
    recipe: { kind: "sequence", args: ["-batchmode", "-runTests", "-testPlatform", "PlayMode", "-testFilter", "$test"], waitForCompletion: false } };
  activeDir = runs("a");
  mkdirSync(activeDir, { recursive: true });
  expect(await resident.run(activeDir, spec, async () => {})).toBe("completed");
  expect(io.spawn.mock.calls[0]![1]).not.toContain("-nographics");
  const request = io.command.mock.calls.find(([, args]) => args.at(-1).includes("api.Execute"))![1].at(-1);
  expect(request).toContain("TestMode.PlayMode");
  expect(request).toContain("options != EnterPlayModeOptions.DisableDomainReload");
  expect(request).not.toContain("EditorSettings.enterPlayModeOptions =");
  expect(resident.canReuse(launch("b"))).toBe(false);
});

windows("a stale reconnect cannot run the next test, or retry it as a new single batch", async () => {
  await execute("a");
  io.command.mockResolvedValueOnce({ stdout: '"requested"' }).mockResolvedValueOnce({ stdout: '"unconfirmed"' });
  await expect(execute("b")).rejects.toThrow("初始状态");
  expect(existsSync(join(runs("b"), "tests.xml"))).toBe(false);
  expect(resident.status.state).toBe("closed");
  expect(io.spawn).toHaveBeenCalledOnce();
});

windows("cancellation at admission shuts down only the launched child", async () => {
  const abort = new AbortController();
  const dir = runs("a");
  mkdirSync(dir, { recursive: true });
  await expect(resident.run(dir, launch("a"), async () => abort.abort(), abort.signal)).rejects.toThrow("取消");
  expect(resident.status.state).toBe("closed");
  expect(child.exitCode).toBe(0);
  expect(existsSync(join(dir, "tests.xml"))).toBe(false);
});

windows("rejects delayed visual output outside this run and retires the instance", async () => {
  extra = "AMO_UNITY_CHECK late receipt\n";
  await expect(execute("a")).rejects.toThrow("其他轮次");
  expect(resident.status.state).toBe("closed");
});

windows("rejects whitespace-prefixed trailing markers even when the report reader would trim them", async () => {
  extra = "  AMO_UNITY_RUN_COMPLETE\n";
  await expect(execute("a")).rejects.toThrow("其他轮次");
  expect(resident.status.state).toBe("closed");
});

windows("discards the process on an interrupted Git handoff and cannot use the previous assembly", async () => {
  await execute("a");
  const target = { ...launch("b"), commit: "b".repeat(40) };
  const path = "Assets/Editor/Example.cs", guid = "e".repeat(32);
  mkdirSync(join(cwd, "Assets/Editor"), { recursive: true });
  writeFileSync(join(cwd, path), "abc");
  writeFileSync(join(cwd, path + ".meta"), "guid: " + guid + "\n");
  io.command.mockResolvedValueOnce({ stdout: JSON.stringify([{ path, guid, assembly: "Sample", loaded: accepted, dependency: "1".repeat(32),
    hash: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" }]) });
  io.command.mockResolvedValueOnce({ stdout: '"frozen"' });
  const sync = vi.fn(async () => { throw new Error("incomplete sync"); });
  expect(await resident.transition(target, launch("a").commit, [path], sync)).toBe(false);
  expect(sync).toHaveBeenCalledOnce();
  expect(child.exitCode).toBe(0);
  expect(resident.canReuse(launch("a"))).toBe(false);
  expect(resident.canReuse(target)).toBe(false);
  expect(resident.status.reason).toContain("新版本");
});

windows("never authorizes a concurrent dispatch or a handoff while the active request is being canceled", async () => {
  const abort = new AbortController();
  const dir = runs("a");
  mkdirSync(dir, { recursive: true });
  const sync = vi.fn(async () => {});
  let state: string | undefined;
  await expect(resident.run(dir, launch("a"), async () => {
    state = resident.status.state;
    await expect(execute("b")).rejects.toThrow("正在运行");
    abort.abort();
    await resident.transition({ ...launch("b"), commit: "b".repeat(40) }, launch("a").commit, ["Assets/X.cs"], sync);
  }, abort.signal)).rejects.toThrow("取消");
  expect(state).toBe("running");
  expect(sync).not.toHaveBeenCalled();
  expect(io.spawn).toHaveBeenCalledOnce();
  expect(child.exitCode).toBe(0);
});

windows.each(["late", "other", "wrong-context", "unconfirmed", "resumed"])("accepts only the verified reconnect receipt (%s)", async reply => {
  writeFileSync(join(cwd, "ProjectSettings", "EditorSettings.asset"), "  m_EnterPlayModeOptionsEnabled: 1\n  m_EnterPlayModeOptions: 0\n");
  const spec: UnityLaunch = { ...launch("a"), mode: "test", method: "UnityTests.PlayMode.Group.Widget.Render",
    recipe: { kind: "test", args: ["-batchmode", "-runTests", "-testPlatform", "PlayMode", "-testFilter", "$test"], waitForCompletion: false } };
  activeDir = runs("a");
  mkdirSync(activeDir, { recursive: true });
  reconnect = reply;
  const result = resident.run(activeDir, spec, async () => {});
  if (reply === "resumed") await expect(result).resolves.toBe("completed");
  else {
    await expect(result).rejects.toThrow("首帧");
    expect(resident.status.state).toBe("closed");
  }
  expect(io.command.mock.calls.filter(([, argv]) => argv.at(-1).includes("api.Execute"))).toHaveLength(1);
});
