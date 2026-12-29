import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { removeTempDir, TINY_PNG_BASE64 } from "@amo-studio/testkit";
import { Store } from "../../store/store.js";
import { REVIEW_RUNS_KEY } from "../../store/review-checkouts.js";
import { reviewGit } from "../repository/review-repository.js";
import { pauseUnity } from "./acceptance-settings.js";
import { BackgroundUnity } from "./background.js";
import * as sequence from "./shared-sequence.js";
import { ResidentUnity } from "./resident-unity.js";
import { bindUnityTestPlugin } from "./plugin.test-support.js";
import { UnityVerification } from "./task-review.js";
import type { UnityReviewRun } from "./shared-review.js";
import { freezeWorkingSnapshot, isWorkingSnapshotValid } from "./working-snapshot.js";
import { SNAPSHOT_LEASES_KEY } from "./working-snapshot-leases.js";
import { standbyProjects } from "./standby.js";

let root: string, repo: string, head: string, workspaceId: string, session: string;
let store: Store, plugin: ReturnType<typeof bindUnityTestPlugin>, verification: UnityVerification;
const script = "Assets/Panel.cs";
const siblingScript = "Assets/Hud.cs";
const git = (...args: string[]) => reviewGit(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", ...args]).trim();
const refs = () => git("for-each-ref", "--format=%(objectname)", "refs/amo-verify/");
const runs = () => JSON.parse(store.getKv(REVIEW_RUNS_KEY)?.value ?? "[]") as UnityReviewRun[];

function localSession(status: "running" | "idle" = "idle", taskId = store.createTask({ title: "面板", workspaceId }).id) {
  return store.createSession({ workspaceId, taskId, topicId: null, parentId: null, kind: "main", runtime: "codex", runtimeRef: null,
    status, title: "快照", profileId: "test", writer: "workbench", options: { permission: "workspace-write" } }).id;
}

function recordedEdit(sessionId: string, path: string) {
  store.appendItem({ id: randomUUID(), sessionId, type: "tool", name: "edit", kind: "edit", status: "completed", summary: "edit",
    createdAt: new Date().toISOString(), files: [{ path, change: "update", added: 1, removed: 1 }] });
}

async function start(caller = session, snapshotPaths = [script]) {
  const result = await verification.verifyUnityForTask(caller, { action: "start", mode: "compile", method: "", commit: head, snapshotPaths });
  if (!("runId" in result) || !result.runId) throw new Error("个人验收未返回运行编号");
  expect(result).toMatchObject({ source: "working-tree-snapshot", ephemeral: true, head });
  expect(result.commit).not.toBe(head);
  return { runId: result.runId, commit: result.commit };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-snapshot-"));
  repo = join(root, "unity");
  for (const child of ["Assets", "ProjectSettings", "Packages"]) mkdirSync(join(repo, child), { recursive: true });
  writeFileSync(join(repo, "ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.0.30f1\n");
  writeFileSync(join(repo, "Packages/manifest.json"), '{"dependencies":{}}');
  writeFileSync(join(repo, script), "class Panel {}\n");
  writeFileSync(join(repo, script + ".meta"), "guid: 1234567890abcdef1234567890abcdef\n");
  writeFileSync(join(repo, siblingScript), "class Hud {}\n");
  writeFileSync(join(repo, siblingScript + ".meta"), "guid: 1234567890abcdef1234567890abcdee\n");
  git("init", "-qb", "main");
  git("config", "core.autocrlf", "false");
  git("add", ".");
  git("commit", "-qm", "baseline");
  head = git("rev-parse", "HEAD");
  writeFileSync(join(repo, script), "class Panel { int number = 1; }\n");
  const editor = join(root, "Unity.exe");
  writeFileSync(editor, "inert fixture");
  vi.stubEnv("AMO_STUDIO_UNITY_EDITOR", editor);
  store = new Store(join(root, "studio.db"));
  plugin = bindUnityTestPlugin(store);
  pauseUnity(store, true);
  verification = new UnityVerification(store);
  workspaceId = store.addWorkspace({ name: "Unity", path: repo }).id;
  session = localSession();
  // The actual Host, Git index, isolation tree and verification plugin stay in use. Never reserve or spawn a real Editor.
  vi.spyOn(BackgroundUnity.prototype, "reserve").mockResolvedValue(undefined);
  vi.spyOn(BackgroundUnity.prototype, "reserveCleanup").mockResolvedValue(undefined);
  vi.spyOn(BackgroundUnity.prototype, "start").mockImplementation((dir, _run, spec) => {
    writeFileSync(join(dir, "editor.log"), "verified " + spec.commit);
    writeFileSync(join(dir, "status.json"), JSON.stringify({ state: "ready", evidence: {
      nunitPassed: false, logVerified: true, completion: false, assertions: null, video: false,
    } }));
  });
});

afterEach(async () => {
  await verification.reviews.stop();
  await plugin.stop();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  store.close();
  removeTempDir(root);
});

it.runIf(process.platform === "win32")("imports a fresh Library before testing, restores the frozen tree and skips the warm-up on the next request", async () => {
  writeFileSync(join(repo, script), "class Panel {}\n");
  vi.spyOn(ResidentUnity.prototype, "supports").mockReturnValue(true);
  const warm = vi.spyOn(sequence, "runSequenceEditor").mockImplementation(async (dir, spec, test) => {
    expect(test).toBeUndefined();
    expect(spec.method).toBeUndefined();
    expect(spec.recipe).toMatchObject({ kind: "compile", args: expect.arrayContaining(["-batchmode", "-quit"]) });
    expect(verification.reviews.consoleState().stage).toContain("首次导入");
    mkdirSync(join(spec.cwd, "Library"), { recursive: true });
    writeFileSync(join(spec.cwd, "Library/ArtifactDB"), "imported");
    writeFileSync(join(dir, "editor.log"), "NullReferenceException: test\nNullReferenceException: test\nApplication.AssetDatabase Initial Refresh End\n");
    writeFileSync(join(spec.cwd, script), "rewritten by import");
  });
  const begin = vi.mocked(BackgroundUnity.prototype.start).mockImplementation((dir) => {
    writeFileSync(join(dir, "editor.log"), "test finished");
    writeFileSync(join(dir, "status.json"), JSON.stringify({ state: "ready", evidence: {
      nunitPassed: true, logVerified: true, completion: false, assertions: null,
    } }));
  });
  const input = { action: "start", mode: "editmode", method: "UnityTests.EditMode.Panel.Verify", commit: head, rerun: true } as const;
  await verification.verifyUnityForTask(session, input);
  await verification.reviews.control({ action: "resume" });
  await vi.waitFor(() => expect(["failed", "ready"]).toContain(runs()[0]?.state), { timeout: 25_000 });
  expect(runs()[0]?.state, runs()[0]?.message).toBe("ready");
  expect(warm).toHaveBeenCalledTimes(1);
  expect(begin).toHaveBeenCalledTimes(1);
  expect(runs()[0]?.timings?.warmupMs).toBeGreaterThan(0);
  expect(runs()[0]?.warmup).toEqual({ exceptionLines: 2, firstException: "NullReferenceException" });
  const historical = verification.reviews.consoleState().history.find(row => row.id === runs()[0]?.id);
  expect(historical?.warmupDirectory).toBe(warm.mock.calls[0]![0]);
  expect(historical?.warmup?.exceptionLines).toBe(2);
  const cwd = begin.mock.calls[0]![2].cwd;
  expect(readFileSync(join(cwd, script), "utf8").trim()).toBe("class Panel {}");
  expect(readFileSync(join(cwd, "Library/ArtifactDB"), "utf8")).toBe("imported");
  await verification.verifyUnityForTask(session, input);
  await vi.waitFor(() => expect(runs()[1]?.state, runs()[1]?.message).toBe("ready"), { timeout: 25_000 });
  expect(warm).toHaveBeenCalledTimes(1);
  expect(begin).toHaveBeenCalledTimes(2);
  expect(runs()[1]?.timings?.warmupMs).toBeUndefined();
}, 60_000);

it.runIf(process.platform === "win32").each(["stop", "no-cache", "import-failed", "candidate-changed", "empty-log", "compiler-error"])("never dispatches a test after a failed or interrupted first import (%s)", async scenario => {
  writeFileSync(join(repo, script), "class Panel {}\n");
  vi.spyOn(ResidentUnity.prototype, "supports").mockReturnValue(true);
  const warm = vi.spyOn(sequence, "runSequenceEditor").mockImplementation(async (dir, spec, _, _started, signal) => {
    writeFileSync(join(dir, "editor.log"), scenario === "empty-log" ? "" : scenario === "compiler-error" ? "Panel.cs(2,1): error CS1002: expected" : "import");
    if (scenario === "stop") {
      await verification.reviews.control({ action: "stop", runId: spec.runId! });
      signal!.throwIfAborted();
    }
    if (scenario === "import-failed") throw new Error("模拟编译器退出");
    if (scenario === "candidate-changed") {
      mkdirSync(join(spec.cwd, "Library"), { recursive: true });
      writeFileSync(join(spec.cwd, "Library/ArtifactDB"), "cache");
      writeFileSync(join(repo, script), "class Different {}\n");
    }
  });
  await verification.verifyUnityForTask(session, { action: "start", mode: "editmode", method: "UnityTests.EditMode.Panel.Verify", commit: head });
  await verification.reviews.control({ action: "resume" });
  await vi.waitFor(() => expect(runs()[0]?.state).toBe("failed"), { timeout: 25_000 });
  expect(warm).toHaveBeenCalledOnce();
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
  const row = runs()[0]!;
  if (scenario === "stop") {
    expect(row.canceled).toBe(true);
    expect(verification.reviews.consoleState().paused).toBe(true);
  } else {
    expect(row.failureStage).toBe("environment");
    const reason = { "no-cache": "未生成有效", "candidate-changed": "版本已变化", "empty-log": "未取得", "compiler-error": "编译或环境错误", "import-failed": "模拟编译器退出" };
    expect(row.message).toContain(reason[scenario as keyof typeof reason]);
  }
}, 40_000);

it.runIf(process.platform === "win32")("retains a clean assertion failure for the next request and retires the same worker on a checkout mismatch", async () => {
  writeFileSync(join(repo, script), "class Panel {}\n");
  let live: BackgroundUnity["status"] = { state: "closed" };
  vi.spyOn(BackgroundUnity.prototype, "status", "get").mockImplementation(() => live);
  vi.spyOn(BackgroundUnity.prototype, "idle").mockImplementation(() => {});
  const release = vi.spyOn(BackgroundUnity.prototype, "release").mockImplementation(async () => { live = { state: "closed" }; });
  vi.spyOn(ResidentUnity.prototype, "canReuse").mockReturnValue(true);
  vi.spyOn(ResidentUnity.prototype, "supports").mockImplementation(() => !!live.pid);
  vi.mocked(BackgroundUnity.prototype.start).mockImplementation((dir, run, spec) => {
    const reused = live.state === "idle";
    live = { state: "idle", pid: 43, started: 120, runId: run.id, cwd: spec.cwd, editor: spec.editor };
    writeFileSync(join(dir, "editor.log"), "fixture");
    writeFileSync(join(dir, "status.json"), JSON.stringify({ state: "failed", message: "EditMode 用例失败", report: {
      execution: reused ? "reused" : "resident", pid: 43, environment: "passed", nunit: "failed",
    }, evidence: { nunitPassed: false, logVerified: false, completion: false, assertions: null } }));
    if (reused) writeFileSync(join(spec.cwd, script), "class UnexpectedInput {}\n");
  });
  const input = { action: "start", mode: "editmode", method: "UnityTests.EditMode.Panel.Verify", commit: head } as const;
  await verification.verifyUnityForTask(session, input);
  await verification.reviews.control({ action: "resume" });
  await vi.waitFor(() => expect(runs()[0]?.state).toBe("failed"), { timeout: 25_000 });
  expect(runs()[0]).toMatchObject({ resident: true, report: { nunit: "failed", environment: "passed", execution: "resident" } });
  expect(release).not.toHaveBeenCalled();
  await verification.verifyUnityForTask(session, input);
  await vi.waitFor(() => expect(runs()[1]?.state).toBe("failed"), { timeout: 25_000 });
  expect(runs()[1]).toMatchObject({ resident: true, failureStage: "environment", report: { nunit: "failed", execution: "reused", released: true } });
  expect(runs()[1]?.message).toContain("Panel.cs");
  expect(release).toHaveBeenCalledOnce();
  expect(git("status", "--porcelain")).toBe("");
}, 60_000);

it.runIf(process.platform === "win32")("rejects a bad frame clock without retiring a verified resident, but refuses a dirty tree on the next attempt", async () => {
  writeFileSync(join(repo, script), "class Panel {}\n");
  let live: BackgroundUnity["status"] = { state: "closed" };
  vi.spyOn(BackgroundUnity.prototype, "status", "get").mockImplementation(() => live);
  vi.spyOn(BackgroundUnity.prototype, "idle").mockImplementation(() => {});
  const release = vi.spyOn(BackgroundUnity.prototype, "release").mockImplementation(async () => { live = { state: "closed" }; });
  vi.spyOn(ResidentUnity.prototype, "canReuse").mockImplementation(() => !!live.pid);
  vi.spyOn(ResidentUnity.prototype, "supports").mockImplementation(() => !!live.pid);
  vi.mocked(BackgroundUnity.prototype.start).mockImplementation((dir, run, spec) => {
    const reused = !!live.pid;
    live = { state: "idle", pid: 77, started: 100, runId: run.id, cwd: spec.cwd, editor: spec.editor };
    writeFileSync(join(dir, "editor.log"), "this round " + run.id);
    writeFileSync(join(dir, "status.json"), JSON.stringify({ state: "failed", message: "第 1 行时间不符", visualFailure: "sampling",
      report: { execution: reused ? "reused" : "resident", pid: 77, environment: "passed", nunit: "passed", visual: "failed",
        visualIssue: "第 1 行时间不符", assertions: { state: "passed", total: 1, passed: 1 } },
      evidence: { nunitPassed: true, logVerified: false, completion: false, assertions: { count: 1, complete: true, passed: true } } }));
    if (reused) writeFileSync(join(spec.cwd, script), "class UnexpectedInput {}\n");
  });
  const input = { action: "start", mode: "visual", method: "UnityTests.PlayMode.Panel.Render", commit: head, criteria: [{ criterion: "刷新" }], rerun: true } as const;
  const startVisual = () => verification.verifyUnityForTask(session, { ...input, criteria: [...input.criteria] });
  await startVisual();
  await verification.reviews.control({ action: "resume" });
  await vi.waitFor(() => expect(runs()[0]?.state).toBe("failed"), { timeout: 25_000 });
  expect(runs()[0]?.report).toMatchObject({ environment: "passed", nunit: "passed", visual: "failed" });
  expect(runs()[0]?.image).toBeUndefined();
  expect(runs()[0]?.report?.released).toBe(false);
  expect(release).not.toHaveBeenCalled();
  await startVisual();
  await vi.waitFor(() => expect(runs()[1]?.state).toBe("failed"), { timeout: 25_000 });
  expect(runs()[1]).toMatchObject({ failureStage: "environment", report: { execution: "reused", visual: "failed", environment: "failed", released: true } });
  expect(runs()[1]?.message).toContain("Panel.cs");
  expect(release).toHaveBeenCalledOnce();
}, 60_000);

it.runIf(process.platform === "win32")("runs a fresh personal check on demand while coalescing duplicate in-flight requests", async () => {
  writeFileSync(join(repo, script), "class Panel {}\n");
  const submit = async (rerun?: true) => {
    const reply = await verification.verifyUnityForTask(session, { action: "start", mode: "compile", method: "", commit: head, rerun });
    if (!("runId" in reply)) throw new Error("missing run");
    return reply.runId;
  };
  const first = await submit();
  await verification.reviews.control({ action: "resume" });
  await vi.waitFor(() => expect(runs()[0]?.state).toBe("ready"), { timeout: 25_000 });
  expect(await submit()).toBe(first);
  await verification.reviews.control({ action: "pause" });
  const second = await submit(true);
  expect(second).not.toBe(first);
  expect(await submit(true)).toBe(second);
  await verification.reviews.control({ action: "resume" });
  await vi.waitFor(() => expect(runs()[1]?.state).toBe("ready"), { timeout: 25_000 });
  expect(BackgroundUnity.prototype.start).toHaveBeenCalledTimes(2);
  expect(runs().map(run => run.id)).toEqual([first, second]);
}, 60_000);

const externalFile = "UnityTests/EditMode/PanelTests.cs";
const externalBody = "namespace UnityTests.EditMode { class PanelTests { [NUnit.Framework.Test] public void Run() {} } }";
function standalone() {
  mkdirSync(join(repo, "UnityTests/EditMode"), { recursive: true });
  writeFileSync(join(repo, externalFile), externalBody);
  return { action: "start" as const, mode: "editmode" as const, method: "UnityTests.EditMode.UnityTests.EditMode.PanelTests.Run",
    commit: head, businessSource: "head" as const, testSource: { file: externalFile, assemblyReferences: ["Game.Runtime"] } };
}

it.runIf(process.platform === "win32")("refuses packaging in standalone tests before queueing or launching a background Editor", async () => {
  const input = standalone();
  for (const call of ["AddressableAssetSettings.BuildPlayerContent(out var result)", "BuildPipeline.BuildPlayer(options)", "ContentPipeline.BuildAssetBundles(args)"]) {
    writeFileSync(join(repo, externalFile), externalBody.replace("Run() {}", "Run() { " + call + "; }"));
    await expect(verification.verifyUnityForTask(session, input)).rejects.toThrow(/打包验证只允许在前台/);
  }
  expect(runs()).toHaveLength(0);
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
  expect(refs()).toBe("");
}, 35_000);

it.runIf(process.platform === "win32")("blocks a packaging test even on a one-off switch to background, before reserving the Editor", async () => {
  await verification.reviews.control({ action: "configure", source: "personal", mode: "foreground", revision: 0 });
  writeFileSync(join(repo, script), "namespace Game; class Panel { public void Verify() { AddressableAssetSettings.BuildPlayerContent(); } }");
  const input = { action: "start" as const, mode: "editmode" as const, method: "UnityTests.EditMode.Game.Panel.Verify",
    commit: head, snapshotPaths: [script], editModeFile: script };
  const result = await verification.verifyUnityForTask(session, input);
  if (!("runId" in result) || !result.runId) throw new Error("missing run");
  await verification.reviews.control({ action: "background", runId: result.runId });
  await vi.waitFor(() => expect(runs()[0]).toMatchObject({
    state: "failed", failureStage: "candidate", message: expect.stringContaining("打包验证只允许在前台"),
  }), { timeout: 15_000 });
  expect(runs()[0]?.project).toBeUndefined();
  expect(BackgroundUnity.prototype.reserve).not.toHaveBeenCalled();
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
}, 35_000);

it.runIf(process.platform === "win32")("keeps a personal freeze across unrelated commits and deduplicates active and completed requests", async () => {
  const base = head, first = await start();
  await vi.waitFor(() => expect(runs()[0]?.screenedCommit).toBe(first.commit), { timeout: 15_000 });
  const advance = (file: string) => {
    writeFileSync(join(repo, file), "notes");
    git("add", file);
    git("commit", "-qm", "independent change");
    head = git("rev-parse", "HEAD");
  };
  advance("README.md");
  expect(await verification.verifyUnityForTask(session, { action: "start", mode: "compile", method: "", commit: head, snapshotPaths: [script] }))
    .toMatchObject({ runId: first.runId, commit: first.commit, head: base, currentHead: head, existingRun: true });
  expect(refs()).toBe(first.commit);
  const launch = vi.mocked(BackgroundUnity.prototype.start), publish = launch.getMockImplementation()!;
  launch.mockImplementationOnce((...args) => {
    mkdirSync(join(repo, "UnityTests/EditMode"), { recursive: true });
    advance("UnityTests/EditMode/Other.cs");
    return publish(...args);
  });
  await verification.reviews.control({ action: "resume" });
  await vi.waitFor(() => expect(runs()[0]?.state).toBe("ready"), { timeout: 30_000 });
  await verification.reviews.snapshots.drain();
  expect(refs()).toBe("");
  expect(await verification.verifyUnityForTask(session, { action: "status", runId: first.runId })).toMatchObject({
    head: base, currentHead: head, matchesWorkingTree: true, commit: first.commit, outcome: { id: first.runId, state: "ready" },
  });
  const request = { action: "start" as const, mode: "compile" as const, method: "", commit: head, snapshotPaths: [script] };
  expect(await verification.verifyUnityForTask(session, request)).toMatchObject({
    runId: first.runId, currentHead: head, head: base, existingRun: true, commit: first.commit,
  });
  expect(launch).toHaveBeenCalledOnce();
  expect(refs()).toBe("");
  await verification.reviews.control({ action: "pause" });
  await verification.verifyUnityForTask(session, { ...request, rerun: true });
  expect(runs()).toHaveLength(2);
  expect(runs()[1]!.id).not.toEqual(first.runId);
  expect(runs()[1]!.snapshot?.head).toBe(head);
  writeFileSync(join(repo, script), "class Panel { int number = 3; }\n");
  expect(await verification.verifyUnityForTask(session, { action: "status", runId: first.runId })).toMatchObject({ matchesWorkingTree: false });
  expect(await start()).not.toEqual(first);
  expect(runs()).toHaveLength(3);
  await vi.waitFor(() => expect(runs()[2]?.screenedCommit).toBe(runs()[2]?.commit), { timeout: 15_000 });
  expect(runs()[1]?.state).toBe("queued");
}, 100_000);

it.runIf(process.platform === "win32").each(["ready", "failed"] as const)("exposes only this session's %s EditMode renders as diagnostics without certifying visual acceptance", async state => {
  vi.spyOn(ResidentUnity.prototype, "supports").mockReturnValue(false);
  const paths: string[] = [];
  vi.mocked(BackgroundUnity.prototype.start).mockImplementation((dir, _run, spec) => {
    mkdirSync(join(dir, "frames"), { recursive: true });
    for (const name of ["frame-0000.png", "frame-0001.png"]) {
      const path = join(dir, "frames", name);
      writeFileSync(path, Buffer.from(TINY_PNG_BASE64, "base64"));
      paths.push(path);
    }
    if (state === "ready") writeFileSync(join(dir, "screenshots.json"), JSON.stringify(["打开", "点击"]));
    writeFileSync(join(dir, "tests.xml"), "<test-run/>");
    writeFileSync(join(dir, "editor.log"), "fixture");
    writeFileSync(join(dir, "status.json"), JSON.stringify({ state, verifiedAssembly: spec.testAssembly,
      evidence: { nunitPassed: state === "ready", logVerified: true, completion: false, assertions: null } }));
  });
  await verification.verifyUnityForTask(session, standalone());
  await verification.reviews.control({ action: "resume" });
  await vi.waitFor(() => expect(runs()[0]?.state).toBe(state), { timeout: 30_000 });
  const run = runs()[0]!;
  const request = { action: "status", runId: run.id } as const;
  const status = await verification.verifyUnityForTask(session, request);
  expect(paths).toHaveLength(2);
  expect(status).toMatchObject({ screenshotPaths: paths, screenshotNote: expect.stringContaining("未做正式画面验收"),
    outcome: { state, complete: state === "ready", id: run.id } });
  if (state === "failed") expect(status).toMatchObject({ screenshotNote: expect.stringContaining("可能只覆盖部分步骤") });
  expect(status).not.toHaveProperty("imagePath", expect.any(String));
  expect(verification.reviews.proof(run)).toBeUndefined();
  await expect(verification.verifyUnityForTask(localSession("idle", run.taskId), request)).rejects.toThrow();
  writeFileSync(paths[1]!, "broken");
  expect(await verification.verifyUnityForTask(session, request)).toMatchObject({ screenshotPaths: undefined, outcome: { state, complete: state === "ready" } });
}, 60_000);

it.runIf(process.platform === "win32")("never returns a previous EditMode pass after its NUnit receipt is removed", async () => {
  const input = standalone();
  vi.spyOn(ResidentUnity.prototype, "supports").mockReturnValue(false);
  let xml = "";
  vi.mocked(BackgroundUnity.prototype.start).mockImplementation((dir, _run, spec) => {
    xml = join(dir, "tests.xml");
    writeFileSync(xml, "<test-run/>");
    writeFileSync(join(dir, "editor.log"), "fixture");
    writeFileSync(join(dir, "status.json"), JSON.stringify({ state: "ready", verifiedAssembly: spec.testAssembly,
      evidence: { nunitPassed: true, logVerified: true, completion: false, assertions: null } }));
  });
  await verification.verifyUnityForTask(session, input);
  await verification.reviews.control({ action: "resume" });
  await vi.waitFor(() => expect(runs()[0]?.state).toBe("ready"), { timeout: 30_000 });
  await verification.reviews.control({ action: "pause" });
  await verification.reviews.snapshots.drain();
  expect(await verification.verifyUnityForTask(session, input)).toMatchObject({ existingRun: true, runId: runs()[0]?.id });
  writeFileSync(xml, "");
  await verification.verifyUnityForTask(session, input);
  expect(runs().map(row => row.state)).toEqual(["ready", "queued"]);
}, 60_000);

it.runIf(process.platform === "win32")("drops only obsolete requests in the same scope after new inputs pass screening", async () => {
  const first = await start();
  await vi.waitFor(() => expect(runs()[0]?.screenedCommit).toBe(first.commit), { timeout: 15_000 });
  writeFileSync(join(repo, siblingScript), "class Hud { int score; }");
  const sibling = await start(session, [siblingScript]);
  await vi.waitFor(() => expect(runs()[1]?.screenedCommit).toBe(sibling.commit), { timeout: 15_000 });
  writeFileSync(join(repo, script), "class Panel { int number = 4; }");
  const last = await start();
  await vi.waitFor(() => expect(runs()[0]?.accounting?.invalidatedAt).toBe("queue"), { timeout: 15_000 });
  expect(runs().map(row => row.state)).toEqual(["failed", "queued", "queued"]);
  expect(runs()[2]?.screenedCommit).toBe(last.commit);
  await verification.reviews.snapshots.drain();
  expect(refs().split(/\r?\n/).sort()).toEqual([sibling.commit, last.commit].sort());
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
}, 60_000);

it.runIf(process.platform === "win32")("retires only an invalidated waiting snapshot when the next baseline passes screening", async () => {
  const old = await start();
  await vi.waitFor(() => expect(runs()[0]?.screenedCommit).toBe(old.commit), { timeout: 15_000 });
  writeFileSync(join(repo, siblingScript), "class Hud { public int Health; }");
  git("add", siblingScript);
  git("commit", "-qm", "change another Unity input");
  head = git("rev-parse", "HEAD");
  await verification.verifyUnityForTask(localSession(), standalone());
  await vi.waitFor(() => expect(runs()[0]?.state).toBe("failed"), { timeout: 15_000 });
  expect(runs()[0]?.message).toContain("移出队列");
  expect(runs()[0]?.accounting?.invalidatedAt).toBe("queue");
  expect(runs()[0]?.accounting?.elapsedMs).toBeGreaterThan(0);
  expect(runs()[1]).toMatchObject({ state: "queued", snapshot: { head } });
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
}, 45_000);

it.runIf(process.platform === "win32")("reports invalidated execution and the subsequent attempt without counting a changed input as an identical request", async () => {
  const launch = vi.mocked(BackgroundUnity.prototype.start), publish = launch.getMockImplementation()!;
  launch.mockImplementationOnce((...args) => {
    writeFileSync(join(repo, "README.md"), "notes");
    git("add", "README.md");
    git("commit", "-qm", "docs");
    head = git("rev-parse", "HEAD");
    writeFileSync(join(repo, script), "class Panel { public int Value; }");
    return publish(...args);
  });
  const first = await start();
  await verification.reviews.control({ action: "resume" });
  await vi.waitFor(() => expect(runs()[0]?.state).toBe("failed"), { timeout: 30_000 });
  const stale = runs()[0]!;
  expect(stale.accounting?.invalidatedAt).toBe("execution");
  expect(stale.timings?.freezeMs).toBeGreaterThan(0);
  const second = await start();
  await vi.waitFor(() => expect(runs()[1]?.state).toBe("ready"), { timeout: 30_000 });
  const refreshed = runs()[1]!;
  expect(refreshed.accounting).toMatchObject({ retryOf: first.runId, previousElapsedMs: stale.accounting!.elapsedMs });
  expect(refreshed.accounting!.elapsedMs).toBeGreaterThanOrEqual(refreshed.accounting!.finalizeMs!);
  expect(verification.reviews.consoleState().history.find(r => r.id === second.runId)?.accounting).toEqual(refreshed.accounting);
  expect(launch).toHaveBeenCalledTimes(2);
}, 75_000);

it.runIf(process.platform === "win32")("screens a second frozen input while an installed standalone assembly still owns the checkout", async () => {
  vi.spyOn(ResidentUnity.prototype, "supports").mockReturnValue(false);
  const launch = vi.mocked(BackgroundUnity.prototype.start).mockImplementation(() => {});
  const first = await verification.verifyUnityForTask(session, standalone());
  await verification.reviews.control({ action: "resume" });
  await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1), { timeout: 20_000 });
  const row = runs()[0]!;
  expect(row.cleanup).toBeDefined();
  expect(first).toMatchObject({ runId: row.id });
  const second = await start(localSession());
  await vi.waitFor(() => expect(runs()[1]).toMatchObject({ id: second.runId, state: "queued", screenedCommit: second.commit }), { timeout: 15_000 });
  expect(runs()[0]?.cleanup).toEqual(row.cleanup);
  expect(launch).toHaveBeenCalledTimes(1);
  expect(readFileSync(join(row.project!, row.unityTestSource!), "utf8").trim()).toBe(externalBody);
}, 45_000);

it.runIf(process.platform === "win32")("cycles two frozen tests through one resident, falling back to a closed checkout on an unconfirmed unload", async () => {
  const resident = verification.reviews["background"].resident;
  let current: typeof resident.status = { state: "closed" }, loaded = "";
  vi.spyOn(BackgroundUnity.prototype, "idle").mockImplementation(() => {});
  vi.spyOn(resident, "status", "get").mockImplementation(() => current);
  vi.spyOn(resident, "supports").mockImplementation(() => !!current.pid);
  vi.spyOn(resident, "canReuse").mockImplementation(target => !!current.pid && loaded === target.commit);
  vi.spyOn(resident, "reuseProblem").mockImplementation(target => target.commit === loaded ? undefined : "wrong version");
  const release = vi.spyOn(resident, "release").mockImplementation(async () => { current = { state: "closed" }; });
  const moves: string[] = [];
  vi.spyOn(resident, "transition").mockImplementation(async (target, prior, paths, sync, change) => {
    if (loaded !== prior || !change || paths.at(-1) !== change.projectedFile) throw new Error("unverified source");
    await sync();
    moves.push(change.remove ? "remove" : "install");
    loaded = target.commit;
    return moves.length !== 3;
  });
  const observed: string[] = [];
  vi.mocked(BackgroundUnity.prototype.start).mockImplementation((dir, run, spec) => {
    const path = runs().find(r => r.id === run.id)!.unityTestSource!;
    observed.push(readFileSync(join(spec.cwd, path), "utf8").trim());
    loaded = spec.commit;
    current = { state: "idle", runId: run.id, pid: 12345, started: 1000, cwd: spec.cwd, editor: spec.editor };
    writeFileSync(join(dir, "editor.log"), "fixture");
    writeFileSync(join(dir, "status.json"), JSON.stringify({ state: "ready", verifiedAssembly: spec.testAssembly,
      report: { pid: current.pid, execution: observed.length === 1 ? "resident" : "reused", environment: "passed", nunit: "passed" },
      evidence: { nunitPassed: true, logVerified: true, completion: false, assertions: null } }));
  });
  const input = standalone();
  await verification.reviews.control({ action: "resume" });
  for (const i of [0, 1]) {
    writeFileSync(join(repo, externalFile), externalBody + " // " + i);
    await verification.verifyUnityForTask(session, input);
    await vi.waitFor(() => expect(["ready", "failed"]).toContain(runs()[i]?.state), { timeout: 35_000 });
    const row = runs()[i]!;
    expect(row.state, row.message).toBe("ready");
    expect(row.cleanup).toBeUndefined();
    expect(row.accounting?.cleanupMs).toBeGreaterThan(0);
    expect(row.accounting!.finalizeMs).toBeGreaterThanOrEqual(row.accounting!.cleanupMs!);
    expect(row.report?.released).toBe(!!i);
    expect(row.restoredTree).toBe(git("rev-parse", "HEAD^{tree}"));
    expect(existsSync(join(row.project!, row.unityTestSource!))).toBe(false);
    expect(reviewGit(row.project!, ["rev-parse", "HEAD"]).trim()).toBe(head);
    if (!i) expect(release).not.toHaveBeenCalled();
    else expect(row.timings?.transitionMs).toBeGreaterThan(0);
  }
  expect(observed).toEqual([externalBody + " // 0", externalBody + " // 1"]);
  expect(moves).toEqual(["remove", "install", "remove"]);
  expect(release).toHaveBeenCalledOnce();
}, 90_000);

it.runIf(process.platform === "win32").each(["ready", "failed"])("runs the frozen standalone source, restores the detached checkout and releases its lease on %s", async state => {
  const input = standalone();
  vi.spyOn(ResidentUnity.prototype, "supports").mockReturnValue(false);
  const launch = vi.mocked(BackgroundUnity.prototype.start).mockImplementation((dir, run, spec) => {
    const entry = runs().find(row => row.id === run.id)!;
    expect(entry.unityTestSource).toBe(entry.snapshot!.testSource!.projectedFile);
    expect(spec.testAssembly).toBe(entry.snapshot!.testSource!.assembly);
    expect(spec.method).toBe(input.method);
    expect(spec.cwd).not.toBe(repo);
    expect(readFileSync(join(spec.cwd, entry.unityTestSource!), "utf8").trim()).toBe(externalBody);
    expect(readFileSync(join(spec.cwd, script), "utf8").trim()).toBe("class Panel {}");
    writeFileSync(join(dir, "editor.log"), "fixture");
    writeFileSync(join(dir, "status.json"), JSON.stringify({ state, verifiedAssembly: spec.testAssembly, message: state === "failed" ? "expected failure" : undefined,
      evidence: { nunitPassed: state === "ready", logVerified: true, completion: false, assertions: null } }));
  });
  const result = await verification.verifyUnityForTask(session, input);
  if (!("runId" in result) || !result.runId) throw new Error("missing run");
  const runId = result.runId;
  expect(result).toMatchObject({ ephemeral: true, head, businessSource: "head", testSource: { file: externalFile } });
  expect(await verification.verifyUnityForTask(session, input)).toMatchObject({ runId });
  await expect(verification.verifyUnityForTask(localSession(), input)).rejects.toThrow(/另一任务/);
  writeFileSync(join(repo, externalFile), "// pending revision");
  await verification.reviews.control({ action: "resume" });
  await vi.waitFor(() => expect(["ready", "failed"]).toContain(runs()[0]?.state), { timeout: 40_000 });
  const row = runs()[0]!;
  expect(row.state, row.message).toBe(state);
  if (state === "failed") expect(row.message).toContain("expected failure");
  expect(launch).toHaveBeenCalledOnce();
  expect(row.restoredTree).toBe(git("rev-parse", "HEAD^{tree}"));
  expect(standbyProjects([row])[0]).toMatchObject({ commit: head, tree: row.restoredTree });
  expect(existsSync(join(row.project!, row.unityTestSource!))).toBe(false);
  expect(existsSync(join(repo, row.unityTestSource!))).toBe(false);
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(readFileSync(join(repo, externalFile), "utf8")).toBe("// pending revision");
  await verification.reviews.snapshots.drain();
  expect(refs()).toBe("");
  expect(await verification.verifyUnityForTask(session, { action: "status", runId })).toMatchObject({
    matchesWorkingTree: false, testSource: { file: externalFile }, outcome: { id: runId, state, ephemeral: true },
  });
}, 60_000);

it.runIf(process.platform === "win32")("does not launch or share a canceled external source and permits a fresh request after cleanup", async () => {
  const input = standalone();
  const result = await verification.verifyUnityForTask(session, input);
  if (!("runId" in result) || !result.runId) throw new Error("missing run");
  await verification.reviews.control({ action: "cancel", runId: result.runId });
  await verification.reviews.snapshots.drain();
  expect(refs()).toBe("");
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
  expect(await verification.verifyUnityForTask(localSession(), { ...input, action: "precheck" })).toMatchObject({
    sourcePreflight: "checked", testSource: { file: externalFile },
  });
  expect(refs()).toBe("");
}, 35_000);

it.runIf(process.platform === "win32")("keeps a standalone cleanup obligation across restart, retries while paused and never upgrades the failure", async () => {
  vi.spyOn(ResidentUnity.prototype, "supports").mockReturnValue(false);
  vi.mocked(BackgroundUnity.prototype.start).mockImplementation((dir, _run, spec) => {
    vi.mocked(BackgroundUnity.prototype.reserveCleanup).mockResolvedValueOnce("another host owns the editor");
    writeFileSync(join(dir, "editor.log"), "fixture");
    writeFileSync(join(dir, "status.json"), JSON.stringify({ state: "ready", verifiedAssembly: spec.testAssembly, evidence: {
      nunitPassed: true, logVerified: true, completion: false, assertions: null,
    } }));
  });
  await verification.verifyUnityForTask(session, standalone());
  await verification.reviews.control({ action: "resume" });
  await vi.waitFor(() => expect(runs()[0]?.state).toBe("failed"), { timeout: 30_000 });
  const row = runs()[0]!;
  expect(row.message).toContain("another host owns the editor");
  expect(row.failureStage).toBe("environment");
  expect(standbyProjects([row])).toEqual([]);
  expect(row.restoredTree).toBeUndefined();
  expect(existsSync(join(row.project!, row.unityTestSource!))).toBe(true);
  await verification.reviews.snapshots.drain();
  expect(refs()).toBe(row.commit);
  expect(row.cleanup?.retryAt).toBeGreaterThan(0);
  await verification.reviews.stop();
  await plugin.stop();
  const path = store.path;
  store.close();
  store = new Store(path);
  plugin = bindUnityTestPlugin(store);
  verification = new UnityVerification(store);
  // A manual team request can skip automated screening. It must still respect
  // the pending restoration even on a fresh Host with no in-memory worker.
  const orders = verification.forOrders();
  orders.connect({ enabled: () => true, changed() {}, current: () => true });
  const manual = { taskId: "other-order", jobId: "other-job", path: repo, base: head, commit: head, item: "review", resultId: "review" };
  const otherId = orders.reviews.enqueue(manual, { ...manual, editor: row.editor, method: "UnityTests.PlayMode.Manual.Review" });
  expect(runs().find(other => other.id === otherId)?.state).toBe("queued");
  pauseUnity(store, true);
  await verification.reviews.control({ action: "cancel", runId: otherId });
  verification.reviews.resume();
  await vi.waitFor(() => expect(runs()[0]?.restoredTree).toBeDefined(), { timeout: 30_000, interval: 200 });
  expect(runs()[0]?.state).toBe("failed");
  expect(runs()[0]?.cleanup).toBeUndefined();
  expect(existsSync(join(row.project!, row.unityTestSource!))).toBe(false);
  expect(BackgroundUnity.prototype.start).toHaveBeenCalledOnce();
  await verification.reviews.snapshots.drain();
  expect(refs()).toBe("");
}, 60_000);

it.runIf(process.platform === "win32")("restores a projected standalone checkout when preparation fails before returning the project", async () => {
  const reviews = verification.reviews as unknown as { cleanCheckout: (run: UnityReviewRun, checkout: string, cwd: string) => Promise<void> };
  vi.spyOn(reviews, "cleanCheckout").mockImplementationOnce(async (run, _checkout, cwd) => {
    expect(existsSync(join(cwd, run.unityTestSource!))).toBe(true);
    expect(runs()[0]).toMatchObject({ project: cwd, cleanup: { from: null }, state: "preparing" });
    throw new Error("post-checkout fixture failure");
  });
  await verification.verifyUnityForTask(session, standalone());
  await verification.reviews.control({ action: "resume" });
  await vi.waitFor(() => expect(runs()[0]?.state).toBe("failed"), { timeout: 30_000 });
  const row = runs()[0]!;
  expect(row.message).toContain("post-checkout fixture failure");
  expect(row.restoredTree).toBe(git("rev-parse", "HEAD^{tree}"));
  expect(existsSync(join(row.project!, row.unityTestSource!))).toBe(false);
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
  await verification.reviews.snapshots.drain();
  expect(refs()).toBe("");
}, 45_000);

it.runIf(process.platform === "win32").each(["capacity", "paused restart"])("cleans up an installed standalone test canceled after %s requeues the first import", async reason => {
  let importing: string | undefined;
  vi.spyOn(ResidentUnity.prototype, "supports").mockReturnValue(true);
  vi.spyOn(sequence, "runSequenceEditor").mockImplementation(async (dir, spec) => {
    importing = store.getKv(REVIEW_RUNS_KEY)!.value;
    mkdirSync(join(spec.cwd, "Library"), { recursive: true });
    writeFileSync(join(spec.cwd, "Library/ArtifactDB"), "imported");
    writeFileSync(join(dir, "editor.log"), "Application.AssetDatabase Initial Refresh End\n");
    vi.mocked(BackgroundUnity.prototype.reserve).mockResolvedValue("low capacity");
  });
  await verification.verifyUnityForTask(session, standalone());
  await verification.reviews.control({ action: "resume" });
  await vi.waitFor(() => expect(runs()[0]?.message).toBe("low capacity"), { timeout: 30_000 });
  if (reason === "paused restart") {
    // Reopen from the actual durable record taken during import, before the retry was saved.
    await verification.reviews.stop();
    await plugin.stop();
    pauseUnity(store, true);
    store.setKv(REVIEW_RUNS_KEY, importing!);
    expect(runs()[0]).toMatchObject({ state: "preparing", importing: true, cleanup: { from: null } });
    const path = store.path;
    store.close();
    store = new Store(path);
    plugin = bindUnityTestPlugin(store);
    verification = new UnityVerification(store);
    verification.reviews.resume();
    await verification.reviews.snapshots.drain();
    expect(refs()).toBe(runs()[0]!.commit);
  }
  const row = runs()[0]!;
  expect(row.state).toBe("queued");
  expect(existsSync(join(row.project!, row.unityTestSource!))).toBe(true);
  await verification.reviews.control({ action: "cancel", runId: row.id });
  await vi.waitFor(() => expect(runs()[0]?.restoredTree).toBeDefined(), { timeout: 20_000 });
  expect(runs()[0]).toMatchObject({ canceled: true, state: "failed" });
  expect(existsSync(join(row.project!, row.unityTestSource!))).toBe(false);
  expect(BackgroundUnity.prototype.reserveCleanup).toHaveBeenCalled();
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
  await verification.reviews.snapshots.drain();
  expect(refs()).toBe("");
}, 55_000);

it.runIf(process.platform === "win32")("rejects a standalone pass without a matching assembly receipt", async () => {
  vi.spyOn(ResidentUnity.prototype, "supports").mockReturnValue(false);
  vi.mocked(BackgroundUnity.prototype.start).mockImplementation(dir => {
    writeFileSync(join(dir, "editor.log"), "fixture");
    writeFileSync(join(dir, "status.json"), JSON.stringify({ state: "ready", verifiedAssembly: "Existing",
      evidence: { nunitPassed: true, logVerified: true, completion: false, assertions: null } }));
  });
  await verification.verifyUnityForTask(session, standalone());
  await verification.reviews.control({ action: "resume" });
  await vi.waitFor(() => expect(runs()[0]?.state).toBe("failed"), { timeout: 30_000 });
  expect(runs()[0]?.message).toContain("程序集");
  expect(runs()[0]?.restoredTree).toBe(git("rev-parse", "HEAD^{tree}"));
}, 45_000);

it.runIf(process.platform === "win32")("restores the standalone checkout on a stop during import without starting the test", async () => {
  vi.spyOn(ResidentUnity.prototype, "supports").mockReturnValue(true);
  vi.spyOn(sequence, "runSequenceEditor").mockImplementation(async (_, spec, _test, _started, signal) => {
    await verification.reviews.control({ action: "stop", runId: spec.runId! });
    signal!.throwIfAborted();
  });
  await verification.verifyUnityForTask(session, standalone());
  await verification.reviews.control({ action: "resume" });
  await vi.waitFor(() => expect(runs()[0]?.state).toBe("failed"), { timeout: 30_000 });
  const row = runs()[0]!;
  expect(row.canceled).toBe(true);
  expect(row.restoredTree).toBe(git("rev-parse", "HEAD^{tree}"));
  expect(existsSync(join(row.project!, row.unityTestSource!))).toBe(false);
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
  await verification.reviews.snapshots.drain();
  expect(refs()).toBe("");
}, 45_000);

it.runIf(process.platform === "win32")("cancels an isolated request, releases its ref, keeps its original version and rejects another task's lookup", async () => {
  const { runId, commit } = await start();
  expect(runs()).toMatchObject([{ id: runId, state: "queued", commit, snapshot: { head, sessionId: session } }]);
  expect(refs()).toBe(commit);
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
  const other = localSession();
  await expect(verification.verifyUnityForTask(other, { action: "status", runId })).rejects.toThrow();
  await expect(verification.verifyUnityForTask(other, { action: "log", runId })).rejects.toThrow();
  writeFileSync(join(repo, script), "class Panel { int number = 2; }\n");
  await verification.reviews.control({ action: "cancel", runId });
  await vi.waitFor(() => expect(refs()).toBe(""), { timeout: 5_000 });
  const history = await verification.verifyUnityForTask(session, { action: "status", runId });
  expect(history).toMatchObject({ ephemeral: true, commit, matchesWorkingTree: false, outcome: { state: "failed", id: runId, ephemeral: true } });
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
  expect(git("rev-parse", "HEAD")).toBe(head);
}, 30_000);

it.runIf(process.platform === "win32")("tests a dirty version in the plugin checkout, never upgrades the evidence when the same contents are later committed", async () => {
  const { runId, commit } = await start();
  const other = localSession();
  await verification.reviews.control({ action: "resume" });
  await vi.waitFor(() => expect(runs()[0]?.state).toBe("ready"), { timeout: 25_000 });
  const [run] = runs();
  expect(BackgroundUnity.prototype.start).toHaveBeenCalledTimes(1);
  expect(run?.project).not.toEqual(repo);
  expect(run?.project && readFileSync(join(run.project, script), "utf8").trim()).toBe("class Panel { int number = 1; }");
  expect(run?.sharing).toBeUndefined();
  expect(run?.identity).toBeUndefined();
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(git("diff", "--cached", "--name-only")).toBe("");
  expect(existsSync(join(repo, "Library"))).toBe(false);
  await vi.waitFor(() => expect(refs()).toBe(""), { timeout: 5_000 });
  expect(await verification.verifyUnityForTask(session, { action: "status", runId })).toMatchObject({
    commit, matchesWorkingTree: true, ephemeral: true, outcome: { id: runId, ephemeral: true, state: "ready" },
  });
  await expect(verification.verifyUnityForTask(other, { action: "log", runId })).rejects.toThrow();
  const sibling = localSession("idle", run!.taskId);
  expect(await verification.verifyUnityForTask(sibling, { action: "status" })).toMatchObject({ history: [] });
  await expect(verification.verifyUnityForTask(sibling, { action: "status", runId })).rejects.toThrow();
  await expect(verification.verifyUnityForTask(sibling, { action: "log", runId })).rejects.toThrow();
  git("commit", "-qam", "same contents");
  expect(git("rev-parse", "HEAD^{tree}")).toBe(git("rev-parse", commit + "^{tree}"));
  for (const caller of [session, other]) {
    const live = await verification.verifyUnityForTask(caller, { action: "status" });
    expect(live).toMatchObject({ commit: git("rev-parse", "HEAD") });
    expect("outcome" in live && live.outcome).toBeUndefined();
  }
  expect(await verification.verifyUnityForTask(session, { action: "status", runId })).toMatchObject({
    commit, head, currentHead: git("rev-parse", "HEAD"), matchesWorkingTree: false, ephemeral: true, outcome: { id: runId, ephemeral: true },
  });
}, 45_000);

it.runIf(process.platform === "win32")("does not enqueue or leak a snapshot on a failed launch or a conflicting writer", async () => {
  await expect(verification.verifyUnityForTask(session, { action: "start", mode: "compile", method: "Invalid.Method", commit: head, snapshotPaths: [script] })).rejects.toThrow(/编译/);
  expect(refs()).toBe("");
  expect(store.getKv(SNAPSHOT_LEASES_KEY)).toBeUndefined();
  const writer = localSession("running");
  store.updateSession(writer, { cwd: join(repo, "Assets") });
  recordedEdit(writer, ".\\panel.cs");
  await expect(start()).rejects.toThrow(/Panel\.cs.*写入记录/);
  expect(refs()).toBe("");
  expect(runs()).toHaveLength(0);
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
}, 25_000);

it.runIf(process.platform === "win32")("freezes concurrent disjoint writes under one physical root against HEAD and compares only the chosen inputs", async () => {
  store.updateSession(session, { status: "running" });
  const other = localSession("running");
  writeFileSync(join(repo, siblingScript), "class Hud { int counter = 1; }\n");
  recordedEdit(session, script);
  recordedEdit(other, join(repo, siblingScript));
  const [a, b] = await Promise.all([start(), start(other, [siblingScript])]);
  expect(runs()).toHaveLength(2);
  expect(git("diff", "--name-only", head, a.commit)).toBe(script);
  expect(git("diff", "--name-only", head, b.commit)).toBe(siblingScript);
  expect(git("show", a.commit + ":" + siblingScript)).toBe("class Hud {}");
  expect(git("show", b.commit + ":" + script)).toBe("class Panel {}");
  writeFileSync(join(repo, siblingScript), "class Hud { int counter = 2; }\n");
  expect(await start()).toEqual(a);
  expect(runs()).toHaveLength(2);
  await verification.reviews.control({ action: "cancel", runId: a.runId });
  await verification.reviews.control({ action: "cancel", runId: b.runId });
  await verification.reviews.snapshots.drain();
  expect(await verification.verifyUnityForTask(session, { action: "status", runId: a.runId })).toMatchObject({ matchesWorkingTree: true });
  expect(await verification.verifyUnityForTask(other, { action: "status", runId: b.runId })).toMatchObject({ matchesWorkingTree: false });
  expect(refs()).toBe("");
}, 45_000);

it.runIf(process.platform === "win32")("reserves overlapping inputs while freezing and queued, allowing a new caller immediately after cancellation", async () => {
  const other = localSession("running");
  const [first, second] = await Promise.allSettled([start(), start(other)]);
  if (first.status !== "fulfilled") throw first.reason;
  expect(second).toMatchObject({ status: "rejected", reason: { message: expect.stringMatching(/Panel\.cs.*另一任务/) } });
  expect(refs()).toBe(first.value.commit);
  await expect(start(other)).rejects.toThrow(/Panel\.cs.*另一任务/);
  await verification.reviews.control({ action: "cancel", runId: first.value.runId });
  const next = await start(other);
  expect(next.runId).not.toBe(first.value.runId);
  await verification.reviews.control({ action: "cancel", runId: next.runId });
  await verification.reviews.snapshots.drain();
  expect(refs()).toBe("");
}, 40_000);

it.runIf(process.platform === "win32")("does not block a retry when the canceled request's ref was replaced by an external writer", async () => {
  const original = await start();
  const ref = "refs/amo-verify/" + runs()[0]!.snapshot!.snapshotId;
  git("update-ref", ref, head, original.commit);
  await verification.reviews.control({ action: "cancel", runId: original.runId });
  await verification.reviews.snapshots.drain();
  expect(git("rev-parse", ref)).toBe(head);
  const replacement = await start(localSession());
  await verification.reviews.control({ action: "cancel", runId: replacement.runId });
  await verification.reviews.snapshots.drain();
  expect(refs()).toBe(head);
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
}, 35_000);

it.runIf(process.platform === "win32")("revokes write permission during an asynchronous freeze and releases the path before another task retries", async () => {
  const freeze = vi.spyOn(verification.reviews.snapshots, "freeze");
  const pending = start();
  expect(freeze).toHaveBeenCalledTimes(1);
  store.updateSession(session, { options: { permission: "read-only" } });
  await expect(pending).rejects.toThrow(/快照期间|只读/);
  expect(runs()).toHaveLength(0);
  expect(refs()).toBe("");
  expect(store.getKv(SNAPSHOT_LEASES_KEY)).toBeUndefined();
  const retry = await start(localSession());
  await verification.reviews.control({ action: "cancel", runId: retry.runId });
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
}, 35_000);

it.runIf(process.platform === "win32")("rejects conflicting inferred metadata before writing either blob to Git", async () => {
  const file = "Assets/New.cs", other = localSession("running");
  writeFileSync(join(repo, file), "class New {}\n");
  writeFileSync(join(repo, file + ".meta"), "guid: 1234567890abcdef1234567890abcddd\n");
  const blobs = [file, file + ".meta"].map(path => git("hash-object", "--path=" + path, "--", path));
  recordedEdit(other, file + ".meta");
  await expect(start(session, [file])).rejects.toThrow(/New\.cs\.meta.*写入记录/);
  for (const oid of blobs) expect(() => git("cat-file", "-e", oid)).toThrow();
  expect(refs()).toBe("");
  expect(store.getKv(SNAPSHOT_LEASES_KEY)).toBeUndefined();
  store.updateSession(other, { status: "idle" });
  const next = await start(session, [file]);
  expect(git("diff", "--name-only", head, next.commit).split(/\r?\n/)).toEqual([file, file + ".meta"]);
  await verification.reviews.control({ action: "cancel", runId: next.runId });
}, 40_000);

it.runIf(process.platform === "win32")("accepts ten simultaneous disjoint snapshots, rejects ten overlapping attempts and leaves the user's partial staging intact", async () => {
  store.updateSession(session, { status: "running" });
  const jobs = Array.from({ length: 10 }, (_, i) => {
    const caller = i ? localSession("running") : session;
    const path = i ? "Assets/View" + i + ".cs" : script;
    if (i) writeFileSync(join(repo, path + ".meta"), "guid: " + String(i).padStart(32, "0") + "\n");
    else git("add", "--", path); // Stage the first version, then edit on disk.
    const source = "class View" + i + " { int value = " + (i + 100) + "; }";
    writeFileSync(join(repo, path), source + "\n");
    recordedEdit(caller, path);
    return { caller, path, source };
  });
  const indexPath = git("rev-parse", "--path-format=absolute", "--git-path", "index");
  const staged = readFileSync(indexPath);
  const attempts = await Promise.allSettled(jobs.map(job => start(job.caller, [job.path])));
  const active = attempts.map(result => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
  expect(new Set(active.map(a => a.runId)).size).toBe(10);
  expect(new Set(active.map(a => a.commit)).size).toBe(10);
  expect(refs().split(/\r?\n/).sort()).toEqual(active.map(a => a.commit).sort());
  for (const [i, { commit }] of active.entries()) {
    const { path, source } = jobs[i]!;
    expect(git("diff", "--name-only", head, commit).split(/\r?\n/)).toEqual(i ? [path, path + ".meta"] : [script]);
    expect(git("show", commit + ":" + path)).toBe(source);
  }
  const overlapping = await Promise.allSettled(jobs.map((job, i) => start(job.caller, [jobs[(i + 1) % jobs.length]!.path])));
  for (const result of overlapping) expect(result).toMatchObject({ status: "rejected", reason: { message: expect.stringMatching(/已被另一任务/) } });
  expect(runs()).toHaveLength(10);
  await Promise.all(active.map(({ runId }) => verification.reviews.control({ action: "cancel", runId })));
  await verification.reviews.snapshots.drain();
  expect(refs()).toBe("");
  expect(store.getKv(SNAPSHOT_LEASES_KEY)).toBeUndefined();
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(git("branch", "--show-current")).toBe("main");
  expect(git("show", ":" + script)).toBe("class Panel { int number = 1; }");
  expect(readFileSync(indexPath)).toEqual(staged);
  for (const { path, source } of jobs) expect(readFileSync(join(repo, path), "utf8")).toBe(source + "\n");
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
}, 120_000);

it.runIf(process.platform === "win32")("allows the same relative path in two separate Git worktrees despite a common repository", async () => {
  const other = localSession("running"), checkout = join(root, "second");
  git("worktree", "add", "--detach", checkout, head);
  store.updateSession(other, { cwd: checkout });
  writeFileSync(join(checkout, script), "class Panel { int number = 2; }\n");
  recordedEdit(other, script);
  const [a, b] = await Promise.all([start(), start(other)]);
  expect(git("show", a.commit + ":" + script)).toContain("number = 1;");
  expect(git("show", b.commit + ":" + script)).toContain("number = 2;");
  await verification.reviews.control({ action: "cancel", runId: a.runId });
  await verification.reviews.control({ action: "cancel", runId: b.runId });
}, 40_000);

it.runIf(process.platform === "win32")("does not run unrelated Git filters to validate, queue or look up a selected snapshot", async () => {
  const { runId } = await start();
  // The attribute exists only in the source worktree. A full status would try to clean this other task's file.
  writeFileSync(join(repo, ".gitattributes"), "Assets/Hud.cs filter=unrelated\n");
  git("config", "filter.unrelated.clean", "false");
  git("config", "filter.unrelated.required", "true");
  // Git can detect a different size without calling the filter. Keep the original byte count.
  writeFileSync(join(repo, siblingScript), "class Aux {}\n");
  expect(() => git("status", "--porcelain")).toThrow();
  expect(await verification.verifyUnityForTask(session, { action: "precheck", snapshotPaths: [script], commit: head }))
    .toMatchObject({ ephemeral: true, snapshotPaths: [script] });
  await verification.reviews.control({ action: "resume" });
  await vi.waitFor(() => expect(runs()[0]?.state).toBe("ready"), { timeout: 25_000 });
  expect(await verification.verifyUnityForTask(session, { action: "status", runId })).toMatchObject({
    snapshotPaths: [script], matchesWorkingTree: true, outcome: { state: "ready" },
  });
  expect(await verification.verifyUnityForTask(session, { action: "log", runId })).toMatchObject({ content: expect.stringContaining("verified") });
}, 40_000);

it.runIf(process.platform === "win32")("rechecks the task's permission after waiting and still allows reading its history", async () => {
  const { runId } = await start();
  const taskId = store.getSession(session)!.taskId!;
  store.updateTask(taskId, { column: "done" });
  await verification.reviews.control({ action: "resume" });
  await vi.waitFor(() => expect(runs()[0]?.state).toBe("failed"), { timeout: 10000 });
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
  expect(await verification.verifyUnityForTask(session, { action: "status", runId })).toMatchObject({ outcome: { state: "failed" } });
  await expect(start()).rejects.toThrow();
}, 30_000);

it.runIf(process.platform === "win32")("deduplicates an in-flight freeze, survives restart and reaps only the local orphan", async () => {
  const [first, second] = await Promise.all([start(), start()]);
  expect(second).toEqual(first);
  expect(runs()).toHaveLength(1);
  expect(refs()).toBe(first.commit);
  // An interrupted precheck owns a lease but has no queued run. Another Host can use this repository too.
  const input = { cwd: repo, head, paths: [script], projectPath: repo, taskId: store.getSession(session)!.taskId!, sessionId: session };
  const interrupted = await verification.reviews.snapshots.freeze(workspaceId, input);
  const foreign = await freezeWorkingSnapshot(input);
  await verification.reviews.stop();
  await plugin.stop();
  const path = store.path;
  store.close();
  store = new Store(path);
  plugin = bindUnityTestPlugin(store);
  verification = new UnityVerification(store);
  verification.reviews.resume();
  await verification.reviews.snapshots.drain();
  expect(isWorkingSnapshotValid(repo, interrupted)).toBe(false);
  expect(isWorkingSnapshotValid(repo, foreign)).toBe(true);
  expect(isWorkingSnapshotValid(repo, runs()[0]!.snapshot!)).toBe(true);
  await expect(start(localSession())).rejects.toThrow(/Panel\.cs.*另一任务/);
  await verification.reviews.control({ action: "cancel", runId: first.runId });
  await verification.reviews.snapshots.drain();
  expect(refs()).toBe(foreign.commit);
  expect(store.getKv(SNAPSHOT_LEASES_KEY)).toBeUndefined();
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
}, 45_000);

it.runIf(process.platform === "win32")("checks a personal snapshot without launching Unity or retaining its checkout or ref", async () => {
  const result = await verification.verifyUnityForTask(session, { action: "precheck", commit: head, snapshotPaths: [script] });
  expect(result).toMatchObject({ ephemeral: true, source: "working-tree-snapshot", checkedMeta: 1 });
  expect(result.commit).not.toBe(head);
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(refs()).toBe("");
  expect(store.getKv(SNAPSHOT_LEASES_KEY)).toBeUndefined();
  expect(runs()).toHaveLength(0);
  expect(BackgroundUnity.prototype.reserve).not.toHaveBeenCalled();
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
}, 25_000);
