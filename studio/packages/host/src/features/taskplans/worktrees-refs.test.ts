import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Store } from "../../store/store.js";
import { createForkWorktree } from "../sessions/fork-worktree.js";
import { removeWorktreeDirectory } from "../sessions/refs-worktree.js";
import { TaskPlanWorktrees } from "./worktrees.js";

const { getVolume } = vi.hoisted(() => ({ getVolume: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  const execFile = (file: string, args: string[], options: { env?: NodeJS.ProcessEnv }, callback: (err: Error | null, stdout?: string, stderr?: string) => void) => {
    if (file.toLowerCase().endsWith("powershell.exe")) {
      callback(null, JSON.stringify(getVolume(options.env?.AMO_WORKTREE_VOLUME_PATH, options.env?.AMO_WORKTREE_LIST_VOLUMES === "1")), "");
      return;
    }
    return original.execFile(file, args, options, callback);
  };
  Object.defineProperty(execFile, Symbol.for("nodejs.util.promisify.custom"), {
    value: (file: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => new Promise((resolve, reject) => {
      execFile(file, args, options, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }));
    }),
  });
  return { ...original, execFile };
});

let root: string, repo: string, physicalHome: string, commit: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=AMO test", "-c", "user.email=amo@example.test", "-c", "commit.gpgsign=false", ...args], { cwd, windowsHide: true, encoding: "utf8" }).trim();

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "amo-refs-worktree-test-")));
  repo = join(root, "JellybeanUnity");
  physicalHome = join(root, "physical");
  mkdirSync(physicalHome);
  mkdirSync(join(repo, "Game", "ProjectSettings"), { recursive: true });
  writeFileSync(join(repo, "Game", "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 6000.3.6f1\n");
  git(repo, "init", "-qb", "main");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "Unity project");
  commit = git(repo, "rev-parse", "HEAD");
  getVolume.mockReturnValue({ local: { id: "ntfs", refs: false }, cache: null, alternatives: [] });
});

afterEach(() => {
  getVolume.mockReset();
  removeTempDir(root);
});

it.skipIf(process.platform !== "win32")("uses the original AMO naming and creates an ordinary Unity checkout when there is no ReFS volume", async () => {
  const fork = await createForkWorktree(repo, repo, undefined, commit);
  try {
    expect(basename(dirname(fork.cwd))).toMatch(/^JellybeanUnity-amo-checkout-[0-9a-f-]{36}$/);
    expect(lstatSync(dirname(fork.cwd)).isSymbolicLink()).toBe(false);
    expect(git(fork.cwd, "rev-parse", "HEAD")).toBe(commit);
    expect(git(fork.cwd, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
  } finally { await fork.remove(); }
});

it.skipIf(process.platform !== "win32")("retries a frozen worktree on its assigned ReFS storage without provisioning a second checkout", async () => {
  const store = new Store(join(root, "studio.db"));
  const allocation = (taskId: string) => JSON.parse(store.getKv(`taskplans.worktree:${taskId}`)!.value);
  const newWorktrees = () => new TaskPlanWorktrees(() => store, () => undefined, () => [], () => undefined);
  try {
    const workspace = store.addWorkspace({ path: join(repo, "Game"), name: "Unity" });
    const task = store.createTask({ title: "Unity", workspaceId: workspace.id });
    const worktrees = newWorktrees();
    worktrees.assign(task, commit, []);
    const alias = join(root, `JellybeanUnity-amo-${allocation(task.id).id}`);
    const physical = join(physicalHome, basename(alias));
    const cwd = join(alias, "worktree", "Game");
    const spec = { ...allocation(task.id), target: { id: allocation(task.id).id, cwd, baseCommit: commit }, storage: { directory: physical, volumeId: "refs" } };
    store.setKv(`taskplans.worktree:${task.id}`, JSON.stringify(spec));
    const initial = git(repo, "worktree", "list", "--porcelain");

    await expect(worktrees.prepare(task.id)).rejects.toMatchObject({ code: "conflict" });
    expect(getVolume).toHaveBeenCalled();
    expect(allocation(task.id)).toEqual(spec);
    expect(git(repo, "worktree", "list", "--porcelain")).toBe(initial);

    getVolume.mockReturnValue({ local: { id: "refs", refs: true }, cache: null, alternatives: [] });
    const checkout = await newWorktrees().prepare(task.id);
    expect(checkout).toEqual(spec.target);
    expect(lstatSync(alias).isSymbolicLink()).toBe(true);
    expect(realpathSync(cwd)).toBe(join(physical, "worktree", "Game"));
    expect(git(cwd, "rev-parse", "HEAD")).toBe(commit);
    expect(() => newWorktrees().assertStartable(task.id, cwd)).not.toThrow();
    rmdirSync(alias); // Remove only the junction; resume must rebuild it from the frozen location.
    const saved = allocation(task.id);
    delete saved.ready;
    store.setKv(`taskplans.worktree:${task.id}`, JSON.stringify(saved));
    expect(await newWorktrees().prepare(task.id)).toEqual(checkout);
    expect(git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(2);

    renameSync(join(physical, "worktree"), join(physical, "unmounted"));
    expect(() => newWorktrees().assertStartable(task.id, cwd)).toThrow(/ReFS/);
    renameSync(join(physical, "unmounted"), join(physical, "worktree"));
    git(repo, "worktree", "remove", "--", join(physical, "worktree"));
    await removeWorktreeDirectory(alias, spec.storage);
  } finally { store.close(); }
});
