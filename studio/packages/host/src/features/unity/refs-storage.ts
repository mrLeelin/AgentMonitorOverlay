import { assertVolumeAvailable, volumeSerial as serialOf } from "../../plugins/refs-volumes.js";
import { lstatSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, parse, relative } from "node:path";
import type { UnityRefsVolume } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { refsVolumes, requireVolume } from "../../plugins/refs-storage.js";
import { tryUnityClone, unityCacheRoot, unityProjects } from "../checkout/unity-worktree.js";
import { git } from "../repository/git.js";

const conflict = (message: string) => new HostError("conflict", message);
const unavailable = () => conflict("原 ReFS 卷已离线、变更或不可写。请恢复原卷和盘符，再重新申请。");

export { unityProjectKey } from "../../store/review-layout.js";
export const unityVolumes = refsVolumes;

export async function selectedVolume(id: string): Promise<UnityRefsVolume> {
  return requireVolume(await refsVolumes(), id);
}

// Check each ancestor before creating its child. A junction anywhere in the path is not a storage location.
export function checkUnityVolume(directory: string, volume: UnityRefsVolume, prefix?: string, runId?: string) {
  assertVolumeAvailable(volume.drive);
  const root = parse(directory).root;
  try {
    if (process.platform !== "win32" || root !== volume.drive + ":\\" || serialOf(root) !== volume.serial) throw unavailable();
    const checkout = join(directory, "worktree"), recovery = join(directory, "environment-recovery");
    const paths = [dirname(dirname(directory)), dirname(directory), directory, checkout, recovery];
    if (prefix !== undefined) paths.push(join(checkout, prefix), join(checkout, prefix, "Library"), join(checkout, prefix, "Temp"));
    if (runId) paths.push(join(recovery, runId), join(recovery, runId, "runner"));
    for (const path of paths) {
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (!entry) continue;
      if (!entry.isDirectory() || relative(path, realpathSync.native(path)) || serialOf(path) !== volume.serial) throw unavailable();
    }
  } catch { throw unavailable(); }
}

export async function prepareUnityVolume(directory: string, refs: UnityRefsVolume, create: boolean) {
  const volume = await selectedVolume(refs.id);
  if (volume.serial !== refs.serial || volume.drive !== refs.drive) throw unavailable();
  checkUnityVolume(directory, refs);
  const marker = join(directory, ".amo-unity-owner");
  const expected = JSON.stringify({ project: basename(directory), volume: refs.id });
  try {
    // A detached checkout placed at the expected path by another tool does not authorize git clean.
    const existing = lstatSync(marker, { throwIfNoEntry: false });
    if (existing) {
      if (!existing.isFile() || existing.nlink !== 1 || existing.size !== Buffer.byteLength(expected) || await readFile(marker, "utf8") !== expected)
        throw conflict("ReFS 验收工程的归属记录不匹配，已保留现场。");
    } else if (!create) throw conflict("缺少 ReFS 验收工程的归属记录，请核对原卷与工程位置。");
    if (!create) return;
    for (const path of [dirname(dirname(directory)), dirname(directory), directory]) {
      await mkdir(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
      checkUnityVolume(directory, refs);
    }
    if (!existing) {
      if ((await readdir(directory)).length) throw conflict("ReFS 验收目录已有未登记内容，已保留现场。");
      await writeFile(marker, expected, { flag: "wx" });
    }
    const probe = await mkdtemp(join(directory, ".write-"));
    await rmdir(probe);
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw unavailable();
  }
}

export async function createUnityCheckout(source: string, directory: string, prefix: string, commit: string, refs?: UnityRefsVolume, baseline?: string) {
  const checkout = join(directory, "worktree");
  if (refs) {
    const cache = await realpath(baseline ?? await unityCacheRoot(source)).catch(() => undefined);
    if (cache && (!baseline || !relative(baseline, cache)) && parse(cache).root.toUpperCase() === parse(directory).root.toUpperCase() && serialOf(cache) === refs.serial) {
      const projects = await unityProjects(source, join(source, prefix), commit);
      checkUnityVolume(directory, refs);
      if (projects.length === 1 && projects[0]!.prefix === prefix.replaceAll("\\", "/") &&
          await tryUnityClone(source, checkout, commit, projects, cache, true)) return;
    }
    checkUnityVolume(directory, refs);
  }
  await git(source, ["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", "--", checkout, commit], undefined, 180_000);
}
