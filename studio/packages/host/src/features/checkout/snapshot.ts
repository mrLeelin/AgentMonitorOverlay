import { execFileSync } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, lstatSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, readSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { TaskFilePin, TaskWorktreeTarget, TaskWorktreeEvidence } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { timeSync } from "../../core/stalls.js";

export function localGit(cwd: string, ...args: string[]): string | null {
  try {
    return timeSync("Git checkout check", () => execFileSync("git", args, { cwd, encoding: "utf8", timeout: 5000, maxBuffer: 32_768, windowsHide: true, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } }).trim());
  } catch {
    return null;
  }
}

export function missingPath(path: string): boolean {
  try { lstatSync(path); return false; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return true; throw error; }
}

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
function hashFile(digest: Hash, path: string, chunk = Buffer.allocUnsafe(1 << 20)): number {
  const fd = openSync(path, "r");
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

/** One NUL-delimited record from git ls-files -v -s -z, including hidden and unresolved entries. */
export function snapshotIndexEntry(entry: string): IndexEntry {
  const tab = entry.indexOf("\t"), [tag = "", mode = "", object = "", stage = ""] = entry.slice(0, tab).split(" ");
  return { tag, mode, object, stage, path: entry.slice(tab + 1) };
}

/** The index with each entry's tag (`git ls-files -v -s`): lowercase is assume-unchanged, S is skip-worktree. */
function indexEntries(root: string): IndexEntry[] {
  return listPaths(gitSnapshot(root, "ls-files", "-v", "-s", "-z")).map(snapshotIndexEntry);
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
export type PreparedDiff = { target: TaskWorktreeTarget; kind: TreeEvidence; head: string; changes: ReturnType<typeof treeChanges> };
export type PreparedDiffs = Map<string, PreparedDiff>;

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

export function treeChanges(target: TaskWorktreeTarget, kind: TreeEvidence = "plane", exclude: string[] = []): Pick<TaskWorktreeEvidence, "changedPaths" | "changeDigest" | "workingTreeDirty"> {
  const root = localGit(target.cwd, "rev-parse", "--show-toplevel");
  if (!root) throw new HostError("conflict", "无法定位执行工作树。");
  return timeSync("Git delivery diff", () => changesAtRoot(target, kind, exclude, root));
}

function changesAtRoot(target: TaskWorktreeTarget, kind: TreeEvidence, exclude: string[], root: string, needDirty = true) {
  const { cwd, baseCommit } = target;
  const frozen = kind === "topic-frozen";
  // A frozen tree sees its submodules whatever the repository's ignore settings say.
  const submodules = frozen ? ["--ignore-submodules=none"] : [];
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
  const dirty = needDirty ? (gitSnapshot(root, "status", "--porcelain=v1", "-z", "--untracked-files=normal", ...submodules).length > 0 || hidden.length > 0) : false;
  return { changedPaths, changeDigest: digest.digest("hex"), workingTreeDirty: dirty };
}

export type TestTreeSnapshot = { version: string; changedPaths: string[]; projectPrefix?: string; fileDigests?: (string | null)[]; scope?: TaskFilePin[] };

// A card can share a checkout with other writers. Compare its files and index entries directly,
// independently of the current HEAD and of the bounded diagnostic hints in describeChanges.
export function taskFilePins(cwd: string, paths: readonly string[]): TaskFilePin[] {
  const root = realpathSync.native(cwd);
  const key = (path: string) => path.toLowerCase();
  const members = new Map<string, Set<string>>();
  for (const path of paths) {
    if (/[\\:*?\0]/.test(path) || path.split("/").some(p => !p || /^\.{1,2}$|^\.git$/i.test(p) || /[ .]$/.test(p)))
      throw new HostError("conflict", "无法核对任务文件路径。");
    const name = key(path);
    if (!members.has(name)) members.set(name, new Set());
  }
  // Limit Git's walk as well as the bytes read. For long Windows command lines,
  // list names once instead and apply the same component filter below.
  const specs = [...members.keys()].flatMap(path => [":(literal,icase)" + path, ":(literal,icase)" + path + ".meta"]);
  const filter = specs.join(" ").length < 24_000 ? ["--", ...specs] : [];
  const entries = listPaths(gitSnapshot(root, "ls-files", "-v", "-s", "-z", ...filter)).map(snapshotIndexEntry);
  const files = new Map<string, IndexEntry[]>();
  for (const entry of entries) {
    const rows = files.get(entry.path) ?? [];
    rows.push(entry);
    files.set(entry.path, rows);
  }
  for (const file of listPaths(gitSnapshot(root, "ls-files", "--others", "--exclude-standard", "-z", ...filter))) files.set(file, []);
  // Match complete components, including Unity sidecars, without scanning an owned directory
  // outside Git (it may contain ignored build output or junctions).
  for (const file of files.keys()) {
    const name = key(file).replace(/\/$/, "");
    for (let end = name.length; end > 0; end = name.lastIndexOf("/", end - 1)) {
      const part = name.slice(0, end);
      members.get(part)?.add(file);
      if (part.endsWith(".meta")) members.get(part.slice(0, -5))?.add(file);
    }
  }
  const digests = new Map<string, string>(), chunk = Buffer.allocUnsafe(1 << 20);
  function fingerprint(file: string) {
    const saved = digests.get(file);
    if (saved) return saved;
    const path = join(root, file), rows = files.get(file) ?? [];
    const hash = createHash("sha256").update(JSON.stringify([file, rows]));
    if (missingPath(path)) hash.update("absent");
    else {
      const parent = dirname(path);
      if (relative(parent, realpathSync.native(parent))) throw new HostError("conflict", "任务文件的上级目录指向其他位置，无法核对。");
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) hash.update("link").update(readlinkSync(path));
      else if (stat.isFile()) {
        hash.update(JSON.stringify([stat.mode, stat.size]));
        hashFile(hash, path, chunk);
      } else if (rows.some(row => row.mode === "160000")) hashSubmodules(hash, root, rows, 0);
      else if (file.endsWith("/")) hashRepository(hash, path, 1);
      else if (stat.isDirectory()) hash.update("directory");
      else throw new HostError("conflict", "无法核对任务文件类型。");
    }
    const digest = hash.digest("hex");
    digests.set(file, digest);
    return digest;
  }
  return paths.map(path => {
    const selected = members.get(key(path))!;
    // Include the literal path even if it is a deleted file or an explicitly named ignored fixture.
    if (![...selected].some(file => key(file).replace(/\/$/, "") === key(path))) selected.add(path);
    return { path, digest: createHash("sha256").update(JSON.stringify([...selected].sort().map(fingerprint))).digest("hex") };
  });
}

export function pinTestScope(cwd: string, snapshot: TestTreeSnapshot | undefined, paths?: string[]) {
  if (!snapshot || !paths || snapshot.projectPrefix === undefined) return snapshot;
  // Older executors may have no edit journal or declared inputs. In that case freeze the
  // original project-local changes once. Never extend that list with a sibling's later files.
  const prefix = snapshot.projectPrefix;
  const scope = paths.length ? paths : snapshot.changedPaths.filter(file => file.startsWith(prefix)).map(file => file.slice(prefix.length).replace(/\/$/, ""));
  // No local changes and no identified input is an empty set, unlike a legacy
  // receipt lacking scope information. Do not adopt the next writer's files.
  if (!scope.length) return { ...snapshot, scope: [] };
  if (!paths.length && scope.length > 512) return snapshot;
  return { ...snapshot, scope: taskFilePins(cwd, scope) };
}

// These bounded, project-local hints identify files worth checking. Only the full
// version below can prove equality (it also covers the index, submodules and fixtures).
function describeChanges(repo: string, root: string, changedPaths: string[]) {
  const projectPrefix = root === repo ? "" : relative(repo, root).replaceAll("\\", "/") + "/";
  let remaining = 8 * 1024 * 1024;
  const fileDigests = changedPaths.slice(0, 512).map(path => {
    if (!path.startsWith(projectPrefix) || path.split("/").some(p => !p || p === "." || p === "..")) return null;
    const file = join(repo, path);
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > Math.min(remaining, 1024 * 1024) || realpathSync.native(file) !== file) return null;
      remaining -= stat.size;
      return createHash("sha256").update(readFileSync(file)).digest("hex");
    } catch { return null; }
  });
  return { projectPrefix, fileDigests };
}

/** Only for a scoped delivery or explicit reuse. Queue status and board refreshes never scan a checkout. */
export function testTreeSnapshot(cwd: string, extraInputs?: (root: string, repo: string, tracked: (glob: string) => string[]) => string[], allowed: string[] = [], describe = true): TestTreeSnapshot | undefined {
  try {
    // Only a delivery or explicit reuse pays for checking nested and ignored inputs.
    const root = realpathSync.native(cwd);
    const paths = localGit(root, "rev-parse", "--show-toplevel", "--verify", "HEAD^{commit}")?.split(/\r?\n/);
    if (paths?.length !== 2 || !paths[0] || !paths[1]) return;
    const repo = realpathSync.native(paths[0]), head = paths[1];
    // Exclude only the predeclared working files while comparing the preparation baseline. The index,
    // hidden changes and the final tested version are always complete.
    const exclude = allowed.map(file => relative(repo, join(root, file)).replaceAll("\\", "/"));
    const snapshot = timeSync("Git test snapshot", () => changesAtRoot({ id: "test", cwd, baseCommit: head }, "topic-frozen", exclude, repo, false));
    const inputs = extraInputs?.(root, repo, glob => listPaths(gitSnapshot(root, "ls-files", "-z", "--", glob))) ?? [];
    const ignored = inputs.length ? listPaths(gitSnapshot(root, "--literal-pathspecs", "ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", ...inputs)) : [];
    const digest = createHash("sha256").update(snapshot.changeDigest!);
    const omit = exclusions(allowed);
    hashUntracked(digest, cwd, ignored.filter(file => !omit(file)));
    const changedPaths = snapshot.changedPaths ?? [];
    const hints = describe ? describeChanges(repo, root, changedPaths) : undefined;
    if (head === localGit(cwd, "rev-parse", "--verify", "HEAD^{commit}")) {
      return { version: head + "/" + digest.digest("hex"), changedPaths, ...hints };
    }
  } catch { /* Missing or unreadable data cannot establish equality. */ }
}

export const testTreeVersion = (cwd: string) => testTreeSnapshot(cwd, undefined, [], false)?.version;
