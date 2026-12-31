import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Store } from "../../store/store.js";
import { createForkWorktree } from "../checkout/fork-worktree.js";
import { removeWorktreeDirectory } from "../checkout/refs-worktree.js";
import { writeWorktreeSettings, resolveProjectWorktreeSettings } from "../checkout/settings.js";
import { rememberDirectWorktree, checkDirectMount } from "../checkout/registry.js";
import { directSparseScope } from "../checkout/direct-sparse.js";
import { registerCheckoutAccelerator } from "../checkout/accelerate.js";
import { InternalPluginManager } from "../../plugins/manager.js";
import { bindPluginManager } from "../../plugins/ports.js";
import { refsStorage } from "../../plugins/refs-storage.js";
import * as disks from "../../plugins/refs-volumes.js";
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
  vi.restoreAllMocks();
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

it.runIf(process.platform === "win32")("places new full and sparse trees directly on the assigned volume and keeps existing assignments", { timeout: 120000 }, async () => {
  const store = new Store(join(root, "placement.db"));
  const manager = new InternalPluginManager({ store, changed() {}, refresh() {}, subscribe: () => () => {} });
  const unbind = bindPluginManager(store, manager);
  // Optionally exercise Git across volumes without touching the user's AMO data or worktree directories.
  const disk = process.env.AMO_TEST_REFS_DRIVE;
  if (disk && !/^[A-Z]$/.test(disk)) throw new Error("expected drive letter");
  if (disk) physicalHome = realpathSync(mkdtempSync(join(disk + ":\\", "amo-studio-test-refs-placement-")));
  const raw = { root: physicalHome, id: "isolated", refs: true, healthy: true, freeBytes: 9 * 1024 ** 3 };
  const offered = disks.describeVolume({ ...raw, root: parse(physicalHome).root })!;
  vi.spyOn(disks, "describeVolume").mockReturnValue(offered);
  const probe = vi.spyOn(disks, "fixedRefsVolumes").mockResolvedValue([raw]);
  getVolume.mockReturnValue({ local: raw, alternatives: [] });
  const clone = vi.fn(async () => false);
  registerCheckoutAccelerator(store, { plugin: "unity", checkout: clone });
  try {
    await manager.change("unity", { action: "disable" });
    const first = await createForkWorktree(repo, repo, undefined, commit, { store });
    expect(first.storage).toBeUndefined();
    await first.remove();
    await manager.change("refs-drive", { action: "enable" });
    const none = await createForkWorktree(repo, repo, undefined, commit, { store });
    expect(none.storage).toBeUndefined();
    await none.remove();
    expect(probe).not.toHaveBeenCalled();
    await refsStorage(manager, store, { action: "assign", revision: 0, worktrees: offered.id });
    // Leave a plain Git repository with no Unity project marker.
    renameSync(join(repo, "Game", "ProjectSettings", "ProjectVersion.txt"), join(repo, "README.txt"));
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "ordinary project");
    commit = git(repo, "rev-parse", "HEAD");
    const bound = await createForkWorktree(repo, repo, undefined, commit, { store });
    expect(bound.storage).toMatchObject({ directory: join(physicalHome, "AMO", "Worktrees", basename(bound.directory)), volumeId: raw.id, serial: offered.serial, receipt: { method: "git" } });
    expect(bound.directory).toBe(bound.storage!.directory);
    expect(bound.cwd).toBe(join(bound.directory, "worktree"));
    expect(lstatSync(bound.directory).isSymbolicLink()).toBe(false);
    expect(clone).not.toHaveBeenCalled();
    const workspace = store.addWorkspace({ path: repo, name: "Git" });
    rememberDirectWorktree(store, bound, workspace, undefined, "fork");
    expect(() => checkDirectMount(store, bound.cwd)).not.toThrow();
    const task = store.createTask({ title: "Git", workspaceId: workspace.id });
    const trees = new TaskPlanWorktrees(() => store, () => undefined, () => [], () => undefined);
    trees.assign(task, commit, []);
    const allocated = await trees.prepare(task.id);
    const home = join(physicalHome, "AMO", "Worktrees");
    expect(allocated!.cwd).toBe(join(home, basename(repo) + "-amo-" + allocated!.id, "worktree"));
    expect(realpathSync(allocated!.cwd)).toBe(allocated!.cwd);
    await manager.change("unity", { action: "enable" });
    const full = await createForkWorktree(repo, repo, undefined, commit, { store });
    expect(full.storage?.volumeId).toBe(raw.id);
    expect(clone).not.toHaveBeenCalled();
    await full.remove();
    probe.mockClear();
    const custom = join(root, "ignored custom");
    writeWorktreeSettings(store, { location: custom, startFromRemote: false, checkoutMode: "sparse" });
    writeFileSync(join(repo, "other.txt"), "not requested");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "other file");
    const sparseBase = git(repo, "rev-parse", "HEAD");
    const options = { store, settings: resolveProjectWorktreeSettings(store, workspace.id), checkout: { kind: "sparse" as const, referencedPaths: ["README.txt"] } };
    const sparse = await createForkWorktree(repo, repo, undefined, sparseBase, options);
    expect(dirname(sparse.directory)).toBe(home);
    expect(sparse.storage?.volumeId).toBe(raw.id);
    expect(sparse.storage?.receipt).toBeUndefined();
    expect(sparse.cwd).toBe(join(sparse.storage!.directory, "worktree"));
    expect(existsSync(join(sparse.cwd, "README.txt"))).toBe(true);
    expect(existsSync(join(sparse.cwd, "other.txt"))).toBe(false);
    const record = { ...sparse, kind: "fork" as const, workspaceId: workspace.id, projectPath: repo, projectName: workspace.name };
    expect((await directSparseScope(store, record)).needsCheck).toBe(false);
    const remounted = vi.spyOn(disks, "volumeSerial").mockReturnValue("replaced");
    await expect(directSparseScope(store, record)).rejects.toThrow(/ReFS/);
    remounted.mockRestore();
    await sparse.remove();
    expect(existsSync(sparse.directory)).toBe(false);
    const sparseTask = store.createTask({ title: "Sparse", workspaceId: workspace.id });
    trees.assign(sparseTask, sparseBase, [], undefined, ["README.txt"]);
    const sparseTarget = (await trees.prepare(sparseTask.id))!;
    expect(sparseTarget.cwd).toBe(join(home, basename(repo) + "-amo-" + sparseTarget.id, "worktree"));
    expect(existsSync(join(sparseTarget.cwd, "other.txt"))).toBe(false);
    expect((await trees.expand(sparseTask.id, ["other.txt"])).cwd).toBe(sparseTarget.cwd);
    expect(existsSync(join(sparseTarget.cwd, "other.txt"))).toBe(true);
    expect(probe).toHaveBeenCalled();
    expect(existsSync(custom)).toBe(false);
    expect(readdirSync(root).filter(name => name.startsWith("JellybeanUnity-amo-"))).toEqual([]);
    probe.mockResolvedValueOnce([]);
    await expect(createForkWorktree(repo, repo, undefined, sparseBase, options)).rejects.toThrow(/ReFS/);
    probe.mockResolvedValueOnce([]);
    await expect(createForkWorktree(repo, repo, undefined, commit, { store })).rejects.toThrow(/ReFS/);
    await manager.change("refs-drive", { action: "disable" });
    const after = await createForkWorktree(repo, repo, undefined, commit, { store });
    expect(after.storage).toBeUndefined();
    await after.remove();
    expect(clone).not.toHaveBeenCalled();
    expect(await trees.prepare(task.id)).toEqual(allocated);
    expect((await trees.prepare(sparseTask.id))?.cwd).toBe(sparseTarget.cwd);
    // A removed tree is still bound to its recorded volume, even after the plugin is disabled.
    const saved = trees.managedCheckouts().find(row => row.id === sparseTarget.id)!;
    await trees.removeManagedCheckout(saved, sparseBase, async () => {
      git(repo, "worktree", "remove", "--", saved.cwd);
      await removeWorktreeDirectory(dirname(saved.cwd), saved.storage);
    });
    expect(existsSync(saved.cwd)).toBe(false);
    const reopened = new TaskPlanWorktrees(() => store, () => undefined, () => [], () => undefined);
    expect((await reopened.prepare(sparseTask.id))?.cwd).toBe(sparseTarget.cwd);
    expect(existsSync(join(sparseTarget.cwd, "other.txt"))).toBe(true);
    expect(existsSync(custom)).toBe(false);
    expect(readdirSync(root).filter(name => name.startsWith("JellybeanUnity-amo-"))).toEqual([]);
    expect(git(bound.cwd, "rev-parse", "HEAD")).toBe(commit);
    const mount = vi.spyOn(disks, "volumeSerial").mockReturnValue("replaced");
    expect(() => trees.assertStartable(task.id, allocated!.cwd)).toThrow(/ReFS/);
    expect(() => checkDirectMount(store, bound.cwd)).toThrow(/ReFS/);
    mount.mockRestore();
    await bound.remove();
    for (const record of trees.managedCheckouts()) {
      git(repo, "worktree", "remove", "--", join(record.storage!.directory, "worktree"));
      await removeWorktreeDirectory(dirname(record.cwd), record.storage);
    }
  } finally {
    unbind(); await manager.stop(); store.close();
    if (disk && dirname(physicalHome) === disk + ":\\" && /^amo-studio-test-refs-placement-[a-zA-Z0-9]{6}$/.test(basename(physicalHome)) && realpathSync(physicalHome) === physicalHome)
      removeTempDir(physicalHome);
  }
});

it("keeps a custom location without an assignment, but never falls back to it if the assigned volume is offline", async () => {
  const store = new Store(join(root, "custom.db"));
  const manager = new InternalPluginManager({ store, changed() {}, refresh() {}, subscribe: () => () => {} });
  const unbind = bindPluginManager(store, manager);
  try {
    const workspace = store.addWorkspace({ path: join(repo, "Game"), name: "Custom" });
    const custom = join(root, "custom folder");
    await manager.change("refs-drive", { action: "enable" });
    const probe = vi.spyOn(disks, "fixedRefsVolumes").mockResolvedValue([]);
    writeWorktreeSettings(store, { location: custom, startFromRemote: false });
    const direct = await createForkWorktree(workspace.path, workspace.path, undefined, commit, {
      store, settings: resolveProjectWorktreeSettings(store, workspace.id),
    });
    expect(dirname(direct.directory)).toBe(custom);
    await direct.remove();
    const task = store.createTask({ title: "Custom", workspaceId: workspace.id });
    const trees = new TaskPlanWorktrees(() => store, () => undefined, () => [], () => undefined);
    trees.assign(task, commit, []);
    const target = await trees.prepare(task.id);
    expect(target!.cwd).toBe(join(custom, basename(repo) + "-amo-" + target!.id, "worktree", "Game"));
    expect(probe).not.toHaveBeenCalled();
    store.setKv("refs.storage.allocation", JSON.stringify({ revision: 1, worktrees: { id: "d".repeat(64), drive: "Q", serial: "1" } }));
    const next = store.createTask({ title: "Offline", workspaceId: workspace.id });
    trees.assign(next, commit, [], undefined, ["ProjectSettings/ProjectVersion.txt"]);
    await expect(trees.prepare(next.id)).rejects.toThrow(/ReFS/);
    await expect(createForkWorktree(workspace.path, workspace.path, undefined, commit, {
      store, settings: resolveProjectWorktreeSettings(store, workspace.id),
    })).rejects.toThrow(/ReFS/);
    expect(readdirSync(custom)).toEqual([basename(repo) + "-amo-" + target!.id]);
    probe.mockClear();
    writeWorktreeSettings(store, { location: "" });
    expect(await trees.prepare(task.id)).toEqual(target);
    expect(trees.managedCheckouts()[0]?.location).toBe(custom);
    expect(probe).not.toHaveBeenCalled();
  } finally { unbind(); await manager.stop(); store.close(); }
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
