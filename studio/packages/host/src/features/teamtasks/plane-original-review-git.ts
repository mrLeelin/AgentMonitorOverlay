import { execFile, execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, realpathSync } from "node:fs";
import { chmod, mkdir, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import type { TaskWorktreeEvidence } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";

const conflict = (message: string) => new HostError("conflict", message);
const gitConfig = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
const run = promisify(execFile);
const gitEnv = (env?: NodeJS.ProcessEnv) => ({ ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", ...env });

async function removeScratch(dir: string): Promise<void> {
  if (process.platform === "win32") {
    // Git for Windows marks the new loose objects read-only. The shared clone borrows originals through alternates.
    const objects = join(dir, "merge.git", "objects");
    for (const entry of await readdir(objects, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || !/^[a-f0-9]{2}$/.test(entry.name)) continue;
      const bucket = join(objects, entry.name);
      for (const object of await readdir(bucket, { withFileTypes: true })) {
        if (object.isFile()) await chmod(join(bucket, object.name), 0o600);
      }
    }
  }
  await rm(dir, { force: true, recursive: true, maxRetries: 8, retryDelay: 200 });
}

export function reviewGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", [...gitConfig, ...args], {
    cwd, encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"], env: gitEnv(env),
  });
}

async function asyncGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await run("git", [...gitConfig, ...args], { cwd, encoding: "utf8", windowsHide: true, timeout: 60_000, maxBuffer: 32 * 1024 * 1024, env: gitEnv(env) });
  return stdout;
}

export function reviewRef(cwd: string, ref = "HEAD"): string | null {
  try { return reviewGit(cwd, ["rev-parse", "--verify", `${ref}^{commit}`]).trim(); } catch { return null; }
}

export function reviewBranch(cwd: string): string | null {
  try { return reviewGit(cwd, ["symbolic-ref", "--quiet", "HEAD"]).trim(); } catch { return null; }
}

function repository(cwd: string, flag: "--show-toplevel" | "--git-common-dir"): string {
  return realpathSync(reviewGit(cwd, ["rev-parse", "--path-format=absolute", flag]).trim());
}

export const reviewRoot = (cwd: string) => repository(cwd, "--show-toplevel");

export function withinReviewPath(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

export async function cloneReviewCandidate(project: string, dir: string, candidate: string): Promise<string> {
  const root = reviewRoot(project);
  const relativeProject = relative(root, await realpath(project));
  await mkdir(dir, { recursive: true });
  await asyncGit(dir, ["init", "--quiet"]);
  // Fetch copies the objects. The test checkout has its own index and refs and no configured remote.
  await asyncGit(dir, ["-c", "protocol.file.allow=always", "fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--", root, candidate]);
  await asyncGit(dir, ["switch", "--quiet", "--detach", candidate]);
  const cwd = await realpath(join(dir, relativeProject));
  if (!withinReviewPath(dir, cwd) || reviewRef(cwd) !== candidate) throw conflict("隔离目录没能切到指定的验收提交。");
  return cwd;
}

function paths(value: string): string[] { return value.split("\0").filter(Boolean); }

function commit(cwd: string, tree: string, parent: string, text: string): Promise<string> {
  return asyncGit(cwd, ["-c", "user.name=AMO Studio", "-c", "user.email=review@amo.invalid", "-c", "commit.gpgSign=false", "commit-tree", tree, "-p", parent, "-m", text]).then((value) => value.trim());
}

async function snapshotDelivery(root: string, worker: string, evidence: TaskWorktreeEvidence, target: string, scratch: string, indexName: string, assertEvidence: () => void): Promise<string> {
  if (!relative(root, worker) || relative(repository(root, "--git-common-dir"), repository(worker, "--git-common-dir"))) {
    throw conflict("交付没有来自这个项目的独立工作树，请退回并补交集成工作树。");
  }
  try { await asyncGit(root, ["merge-base", "--is-ancestor", evidence.baseCommit, target]); }
  catch { throw conflict("开发分支已改写历史，找不到开工基准。请确认目标分支后重新安排交付。"); }
  assertEvidence();
  // Copy the final filesystem through a private index. The worker's index and original checkout stay in use.
  const index = { GIT_INDEX_FILE: join(scratch, indexName) };
  const [edited, untracked] = await Promise.all([
    asyncGit(worker, ["diff", "--name-only", "--no-renames", "-z", "HEAD", "--"]),
    asyncGit(worker, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);
  const dirty = [...new Set([...paths(edited), ...paths(untracked)])];
  await asyncGit(worker, ["read-tree", "HEAD"], index);
  // An absent out-of-cone file is still part of HEAD. Only stage actual changes in the private index.
  if (dirty.length) {
    const file = join(scratch, "files");
    await writeFile(file, dirty.join("\0") + "\0");
    await asyncGit(worker, ["--literal-pathspecs", "add", "--sparse", "-A", `--pathspec-from-file=${file}`, "--pathspec-file-nul"], index);
  }
  const tree = (await asyncGit(worker, ["write-tree"], index)).trim();
  const frozenPaths = paths(await asyncGit(worker, ["diff", "--no-renames", "--name-only", "-z", evidence.baseCommit, tree, "--"])).sort();
  if (JSON.stringify(frozenPaths) !== JSON.stringify([...evidence.changedPaths ?? []].sort())) throw conflict("冻结文件与交付清单不一致，请退回后重新提交。");
  assertEvidence();
  return commit(worker, tree, evidence.baseCommit, "AMO Plane delivery snapshot");
}

async function mergeDelivery(sandbox: string, base: string, left: string, snapshot: string): Promise<string> {
  let merged: string;
  try {
    merged = (await asyncGit(sandbox, ["merge-tree", "--write-tree", `--merge-base=${base}`, left, snapshot])).split(/\r?\n/, 1)[0]!;
  } catch (error) {
    const details = error as { code?: number; stdout?: string; stderr?: string };
    if (details.code !== 1) throw conflict(`Git 无法准备验收版本。请检查 Git 版本与本地仓库后重试。${details.stderr?.slice(0, 500) ?? ""}`);
    const files = [...(details.stdout ?? "").matchAll(/^[0-7]+ [a-f0-9]+ [123]\t(.+)$/gm)].map((match) => match[1]!.trim());
    throw conflict(`工作树交付与目标版本合并时发生冲突${files.length ? `：${[...new Set(files)].slice(0, 12).join("、")}` : ""}。请退回修改，让 Bot 适配当前版本。`);
  }
  return merged;
}

export async function prepareReviewCommit(cwd: string, evidence: TaskWorktreeEvidence | readonly TaskWorktreeEvidence[], target: string, pin: string, assertEvidence: () => void): Promise<string> {
  const inputs = "cwd" in evidence ? [evidence] : evidence;
  if (!inputs.length) throw conflict("找不到可接入的工作树交付。");
  const root = repository(cwd, "--show-toplevel"), scratch = mkdtempSync(join(tmpdir(), "amo-plane-review-"));
  try {
    const sandbox = join(scratch, "merge.git");
    await asyncGit(scratch, ["clone", "--bare", "--shared", "--local", "--", root, sandbox]);
    let candidate = target, tree = (await asyncGit(sandbox, ["rev-parse", `${target}^{tree}`])).trim();
    for (const [i, row] of inputs.entries()) {
      const snapshot = await snapshotDelivery(root, repository(row.cwd, "--show-toplevel"), row, target, scratch, `index-${i}`, assertEvidence);
      const merged = await mergeDelivery(sandbox, row.baseCommit, candidate, snapshot);
      if (merged === tree) continue;
      // Every delivery has the approved base and the result must fast-forward from the target.
      candidate = await commit(sandbox, merged, target, "AMO Plane original project review");
      tree = merged;
    }
    assertEvidence();
    await asyncGit(root, ["-c", "protocol.file.allow=always", "fetch", "--no-tags", "--no-write-fetch-head", "--", sandbox, `${candidate}:${pin}`]);
    return candidate;
  } finally {
    void removeScratch(scratch).catch((error: Error) => {
      console.warn("Could not remove Plane review scratch repository:", error.message);
    });
  }
}

export function localReviewEdits(cwd: string, from: string, to: string, delivery: readonly string[] = []): string[] {
  const root = repository(cwd, "--show-toplevel");
  const delta = paths(reviewGit(root, ["diff", "--no-renames", "--name-only", "-z", from, to, "--"]));
  const staged = paths(reviewGit(root, ["diff", "--cached", "--no-renames", "--name-only", "-z", "--"]));
  const edited = paths(reviewGit(root, ["diff", "--no-renames", "--name-only", "-z", "--"]));
  const untracked = paths(reviewGit(root, ["ls-files", "--others", "--exclude-standard", "-z"]));
  // A changed leaf can replace an ignored directory, but listing its parent would also walk sibling Unity caches.
  const protectedPaths = [...new Set([...delta, ...delivery])];
  const literal = (file: string) => `:(top,literal${process.platform === "win32" ? ",icase" : ""})${file}`;
  const ignored = protectedPaths.flatMap((file) => {
    const segments = file.split("/");
    let blocker: string | undefined;
    for (let i = 1; i < segments.length; i++) {
      const parent = segments.slice(0, i).join("/");
      const stat = lstatSync(join(root, parent), { throwIfNoEntry: false });
      if (!stat) break;
      if (!stat.isDirectory()) { blocker = parent; break; }
    }
    return paths(reviewGit(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", literal(file), ...(blocker ? [literal(blocker)] : [])]));
  });
  const normalize = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  const overlaps = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  const normalized = protectedPaths.map(normalize);
  const changes = [...new Set([...staged, ...edited, ...untracked, ...ignored])];
  const collisions = changes.filter((name) => normalized.some((file) => overlaps(file, normalize(name))));
  const hidden = paths(reviewGit(root, ["ls-files", "-v", "-z"])).filter((entry) => /^[Sa-z] /.test(entry)).map((entry) => entry.slice(2))
    .filter((name) => normalized.some((file) => overlaps(file, normalize(name))));
  if (hidden.length) throw conflict(`Git 忽略了交付文件的本地状态：${hidden.slice(0, 12).join("、")}。请取消跳过工作区或假定不变，再试一次。`);
  if (collisions.length) throw conflict(`本地编辑和验收版本改动重叠：${collisions.slice(0, 12).join("、")}。请先保存这些改动，再试一次。`);
  return changes;
}

export function switchReview(cwd: string, branch: string, expectedHead: string, destination: string, delivery: readonly string[] = []): string[] {
  if (reviewRef(cwd) !== expectedHead || reviewRef(cwd, `refs/heads/${branch}`) !== destination) throw conflict("分支或当前版本已变化，请刷新后继续。");
  const changes = localReviewEdits(cwd, expectedHead, destination, delivery);
  try { reviewGit(cwd, ["switch", "--no-overwrite-ignore", "--", branch]); }
  catch { throw conflict("Git 无法切换分支。请检查当前是否正在合并、分支是否在其他工作树打开，或工作文件是否被占用。"); }
  if (reviewBranch(cwd) !== `refs/heads/${branch}` || reviewRef(cwd) !== destination) throw conflict("切换时目标已变化。请核对当前工程分支和文件，再继续验收。");
  return changes;
}

export function integrateReview(cwd: string, branch: string, target: string, candidate: string, review: string | undefined, delivery: readonly string[] = []): void {
  const ref = `refs/heads/${branch}`, head = reviewRef(cwd), checkout = reviewBranch(cwd);
  if (reviewRef(cwd, ref) !== target || (checkout !== ref && (!review || checkout !== `refs/heads/${review}`)) ||
      head !== (checkout === ref ? target : candidate)) throw conflict("当前工程或开发分支已变化，请按最新版本复测。");
  for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"]) {
    const path = reviewGit(cwd, ["rev-parse", "--path-format=absolute", "--git-path", marker]).trim();
    if (existsSync(path)) throw conflict("当前工程有尚未完成的 Git 操作，请处理后再接入。");
  }
  localReviewEdits(cwd, target, candidate, delivery);
  if (target !== candidate) {
    try {
      if (checkout === ref) {
        // Native fast-forward updates worktree and index together and refuses overwritten files.
        reviewGit(cwd, ["merge", "--ff-only", "--no-edit", "--no-autostash", "--no-overwrite-ignore", candidate]);
      } else {
        const worktrees = paths(reviewGit(cwd, ["worktree", "list", "--porcelain", "-z"]));
        if (worktrees.includes(`branch ${ref}`)) throw conflict("开发分支正在另一个工作树使用，请关闭该工作树后再接入。");
        reviewGit(cwd, ["update-ref", ref, candidate, target]);
      }
    } catch (error) {
      if (error instanceof HostError) throw error;
      throw conflict("Git 未能快进开发分支。请检查本地改动和分支指向，再重试。");
    }
  }
  if (reviewRef(cwd, ref) !== candidate) throw conflict("开发分支在接入期间发生变化，请核对现场后重试。");
  if (checkout !== ref) switchReview(cwd, branch, candidate, candidate);
}
