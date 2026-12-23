import { execFileSync } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import { mkdir, realpath, rmdir } from "node:fs/promises";
import { closeSync, copyFileSync, existsSync, lstatSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, readSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { isCommon, isManagedBy, isObjectId, retainsDelivery, type Id, type Session, type StudioWorktreeKind, type Task, type TaskResult, type TaskWorktreeEvidence, type TaskWorktreeIntegrations, type TaskWorktreeTarget, type WorktreeIntegrationInput, type WorktreeIntegrationReceipt, type WorktreeIntegrationReviewInput } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { newId, type Store } from "../../store/store.js";
import type { WorkOrder } from "../../store/work-order.js";
import { assertPlaneManagedBase, planeManagedMemberVersion, planeManagedScope, usesPlaneLeadTree, usesPlaneSharedTree, usesPlaneSharedUnity, type PlaneManagedScope } from "../../store/plane-bot.js";
import { enableLeadTree, keepLeadInProject, keepStartedInPlace, keptInPlace, leadHomeInPlace, leadPolicyRoot, leadTreeRoot, setLeadHomeInPlace, underIncludingArchived, usesLeadTree } from "../../store/lead-tree.js";
import { git } from "../gitreview/git.js";
import { prepareWorktreeDirectory, refsWorktreeStorage, type RefsWorktree } from "../sessions/refs-worktree.js";
import { finishUnityClone, tryUnityClone, unityCacheRoot, unityProjects } from "../sessions/unity-worktree.js";
import { rememberDirectWorktree, sessionUsesWorktree } from "../worktrees/registry.js";
import { unityEditorPresent } from "../worktrees/occupancy.js";
export { unityEditorPresent } from "../worktrees/occupancy.js";
import { guardSparsePaths } from "../worktrees/sparse-unity.js";
import { setSparsePaths } from "../worktrees/sparse.js";

const KEY = "taskplans.worktree:";
const now = () => new Date().toISOString();
type PlaneReclamation = { resultId: Id; head: string; removed?: true };
type WorktreeSpec = { id: Id; workspaceId: Id; baseCommit: string; branch?: string; sparsePaths?: string[]; prerequisites: Id[]; target?: TaskWorktreeTarget; storage?: RefsWorktree; ready?: true; receipts: WorktreeIntegrationReceipt[]; reclamation?: PlaneReclamation; manualRemovalHead?: string };
export type ManagedCheckout = { key: Id; taskId: Id; workspaceId: Id; id: Id; cwd: string; storage?: RefsWorktree; kind: StudioWorktreeKind; ready: boolean; busy: boolean };

export function normalizeSparsePaths(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 100) throw new HostError("bad_request", "请填写 1 至 100 个项目内的文件或目录。");
  return [...new Set(value.map((value) => {
    if (typeof value !== "string") throw new HostError("bad_request", "检出路径必须是项目内的文件或目录。");
    const path = value.replaceAll("\\", "/").replace(/\/$/, "");
    if (!path || path.length > 400 || /[:\u0000-\u001f]/.test(path) || path.split("/").some((part) => !part || /^\.{1,2}$|^\.git$/i.test(part) || /[ .]$/.test(part))) {
      throw new HostError("bad_request", "检出路径须是项目相对路径，不能包含上级目录或 Git 元数据。");
    }
    return path;
  }))].sort();
}


function localGit(cwd: string, ...args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 5000, maxBuffer: 32_768, windowsHide: true, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } }).trim();
  } catch {
    return null;
  }
}
const ancestor = (cwd: string, commit: string, head = "HEAD") => localGit(cwd, "merge-base", "--is-ancestor", commit, head) !== null;
function samePath(a: string, b: string): boolean {
  if (!a || !b) return false;
  try { return relative(realpathSync(a), realpathSync(b)) === ""; } catch { return false; }
}

function withinPath(root: string, path: string): boolean {
  const child = relative(root, path);
  return !isAbsolute(child) && child !== ".." && !child.startsWith(".." + sep);
}

function missingPath(path: string): boolean {
  try { lstatSync(path); return false; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return true; throw error; }
}


const reclaimedRef = (spec: WorktreeSpec, head: string) => `refs/amo/reclaimed-worktrees/${spec.id}/${head}`;

export function readyToRemove(checkout: string, head: string, detached = true): boolean {
  const admin = localGit(checkout, "rev-parse", "--absolute-git-dir");
  if (!admin || ["index.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_START", "rebase-merge", "rebase-apply", "sequencer"]
    .some((name) => !missingPath(join(admin, name)))) return false;
  const status = localGit(checkout, "status", "--porcelain=v2", "--branch", "--untracked-files=normal", "--ignored=matching", "--ignore-submodules=none")?.split(/\r?\n/);
  return !!status?.length && (!detached || status.includes("# branch.head (detached)")) && status.every((line) => line.startsWith("# ")) &&
    !changedHidden(checkout, indexEntries(checkout), head).length;
}

function gitSnapshot(cwd: string, ...args: string[]): Buffer {
  try {
    return execFileSync("git", args, { cwd, timeout: 15000, maxBuffer: 64 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    throw new HostError("conflict", "无法读取这份 Plane 交付的 Git 差异，请检查实际工作树。");
  }
}

/**
 * Hashes `git diff <args>` without holding it in memory (2026-12-02): a large binary asset in a shared tree would pass any
 * fixed output buffer. Git writes the same bytes to the file as to stdout, so digests recorded before stay comparable.
 */
function hashDiff(digest: Hash, cwd: string, ...args: string[]): number {
  const dir = mkdtempSync(join(tmpdir(), "amo-tree-diff-")), file = join(dir, "diff");
  try {
    try {
      execFileSync("git", ["diff", `--output=${file}`, ...args], { cwd, timeout: 120_000, windowsHide: true, stdio: ["ignore", "ignore", "ignore"] });
    } catch {
      throw new HostError("conflict", "无法读取这份交付的 Git 差异，请检查实际工作树。");
    }
    return hashFile(digest, file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Returns the number of bytes hashed. */
function hashFile(digest: Hash, path: string): number {
  const fd = openSync(path, "r"), chunk = Buffer.allocUnsafe(1 << 20);
  let total = 0;
  try {
    for (let read = readSync(fd, chunk, 0, chunk.length, null); read > 0; read = readSync(fd, chunk, 0, chunk.length, null)) {
      digest.update(chunk.subarray(0, read));
      total += read;
    }
  } finally {
    closeSync(fd);
  }
  return total;
}

/**
 * Untracked entries by content, read in pieces (an asset can be larger than one buffer). Files and symbolic links hash as
 * they did before 2026-12-02; Git lists an untracked nested repository as one directory entry, hashed as a repository.
 */
function hashUntracked(digest: Hash, root: string, files: string[], depth = 0): void {
  for (const file of [...files].sort()) {
    const path = join(root, file), stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      const bytes = Buffer.from(readlinkSync(path));
      digest.update(JSON.stringify([file, stat.mode, bytes.length])).update(bytes);
      continue;
    }
    if (stat.isDirectory()) {
      digest.update(JSON.stringify([file, "repository"]));
      hashRepository(digest, path, depth + 1);
      continue;
    }
    digest.update(JSON.stringify([file, stat.mode, stat.size]));
    hashFile(digest, path);
  }
}

const listPaths = (bytes: Buffer) => bytes.toString("utf8").split("\0").filter(Boolean);

type IndexEntry = { tag: string; mode: string; object: string; stage: string; path: string };

/** The index with each entry's tag (`git ls-files -v -s`): lowercase is assume-unchanged, S is skip-worktree. */
function indexEntries(root: string): IndexEntry[] {
  return listPaths(gitSnapshot(root, "ls-files", "-v", "-s", "-z")).map((entry) => {
    const tab = entry.indexOf("\t"), [tag = "", mode = "", object = "", stage = ""] = entry.slice(0, tab).split(" ");
    return { tag, mode, object, stage, path: entry.slice(tab + 1) };
  });
}

/**
 * Tracked files whose index entry hides their changes from diff and status (assume-unchanged, skip-worktree): a frozen tree
 * pins their content on disk directly (2026-12-02), without touching the person's index.
 */
function hashHidden(digest: Hash, root: string, entries: IndexEntry[]): void {
  const hidden = [...new Set(entries.filter((entry) => entry.mode !== "160000" && (entry.tag === "S" || /^[a-z]$/.test(entry.tag))).map((entry) => entry.path))].sort();
  for (const file of hidden) {
    const path = join(root, file);
    let stat;
    try { stat = lstatSync(path); } catch { digest.update(JSON.stringify([file, null])); continue; }
    if (stat.isSymbolicLink()) {
      const bytes = Buffer.from(readlinkSync(path));
      digest.update(JSON.stringify([file, "hidden", stat.mode, bytes.length])).update(bytes);
    } else if (stat.isFile()) {
      digest.update(JSON.stringify([file, "hidden", stat.mode, stat.size]));
      hashFile(digest, path);
    } else {
      digest.update(JSON.stringify([file, "hidden", stat.mode]));
    }
  }
}

const lfsPointer = Buffer.from("version https://git-lfs.github.com/spec/v1");

/**
 * An unresolved conflict's versions (index stages 1 to 3, 2026-12-02): diff shows only that the path is unmerged, so a
 * frozen tree pins which versions are in conflict.
 */
function hashUnmerged(digest: Hash, entries: IndexEntry[]): void {
  digest.update(JSON.stringify(["unmerged", entries.filter((entry) => entry.stage !== "0").map((entry) => [entry.path, entry.mode, entry.stage, entry.object])]));
}

/**
 * Files in a folder Git does not look into, as `ls-files --others` would list them: files and links, and a repository
 * inside as one `dir/` entry. Paths use `/`.
 */
function plainFiles(dir: string, prefix = ""): string[] {
  let names;
  try { names = readdirSync(join(dir, prefix), { withFileTypes: true }); } catch { return []; }
  return names.flatMap((entry) => {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (!entry.isDirectory()) return [path];
    return existsSync(join(dir, path, ".git")) ? [`${path}/`] : plainFiles(dir, path);
  });
}

/**
 * Tracked Git LFS files as they are on disk (2026-12-02): an asset and its pointer clean to the same blob, so diff and status
 * do not tell a texture from the pointer a checkout that skipped the download leaves. A frozen tree pins which of the two
 * each one is, and its size; the content itself is pinned by the pointer Git compares. Reads only each file's first bytes.
 */
function hashLfs(digest: Hash, root: string, omit: (path: string) => boolean = () => false): void {
  const files = [...new Set(listPaths(gitSnapshot(root, "ls-files", "-z", "--", ":(attr:filter=lfs)")))].filter(file => !omit(file)).sort();
  if (!files.length) return;
  digest.update("\0lfs\0");
  const head = Buffer.alloc(lfsPointer.length);
  for (const file of files) {
    const path = join(root, file);
    let stat;
    try { stat = lstatSync(path); } catch { digest.update(JSON.stringify([file, null])); continue; }
    if (!stat.isFile()) { digest.update(JSON.stringify([file, stat.mode])); continue; }
    const fd = openSync(path, "r");
    let read: number;
    try { read = readSync(fd, head, 0, head.length, 0); } finally { closeSync(fd); }
    digest.update(JSON.stringify([file, stat.size, read === head.length && head.equals(lfsPointer)]));
  }
}

/**
 * Every submodule of a frozen tree (2026-12-02): the commit its index records, and each checked-out one's own state, clean
 * or not. The parent's diff and status record only a submodule's commit and that it is dirty, and repository settings
 * (`.gitmodules` ignore, diff.ignoreSubmodules) can hide even that. Returns the submodules that hold a change of their own.
 */
function hashSubmodules(digest: Hash, root: string, entries: IndexEntry[], depth: number): string[] {
  const gitlinks = entries.filter((entry) => entry.mode === "160000");
  digest.update(JSON.stringify(["gitlinks", gitlinks.map((entry) => [entry.path, entry.stage, entry.object])]));
  const changed: string[] = [];
  for (const path of [...new Set(gitlinks.map((entry) => entry.path))].sort()) {
    const inner = join(root, path);
    if (!existsSync(join(inner, ".git"))) {
      // Not checked out: only the commit recorded above, unless files were put in its folder (Git does not see them).
      const files = plainFiles(inner);
      if (files.length) {
        digest.update(`\0unchecked\0${path}\0`);
        hashUntracked(digest, inner, files, depth);
        changed.push(path);
      }
      continue;
    }
    digest.update(`\0submodule\0${path}\0`);
    // A checkout moved to another commit than its index records is a change, even where the index hides the gitlink.
    const recorded = gitlinks.find((entry) => entry.path === path && entry.stage === "0")?.object;
    if (hashRepository(digest, inner, depth + 1) || localGit(inner, "rev-parse", "--verify", "HEAD^{commit}") !== recorded) changed.push(path);
  }
  return changed;
}

/**
 * A nested checkout's own state: its commit, its changes against it (working tree and index), and what it holds besides.
 * Returns whether anything in it changed, including what its own index or settings hide.
 */
function hashRepository(digest: Hash, dir: string, depth: number): boolean {
  if (depth > 8) throw new HostError("conflict", "执行树里的子模块或嵌套仓库层数过多，无法核对。");
  const head = localGit(dir, "rev-parse", "--verify", "HEAD^{commit}");
  // A repository without a commit yet compares with the empty tree.
  const base = head ?? localGit(dir, "hash-object", "-t", "tree", "--stdin");
  if (!base) throw new HostError("conflict", "无法读取执行树里的子模块或嵌套仓库。");
  digest.update(`\0head\0${head ?? ""}\0`);
  const worktree = hashDiff(digest, dir, "--binary", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", base, "--");
  digest.update("\0index\0");
  const index = hashDiff(digest, dir, "--cached", "--binary", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", base, "--");
  const untracked = listPaths(gitSnapshot(dir, "ls-files", "--others", "--exclude-standard", "-z"));
  hashUntracked(digest, dir, untracked, depth);
  const entries = indexEntries(dir);
  hashHidden(digest, dir, entries);
  hashUnmerged(digest, entries);
  hashLfs(digest, dir);
  const hidden = changedHidden(dir, entries, base);
  const nested = hashSubmodules(digest, dir, entries, depth);
  return worktree > 0 || index > 0 || untracked.length > 0 || hidden.length > 0 || nested.length > 0;
}

/**
 * Of these paths, the ones the checkout's sparse rules leave out (`git sparse-checkout check-rules`, Git 2.41+). Without it,
 * all of them: a sparse checkout then lists none of its missing skip-worktree files rather than every file it never had.
 */
function sparseLeftOut(root: string, paths: string[]): Set<string> {
  try {
    const kept = new Set(listPaths(execFileSync("git", ["sparse-checkout", "check-rules", "-z"], { cwd: root, input: paths.join("\0") + "\0", timeout: 60_000, maxBuffer: 256 * 1024 * 1024, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] })));
    return new Set(paths.filter((path) => !kept.has(path)));
  } catch {
    return new Set(paths);
  }
}

/**
 * Hidden entries (see hashHidden) that differ from the base, read through a copy of the index without their flags, so a
 * frozen tree's files list names them too (2026-12-02). The person's own index is never written.
 */
function changedHidden(root: string, entries: IndexEntry[], baseCommit: string): string[] {
  // A skip-worktree file (tag S, or s with assume-unchanged too) missing on disk was deleted, unless the checkout's sparse
  // rules leave it out.
  const missing = entries.filter((entry) => entry.mode !== "160000" && entry.tag.toUpperCase() === "S" && !existsSync(join(root, entry.path))).map((entry) => entry.path);
  const leftOut = missing.length && localGit(root, "config", "--bool", "core.sparseCheckout") === "true" ? sparseLeftOut(root, missing) : new Set<string>();
  const hidden = [...new Set(entries.filter((entry) => entry.mode !== "160000" && (/^[a-z]$/.test(entry.tag) || entry.tag === "S") && !leftOut.has(entry.path)).map((entry) => entry.path))];
  if (!hidden.length) return [];
  const indexPath = localGit(root, "rev-parse", "--git-path", "index");
  if (!indexPath) throw new HostError("conflict", "无法读取执行树的 Git 索引。");
  const dir = mkdtempSync(join(tmpdir(), "amo-tree-index-")), copy = join(dir, "index");
  try {
    copyFileSync(isAbsolute(indexPath) ? indexPath : join(root, indexPath), copy);
    const env = { ...process.env, GIT_INDEX_FILE: copy, GIT_OPTIONAL_LOCKS: "0" };
    // One flag per call: given both, update-index clears only one of them on each path.
    for (const flag of ["--no-assume-unchanged", "--no-skip-worktree"]) {
      execFileSync("git", ["update-index", flag, "-z", "--stdin"], { cwd: root, env, input: hidden.join("\0") + "\0", timeout: 60_000, windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
    }
    const changed = new Set(listPaths(execFileSync("git", ["diff", "--no-renames", "--name-only", "-z", baseCommit, "--"], { cwd: root, env, timeout: 60_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })));
    return hidden.filter((file) => changed.has(file));
  } catch {
    throw new HostError("conflict", "无法读取执行树里被 Git 索引隐藏的文件。");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * plane: a Plane tree's evidence, checked against its approved folder and against digests recorded by earlier Hosts.
 * topic: a card's row in a top lead's shared tree (2026-12-02). topic-frozen: the top lead's final freeze of that tree.
 */
type TreeEvidence = "plane" | "topic" | "topic-frozen";

/**
 * What a tree holds against its base. A topic tree is the whole checkout the person commits from, so it is not limited to
 * the project's folder (a subfolder project may change the repository's root files, a lock file say). Its freeze also pins
 * and lists what is staged, files whose index entry hides their changes, and submodules' own state (listed even when
 * `.gitmodules` says to ignore it). Plane leaves these out: it takes the files from disk through a private index and
 * checks its files list against them.
 */
function exclusions(paths: string[]) {
  const key = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  const set = new Set(paths.map(key));
  return (path: string) => set.has(key(path));
}

function treeChanges(target: TaskWorktreeTarget, kind: TreeEvidence = "plane", exclude: string[] = []): Pick<TaskWorktreeEvidence, "changedPaths" | "changeDigest" | "workingTreeDirty"> {
  const { cwd, baseCommit } = target;
  const frozen = kind === "topic-frozen";
  // A frozen tree sees its submodules whatever the repository's ignore settings say.
  const submodules = frozen ? ["--ignore-submodules=none"] : [];
  const root = localGit(cwd, "rev-parse", "--show-toplevel");
  if (!root) throw new HostError("conflict", "无法定位执行工作树。");
  const omit = exclusions(exclude);
  const except = exclude.map(file => (process.platform === "win32" ? ":(top,exclude,literal,icase)" : ":(top,exclude,literal)") + file);
  const untracked = listPaths(gitSnapshot(root, "ls-files", "--others", "--exclude-standard", "-z", "--", ...except));
  const tracked = listPaths(gitSnapshot(root, "diff", "--no-renames", "--name-only", "-z", ...submodules, baseCommit, "--"));
  if (kind === "plane") {
    const prefix = gitSnapshot(cwd, "rev-parse", "--show-prefix").toString("utf8").replace(/\r?\n$/, "");
    if ([...tracked, ...untracked].some((file) => !file.startsWith(prefix))) throw new HostError("conflict", "工作树存在批准项目目录之外的改动，请核对范围。");
  }
  const digest = createHash("sha256");
  hashDiff(digest, root, "--binary", "--no-ext-diff", "--no-textconv", ...submodules, baseCommit, "--", ...except);
  hashUntracked(digest, root, untracked);
  let staged: string[] = [], hidden: string[] = [];
  if (frozen) {
    staged = listPaths(gitSnapshot(root, "diff", "--cached", "--no-renames", "--name-only", "-z", ...submodules, baseCommit, "--"));
    digest.update("\0index\0");
    hashDiff(digest, root, "--cached", "--binary", "--no-ext-diff", "--no-textconv", ...submodules, baseCommit, "--");
    const entries = indexEntries(root);
    hashHidden(digest, root, exclude.length ? entries.filter(entry => !omit(entry.path)) : entries);
    hashUnmerged(digest, entries);
    hashLfs(digest, root, omit);
    // Hidden files of the tree, and submodules whose own files changed (even where only their index hides it).
    hidden = [...changedHidden(root, entries, baseCommit), ...hashSubmodules(digest, root, entries, 0)];
  }
  const changedPaths = [...new Set([...tracked, ...untracked, ...staged, ...hidden])].sort();
  const dirty = gitSnapshot(root, "status", "--porcelain=v1", "-z", "--untracked-files=normal", ...submodules).length > 0 || hidden.length > 0;
  return { changedPaths, changeDigest: digest.digest("hex"), workingTreeDirty: dirty };
}

/** Only for a scoped delivery or explicit reuse. Queue status and board refreshes never scan a checkout. */
export function testTreeSnapshot(cwd: string, extraInputs?: (root: string, repo: string, tracked: (glob: string) => string[]) => string[], allowed: string[] = []): { version: string; changedPaths: string[] } | undefined {
  const head = localGit(cwd, "rev-parse", "--verify", "HEAD^{commit}");
  if (!head) return;
  try {
    // Only a delivery or explicit reuse pays for checking nested and ignored inputs.
    const root = realpathSync.native(cwd);
    const repo = realpathSync.native(localGit(root, "rev-parse", "--show-toplevel")!);
    // Exclude only the predeclared working files while comparing the preparation baseline. The index,
    // hidden changes and the final tested version are always complete.
    const exclude = allowed.map(file => relative(repo, join(root, file)).replaceAll("\\", "/"));
    const snapshot = treeChanges({ id: "test", cwd, baseCommit: head }, "topic-frozen", exclude);
    const inputs = extraInputs?.(root, repo, glob => listPaths(gitSnapshot(root, "ls-files", "-z", "--", glob))) ?? [];
    const ignored = inputs.length ? listPaths(gitSnapshot(root, "--literal-pathspecs", "ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", ...inputs)) : [];
    const digest = createHash("sha256").update(snapshot.changeDigest!);
    const omit = exclusions(allowed);
    hashUntracked(digest, cwd, ignored.filter(file => !omit(file)));
    if (head === localGit(cwd, "rev-parse", "--verify", "HEAD^{commit}")) {
      return { version: head + "/" + digest.digest("hex"), changedPaths: snapshot.changedPaths ?? [] };
    }
  } catch { /* Missing or unreadable data cannot establish equality. */ }
}

export const testTreeVersion = (cwd: string) => testTreeSnapshot(cwd)?.version;

/** Checkout identity and input receipts persist independently of a pending automatic start or a particular session. */
export class TaskPlanWorktrees {
  private readonly opening = new Map<Id, Promise<TaskWorktreeTarget | null>>();
  private readonly reclaiming = new Map<Id, Promise<void>>();

  constructor(private readonly getStore: () => Store, private readonly accepted: (taskId: Id, prerequisiteId: Id) => TaskResult | undefined,
    private readonly liveDependencies: (taskId: Id) => Id[], private readonly changed: (taskId: Id) => void) {}

  private get store(): Store { return this.getStore(); }

  private sharedKey(scope: PlaneManagedScope): Id { return `${scope.root_task_id}:${scope.plan_hash}`; }

  private leadKey(rootId: Id, workspaceId: Id): Id { return `lead:${rootId}:${workspaceId}`; }

  private owner(taskId: Id): Id {
    const root = leadTreeRoot(this.store, taskId);
    // A checkout frozen for the task itself (before 2026-12-02, or before it joined a lead's tree) stays where it is. A
    // card made top lead keeps its old checkout as evidence and reads in its new shared tree.
    if (this.store.getKv(KEY + taskId) && root?.id !== taskId) return taskId;
    const scope = planeManagedScope(this.store, taskId);
    if (scope && usesPlaneSharedTree(this.store, scope)) {
      const member = planeManagedMemberVersion(this.store, taskId) === scope.plan_hash;
      // A Unity job's shared checkout from before 2026-12-02 leaves its leads in the project; a lead's tree includes them.
      if (usesPlaneLeadTree(this.store, scope) ? member || taskId === scope.root_task_id : member && !this.store.getTask(taskId)?.lead) return this.sharedKey(scope);
    }
    // A task that already ran in its project when the tree came to it stays there (decision C).
    const task = root && this.store.getTask(taskId);
    return root && task && (task.id === root.id || !keptInPlace(this.store, taskId)) ? this.leadKey(root.id, task.workspaceId) : taskId;
  }

  /** The task works in its top lead's shared tree (a Plane job's, or a topic lead's), not in a checkout of its own. */
  sharesTree(taskId: Id): boolean { return this.owner(taskId) !== taskId; }

  /** The task owns a dedicated per-card checkout rather than the shared tree or the project folder. */
  hasOwnCheckout(taskId: Id): boolean { return this.owner(taskId) === taskId && !!this.read(taskId); }

  private read(key: Id): WorktreeSpec | null {
    return JSON.parse(this.store.getKv(KEY + key)?.value ?? "null") as WorktreeSpec | null;
  }
  private spec(taskId: Id): WorktreeSpec | null { return this.read(this.owner(taskId)); }
  private save(key: Id, spec: WorktreeSpec): void { this.store.setKv(KEY + key, JSON.stringify(spec)); }
  hasSparse(taskId: Id): boolean { return !!this.spec(taskId)?.sparsePaths; }

  managedCheckouts(): ManagedCheckout[] {
    return this.store.listKv(KEY).flatMap(({ key: storageKey, value }) => {
      const key = storageKey.slice(KEY.length), spec = JSON.parse(value) as WorktreeSpec;
      if (!spec.target || spec.reclamation?.removed) return [];
      const ownerKey = key.startsWith("lead:") ? key.slice(5) : key;
      const taskId = ownerKey.split(":")[0]!;
      const plane = planeManagedScope(this.store, taskId);
      const kind = key.startsWith("lead:") ? "lead" : key.includes(":") || plane ? "plane" : "task";
      return [{ key, taskId: kind === "plane" ? plane?.root_task_id ?? taskId : taskId, workspaceId: spec.workspaceId, id: spec.id, cwd: spec.target.cwd,
        storage: spec.storage, kind, ready: spec.ready === true, busy: this.opening.has(key) || this.reclaiming.has(key) }];
    });
  }

  checkoutMembers(key: Id): Task[] {
    return this.store.listTasks().filter((task) => this.owner(task.id) === key);
  }

  async removeManagedCheckout(entry: ManagedCheckout, head: string, remove: (preserveAs?: string) => Promise<void>, force?: { planeResultId?: Id }): Promise<void> {
    const spec = this.read(entry.key);
    if (this.opening.has(entry.key) || this.reclaiming.has(entry.key)) {
      throw new HostError("conflict", "工作树正在准备或回收，请稍后重试。");
    }
    if (spec?.target?.id !== entry.id || (!force && !spec.ready)) {
      throw new HostError("conflict", "工作树状态已变化，请刷新后重试。");
    }
    // Keep the exact checkout HEAD for a future allocation on a restored task.
    const reclamation = force?.planeResultId ? { resultId: force.planeResultId, head } : undefined;
    this.save(entry.key, { ...spec, ...(reclamation ? { reclamation } : { manualRemovalHead: head }) });
    const removal = Promise.resolve().then(() => remove(reclamation ? reclaimedRef(spec, head) : undefined));
    this.reclaiming.set(entry.key, removal);
    try {
      await removal;
      this.save(entry.key, reclamation ? { ...spec, reclamation: { ...reclamation, removed: true } }
        : { ...spec, ready: undefined, reclamation: undefined, manualRemovalHead: head });
    } catch (error) {
      this.save(entry.key, spec);
      throw error;
    } finally { this.reclaiming.delete(entry.key); }
  }

  finishInterruptedRemoval(entry: ManagedCheckout, head: string): void {
    const spec = this.read(entry.key);
    if (spec?.target?.id !== entry.id || this.opening.has(entry.key) || this.reclaiming.has(entry.key)) return;
    if (spec.reclamation?.head === head) this.save(entry.key, { ...spec, reclamation: { ...spec.reclamation, removed: true } });
    else if (spec.manualRemovalHead === head && spec.ready) this.save(entry.key, { ...spec, ready: undefined, reclamation: undefined });
  }

  private planeExecutionTrees(scope: PlaneManagedScope, result: TaskResult) {
    const keys = new Set<Id>();
    return (result.worktrees ?? []).flatMap((row) => {
      const shared = this.sharedKey(scope);
      const task = this.store.getTask(row.taskId);
      if (!task || planeManagedScope(this.store, task.id)?.job_id !== scope.job_id ||
          (task.id !== scope.root_task_id && planeManagedMemberVersion(this.store, task.id) !== scope.plan_hash)) return [];
      const [matching] = [shared, task.id].flatMap((key) => {
        const spec = this.read(key);
        return spec?.ready && spec.target && spec.workspaceId === scope.workspace_id && spec.baseCommit === scope.base_commit &&
          row.baseCommit === spec.baseCommit && relative(row.cwd, spec.target.cwd) === "" ? [{ key, spec, row }] : [];
      });
      if (!matching || keys.has(matching.key)) return [];
      keys.add(matching.key);
      return [matching];
    });
  }

  canReclaimPlaneCheckout(scope: PlaneManagedScope, result: TaskResult, key: Id, head: string): boolean {
    return this.planeExecutionTrees(scope, result).some((entry) => entry.key === key && entry.row.headCommit === head &&
      !!entry.row.changeDigest && !entry.row.workingTreeDirty);
  }

  private reclamationPaths(scope: PlaneManagedScope, spec: WorktreeSpec) {
    const workspace = this.store.getWorkspace(scope.workspace_id);
    if (!workspace || workspace.archivedAt || workspace.path !== scope.project_path || !spec.target ||
        !/^checkout-[0-9a-f-]{36}$/.test(spec.id)) return;
    const root = localGit(workspace.path, "rev-parse", "--show-toplevel");
    if (!root || !isAbsolute(root)) return;
    const repo = realpathSync(root), project = realpathSync(workspace.path);
    if (!withinPath(repo, project)) return;
    const directory = join(dirname(root), `${basename(root)}-amo-${spec.id}`);
    const checkout = join(spec.storage?.directory ?? directory, "worktree");
    const cwd = spec.target.cwd;
    if (relative(cwd, join(directory, "worktree", relative(repo, project))) ||
        (spec.storage && basename(spec.storage.directory) !== basename(directory))) return;
    return { workspace, directory, checkout, cwd };
  }

  /** Keep the exact clean source HEAD referenced before Git removes its detached checkout. */
  async reclaimPlaneExecution(scope: PlaneManagedScope, result: TaskResult, stillEligible: () => boolean, onlyKey?: Id): Promise<void> {
    let failure: unknown;
    for (const { key, spec, row } of this.planeExecutionTrees(scope, result)) {
      if (onlyKey && onlyKey !== key) continue;
      if (spec.reclamation?.removed || this.opening.has(key) || this.reclaiming.has(key) || !stillEligible()) continue;
      const reclaim = this.reclaimPlaneTree(scope, key, spec, row, result.id, stillEligible);
      this.reclaiming.set(key, reclaim);
      try { await reclaim; }
      catch (error) { failure ??= error; }
      finally { this.reclaiming.delete(key); }
    }
    if (failure) throw failure;
    if (onlyKey && !this.read(onlyKey)?.reclamation?.removed) throw new HostError("conflict", "工作树不符合回收条件，请刷新后检查交付、占用和 Git 状态。");
  }

  private async reclaimPlaneTree(scope: PlaneManagedScope, key: Id, spec: WorktreeSpec, row: TaskWorktreeEvidence, resultId: Id, stillEligible: () => boolean): Promise<void> {
    const paths = this.reclamationPaths(scope, spec);
    const head = row.headCommit;
    if (!paths || !head || !isObjectId(head) || !row.changeDigest || row.workingTreeDirty) return;
    const { workspace, directory, checkout, cwd } = paths;
    const prior = spec.reclamation;
    if (prior && (prior.head !== head || prior.resultId !== resultId)) return;
    if (missingPath(checkout)) {
      // A Host can exit between Git removal and recording success. Require our saved intent and a missing registration.
      if (prior && localGit(workspace.path, "rev-parse", "--verify", reclaimedRef(spec, head)) === head && this.unregistered(workspace.path, checkout)) {
        if (relative(directory, dirname(checkout)) === "") await rmdir(directory).catch(() => undefined);
        this.save(key, { ...spec, reclamation: { ...prior, removed: true } });
      }
      return;
    }
    if (!samePath(join(directory, "worktree"), checkout) || relative(checkout, realpathSync(checkout)) ||
        !samePath(localGit(cwd, "rev-parse", "--show-toplevel") ?? "", checkout)) return;
    this.assertCheckout(this.store.getTask(scope.root_task_id)!, spec);
    // Archive state alone cannot prove nobody is using the checkout. Include all sessions, even ones from another task.
    const usesCheckout = (path: string) => {
      if (withinPath(join(directory, "worktree"), path) || withinPath(checkout, path)) return true;
      try { return withinPath(checkout, realpathSync(path)); } catch { return false; }
    };
    if (this.store.listSessions().some((session) => session.cwd && usesCheckout(session.cwd) && sessionUsesWorktree(this.store, session))) return;
    if (localGit(checkout, "rev-parse", "--verify", "HEAD^{commit}") !== head || !readyToRemove(checkout, head) || unityEditorPresent(cwd, true)) return;
    if (!stillEligible()) return;
    const ref = reclaimedRef(spec, head);
    const pinned = localGit(workspace.path, "rev-parse", "--verify", ref);
    if (pinned ? pinned !== head : localGit(workspace.path, "update-ref", ref, head, "") === null) return;
    this.save(key, { ...spec, reclamation: { resultId, head } });
    // Git rejects locked checkouts, submodules and changes discovered since the checks above. Never use --force.
    await git(workspace.path, ["worktree", "remove", "--", checkout], undefined, 180_000);
    // The ReFS junction may be needed to reach the original volume during restoration.
    if (relative(directory, dirname(checkout)) === "") await rmdir(directory).catch(() => undefined);
    this.save(key, { ...spec, reclamation: { resultId, head, removed: true } });
  }

  private unregistered(repo: string, checkout: string): boolean {
    const registered = localGit(repo, "worktree", "list", "--porcelain", "-z");
    return registered !== null && !registered.split("\0").some((line) => line.startsWith("worktree ") && relative(line.slice(9), checkout) === "");
  }

  /** Restore before publishing the topic as active so its existing sessions keep the same working directory. */
  async restorePlaneExecution(scope: PlaneManagedScope, result: TaskResult): Promise<void> {
    for (const { key } of this.planeExecutionTrees(scope, result)) {
      await this.reclaiming.get(key)?.catch(() => undefined);
      const spec = this.read(key);
      const record = spec?.reclamation;
      if (!spec?.target || !record || record.resultId !== result.id) continue;
      const paths = this.reclamationPaths(scope, spec);
      if (!paths) throw new HostError("conflict", "找不到工单原来的工作树位置，暂时无法恢复专题。");
      const { workspace, directory, checkout, cwd } = paths;
      if (!missingPath(checkout) && !record.removed) {
        this.assertCheckout(this.store.getTask(scope.root_task_id)!, spec);
      } else {
        if (localGit(workspace.path, "rev-parse", "--verify", reclaimedRef(spec, record.head)) !== record.head) {
          throw new HostError("conflict", "找不到已回收工作树的 Git 提交，暂时无法恢复专题。");
        }
        await prepareWorktreeDirectory(directory, spec.storage);
        if (missingPath(checkout)) {
          await git(workspace.path, ["worktree", "add", "--detach", ...(spec.target.sparsePaths ? ["--no-checkout"] : []), "--", checkout, record.head], undefined, 180_000);
        }
        if (relative(checkout, realpathSync(checkout)) || localGit(checkout, "rev-parse", "--verify", "HEAD^{commit}") !== record.head) {
          throw new HostError("conflict", "工作树位置已被占用或提交已变化，暂时无法恢复专题。");
        }
        if (spec.target.sparsePaths) {
          await setSparsePaths(checkout, relative(join(directory, "worktree"), cwd), spec.target.sparsePaths);
          await git(checkout, ["read-tree", "-m", "-u", "HEAD"], undefined, 180_000);
        }
        await mkdir(cwd, { recursive: true });
        this.assertCheckout(this.store.getTask(scope.root_task_id)!, spec);
      }
      this.save(key, { ...spec, reclamation: undefined });
    }
  }

  /** The job's tree is fixed by its approval: written on first use, at the approved base, sparse for a shared Unity job. */
  private ensurePlaneTree(scope: PlaneManagedScope): void {
    const key = this.sharedKey(scope);
    if (!usesPlaneLeadTree(this.store, scope) || this.read(key)) return;
    assertPlaneManagedBase(this.store, scope);
    // Unity: the cards add the paths they need, and the game itself runs in the job's shared Unity project.
    this.save(key, { id: newId("checkout"), workspaceId: scope.workspace_id, baseCommit: scope.base_commit, ...(usesPlaneSharedUnity(this.store, scope) ? { sparsePaths: [] } : {}), prerequisites: [], receipts: [] });
  }

  checkSharedDispatch(managerId: Id, { scope }: WorkOrder, paths: string[]): void {
    if (usesPlaneSharedUnity(this.store, scope)) guardSparsePaths(scope.project_path, "", paths, scope.base_commit);
    if (usesPlaneLeadTree(this.store, scope)) {
      this.sparseToAdd(scope, paths);
      return;
    }
    const spec = this.read(this.sharedKey(scope));
    if (!spec && (managerId !== scope.root_task_id || !paths.length)) {
      throw new HostError("conflict", "由总主控先派执行卡并声明 execution.sparsePaths，才能建立工单共享执行树。");
    }
    if (paths.length) normalizeSparsePaths([...new Set(paths)]);
    if (spec && paths.some((path) => !spec.sparsePaths?.some((existing) => path === existing || path.startsWith(existing + "/")))) {
      throw new HostError("conflict", "工单已有共享执行树。派工沿用该目录，在执行卡用 task_worktree_add_paths 追加需要的路径。");
    }
  }

  /**
   * The paths a dispatch adds to a lead's Unity tree (2026-12-02): those its spec does not cover yet, once each, with the
   * 100-path limit checked on what the spec would hold. Each card's own list was checked when the plan was read. A full
   * checkout (not Unity) adds nothing.
   */
  private sparseToAdd(scope: PlaneManagedScope, paths: string[]): string[] {
    if (!usesPlaneSharedUnity(this.store, scope)) return [];
    const wanted = this.read(this.sharedKey(scope))?.sparsePaths ?? [];
    const added = [...new Set(paths)].filter((path) => !wanted.some((existing) => path === existing || path.startsWith(existing + "/")));
    if (added.length) normalizeSparsePaths([...new Set([...wanted, ...added])]);
    return added;
  }

  /** Returns the sparse paths this dispatch adds to a lead's tree; `prepare` applies them once the transaction commits. */
  assignShared(managerId: Id, order: WorkOrder, paths: string[]): string[] {
    this.checkSharedDispatch(managerId, order, paths);
    const { scope } = order;
    const key = this.sharedKey(scope);
    if (usesPlaneLeadTree(this.store, scope)) {
      this.ensurePlaneTree(scope);
      const spec = this.read(key)!;
      const added = spec.sparsePaths ? this.sparseToAdd(scope, paths) : [];
      // Saved as wanted; the next prepare applies them to the checkout (allocate), and a failure there is retried at each start.
      if (added.length) this.save(key, { ...spec, sparsePaths: normalizeSparsePaths([...new Set([...spec.sparsePaths!, ...added])]) });
      return added;
    }
    const current = this.read(key);
    if (!current) this.save(key, { id: newId("checkout"), workspaceId: scope.workspace_id, baseCommit: scope.base_commit,
      sparsePaths: normalizeSparsePaths(paths), prerequisites: [], receipts: [] });
    return [];
  }

  checkBase(workspaceId: Id, baseCommit: string): void {
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace || workspace.archivedAt || !isObjectId(baseCommit) || localGit(workspace.path, "rev-parse", "--verify", `${baseCommit}^{commit}`) !== baseCommit) throw new HostError("conflict", "所选项目找不到批准的 Git 工作树基准。");
  }

  /**
   * The top lead's checkout for one project (2026-12-02): written by the Host at appointment, or for another project when
   * the first card is dispatched there. Idempotent; the base of an existing tree never moves.
   */
  assignLeadTree(rootId: Id, workspaceId: Id, baseCommit: string): void {
    const root = this.liveTask(rootId);
    if (leadTreeRoot(this.store, rootId)?.id !== rootId) throw new HostError("conflict", "只有登记了共享执行树的总主控能建工作树。");
    if (workspaceId === root.workspaceId && leadHomeInPlace(this.store, rootId)) throw new HostError("conflict", "总主控所在项目在任命时没有提交，这个项目一直在原目录执行。");
    const key = this.leadKey(rootId, workspaceId);
    if (this.read(key)) return;
    this.checkBase(workspaceId, baseCommit);
    // Cards that already ran in this project (put there by the person before the first dispatch, archived ones too) keep their directory.
    keepStartedInPlace(this.store, underIncludingArchived(this.store, rootId).filter((task) => task.workspaceId === workspaceId));
    this.save(key, { id: newId("checkout"), workspaceId, baseCommit, prerequisites: [], receipts: [] });
  }

  hasLeadTree(rootId: Id, workspaceId: Id): boolean { return !!this.read(this.leadKey(rootId, workspaceId)); }

  /**
   * A new top lead's execution policy (2026-12-02, at appointment): its shared trees, or with useTree false everyone in the
   * project folder. Its own project gets the tree at the selected commit or HEAD; a project without a commit runs in place, and another
   * project gets its tree at the first card there. Nothing happens for a lead with a manager or a Plane root.
   */
  startLeadTree(rootId: Id, useTree = true, baseCommit?: string): boolean {
    const root = this.liveTask(rootId);
    if (!root.lead || root.managerTaskId || planeManagedScope(this.store, rootId)) return false;
    if (!useTree) {
      keepLeadInProject(this.store, rootId);
      return false;
    }
    // Fix the base at task creation so filing the task and starting its session later use the same commit.
    const workspace = this.store.getWorkspace(root.workspaceId);
    const head = workspace && !isCommon(workspace) ? baseCommit ?? this.projectHead(root.workspaceId) : null;
    enableLeadTree(this.store, rootId, !head);
    // An earlier record wins (a repeated call never moves a lead that already reads in its folder into a tree).
    if (!usesLeadTree(this.store, rootId) || !head || leadHomeInPlace(this.store, rootId)) return false;
    this.assignLeadTree(rootId, root.workspaceId, head);
    return true;
  }

  /**
   * A top lead that has not run yet moved to another project (2026-12-02): its own project's place is decided again there,
   * as at its appointment. A tree written for the old project stays that project's tree for cards dispatched there.
   */
  moveLeadHome(rootId: Id): void {
    const root = this.liveTask(rootId);
    if (root.managerTaskId || !usesLeadTree(this.store, rootId)) return;
    const workspace = this.store.getWorkspace(root.workspaceId);
    const head = workspace && !isCommon(workspace) ? this.projectHead(root.workspaceId) : null;
    setLeadHomeInPlace(this.store, rootId, !head);
    if (head) this.assignLeadTree(rootId, root.workspaceId, head);
  }

  /**
   * The commit a new lead tree starts from; null when the project is not a Git repository with a commit, or its folder
   * is not in that commit yet (only on this machine: a checkout would not have it).
   */
  projectHead(workspaceId: Id): string | null {
    const workspace = this.store.getWorkspace(workspaceId);
    const head = workspace && !workspace.archivedAt ? localGit(workspace.path, "rev-parse", "--verify", "HEAD^{commit}") : null;
    if (!workspace || !head || !isObjectId(head)) return null;
    const prefix = localGit(workspace.path, "rev-parse", "--show-prefix")?.replace(/\/$/, "");
    return prefix === "" || (prefix && localGit(workspace.path, "cat-file", "-t", `${head}:${prefix}`) === "tree") ? head : null;
  }

  assign(task: Task, baseCommit: string, prerequisites: Id[], branch?: string, sparsePaths?: string[]): void {
    // Under a top lead that chose where its tree works (2026-12-02), only that lead's trees exist.
    const policyRoot = leadPolicyRoot(this.store, task.id);
    if (policyRoot && policyRoot.id !== task.id && !usesLeadTree(this.store, policyRoot.id)) throw new HostError("conflict", "总主控选择了不用工作树，下级任务都在原项目目录执行，不能另建工作树。");
    if (this.owner(task.id) !== task.id || (policyRoot && policyRoot.id !== task.id)) throw new HostError("conflict", "这张卡在总主控的工作树里执行，不能另建工作树。");
    const previous = this.spec(task.id);
    if (previous) {
      if (previous.baseCommit === baseCommit && previous.workspaceId === task.workspaceId && previous.branch === branch && JSON.stringify(previous.prerequisites) === JSON.stringify(prerequisites) &&
          (!sparsePaths ? !previous.sparsePaths : sparsePaths.every((path) => previous.sparsePaths?.includes(path)))) return;
      throw new HostError("conflict", "任务已有冻结的工作树基准及接入范围。");
    }
    if (sparsePaths) guardSparsePaths(this.store.getWorkspace(task.workspaceId)!.path, "", sparsePaths, baseCommit);
    this.save(task.id, { id: newId("checkout"), workspaceId: task.workspaceId, baseCommit, ...(branch ? { branch } : {}), ...(sparsePaths ? { sparsePaths } : {}), prerequisites, receipts: [] });
  }

  prepare(taskId: Id, beforeAllocate?: () => void): Promise<TaskWorktreeTarget | null> {
    const key = this.owner(taskId);
    if (this.reclaiming.has(key)) return Promise.reject(new HostError("conflict", "工作树正在回收，请稍后重试。"));
    const scope = planeManagedScope(this.store, taskId);
    if (scope && key === this.sharedKey(scope)) {
      try { this.ensurePlaneTree(scope); } catch (error) { return Promise.reject(error); }
    }
    const prior = this.opening.get(key);
    // Recheck the latest spec after the current operation settles. A previous card can lose permission to start
    // during allocation without invalidating this card's access to the shared checkout.
    if (prior) return prior.catch(() => undefined).then(() => this.prepare(taskId, beforeAllocate));
    const opening = this.allocate(taskId, key, beforeAllocate).finally(() => {
      if (this.opening.get(key) === opening) this.opening.delete(key);
    });
    this.opening.set(key, opening);
    return opening;
  }

  private async allocate(taskId: Id, key: Id, beforeAllocate?: () => void): Promise<TaskWorktreeTarget | null> {
    const spec = this.read(key);
    if (!spec) return null;
    const task = this.liveTask(taskId), workspace = this.store.getWorkspace(spec.workspaceId);
    const plane = planeManagedScope(this.store, taskId);
    if (plane) assertPlaneManagedBase(this.store, plane);
    if (!workspace || workspace.archivedAt || task.workspaceId !== spec.workspaceId) throw new HostError("conflict", "执行项目已变化，不能接入原工作树。");
    if (spec.ready && spec.target && !(spec.manualRemovalHead && missingPath(spec.target.cwd))) {
      // Paths a dispatch added to a ready sparse tree (2026-12-02) are applied before anyone works in it.
      const applied = spec.target.sparsePaths ?? [];
      return spec.sparsePaths && (spec.sparsePaths.length !== applied.length || spec.sparsePaths.some((path) => !applied.includes(path))) ? this.applySparse(taskId, key, spec) : spec.target;
    }
    const checkoutCommit = spec.manualRemovalHead ?? spec.baseCommit;
    const [root, resolved] = await Promise.all([
      git(workspace.path, ["rev-parse", "--show-toplevel"]).then((v) => v.trim()),
      git(workspace.path, ["rev-parse", "--verify", `${spec.baseCommit}^{commit}`]).then((v) => v.trim()).catch(() => ""),
    ]);
    if (resolved !== spec.baseCommit) throw new HostError("conflict", "批准的工作树基准已不可用。");
    if (checkoutCommit !== spec.baseCommit && !ancestor(workspace.path, spec.baseCommit, checkoutCommit)) throw new HostError("conflict", "找不到手动回收前的工作树提交。");
    if (!spec.target && spec.branch) {
      const branchHead = await git(workspace.path, ["rev-parse", "--verify", `refs/heads/${spec.branch}^{commit}`]).then((v) => v.trim()).catch(() => "");
      if (!isObjectId(branchHead) || !ancestor(workspace.path, spec.baseCommit, branchHead)) throw new HostError("conflict", "所选本地分支已不包含批准的工作树基准。");
    }
    const within = relative(await realpath(root), await realpath(workspace.path));
    if (isAbsolute(within) || within === ".." || within.startsWith(`..${sep}`)) throw new HostError("conflict", "项目目录不在批准基准所属仓库内。");
    const dir = join(dirname(root), `${basename(root)}-amo-${spec.id}`);
    const target = { id: spec.id, cwd: join(dir, "worktree", within), baseCommit: spec.baseCommit, ...(spec.sparsePaths ? { sparsePaths: spec.sparsePaths } : {}) };
    if (spec.target && relative(spec.target.cwd, target.cwd) !== "") throw new HostError("conflict", "项目路径已变化，请核对原工作树位置。");
    beforeAllocate?.();
    const projects = !spec.sparsePaths && (!spec.target || spec.storage) ? await unityProjects(root, workspace.path, spec.baseCommit) : [];
    const cache = projects.length === 1 ? await unityCacheRoot(root) : undefined;
    const storage = spec.target ? spec.storage : projects.length ? await refsWorktreeStorage(dir, cache) : undefined;
    const checkout = join(storage?.directory ?? dir, "worktree");
    beforeAllocate?.();
    if (this.owner(taskId) !== key || !this.sameTaskScope(task, this.liveTask(taskId))) throw new HostError("conflict", "分配工作树期间任务归属已变化。");
    // Persist the intended directory before git creates it so recovering the same intent cannot create another checkout.
    this.save(key, { ...spec, target, ...(storage ? { storage } : {}) });
    await prepareWorktreeDirectory(dir, storage);
    const checkoutRoot = localGit(checkout, "rev-parse", "--show-toplevel");
    if (!checkoutRoot || !samePath(checkoutRoot, checkout)) {
      beforeAllocate?.();
      if (!storage || !cache || !await tryUnityClone(root, checkout, checkoutCommit, projects, cache)) {
        await git(workspace.path, ["worktree", "add", "--detach", ...(spec.sparsePaths ? ["--no-checkout"] : []), "--", checkout, checkoutCommit], undefined, 180_000);
      }
    } else if (storage) {
      await finishUnityClone(workspace.path, checkout, checkoutCommit, projects);
    }
    if (spec.sparsePaths) {
      if (localGit(checkout, "rev-parse", "HEAD") !== checkoutCommit) throw new HostError("conflict", "待准备的稀疏工作树基准已变化。");
      await setSparsePaths(checkout, within, spec.sparsePaths);
      await git(checkout, ["read-tree", "-m", "-u", "HEAD"], undefined, 180_000);
    }
    // A project folder the base commit does not have yet (new in its repository) starts empty in the checkout, sparse or full.
    await mkdir(target.cwd, { recursive: true });
    const current = this.liveTask(taskId), fresh = this.spec(taskId);
    if (this.owner(taskId) !== key || !fresh || fresh.id !== spec.id || !this.sameTaskScope(task, current)) throw new HostError("conflict", "分配工作树期间任务归属已变化。");
    this.assertCheckout(current, fresh);
    this.save(key, { ...fresh, ready: true, manualRemovalHead: undefined });
    rememberDirectWorktree(this.store, { cwd: target.cwd, checkout, directory: dir, storage, sparse: !!spec.sparsePaths }, workspace,
      key.replace(/^lead:/, "").split(":")[0]!, plane ? "plane" : key.startsWith("lead:") ? "lead" : "task");
    this.changed(taskId);
    return target;
  }

  /** Brings a ready sparse checkout to the paths its spec wants; on failure the difference stays and the next start retries. */
  private async applySparse(taskId: Id, key: Id, spec: WorktreeSpec): Promise<TaskWorktreeTarget> {
    const target = this.assertCheckout(this.liveTask(taskId), spec);
    const root = localGit(target.cwd, "rev-parse", "--show-toplevel");
    if (!root) throw new HostError("conflict", "无法定位执行工作树。");
    await setSparsePaths(root, relative(root, target.cwd), spec.sparsePaths!);
    const fresh = this.read(key);
    if (this.owner(taskId) !== key || !fresh || fresh.id !== spec.id) throw new HostError("conflict", "分配工作树期间任务归属已变化。");
    const next = { ...target, sparsePaths: spec.sparsePaths! };
    this.save(key, { ...fresh, target: next });
    this.changed(taskId);
    return next;
  }

  async expand(taskId: Id, value: unknown): Promise<TaskWorktreeTarget> {
    const added = normalizeSparsePaths(value);
    const key = this.owner(taskId), prior = this.opening.get(key);
    const operation = (async () => {
      await prior?.catch(() => undefined);
      const task = this.liveTask(taskId), spec = this.spec(taskId);
      if (this.owner(taskId) !== key || !spec?.ready || !spec.sparsePaths) throw new HostError("conflict", "这张执行卡没有可追加路径的稀疏工作树。");
      const target = this.assertCheckout(task, spec);
      const root = localGit(target.cwd, "rev-parse", "--show-toplevel")!;
      guardSparsePaths(root, relative(root, target.cwd), added);
      const sparsePaths = normalizeSparsePaths([...new Set([...spec.sparsePaths, ...added])]);
      // Wanted before git runs (2026-12-02): a dispatch meanwhile checks the 100-path limit against these paths too, and if
      // git fails the next start applies them.
      this.save(key, { ...spec, sparsePaths });
      await setSparsePaths(root, relative(root, target.cwd), sparsePaths);
      this.assertCheckout(this.liveTask(taskId), spec);
      const fresh = this.spec(taskId)!;
      const next = { ...target, sparsePaths };
      if (this.owner(taskId) !== key) throw new HostError("conflict", "任务已离开此共享工作树。");
      // Paths a dispatch saved while git ran stay wanted; the next start applies them.
      this.save(key, { ...fresh, sparsePaths: [...new Set([...(fresh.sparsePaths ?? []), ...sparsePaths])].sort(), target: next });
      this.changed(taskId);
      return next;
    })();
    this.opening.set(key, operation);
    try { return await operation; } finally { if (this.opening.get(key) === operation) this.opening.delete(key); }
  }

  private sameTaskScope(before: Task, after: Task): boolean {
    return before.workspaceId === after.workspaceId && before.topicId === after.topicId && before.managerTaskId === after.managerTaskId;
  }

  private liveTask(taskId: Id, { includeCompletedArchives = false } = {}): Task {
    const task = this.store.getTask(taskId);
    if (!task) throw new HostError("not_found", "找不到工作树所属任务。");
    if (!(includeCompletedArchives ? retainsDelivery(task) : !task.archivedAt && !task.remote) || (task.topicId && this.store.getTopic(task.topicId)?.archivedAt !== null)) throw new HostError("conflict", "任务或专题已归档或不可用。");
    return task;
  }

  private assertCheckout(task: Task, spec: WorktreeSpec): TaskWorktreeTarget {
    const target = spec.target, workspace = this.store.getWorkspace(spec.workspaceId);
    if (!target || !workspace || workspace.archivedAt || task.workspaceId !== workspace.id) throw new HostError("conflict", "任务的独立工作树尚未可用。");
    if (spec.storage && !samePath(localGit(target.cwd, "rev-parse", "--show-toplevel") ?? "", join(spec.storage.directory, "worktree"))) {
      throw new HostError("conflict", "任务的 ReFS 工作树无法访问，请检查原来的卷和工作树目录。");
    }
    const source = localGit(workspace.path, "rev-parse", "--path-format=absolute", "--git-common-dir");
    const dest = localGit(target.cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
    if (!source || !dest || !samePath(source, dest) || samePath(source, localGit(target.cwd, "rev-parse", "--path-format=absolute", "--git-dir") ?? "") || !ancestor(target.cwd, spec.baseCommit)) throw new HostError("conflict", "独立工作树已不可用或不再包含批准的基准。");
    return target;
  }

  private requiresIntegration(taskId: Id, spec: WorktreeSpec, prerequisiteId: Id): boolean {
    if (this.spec(prerequisiteId)?.id === spec.id) return false;
    if (spec.prerequisites.includes(prerequisiteId)) return true;
    const plane = planeManagedScope(this.store, taskId);
    if (!plane) return false;
    const result = this.accepted(taskId, prerequisiteId);
    if (result) return !!result.worktrees?.some((tree) => !!tree.changedPaths?.length || (!!tree.headCommit && tree.headCommit !== tree.baseCommit));
    return !!this.spec(prerequisiteId);
  }

  private waiting(taskId: Id, spec: WorktreeSpec, recheckGit = false) {
    const dependencies = new Set(this.liveDependencies(taskId));
    return [...dependencies].filter((id) => this.requiresIntegration(taskId, spec, id)).flatMap((prerequisiteTaskId) => {
      const result = this.accepted(taskId, prerequisiteTaskId);
      const valid = spec.receipts.some((r) => r.prerequisiteTaskId === prerequisiteTaskId && r.prerequisiteResultId === result?.id && r.worktreeId === spec.id &&
        (r.verification === "reviewed" || (r.verification === "git" && (!recheckGit || (r.evidence.kind === "commit" && !!spec.target && ancestor(spec.target.cwd, r.evidence.commit))))));
      return valid ? [] : [{ prerequisiteTaskId, prerequisiteResultId: result?.id ?? null }];
    });
  }

  /**
   * The checkout a lead's session reads in: its top lead's shared tree only. A lead that was an execution card keeps
   * running in its project, its old checkout stays as evidence (decision C); null then, and for a tree not ready.
   */
  prepareLead(taskId: Id): Promise<TaskWorktreeTarget | null> {
    return this.sharesTree(taskId) ? this.prepare(taskId) : Promise.resolve(null);
  }

  /** A lead's session may run in its top lead's shared tree, read-only (2026-12-02), and in no other checkout. */
  isLeadCheckout(taskId: Id, cwd: string): boolean {
    const spec = this.spec(taskId), task = this.store.getTask(taskId);
    if (!task?.lead || !spec?.ready || !this.sharesTree(taskId)) return false;
    return samePath(cwd, this.assertCheckout(this.liveTask(taskId), spec).cwd);
  }

  view(taskId: Id): TaskWorktreeIntegrations {
    if (!this.store.getTask(taskId)) throw new HostError("not_found", "找不到工作树所属任务。");
    const spec = this.spec(taskId);
    return { taskId, worktree: spec?.ready && !spec.reclamation?.removed ? spec.target ?? null : null, ...(spec && this.owner(taskId) !== taskId ? { shared: true as const } : {}), waiting: spec ? this.waiting(taskId, spec) : [], receipts: spec?.receipts ?? [] };
  }

  assertStartable(taskId: Id, cwd?: string, work = true): void {
    this.assertWorktree(taskId, cwd, work);
  }

  /** A legacy coordinator may read from the original project. Only the approved shared lead tree permits writes. */
  assertOrderLeadWrite(taskId: Id, cwd: string): void {
    this.assertWorktree(taskId, cwd, true, { includeCompletedArchives: false, orderLead: true });
  }

  private assertWorktree(taskId: Id, cwd: string | undefined, work: boolean, options?: { includeCompletedArchives: boolean; orderLead?: boolean }): void {
    if (this.reclaiming.has(this.owner(taskId))) throw new HostError("conflict", "工作树正在回收，请稍后重试。");
    const spec = this.spec(taskId);
    const plane = planeManagedScope(this.store, taskId);
    if (options?.orderLead && (!plane || !usesPlaneLeadTree(this.store, plane) || !this.store.getTask(taskId)?.lead ||
        this.owner(taskId) !== this.sharedKey(plane) || !spec?.ready || spec.reclamation?.removed)) {
      throw new HostError("conflict", "请使用工单批准的主控共享工作树。");
    }
    if (plane) {
      if (work) assertPlaneManagedBase(this.store, plane);
      // Only dispatched members have membership records. The root owns the approval itself.
      if (!(options?.orderLead && taskId === plane.root_task_id) && planeManagedMemberVersion(this.store, taskId) !== plane.plan_hash) throw new HostError("conflict", "此执行任务不属于当前批准的 工单计划。");
      if (!plane.use_worktree) {
        if (spec || (cwd !== undefined && !samePath(cwd, plane.project_path))) throw new HostError("conflict", "此 Plane 执行任务须使用接单时选定的项目目录。");
        return;
      }
      // Older Plane worktrees were allocated only to workers. A local coordinator reads in the approved project directory.
      if (!spec && !usesPlaneLeadTree(this.store, plane) && this.store.getTask(taskId)?.leadMode === "local") {
        if (cwd !== undefined && !samePath(cwd, plane.project_path)) throw new HostError("conflict", "此 Plane 主控须在接单时选定的项目目录中只读运行。");
        return;
      }
      if (!spec || spec.baseCommit !== plane.base_commit) throw new HostError("conflict", "此执行任务没有当前 工单批准版本的独立工作树。");
    }
    if (!spec) return;
    const task = this.liveTask(taskId, options), target = this.assertCheckout(task, spec);
    if (!spec.ready || (cwd !== undefined && !samePath(cwd, target.cwd))) throw new HostError("conflict", "请使用任务已分配的独立工作树执行。");
    if (!work) return;
    const waiting = this.waiting(taskId, spec, true);
    if (waiting.length) throw new HostError("conflict", `等待接入前置改动：${waiting.map((r) => this.store.getTask(r.prerequisiteTaskId)?.title ?? r.prerequisiteTaskId).join("、")}。`, { reason: "worktree-integration-pending", taskId, waiting });
  }

  add(taskId: Id, input: WorktreeIntegrationInput): WorktreeIntegrationReceipt {
    this.liveTask(taskId);
    if (!input || typeof input !== "object" || ![input.operationId, input.prerequisiteTaskId, input.prerequisiteResultId, input.worktreeId].every((s) => typeof s === "string" && s.trim() === s && s.length > 0 && s.length <= 200) || !input.evidence || !["commit", "patch", "manual"].includes(input.evidence.kind)) throw new HostError("bad_request", "请提供操作 ID、前置任务、已验收交付、工作树及接入证据。");
    const { operationId, prerequisiteTaskId, prerequisiteResultId, worktreeId } = input;
    const evidence = input.evidence.kind === "commit" ? { kind: "commit" as const, commit: input.evidence.commit } : { kind: input.evidence.kind, evidenceRef: input.evidence.evidenceRef };
    if (evidence.kind === "commit" ? !isObjectId(evidence.commit) : typeof evidence.evidenceRef !== "string" || !evidence.evidenceRef.trim() || evidence.evidenceRef.length > 4000) throw new HostError("bad_request", "接入证据须为完整提交编号，或可核对的补丁／人工验证引用。");
    return this.store.transaction(() => {
      const spec = this.spec(taskId);
      if (!spec) throw new HostError("conflict", "任务没有已分配的独立工作树。");
      const previous = spec.receipts.find((r) => r.operationId === operationId);
      if (previous) {
        if (previous.prerequisiteTaskId === prerequisiteTaskId && previous.prerequisiteResultId === prerequisiteResultId && previous.worktreeId === worktreeId && JSON.stringify(previous.evidence) === JSON.stringify(evidence)) return previous;
        throw new HostError("conflict", "接入操作 ID 已用于其他参数。", { reason: "operation-conflict", operationId });
      }
      const target = this.assertCheckout(this.liveTask(taskId), spec), result = this.accepted(taskId, prerequisiteTaskId);
      if (!spec.ready || target.id !== worktreeId || !this.requiresIntegration(taskId, spec, prerequisiteTaskId) || !this.liveDependencies(taskId).includes(prerequisiteTaskId) || result?.id !== prerequisiteResultId) throw new HostError("conflict", "任务、工作树或前置交付已变化，请刷新后登记接入证据。");
      if (evidence.kind === "commit") {
        const source = result.worktrees?.find((wt) => wt.headCommit === evidence.commit && wt.baseCommit !== evidence.commit && !wt.workingTreeDirty);
        if (!source || !ancestor(target.cwd, evidence.commit)) throw new HostError("conflict", "该提交须来自当前已验收前置交付，并已接入此工作树。");
      }
      const receipt: WorktreeIntegrationReceipt = { operationId, taskId, prerequisiteTaskId, prerequisiteResultId, worktreeId, evidence, recordedAt: now(), verification: evidence.kind === "commit" ? "git" : "needs-review" };
      this.save(this.owner(taskId), { ...spec, receipts: [...spec.receipts, receipt] });
      this.changed(taskId);
      return receipt;
    });
  }

  review(taskId: Id, operationId: Id, input: WorktreeIntegrationReviewInput): WorktreeIntegrationReceipt {
    if (!input || typeof input.accept !== "boolean" || typeof input.review !== "string" || !input.review.trim() || input.review.length > 4000) throw new HostError("bad_request", "请提供接入验收意见及通过或退回操作。");
    return this.store.transaction(() => {
      this.liveTask(taskId);
      const spec = this.spec(taskId), old = spec?.receipts.find((r) => r.operationId === operationId);
      if (!spec || !old) throw new HostError("not_found", "找不到这份接入记录。");
      if (old.verification !== "needs-review" || spec.id !== old.worktreeId || input.prerequisiteResultId !== old.prerequisiteResultId || !this.liveDependencies(taskId).includes(old.prerequisiteTaskId) || this.accepted(taskId, old.prerequisiteTaskId)?.id !== old.prerequisiteResultId) throw new HostError("conflict", "接入证据已处理或前置交付已变化，请刷新。");
      this.assertCheckout(this.liveTask(taskId), spec);
      const receipt: WorktreeIntegrationReceipt = { ...old, verification: input.accept ? "reviewed" : "returned", review: { text: input.review.trim(), reviewedAt: now() } };
      this.save(this.owner(taskId), { ...spec, receipts: spec.receipts.map((row) => row.operationId === operationId ? receipt : row) });
      this.changed(taskId);
      return receipt;
    });
  }

  verifyDelivery(task: Task, session: Session, input: unknown): TaskWorktreeEvidence[] | undefined {
    if (input !== undefined && (!Array.isArray(input) || input.length > 100)) throw new HostError("bad_request", "工作树证据必须是最多 100 项的列表。");
    const rows: TaskWorktreeEvidence[] = input as TaskWorktreeEvidence[] | undefined ?? [];
    const own = this.spec(task.id);
    const plane = planeManagedScope(this.store, task.id);
    if (plane && !task.lead) {
      this.assertStartable(task.id, session.cwd ?? "");
      if (!plane.use_worktree) {
        if (rows.length) throw new HostError("conflict", "此 Plane 执行任务在项目目录交付，请在验证记录中说明实际改动。");
        return;
      }
      if (!own) throw new HostError("conflict", "Plane 执行任务缺少已批准的独立工作树。");
      const target = this.assertCheckout(task, own);
      const headCommit = localGit(target.cwd, "rev-parse", "--verify", "HEAD^{commit}");
      if (!headCommit) throw new HostError("conflict", "无法确认 Plane 执行工作树的实际提交。");
      const integrations = own.receipts.filter((row) => (row.verification === "git" || row.verification === "reviewed") &&
        this.liveDependencies(task.id).includes(row.prerequisiteTaskId) && this.accepted(task.id, row.prerequisiteTaskId)?.id === row.prerequisiteResultId);
      return [{ taskId: task.id, sessionId: session.id, cwd: target.cwd, baseCommit: own.baseCommit, headCommit, ...treeChanges(target), ...(integrations.length ? { integrations } : {}) }];
    }
    const verified = rows.map((row) => {
      const taskId = row?.taskId, source = typeof taskId === "string" ? this.store.getTask(taskId) : undefined;
      const submittedBy = typeof row?.sessionId === "string" ? this.store.getSession(row.sessionId) : undefined;
      const spec = source ? this.spec(source.id) : null;
      if (!source || !submittedBy || submittedBy.taskId !== source.id || !spec?.ready || typeof row.cwd !== "string" || row.baseCommit !== spec.baseCommit) throw new HostError("conflict", "工作树证据与实际任务、会话或批准基准不匹配。");
      const target = this.assertCheckout(source, spec);
      if (!submittedBy.cwd || !samePath(row.cwd, target.cwd) || !samePath(submittedBy.cwd, target.cwd)) throw new HostError("conflict", "工作树证据与实际执行目录不匹配。");
      if (task.id !== source.id) {
        const accepted = this.accepted(task.id, source.id);
        if (!task.lead || !isManagedBy(this.store.listTasks(), source.id, task.id, { includeCompletedArchives: true }) || !accepted?.worktrees?.some((r) => r.sessionId === row.sessionId && r.headCommit === row.headCommit)) throw new HostError("conflict", "汇总只能引用本范围内当前已验收的工作树证据。");
      } else if (submittedBy.id !== session.id) throw new HostError("conflict", "只能登记实际交付会话的工作树证据。");
      const commit = row.headCommit;
      if (commit !== undefined && (!isObjectId(commit) || !ancestor(target.cwd, commit) || !ancestor(target.cwd, spec.baseCommit, commit))) throw new HostError("conflict", "证据提交不在批准基准及实际工作树的提交范围内。");
      // A card in a shared tree records what the tree holds whether or not it lists the row itself, and the Host reads its
      // commit too: an older commit beside the current files would describe neither.
      const sharedOwn = !task.lead && source.id === task.id && this.owner(task.id) !== task.id;
      const head = sharedOwn ? localGit(target.cwd, "rev-parse", "--verify", "HEAD^{commit}") : commit;
      return { taskId: source.id, sessionId: submittedBy.id, cwd: target.cwd, baseCommit: spec.baseCommit, ...(head ? { headCommit: head } : {}), ...(sharedOwn ? treeChanges(target, "topic") : {}) };
    });
    // A lead changes no files: its own submission cites accepted cards, or the Plane root's frozen shared tree.
    if (own && !verified.length && !task.lead) {
      const target = this.assertCheckout(task, own);
      if (!own.ready || !session.cwd || !samePath(session.cwd, target.cwd)) throw new HostError("conflict", "交付未来自任务已分配的独立工作树。");
      const head = localGit(target.cwd, "rev-parse", "--verify", "HEAD^{commit}");
      // In a top lead's shared tree the commit says little: the card's files are what the tree holds at its delivery.
      verified.push({ taskId: task.id, sessionId: session.id, cwd: target.cwd, baseCommit: own.baseCommit, ...(head ? { headCommit: head } : {}), ...(this.owner(task.id) !== task.id ? treeChanges(target, "topic") : {}) });
    }
    // The top lead's final delivery freezes each of its trees (2026-12-02); the person's acceptance checks them unchanged.
    const frozen = !task.lead || task.managerTaskId || plane ? [] : this.leadTrees(task).map(({ spec, target }) => {
      const head = localGit(target.cwd, "rev-parse", "--verify", "HEAD^{commit}");
      if (!head) throw new HostError("conflict", "无法读取总主控执行树的实际提交。");
      // Git Review opens a tree through a session in that project whose directory is the tree: the lead's own, or the
      // latest one there (an archived card's too). Without one the row keeps the lead's session and the UI offers no review.
      const inTree = session.cwd && samePath(session.cwd, target.cwd) ? session : this.store.listSessions()
        .filter((item) => item.workspaceId === spec.workspaceId && !!item.cwd && (item.cwd === target.cwd || samePath(item.cwd, target.cwd))).at(-1) ?? session;
      return { taskId: task.id, sessionId: inTree.id, workspaceId: spec.workspaceId, cwd: target.cwd, baseCommit: spec.baseCommit, headCommit: head, title: "总主控执行树", ...treeChanges(target, "topic-frozen") };
    });
    // A row the lead lists for its own tree gives way to the frozen one.
    if (frozen.length) return [...verified.filter((row) => row.taskId !== task.id), ...frozen];
    return verified.length ? verified : undefined;
  }

  /**
   * A registered top lead's ready trees, one per project: its own project first, then the others in the order they were
   * added. A project archived since keeps its tree in the delivery while the checkout is still on disk.
   */
  private leadTrees(task: Task): Array<{ spec: WorktreeSpec; target: TaskWorktreeTarget }> {
    if (!usesLeadTree(this.store, task.id)) return [];
    const workspaces = this.store.listWorkspaces();
    return [...workspaces.filter((item) => item.id === task.workspaceId), ...workspaces.filter((item) => item.id !== task.workspaceId)].flatMap((workspace) => {
      const spec = this.read(this.leadKey(task.id, workspace.id));
      if (!spec?.ready || !spec.target) return [];
      if (!workspace.archivedAt) return [{ spec, target: this.assertCheckout({ ...task, workspaceId: workspace.id }, spec) }];
      return localGit(spec.target.cwd, "rev-parse", "--show-toplevel") ? [{ spec, target: spec.target }] : [];
    });
  }

  /** The person accepts the top lead's trees as frozen at its final delivery: a later change needs a new delivery. */
  assertLeadTreeEvidence(task: Task, rows: readonly TaskWorktreeEvidence[]): void {
    if (!task.lead || task.managerTaskId || planeManagedScope(this.store, task.id)) return;
    const frozen = rows.filter((row) => row.taskId === task.id && row.changeDigest);
    const trees = this.leadTrees(task);
    for (const { spec, target } of trees) {
      const row = frozen.find((item) => samePath(item.cwd, target.cwd));
      const actual = row && treeChanges(target, "topic-frozen");
      if (!row || !actual || row.baseCommit !== spec.baseCommit || localGit(target.cwd, "rev-parse", "--verify", "HEAD^{commit}") !== row.headCommit ||
          actual.changeDigest !== row.changeDigest || actual.workingTreeDirty !== row.workingTreeDirty) {
        throw new HostError("conflict", "总主控执行树在最终交付后又有改动，请退回并让总主控重新汇总。");
      }
    }
    if (frozen.some((row) => !trees.some(({ target }) => samePath(row.cwd, target.cwd)))) throw new HostError("conflict", "交付记录的总主控执行树已不在，请退回并重新汇总。");
  }

  captureSharedDelivery(row: TaskWorktreeEvidence): TaskWorktreeEvidence {
    const spec = this.spec(row.taskId);
    if (!spec?.ready || this.owner(row.taskId) === row.taskId) throw new HostError("conflict", "工单共享执行树未就绪。");
    const target = this.assertCheckout(this.liveTask(row.taskId), spec);
    if (!samePath(row.cwd, target.cwd) || row.baseCommit !== spec.baseCommit) throw new HostError("conflict", "交付与工单共享执行树不匹配。");
    const headCommit = localGit(target.cwd, "rev-parse", "--verify", "HEAD^{commit}");
    if (!headCommit) throw new HostError("conflict", "无法读取工单共享执行树的实际提交。");
    return { ...row, headCommit, ...treeChanges(target) };
  }

  assertPlaneEvidence(rows: readonly TaskWorktreeEvidence[], exact = true): void {
    for (const row of rows) {
      const spec = this.spec(row.taskId);
      if (!spec?.ready || spec.baseCommit !== row.baseCommit) throw new HostError("conflict", "Plane 执行工作树或批准基准已变化。");
      const evidence = { includeCompletedArchives: true };
      const target = this.assertCheckout(this.liveTask(row.taskId, evidence), spec);
      this.assertWorktree(row.taskId, row.cwd, true, evidence);
      // Accepted children describe their own review point. Only the root freezes the final shared tree.
      if (!exact && this.owner(row.taskId) !== row.taskId) continue;
      const actual = treeChanges(target);
      if (!row.changeDigest || !samePath(row.cwd, target.cwd) || localGit(target.cwd, "rev-parse", "--verify", "HEAD^{commit}") !== row.headCommit ||
          actual.changeDigest !== row.changeDigest || actual.workingTreeDirty !== row.workingTreeDirty) throw new HostError("conflict", "工作树改动与已提交的证据不同，请退回并从实际执行任务重新提交。");
    }
  }
}
