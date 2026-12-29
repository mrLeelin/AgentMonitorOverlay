import { constants, lstatSync, realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, statfs, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { isObjectId, type UnityRefsVolume } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { refsVolumes, requireVolume } from "../../plugins/refs-storage.js";
import { git } from "../repository/git.js";
import { gitConfig, withinReviewPath } from "../repository/review-repository.js";
import { editorInstance, literalDirectory, projectVersionFile } from "../unityproject/unity-project.js";
import { checkHydration } from "./auto-baseline.js";
import { archiveSequenceEditorOutput, restoreTrackedEditorModifications } from "./generated.js";
import { checkLiveTree } from "./live-checkout.js";
import { checkUnityVolume, prepareUnityVolume } from "./refs-storage.js";

export type RelocationTree = { directory: string; source: string; unityDirectory: string; refs?: UnityRefsVolume; expectedHead?: string };
const conflict = (message: string) => new HostError("conflict", message);
const meta = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const command = (cwd: string, ...args: string[]) => git(cwd, [...gitConfig, ...args], 32 * 1024 * 1024, 180_000);
const caches = ["Library", "Temp", "Logs", "obj", "UserSettings"];

function paths(tree: RelocationTree) {
  const { source, directory, unityDirectory, refs } = tree;
  const checkout = join(directory, "worktree"), cwd = join(checkout, unityDirectory);
  if (!isAbsolute(source) || !isAbsolute(directory) || !/^[0-9a-f]{24}$/.test(basename(directory)) ||
      unityDirectory && !literalDirectory(unityDirectory.replaceAll("\\", "/")) ||
      withinReviewPath(source, directory) || withinReviewPath(directory, source))
    throw conflict("验收工程目录登记异常，无法迁移。");
  if (refs) checkUnityVolume(directory, refs, unityDirectory);
  for (const path of [source, dirname(directory), directory, checkout, cwd, ...caches.map(name => join(cwd, name))]) {
    const info = meta(path);
    if (info && (!info.isDirectory() || relative(path, realpathSync.native(path)))) throw conflict("验收目录存在链接或重定向，已停止操作。");
  }
  if (meta(join(cwd, "Temp", "UnityLockfile")) || editorInstance(cwd) !== undefined)
    throw conflict("验收工程仍有 Editor 或锁文件，请等待正常退出。");
  return { ...tree, checkout, cwd, library: join(cwd, "Library"), owner: join(directory, ".amo-relocation-owner") };
}

type Location = ReturnType<typeof paths>;

// A detached worktree in the same repository is not necessarily ours. Pin its Git link's identity
// when first retaining a backup, and require it again before reusing or removing that backup.
async function ownership(tree: Location, register: boolean) {
  const { source, checkout, owner, unityDirectory } = tree;
  const link = join(checkout, ".git");
  const info = await lstat(link, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || info.size > 8192n) throw conflict("验收树的 Git 登记异常。");
  const identity = JSON.stringify({ source, unityDirectory, checkout, git: await readFile(link, "utf8"), ino: String(info.ino), dev: String(info.dev) });
  const saved = meta(owner);
  if (!saved && register) return writeFile(owner, identity, { flag: "wx" });
  if (!saved?.isFile() || saved.nlink !== 1 || saved.size !== Buffer.byteLength(identity) || await readFile(owner, "utf8") !== identity)
    throw conflict("无法确认原验收工作树的归属，已保留现场。");
}

async function registration({ source, checkout }: Location) {
  return (await command(source, "worktree", "list", "--porcelain", "-z")).split("\0\0").map(item => item.split("\0"))
    .find(([line]) => line?.startsWith("worktree ") && !relative(checkout, line.slice(9)));
}

async function verify(tree: Location, commit: string, check: () => void) {
  check();
  paths(tree);
  const { checkout, cwd, source } = tree;
  if (!isObjectId(commit) || !meta(join(checkout, ".git"))?.isFile() || !meta(join(cwd, projectVersionFile))?.isFile())
    throw conflict("验收树缺少 Git 登记或 Unity 版本文件。");
  await checkHydration(tree);
  const common = async (path: string) => realpathSync.native((await command(path, "rev-parse", "--path-format=absolute", "--git-common-dir")).trim());
  const row = await registration(tree);
  if (!row?.includes("detached") || !row.includes("HEAD " + commit) || row.some(line => /^(locked|prunable)\b/.test(line)) ||
      relative(await common(source), await common(checkout)) || relative(checkout, (await command(checkout, "rev-parse", "--show-toplevel")).trim()))
    throw conflict("验收树的仓库、登记或提交已变化，无法操作。");
  // Only Library is copied separately. Tracked UserSettings layouts belong to Git and must match HEAD.
  if (/(?:^|\0)[a-zS] /.test(await command(checkout, "ls-files", "-v", "-z")) ||
      await command(checkout, "ls-files", "-z", "--", relative(checkout, tree.library)))
    throw conflict("验收树有隐藏文件或受版本管理的 Library，已保留现场。");
  try { await checkLiveTree(checkout, cwd, commit); }
  catch (error) {
    // Like standby, handle only the exact TMP glyph-cache reset on Editor exit. Keep the original bytes.
    const verify = () => { check(); paths(tree); };
    verify();
    const restored = await restoreTrackedEditorModifications(cwd, commit,
      join(tree.directory, "relocation-recovery-" + randomUUID(), "editor-modified"), { verify });
    if (!restored.length) throw error;
    await checkLiveTree(checkout, cwd, commit);
  }
  check();
  paths(tree);
}

// Count the real checkout (including expanded LFS files), not the size of the Git blobs.
// Directory traversal is also used before removal to reject nested junctions and foreign repositories.
async function walk(root: string, check: () => void, options: {
  destination?: string; skip?: string; library?: boolean; copied?: (bytes: number) => void;
} = {}) {
  const { destination, skip, library, copied } = options;
  let bytes = 0, nextCheck = 0;
  const tick = () => {
    if (Date.now() >= nextCheck) { check(); nextCheck = Date.now() + 1000; }
  };
  async function visit(dir: string, to?: string) {
    tick();
    if (relative(dir, realpathSync.native(dir)) || to && relative(to, realpathSync.native(to))) throw conflict("发现重定向目录，已停止操作。");
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      tick();
      const path = join(dir, entry.name);
      if (entry.name.toLowerCase() === ".git" && (dir !== root || !entry.isFile() || library))
        throw conflict("验收目录中存在其他 Git 仓库，已保留现场。");
      if (entry.isDirectory()) {
        if (path === skip) continue;
        const child = to && join(to, entry.name);
        if (child) await mkdir(child);
        await visit(path, child);
      } else if (!entry.isFile()) throw conflict("验收工程包含链接或特殊文件，无法安全迁移或清理。");
    }
    // Keep the copy bounded, and wait for all outstanding writes before a failed batch is discarded.
    const files = entries.filter(entry => entry.isFile());
    for (let i = 0; i < files.length; i += 4) {
      tick();
      const batch = await Promise.allSettled(files.slice(i, i + 4).map(async entry => {
        const path = join(dir, entry.name);
        const info = await lstat(path);
        if (!info.isFile()) throw conflict("验收文件类型已变化，已停止操作。");
        if (library && dir === root && entry.name === "EditorInstance.json") return 0;
        if (to) await copyFile(path, join(to, entry.name), constants.COPYFILE_EXCL);
        return info.size;
      }));
      for (const result of batch) {
        if (result.status === "rejected") throw result.reason;
        bytes += result.value;
      }
      copied?.(bytes);
    }
  }
  await visit(root, destination);
  return bytes;
}

async function capacity(tree: Location, required: number) {
  const { refs, directory } = tree;
  const disk = await statfs(directory);
  let free = disk.bavail * disk.bsize;
  if (refs) {
    const scan = await refsVolumes();
    const volume = requireVolume(scan, refs.id);
    if (volume.serial !== refs.serial || volume.drive !== refs.drive) throw conflict("目标卷已变化，请刷新后重试。");
    free = Math.min(free, scan.volumes.find(row => row.id === refs.id)!.freeBytes);
  }
  if (free < required + 1024 ** 3) throw conflict("目标盘或宿主盘空间不足。请至少准备 " + (required / 1024 ** 3 + 1).toFixed(1) + " GiB。");
}

async function archive(tree: Location, commit: string, check: () => void) {
  const status = await command(tree.checkout, "status", "--porcelain=v1", "--no-renames", "-z", "--ignored=matching", "--untracked-files=normal");
  const prefixes = caches.map(name => relative(tree.checkout, join(tree.cwd, name)).replaceAll("\\", "/") + "/");
  const extras = (text: string) => text.split("\0").filter(row => row && !(row.startsWith("!! ") && prefixes.some(prefix => row.slice(3).startsWith(prefix))));
  if (!extras(status).length) return;
  check();
  paths(tree);
  await archiveSequenceEditorOutput(tree.cwd, commit, await mkdtemp(join(tree.directory, "relocation-recovery-")));
  const left = extras(await command(tree.checkout, "status", "--porcelain=v1", "--no-renames", "-z", "--ignored=matching", "--untracked-files=normal"));
  if (left.length) throw conflict("验收树仍有未归档的改动，已保留现场：" + left[0]!.slice(3, 200));
}

export type PreparationProgress = { stage: "scan" | "checkout" | "verify" } | { stage: "copy"; copiedBytes: number; totalBytes: number };
export async function prepareRelocation(from: RelocationTree, to: RelocationTree, commit: string, check: () => void,
  progress?: (step: PreparationProgress) => void): Promise<void> {
  check();
  const src = paths(from), dst = paths(to);
  if (relative(src.source, dst.source) || src.unityDirectory !== dst.unityDirectory ||
      withinReviewPath(src.directory, dst.directory) || withinReviewPath(dst.directory, src.directory))
    throw conflict("验收工程来源或目标位置不正确。");
  if (src.refs) await prepareUnityVolume(src.directory, src.refs, false);
  await verify(src, commit, check);
  if (dst.refs) await prepareUnityVolume(dst.directory, dst.refs, true);
  else await mkdir(dst.directory, { recursive: true });
  const fresh = !meta(dst.checkout);
  const guard = () => { check(); paths(src); paths(dst); };
  guard();
  if (!fresh) await ownership(dst, false);
  else if (meta(dst.owner)) throw conflict("目标登记仍在但工作树缺失，请先核对目录。");
  progress?.({ stage: "scan" });
  const bytes = await walk(src.checkout, guard, { skip: src.library });
  const copyLibrary = !meta(dst.library) && !!meta(src.library);
  const totalBytes = copyLibrary ? await walk(src.library, guard, { library: true }) : 0;
  await capacity(dst, bytes + totalBytes);
  guard();
  await ownership(src, true);
  progress?.({ stage: "checkout" });
  if (fresh) {
    await command(src.source, "worktree", "add", "--detach", "--", dst.checkout, commit);
    paths(dst);
    await ownership(dst, true);
  } else {
    const before = (await command(dst.checkout, "rev-parse", "HEAD")).trim();
    if (before !== commit && before !== dst.expectedHead) throw conflict("备份版本已改变，请核对后重试。");
    await verify(dst, before, guard);
    await walk(dst.checkout, guard);
    if (before !== commit) {
      await archive(dst, before, guard);
      guard();
      await command(dst.checkout, "checkout", "--no-overwrite-ignore", "--detach", commit);
    }
  }
  await verify(dst, commit, guard);
  if (copyLibrary) {
    // A failed copy must never appear to Unity as a usable Library.
    const staging = await mkdtemp(join(dst.directory, ".amo-copy-"));
    try {
      let last = 0;
      const copied = (copiedBytes: number) => {
        if (copiedBytes && copiedBytes < totalBytes && Date.now() - last < 150) return;
        last = Date.now();
        progress?.({ stage: "copy", copiedBytes, totalBytes });
      };
      copied(0);
      await walk(src.library, guard, { library: true, destination: staging, copied });
      progress?.({ stage: "verify" });
      await verify(src, commit, guard);
      await ownership(dst, false);
      guard();
      if (meta(dst.library)) throw conflict("目标 Library 在迁移期间出现，请核对工程。");
      await rename(staging, dst.library);
    } catch (error) {
      paths(dst);
      if (meta(staging)?.isDirectory() && !relative(staging, realpathSync.native(staging))) await rm(staging, { recursive: true });
      throw error;
    }
  }
  guard();
}

export async function verifyRelocationCurrent(tree: RelocationTree, commit: string, check: () => void): Promise<void> {
  check();
  const current = paths(tree);
  if (current.refs) await prepareUnityVolume(current.directory, current.refs, false);
  await ownership(current, false);
  await verify(current, commit, check);
}

export async function removeRelocationBackup(tree: RelocationTree, commit: string, check: () => void): Promise<void> {
  check();
  const backup = paths(tree);
  if (backup.refs) await prepareUnityVolume(backup.directory, backup.refs, false);
  // The Host may have exited between Git's successful removal and committing the new location record.
  // Never prune a stale Git registration or treat an inaccessible volume as an empty backup.
  if (!meta(backup.checkout)) {
    if (!meta(backup.directory)?.isDirectory() || await registration(backup)) throw conflict("备份工作树登记与磁盘不一致，请核对原位置。");
    const info = meta(backup.owner);
    if (!info) return;
    if (!info.isFile() || info.nlink !== 1 || info.size > 16_384) throw conflict("备份归属异常，请核对原位置。");
    const saved = JSON.parse(await readFile(backup.owner, "utf8"));
    check();
    paths(backup);
    if (saved?.source !== backup.source || saved.unityDirectory !== backup.unityDirectory ||
        saved.checkout !== backup.checkout || meta(backup.checkout)) throw conflict("备份登记已变化，已保留现场。");
    return unlink(backup.owner);
  }
  await ownership(backup, false);
  await verify(backup, commit, check);
  await walk(backup.checkout, check);
  await archive(backup, commit, check);
  await verify(backup, commit, check);
  await ownership(backup, false);
  check();
  paths(backup);
  // No --force. Git must still agree this specific checkout is removable. Keep sibling evidence and recovery archives.
  await command(backup.source, "worktree", "remove", "--", backup.checkout);
  await unlink(backup.owner);
}
