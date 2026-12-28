import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ModelProfile, UnityAcceptanceMode, UnityAcceptanceSource } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CodexRuntime } from "../../host-runtimes.js";
import { amoToolsFor } from "../../mcp/tools.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { setTaskExecutionPermission } from "../../store/task-execution-permission.js";
import { reviewGit } from "../repository/review-repository.js";
import { configureUnity, unitySettings } from "./acceptance-settings.js";
import * as idle from "./editmode/editor-idle.js";
import { evidencePath } from "./editmode/exchange.js";

const profiles: ModelProfile[] = [{ id: "test", label: "测试", runtime: "codex", provider: null, model: "test" }];
let root: string, game: string, workspaceId: string, host: HostService, store: Store, servers: FakeServers;
const prepared = { action: "acquire", testMethod: "Fixture.Verify" };
const compile = { action: "acquire", purpose: "compile" };

function worker(managerTaskId?: string) {
  const task = store.createTask({ title: "测试 Unity 组件", column: "doing", workspaceId, managerTaskId });
  if (managerTaskId) setTaskExecutionPermission(store, task.id, "workspace-write");
  return store.createSession({ workspaceId, taskId: task.id, topicId: null, kind: "main", parentId: null, runtime: "codex", runtimeRef: null,
    status: "running", title: "前台测试", profileId: "test", writer: "workbench", options: { permission: "workspace-write" } });
}

function configure(source: UnityAcceptanceSource, mode: UnityAcceptanceMode) {
  configureUnity(store, { action: "configure", source, mode, revision: unitySettings(store).revision });
}

function instance(pid = process.pid) {
  mkdirSync(join(game, "Library"), { recursive: true });
  writeFileSync(join(game, "Library/EditorInstance.json"), JSON.stringify({ process_id: pid }));
}

function tool(id: string, name = "unity_editor_slot") {
  const bound = amoToolsFor(host, { sessionId: id }).find(t => t.name === name)!;
  return async (args: Record<string, unknown>) => {
    const result = await bound.run(args);
    if (result.isError) throw Error(result.content[0]!.text);
    return JSON.parse(result.content[0]!.text);
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-foreground-"));
  for (const key of ["TMP", "TEMP", "TMPDIR"]) vi.stubEnv(key, root);
  game = join(root, "game");
  mkdirSync(join(game, "Packages"), { recursive: true });
  mkdirSync(join(game, "ProjectSettings"));
  writeFileSync(join(game, "Packages/manifest.json"), '{"dependencies":{}}');
  writeFileSync(join(game, "ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.0.30f1");
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(profiles);
  host = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(root, "common") });
  workspaceId = store.addWorkspace({ name: "Unity", path: game }).id;
  vi.spyOn(idle, "probeEditor").mockResolvedValue("ready");
});

afterEach(async () => {
  vi.useRealTimers();
  await host.editorSlots.stop();
  await servers.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  store.close();
  removeTempDir(root);
});

it("rejects original Editor requests by default even with a cached MCP tool or forged route", async () => {
  const a = worker(), call = tool(a.id);
  expect(await call({ action: "status" })).toMatchObject({ acceptance: { source: "personal", mode: "background" } });
  await expect(call(compile)).rejects.toThrow(/后台验收/);
  await expect(call({ ...compile, acceptance: { mode: "foreground" } })).rejects.toThrow();
  expect(() => host.editorSlots.request(a.id, "acquire", undefined, { purpose: "compile",
    acceptance: { source: "personal", mode: "foreground", revision: 123 } })).toThrow(/后台验收/);
  expect(host.editorSlots.entries()).toEqual([]);
  expect(idle.probeEditor).not.toHaveBeenCalled();
  configure("personal", "foreground");
  instance();
  expect(await call(compile)).toMatchObject({ state: "acquired", next: "compile" });
  expect(host.editorSlots.consoleRuns()).toMatchObject([{ actual: "foreground", source: "personal", state: "opening", mode: "compile" }]);
  configure("personal", "background");
  expect(await call({ action: "status" })).toMatchObject({ acceptance: { mode: "foreground" }, nextAcceptance: { mode: "background" } });
  await call({ action: "release" });
  expect(host.editorSlots.consoleRuns()).toMatchObject([{ stage: "已交还原工程", source: "personal", finishedAt: expect.any(Number) }]);
  await expect(call(compile)).rejects.toThrow(/后台验收/);
});

it("requires a matching CLI receipt for an existing foreground EditMode method without a reuse request", async () => {
  configure("personal", "foreground");
  instance();
  const call = tool(worker().id);
  const granted = await call(prepared);
  const runId = granted.editMode.runId;
  const result = { action: "result", outcome: "passed", runId, testMethod: prepared.testMethod };
  await expect(call(result)).rejects.toThrow(/记录/);
  const file = evidencePath(granted.project, runId);
  const record = { runId, method: prepared.testMethod, total: 1, passed: 1, failed: 0, status: "Passed", duration: 0.25, wallMs: 375 };
  writeFileSync(file, JSON.stringify({ ...record, total: 0 }));
  await expect(call(result)).rejects.toThrow(/执行结果/);
  writeFileSync(file, JSON.stringify(record));
  expect(await call(result)).toMatchObject({ next: "release" });
  await call({ action: "release" });
  expect(host.editorSlots.consoleRuns()[0]).toMatchObject({ mode: "editmode", stage: "已回报 EditMode 通过" });
});

it.skipIf(process.platform !== "win32")("rechecks the Editor after inspecting test status and rejects stale commands after instance replacement", async () => {
  configure("personal", "foreground");
  instance();
  const call = tool(worker().id);
  const grant = await call(prepared);
  const recipe = grant.editMode.powershell.replaceAll("unity @target", "Invoke-FakePipeline @target");
  expect(recipe).not.toContain("unity @target");
  const run = async () => (await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    $script:reads = 0
    $script:starts = 0
    function Invoke-FakePipeline {
      $global:LASTEXITCODE = 0
      if ($args -notcontains '--pid' -or $args -notcontains '${process.pid}' -or $args -notcontains '--non-interactive') { throw 'wrong editor' }
      if ($args -contains 'editor') {
        $script:reads++
        'projectPath: ' + $args[2]; 'status: ready'; 'compiling: false'; 'sceneDirty: false'
        if ($script:reads -ge 2) { 'playMode: playing' } else { 'playMode: stopped' }
      } elseif ($args -contains 'list') { '[{"fullName":"Fixture.Verify","mode":"EditMode","explicit":false}]' }
      elseif ($args -contains 'run') { $script:starts++; throw 'unexpected' }
      else { 'status: completed' }
    }
    try { ${recipe} } catch { 'blocked' }
    "reads=$script:reads starts=$script:starts"
  `], { windowsHide: true, encoding: "utf8", timeout: 15_000 })).stdout;
  expect(await run()).toContain("reads=2 starts=0");
  instance(process.ppid);
  expect(await run()).toContain("reads=0 starts=0");
  await call({ action: "release" });
}, 35_000);

it.skipIf(process.platform !== "win32")("refuses ambiguous filters, pins asynchronous test and compile operation IDs and rejects a superseded run", async () => {
  configure("personal", "foreground");
  instance();
  const call = tool(worker().id);
  const operation = randomUUID().replaceAll("-", "");
  const simulate = async (recipe: string, behavior: "ambiguous" | "superseded" | "test" | "compile") => {
    const command = recipe.replaceAll("unity @target", "Invoke-FakePipeline @target");
    expect(command).not.toMatch(/\bunity @target|--save|script eval/);
    const script = `
      $script:starts = 0
      $case = '${behavior}'
      $id = '${operation}'
      function Invoke-FakePipeline {
        $global:LASTEXITCODE = 0
        if ($args -notcontains '--pid' -or $args -notcontains '${process.pid}' -or $args -notcontains '--non-interactive') { throw 'wrong editor' }
        if ($args -contains 'editor' -and $args -notcontains 'list') {
          'projectPath: ' + $args[2]; 'status: ready'; 'compiling: false'; 'sceneDirty: false'; 'playMode: stopped'
        } elseif ($args -contains 'list') {
          if ($case -eq 'ambiguous') {
            '[{"fullName":"Fixture.Verify","mode":"EditMode"},{"fullName":"fixture.verifyOther","mode":"EditMode"}]'
          } else { '[{"fullName":"Fixture.Verify","mode":"EditMode"}]' }
        } elseif ($args -contains 'run' -or $args -contains 'recompile') {
          $script:starts++
          if ($args -contains 'run') { $command = 'test status' }
          else {
            if ($args -notcontains '--focus' -or $args -notcontains 'false') { throw 'focus' }
            $command = 'script recompile_status'
          }
          @{status='compiling'; operation=@{ id=$id; status=@{ command=$command; args=@{id=$id} } }} | ConvertTo-Json -Compress -Depth 5
        } elseif ($script:starts -eq 0) {
          'status: no_tests'
        } else {
          if ($args -notcontains '--id' -or $args -notcontains $id) { throw 'missing operation ID' }
          if ($case -eq 'superseded') { 'status: superseded'; 'id: ' + $id; return }
          'id: ' + $id; 'status: completed'
          if ($case -eq 'compile') { 'failed: false'; 'compilationFailed: false' }
          else {
            'summary: {"total":1,"passed":1,"failed":0}'
            'results: [{"fullName":"Fixture.Verify","status":"Passed","duration":0.1}]'
          }
        }
      }
      try { ${command} } catch { 'blocked' }
      "starts=$script:starts"
    `;
    return (await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, encoding: "utf8", timeout: 15_000 })).stdout;
  };
  const ambiguous = await call(prepared);
  expect(await simulate(ambiguous.editMode.powershell, "ambiguous")).toMatch(/blocked\s+starts=0/);
  await call({ action: "release" });
  const stale = await call(prepared);
  expect(await simulate(stale.editMode.powershell, "superseded")).toMatch(/blocked\s+starts=1/);
  await call({ action: "release" });
  const ok = await call(prepared);
  expect(await simulate(ok.editMode.powershell, "test")).toContain(ok.editMode.runId);
  expect(await call({ action: "result", outcome: "passed", testMethod: prepared.testMethod, runId: ok.editMode.runId })).toMatchObject({ next: "release" });
  await call({ action: "release" });
  const compilation = await call(compile);
  expect(await simulate(compilation.compile, "compile")).toContain('"compiled":true');
  await call({ action: "release" });
}, 60_000);

it("waits for the user to resolve a dirty scene or prefab before granting a foreground claim", async () => {
  vi.useFakeTimers();
  instance();
  configure("personal", "foreground");
  const call = tool(worker().id);
  vi.mocked(idle.probeEditor).mockResolvedValueOnce("unsaved");
  const waiting = await call(compile);
  expect(waiting).toMatchObject({ state: "queued", waitReason: "unsaved", canClaim: false, note: expect.stringContaining("禁止代为保存") });
  expect(waiting).not.toHaveProperty("compile");
  expect(host.editorSlots.consoleRuns()[0]).toMatchObject({ stage: "等待处理未保存内容" });
  await vi.advanceTimersByTimeAsync(3100);
  const approved = await call({ action: "acquire" });
  expect(approved.state).toBe("acquired");
  expect(approved.compile).toContain("sceneDirty: false");
  expect(approved.compile).toContain("--pid");
  expect(approved.compile).not.toMatch(/script eval|SaveScene|save_project|save_all/);
  await call({ action: "release" });
  expect(JSON.parse(store.getKv("editor-usage.v1")!.value)[0].waitMs.unsaved).toBeGreaterThan(0);
});

it("does not install scripts or write approved changes in the original project", async () => {
  const a = worker(), call = tool(a.id);
  configure("personal", "foreground");
  await expect(call({ ...prepared, newTest: { targetFile: "Assets/Game.cs", sha256: "a".repeat(64) } })).rejects.toThrow(/不能安装/);
  await expect(call({ ...prepared, changes: [{ path: "Assets/Panel.prefab", before: null, after: "b".repeat(64) }] })).rejects.toThrow(/不能安装/);
  expect(host.editorSlots.entries()).toEqual([]);
  expect(idle.probeEditor).not.toHaveBeenCalled();
});

it("allows an earlier foreground waiter to claim and release after a preference switch without granting a fresh request", async () => {
  vi.useFakeTimers();
  instance();
  configure("personal", "foreground");
  const a = worker(), call = tool(a.id);
  vi.mocked(idle.probeEditor).mockResolvedValueOnce("playing");
  expect(await call(prepared)).toMatchObject({ state: "queued", waitReason: "playing" });
  expect(host.editorSlots.consoleRuns()).toMatchObject([{ taskId: a.taskId, state: "queued", stage: "等待退出播放或暂停" }]);
  configure("personal", "background");
  await vi.advanceTimersByTimeAsync(3100);
  expect(await call({ action: "acquire" })).toMatchObject({ state: "acquired", editMode: { mode: "EditMode" } });
  const saved = JSON.parse(store.getKv("unity-editor-slots")!.value);
  expect(saved[0].acceptance).toEqual({ source: "personal", mode: "foreground", revision: 1 });
  instance(process.ppid);
  await expect(call(prepared)).rejects.toThrow(/实例已变化/);
  await call({ action: "release" });
  await expect(call(prepared)).rejects.toThrow(/后台验收/);
});

it.each(["inspect", "compile"])("requires the existing Editor even for %s and never falls through to a shared runner", async purpose => {
  configure("personal", "foreground");
  const a = worker(), call = tool(a.id);
  await expect(call({ action: "acquire", purpose })).rejects.toThrow(/无法确认/);
  expect(idle.probeEditor).not.toHaveBeenCalled();
  expect(host.editorSlots.entries().some(ticket => ticket.state === "acquired")).toBe(false);
  expect(store.getKv("plane-unity.runs")).toBeUndefined();
  await call({ action: "cancel" });
});

it("resolves an owner's team assignment from Host records independently from the personal setting", async () => {
  const lead = store.createTask({ workspaceId, title: "主控", lead: true }), a = worker(lead.id), b = worker();
  const now = new Date().toISOString();
  store.db.prepare(`INSERT INTO plane_bot_jobs
    (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data, root_task_id, approved_plan_hash, approved_at, use_worktree)
    VALUES ('job', 'request', 'fixture', 'viewer', 'item', 'bot', ?, '', '{}', ?, 'v1', ?, 0)`).run(workspaceId, lead.id, now);
  store.db.prepare(`INSERT INTO plane_bot_approvals
    (job_id, plan_hash, operation_id, plan, base_commit, workspace_id, project_path, target, approved_at)
    VALUES ('job', 'v1', 'approve', '{}', 'base', ?, ?, '{}', ?)`).run(workspaceId, game, now);
  instance();
  configure("team", "foreground");
  const team = tool(a.id), local = tool(b.id);
  await expect(local(compile)).rejects.toThrow(/后台验收/);
  expect(await team(compile)).toMatchObject({ state: "acquired" });
  expect(host.editorSlots.consoleRuns()[0]?.source).toBe("team");
  await team({ action: "release" });
  configure("team", "background");
  configure("personal", "foreground");
  await expect(team(compile)).rejects.toThrow(/后台验收/);
  expect(await local(compile)).toMatchObject({ state: "acquired" });
  await local({ action: "release" });
  expect(host.editorSlots.consoleRuns().map(run => run.source)).toEqual(["personal", "team"]);
});

it.skipIf(process.platform !== "win32")("offers only matching personal test modes, precheck scope and explicit snapshots to the verifier", async () => {
  const a = worker(), call = tool(a.id, "team_unity_verification"), commit = "a".repeat(40);
  const verify = vi.spyOn(host.unity!, "verifyUnityForTask").mockResolvedValue({ commit } as Awaited<ReturnType<NonNullable<HostService["unity"]>["verifyUnityForTask"]>>);
  expect(await call({ action: "status", runId: randomUUID() })).toMatchObject({ editorAccess: { state: "background" } });
  const snapshotPaths = ["Assets/Test.cs"];
  await expect(call({ action: "status", snapshotPaths })).rejects.toThrow(/快照/);
  await call({ action: "precheck", commit, snapshotPaths });
  expect(verify).toHaveBeenLastCalledWith(a.id, { action: "precheck", commit, snapshotPaths });
  const editModeFile = "Assets/Editor/Fixture.cs", playModeFile = "Assets/Tests/Play.cs";
  const edit = { action: "precheck", mode: "editmode", commit, method: "Fixture.Test", snapshotPaths, editModeFile };
  await call(edit);
  expect(verify).toHaveBeenLastCalledWith(a.id, expect.objectContaining({ ...edit, method: "UnityTests.EditMode.Fixture.Test" }));
  await call({ action: "precheck", mode: "test", commit, method: "Fixture.Play", snapshotPaths, playModeFile });
  expect(verify).toHaveBeenLastCalledWith(a.id, expect.objectContaining({ mode: "test", method: "UnityTests.PlayMode.Fixture.Play", snapshotPaths, playModeFile }));
  await call({ action: "precheck", method: "UnityTests.EditMode.Fixture.Test", editModeFile });
  expect(verify).toHaveBeenLastCalledWith(a.id, expect.objectContaining({ mode: "editmode", method: "UnityTests.EditMode.Fixture.Test", editModeFile }));
  const calls = verify.mock.calls.length;
  for (const rejected of [
    { ...edit, playModeFile }, { ...edit, mode: "test" }, { ...edit, mode: "compile" }, { ...edit, method: undefined },
    { ...edit, editModeFile: "../Wrong.cs" }, { ...edit, method: "UnityTests.PlayMode.Fixture.Test" }, { ...edit, action: "start", mode: "visual" },
    { action: "precheck", mode: "editmode", method: "Fixture.Test", playModeFile }, { action: "status", editModeFile },
  ]) await expect(call(rejected)).rejects.toThrow();
  expect(verify).toHaveBeenCalledTimes(calls);
  await call({ ...edit, action: "start", noGraphics: true });
  expect(verify).toHaveBeenLastCalledWith(a.id, expect.objectContaining({ mode: "editmode", method: "UnityTests.EditMode.Fixture.Test", noGraphics: true, snapshotPaths, editModeFile }));
  await call({ action: "start", mode: "test", method: "Fixture.Test", commit, noGraphics: true });
  expect(verify).toHaveBeenLastCalledWith(a.id, expect.objectContaining({ mode: "test", method: "UnityTests.PlayMode.Fixture.Test", noGraphics: true }));
  await expect(call({ action: "start", mode: "test", method: "UnityTests.EditMode.Fixture.Test", commit })).rejects.toThrow(/模式/);
  await expect(call({ action: "start", mode: "visual", method: "Fixture.Test", noGraphics: true, commit })).rejects.toThrow(/noGraphics/);
  await expect(call({ action: "start", mode: "editmode", method: "UnityTests.EditMode.UnityTests.EditMode.Fixture.Test", commit })).rejects.toThrow(/前缀/);
  configure("personal", "foreground");
  expect(await call({ action: "plan", mode: "editmode", method: "Fixture.Test" })).toMatchObject({
    acceptance: { source: "personal", mode: "foreground" }, foreground: { tool: "unity_editor_slot", methods: ["Fixture.Test"] }, launches: 0,
  });
});

const git = (...args: string[]) => reviewGit(game, ["-c", "user.name=AMO test", "-c", "user.email=amo@example.test", "-c", "commit.gpgsign=false", ...args]).trim();

it.skipIf(process.platform !== "win32")("preflights a standalone EditMode source through MCP against explicit HEAD without installing it", async () => {
  git("init", "-qb", "main");
  mkdirSync(join(game, "Assets"));
  writeFileSync(join(game, "Assets/Board.cs"), "class Board {}");
  git("add", ".");
  git("commit", "-qm", "base");
  const commit = git("rev-parse", "HEAD"), call = tool(worker().id, "team_unity_verification");
  const file = "UnityTests/EditMode/MergeEnergyTests.cs";
  mkdirSync(join(game, "UnityTests/EditMode"), { recursive: true });
  writeFileSync(join(game, file), "namespace UnityTests.EditMode { class MergeEnergyTests { [NUnit.Framework.Test] public void VerifyMerge() {} } }");
  writeFileSync(join(game, "Assets/Board.cs"), "class Unrelated {}");
  const status = git("status", "--porcelain"), refs = git("for-each-ref");
  const method = "UnityTests.EditMode.MergeEnergyTests.VerifyMerge";
  const fields = { mode: "editmode", method, testSource: { file, assemblyReferences: ["Game.Hotfix"] }, businessSource: "head" };
  const planned = await call({ ...fields, action: "plan", commit, checks: ["source", "editmode"] });
  expect(planned).toMatchObject({ blocked: [], launches: 0, shared: { tests: [method], startFields: fields } });
  const input = { ...planned.shared.startFields, action: "precheck", commit };
  const checked = await call(input);
  expect(checked).toMatchObject({ head: commit, ephemeral: true, method, sourcePreflight: "checked", businessSource: "head",
    testSource: { ...fields.testSource, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) } });
  expect(git("show", checked.commit + ":Assets/Board.cs")).toBe("class Board {}");
  expect(git("show", checked.commit + ":" + checked.testSource.projectedFile)).toContain("VerifyMerge");
  expect(await call({ ...input, method: "MergeEnergyTests.VerifyMerge" })).toMatchObject({ sourcePreflight: "unverified", status: "failed" });
  expect(await call({ ...input, additionalTests: ["Other.Tests.SameName"] })).toMatchObject({
    sourcePreflight: "unverified", status: "failed", message: expect.stringContaining("同一份测试源码"),
  });
  await expect(call({ ...input, snapshotPaths: ["Assets/Board.cs"] })).rejects.toThrow(/HEAD/);
  await expect(call({ ...input, mode: "test" })).rejects.toThrow(/EditMode/);
  await expect(call({ action: "status", testSource: fields.testSource })).rejects.toThrow(/快照/);
  await expect(call({ ...input, action: "start", commit: "b".repeat(40) })).rejects.toThrow(/提交/);
  expect(git("status", "--porcelain")).toBe(status);
  expect(git("for-each-ref")).toBe(refs);
  expect(idle.probeEditor).not.toHaveBeenCalled();
}, 60_000);

it.skipIf(process.platform !== "win32")("checks a declared EditMode method through the real personal MCP snapshot without collecting unrelated or ignored changes", async () => {
  git("init", "-qb", "main");
  mkdirSync(join(game, "Assets"));
  const editModeFile = "Assets/PanelTests.cs", ignored = "Assets/IgnoredFixture.cs", other = "Assets/Other.cs";
  const changed = "namespace Team { public class PanelTests { [NUnit.Framework.Test] public void Renders() {} } }";
  writeFileSync(join(game, ".gitignore"), "/Library/\n/Assets/IgnoredFixture.cs*\n");
  writeFileSync(join(game, editModeFile), "class Original {}");
  writeFileSync(join(game, editModeFile + ".meta"), "fileFormatVersion: 2\nguid: " + "a".repeat(32) + "\n");
  writeFileSync(join(game, other), "class Committed {}");
  git("add", ".");
  git("commit", "-qm", "base");
  const commit = git("rev-parse", "HEAD"), call = tool(worker().id, "team_unity_verification");
  writeFileSync(join(game, editModeFile), changed);
  writeFileSync(join(game, other), "class UnrelatedStaged {}");
  git("add", "--", other);
  writeFileSync(join(game, "Assets/NewUnrelated.cs"), "class UnrelatedUntracked {}");
  writeFileSync(join(game, ignored), changed);
  writeFileSync(join(game, ignored + ".meta"), "fileFormatVersion: 2\nguid: " + "b".repeat(32) + "\n");
  const refs = git("for-each-ref"), status = git("status", "--porcelain");
  const mode = "editmode", method = "Team.PanelTests.Renders", snapshotPaths = [editModeFile];
  const fields = { mode, method, snapshotPaths, editModeFile };
  const planned = await call({ ...fields, action: "plan", checks: ["source", "editmode"] });
  expect(planned).toMatchObject({ previewOnly: true, launches: 0, commit, blocked: [],
    shared: { sourcePreflight: "pending", startFields: { ...fields, method: "UnityTests.EditMode." + method } } });
  expect(git("for-each-ref")).toBe(refs);
  const input = { ...planned.shared.startFields, action: "precheck", commit };
  const result = await call(input);
  expect(result).toMatchObject({ ephemeral: true, head: commit, method, sourcePreflight: "checked", snapshotPaths });
  expect(git("show", result.commit + ":" + editModeFile)).toBe(changed);
  expect(git("show", result.commit + ":" + other)).toBe("class Committed {}");
  expect(git("ls-tree", result.commit, "--", "Assets/NewUnrelated.cs", ignored)).toBe("");
  const undeclared = await call({ ...input, editModeFile: undefined });
  expect(undeclared).toMatchObject({ sourcePreflight: "undeclared", status: "inconclusive" });
  expect(await call({ action: "precheck", mode, commit, snapshotPaths })).toMatchObject({ sourcePreflight: "undeclared", status: "inconclusive" });
  expect(await call({ ...input, additionalTests: ["Team.PanelTests.Missing"] })).toMatchObject({
    sourcePreflight: "unverified", status: "failed", message: expect.stringContaining("Team.PanelTests.Missing"),
  });
  await expect(call({ ...input, additionalTests: [method] })).rejects.toThrow(/重复/);
  const missing = await call({ ...input, editModeFile: ignored });
  expect(missing).toMatchObject({ sourcePreflight: "unverified", status: "failed" });
  await expect(call({ ...input, editModeFile: ignored, snapshotPaths: [ignored] })).rejects.toThrow(/忽略/);
  expect(git("for-each-ref")).toBe(refs);
  expect(git("status", "--porcelain")).toBe(status);
  expect(git("show", ":" + other)).toBe("class UnrelatedStaged {}");
  expect(store.getKv("plane-unity.runs")).toBeUndefined();
  expect(idle.probeEditor).not.toHaveBeenCalled();
}, 60_000);

it.skipIf(process.platform !== "win32")("routes matching original requests to a lease without touching a different version or auto-enqueueing", async () => {
  git("init", "-qb", "main");
  mkdirSync(join(game, "Assets"));
  writeFileSync(join(game, "Assets/Test.cs"), "class Example {}");
  writeFileSync(join(game, ".gitignore"), "/Library/\n");
  git("add", ".");
  git("commit", "-qm", "fixture");
  const commit = git("rev-parse", "HEAD"), a = worker();
  const call = tool(a.id, "team_unity_verification");
  const verify = vi.spyOn(host.unity!, "verifyUnityForTask").mockResolvedValue({ commit } as Awaited<ReturnType<NonNullable<HostService["unity"]>["verifyUnityForTask"]>>);
  writeFileSync(join(game, "Assets/Test.cs"), "class Example { int x; }");
  writeFileSync(join(game, "Assets/Other.cs"), "class Unrelated {}");
  const before = git("status", "--porcelain"), refs = git("for-each-ref");
  const snapshotPaths = ["Assets/Test.cs"];
  const plan = { action: "plan", checks: ["source", "editmode"], snapshotPaths };
  expect(await call(plan)).toMatchObject({ launches: 0, previewOnly: true, commit, shared: {
    mode: "editmode", plannedLaunches: 0, startFields: { snapshotPaths }, sourcePreflight: "undeclared",
  } });
  expect(await call({ ...plan, method: "Example.Check", editModeFile: "Assets/Test.cs" })).toMatchObject({ launches: 0, blocked: [], shared: {
    mode: "editmode", startFields: { snapshotPaths, editModeFile: "Assets/Test.cs", method: "UnityTests.EditMode.Example.Check" },
  } });
  expect(verify).not.toHaveBeenCalled();
  expect(git("status", "--porcelain")).toBe(before);
  expect(git("for-each-ref")).toBe(refs);
  git("add", ".");
  git("commit", "-qm", "second fixture");
  const clean = git("rev-parse", "HEAD");
  instance();
  configure("personal", "foreground");
  await expect(call({ action: "start", commit, mode: "compile" })).rejects.toThrow(/提交已变化/);
  await expect(call({ action: "start", commit: clean, mode: "compile" })).rejects.toThrow(/unity_editor_slot.*"purpose":"compile"/);
  await expect(call({ action: "start", commit: clean, mode: "editmode", method: "UnityTests.EditMode.Example.Check" })).rejects.toThrow(/unity_editor_slot.*"testMethod":"Example.Check"/);
  expect(verify).not.toHaveBeenCalled();
  expect(host.editorSlots.entries()).toEqual([]);
  expect(idle.probeEditor).not.toHaveBeenCalled();
  await call({ action: "start", commit: clean, mode: "visual", method: "Example.Check" });
  await call({ action: "start", commit: clean, mode: "compile", snapshotPaths: ["Assets/Test.cs"] });
  expect(verify).toHaveBeenCalledTimes(2);
}, 20000);
