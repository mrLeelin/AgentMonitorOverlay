import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it, vi } from "vitest";
import { REVIEW_RUNS_KEY } from "../../store/review-checkouts.js";
import { UnityVerification } from "./task-review.js";
import { Store } from "../../store/store.js";
import { TaskPlanWorktrees } from "../taskplans/worktrees.js";
import { reviewBranch, reviewGit, reviewRef } from "../repository/review-repository.js";
import { prepareReviewCommit } from "../teamtasks/plane-original-review-git.js";
import { sourceUnityBuildTarget } from "./build-target.js";
import { resolveUnityLayout } from "../unityproject/unity-layout.js";
import { readyLog, type UnityLaunch, type UnityProcessState } from "./shared-process.js";
import { SharedUnityReviews, lockEditor, unityEditorCandidates } from "./shared-review.js";
import { bindUnityTestPlugin } from "./plugin.test-support.js";

const git = (cwd: string, ...args: string[]) => reviewGit(cwd, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", ...args]);

function editorSettings(active: number, selected: number, locations: string[] = []): Buffer {
  const fields = [
    ["Base", 0, -1], ["m_ObjectHideFlags", 1, 4], ["m_BuildLocation", 1, -1], ["Array", 2, -1],
    ["size", 3, 4], ["data", 3, -1], ["Array", 4, -1], ["size", 5, 4], ["data", 5, 1],
    ["m_ActiveBuildTarget", 1, 4], ["m_ActivePlatformGuid", 1, 16], ["m_SelectedBuildTarget", 1, 4],
  ] as const;
  const names = Buffer.from(fields.map(([name]) => name + "\0").join(""));
  const encodedLocations = Buffer.concat(locations.map((location) => {
    const bytes = Buffer.from(location);
    const encoded = Buffer.alloc(4 + Math.ceil(bytes.length / 4) * 4);
    encoded.writeUInt32LE(bytes.length);
    bytes.copy(encoded, 4);
    return encoded;
  }));
  const headerSize = 48, version = Buffer.from("6000.3.6f1\0");
  const flag = headerSize + version.length + 4, type = flag + 5, tree = type + 23;
  const strings = tree + 8 + fields.length * 32, stringsEnd = strings + names.length;
  const object = Math.ceil((stringsEnd + 8) / 4) * 4;
  const data = object + 24, objectSize = 32 + encodedLocations.length;
  const asset = Buffer.alloc(data + objectSize);
  asset.writeUInt32BE(22, 8);
  asset.writeUInt32BE(data - headerSize, 20);
  asset.writeBigUInt64BE(BigInt(asset.length), 24);
  asset.writeBigUInt64BE(BigInt(data), 32);
  version.copy(asset, headerSize);
  asset[flag] = 1;
  asset.writeUInt32LE(1, flag + 1);
  asset.writeUInt32LE(1051, type);
  asset.writeUInt32LE(fields.length, tree);
  asset.writeUInt32LE(names.length, tree + 4);
  let nameOffset = 0;
  fields.forEach(([name, level, size], index) => {
    const node = tree + 8 + index * 32;
    asset[node + 2] = level;
    asset.writeUInt32LE(nameOffset, node + 8);
    asset.writeInt32LE(size, node + 12);
    nameOffset += Buffer.byteLength(name) + 1;
  });
  names.copy(asset, strings);
  asset.writeUInt32LE(1, stringsEnd + 4);
  asset.writeUInt32LE(objectSize, object + 16);
  asset.writeUInt32LE(locations.length, data + 4);
  encodedLocations.copy(asset, data + 8);
  asset.writeInt32LE(active, data + 8 + encodedLocations.length);
  asset.writeInt32LE(selected, data + 28 + encodedLocations.length);
  return asset;
}

it("reads the active Unity target rather than the selected target or an earlier build location", () => {
  const project = mkdtempSync(join(tmpdir(), "amo-unity-target-"));
  const library = join(project, "Library"), file = join(library, "EditorUserBuildSettings.asset");
  try {
    expect(sourceUnityBuildTarget(project)).toBeUndefined();
    mkdirSync(library);
    const android = editorSettings(13, 19, ["", "Builds/Windows/Demo.exe", "Builds/安卓.apk"]);
    writeFileSync(file, android);
    expect(sourceUnityBuildTarget(project)).toBe("android");
    writeFileSync(file, editorSettings(19, 13));
    expect(sourceUnityBuildTarget(project)).toBe("win64");
    writeFileSync(file, editorSettings(999, 13));
    expect(sourceUnityBuildTarget(project)).toBeUndefined();
    writeFileSync(file, android.subarray(0, -2));
    expect(sourceUnityBuildTarget(project)).toBeUndefined();
  } finally { removeTempDir(project); }
});

it("looks for the Editor in Unity Hub's install location before Program Files, skipping an unreadable setting", () => {
  const appData = mkdtempSync(join(tmpdir(), "amo-unity-hub-"));
  const installs = join(appData, "Installs");
  const programFiles = join(appData, "Program Files");
  const env = { APPDATA: appData, ProgramFiles: programFiles };
  const hubDefault = join(programFiles, "Unity", "Hub", "Editor", "6000.3.6f1", "Editor", "Unity.exe");
  try {
    // No Hub setting: only the Host's own setting and Hub's default, as before.
    expect(unityEditorCandidates("6000.3.6f1", { ...env, AMO_STUDIO_UNITY_EDITOR: "C:\\Own\\Unity.exe" })).toEqual(["C:\\Own\\Unity.exe", hubDefault]);
    mkdirSync(join(appData, "UnityHub"));
    writeFileSync(join(appData, "UnityHub", "secondaryInstallPath.json"), JSON.stringify(installs));
    expect(unityEditorCandidates("6000.3.6f1", env)).toEqual([join(installs, "6000.3.6f1", "Editor", "Unity.exe"), hubDefault]);
    for (const broken of ["{not json", JSON.stringify({ path: installs }), JSON.stringify("relative\\Installs")]) {
      writeFileSync(join(appData, "UnityHub", "secondaryInstallPath.json"), broken);
      expect(unityEditorCandidates("6000.3.6f1", env)).toEqual([hubDefault]);
    }
  } finally { removeTempDir(appData); }
});

it("keeps a readiness marker split across reads even when Unity writes more log output", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-unity-ready-"));
  const log = join(root, "editor.log");
  try {
    const ready = readyLog(log);
    expect(await ready()).toBe(false);
    writeFileSync(log, "x".repeat(64 * 1024 - 5) + "AMO_UNITY");
    expect(await ready()).toBe(false);
    appendFileSync(log, "_RUN_READY\n" + "x".repeat(100 * 1024));
    expect(await ready()).toBe(true);
    expect(await ready()).toBe(true);
  } finally { removeTempDir(root); }
});

it("uses tracked layouts at the approved and delivery versions and refuses ambiguous registration", () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "amo-unity-layout-")));
  const game = (path: string) => {
    for (const dir of ["Assets", "Packages", "ProjectSettings"]) mkdirSync(join(path, dir), { recursive: true });
    writeFileSync(join(path, "Assets", "seed.txt"), "asset");
    writeFileSync(join(path, "Packages", "manifest.json"), "{}");
    writeFileSync(join(path, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 6000.3.6f1");
  };
  try {
    git(repo, "init", "-qb", "main");
    git(repo, "commit", "--allow-empty", "-qm", "non-Unity");
    const plain = reviewRef(repo)!;
    const nested = join(repo, "JellybeanUnity");
    game(nested);
    git(repo, "add", "JellybeanUnity");
    git(repo, "commit", "-qm", "nested project");
    const base = reviewRef(repo)!;
    game(repo);
    expect(resolveUnityLayout(repo, plain)).toBeUndefined();
    expect(resolveUnityLayout(repo, base)).toEqual({ root: repo, directory: "JellybeanUnity" });
    expect(resolveUnityLayout(nested, base)).toEqual({ root: repo, directory: "JellybeanUnity" });
    git(repo, "add", "Assets", "Packages", "ProjectSettings");
    git(repo, "commit", "-qm", "second project at Git root");
    const ambiguous = reviewRef(repo)!;
    expect(() => resolveUnityLayout(repo, base, ambiguous)).toThrow("多个 Unity 工程");
    expect(resolveUnityLayout(nested, ambiguous)).toEqual({ root: repo, directory: "JellybeanUnity" });
    git(repo, "rm", "-qr", "JellybeanUnity");
    git(repo, "commit", "-qm", "only root project");
    const direct = reviewRef(repo)!;
    expect(resolveUnityLayout(repo, direct)).toEqual({ root: repo, directory: "" });
    expect(() => resolveUnityLayout(repo, base, direct)).toThrow("与开工基准不同");
  } finally {
    removeTempDir(repo);
  }
});

it("checks only structural changes between frozen Unity commits and keeps the base inventory independent", () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "amo-unity-structure-")));
  const dir = "客户端 [1]", game = join(repo, dir), trace = join(repo, ".git", "trace.json");
  const commit = () => {
    git(repo, "commit", "-qm", "fixture");
    return reviewRef(repo)!;
  };
  const seed = (name: string) => {
    for (const path of ["Assets", "Packages", "ProjectSettings"]) mkdirSync(join(repo, name, path), { recursive: true });
    writeFileSync(join(repo, name, "Assets/seed.txt"), "tracked");
    writeFileSync(join(repo, name, "Packages/manifest.json"), "{}");
    writeFileSync(join(repo, name, "ProjectSettings/ProjectVersion.txt"), "fixture");
    git(repo, "add", "--", name);
  };
  try {
    git(repo, "init", "-qb", "main");
    seed(dir);
    const base = commit();
    expect(resolveUnityLayout(repo, base)?.directory).toBe(dir);
    expect(resolveUnityLayout(game, base)?.directory).toBe(dir);
    git(repo, "mv", dir + "/Assets/seed.txt", dir + "/Assets/renamed.txt");
    const renamed = commit();
    seed("Other");
    const multiple = commit();
    git(repo, "rm", "-q", "--", dir + "/Assets/renamed.txt");
    const empty = commit();
    const marker = dir + "/Packages/manifest.json";
    const blob = git(repo, "rev-parse", base + ":" + marker).trim();
    git(repo, "update-index", "--cacheinfo", "120000", blob, marker);
    git(repo, "update-index", "--add", "--cacheinfo", "100644", blob, dir + "/Assets/new.txt");
    const linked = commit();
    vi.stubEnv("GIT_TRACE2_EVENT", trace);
    expect(resolveUnityLayout(repo, base, renamed)?.directory).toBe(dir);
    expect(() => resolveUnityLayout(repo, base, multiple)).toThrow("多个 Unity 工程");
    expect(resolveUnityLayout(game, base, multiple)?.directory).toBe(dir);
    expect(() => resolveUnityLayout(game, base, empty)).toThrow("与开工基准不同");
    expect(() => resolveUnityLayout(game, base, linked)).toThrow("与开工基准不同");
    expect(resolveUnityLayout(game, base, renamed)?.directory).toBe(dir);
    expect(resolveUnityLayout(game, base)?.directory).toBe(dir);
    const commands = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line))
      .filter(row => row.event === "cmd_name").map(row => row.name);
    expect(commands.filter(name => name === "diff-tree")).toHaveLength(6);
    expect(commands).not.toContain("ls-tree");
  } finally {
    vi.unstubAllEnvs();
    removeTempDir(repo);
  }
});

it.skipIf(process.platform !== "win32")("serializes a bot and an ordinary task on the same full tree across Host recovery and rework", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "amo-unity-plane-test-")));
  const repo = join(root, "source"), db = join(root, "data", "studio.db");
  const editor = join(root, "Unity.exe");
  writeFileSync(editor, "fixture executable; the test substitutes the process");
  mkdirSync(join(repo, "Game", "Assets", "Included"), { recursive: true });
  mkdirSync(join(repo, "Game", "Assets", "Other"), { recursive: true });
  mkdirSync(join(repo, "Game", "ProjectSettings"));
  mkdirSync(join(repo, "Game", "Packages"));
  for (const file of ["manifest.json", "packages-lock.json"])
    writeFileSync(join(repo, "Game", "Packages", file), JSON.stringify({ dependencies: {} }));
  writeFileSync(join(repo, "Game", "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 6000.3.6f1\n");
  const settingsAsset = "Assets/Editor/Log/LogChannelSettings.asset", settingsMeta = settingsAsset + ".meta";
  const originalMeta = "fileFormatVersion: 2\nguid: 41cbd5a1b2f2c694780abf5fc7900702\nNativeFormatImporter:\n  externalObjects: {}\n";
  mkdirSync(dirname(join(repo, "Game", settingsMeta)), { recursive: true });
  writeFileSync(join(repo, "Game", settingsMeta), originalMeta);
  writeFileSync(join(repo, ".gitignore"), `/Game/Library/\n/Game/*.csproj\n/Game/LogData/\n/Game/ManualSettings.json\n/Game/${settingsAsset}\n`);
  writeFileSync(join(repo, "AGENTS.md"), "fixture guidance");
  writeFileSync(join(repo, "Game", "Assets", "Included", "edit.txt"), "base");
  writeFileSync(join(repo, "Game", "Assets", "Included", "delete.txt"), "remove this");
  writeFileSync(join(repo, "Game", "Assets", "Other", "always.bin"), Buffer.from([255, 0, 100, 1]));
  const table = "Game/Assets/Included/table.bytes";
  const tableBlob = "alpha\nbeta\n";
  const tableOldCheckout = tableBlob.replaceAll("\n", "\r\n");
  writeFileSync(join(repo, table), tableBlob);
  const es3 = "Assets/Plugins/Easy Save 3/Resources/ES3/ES3Defaults.asset";
  const es3Source = join(repo, "Game", es3);
  const assemblies = "MonoBehaviour:\n  settings:\n    assemblyNames:\n    - Core.Runtime\n    - Feature.Obsolete\n    - Game.Runtime\n    - Tools.Runtime\n    typeChecking: 1\n";
  mkdirSync(dirname(es3Source), { recursive: true });
  writeFileSync(es3Source, assemblies);
  git(repo, "init", "-qb", "main");
  git(repo, "config", "core.autocrlf", "true");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  const base = reviewRef(repo)!, project = join(repo, "Game");
  const originalLibrary = join(project, "Library"), originalSettings = join(originalLibrary, "EditorUserBuildSettings.asset");
  const android = editorSettings(13, 19);
  mkdirSync(originalLibrary);
  writeFileSync(originalSettings, android);
  let store = new Store(db);
  let plugin = bindUnityTestPlugin(store);
  try {
    const workspace = store.addWorkspace({ path: project, name: "Unity" });
    const worktrees = new TaskPlanWorktrees(() => store, () => undefined, () => [], () => {});
    const candidate = async (item: string, letter: number, scriptGuid?: string) => {
      const task = store.createTask({ title: item, workspaceId: workspace.id });
      worktrees.assign(task, base, [], undefined, ["Assets/Included"]);
      const target = (await worktrees.prepare(task.id))!;
      const path = (file: string) => join(target.cwd, "Assets", "Included", file);
      expect(existsSync(join(target.cwd, "Assets", "Other", "always.bin"))).toBe(false);
      expect(existsSync(join(target.cwd, "..", "AGENTS.md"))).toBe(true);
      writeFileSync(path("edit.txt"), item);
      git(target.cwd, "add", "Assets/Included/edit.txt");
      git(target.cwd, "rm", "--", "Assets/Included/delete.txt");
      writeFileSync(path(`${item}.bin`), Buffer.from([0, letter, 255]));
      writeFileSync(path(`${item}.bin.meta`), `guid: ${item}`);
      if (item === "QA-2") {
        const expanded = await worktrees.expand(task.id, ["Assets/Other/always.bin"]);
        expect(expanded.sparsePaths).toEqual(["Assets/Included", "Assets/Other/always.bin"]);
        expect(readFileSync(path("edit.txt"), "utf8")).toBe(item);
        expect(git(target.cwd, "diff", "--cached", "--name-only")).toContain("edit.txt");
      }
      const changedPaths = ["edit.txt", "delete.txt", `${item}.bin`, `${item}.bin.meta`].map((name) => "Game/Assets/Included/" + name);
      if (item === "QA-2") {
        writeFileSync(path(".gitattributes"), "*.bytes -text\n");
        git(target.cwd, "restore", "--source=" + base, "--worktree", "--", "Assets/Included/table.bytes");
        changedPaths.push("Game/Assets/Included/.gitattributes");
      }
      if (scriptGuid) {
        writeFileSync(path("Test.cs"), "class Test {}");
        writeFileSync(path("Test.cs.meta"), `fileFormatVersion: 2\r\nguid: ${scriptGuid}\r\n`);
        changedPaths.push("Game/Assets/Included/Test.cs", "Game/Assets/Included/Test.cs.meta");
      }
      return prepareReviewCommit(project, { taskId: task.id, sessionId: "fixture", cwd: target.cwd, baseCommit: base, changedPaths }, base, `refs/amo/test/${item}`, () => {});
    };
    const first = { jobId: "job-1", taskId: "root-1", resultId: "result-1", item: "QA-1", path: repo, base, commit: await candidate("QA-1", 1) };
    const second = { jobId: "job-2", taskId: "root-2", resultId: "result-2", item: "QA-2", path: project, base, commit: await candidate("QA-2", 2), executionSessionId: "ordinary-agent" };
    const latest = new Map([[first.jobId, first], [second.jobId, second]]);
    const launches: [string, UnityLaunch][] = [];
    const saveStatus = (dir: string, state: UnityProcessState) => writeFileSync(join(dir, "status.json"), JSON.stringify(state));
    const mock = (dir: string) => {
      const spec = JSON.parse(readFileSync(join(dir, "launch.json"), "utf8")) as UnityLaunch;
      launches.push([dir, spec]);
      writeFileSync(join(dir, "owner.json"), JSON.stringify({ pid: process.pid }));
      saveStatus(dir, { state: "recording", editorPid: process.pid });
    };
    const launchQueue = (db: Store) => new SharedUnityReviews(() => db, (run) => latest.get(run.jobId)?.resultId === run.resultId, () => {}, () => true, mock);
    let queue = launchQueue(store);
    const firstInput = { ...first, editor, seconds: 3, method: "Fixture.Run" };
    const runId = queue.enqueue(first, firstInput, true);
    expect(queue.enqueue(first, firstInput, true)).toBe(runId);
    expect(() => queue.enqueue(first, { ...firstInput, method: "Fixture.Other" }, true)).toThrow("另一项 Unity 验收");
    expect(() => queue.enqueue(first, firstInput, true, 7)).toThrow("另一项 Unity 验收");
    expect(queue.view(first)?.current).toMatchObject({ id: runId, state: "preparing", timings: { queueMs: 0 } });
    const { key, checkout } = queue.worktreeCheckouts()[0]!;
    expect(existsSync(checkout)).toBe(false);
    const secondInput = { ...second, editor, method: "UnityTests.PlayMode.Fixture.Test.Run", buildTarget: "win64" as const,
      additionalTests: ["Fixture.Test.Second", "Fixture.Test.First"] };
    const secondId = queue.enqueue(second, secondInput, true, 2, "visual");
    expect(queue.view(second)).toMatchObject({ current: { state: "queued" }, position: 1, occupant: { id: runId } });
    expect(queue.enqueue(second, secondInput, true, 2, "visual")).toBe(secondId);
    expect(queue.enqueue(second, { ...secondInput, additionalTests: [...secondInput.additionalTests].reverse() }, true, 2, "visual")).toBe(secondId);
    expect(() => queue.enqueue(second, { ...secondInput, additionalTests: ["Fixture.Test.First"] }, true, 2, "visual")).toThrow("另一项 Unity 验收");
    expect(queue.worktreeCheckouts().find(row => row.key === key)?.busy).toBe(true);
    const waitOptions = { timeout: 15_000 };
    await vi.waitFor(() => expect(queue.view(first)?.current?.state).toBe("recording"), waitOptions);
    expect(queue.view(second)).toMatchObject({ occupant: { item: "QA-1" }, position: 1 });
    const missing = { ...second, jobId: "missing", taskId: "missing", resultId: "missing", unityTestSource: "Game/Assets/Missing.cs" };
    const stale = { ...first, jobId: "stale", taskId: "stale", resultId: "stale", unityTestSource: missing.unityTestSource };
    latest.set(missing.jobId, missing);
    latest.set(stale.jobId, stale);
    const missingId = queue.enqueue(missing, { ...secondInput, ...missing }, true, 2, "visual");
    expect(queue.enqueue(missing, { ...secondInput, ...missing }, true, 2, "visual")).toBe(missingId);
    expect(queue.view(missing)?.current?.waitReason).toBe("preflight");
    expect(queue.view(missing)?.position).toBeUndefined();
    expect((await queue.botOutcome(missing))?.position).toBeUndefined();
    expect(await queue.botOutcome(second)).toMatchObject({ position: 1, waitReason: "checkout", sourcePreflight: "undeclared" });
    queue.enqueue(stale, { ...firstInput, ...stale, method: secondInput.method }, true, 2);
    latest.delete(stale.jobId);
    await vi.waitFor(() => {
      expect(queue.latestRun(missing.jobId, missing.taskId, missing.resultId)).toMatchObject({ state: "failed", failureStage: "candidate", message: expect.stringContaining("Missing.cs") });
      expect(queue.latestRun(stale.jobId, stale.taskId, stale.resultId)).toMatchObject({ state: "failed", failureStage: "environment", message: expect.stringContaining("已变化") });
    }, waitOptions);
    expect((await queue.botOutcome(missing))?.complete).toBe(false);
    expect(queue.view(second)).toMatchObject({ occupant: { item: "QA-1", state: "recording" }, position: 1 });
    expect(launches).toHaveLength(1);
    const [firstDir, a] = launches[0]!;
    expect(a.buildTarget).toBe("android");
    expect(a.recipe).toMatchObject({ kind: "window", waitForCompletion: true });
    const asset = (file: string) => join(a.cwd, "Assets", "Included", file);
    expect(readFileSync(asset("QA-1.bin"))).toEqual(Buffer.from([0, 1, 255]));
    expect(readFileSync(asset("table.bytes"), "utf8")).toBe(tableOldCheckout);
    expect(readFileSync(asset("QA-1.bin.meta"), "utf8")).toBe("guid: QA-1");
    expect(existsSync(asset("delete.txt"))).toBe(false);
    expect(readFileSync(join(a.cwd, "Assets", "Other", "always.bin"))).toEqual(Buffer.from([255, 0, 100, 1]));
    mkdirSync(join(a.cwd, "Library"));
    writeFileSync(join(a.cwd, "Library", "private"), "shared only by the dedicated Editor");
    writeFileSync(join(firstDir, "runtime.mp4"), "first recorder fixture");
    saveStatus(firstDir, { state: "playing", editorPid: process.pid, video: true });
    await vi.waitFor(() => expect(queue.view(first)?.current?.state).toBe("playing"), waitOptions);
    writeFileSync(asset("after-first-run.txt"), "Editor residue");
    expect(queue.worktreeCheckouts().find(row => row.key === key)?.busy).toBe(true);
    expect(queue.view(second)?.current?.state).toBe("queued");
    expect(launches).toHaveLength(1);
    expect(reviewRef(a.cwd)).toBe(first.commit);
    expect(queue.proof(first)).toBeUndefined();
    const adapter = { ...first, jobId: "adapter", taskId: "adapter", resultId: "adapter" };
    latest.set(adapter.jobId, adapter);
    const adapterId = queue.enqueue(adapter, { ...firstInput, ...adapter, method: secondInput.method, requireFramework: true }, true, 2);
    await queue.stop();
    await plugin.stop();
    store.close();
    store = new Store(db);
    plugin = bindUnityTestPlugin(store);
    queue = launchQueue(store);
    queue.resume();
    await vi.waitFor(() => expect(queue.latestRun(adapter.jobId, adapter.taskId, adapter.resultId)).toMatchObject({
      id: adapterId, state: "failed", failureStage: "environment", message: expect.stringContaining("加载入口"),
    }), waitOptions);
    expect(queue.view(second)?.position).toBe(1);
    expect(launches).toHaveLength(1);
    const videoEvidence = { nunitPassed: false, logVerified: false, video: true, completion: true, assertions: null };
    saveStatus(firstDir, { state: "ready", video: true, evidence: videoEvidence });
    // Finishing the recovered checkout, preparing the next candidate and observing its recorder
    // are separate transitions. A slow Git cleanup should not consume the recorder's polling budget.
    await vi.waitFor(() => expect(queue.view(first)?.current?.state, queue.view(first)?.current?.message).toBe("ready"), waitOptions);
    await vi.waitFor(() => expect(launches).toHaveLength(2), waitOptions);
    await vi.waitFor(() => {
      expect(queue.view(second)?.current?.state, queue.view(second)?.current?.message).toBe("recording");
      expect(launches).toHaveLength(2);
    }, waitOptions);
    const [secondDir, b] = launches[1]!;
    expect(a.cwd).toBe(b.cwd);
    expect(b.buildTarget).toBe("win64");
    expect(b.recipe).toMatchObject({ kind: "sequence", waitForCompletion: false });
    expect(reviewRef(b.cwd)).toBe(second.commit);
    expect(existsSync(asset("after-first-run.txt"))).toBe(false);
    expect(existsSync(asset("QA-1.bin"))).toBe(false);
    expect(readFileSync(asset("QA-2.bin"))).toEqual(Buffer.from([0, 2, 255]));
    expect(readFileSync(asset("table.bytes"), "utf8")).toBe(tableBlob);
    expect(readFileSync(join(b.cwd, "Library", "private"), "utf8")).toContain("dedicated Editor");
    expect(readFileSync(originalSettings)).toEqual(android);
    expect(existsSync(join(originalLibrary, "private"))).toBe(false);
    expect(reviewRef(repo)).toBe(base);
    writeFileSync(join(secondDir, "runtime.mp4"), "second recorder fixture");
    writeFileSync(join(secondDir, "tests.xml"), "<test-run />");
    writeFileSync(join(secondDir, "frame-index.tsv"), "index\tframe\n");
    saveStatus(secondDir, { state: "ready", video: true, evidence: { ...videoEvidence, nunitPassed: true,
      assertions: { complete: true, count: 2, passed: true } } });
    await vi.waitFor(() => expect(queue.view(second)?.current?.state).toBe("ready"), waitOptions);
    const secondRun = queue.view(second)!.current!;
    await queue.reclaimStorage(Date.now(), () => false, () => {}, true);
    expect(existsSync(checkout)).toBe(true);
    expect(secondRun.evidenceFiles).toEqual(["nunit", "frame-index"]);
    expect(readFileSync(queue.media(second.taskId, secondRun.id, "nunit").path, "utf8")).toBe("<test-run />");
    expect(() => queue.media(second.taskId, secondRun.id, "observations")).toThrow(/未保存/);
    expect(() => queue.media(first.taskId, secondRun.id, "frame-index")).toThrow(/找不到/);
    writeFileSync(join(secondDir, "editor.log"), "line1\nAssets/Tests/Foo.cs(10,5): error CS0246: Missing type\nline3\n");
    const logSlice = await queue.readRunLog(second, { runId: secondRun.id, file: "log", query: "CS0246" });
    expect(logSlice).toMatchObject({ runId: secondRun.id, file: "log", matchedLines: 1, content: expect.stringContaining("L2:") });
    await expect(queue.readRunLog(first, { runId: secondRun.id, file: "log" })).rejects.toThrow(/找不到/);
    // An older Host may leave the previous checkout's conversion behind even after switching HEAD.
    writeFileSync(asset("table.bytes"), tableOldCheckout);
    const rerun = { ...first, resultId: "result-3", commit: await candidate("QA-3", 3) };
    latest.set(first.jobId, rerun);
    queue.enqueue(rerun, { ...rerun, editor, method: "Fixture.Run" }, true);
    await vi.waitFor(() => expect(launches).toHaveLength(3), waitOptions);
    const [thirdDir, c] = launches[2]!;
    expect(c.buildTarget).toBe("android");
    expect(existsSync(asset("QA-2.bin"))).toBe(false);
    expect(readFileSync(asset("QA-3.bin"))).toEqual(Buffer.from([0, 3, 255]));
    expect(readFileSync(asset("table.bytes"), "utf8")).toBe(tableOldCheckout);
    expect(queue.view(rerun)).toMatchObject({ current: { resultId: "result-3" }, history: [{ resultId: "result-1", video: true }] });
    const firstVideo = queue.view(rerun)!.history[0]!.id;
    expect(readFileSync(queue.media(first.taskId, firstVideo, "video").path, "utf8")).toBe("first recorder fixture");
    expect(() => queue.media(second.taskId, firstVideo, "video")).toThrow(/找不到/);
    expect(queue.proof(rerun)).toBeUndefined();
    writeFileSync(join(thirdDir, "runtime.mp4"), "rework recorder fixture");
    writeFileSync(join(thirdDir, "editor.log"), 'AMO_UNITY_CHECK {"index":1,"passed":true,"observed":"Rendered the updated scene"}\nAMO_UNITY_RUN_COMPLETE\n');
    writeFileSync(join(b.cwd, "Assets", "uncommitted.txt"), "unexpected residue");
    saveStatus(thirdDir, { state: "ready", video: true, evidence: videoEvidence });
    await vi.waitFor(() => expect(queue.view(rerun)?.current?.state).toBe("ready"), waitOptions);
    expect(await queue.botOutcome(rerun)).toMatchObject({ state: "ready", complete: true,
      checks: [{ index: 1, passed: true, observed: "Rendered the updated scene" }] });
    expect(queue.proof(rerun)).toBeDefined();
    expect(existsSync(join(b.cwd, "Assets", "uncommitted.txt"))).toBe(false);
    const invalid = { ...first, resultId: "result-4", commit: await candidate("QA-4", 4, "a".repeat(33)) };
    latest.set(first.jobId, invalid);
    queue.enqueue(invalid, { ...invalid, editor, method: "UnityTests.PlayMode.Fixture.Test.Run" }, true);
    await vi.waitFor(() => expect(queue.view(invalid)?.current).toMatchObject({ state: "failed", failureStage: "candidate",
      message: expect.stringContaining("32 位 GUID") }), waitOptions);
    expect(launches).toHaveLength(3);
    const fixed = { ...first, resultId: "result-5", commit: await candidate("QA-5", 5, "a".repeat(32)) };
    latest.set(first.jobId, fixed);
    queue.enqueue(fixed, { ...fixed, editor, method: "UnityTests.PlayMode.Fixture.Test.Run" }, true);
    await vi.waitFor(() => expect(launches, queue.view(fixed)?.current?.message).toHaveLength(4), waitOptions);
    saveStatus(launches[3]![0], { state: "failed", message: "end of fixture run" });
    await vi.waitFor(() => expect(queue.view(fixed)?.current?.state).toBe("failed"), waitOptions);
    // A replacement candidate with a new commit hash but identical Git tree and test entry must be detected as a duplicate failed run.
    const sameTreeCommit = git(repo, "commit-tree", git(repo, "rev-parse", `${fixed.commit}^{tree}`).trim(), "-p", base, "-m", "duplicate tree").trim();
    const dupCandidate = { ...first, resultId: "result-6", commit: sameTreeCommit };
    expect(queue.sameTreeFailedRun(dupCandidate, "UnityTests.PlayMode.Fixture.Test.Run")).toMatchObject({ resultId: "result-5", commit: fixed.commit });
    expect(queue.sameTreeFailedRun(dupCandidate, "UnityTests.PlayMode.Fixture.Test.Other")).toBeUndefined();
    expect(queue.sameTreeFailedRun(fixed, "UnityTests.PlayMode.Fixture.Test.Run")).toBeUndefined();
    expect(queue.sameTreeFailedRun({ ...first, resultId: "result-7", commit: rerun.commit }, "Fixture.Run")).toBeUndefined();
    const unrelated = { ...dupCandidate, commit: await candidate("QA-7", 7, "a".repeat(32)) };
    expect(queue.sameTreeFailedRun(unrelated, "UnityTests.PlayMode.Fixture.Test.Run")).toBeUndefined();
    expect(queue.hasRepairChange(unrelated, fixed.commit, ["Game/Assets/Included/Test.cs"])).toBe(false);
    expect(queue.hasRepairChange(unrelated, fixed.commit, ["Game/Assets/Included/edit.txt"])).toBe(true);
    expect(() => queue.validateRepairFiles(fixed, ["Game/Assets/Included/Test.cs"], ["Game/Assets/Included/New.cs"])).not.toThrow();
    expect(() => queue.validateRepairFiles(fixed, ["Game/Assets/Included"], [])).toThrow("冻结提交中找不到");
    expect(() => queue.validateRepairFiles(fixed, [], ["Game/Assets/Included/Test.cs", "Game/Assets/Included/Test.cs/New.cs"])).toThrow("路径已被占用");
    expect(queue.failedBotRuns(unrelated, "UnityTests.PlayMode.Fixture.Test.Run").map((run) => run.resultId)).toEqual(["result-5", "result-4"]);
    // An interrupted runner can leave both tracked and ignored Editor output behind.
    const regenerated = assemblies.replace("    - Feature.Obsolete\n", "    - Feature.Replacement\n")
      .replace("    - Game.Runtime\n", "    - Game.Runtime\n    - Game.Tests.PlayMode\n");
    writeFileSync(join(c.cwd, es3), regenerated);
    writeFileSync(join(c.cwd, "Game.csproj"), "Unity project fixture");
    mkdirSync(join(c.cwd, "LogData"));
    const log = "LogData/2026_12_02-20_40_32.log";
    writeFileSync(join(c.cwd, log), "Unity log fixture");
    rmSync(join(c.cwd, settingsMeta));
    const manual = join(c.cwd, "ManualSettings.json");
    writeFileSync(manual, "{}");
    latest.set(first.jobId, unrelated);
    const requestRecovery = () => queue.enqueue(unrelated, { ...unrelated, editor, method: "UnityTests.PlayMode.Fixture.Test.Run" });
    const blocked = requestRecovery();
    await vi.waitFor(() => expect(queue.view(unrelated)?.current).toMatchObject({ id: blocked, state: "failed", failureStage: "environment",
      message: expect.stringContaining("ManualSettings.json") }), waitOptions);
    expect(readFileSync(manual, "utf8")).toBe("{}");
    expect(reviewRef(c.cwd)).toBe(fixed.commit);
    expect(launches).toHaveLength(4);
    rmSync(manual);
    const recovered = requestRecovery();
    await vi.waitFor(() => expect(launches, queue.view(unrelated)?.current?.message).toHaveLength(5), waitOptions);
    const [recoveredDir, spec] = launches[4]!;
    expect(reviewRef(spec.cwd)).toBe(unrelated.commit);
    expect(readFileSync(join(spec.cwd, settingsMeta), "utf8").replace(/\r\n/g, "\n")).toBe(originalMeta);
    expect(readFileSync(join(spec.cwd, es3), "utf8").replace(/\r\n/g, "\n")).toBe(assemblies);
    for (const path of [manual, join(spec.cwd, "Game.csproj"), join(spec.cwd, log)]) expect(existsSync(path)).toBe(false);
    expect(readFileSync(es3Source, "utf8").replace(/\r\n/g, "\n")).toBe(assemblies);
    rmSync(join(recoveredDir, "status.json"));
    writeFileSync(join(recoveredDir, "owner.json"), JSON.stringify({ pid: 999999999 }));
    const runs = JSON.parse(store.getKv("plane-unity.runs")!.value) as { id: string; started?: number }[];
    runs.find((row) => row.id === recovered)!.started = Date.now() - 13_000;
    store.setKv("plane-unity.runs", JSON.stringify(runs));
    await vi.waitFor(() => expect(queue.view(unrelated)?.current).toMatchObject({ state: "failed", failureStage: "environment",
      message: expect.stringContaining("运行进程已中断") }), waitOptions);
    expect(queue.failedBotRun(unrelated.jobId, unrelated.taskId, recovered)).toBeUndefined();

    // Two different tasks, two frozen commits with an identical tree. The test process
    // creates the original artifacts. The second task still has to produce its own report.
    const person = { ...second, workspaceId: workspace.id, resultId: "personal-check", commit: fixed.commit };
    const team = { ...dupCandidate, workspaceId: workspace.id, resultId: "team-check" };
    latest.set(person.jobId, person);
    latest.set(team.jobId, team);
    const request = { ...secondInput, method: "UnityTests.PlayMode.Fixture.Main", additionalTests: ["Fixture.Other"],
      reuse: { sampleVersion: "offline-1", environment: "offline" }, criteria: [{ criterion: "open" }] };
    const source = queue.enqueue(person, { ...request, ...person }, true, 1, "visual");
    const destination = queue.enqueue(team, { ...request, ...team }, true, 1);
    expect(queue.enqueue(team, { ...request, ...team }, true, 1)).toBe(destination);
    expect(() => queue.enqueue({ ...team, workspaceId: "other" }, { ...request, ...team }, true, 1)).toThrow("另一项");
    expect(() => queue.enqueue(team, { ...request, ...team, additionalTests: ["Fixture.New"] }, true, 1)).toThrow("另一项");
    await vi.waitFor(() => expect(launches).toHaveLength(6), waitOptions);
    const [originalDir, batch] = launches[5]!;
    expect(batch.additionalTests).toEqual(["Fixture.Other"]);
    const xml = '<test-run result="Passed" total="2" passed="2"><test-suite result="Passed"><properties><property name="platform" value="PlayMode"/></properties>' +
      '<test-case name="Main" fullname="Fixture.Main" result="Passed"/><test-case name="Other" fullname="Fixture.Other" result="Passed"/></test-suite></test-run>';
    const primaryLog = 'AMO_UNITY_RUN_READY\nAMO_UNITY_CHECK {"index":1,"passed":true,"observed":"opened"}\nAMO_UNITY_RUN_COMPLETE\n';
    writeFileSync(join(originalDir, "tests.xml"), xml.replace('result="Passed"/>', 'result="Passed"><output><![CDATA[' + primaryLog + ']]></output></test-case>'));
    writeFileSync(join(originalDir, "editor.log"), primaryLog);
    writeFileSync(join(originalDir, "runtime.mp4"), "original video");
    writeFileSync(join(originalDir, "frame-index.tsv"), "index\tunityFrame\tseconds\n0\t32\t0\n1\t36\t0.066667\n");
    writeFileSync(join(originalDir, "private.txt"), "outside the shared evidence");
    saveStatus(originalDir, { state: "ready", video: true, evidence: { ...videoEvidence, nunitPassed: true,
      assertions: { complete: true, count: 1, passed: true } } });
    await vi.waitFor(() => expect(queue.latestRun(team.jobId, team.taskId, team.resultId)?.state).toBe("ready"), waitOptions);
    expect(launches).toHaveLength(6);
    expect(await queue.botOutcome(team)).toMatchObject({ state: "ready", commit: team.commit, id: destination, frameCount: 2, complete: true,
      reusedFrom: { runId: source, commit: person.commit }, timings: { editorMs: 0 }, checks: [{ index: 1, passed: true, observed: "opened" }] });
    const copied = queue.media(team.taskId, destination, "video").path;
    expect(dirname(copied)).toBe(join(dirname(originalDir), destination + ".evidence"));
    expect(existsSync(join(dirname(originalDir), destination))).toBe(false);
    expect(queue.enqueue(person, { ...request, ...person }, true, 1, "visual")).toBe(source);
    expect(existsSync(join(dirname(copied), "private.txt"))).toBe(false);
    expect(() => queue.media(team.taskId, source, "video")).toThrow();
    rmSync(join(originalDir, "runtime.mp4"));
    expect(readFileSync(copied, "utf8")).toBe("original video");
    expect(queue.proof(team)?.tested).toContain(source);
    expect(queue.enqueue(team, { ...request, ...team }, true, 1)).toBe(destination);
    writeFileSync(copied, "tampered");
    expect(queue.proof(team)).toBeUndefined();
    expect(await queue.botOutcome(team)).toMatchObject({ state: "failed", complete: false, failureStage: "environment" });
    const fresh = queue.enqueue(team, { ...request, ...team }, true, 1);
    expect(fresh).not.toBe(destination);
    // Simulate a Host exit after copying evidence, before persisting the ready transition.
    await queue.stop();
    const orphan = join(dirname(originalDir), fresh + ".evidence");
    mkdirSync(orphan);
    writeFileSync(join(orphan, "tests.xml"), xml);
    writeFileSync(join(orphan, "runtime.mp4"), "unconfirmed copy");
    queue = launchQueue(store);
    queue.resume();
    await vi.waitFor(() => expect(launches).toHaveLength(7), waitOptions);
    expect(launches[6]![0]).toBe(join(dirname(originalDir), fresh));
    expect(existsSync(join(launches[6]![0], "tests.xml"))).toBe(false);
    expect(existsSync(join(launches[6]![0], "runtime.mp4"))).toBe(false);
    expect(() => queue.media(team.taskId, fresh, "nunit")).toThrow();
    saveStatus(launches[6]![0], { state: "failed", message: "fixture stopped" });
    await vi.waitFor(() => expect(queue.latestRun(team.jobId, team.taskId, team.resultId)?.state).toBe("failed"), waitOptions);
    const beforeUpdate = queue.enqueue(person, { ...request, ...person }, true, 1, "visual");
    expect(beforeUpdate).not.toBe(source);
    await vi.waitFor(() => expect(launches).toHaveLength(8), waitOptions);
    // A just-finished run must not be attributed to an Editor installed after it started.
    const [updating] = launches[7]!;
    for (const file of ["editor.log", "tests.xml", "frame-index.tsv", "status.json"])
      writeFileSync(join(updating, file), readFileSync(join(originalDir, file)));
    writeFileSync(join(updating, "runtime.mp4"), "fixture video");
    writeFileSync(editor, "different installed Editor");
    await vi.waitFor(() => expect(queue.latestRun(person.jobId, person.taskId, person.resultId)?.state).toBe("ready"), waitOptions);
    expect(queue.enqueue(person, { ...request, ...person }, true, 1, "visual")).not.toBe(beforeUpdate);
    await vi.waitFor(() => expect(launches).toHaveLength(9), waitOptions);
    saveStatus(launches[8]![0], { state: "failed", message: "fixture stopped" });
    await vi.waitFor(() => expect(queue.latestRun(person.jobId, person.taskId, person.resultId)?.state).toBe("failed"), waitOptions);
    await queue.stop();
  } finally {
    await plugin.stop();
    store.close();
    removeTempDir(root);
  }
}, 90_000);

it.skipIf(process.platform !== "win32")("requires both adapter receipts even if a runner claims success, and never installs into the checkout", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "amo-kit-host-")));
  const repo = join(root, "source"), editor = join(root, "Unity.exe"), data = join(root, "data");
  for (const dir of ["Assets", "Packages", "ProjectSettings"]) mkdirSync(join(repo, dir), { recursive: true });
  mkdirSync(data);
  writeFileSync(editor, "isolated Editor");
  writeFileSync(join(repo, "Assets", "Probe.cs"), 'namespace Example { class Probe { public void Run() { var key = "AMO_UNITY_KIT_DLL"; } } }');
  writeFileSync(join(repo, "Packages", "manifest.json"), "{}");
  writeFileSync(join(repo, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 6000.3.6f1");
  git(repo, "init", "-qb", "main");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "fixture");
  const commit = reviewRef(repo)!;
  const order = { jobId: "job", taskId: "task", resultId: "result", item: "QA", path: repo, base: commit, commit, unityTestSource: "Assets/Probe.cs" };
  const args = { ...order, editor, requireFramework: true as const, method: "UnityTests.PlayMode.Example.Probe.Run" };
  const store = new Store(join(data, "studio.db"));
  const plugin = bindUnityTestPlugin(store);
  const paths: string[] = [];
  const queue = new SharedUnityReviews(() => store, () => true, () => {}, () => true, dir => {
    const spec = JSON.parse(readFileSync(join(dir, "launch.json"), "utf8")) as UnityLaunch;
    expect(spec.requireFramework).toBe(true);
    expect(spec.kit?.dll.startsWith(data)).toBe(true);
    expect(git(spec.cwd, "status", "--porcelain", "--ignored")).toBe("");
    paths.push(dir);
    const receipt = ["1", spec.runId, commit, "Example.Probe.Run", spec.kit!.id, spec.kit!.digest].join("\n");
    writeFileSync(join(dir, "kit.started"), receipt);
    if (paths.length > 1) writeFileSync(join(dir, "kit.complete"), receipt);
    writeFileSync(join(dir, "editor.log"), 'AMO_UNITY_RUN_READY\nAMO_UNITY_CHECK {"index":1,"passed":true,"observed":"open"}\nAMO_UNITY_RUN_COMPLETE');
    writeFileSync(join(dir, "tests.xml"), "isolated runner");
    writeFileSync(join(dir, "runtime.mp4"), "isolated video");
    writeFileSync(join(dir, "frame-index.tsv"), "index\tunityFrame\tseconds\n0\t12\t0\n1\t16\t0.066667\n");
    writeFileSync(join(dir, "status.json"), JSON.stringify({ state: "ready", video: true, kitLoaded: true,
      evidence: { nunitPassed: true, logVerified: false, video: true, completion: false, assertions: { count: 1, complete: true, passed: true } } }));
  });
  try {
    const a = queue.enqueue(order, args, true, 1);
    await vi.waitFor(() => expect(queue.view(order)?.current).toMatchObject({ id: a, state: "failed", failureStage: "environment" }), { timeout: 15000 });
    const b = queue.enqueue(order, args, true, 1);
    await vi.waitFor(() => expect(queue.view(order)?.current).toMatchObject({ id: b, state: "ready", framework: { loaded: true, required: true } }), { timeout: 15000 });
    expect(queue.enqueue(order, args, true, 1)).toBe(b);
    expect(await queue.botOutcome(order)).toMatchObject({ complete: true, framework: { loaded: true } });
    writeFileSync(join(paths[1]!, "kit.complete"), "different run");
    expect(await queue.botOutcome(order)).toMatchObject({ state: "failed", complete: false });
    expect(git(repo, "status", "--porcelain", "--ignored")).toBe("");
  } finally {
    await queue.stop();
    await plugin.stop();
    store.close();
    removeTempDir(root);
  }
}, 40000);

it.skipIf(process.platform !== "win32")("requeues a crashed automated PlayMode runner once on the same immutable candidate", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "amo-unity-runner-crash-")));
  const repo = join(root, "source"), editor = join(root, "Unity.exe"), data = join(root, "data");
  for (const dir of ["Assets", "Packages", "ProjectSettings"]) mkdirSync(join(repo, dir), { recursive: true });
  mkdirSync(data);
  writeFileSync(editor, "fake Editor process");
  writeFileSync(join(repo, "Assets", "seed.txt"), "original");
  writeFileSync(join(repo, "Packages", "manifest.json"), "{}");
  writeFileSync(join(repo, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 6000.3.6f1");
  git(repo, "init", "-qb", "main");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "fixture");
  const commit = reviewRef(repo)!;
  const fixture = { jobId: "job", taskId: "task", resultId: "result", item: "QA", path: repo, base: commit, commit };
  const args = { ...fixture, editor, buildTarget: "android" as const, additionalTests: ["Fixture.More"], method: "UnityTests.PlayMode.Fixture.Flow" };
  const store = new Store(join(data, "studio.db"));
  const plugin = bindUnityTestPlugin(store);
  const launches: UnityLaunch[] = [];
  const ageJob = () => {
    const runs = JSON.parse(store.getKv("plane-unity.runs")!.value) as { started?: number }[];
    runs.at(-1)!.started = Date.now() - 13_000;
    store.setKv("plane-unity.runs", JSON.stringify(runs));
  };
  const queue = new SharedUnityReviews(() => store, () => true, () => {}, () => true, (dir) => {
    launches.push(JSON.parse(readFileSync(join(dir, "launch.json"), "utf8")) as UnityLaunch);
    writeFileSync(join(dir, "owner.json"), JSON.stringify({ pid: 999999999 }));
    ageJob();
  });
  try {
    const blocked = queue.enqueue({ ...fixture, submittedAt: "2020-01-01T00:00:00Z" }, { ...args, requireFramework: true }, true, 2);
    const screening = queue.view(fixture);
    expect(screening?.current?.waitReason).toBe("preflight");
    expect(screening?.position).toBeUndefined();
    expect(screening?.occupant).toBeUndefined();
    // A new personal checkout may be registered even when an order has not passed preflight yet.
    expect(() => queue.assertTaskWorktree({ ...fixture, executionSessionId: "person" })).not.toThrow();
    await vi.waitFor(() => expect(queue.view(fixture)?.current).toMatchObject({ id: blocked, state: "failed", failureStage: "environment",
      message: expect.stringContaining("加载入口"), framework: { required: true, loaded: false } }), { timeout: 10000 });
    expect(queue.view(fixture)?.current?.timings?.freezeMs).toBeUndefined();
    expect(queue.view(fixture)?.current?.timings?.queueMs).toBeUndefined();
    expect(queue.view(fixture)?.current?.timings?.checkoutMs).toBeUndefined();
    expect(launches).toHaveLength(0);
    const original = queue.enqueue({ ...fixture, freezeMs: 17 }, args, true, 2);
    await vi.waitFor(() => expect(launches).toHaveLength(2), { timeout: 10_000 });
    await vi.waitFor(() => expect(queue.view(fixture)?.current).toMatchObject({ state: "failed", failureStage: "environment" }), { timeout: 10_000 });
    expect(queue.view(fixture)?.history).toContainEqual(expect.objectContaining({ id: original, state: "failed", failureStage: "environment" }));
    const recovered = queue.view(fixture)?.current?.id;
    expect(recovered).not.toBe(original);
    expect(launches[0]?.runId).toBe(original);
    expect(queue.view(fixture)?.current?.timings?.freezeMs).toBe(17);
    expect(launches[0]?.kit?.dll).toContain("test-framework");
    expect(launches[0]?.kit?.dll.startsWith(repo)).toBe(false);
    expect(git(repo, "status", "--porcelain", "--ignored")).toBe("");
    expect(launches[0]?.additionalTests).toEqual(["Fixture.More"]);
    expect(launches[1]).toEqual({ ...launches[0], runId: recovered });
    queue.resume();
    expect(launches).toHaveLength(2);
  } finally {
    await queue.stop();
    await plugin.stop();
    store.close();
    removeTempDir(root);
  }
}, 25_000);

it.skipIf(process.platform !== "win32")("restores the same frozen commit and removes tracked, ignored and untracked residue before retrying", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "amo-unity-same-head-")));
  const repo = join(root, "source"), editor = join(root, "Unity.exe");
  const data = join(root, "data");
  for (const dir of ["Assets", "Packages", "ProjectSettings"]) mkdirSync(join(repo, dir), { recursive: true });
  mkdirSync(data);
  writeFileSync(editor, "fake Editor process");
  writeFileSync(join(repo, "Assets", "seed.txt"), "original");
  writeFileSync(join(repo, "Assets", "hidden.txt"), "frozen");
  writeFileSync(join(repo, ".gitignore"), "/Library/\n/UserSettings/\n/*.csproj\n");
  writeFileSync(join(repo, "Packages", "manifest.json"), "{}");
  writeFileSync(join(repo, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 6000.3.6f1");
  git(repo, "init", "-qb", "main");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "fixture");
  const commit = reviewRef(repo)!;
  const candidate = { jobId: "job", taskId: "task", resultId: "result", item: "QA", path: repo, base: commit, commit };
  const input = { ...candidate, editor, method: "Fixture.Run" };
  const store = new Store(join(data, "studio.db"));
  const plugin = bindUnityTestPlugin(store);
  const launches: { dir: string; cwd: string }[] = [];
  const fail = (dir: string) => writeFileSync(join(dir, "status.json"), JSON.stringify({ state: "failed", message: "fixture" }));
  const queue = new SharedUnityReviews(() => store, () => true, () => {}, () => true, (dir) => {
    const { cwd } = JSON.parse(readFileSync(join(dir, "launch.json"), "utf8")) as UnityLaunch;
    launches.push({ dir, cwd });
    fail(dir);
  });
  try {
    queue.enqueue(candidate, input, true);
    await vi.waitFor(() => expect(queue.view(candidate)?.current?.state).toBe("failed"), { timeout: 10_000 });
    const { cwd } = launches[0]!;
    git(cwd, "switch", "-c", "local-fixture-branch");
    const tracked = join(cwd, "Assets", "seed.txt"), hidden = join(cwd, "Assets", "hidden.txt");
    writeFileSync(tracked, "staged editor change");
    git(cwd, "add", "Assets/seed.txt");
    git(cwd, "update-index", "--assume-unchanged", "Assets/seed.txt");
    git(cwd, "update-index", "--skip-worktree", "Assets/hidden.txt");
    writeFileSync(hidden, "hidden local content");
    mkdirSync(join(cwd, "Library"));
    mkdirSync(join(cwd, "UserSettings"));
    writeFileSync(join(cwd, "Library", "cached"), "reusable import cache");
    writeFileSync(join(cwd, "UserSettings", "state"), "old settings");
    writeFileSync(join(cwd, "Game.csproj"), "generated project");
    writeFileSync(join(cwd, "Assets", "unregistered.txt"), "untracked residue");
    symlinkSync(join(repo, "Assets"), join(cwd, "old-link"), "junction");
    const editorInstance = join(cwd, "Library", "EditorInstance.json");
    writeFileSync(editorInstance, "\uFEFF" + JSON.stringify({ process_id: process.pid }));
    const retry = queue.enqueue(candidate, input, true);
    await vi.waitFor(() => expect(queue.view(candidate)?.current).toMatchObject({ id: retry, state: "queued", waitReason: "externalEditor", message: expect.stringContaining("Editor") }), { timeout: 6000 });
    expect(readFileSync(tracked, "utf8")).toBe("staged editor change");
    expect(launches).toHaveLength(1);
    rmSync(editorInstance);
    await vi.waitFor(() => expect(queue.view(candidate)?.current).toMatchObject({ id: retry, state: "failed", message: "fixture" }), { timeout: 10_000 });
    expect(queue.view(candidate)?.current?.timings?.queueMs).toBeGreaterThan(0);
    const timings = queue.view(candidate)!.current!.timings!;
    expect(timings.editorWaitMs).toBeGreaterThan(0);
    expect(timings.editorWaitMs).toBeLessThanOrEqual(timings.queueMs!);
    expect(launches).toHaveLength(2);
    expect(reviewBranch(cwd)).toBeNull();
    expect(readFileSync(tracked, "utf8")).toBe("original");
    expect(readFileSync(hidden, "utf8")).toBe("frozen");
    expect(git(cwd, "ls-files", "-v", "Assets")).not.toMatch(/^[Sa-z] /m);
    expect(git(cwd, "status", "--porcelain=v1", "--ignored=matching").trim()).toBe("!! Library/");
    expect(readFileSync(join(cwd, "Library", "cached"), "utf8")).toBe("reusable import cache");
    expect(readFileSync(join(repo, "Assets", "seed.txt"), "utf8")).toBe("original");
  } finally {
    await queue.stop();
    await plugin.stop();
    store.close();
    removeTempDir(root);
  }
}, 30_000);

it("clears a 0-byte stale Temp/UnityLockfile when no Editor PID is alive, but still blocks active PIDs and non-empty lockfiles", () => {
  const cwd = mkdtempSync(join(tmpdir(), "amo-unity-lock-"));
  try {
    mkdirSync(join(cwd, "Library"), { recursive: true });
    mkdirSync(join(cwd, "Temp"), { recursive: true });
    // Exited PID + 0-byte stale lockfile -> cleared automatically.
    writeFileSync(join(cwd, "Library", "EditorInstance.json"), JSON.stringify({ process_id: 999999999 }));
    writeFileSync(join(cwd, "Temp", "UnityLockfile"), "");
    expect(() => lockEditor(cwd)).not.toThrow();
    expect(existsSync(join(cwd, "Temp", "UnityLockfile"))).toBe(false);
    // Alive PID -> must still block even without a lockfile.
    writeFileSync(join(cwd, "Library", "EditorInstance.json"), JSON.stringify({ process_id: process.pid }));
    expect(() => lockEditor(cwd)).toThrow(/仍有 Editor 或锁文件/);

    writeFileSync(join(cwd, "Temp", "UnityLockfile"), "");
    for (const text of ["{", "{}", '{"process_id":0}', " ".repeat(65537)]) {
      writeFileSync(join(cwd, "Library", "EditorInstance.json"), text);
      expect(() => lockEditor(cwd)).toThrow(/无法核实/);
      expect(existsSync(join(cwd, "Temp", "UnityLockfile"))).toBe(true);
    }
    // Exited PID + non-empty lockfile -> refuse to delete unknown content and block.
    writeFileSync(join(cwd, "Library", "EditorInstance.json"), JSON.stringify({ process_id: 999999999 }));
    writeFileSync(join(cwd, "Temp", "UnityLockfile"), "unexpected");
    expect(() => lockEditor(cwd)).toThrow(/仍有 Editor 或锁文件/);
    expect(existsSync(join(cwd, "Temp", "UnityLockfile"))).toBe(true);
  } finally {
    removeTempDir(cwd);
  }
});

it("uses one background slot across checkouts and advances the oldest waiter without a timer tick", async () => {
  vi.useFakeTimers();
  const store = new Store(":memory:");
  const plugin = bindUnityTestPlugin(store);
  const current = vi.fn(() => true), notify = vi.fn(), progress = vi.fn();
  const queue = new SharedUnityReviews(() => store, current, notify, () => true, vi.fn(), () => true, progress);
  const row = (id: string, key: string) => ({ key, id, jobId: id, taskId: id, item: id, commit: "fixture", path: "fixture", editor: "fixture", resultId: id, seconds: 20, state: "queued" as const });
  const rows = [row("first", "a"), row("next", "a"), row("last", "a"), row("other", "b")];
  const seen: string[] = [];
  const releases = new Map<string, () => void>();
  // Hold the preparation itself open. Nothing should depend on which Promise resolves first.
  queue["advance"] = async run => {
    seen.push(run.id);
    queue["save"]({ ...run, state: "preparing" });
    await new Promise<void>(resolve => { releases.set(run.id, resolve); });
    queue["save"]({ ...run, state: "failed" });
  };
  try {
    store.setKv(REVIEW_RUNS_KEY, JSON.stringify(rows));
    queue.resume();
    queue.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(["first"]);
    expect(current).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(progress).toHaveBeenCalledWith("next");
    releases.get("first")!();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(["first", "next"]);
    expect(notify).toHaveBeenCalledExactlyOnceWith("first");
    releases.get("next")!();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(["first", "next", "last"]);
    releases.get("last")!();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(["first", "next", "last", "other"]);
  } finally {
    for (const resolve of releases.values()) resolve();
    await queue.stop();
    await plugin.stop();
    store.close();
    vi.useRealTimers();
  }
});

it("bounds local status waits, rejects stale run IDs and wakes on completion or shutdown", async () => {
  vi.useFakeTimers();
  const store = new Store(":memory:"), plugin = bindUnityTestPlugin(store);
  try {
    const candidate = { jobId: "job", taskId: "task", resultId: "result", commit: "commit", item: "item", base: "base", path: "path", executionSessionId: "session" };
    const run = { ...candidate, id: "run", key: "project", state: "queued" as const, automated: true as const, seconds: 20, editor: "editor" };
    store.setKv(REVIEW_RUNS_KEY, JSON.stringify([run]));
    const { reviews } = new UnityVerification(store);
    await expect(reviews.waitForRun({ ...candidate, taskId: "other" }, run.id)).rejects.toThrow(/运行编号/);
    await expect(reviews.waitForRun(candidate, "old")).rejects.toThrow(/运行编号/);
    const done = vi.fn();
    const waiting = reviews.waitForRun(candidate, run.id).then(done);
    await vi.advanceTimersByTimeAsync(19999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    const completed = reviews.waitForRun(candidate, run.id);
    reviews["save"]({ ...run, state: "ready" });
    await completed;
    await reviews.waitForRun(candidate, run.id);
    store.setKv(REVIEW_RUNS_KEY, JSON.stringify([run]));
    const stopped = expect(reviews.waitForRun(candidate, run.id)).rejects.toThrow(/不可用/);
    await reviews.stop();
    await stopped;
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await plugin.stop();
    store.close();
    vi.useRealTimers();
  }
});

it("leaves a saved order run untouched while only the local Unity service is installed", async () => {
  vi.useFakeTimers();
  const store = new Store(":memory:");
  const plugin = bindUnityTestPlugin(store);
  try {
    const runs = JSON.stringify([{ key: "project", jobId: "order", id: "previous", state: "recording", taskId: "lead" }]);
    store.setKv(REVIEW_RUNS_KEY, runs);
    const { reviews } = new UnityVerification(store);
    expect(reviews.pluginBusy()).toBe(false);
    expect(reviews.hasActiveWork()).toBe(false);
    expect(reviews.worktreeCheckouts()[0]?.busy).toBe(true);
    reviews.resume();
    await vi.advanceTimersByTimeAsync(1600);
    expect(store.getKv(REVIEW_RUNS_KEY)?.value).toBe(runs);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await plugin.stop();
    store.close();
    vi.useRealTimers();
  }
});
