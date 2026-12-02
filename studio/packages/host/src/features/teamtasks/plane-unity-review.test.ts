import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it, vi } from "vitest";
import { Store } from "../../store/store.js";
import { TaskPlanWorktrees } from "../taskplans/worktrees.js";
import { prepareReviewCommit, reviewGit, reviewRef } from "./plane-original-review-git.js";
import { resolveUnityLayout } from "./plane-unity-layout.js";
import { readyLog, type UnityLaunch, type UnityProcessState } from "./plane-unity-process.js";
import { PlaneUnityReviews } from "./plane-unity-review.js";

const git = (cwd: string, ...args: string[]) => reviewGit(cwd, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", ...args]);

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
  writeFileSync(join(repo, ".gitignore"), "/Game/Library/\n");
  writeFileSync(join(repo, "AGENTS.md"), "fixture guidance");
  writeFileSync(join(repo, "Game", "Assets", "Included", "edit.txt"), "base");
  writeFileSync(join(repo, "Game", "Assets", "Included", "delete.txt"), "remove this");
  writeFileSync(join(repo, "Game", "Assets", "Other", "always.bin"), Buffer.from([255, 0, 100, 1]));
  git(repo, "init", "-qb", "main");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  const base = reviewRef(repo)!, project = join(repo, "Game");
  let store = new Store(db);
  try {
    const workspace = store.addWorkspace({ path: project, name: "Unity" });
    const worktrees = new TaskPlanWorktrees(() => store, () => undefined, () => [], () => {});
    const candidate = async (item: string, letter: number) => {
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
    queue.enqueue(first, { ...first, editor, seconds: 3 });
    queue.enqueue(first, { ...first, editor, seconds: 3 });
    queue.enqueue(second, { ...second, editor });
    const waitOptions = { timeout: 15_000 };
    await vi.waitFor(() => expect(queue.view(first)?.current?.state).toBe("recording"), waitOptions);
    expect(queue.view(second)).toMatchObject({ occupant: { item: "QA-1" }, position: 1 });
    const [firstDir, a] = launches[0]!;
    const asset = (file: string) => join(a.cwd, "Assets", "Included", file);
    expect(readFileSync(asset("QA-1.bin"))).toEqual(Buffer.from([0, 1, 255]));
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
    await vi.waitFor(() => expect(launches).toHaveLength(2), waitOptions);
    const [secondDir, b] = launches[1]!;
    expect(a.cwd).toBe(b.cwd);
    expect(reviewRef(b.cwd)).toBe(second.commit);
    expect(existsSync(asset("QA-1.bin"))).toBe(false);
    expect(readFileSync(asset("QA-2.bin"))).toEqual(Buffer.from([0, 2, 255]));
    expect(readFileSync(join(b.cwd, "Library", "private"), "utf8")).toContain("dedicated Editor");
    expect(!existsSync(join(project, "Library")) && reviewRef(repo) === base).toBe(true);
    writeFileSync(join(secondDir, "runtime.mp4"), "second recorder fixture");
    saveStatus(secondDir, { state: "ready", video: true });
    await vi.waitFor(() => expect(queue.view(second)?.current?.state).toBe("ready"), waitOptions);
    const rerun = { ...first, resultId: "result-3", commit: await candidate("QA-3", 3) };
    latest.set(first.jobId, rerun);
    queue.enqueue(rerun, { ...rerun, editor });
    await vi.waitFor(() => expect(launches).toHaveLength(3), waitOptions);
    const [thirdDir] = launches[2]!;
    expect(existsSync(asset("QA-2.bin"))).toBe(false);
    expect(readFileSync(asset("QA-3.bin"))).toEqual(Buffer.from([0, 3, 255]));
    expect(queue.view(rerun)).toMatchObject({ current: { resultId: "result-3" }, history: [{ resultId: "result-1", video: true }] });
    const firstVideo = queue.view(rerun)!.history[0]!.id;
    expect(readFileSync(queue.media(first.taskId, firstVideo, "video").path, "utf8")).toBe("first recorder fixture");
    expect(() => queue.media(second.taskId, firstVideo, "video")).toThrow(/找不到/);
    expect(queue.proof(rerun)).toBeUndefined();
    writeFileSync(join(thirdDir, "runtime.mp4"), "rework recorder fixture");
    writeFileSync(join(b.cwd, "Assets", "uncommitted.txt"), "unexpected residue");
    saveStatus(thirdDir, { state: "ready", video: true });
    await vi.waitFor(() => expect(queue.view(rerun)?.current).toMatchObject({ state: "failed", message: expect.stringContaining("残留") }), waitOptions);
    expect(queue.proof(rerun)).toBeUndefined();
  } finally {
    store.close();
    removeTempDir(root);
  }
}, 60_000);
