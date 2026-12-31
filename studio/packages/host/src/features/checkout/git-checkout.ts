import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { isObjectId, type GitCheckoutReceipt } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { pluginGrant, withPluginWork } from "../../plugins/ports.js";
import { assignedVolume } from "../../plugins/refs-storage.js";
import { volumeDigest } from "../../plugins/refs-volumes.js";
import type { Store } from "../../store/store.js";
import { git } from "../repository/git.js";
import { BaselineQuarantined, baselineKey, populateFromBaseline, privateFolder, withGitBaseline } from "./git-baselines.js";
import { checkWorktreeMount, type RefsWorktree } from "./refs-worktree.js";

const options = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.sparseCheckout=false", "-c", "core.longpaths=true",
  "-c", "core.splitIndex=false", "-c", "core.ignoreStat=false", "-c", "core.untrackedCache=false", "-c", "submodule.recurse=false"];
const pending = ".amo-git-installing";
const interrupted = () => new HostError("conflict", "Git 基准检出未完成，请核对保留的工作树目录后重试。");

export async function checkGitInstall(storage: RefsWorktree) {
  if (await lstat(join(storage.directory, pending)).then(() => true, (e: NodeJS.ErrnoException) => e.code !== "ENOENT")) throw interrupted();
}

// The seed index comes from an isolated Git checkout. Reuse its stat cache only after matching both
// the sealed index and per-file digests, including changes that preserve size and timestamp.
async function prepare(store: Store, repo: string, storage: RefsWorktree, commit: string, branch: string | null, current: () => boolean) {
  const volume = assignedVolume(store, "worktrees");
  const root = dirname(dirname(dirname(storage.directory)));
  if (!volume || !storage.serial || volume.serial !== storage.serial || volumeDigest(volume.drive, storage.volumeId, volume.serial) !== volume.id ||
      relative(join(root, "AMO", "Worktrees"), dirname(storage.directory)) || !isObjectId(commit)) return "原卷未获基准存储授权";
  const common = await realpath((await git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim());
  const key = baselineKey(store, common, volume);
  const guard = () => {
    checkWorktreeMount(storage);
    if (!current() || assignedVolume(store, "worktrees")?.id !== volume.id) throw new HostError("conflict", "ReFS 分配已变化，请重试。");
  };
  const attempt = async () => {
    guard();
    await checkGitInstall(storage);
    const checkout = join(storage.directory, "worktree");
    const scratch = await privateFolder(storage.directory, ".git-stage-" + randomUUID(), volume.serial);
    const files = join(scratch.path, "files"), index = join(scratch.path, "index");
    let reason = "无法准备 Git 基准";
    let installing = false;
    try {
      reason = "提交含符号链接、子模块或无法读取文件清单";
      const list = await git(repo, ["ls-tree", "-rz", commit], 64 * 1024 * 1024, 120_000);
      if (/(?:^|\0)(?:120000|160000) /.test(list)) return reason;
      await mkdir(files);
      const isolated = (cwd: string, indexPath: string, ...args: string[]) =>
        git(cwd, [...options, ...args], undefined, 600_000, { ...process.env, GIT_DIR: common, GIT_WORK_TREE: cwd, GIT_INDEX_FILE: indexPath });
      const canAdvance = async (base: string) => {
        guard();
        const attrs = await git(repo, ["diff", "--name-only", "-z", "--no-renames", base, commit, "--"]).catch(() => null);
        return attrs !== null && !attrs.split("\0").some(path => basename(path).toLowerCase() === ".gitattributes");
      };
      reason = "基准目录或 ReFS 块克隆不可用";
      const receipt = await populateFromBaseline(store, root, volume, key, basename(repo), commit, { files, index }, guard, canAdvance, async (stage, source) => {
        guard();
        const run = (...args: string[]) => isolated(stage.files, stage.index, ...args);
        if (!source) {
          reason = "无法从指定提交生成 Git 基准";
          await run("read-tree", "--reset", "-u", commit);
          reason = "ReFS 块克隆或共享空间检测失败";
          return;
        }
        reason = "Git 基准内容与原提交不符或原提交已不可用";
        await writeFile(stage.index, source.index, { flag: "wx" });
        await run("update-index", "--really-refresh");
        if (await run("ls-files", "-z", "--others")) throw new Error("extra files");
        if (source.commit !== commit) {
          reason = "无法增量检出目标提交";
          await run("read-tree", "-m", "-u", source.commit, commit);
        }
        if ((await run("write-tree")).trim() !== (await git(repo, ["rev-parse", commit + "^{tree}"])).trim()) throw new Error("tree");
        await run("diff-files", "--quiet", "--");
        guard();
        reason = "ReFS 块克隆或共享空间检测失败";
      });
      guard();
      // Only publish a verified tree. Once Git has reserved the path or branch, never retry over it.
      const marker = join(storage.directory, pending);
      await writeFile(marker, commit, { flag: "wx" });
      installing = true;
      try {
        await git(repo, ["worktree", "add", "--no-checkout", ...(branch ? ["-b", branch] : ["--detach"]), "--", checkout, commit], undefined, 180_000);
      } catch (error) {
        if (await lstat(checkout).then(() => false, (e: NodeJS.ErrnoException) => e.code === "ENOENT")) await unlink(marker);
        throw error;
      }
      const admin = await realpath((await git(checkout, ["rev-parse", "--absolute-git-dir"])).trim());
      if (relative(dirname(admin), join(common, "worktrees")) || relative(await realpath(checkout), checkout) ||
          relative((await readFile(join(admin, "gitdir"), "utf8")).trim(), join(checkout, ".git")) ||
          (await readdir(checkout)).join() !== ".git") throw interrupted();
      for (const name of await readdir(files)) await rename(join(files, name), join(checkout, name));
      await copyFile(index, join(admin, "index"), constants.COPYFILE_EXCL);
      await git(checkout, ["hook", "run", "--ignore-missing", "post-checkout", "--", "0".repeat(commit.length), commit, "1"], undefined, 180_000);
      if ((await git(checkout, ["rev-parse", "HEAD"])).trim() !== commit) throw interrupted();
      await unlink(marker);
      return receipt;
    } catch (error) {
      if (installing || error instanceof BaselineQuarantined) throw error;
      guard();
      return error instanceof HostError ? error.message : reason;
    } finally { await scratch.discard(); }
  };
  return withGitBaseline(key, async () => {
    // Never reuse a scratch tree containing bytes from the rejected generation.
    try { return await attempt(); }
    catch (error) {
      if (!(error instanceof BaselineQuarantined)) throw error;
      return attempt();
    }
  });
}

export async function createRefsCheckout(store: Store, repo: string, storage: RefsWorktree, commit: string, branch: string | null = null) {
  const start = Date.now();
  const current = pluginGrant(store, "refs-drive");
  let result: string | Omit<GitCheckoutReceipt, "elapsedMs"> = "ReFS 插件未启用";
  if (current()) result = await withPluginWork(store, "refs-drive", () => prepare(store, repo, storage, commit, branch, current));
  if (typeof result === "string") {
    await checkGitInstall(storage);
    checkWorktreeMount(storage);
    await git(repo, ["worktree", "add", ...(branch ? ["-b", branch] : ["--detach"]), "--", join(storage.directory, "worktree"), commit], undefined, 180_000);
    result = { method: "git", reason: result };
  }
  storage.receipt = { ...result, elapsedMs: Date.now() - start };
}
