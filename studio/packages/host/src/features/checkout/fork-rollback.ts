import { randomBytes } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { HostError } from "../../core/shared.js";
import { git } from "../repository/git.js";
import { checkoutFree } from "./occupancy.js";
import { removeWorktreeDirectory, verifyWorktreeStorage, type RefsWorktree } from "./refs-worktree.js";

const config = ["-c", "core.hooksPath=/dev/null", "-c", "core.longpaths=true"];
const changed = () => new HostError("conflict", "工作树已变化、被占用或有本地文件。");

async function directoryId(path: string) {
  const info = await lstat(path, { bigint: true });
  if (!info.isDirectory() || !info.ino || relative(path, await realpath(path))) throw changed();
  return `${info.dev}:${info.ino}`;
}

/** Only the checkout actually created by this attempt can be rolled back. A failed worktree add
 * does not establish ownership of a branch or of a directory that may have won a naming race. */
export async function captureFork(repo: string, checkout: string) {
  const [identity, common, admin] = await Promise.all([
    directoryId(checkout),
    git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).then(out => realpath(out.trim())),
    git(checkout, ["rev-parse", "--absolute-git-dir"]).then(out => realpath(out.trim())),
  ]);
  if (relative(dirname(admin), join(common, "worktrees"))) throw changed();
  return { identity, admin };
}

export async function rollbackFork(repo: string, directory: string, storage: RefsWorktree | undefined,
  owned: Awaited<ReturnType<typeof captureFork>> | undefined, commit: string, branch: string | null) {
  const checkout = join(storage?.directory ?? directory, "worktree");
  let location = checkout;
  const verify = async (path: string) => {
    if (!owned || await directoryId(path) !== owned.identity || relative(await realpath(directory), dirname(path))) throw changed();
    const [link, details, ref] = await Promise.all([
      readFile(join(owned.admin, "gitdir"), "utf8"),
      git(path, ["rev-parse", "--path-format=absolute", "--git-dir", "--show-toplevel", "--verify", "HEAD^{commit}"]),
      git(path, ["rev-parse", "--symbolic-full-name", "HEAD"]),
    ]);
    const [admin, root, head] = details.trim().split(/\r?\n/);
    if (!admin || !root || relative(owned.admin, admin) || relative(path, root) || head !== commit ||
        relative(join(path, ".git"), resolve(owned.admin, link.trim())) || ref.trim() !== (branch ? "refs/heads/" + branch : "HEAD") ||
        !checkoutFree(path, commit, path, !branch)) throw changed();
  };
  try {
    if (owned) {
      if (storage) await verifyWorktreeStorage(directory, storage);
      await verify(checkout);
      // git worktree remove can also discard ignored files. Move to a private sibling and recheck
      // before removing so a concurrent writer using the published path cannot lose a late file.
      const temporary = join(dirname(checkout), randomBytes(6).toString("hex"));
      await git(repo, [...config, "worktree", "move", "--", checkout, temporary], undefined, 180_000);
      location = temporary;
      await verify(temporary);
      await git(repo, [...config, "worktree", "remove", "--", temporary], undefined, 180_000);
      location = directory;
      if (branch) {
        const ref = "refs/heads/" + branch;
        const list = await git(repo, ["worktree", "list", "--porcelain", "-z"]);
        // A later checkout or new commit owns the branch. Never unconditionally delete it.
        if (!list.split("\0").includes("branch " + ref)) await git(repo, [...config, "update-ref", "--no-deref", "-d", ref, commit]);
      }
    }
    // Remove only empty containers and the verified ReFS junction, never their contents.
    await removeWorktreeDirectory(directory, storage);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (location === directory) {
      throw new HostError("conflict", `Git 已移除工作树，未能完成剩余清理，请核对目录 ${directory}${branch ? " 和分支 " + branch : ""}。 ${reason}`);
    }
    if (owned && location !== checkout && await directoryId(location).catch(() => null) === owned.identity &&
        await lstat(checkout).then(() => false, err => (err as NodeJS.ErrnoException).code === "ENOENT")) {
      await git(repo, [...config, "worktree", "move", "--", location, checkout], undefined, 180_000)
        .then(() => { location = checkout; }, () => undefined);
    }
    throw new HostError("conflict", `无法安全撤销工作树，已保留现场，请核对目录 ${location}${branch ? " 和分支 " + branch : ""}。 ${reason}`);
  }
}
