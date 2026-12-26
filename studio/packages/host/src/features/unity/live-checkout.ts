import { lstat, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import { git } from "../repository/git.js";
import { gitConfig, withinReviewPath } from "../repository/review-repository.js";
import { eligibleChanges } from "./resident-transition.js";

const invoke = (checkout: string, ...args: string[]) => git(checkout, [...gitConfig, ...args], 4 * 1024 * 1024, 30_000);
const safeCommit = (id: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id);
const paths = (text: string) => text.split("\0").filter(Boolean);
const pathKey = (path: string) => path.replaceAll("\\", "/");

async function ordinary(root: string, file: string) {
  const path = join(root, file);
  if (!withinReviewPath(root, path) || relative(path, await realpath(path))) return false;
  const info = await lstat(path);
  return info.isFile() && info.nlink === 1 && info.size <= 4 * 1024 * 1024;
}

/** Unity can rewrite a CRLF checkout back to exactly the LF bytes in the commit. Never refresh the index in a live tree. */
async function exactBlob(root: string, commit: string, name: string) {
  if (!await ordinary(root, name)) return false;
  const record = await invoke(root, "ls-tree", "-z", commit, "--", name);
  const id = /^100644 blob ([0-9a-f]+)\t/.exec(record)?.[1];
  return !!id && id === (await invoke(root, "hash-object", "--no-filters", "--", name)).trim();
}

/** Read-only verification while the exclusive, plugin-owned Editor is open. */
export async function checkLiveTree(checkout: string, cwd: string, commit: string) {
  if (!safeCommit(commit) || !withinReviewPath(checkout, cwd) || relative(checkout, await realpath(checkout)) ||
      relative(cwd, await realpath(cwd)) || !(await lstat(join(checkout, ".git"))).isFile() ||
      (await invoke(checkout, "rev-parse", "--abbrev-ref", "HEAD")).trim() !== "HEAD" ||
      (await invoke(checkout, "rev-parse", "HEAD")).trim() !== commit) throw new Error("常驻验收树的路径或提交已改变。");
  const inputs = paths(await invoke(checkout, "status", "--porcelain=v1", "-z", "--no-renames", "--ignore-submodules=none", "--ignored=matching", "--untracked-files=normal"));
  const allowed = ["Library", "Temp", "Logs", "obj", "UserSettings"].map(name => pathKey(relative(checkout, join(cwd, name))) + "/");
  let compared = 0;
  for (const row of inputs) {
    const name = row.slice(3);
    if (/^(?:!!|\?\?) /.test(row) && allowed.some(prefix => name.startsWith(prefix))) {
      if (relative(join(checkout, name), await realpath(join(checkout, name)))) throw new Error("后台缓存目录存在重定向。");
      continue;
    }
    if (row.startsWith(" M ") && ++compared <= 32 && await exactBlob(checkout, commit, name)) continue;
    throw new Error("常驻验收树存在额外改动，不能复用：" + name.slice(0, 240));
  }
}

/** No additions, deletes, mode changes, links, settings or package changes can pass this transition. */
export async function liveChanges(checkout: string, cwd: string, from: string, to: string) {
  if (!safeCommit(from) || !safeCommit(to) || from === to || !withinReviewPath(checkout, cwd)) return;
  const prefix = cwd === checkout ? "" : pathKey(relative(checkout, cwd)) + "/";
  const rows = paths(await invoke(checkout, "diff", "--raw", "--no-abbrev", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", from, to));
  if (!rows.length || rows.length > 16 || rows.length % 2) return;
  const names: string[] = [];
  for (let i = 0; i < rows.length; i += 2) {
    const entry = /^:100644 100644 ([0-9a-f]+) ([0-9a-f]+) M$/.exec(rows[i]!);
    const file = rows[i + 1]!;
    if (!entry || !file.startsWith(prefix) || !eligibleChanges([file.slice(prefix.length)]) || !await ordinary(checkout, file) ||
        !await ordinary(checkout, file + ".meta")) return;
    const size = Number(await invoke(checkout, "cat-file", "-s", entry[2]!));
    if (!size || size > 4 * 1024 * 1024) return;
    const filter = paths(await invoke(checkout, "check-attr", "-z", "filter", "working-tree-encoding", "--", file));
    if (filter.length !== 6 || filter[2] !== "unspecified" || filter[5] !== "unspecified") return;
    names.push(file.slice(prefix.length));
  }
  return eligibleChanges(names) ? names : undefined;
}

/** Caller has suspended asset imports, verified ownership and pinned HEAD. A partial write requires closing the Editor. */
export async function syncLiveTree(checkout: string, cwd: string, from: string, to: string, assets: readonly string[]) {
  await checkLiveTree(checkout, cwd, from);
  const confirmed = await liveChanges(checkout, cwd, from, to);
  if (!confirmed || confirmed.length !== assets.length || confirmed.some((name, i) => name !== assets[i]))
    throw new Error("常驻验收树的变更清单已失效。");
  const files = confirmed.map(name => pathKey(relative(checkout, join(cwd, name))));
  await invoke(checkout, "restore", "--source=" + to, "--staged", "--worktree", "--", ...files);
  if ((await invoke(checkout, "write-tree")).trim() !== (await invoke(checkout, "rev-parse", to + "^{tree}")).trim() ||
      (await invoke(checkout, "rev-parse", "--abbrev-ref", "HEAD")).trim() !== "HEAD") throw new Error("同步后的索引与冻结版本不一致。");
  await invoke(checkout, "update-ref", "--no-deref", "HEAD", to, from);
  await checkLiveTree(checkout, cwd, to);
}
