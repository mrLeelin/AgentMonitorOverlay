import { realpathSync } from "node:fs";
import { lstat, mkdir, mkdtemp, realpath, rmdir, symlink } from "node:fs/promises";
import { basename, dirname, join, parse, relative } from "node:path";
import type { Store } from "../../store/store.js";
import { HostError } from "../../core/shared.js";
import { worktreeAllocation } from "../../plugins/refs-storage.js";
import { assertVolumeAvailable, localRefsVolume, reserveVolume, volumeSerial } from "../../plugins/refs-volumes.js";
import { expandWorktreeLocation } from "./settings.js";

const storageFolder = ["AMO", "Worktrees"];
// Pre-allocation trees have only a native volume id. New records also support a synchronous mount check.
export type RefsWorktree = { directory: string; volumeId: string; serial?: string; receipt?: import("@amo-studio/protocol").GitCheckoutReceipt };

export async function refsWorktreeStorage(name: string, store?: Store): Promise<RefsWorktree | undefined> {
  const allocation = store && await worktreeAllocation(store);
  if (!allocation) return;
  const { root, drive, volumeId, serial, check } = allocation;
  const directory = join(root, ...storageFolder, basename(name));
  const release = reserveVolume(drive);
  try {
    check();
    if (!await prepareStorageHome(root, serial)) throw missingStorage();
    if (await lstat(directory).then(() => true, (error: NodeJS.ErrnoException) => error.code !== "ENOENT"))
      throw new HostError("conflict", "已分配的工作树目录被占用，请核对原目录。");
    check();
    return { directory, volumeId, serial };
  } finally { release(); }
}

/** Only for new assignments. Save the parent too so retries and reclamation use the same path.
 * Old ReFS records without a location still use their original repository-side junction. */
export async function newWorktreePlacement(name: string, store?: Store, custom?: string) {
  const storage = await refsWorktreeStorage(name, store);
  if (storage) return { storage, location: dirname(storage.directory) };
  if (!custom) return { storage, location: undefined };
  const base = expandWorktreeLocation(custom);
  await mkdir(base, { recursive: true });
  return { storage, location: await realpath(base) };
}

export function reserveWorktree(storage?: RefsWorktree) {
  if (storage) return reserveVolume(parse(storage.directory).root[0]!.toUpperCase());
}

export function checkWorktreeMount(storage?: RefsWorktree, inspect = false, logical?: string) {
  if (!storage?.serial) return;
  const root = parse(storage.directory).root;
  if (!inspect) assertVolumeAvailable(root[0]!.toUpperCase());
  try {
    if (volumeSerial(root) !== storage.serial || volumeSerial(storage.directory) !== storage.serial ||
        relative(realpathSync.native(storage.directory), storage.directory) ||
        logical && relative(realpathSync.native(logical), storage.directory)) throw missingStorage();
  } catch { throw missingStorage(); }
}

async function prepareStorageHome(root: string, serial: string): Promise<boolean> {
  // Avoid following a redirected AMO folder onto a different volume.
  let path = root;
  for (const name of storageFolder) {
    path = join(path, name);
    try {
      if (volumeSerial(root) !== serial) return false;
      await mkdir(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
      if (!(await lstat(path)).isDirectory() || relative(path, await realpath(path))) return false;
    } catch { return false; }
  }
  try {
    const probe = await mkdtemp(join(path, ".amo-write-"));
    await rmdir(probe);
    return true;
  } catch { return false; }
}

export async function prepareWorktreeDirectory(logicalDirectory: string, storage?: RefsWorktree): Promise<void> {
  if (!storage || !relative(logicalDirectory, storage.directory)) {
    if (storage) await assertVolume(dirname(logicalDirectory), storage);
    await mkdir(logicalDirectory, { recursive: true });
    if (storage) checkWorktreeMount(storage);
    return;
  }
  // Only a previously assigned junction may be restored here.
  const physical = storage.directory, parent = dirname(physical);
  if (basename(physical) !== basename(logicalDirectory) || relative(parent, await realpath(parent).catch(() => ""))) throw missingStorage();
  await assertVolume(parent, storage);
  const existing = await lstat(logicalDirectory).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
  });
  if (existing) {
    if (!existing.isSymbolicLink() || relative(physical, await realpath(logicalDirectory).catch(() => ""))) throw missingStorage();
    return;
  }
  await mkdir(physical, { recursive: true });
  if (relative(physical, await realpath(physical))) throw missingStorage();
  await symlink(physical, logicalDirectory, "junction");
}

async function assertVolume(parent: string, storage: RefsWorktree): Promise<void> {
  const volume = await localRefsVolume(await realpath(parent));
  if (!volume?.refs || volume.id !== storage.volumeId || storage.serial && volumeSerial(parent) !== storage.serial) throw missingStorage();
}

function missingStorage(): HostError {
  return new HostError("conflict", "找不到任务原先分配的 ReFS 工作树位置，请检查该卷是否仍在原位置挂载。");
}

/** Rollback must verify a re-mounted volume without creating missing directories or restoring stale links. */
export async function verifyWorktreeStorage(logical: string, storage: RefsWorktree): Promise<void> {
  await assertVolume(dirname(storage.directory), storage);
  const entry = await lstat(logical);
  if (relative(logical, storage.directory) ? !entry.isSymbolicLink() : !entry.isDirectory()) throw missingStorage();
  if (relative(await realpath(logical), storage.directory)) throw missingStorage();
}

/** Removes empty folders and a verified junction only. Git handles the checkout itself. */
export async function removeWorktreeDirectory(logicalDirectory: string, storage?: RefsWorktree): Promise<void> {
  if (storage && relative(logicalDirectory, storage.directory)) {
    await assertVolume(dirname(storage.directory), storage);
    const link = await lstat(logicalDirectory).catch(() => null);
    if (link) {
      if (!link.isSymbolicLink() || relative(storage.directory, await realpath(logicalDirectory))) throw missingStorage();
    }
    await rmdir(storage.directory);
    if (link) await rmdir(logicalDirectory);
  } else {
    if (storage) await assertVolume(dirname(logicalDirectory), storage);
    await rmdir(logicalDirectory);
  }
}
