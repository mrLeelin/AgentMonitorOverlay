import { lstat, mkdir, realpath, rename } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { git } from "../repository/git.js";
import { gitConfig, withinReviewPath } from "../repository/review-repository.js";

/** Only a registered checkout after the Editor has stopped. Keep the interrupted cache for diagnosis,
 * and do not silently accumulate a second full backup when the next import also fails. */
export async function isolateInterruptedLibrary(checkout: string, project: string, verifyIdle: () => void) {
  const location = join(project, "Library");
  const backup = join(dirname(checkout), "interrupted-library");
  const info = await lstat(location).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return;
  if (!info.isDirectory() || !withinReviewPath(checkout, project) || relative(location, await realpath(location)) ||
      !(await lstat(join(checkout, ".git"))).isFile() || (await git(checkout, [...gitConfig, "rev-parse", "--abbrev-ref", "HEAD"])).trim() !== "HEAD" ||
      (await git(checkout, [...gitConfig, "ls-files", "-z", "--", relative(checkout, location)])))
    throw new Error("验收缓存的归属或 Git 状态异常，已保留现场。");
  verifyIdle();
  // A pre-existing backup (including a junction) is never a destination for another run.
  try { await mkdir(backup); } catch {
    throw new Error("无法预留中断缓存目录。请在插件的工程与存储中检查现有备份和剩余空间。");
  }
  if (relative(backup, await realpath(backup)) || relative(location, await realpath(location))) throw new Error("缓存路径有变化，已停止恢复。");
  verifyIdle();
  await rename(location, join(backup, "Library"));
  return backup;
}
