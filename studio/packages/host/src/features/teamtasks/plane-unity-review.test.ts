import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it, vi } from "vitest";
import { Store } from "../../store/store.js";
import { TaskPlanWorktrees } from "../taskplans/worktrees.js";
import { prepareReviewCommit, reviewBranch, reviewGit, reviewRef } from "./plane-original-review-git.js";
import { sourceUnityBuildTarget } from "./plane-unity-build-target.js";
import { resolveUnityLayout } from "./plane-unity-layout.js";
import { readyLog, type UnityLaunch, type UnityProcessState } from "./plane-unity-process.js";
import { PlaneUnityReviews, lockEditor, unityEditorCandidates } from "./plane-unity-review.js";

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

it.skipIf(process.platform !== "win32")("queues two sparse Plane deliveries through the same full tree and retains distinct evidence across Host recovery and rework", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "amo-unity-plane-test-")));
  const repo = join(root, "source"), db = join(root, "data", "studio.db");
  const editor = join(root, "Unity.exe");
  writeFileSync(editor, "fixture executable; the test substitutes the process");
  mkdirSync(join(repo, "Game", "Assets", "Included"), { recursive: true });
  mkdirSync(join(repo, "Game", "Assets", "Other"), { recursive: true });
  mkdirSync(join(repo, "Game", "ProjectSettings"));
  mkdirSync(join(repo, "Game", "Packages"));
  writeFileSync(join(repo, "Game", "Packages", "manifest.json"), "{}");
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
    const second = { jobId: "job-2", taskId: "root-2", resultId: "result-2", item: "QA-2", path: project, base, commit: await candidate("QA-2", 2) };
    const latest = new Map([[first.jobId, first], [second.jobId, second]]);
    const launches: [string, UnityLaunch][] = [];
    const saveStatus = (dir: string, state: UnityProcessState) => writeFileSync(join(dir, "status.json"), JSON.stringify(state));
    const mock = (dir: string) => {
      const spec = JSON.parse(readFileSync(join(dir, "launch.json"), "utf8")) as UnityLaunch;
      launches.push([dir, spec]);
      writeFileSync(join(dir, "owner.json"), JSON.stringify({ pid: process.pid }));
      saveStatus(dir, { state: "recording", editorPid: process.pid });
    };
    const launchQueue = (db: Store) => new PlaneUnityReviews(() => db, (run) => latest.get(run.jobId)?.resultId === run.resultId, () => {}, () => true, mock);
    let queue = launchQueue(store);
    const firstInput = { ...first, editor, seconds: 3, method: "Fixture.Run" };
    const runId = queue.enqueue(first, firstInput, true);
    expect(queue.enqueue(first, firstInput, true)).toBe(runId);
    queue.enqueue(second, { ...second, editor, method: "Fixture.Run", buildTarget: "win64" }, true);
    const waitOptions = { timeout: 15_000 };
    await vi.waitFor(() => expect(queue.view(first)?.current?.state).toBe("recording"), waitOptions);
    expect(queue.view(second)).toMatchObject({ occupant: { item: "QA-1" }, position: 1 });
    const [firstDir, a] = launches[0]!;
    expect(a.buildTarget).toBe("android");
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
    expect(queue.proof(first)).toBeUndefined();
    store.close();
    store = new Store(db);
    queue = launchQueue(store);
    queue.resume();
    expect(queue.view(second)?.position).toBe(1);
    expect(launches).toHaveLength(1);
    saveStatus(firstDir, { state: "ready", video: true });
    await vi.waitFor(() => {
      expect(queue.view(second)?.current?.state, queue.view(second)?.current?.message).toBe("recording");
      expect(launches).toHaveLength(2);
    }, waitOptions);
    const [secondDir, b] = launches[1]!;
    expect(a.cwd).toBe(b.cwd);
    expect(b.buildTarget).toBe("win64");
    expect(reviewRef(b.cwd)).toBe(second.commit);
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
    saveStatus(secondDir, { state: "ready", video: true });
    await vi.waitFor(() => expect(queue.view(second)?.current?.state).toBe("ready"), waitOptions);
    const secondRun = queue.view(second)!.current!;
    const recoveryDirectory = join(dirname(dirname(b.cwd)), "environment-recovery");
    expect(readFileSync(join(recoveryDirectory, secondRun.id, "checkout-line-endings", table), "utf8")).toBe(tableOldCheckout);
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
    expect(readFileSync(join(recoveryDirectory, queue.view(rerun)!.current!.id, "checkout-line-endings-before-switch", table), "utf8")).toBe(tableOldCheckout);
    expect(queue.view(rerun)).toMatchObject({ current: { resultId: "result-3" }, history: [{ resultId: "result-1", video: true }] });
    const firstVideo = queue.view(rerun)!.history[0]!.id;
    expect(readFileSync(queue.media(first.taskId, firstVideo, "video").path, "utf8")).toBe("first recorder fixture");
    expect(() => queue.media(second.taskId, firstVideo, "video")).toThrow(/找不到/);
    expect(queue.proof(rerun)).toBeUndefined();
    writeFileSync(join(thirdDir, "runtime.mp4"), "rework recorder fixture");
    writeFileSync(join(thirdDir, "editor.log"), 'AMO_UNITY_CHECK {"index":1,"passed":true,"observed":"Rendered the updated scene"}\nAMO_UNITY_RUN_COMPLETE\n');
    writeFileSync(join(b.cwd, "Assets", "uncommitted.txt"), "unexpected residue");
    saveStatus(thirdDir, { state: "ready", video: true });
    await vi.waitFor(() => expect(queue.view(rerun)?.current).toMatchObject({ state: "failed", message: expect.stringContaining("残留") }), waitOptions);
    expect(await queue.botOutcome(rerun)).toMatchObject({ state: "failed", failureStage: "environment", complete: true,
      checks: [{ index: 1, passed: true, observed: "Rendered the updated scene" }] });
    expect(queue.proof(rerun)).toBeUndefined();
    rmSync(join(b.cwd, "Assets", "uncommitted.txt"));
    const invalid = { ...first, resultId: "result-4", commit: await candidate("QA-4", 4, "a".repeat(33)) };
    latest.set(first.jobId, invalid);
    queue.enqueue(invalid, { ...invalid, editor, method: "UnityTests.PlayMode.Fixture.Test.Run" }, true);
    await vi.waitFor(() => expect(queue.view(invalid)?.current).toMatchObject({ state: "failed", failureStage: "candidate",
      message: expect.stringContaining("32 位 GUID") }), waitOptions);
    expect(launches).toHaveLength(3);
    const fixed = { ...first, resultId: "result-5", commit: await candidate("QA-5", 5, "a".repeat(32)) };
    latest.set(first.jobId, fixed);
    queue.enqueue(fixed, { ...fixed, editor, method: "UnityTests.PlayMode.Fixture.Test.Run" }, true);
    await vi.waitFor(() => expect(launches).toHaveLength(4), waitOptions);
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
    const blocked = queue.enqueue(unrelated, { ...unrelated, editor, method: "UnityTests.PlayMode.Fixture.Test.Run" }, true);
    await vi.waitFor(() => expect(queue.view(unrelated)?.current).toMatchObject({ state: "failed", failureStage: "environment" }), waitOptions);
    const message = queue.view(unrelated)?.current?.message;
    expect(message).toContain("ManualSettings.json");
    expect(message).not.toMatch(/Game\.csproj|LogData|ES3Defaults|LogChannelSettings/);
    expect(launches).toHaveLength(4);
    expect(readFileSync(manual, "utf8")).toBe("{}");
    const recovery = join(dirname(dirname(c.cwd)), "environment-recovery", blocked);
    expect(readFileSync(join(recovery, "editor-regenerated", es3), "utf8")).toBe(regenerated);
    const attempt = readdirSync(recovery).find((name) => name.startsWith("outputs-"))!;
    expect(readFileSync(join(c.cwd, settingsMeta), "utf8").replace(/\r\n/g, "\n")).toBe(originalMeta);
    expect(JSON.parse(readFileSync(join(recovery, attempt, "editor-generated.json"), "utf8"))).toMatchObject({
      restoredMeta: [join(...settingsMeta.split("/"))],
    });
    expect(readFileSync(join(recovery, attempt, "editor-generated", "Game.csproj"), "utf8")).toBe("Unity project fixture");
    expect(readFileSync(join(recovery, attempt, "editor-generated", log), "utf8")).toBe("Unity log fixture");
    rmSync(manual);
    writeFileSync(join(c.cwd, es3), regenerated);
    const conflict = queue.enqueue(unrelated, { ...unrelated, editor, method: "UnityTests.PlayMode.Fixture.Test.Run" }, true);
    const conflictingBackup = join(dirname(dirname(c.cwd)), "environment-recovery", conflict, "editor-regenerated", es3);
    mkdirSync(dirname(conflictingBackup), { recursive: true });
    writeFileSync(conflictingBackup, "earlier evidence");
    await vi.waitFor(() => expect(queue.view(unrelated)?.current).toMatchObject({ state: "failed", failureStage: "environment",
      message: expect.stringContaining("共享验收树恢复失败") }), waitOptions);
    expect(readFileSync(conflictingBackup, "utf8")).toBe("earlier evidence");
    expect(readFileSync(join(c.cwd, es3), "utf8")).toBe(regenerated);
    expect(launches).toHaveLength(4);
    const recovered = queue.enqueue(unrelated, { ...unrelated, editor, method: "UnityTests.PlayMode.Fixture.Test.Run" });
    await vi.waitFor(() => expect(launches).toHaveLength(5), waitOptions);
    const [recoveredDir, spec] = launches[4]!;
    expect(reviewRef(spec.cwd)).toBe(unrelated.commit);
    expect(readFileSync(join(dirname(dirname(spec.cwd)), "environment-recovery", recovered, "editor-regenerated", es3), "utf8")).toBe(regenerated);
    expect(readFileSync(es3Source, "utf8").replace(/\r\n/g, "\n")).toBe(assemblies);
    rmSync(join(recoveredDir, "status.json"));
    writeFileSync(join(recoveredDir, "owner.json"), JSON.stringify({ pid: 999999999 }));
    const runs = JSON.parse(store.getKv("plane-unity.runs")!.value) as { id: string; started?: number }[];
    runs.find((row) => row.id === recovered)!.started = Date.now() - 13_000;
    store.setKv("plane-unity.runs", JSON.stringify(runs));
    await vi.waitFor(() => expect(queue.view(unrelated)?.current).toMatchObject({ state: "failed", failureStage: "environment",
      message: expect.stringContaining("运行进程已中断") }), waitOptions);
    expect(queue.failedBotRun(unrelated.jobId, unrelated.taskId, recovered)).toBeUndefined();
  } finally {
    store.close();
    removeTempDir(root);
  }
}, 60_000);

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
  const args = { ...fixture, editor, buildTarget: "android" as const, method: "UnityTests.PlayMode.Fixture.Flow" };
  const store = new Store(join(data, "studio.db"));
  const launches: UnityLaunch[] = [];
  const ageJob = () => {
    const runs = JSON.parse(store.getKv("plane-unity.runs")!.value) as { started?: number }[];
    runs.at(-1)!.started = Date.now() - 13_000;
    store.setKv("plane-unity.runs", JSON.stringify(runs));
  };
  const queue = new PlaneUnityReviews(() => store, () => true, () => {}, () => true, (dir) => {
    launches.push(JSON.parse(readFileSync(join(dir, "launch.json"), "utf8")) as UnityLaunch);
    writeFileSync(join(dir, "owner.json"), JSON.stringify({ pid: 999999999 }));
    ageJob();
  });
  try {
    const original = queue.enqueue(fixture, args, true, 2);
    await vi.waitFor(() => expect(launches).toHaveLength(2), { timeout: 10_000 });
    await vi.waitFor(() => expect(queue.view(fixture)?.current).toMatchObject({ state: "failed", failureStage: "environment" }), { timeout: 10_000 });
    expect(queue.view(fixture)?.history).toContainEqual(expect.objectContaining({ id: original, state: "failed", failureStage: "environment" }));
    const recovered = queue.view(fixture)?.current?.id;
    expect(recovered).not.toBe(original);
    expect(launches[0]?.runId).toBe(original);
    expect(launches[1]).toEqual({ ...launches[0], runId: recovered });
    queue.resume();
    expect(launches).toHaveLength(2);
  } finally {
    store.close();
    removeTempDir(root);
  }
}, 25_000);

it.skipIf(process.platform !== "win32")("retries the same verified checkout without replacing its index and still rejects residue", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "amo-unity-same-head-")));
  const repo = join(root, "source"), editor = join(root, "Unity.exe");
  const data = join(root, "data");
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
  const candidate = { jobId: "job", taskId: "task", resultId: "result", item: "QA", path: repo, base: commit, commit };
  const input = { ...candidate, editor, method: "Fixture.Run" };
  const store = new Store(join(data, "studio.db"));
  const launches: { dir: string; cwd: string }[] = [];
  const fail = (dir: string) => writeFileSync(join(dir, "status.json"), JSON.stringify({ state: "failed", message: "fixture" }));
  const queue = new PlaneUnityReviews(() => store, () => true, () => {}, () => true, (dir) => {
    const { cwd } = JSON.parse(readFileSync(join(dir, "launch.json"), "utf8")) as UnityLaunch;
    launches.push({ dir, cwd });
    fail(dir);
  });
  try {
    queue.enqueue(candidate, input, true);
    await vi.waitFor(() => expect(queue.view(candidate)?.current?.state).toBe("failed"), { timeout: 10_000 });
    const { cwd } = launches[0]!;
    const index = git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "index").trim();
    const fixedTime = new Date("2001-01-01T00:00:00Z");
    utimesSync(index, fixedTime, fixedTime);
    const retry = queue.enqueue(candidate, input, true);
    await vi.waitFor(() => expect(queue.view(candidate)?.current).toMatchObject({ id: retry, state: "failed", message: "fixture" }), { timeout: 10_000 });
    expect(launches).toHaveLength(2);
    expect(statSync(index).mtimeMs).toBe(fixedTime.getTime());
    git(cwd, "switch", "-c", "local-fixture-branch");
    const detach = queue.enqueue(candidate, input, true);
    await vi.waitFor(() => expect(queue.view(candidate)?.current).toMatchObject({ id: detach, state: "failed", message: "fixture" }), { timeout: 10_000 });
    expect(launches).toHaveLength(3);
    expect(reviewBranch(cwd)).toBeNull();
    // Unstaged tracked asset modified by Unity Editor (e.g. Material Variant color sync) is backed up and restored automatically.
    writeFileSync(join(cwd, "Assets", "seed.txt"), "editor-reserialized");
    const recoveredTracked = queue.enqueue(candidate, input, true);
    await vi.waitFor(() => expect(queue.view(candidate)?.current).toMatchObject({ id: recoveredTracked, state: "failed", message: "fixture" }), { timeout: 10_000 });
    expect(launches).toHaveLength(4);
    expect(readFileSync(join(cwd, "Assets", "seed.txt"), "utf8")).toBe("original");
    writeFileSync(join(cwd, "Assets", "unregistered.txt"), "keep");
    const blocked = queue.enqueue(candidate, input, true);
    await vi.waitFor(() => expect(queue.view(candidate)?.current).toMatchObject({ id: blocked, state: "failed", failureStage: "environment",
      message: expect.stringContaining("unregistered.txt") }), { timeout: 10_000 });
    expect(launches).toHaveLength(4);
    expect(readFileSync(join(cwd, "Assets", "unregistered.txt"), "utf8")).toBe("keep");
  } finally {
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
    // Exited PID + non-empty lockfile -> refuse to delete unknown content and block.
    writeFileSync(join(cwd, "Library", "EditorInstance.json"), JSON.stringify({ process_id: 999999999 }));
    writeFileSync(join(cwd, "Temp", "UnityLockfile"), "unexpected");
    expect(() => lockEditor(cwd)).toThrow(/仍有 Editor 或锁文件/);
    expect(existsSync(join(cwd, "Temp", "UnityLockfile"))).toBe(true);
  } finally {
    removeTempDir(cwd);
  }
});
