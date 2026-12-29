import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, parse } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Store } from "../../store/store.js";
import { InternalPluginManager } from "../../plugins/manager.js";
import { bindPluginManager } from "../../plugins/ports.js";
import { refsStorage } from "../../plugins/refs-storage.js";
import * as volumes from "../../plugins/refs-volumes.js";
import * as native from "./refs-blocks.js";
import { createRefsCheckout } from "./git-checkout.js";
import type { RefsWorktree } from "./refs-worktree.js";

const disk = process.env.AMO_TEST_REFS_DRIVE;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=AMO test", "-c", "user.email=test@example.invalid",
  "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", windowsHide: true }).trim();
let dir: string, repo: string, store: Store, manager: InternalPluginManager, unbind: () => void, commit: string;
const inspect = () => refsStorage(manager, store, { action: "inspect" });
const folder = () => {
  const directory = mkdtempSync(join(dir, "AMO", "Worktrees", "tree-"));
  return { directory, volumeId: "test", serial: volumes.volumeSerial(dir) } as RefsWorktree;
};
beforeEach(async () => {
  if (disk && !/^[A-Z]$/.test(disk)) throw new Error("expected drive letter");
  dir = realpathSync(mkdtempSync(join(disk ? disk + ":\\" : tmpdir(), "amo-studio-test-git-refs-")));
  mkdirSync(join(dir, "AMO", "Worktrees"), { recursive: true });
  repo = join(dir, "项目 A");
  mkdirSync(repo);
  git(repo, "init", "-qb", "main");
  git(repo, "config", "core.autocrlf", "false");
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src", "name.txt"), "original\n");
  writeFileSync(join(repo, "asset.bin"), Buffer.alloc(1024 * 1024 + 17, 123));
  writeFileSync(join(repo, ".gitignore"), "Library/\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "seed");
  commit = git(repo, "rev-parse", "HEAD");
  store = new Store(join(dir, "test.db"));
  manager = new InternalPluginManager({ store, changed() {}, refresh() {}, subscribe: () => () => {} });
  unbind = bindPluginManager(store, manager);
  const raw = { root: dir, refs: true, healthy: true, freeBytes: 9 * 1024 ** 3, id: "test" };
  const offered = volumes.describeVolume({ ...raw, root: parse(dir).root })!;
  vi.spyOn(volumes, "describeVolume").mockReturnValue(offered);
  vi.spyOn(volumes, "fixedRefsVolumes").mockResolvedValue([raw]);
  await manager.change("unity", { action: "disable" });
  await manager.change("refs-drive", { action: "enable" });
  await refsStorage(manager, store, { action: "assign", revision: 0, worktrees: offered.id });
  if (!disk) vi.spyOn(native, "refsBlocks").mockImplementation(async (src, dest) => {
    if (dest) cpSync(src, dest, { recursive: true });
    const changed = existsSync(join(src, "src", "name.txt")) && readFileSync(join(src, "src", "name.txt"), "utf8") !== "original\n";
    return { bytes: 1048600, shared: 1048576, stamp: (changed ? "B" : "A").repeat(64) };
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  unbind?.();
  await manager?.stop();
  store?.close();
  if (dir && /^amo-studio-test-git-refs-[a-zA-Z0-9]{6}$/.test(basename(dir)) && realpathSync(dir) === dir)
    rmSync(dir, { recursive: true, maxRetries: 3 });
}, 300_000);

it.runIf(process.platform === "win32")("seeds once, clones a pinned commit, applies only Git changes and protects the baseline", { timeout: 90000 }, async () => {
  const first = folder(), second = folder(), third = folder();
  writeFileSync(join(repo, "src", "name.txt"), "local");
  mkdirSync(join(repo, "Library"));
  writeFileSync(join(repo, "Library", "ignored"), "private");
  writeFileSync(join(repo, "extra"), "private");
  await Promise.all([createRefsCheckout(store, repo, first, commit, "topic"), createRefsCheckout(store, repo, second, commit)]);
  expect([first.receipt, second.receipt].map(r => r?.method).sort(), JSON.stringify([first.receipt, second.receipt])).toEqual(["clone", "seed"]);
  expect(first.receipt?.sharedBytes).toBeGreaterThanOrEqual(1048576);
  const a = join(first.directory, "worktree"), b = join(second.directory, "worktree");
  expect(git(a, "branch", "--show-current")).toBe("topic");
  expect(git(b, "branch", "--show-current")).toBe("");
  expect(git(a, "status", "--porcelain", "--ignored")).toBe("");
  expect(readFileSync(join(a, "src", "name.txt"), "utf8")).toBe("original\n");
  writeFileSync(join(a, "asset.bin"), "changed");
  expect(readFileSync(join(b, "asset.bin")).length).toBe(1048593);
  git(repo, "switch", "-qc", "other");
  git(repo, "rm", "-qf", "src/name.txt");
  writeFileSync(join(repo, "new.txt"), "new");
  git(repo, "add", "new.txt");
  git(repo, "commit", "-qm", "new");
  const head = git(repo, "rev-parse", "HEAD");
  await createRefsCheckout(store, repo, third, head);
  expect(third.receipt).toMatchObject({ method: "clone", commit });
  const c = join(third.directory, "worktree");
  expect(git(c, "status", "--porcelain", "--ignored")).toBe("");
  expect(readFileSync(join(c, "new.txt"), "utf8")).toBe("new");
  expect(existsSync(join(c, "src", "name.txt"))).toBe(false);
  expect(git(c, "rev-parse", "HEAD")).toBe(head);
  const status = await inspect();
  expect(status.baselines).toHaveLength(1);
  const { key, generation } = status.baselines![0]!;
  const remove = { action: "remove-baseline", key, generation };
  await expect(refsStorage(manager, store, { ...remove, path: a })).rejects.toThrow();
  const measured = await refsStorage(manager, store, { ...remove, action: "measure-baseline" });
  expect(measured.baselines![0]!.sharedBytes).toBeGreaterThanOrEqual(1048576);
  expect(measured.baselines![0]!.createdAt).toBe(status.baselines![0]!.createdAt);
  await expect(refsStorage(manager, store, remove)).rejects.toMatchObject({ code: "bad_request" });
  expect(readdirSync(join(dir, "AMO", "Baselines"))).toHaveLength(1);
  expect(git(b, "status", "--porcelain")).toBe("");
  expect(readFileSync(join(b, "asset.bin")).length).toBe(1048593);
});

it.runIf(process.platform === "win32")("falls back before registration on corrupt content and refuses to delete unowned data", { timeout: 60000 }, async () => {
  const first = folder(), second = folder();
  await createRefsCheckout(store, repo, first, commit);
  const { key, generation } = (await inspect()).baselines![0]!;
  const cache = join(dir, "AMO", "Baselines", key + "-" + generation);
  writeFileSync(join(cache, "files", "src", "name.txt"), "tampered\n");
  await createRefsCheckout(store, repo, second, commit);
  expect(second.receipt).toMatchObject({ method: "git", reason: expect.any(String) });
  expect(readFileSync(join(second.directory, "worktree", "src", "name.txt"), "utf8")).toBe("original\n");
  writeFileSync(join(cache, "foreign"), "keep");
  await expect(refsStorage(manager, store, { action: "measure-baseline", key, generation })).rejects.toThrow(/保留/);
  expect(existsSync(join(cache, "foreign"))).toBe(true);
});

it.runIf(process.platform === "win32")("rotates on a different commit after a day and rejects the previous generation", { timeout: 60000 }, async () => {
  const first = folder(), second = folder();
  await createRefsCheckout(store, repo, first, commit);
  const old = (await inspect()).baselines![0]!;
  const key = "refs.git-baseline:" + old.key + ":" + old.generation;
  store.setKv(key, JSON.stringify({ ...JSON.parse(store.getKv(key)!.value), createdAt: Date.now() - 86_400_001 }));
  git(repo, "commit", "--allow-empty", "-qm", "later");
  const head = git(repo, "rev-parse", "HEAD");
  await createRefsCheckout(store, repo, second, head);
  expect(second.receipt).toMatchObject({ method: "seed", commit: head });
  expect((await inspect()).baselines).toMatchObject([{ commit: head }]);
  expect(git(join(first.directory, "worktree"), "rev-parse", "HEAD")).toBe(commit);
  await expect(refsStorage(manager, store, { action: "measure-baseline", key: old.key, generation: old.generation })).rejects.toThrow(/刷新/);
});

// Optional large-repository check. Only the object database is read. Index, refs and worktree
// registrations belong to the disposable test repository, even when the source has local edits.
it.runIf(!!disk && !!process.env.AMO_TEST_GIT_SOURCE)("checks a large real commit in isolation", { timeout: 900000 }, async () => {
  const source = process.env.AMO_TEST_GIT_SOURCE!;
  const objects = git(source, "rev-parse", "--path-format=absolute", "--git-path", "objects");
  const head = git(source, "rev-parse", "HEAD");
  writeFileSync(join(repo, ".git", "objects", "info", "alternates"), objects + "\n");
  git(repo, "config", "core.longpaths", "true");
  git(repo, "config", "core.autocrlf", "true");
  for (const method of ["seed", "clone"]) {
    const tree = folder();
    await createRefsCheckout(store, repo, tree, head);
    console.log(method, tree.receipt, (await inspect()).baselines?.map(b => b.bytes));
    expect(tree.receipt?.method).toBe(method);
    const path = join(tree.directory, "worktree");
    expect(git(path, "rev-parse", "HEAD")).toBe(head);
    expect(git(path, "status", "--porcelain", "--ignored")).toBe("");
  }
});
