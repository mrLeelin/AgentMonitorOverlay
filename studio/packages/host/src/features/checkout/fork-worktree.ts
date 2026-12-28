import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { HostError } from "../../core/shared.js";
import { git, GitError, resolveCommit } from "../repository/git.js";
import { isObjectId, type ResolvedWorktreeSettings, type SessionForkOptions } from "@amo-studio/protocol";
import { previewSparsePaths, setSparsePaths } from "./sparse.js";
import { expandWorktreeLocation, normalizeBranchPrefix } from "./settings.js";
import { prepareWorktreeDirectory, refsWorktreeStorage } from "./refs-worktree.js";
import { captureFork, rollbackFork } from "./fork-rollback.js";
import { tryUnityClone, unityCacheRoot, unityProjects } from "./unity-worktree.js";

export interface ForkWorktreeCreateOptions {
  /** 解析后的工作树策略；省略时保持原有默认行为（项目同级目录 + 分离 HEAD）。 */
  settings?: ResolvedWorktreeSettings;
  /** 第一条消息或任务标题，用于自动生成分支名。 */
  promptHint?: string;
  /** An explicit choice wins. Otherwise forks inherit the project override, if any. */
  checkout?: { kind: "sparse"; referencedPaths: string[] } | { kind: "full" };
}

export async function forkGitOptions(cwd: string): Promise<SessionForkOptions["git"]> {
  const inside = await git(cwd, ["rev-parse", "--is-inside-work-tree"]).catch((err: unknown) => {
    if (err instanceof GitError && (err.kind === "failed" || err.kind === "missing")) return "";
    throw err;
  });
  if (inside.trim() !== "true") return null;
  const [branch, head, branches] = await Promise.all([
    git(cwd, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => ""),
    git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"]).catch(() => ""),
    git(cwd, ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads/"]),
  ]);
  return { branch: branch.trim().replace(/^refs\/heads\//, "") || null, head: head.trim() || null, branches: branches.trim().split(/\r?\n/).filter(Boolean) };
}

export async function resolveLocalBranch(cwd: string, branch: string): Promise<string> {
  // show-ref verifies a literal ref, even when the supplied name looks like a revision expression.
  const commit = await git(cwd, ["show-ref", "--verify", "--hash", `refs/heads/${branch}`]).then((ref) => ref.trim()).catch(() => "");
  if (!isObjectId(commit)) throw new HostError("conflict", "所选本地分支已不存在，请重新选择。");
  return commit;
}

export async function resolveProjectBranch(cwd: string, branch: string): Promise<string> {
  const commit = await resolveLocalBranch(cwd, branch);
  const prefix = (await git(cwd, ["rev-parse", "--show-prefix"])).trimEnd().replace(/\/$/, "");
  if (prefix && await git(cwd, ["cat-file", "-t", `${commit}:${prefix}`]).then((type) => type.trim()).catch(() => "") !== "tree") {
    throw new HostError("conflict", "所选分支没有当前项目的子目录，请选另一个分支。");
  }
  return commit;
}

export async function switchProjectBranch(cwd: string, branch: string): Promise<void> {
  const current = (await git(cwd, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => "")).trim();
  if (current === `refs/heads/${branch}`) return;
  try {
    await git(cwd, ["switch", "--no-guess", "--no-overwrite-ignore", "--", branch], undefined, 180_000);
  } catch (error) {
    throw new HostError("conflict", `无法把项目原目录切换到「${branch}」。${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Build a Git-safe branch slug from the user's first message / task title. */
export function slugFromPrompt(promptHint?: string): string {
  const firstLine = (promptHint ?? "").split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
  const cleaned = firstLine.replace(/https?:\/\/\S+/gi, " ").replace(/`[^`]*`/g, " ");
  const asciiWords = (cleaned.match(/[a-zA-Z0-9]+/g) ?? []).map((w) => w.toLowerCase()).filter(Boolean);
  if (asciiWords.length >= 2) {
    const joined = asciiWords.slice(0, 6).join("-").slice(0, 36).replace(/-+$/g, "");
    if (joined.length >= 3) return joined;
  }
  const suffix = randomBytes(3).toString("hex");
  if (asciiWords.length === 1 && asciiWords[0]!.length >= 2) {
    return `${asciiWords[0]!.slice(0, 24)}-${suffix}`;
  }
  return `task-${suffix}`;
}

export function buildWorktreeBranchName(settings: Pick<ResolvedWorktreeSettings, "branchNaming" | "branchPrefix">, promptHint: string | undefined, existingBranches: readonly string[]): string | null {
  if (settings.branchNaming === "detached") return null;
  const slug = slugFromPrompt(promptHint);
  let prefix = "";
  if (settings.branchNaming === "prefix" && settings.branchPrefix.trim()) {
    try { prefix = normalizeBranchPrefix(settings.branchPrefix); }
    catch { prefix = ""; }
  }
  const base = prefix ? `${prefix}/${slug}` : slug;
  const taken = new Set(existingBranches);
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${randomBytes(3).toString("hex")}`;
}

async function resolveRemoteStartCommit(cwd: string, targetBranch: string): Promise<string | null> {
  let remoteRef = await git(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", `${targetBranch}@{upstream}`]).then((out) => out.trim()).catch(() => "");
  if (!remoteRef) {
    const originExists = await git(cwd, ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${targetBranch}`]).then(() => true, () => false);
    if (originExists) remoteRef = `origin/${targetBranch}`;
  }
  if (!remoteRef || !remoteRef.includes("/")) return null;
  const slash = remoteRef.indexOf("/");
  const remoteName = remoteRef.slice(0, slash);
  const remoteBranch = remoteRef.slice(slash + 1);
  // Best-effort lightweight fetch; offline or auth errors safely fall back to the local tracking ref.
  await git(cwd, ["fetch", "--no-tags", "--", remoteName, remoteBranch], undefined, 8_000).catch(() => undefined);
  const resolved = await git(cwd, ["rev-parse", "--verify", `refs/remotes/${remoteRef}^{commit}`]).then((out) => out.trim()).catch(() => "");
  return resolved && isObjectId(resolved) ? resolved : null;
}

async function worktreeCommit(cwd: string, branch: string | undefined, pinnedCommit?: string, startFromRemote = false): Promise<{ commit: string; existingBranches: string[] }> {
  const options = await forkGitOptions(cwd);
  const existingBranches = options?.branches ?? [];
  if (pinnedCommit !== undefined) {
    if (!isObjectId(pinnedCommit)) throw new HostError("bad_request", "工作树基准必须是完整的 Git 提交编号。");
    const resolved = await resolveCommit(cwd, pinnedCommit).catch((err: unknown) => {
      if (err instanceof GitError && err.kind === "failed") return null;
      throw err;
    });
    if (resolved !== pinnedCommit) throw new HostError("conflict", "工作树的基准提交已不可用。");
    return { commit: pinnedCommit, existingBranches };
  }
  if (!options?.head) throw new HostError("conflict", "这个目录没有可用于新建工作树的 Git 提交。");
  if (branch !== undefined && !existingBranches.includes(branch)) throw new HostError("conflict", "所选本地分支已不存在，请重新选择。");
  const targetBranch = branch ?? options.branch ?? undefined;
  if (startFromRemote && targetBranch) {
    const remoteCommit = await resolveRemoteStartCommit(cwd, targetBranch);
    if (remoteCommit) return { commit: remoteCommit, existingBranches };
  }
  const commit = branch === undefined ? options.head : await git(cwd, ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]);
  return { commit: commit.trim(), existingBranches };
}

/** An approved baseline must stay fixed even if the project moves to a new commit. */
export async function createForkWorktree(cwd: string, projectDir: string, branch: string | undefined, pinnedCommit?: string, createOptions?: ForkWorktreeCreateOptions) {
  const settings = createOptions?.settings;
  const { commit, existingBranches } = await worktreeCommit(cwd, branch, pinnedCommit, settings?.startFromRemote ?? false);
  const [sourceRoot, projectRoot] = await Promise.all([
    git(cwd, ["rev-parse", "--show-toplevel"]),
    git(projectDir, ["rev-parse", "--show-toplevel"]),
  ]);
  const root = projectRoot.trim();
  const within = relative(await realpath(sourceRoot.trim()), await realpath(cwd));
  if (!isWithin(within)) throw new HostError("conflict", "会话目录不在 Git 工作树下。");
  const checkout = createOptions?.checkout ?? (settings?.checkoutMode === "sparse" ? { kind: "sparse", referencedPaths: [] } as const :
    settings?.checkoutMode === "full" ? { kind: "full" } as const : undefined);
  const sparse = checkout?.kind === "sparse";
  if (sparse && within && (await git(root, ["cat-file", "-t", `${commit}:${within.split(sep).join("/")}`]).catch(() => "")).trim() !== "tree") {
    throw new HostError("conflict", pinnedCommit === undefined ? "所选分支没有当前项目的子目录，请选另一个分支。" : "基准提交没有当前项目的子目录。");
  }
  const paths: string[] = [];
  const includeGitmodules = !!settings && settings.submodules !== "none";
  if (checkout?.kind === "sparse") {
    for (const ref of checkout.referencedPaths) {
      const child = relative(cwd, resolve(cwd, ref));
      if (!child || !isWithin(child) || /[:\x00-\x1f]/.test(child)) continue;
      const parts = child.split(sep);
      if (parts.some((part) => part.toLowerCase() === ".git")) continue;
      paths.push(parts.join("/"));
    }
    // Reject an invalid or over-budget scope before exposing a new directory or creating a branch.
    const preview = await previewSparsePaths(root, within, paths, includeGitmodules, settings?.sparsePolicy, commit);
    if (preview.blocked) throw new HostError("bad_request", preview.blocked);
  }

  const customBase = settings?.location ? expandWorktreeLocation(settings.location) : "";
  const projects = sparse ? [] : await unityProjects(root, projectDir, commit);
  let parentDir = dirname(root);
  if (customBase) {
    await mkdir(customBase, { recursive: true });
    parentDir = await realpath(customBase);
  }
  // Keep the checkout beside the project by default, or inside the configured custom location.
  const prefix = join(parentDir, `${basename(root)}-amo-`);
  const dir = projects.length && !customBase ? `${prefix}checkout-${randomUUID()}` : await mkdtemp(prefix);
  const cache = projects.length === 1 && !customBase ? await unityCacheRoot(root) : undefined;
  const storage = projects.length && !customBase ? await refsWorktreeStorage(dir, cache) : undefined;
  const worktree = join(storage?.directory ?? dir, "worktree");
  const target = join(dir, "worktree", within);
  const createdBranch = settings ? buildWorktreeBranchName(settings, createOptions?.promptHint, existingBranches) : null;
  let owned: Awaited<ReturnType<typeof captureFork>> | undefined;
  const remove = () => rollbackFork(root, dir, storage, owned, commit, createdBranch);
  try {
    await prepareWorktreeDirectory(dir, storage);
    const cloned = !!(storage && cache && await tryUnityClone(sourceRoot.trim(), worktree, commit, projects, cache));
    if (cloned) {
      if (createdBranch) await git(worktree, ["checkout", "-b", createdBranch, commit], undefined, 60_000);
    } else {
      await git(cwd, ["worktree", "add", ...(sparse ? ["--no-checkout"] : []), ...(createdBranch ? ["-b", createdBranch] : ["--detach"]), "--", worktree, commit], undefined, 180_000);
    }
    owned = await captureFork(root, worktree);
    if (checkout?.kind === "sparse") {
      await setSparsePaths(worktree, within, paths, includeGitmodules, settings?.sparsePolicy, true);
      // A tracked project subdirectory with no included files still needs to exist as the session cwd.
      await mkdir(target, { recursive: true });
    } else if (checkout?.kind === "full" && (await git(worktree, ["config", "--bool", "--default", "false", "--get", "core.sparseCheckout"])).trim() === "true") {
      // Git inherits the source tree's sparse configuration on worktree add.
      await git(worktree, ["sparse-checkout", "disable"], undefined, 180_000);
    }
    if (settings && settings.submodules !== "none" && existsSync(join(worktree, ".gitmodules"))) {
      const args = ["submodule", "update", "--init", ...(settings.submodules === "recursive" ? ["--recursive"] : [])];
      if (sparse) {
        const included = await includedSubmodules(worktree);
        if (included.length) await git(worktree, [...args, "--", ...included], undefined, 300_000);
      } else {
        await git(worktree, args, undefined, 300_000);
      }
    }
    const resolved = await realpath(target).catch(() => null);
    if (!resolved || !isWithin(relative(await realpath(worktree), resolved)) || !(await stat(resolved)).isDirectory()) {
      throw new HostError("conflict", pinnedCommit === undefined ? "所选分支没有当前项目的子目录，请选另一个分支。" : "基准提交没有当前项目的子目录。");
    }
    const sparseState = sparse ? { paths: [...new Set(paths)].sort(), policy: settings?.sparsePolicy, includeGitmodules } : undefined;
    return { cwd: target, checkout: worktree, directory: dir, storage, branch: createdBranch, ...(sparseState ? { sparse: true as const, sparseState } : {}), remove };
  } catch (err) {
    try { await remove(); }
    catch (cleanup) {
      throw new HostError("conflict", `${err instanceof Error ? err.message : err} ${cleanup instanceof Error ? cleanup.message : cleanup}`);
    }
    throw err;
  }
}

const isWithin = (path: string) => !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);

async function includedSubmodules(worktree: string): Promise<string[]> {
  // Query only the declared paths, so an index with hundreds of thousands of files stays cheap.
  const config = await git(worktree, ["config", "--null", "--file", ".gitmodules", "--list"]);
  const candidates = new Set(config.split("\0").flatMap((field) => {
    const match = /^submodule\..+\.path\n([\s\S]+)$/.exec(field);
    return match && !isAbsolute(match[1]!) && match[1]!.split("/").every((part) => part && part !== "." && part !== "..") ? [match[1]!] : [];
  }));
  if (!candidates.size) return [];
  const entries = await git(worktree, ["ls-files", "-zt", "--stage", "--", ...candidates]);
  return entries.split("\0").flatMap((entry) => {
    const match = /^H 160000 [\da-f]+ 0\t([\s\S]+)$/.exec(entry);
    return match && candidates.has(match[1]!) ? [match[1]!] : [];
  });
}
