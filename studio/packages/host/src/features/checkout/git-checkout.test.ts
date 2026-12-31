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

it.runIf(process.platform === "win32")("isolates corrupt content, rebuilds once for concurrent checkouts and retains unowned data", { timeout: 60000 }, async () => {
  const first = folder(), second = folder();
  await createRefsCheckout(store, repo, first, commit);
  const { key, generation } = (await inspect()).baselines![0]!;
  const cache = join(dir, "AMO", "Baselines", key + "-" + generation);
  writeFileSync(join(cache, "files", "src", "name.txt"), "tampered\n");
  const third = folder();
  await Promise.all([second, third].map(tree => createRefsCheckout(store, repo, tree, commit)));
  expect([second.receipt?.method, third.receipt?.method].sort()).toEqual(["clone", "seed"]);
  const active = (await inspect()).baselines!;
  expect(active).toHaveLength(1);
  expect(active[0]!.generation).not.toBe(generation);
  expect(readFileSync(join(cache, "files", "src", "name.txt"), "utf8")).toBe("tampered\n");
  expect(readFileSync(join(third.directory, "worktree", "src", "name.txt"), "utf8")).toBe("original\n");
  expect(readFileSync(join(second.directory, "worktree", "src", "name.txt"), "utf8")).toBe("original\n");
  writeFileSync(join(cache, "foreign"), "keep");
  await expect(refsStorage(manager, store, { action: "measure-baseline", key, generation })).rejects.toThrow(/保留/);
  expect(existsSync(join(cache, "foreign"))).toBe(true);
});

it.runIf(process.platform === "win32")("recovers a missing baseline root without losing the previous checkout", { timeout: 60000 }, async () => {
  const first = folder(), second = folder();
  await createRefsCheckout(store, repo, first, commit);
  const old = (await inspect()).baselines![0]!;
  rmSync(join(dir, "AMO", "Baselines"), { recursive: true });
  await createRefsCheckout(store, repo, second, commit);
  expect(second.receipt?.method).toBe("seed");
  expect((await inspect()).baselines![0]!.generation).not.toBe(old.generation);
  expect(git(join(first.directory, "worktree"), "status", "--porcelain")).toBe("");
});

it.runIf(process.platform === "win32")("keeps a busy baseline but isolates an unexpected nested .git without copying it", { timeout: 60000 }, async () => {
  const first = folder(), second = folder(), third = folder();
  await createRefsCheckout(store, repo, first, commit);
  const old = (await inspect()).baselines![0]!;
  const original = native.refsBlocks;
  const failed = vi.spyOn(native, "refsBlocks").mockRejectedValueOnce(new Error("busy"));
  await createRefsCheckout(store, repo, second, commit);
  expect(second.receipt?.method).toBe("git");
  expect((await inspect()).baselines![0]!.generation).toBe(old.generation);
  const extra = join(dir, "AMO", "Baselines", old.key + "-" + old.generation, "files", "src", ".git");
  writeFileSync(extra, "keep");
  if (!disk) failed.mockRejectedValueOnce(new native.InvalidBaselineLayout());
  else failed.mockImplementation(original);
  await createRefsCheckout(store, repo, third, commit);
  expect(third.receipt?.method).toBe("seed");
  expect(readFileSync(extra, "utf8")).toBe("keep");
  expect(existsSync(join(third.directory, "worktree", "src", ".git"))).toBe(false);
  expect((await inspect()).baselines![0]!.generation).not.toBe(old.generation);
});

// Compare actual physical clusters, not the receipt (which only measures the newest pair).
function clusterMap(paths: string[]) {
  const script = String.raw`
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.IO;
using Microsoft.Win32.SafeHandles;
using System.Runtime.InteropServices;
public class FixtureMap {
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool DeviceIoControl(SafeFileHandle h, uint code, byte[] input, int length, byte[] output, int size, out int used, IntPtr overlap);
  public static long[] Read(string path) {
    using (var f = File.OpenRead(path)) {
      var buf = new byte[65536];
      int used;
      if (!DeviceIoControl(f.SafeFileHandle,0x903d3,new byte[8],8,buf,buf.Length,out used,IntPtr.Zero)) throw new System.ComponentModel.Win32Exception();
      int count = BitConverter.ToInt32(buf,0);
      if (count < 1 || used < 16+24*count || BitConverter.ToInt64(buf,8)!=0) throw new IOException();
      var map = new System.Collections.Generic.List<long>();
      for(int i=16;i<16+24*count;i+=24) {
        long end=BitConverter.ToInt64(buf,i), lcn=BitConverter.ToInt64(buf,i+8);
        if(lcn<0 || end<=map.Count || end>4096) throw new IOException();
        while(map.Count<end) map.Add(lcn++);
      }
      return map.ToArray();
    }
  }
}
'@
foreach ($file in ($env:AMO_FIXTURE_MAP | ConvertFrom-Json)) {
  [Console]::WriteLine(([FixtureMap]::Read($file) -join ','))
}
`;
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true, encoding: "utf8", env: { ...process.env, AMO_FIXTURE_MAP: JSON.stringify(paths) },
  }).trim().split(/\r?\n/).map(line => line.split(",").map(Number));
}

async function expireBaseline() {
  const old = (await inspect()).baselines![0]!;
  const key = "refs.git-baseline:" + old.key + ":" + old.generation;
  store.setKv(key, JSON.stringify({ ...JSON.parse(store.getKv(key)!.value), createdAt: Date.now() - 86_400_001 }));
  return { ...old, files: join(dir, "AMO", "Baselines", old.key + "-" + old.generation, "files") };
}

it.runIf(process.platform === "win32")("keeps unchanged extents across generations while adding, modifying and deleting paths", { timeout: 90000 }, async () => {
  const first = folder(), second = folder(), third = folder();
  await createRefsCheckout(store, repo, first, commit);
  const old = await expireBaseline();
  const a = join(first.directory, "worktree"), b = join(second.directory, "worktree");
  writeFileSync(join(a, "src", "name.txt"), "local edits\n");
  writeFileSync(join(repo, "src", "name.txt"), "updated!\n");
  git(repo, "rm", "-q", ".gitignore");
  writeFileSync(join(repo, "added.txt"), "new\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "update");
  const head = git(repo, "rev-parse", "HEAD");
  await createRefsCheckout(store, repo, second, head);
  expect(second.receipt).toMatchObject({ method: "seed", commit: head });
  const current = (await inspect()).baselines!;
  expect(current).toMatchObject([{ commit: head }]);
  const files = join(dir, "AMO", "Baselines", old.key + "-" + current[0]!.generation, "files");
  expect(existsSync(old.files)).toBe(false);
  expect(readFileSync(join(a, "src", "name.txt"), "utf8")).toBe("local edits\n");
  expect(existsSync(join(a, ".gitignore"))).toBe(true);
  expect(git(a, "rev-parse", "HEAD")).toBe(commit);
  for (const tree of [files, b]) {
    expect(readFileSync(join(tree, "src", "name.txt"), "utf8")).toBe("updated!\n");
    expect(readFileSync(join(tree, "added.txt"), "utf8")).toBe("new\n");
    expect(existsSync(join(tree, ".gitignore"))).toBe(false);
  }
  expect(git(b, "status", "--porcelain", "--ignored")).toBe("");
  await createRefsCheckout(store, repo, third, head);
  expect(third.receipt).toMatchObject({ method: "clone", commit: head });
  const trees = [a, files, b, join(third.directory, "worktree")];
  if (disk) {
    const maps = clusterMap(trees.map(path => join(path, "asset.bin")));
    expect(maps).toHaveLength(4);
    const source = maps[0]!.slice(0, -1); // The last 17 bytes may occupy a private partial cluster.
    expect(source.length).toBeGreaterThan(0);
    for (const map of maps.slice(1)) expect(map.slice(0, -1)).toEqual(source);
    console.log("cross-generation asset.bin", source.length, "matching full clusters in all four files");
  } else {
    expect(native.refsBlocks).toHaveBeenCalledWith(old.files, files, false);
  }
  const next = await expireBaseline();
  git(repo, "commit", "--allow-empty", "-qm", "later");
  const latest = git(repo, "rev-parse", "HEAD"), fourth = folder();
  await createRefsCheckout(store, repo, fourth, latest);
  expect(fourth.receipt).toMatchObject({ method: "seed", commit: latest });
  expect((await inspect()).baselines).toMatchObject([{ commit: latest }]);
  expect(existsSync(next.files)).toBe(false);
  const last = join(fourth.directory, "worktree");
  if (disk) {
    const [original, rolled] = clusterMap([a, last].map(path => join(path, "asset.bin")));
    expect(rolled!.slice(0, -1)).toEqual(original!.slice(0, -1));
  }
  writeFileSync(join(b, "asset.bin"), "changed");
  for (const tree of [a, last, trees[3]!]) expect(readFileSync(join(tree, "asset.bin")).equals(Buffer.alloc(1048593, 123))).toBe(true);
  await expect(refsStorage(manager, store, { action: "measure-baseline", key: old.key, generation: old.generation })).rejects.toThrow(/刷新/);
});

it.runIf(process.platform === "win32")("rejects a modified source during rotation and keeps the original registration", { timeout: 60000 }, async () => {
  const first = folder(), second = folder();
  await createRefsCheckout(store, repo, first, commit);
  const old = await expireBaseline();
  writeFileSync(join(old.files, "src", "name.txt"), "modified\n");
  git(repo, "commit", "--allow-empty", "-qm", "later");
  const head = git(repo, "rev-parse", "HEAD");
  await createRefsCheckout(store, repo, second, head);
  expect(second.receipt).toMatchObject({ method: "seed", commit: head });
  expect((await inspect()).baselines).toMatchObject([{ commit: head }]);
  expect(JSON.parse(store.getKv("refs.git-baseline:" + old.key + ":" + old.generation)!.value)).toMatchObject({ quarantined: true });
  expect(readdirSync(join(dir, "AMO", "Baselines"))).toHaveLength(2);
  expect(readFileSync(join(old.files, "src", "name.txt"), "utf8")).toBe("modified\n");
  expect(readFileSync(join(second.directory, "worktree", "src", "name.txt"), "utf8")).toBe("original\n");
});

it.runIf(process.platform === "win32")("never revives a rejected index after a failed reseed or a clock rollback", { timeout: 60000 }, async () => {
  const first = folder(), second = folder(), third = folder(), next = folder();
  await createRefsCheckout(store, repo, first, commit);
  const old = (await inspect()).baselines![0]!;
  const key = "refs.git-baseline:" + old.key + ":" + old.generation;
  store.setKv(key, JSON.stringify({ ...JSON.parse(store.getKv(key)!.value), createdAt: Date.now() + 60000 }));
  const index = join(dir, "AMO", "Baselines", old.key + "-" + old.generation, "index");
  writeFileSync(index, "invalid");
  const save = store.setKv.bind(store);
  const fail = vi.spyOn(store, "setKv").mockImplementation((name, value) => {
    if (name.startsWith("refs.git-baseline:") && name !== key) throw new Error("fixture reseed failure");
    return save(name, value);
  });
  await createRefsCheckout(store, repo, second, commit);
  fail.mockRestore();
  expect(second.receipt?.method).toBe("git");
  expect((await inspect()).baselines).toHaveLength(0);
  expect(JSON.parse(store.getKv(key)!.value).quarantined).toBe(true);
  await createRefsCheckout(store, repo, third, commit);
  await createRefsCheckout(store, repo, next, commit);
  expect([third.receipt?.method, next.receipt?.method]).toEqual(["seed", "clone"]);
  expect(readFileSync(index, "utf8")).toBe("invalid");
  expect(readdirSync(join(dir, "AMO", "Baselines"))).toHaveLength(2);
});

it.runIf(process.platform === "win32")("discards an unpublished generation and retries from the same baseline after a store error", { timeout: 90000 }, async () => {
  const first = folder(), second = folder(), retry = folder();
  await createRefsCheckout(store, repo, first, commit);
  const old = await expireBaseline();
  git(repo, "commit", "--allow-empty", "-qm", "later");
  const head = git(repo, "rev-parse", "HEAD");
  const save = store.setKv.bind(store);
  const fail = vi.spyOn(store, "setKv").mockImplementation((key, value) => {
    if (key.startsWith("refs.git-baseline:")) throw new Error("fixture publication failure");
    return save(key, value);
  });
  await createRefsCheckout(store, repo, second, head);
  expect(fail).toHaveBeenCalledWith(expect.stringMatching(/^refs\.git-baseline:/), expect.any(String));
  fail.mockRestore();
  expect(second.receipt?.method).toBe("git");
  expect((await inspect()).baselines).toMatchObject([{ generation: old.generation, commit }]);
  expect(readdirSync(join(dir, "AMO", "Baselines"))).toEqual([old.key + "-" + old.generation]);
  expect(readdirSync(second.directory)).toEqual(["worktree"]);
  expect(git(join(second.directory, "worktree"), "rev-parse", "HEAD")).toBe(head);
  await createRefsCheckout(store, repo, retry, head);
  expect(retry.receipt).toMatchObject({ method: "seed", commit: head });
  expect((await inspect()).baselines).toMatchObject([{ commit: head }]);
  expect(git(join(first.directory, "worktree"), "status", "--porcelain")).toBe("");
});

it.runIf(process.platform === "win32")("rebuilds the new generation when Git checkout conversions change", { timeout: 60000 }, async () => {
  const first = folder(), second = folder();
  await createRefsCheckout(store, repo, first, commit);
  const old = await expireBaseline();
  writeFileSync(join(repo, "src", ".gitattributes"), "*.txt text eol=crlf\n");
  git(repo, "add", "src/.gitattributes");
  git(repo, "commit", "-qm", "new conversion");
  const head = git(repo, "rev-parse", "HEAD");
  await createRefsCheckout(store, repo, second, head);
  expect(second.receipt).toMatchObject({ method: "seed", commit: head });
  expect(readFileSync(join(first.directory, "worktree", "src", "name.txt"), "utf8")).toBe("original\n");
  expect(readFileSync(join(second.directory, "worktree", "src", "name.txt"), "utf8")).toBe("original\r\n");
  expect(existsSync(old.files)).toBe(false);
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
