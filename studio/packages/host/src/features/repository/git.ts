import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { lstat, open, readFile, realpath, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { createTwoFilesPatch, FILE_HEADERS_ONLY } from "diff";
import {
  diffHunks,
  GIT_BRANCHES_MAX,
  GIT_EMPTY_TREE,
  GIT_LOG_MAX,
  isCommitRef,
  isObjectId,
  rangeBase,
  type GitBranches,
  type GitBranchRef,
  type GitChangedFile,
  type GitChanges,
  type GitCommit,
  type GitCommitChanges,
  type GitDiffLine,
  type GitFileDiff,
  type GitFileStatus,
  type GitLog,
  type GitRange,
  type GitStatus,
} from "@amo-studio/protocol";

// Reading a project's changes from git: `git` runs through execFile (no shell) in the project folder, with a timeout
// and bounded output. Paths are relative to the project folder (`--relative`), so a project inside a larger
// repository sees only its own changes. Nothing here writes to the repository.

const TIMEOUT_MS = 15_000;
/** Output of the listing commands. */
const LIST_MAX_BYTES = 16 * 1024 * 1024;
/** Output of one file's diff; larger files get a notice instead. */
export const DIFF_MAX_BYTES = 4 * 1024 * 1024;
/** Lines of one file's diff; larger files get a notice instead. */
export const DIFF_MAX_LINES = 20_000;
/** Files listed per range. */
export const MAX_FILES = 3000;
/** Untracked files larger than this are not read (not counted, not shown). */
const UNTRACKED_MAX_BYTES = 2 * 1024 * 1024;
/** Context lines that make a diff cover the whole file. */
const WHOLE_FILE = 1_000_000;
/** git's empty tree: what a repository without commits is compared with. */
export const EMPTY_TREE = GIT_EMPTY_TREE;
/** Untracked files read at the same time while listing. */
const UNTRACKED_READS = 8;

export class GitError extends Error {
  constructor(
    message: string,
    readonly kind: "missing" | "failed" | "too-large" | "timeout",
  ) {
    super(message);
  }
}

/** Runs git in `cwd` and returns its stdout. Pathspecs are literal; paths are printed unquoted. */
export function git(cwd: string, args: readonly string[], maxBytes = LIST_MAX_BYTES, timeoutMs = TIMEOUT_MS, env = process.env): Promise<string> {
  return new Promise((done, fail) => {
    execFile(
      "git",
      ["--literal-pathspecs", "-c", "core.quotepath=off", "-c", "color.ui=never", ...args],
      // Optional locks off: reading must never block (or be blocked by) the agent's own git commands.
      { cwd, maxBuffer: maxBytes, timeout: timeoutMs, windowsHide: true, encoding: "utf8", env: { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } },
      (err, stdout, stderr) => {
        if (!err) return done(stdout);
        const e = err as NodeJS.ErrnoException & { killed?: boolean };
        if (e.code === "ENOENT") fail(new GitError("没有找到 git", "missing"));
        else if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") fail(new GitError("output too large", "too-large"));
        else if (e.killed) fail(new GitError("git timed out", "timeout"));
        else fail(new GitError(String(stderr || e.message).trim(), "failed"));
      },
    );
  });
}

/** git's answer, or null when the command fails (a missing ref, no upstream…). */
async function maybe(cwd: string, args: readonly string[]): Promise<string | null> {
  try {
    const out = (await git(cwd, args)).trim();
    return out || null;
  } catch (err) {
    if (err instanceof GitError && err.kind === "missing") throw err;
    return null;
  }
}

/** Branches a review compares with, in order of preference. */
const DEFAULT_BRANCHES = ["main", "master", "origin/main", "origin/master"];

function pickDefaultBase(branch: string | null, originHead: string | null, existing: readonly string[]): string | null {
  const candidates = [originHead, ...DEFAULT_BRANCHES.filter((b) => existing.includes(b))].filter((b): b is string => !!b && b !== branch);
  return candidates[0] ?? null;
}

export async function readStatus(dir: string): Promise<GitStatus> {
  const none = { branch: null, head: null, upstream: null, base: null, mergeBase: null };
  // Every question at once (each git start costs tens of milliseconds on Windows); outside a repository the others
  // simply fail, and the top folder's error says why.
  const top = git(dir, ["rev-parse", "--show-toplevel"]).then(
    (out) => ({ root: out.trim() }),
    (err: unknown) => ({ err }),
  );
  const [found, head, branch, upstream, originHead, refs] = await Promise.all([
    top,
    maybe(dir, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]),
    maybe(dir, ["symbolic-ref", "--short", "-q", "HEAD"]),
    maybe(dir, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]),
    maybe(dir, ["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"]),
    maybe(dir, ["for-each-ref", "--format=%(refname:short)", ...DEFAULT_BRANCHES.map((b) => (b.startsWith("origin/") ? `refs/remotes/${b}` : `refs/heads/${b}`))]),
  ]).catch((err: unknown) => [{ err }, null, null, null, null, null] as const);
  if ("err" in found) return { repo: false, reason: found.err instanceof GitError && found.err.kind === "missing" ? "没有找到 git" : "不是 git 仓库", ...none };
  const { root } = found;
  // origin/HEAD, else main or master; never the branch itself (on main, compare with origin/main if there is one).
  const existing = refs?.split(/\r?\n/) ?? [];
  const base = pickDefaultBase(branch, originHead, existing);
  const mergeBase = head && base ? await maybe(dir, ["merge-base", base, "HEAD"]) : null;
  return { repo: true, root, branch, head, upstream, base, mergeBase };
}

/** Fields of one branch in `git for-each-ref`: refname, short name, sha, date, subject, HEAD marker, symref. */
const BRANCH_FORMAT = "--format=%(refname)%1f%(refname:short)%1f%(objectname)%1f%(committerdate:iso-strict)%1f%(contents:subject)%1f%(HEAD)%1f%(symref)%1e";

/** `git for-each-ref` with BRANCH_FORMAT, as local and remote branches (skipping symbolic refs such as origin/HEAD). */
export function parseBranches(out: string): GitBranchRef[] {
  const branches: GitBranchRef[] = [];
  for (const record of out.split("\x1e")) {
    const f = record.replace(/^\r?\n/, "").split("\x1f");
    if (f.length < 7) continue;
    const [refname, name, sha, date, subject, headMark, symref] = [f[0]!, f[1]!, f[2]!, f[3]!, f[4]!, f[5]!, f.slice(6).join("\x1f").trim()];
    if (!name || symref || !/^[0-9a-f]{40,64}$/.test(sha)) continue;
    const kind = refname.startsWith("refs/heads/") ? "local" : refname.startsWith("refs/remotes/") ? "remote" : null;
    if (!kind) continue;
    branches.push({ name, kind, sha, date, subject: subject.trim(), current: headMark === "*" });
  }
  return branches;
}

/** Local and remote branches of a repository, newest committer date first, for switching the base branch in Git Review. */
export async function readBranches(dir: string, limit = GIT_BRANCHES_MAX): Promise<GitBranches> {
  const n = Math.max(1, Math.min(GIT_BRANCHES_MAX, Math.floor(limit) || GIT_BRANCHES_MAX));
  const [out, originHead] = await Promise.all([
    git(dir, ["for-each-ref", "--sort=-committerdate", BRANCH_FORMAT, "refs/heads", "refs/remotes"]),
    maybe(dir, ["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"]),
  ]);
  const all = parseBranches(out);
  const current = all.find((b) => b.current)?.name ?? null;
  const defaultBase = pickDefaultBase(current, originHead, all.map((b) => b.name));
  // Keep the default base and current branch even if a huge repository is truncated at `n`.
  let branches = all.slice(0, n);
  const truncated = all.length > n;
  if (truncated) {
    const kept = new Set(branches.map((b) => `${b.kind}:${b.name}`));
    for (const pinned of [defaultBase ? all.find((b) => b.name === defaultBase) : undefined, all.find((b) => b.current)]) {
      if (pinned && !kept.has(`${pinned.kind}:${pinned.name}`)) {
        branches = [pinned, ...branches.slice(0, n - 1)];
        kept.add(`${pinned.kind}:${pinned.name}`);
      }
    }
  }
  return { current, defaultBase, branches, truncated };
}

/** The `git diff` arguments that select a range (before the options): against the range's base (see rangeBase). */
export function rangeArgs(range: GitRange, at: GitStatus | string): string[] {
  const base = typeof at === "string" ? at : rangeBase(range, at);
  return range === "staged" ? ["diff", "--cached", base] : ["diff", base];
}

const DIFF_OPTIONS = ["--relative", "-M", "--no-ext-diff", "--no-color"];

const STATUS: Record<string, GitFileStatus> = { A: "added", C: "added", D: "deleted", R: "renamed" };

/** `git diff --name-status -z`: status letter (with a score for renames and copies), then one or two paths. */
export function parseNameStatus(out: string): { status: GitFileStatus; path: string; oldPath?: string }[] {
  const t = out.split("\0");
  const files: { status: GitFileStatus; path: string; oldPath?: string }[] = [];
  for (let i = 0; i < t.length; ) {
    const code = t[i++];
    if (!code) continue;
    const letter = code[0]!;
    if (letter === "R" || letter === "C") {
      const oldPath = t[i++]!;
      const path = t[i++]!;
      files.push(letter === "R" ? { status: "renamed", path, oldPath } : { status: "added", path });
    } else files.push({ status: STATUS[letter] ?? "modified", path: t[i++]! });
  }
  return files;
}

/** `git diff --numstat -z`: added, deleted ("-" for binary files), path; renames give the two paths after an empty one. */
export function parseNumstat(out: string): Map<string, { additions: number; deletions: number; binary: boolean }> {
  const t = out.split("\0");
  const stats = new Map<string, { additions: number; deletions: number; binary: boolean }>();
  for (let i = 0; i < t.length; ) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(t[i++] ?? "");
    if (!m) continue;
    let path = m[3]!;
    if (!path) {
      i++; // the old path
      path = t[i++] ?? "";
    }
    const binary = m[1] === "-";
    stats.set(path, { additions: binary ? 0 : Number(m[1]), deletions: binary ? 0 : Number(m[2]), binary });
  }
  return stats;
}

const split0 = (out: string) => out.split("\0").filter(Boolean);

/** A buffer that looks binary: a NUL byte near the start (git's own test). */
const looksBinary = (data: Buffer) => data.subarray(0, 8000).includes(0);

/** Lines of a text file, without line breaks (CRLF or LF); a final break does not start another line. */
export function textLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** A path from the UI resolved inside the project folder (or an error). */
export function insidePath(dir: string, path: string): string {
  if (typeof path !== "string" || !path || path.includes("\0") || isAbsolute(path)) throw new GitError(`bad path ${String(path)}`, "failed");
  const full = resolve(dir, path);
  const rel = relative(resolve(dir), full);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new GitError(`path ${path} is outside the project`, "failed");
  return full;
}

/**
 * Verifies that an existing working-tree file is a regular file (not a symlink) whose real path stays inside `dir`.
 * Prevents symlinks/junctions inside a repo from reading files outside the workspace.
 */
async function safeWorktreeFile(dir: string, path: string): Promise<{ full: string; size: number } | null> {
  try {
    const full = insidePath(dir, path);
    const linkInfo = await lstat(full);
    if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) return null;
    const [rootReal, fileReal] = await Promise.all([realpath(dir), realpath(full)]);
    const rel = relative(rootReal, fileReal);
    if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return null;
    return { full: fileReal, size: linkInfo.size };
  } catch {
    return null;
  }
}

async function untrackedFile(dir: string, path: string): Promise<GitChangedFile> {
  const file: GitChangedFile = { path, status: "added", untracked: true, additions: 0, deletions: 0, binary: false };
  try {
    const safe = await safeWorktreeFile(dir, path);
    if (!safe) return file;
    if (safe.size > UNTRACKED_MAX_BYTES) {
      // Large: only peek for binary content, the line count stays unknown (0).
      const handle = await open(safe.full, "r");
      try {
        const head = Buffer.alloc(8000);
        const { bytesRead } = await handle.read(head, 0, head.length, 0);
        return { ...file, binary: looksBinary(head.subarray(0, bytesRead)) };
      } finally {
        await handle.close();
      }
    }
    const data = await readFile(safe.full);
    if (looksBinary(data)) return { ...file, binary: true };
    return { ...file, additions: textLines(data.toString("utf8")).length };
  } catch {
    return file;
  }
}

/**
 * Changed files of a range, sorted by path. Untracked files count for `working` and `branch`. The status may still be
 * on its way: the untracked scan (the slowest call in a large tree) does not need it and starts at once.
 */
export async function readChanges(dir: string, range: GitRange, pending: GitStatus | Promise<GitStatus>): Promise<GitChanges> {
  const scan = range === "staged" ? Promise.resolve("") : git(dir, ["ls-files", "--others", "--exclude-standard", "-z"]);
  // Outside a repository the scan fails; the status says so.
  scan.catch(() => undefined);
  const lists = (base: string[]) => Promise.all([git(dir, [...base, ...DIFF_OPTIONS, "--name-status", "-z"]), git(dir, [...base, ...DIFF_OPTIONS, "--numstat", "-z"])]);
  // Against HEAD (the working tree, the index) the lists need not wait for the status (its merge base takes a second
  // round of git); without a commit they fail and run again against the empty tree.
  const early = range === "branch" ? null : lists(range === "staged" ? ["diff", "--cached", "HEAD"] : ["diff", "HEAD"]);
  early?.catch(() => undefined);
  const status = await pending;
  if (!status.repo) return { status, range, files: [], truncated: false };
  const [[names, nums], others] = await Promise.all([(status.head && early) || lists(rangeArgs(range, status)), scan]);
  const stats = parseNumstat(nums);
  const files: GitChangedFile[] = parseNameStatus(names).map((f) => ({ ...f, ...(stats.get(f.path) ?? { additions: 0, deletions: 0, binary: false }) }));
  const tracked = new Set(files.map((f) => f.path));
  const untracked = split0(others).filter((p) => !tracked.has(p));
  const room = Math.max(0, MAX_FILES - files.length);
  const listed = untracked.slice(0, room);
  for (let i = 0; i < listed.length; i += UNTRACKED_READS) files.push(...(await Promise.all(listed.slice(i, i + UNTRACKED_READS).map((p) => untrackedFile(dir, p)))));
  const truncated = files.length > MAX_FILES || untracked.length > room;
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { status, range, files: files.slice(0, MAX_FILES), truncated };
}

/**
 * A unified diff (of one file, with the whole file as context) as numbered lines. Counts from each @@ header decide
 * where a hunk ends, so blank context lines printed without their leading space still parse; CR of CRLF files is
 * dropped.
 */
export function parseUnifiedDiff(out: string): { lines: GitDiffLine[]; binary: boolean } {
  const rows = out.split("\n");
  const lines: GitDiffLine[] = [];
  let binary = false;
  let i = 0;
  for (; i < rows.length && !rows[i]!.startsWith("@@"); i++) {
    if (/^Binary files .* differ\r?$/.test(rows[i]!) || rows[i] === "GIT binary patch") binary = true;
  }
  while (i < rows.length) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(rows[i++]!);
    if (!m) continue;
    let oldNo = Number(m[1]);
    let newNo = Number(m[3]);
    let oldLeft = m[2] === undefined ? 1 : Number(m[2]);
    let newLeft = m[4] === undefined ? 1 : Number(m[4]);
    while ((oldLeft > 0 || newLeft > 0) && i < rows.length) {
      const row = rows[i++]!;
      const mark = row[0];
      if (mark === "\\") continue; // "\ No newline at end of file"
      const text = row.slice(1).replace(/\r$/, "");
      if (mark === "+") {
        lines.push({ kind: "add", oldLine: null, newLine: newNo++, text });
        newLeft--;
      } else if (mark === "-") {
        lines.push({ kind: "del", oldLine: oldNo++, newLine: null, text });
        oldLeft--;
      } else {
        lines.push({ kind: "context", oldLine: oldNo++, newLine: newNo++, text });
        oldLeft--;
        newLeft--;
      }
    }
  }
  return { lines, binary };
}

function fileDiff(range: GitRange, path: string, oldPath: string | undefined, lines: GitDiffLine[], extra: { binary?: boolean; tooLarge?: boolean } = {}): GitFileDiff {
  const tooLarge = extra.tooLarge === true || lines.length > DIFF_MAX_LINES;
  const shown = tooLarge || extra.binary ? [] : lines;
  return { range, path, ...(oldPath ? { oldPath } : {}), binary: extra.binary === true, tooLarge, lines: shown, hunks: diffHunks(shown) };
}

/** A text as unchanged (or all added) lines. */
const asLines = (text: string, kind: "context" | "add"): GitDiffLine[] =>
  textLines(text).map((t, i) => ({ kind, oldLine: kind === "context" ? i + 1 : null, newLine: i + 1, text: t }));

// Read raw bytes from the selected revision. The text git helper decodes stdout as UTF-8.
async function imageDiff(dir: string, diff: GitFileDiff, base: string | null, data?: Buffer): Promise<GitFileDiff> {
  const ext = /\.(png|jpe?g|webp|gif|bmp|ico|avif)$/i.exec(diff.path)?.[1]?.toLowerCase();
  if (!ext) return diff;
  const url = (bytes: Buffer) => `data:image/${ext === "jpg" ? "jpeg" : ext};base64,${bytes.toString("base64")}`;
  async function read(ref: string | undefined, path: string) {
    try {
      if (ref !== undefined) {
        const { stdout } = await promisify(execFile)("git", ["cat-file", "blob", `${ref}:./${path}`], {
          cwd: dir, encoding: "buffer", maxBuffer: DIFF_MAX_BYTES, timeout: TIMEOUT_MS, windowsHide: true,
        });
        return url(stdout);
      }
      const safe = await safeWorktreeFile(dir, path);
      if (safe && safe.size <= DIFF_MAX_BYTES) return url(await readFile(safe.full));
    } catch {
      // Added and deleted files have only one side.
    }
    return undefined;
  }
  const before = base ? await read(base, diff.oldPath ?? diff.path) : undefined;
  const after = data ? url(data) : await read(diff.commit ?? (diff.range === "staged" ? "" : undefined), diff.path);
  return before || after ? { ...diff, images: { before, after } } : diff;
}

/** The new side of a file in a range: the working tree (symlink-safe), or the index for `staged`. */
async function newContent(dir: string, range: GitRange, path: string): Promise<Buffer | null> {
  try {
    if (range === "staged") return Buffer.from(await git(dir, ["show", `:./${path}`], DIFF_MAX_BYTES), "utf8");
    const safe = await safeWorktreeFile(dir, path);
    if (!safe || safe.size > DIFF_MAX_BYTES) return null;
    return await readFile(safe.full);
  } catch {
    return null;
  }
}

/**
 * One file's diff in a range: the whole file with its changes, and the hunks around them. `at` is the status or the
 * range's base commit; `untracked` (when the list already knows) saves asking git.
 */
export async function readFileDiff(dir: string, range: GitRange, at: GitStatus | string, path: string, oldPath?: string, untracked?: boolean): Promise<GitFileDiff> {
  insidePath(dir, path);
  if (oldPath) insidePath(dir, oldPath);
  const isUntracked = range !== "staged" && (untracked ?? (await git(dir, ["ls-files", "--others", "--exclude-standard", "-z", "--", path])).length > 0);
  if (isUntracked) {
    // Untracked: the file itself, every line added; never follow symlinks outside the project folder.
    const safe = await safeWorktreeFile(dir, path);
    if (!safe) return fileDiff(range, path, undefined, [], { binary: false });
    if (safe.size > DIFF_MAX_BYTES) return fileDiff(range, path, undefined, [], { tooLarge: true });
    const data = await readFile(safe.full);
    if (looksBinary(data)) return imageDiff(dir, fileDiff(range, path, undefined, [], { binary: true }), null, data);
    return fileDiff(range, path, undefined, asLines(data.toString("utf8"), "add"));
  }
  let out: string;
  try {
    out = await git(dir, [...rangeArgs(range, at), ...DIFF_OPTIONS, `-U${WHOLE_FILE}`, "--", ...(oldPath ? [oldPath, path] : [path])], DIFF_MAX_BYTES);
  } catch (err) {
    if (err instanceof GitError && err.kind === "too-large") return fileDiff(range, path, oldPath, [], { tooLarge: true });
    throw err;
  }
  const parsed = parseUnifiedDiff(out);
  const binary = () => imageDiff(dir, fileDiff(range, path, oldPath, [], { binary: true }), typeof at === "string" ? at : rangeBase(range, at));
  if (parsed.binary) return binary();
  if (!parsed.lines.length) {
    // No text change (a pure rename, a mode change): the file as it is.
    const data = await newContent(dir, range, path);
    if (data && data.length > DIFF_MAX_BYTES) return fileDiff(range, path, oldPath, [], { tooLarge: true });
    if (data && looksBinary(data)) return binary();
    return fileDiff(range, path, oldPath, data ? asLines(data.toString("utf8"), "context") : []);
  }
  return fileDiff(range, path, oldPath, parsed.lines);
}

// ---- commit history (stage 13, S13-B) ---------------------------------------------------------------------------

/** Fields of one commit in `git log` output: unit separator between fields, record separator after each commit. */
const LOG_FORMAT = "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%s%x1e";

/** `git log` with LOG_FORMAT, as commits. */
export function parseLog(out: string): GitCommit[] {
  const commits: GitCommit[] = [];
  for (const record of out.split("\x1e")) {
    const f = record.replace(/^\r?\n/, "").split("\x1f");
    if (f.length < 6 || !/^[0-9a-f]{40,64}$/.test(f[0]!)) continue;
    commits.push({ sha: f[0]!, parents: f[1]!.split(" ").filter(Boolean), author: f[2]!, email: f[3]!, date: f[4]!, subject: f.slice(5).join("\x1f").trim() });
  }
  return commits;
}

/** Where a project sits in its repository (`rev-parse --show-prefix`), by folder: asked once, it does not change. */
const prefixes = new Map<string, string>();

/** The pathspec that keeps a project inside a larger repository to its own commits (none at the top folder). */
async function ownCommits(dir: string): Promise<string[]> {
  let prefix = prefixes.get(dir);
  if (prefix === undefined) {
    prefix = (await git(dir, ["rev-parse", "--show-prefix"])).trim();
    prefixes.set(dir, prefix);
  }
  return prefix ? ["--", "."] : [];
}

/**
 * HEAD's latest commits, newest first (`limit` at most GIT_LOG_MAX). Every git start costs tens of milliseconds on
 * Windows (about 100 on the person's machine, 2026-10-16), so the log runs beside the HEAD and branch questions.
 */
export async function readLog(dir: string, limit = GIT_LOG_MAX): Promise<GitLog> {
  const n = Math.max(1, Math.min(GIT_LOG_MAX, Math.floor(limit) || GIT_LOG_MAX));
  // One more than asked: whether there are more. Without a commit it fails, and HEAD says why.
  const log = ownCommits(dir).then((scope) => git(dir, ["log", `-n${n + 1}`, "--no-color", LOG_FORMAT, "HEAD", ...scope]));
  log.catch(() => undefined);
  const [head, branch] = await Promise.all([maybe(dir, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]), maybe(dir, ["symbolic-ref", "--short", "-q", "HEAD"])]);
  if (!head) {
    await ownCommits(dir); // outside a repository: that error
    return { branch, head: null, commits: [], truncated: false };
  }
  const commits = parseLog(await log);
  return { branch, head, commits: commits.slice(0, n), truncated: commits.length > n };
}

const HISTORY_MAX_BYTES = 256 * 1024;
type HistoryRun = (args: string[]) => Promise<string>;

// Only an empty successful lookup means absent. Never turn a missing Git object, tree, link or gitlink into an addition.
async function historyBlob(run: HistoryRun, commit: string, path: string) {
  const entry = await run(["ls-tree", "-z", commit, "--", path]);
  if (!entry) return null;
  const match = /^100(?:644|755) blob ([0-9a-f]+)\t([^\0]+)\0$/.exec(entry);
  if (!match || !isObjectId(match[1]) || match[2] !== path) throw new GitError("只能比较指定的单个普通文件。", "failed");
  return run(["cat-file", "blob", match[1]]);
}

async function historyDiskFile(dir: string, path: string, run: HistoryRun) {
  // A linked worktree can have a gitfile and separate administrative directories, even inside the project.
  const dirs = (await run(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"])).trimEnd().split(/\r?\n/);
  if (dirs.length !== 3 || !dirs.every(isAbsolute)) throw new GitError("无法确认工作树范围。", "failed");
  const root = await realpath(dir);
  const full = insidePath(root, path);
  for (const admin of new Set(dirs.slice(1))) {
    const rel = relative(await realpath(admin), full);
    if (!rel || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep))) throw new GitError("不能读取 Git 私有目录。", "failed");
  }
  let current = root;
  for (const part of path.split("/")) {
    current = resolve(current, part);
    const info = await lstat(current, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (!info) {
      // S/s may be intentionally absent from a sparse checkout. Also reject conflicts and ambiguous directory matches.
      const index = await run(["ls-files", "-v", "--stage", "-z", "--", path]);
      if (/^[Ss] /.test(index)) throw new GitError("文件标有 skip-worktree，磁盘缺失不能认定为删除。请用 toRef 比较提交。", "failed");
      if (index && /^H 100(?:644|755) [0-9a-f]+ 0\t([^\0]+)\0$/.exec(index)?.[1] !== path) throw new GitError("无法从索引确认该文件已删除。", "failed");
      return null;
    }
    if (info.isSymbolicLink() || await realpath(current) !== current) throw new GitError("不能比较链接、目录联接或别名路径。", "failed");
    if (current !== full) {
      if (!info.isDirectory()) throw new GitError("文件路径中的目录无效。", "failed");
      continue;
    }
    if (!info.isFile() || info.nlink !== 1n) throw new GitError("只能比较单个普通文件，不能读取硬链接。", "failed");
    if (info.size > HISTORY_MAX_BYTES) throw new GitError("文件超过 256 KiB。", "too-large");
    const handle = await open(full, "r");
    try {
      const verify = async () => {
        const file = await handle.stat({ bigint: true });
        if (file.dev !== info.dev || file.ino !== info.ino || file.size !== info.size || file.ctimeNs !== info.ctimeNs || file.mtimeNs !== info.mtimeNs ||
            file.nlink !== 1n || !file.isFile() || await realpath(full) !== full) throw new GitError("文件在比较期间发生变化，请重试。", "failed");
      };
      await verify();
      const bytes = Buffer.alloc(Number(info.size));
      if ((await handle.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length) throw new GitError("文件读取不完整。", "failed");
      await verify();
      if (!isUtf8(bytes)) throw new GitError("只能比较 UTF-8 文本。", "failed");
      return bytes.toString("utf8");
    } finally { await handle.close(); }
  }
  throw new GitError("请指定文件。", "failed");
}

function uniformEndings(text: string | null) {
  if (!text?.includes("\n")) return;
  if (!text.includes("\r")) return "LF";
  // Only a uniform conversion is reversible from two labels. Keep mixed or
  // standalone CR bytes visible in the original patch.
  if (!/(?:^|[^\r])\n|\r(?!\n)/.test(text)) return "CRLF";
}

async function historyDiff(dir: string, path: string, ref: string, toRef: string | undefined, run: HistoryRun) {
  if (/[*?"<>|]/.test(path) || path.split("/").some(part => /[. ]$|^(?:\.git|git~\d+)$|^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part))) {
    throw new GitError("请指定项目内单个普通文件，不能使用 Git 私有路径、设备名或通配符。", "failed");
  }
  const resolveCommit = async (name: string) => {
    const id = (await run(["rev-parse", "--verify", "--end-of-options", `${name}^{commit}`])).trim();
    if (!isObjectId(id)) throw new GitError("无法解析指定的提交。", "failed");
    return id;
  };
  const [commit, toCommit] = await Promise.all([resolveCommit(ref), toRef === undefined ? null : resolveCommit(toRef)]);
  // Git diff against disk can run clean filters and omit ignored additions. Compare raw text in memory instead.
  const [before, after] = await Promise.all([historyBlob(run, commit, path), toCommit ? historyBlob(run, toCommit, path) : historyDiskFile(dir, path, run)]);
  if (before === null && after === null) throw new GitError("两边都没有此文件，请核对路径和提交。", "failed");
  if (before?.includes("\0") || after?.includes("\0")) throw new GitError("不能比较二进制文件。", "failed");
  const status = before === after ? "unchanged" : before === null ? "added" : after === null ? "deleted" : "modified";
  const from = uniformEndings(before), to = uniformEndings(after);
  const convert = from && to && from !== to;
  const left = convert ? before!.replaceAll("\r\n", "\n") : before ?? "";
  const right = convert ? after!.replaceAll("\r\n", "\n") : after ?? "";
  const output = status === "unchanged" || (convert && left === right) ? "" : createTwoFilesPatch(before === null ? "/dev/null" : "a/" + path, after === null ? "/dev/null" : "b/" + path,
    left, right, undefined, undefined, { context: 3, headerOptions: FILE_HEADERS_ONLY, timeout: 250, maxEditLength: 4000 });
  if (output === undefined || Buffer.byteLength(output) > HISTORY_MAX_BYTES) throw new GitError("差异计算超限或输出超过 256 KiB。请用 show 结合 startLine 或 findText 分段核对，不要重复请求全文件差异。", "too-large");
  return { commit, toCommit, path, status, ...(convert && { lineEndings: { from, to, onlyChange: left === right } }), output };
}

export async function readSessionHistory(dir: string, input: { operation: "log" | "show" | "diff" | "find" | "grep"; fileName?: string; nameContains?: string; ignoreCase?: boolean; ref?: string; toRef?: string; path?: string; limit?: number; startLine?: number; findText?: string }) {
  const { operation, ref = "HEAD" } = input;
  const limit = input.limit ?? (operation === "grep" ? 40 : 20);
  const path = input.path?.replaceAll("\\", "/").replace(/\/+$/, "");
  if (input.fileName !== undefined && operation !== "find") throw new GitError("fileName 仅适用于 find。", "failed");
  if (input.nameContains !== undefined && operation !== "find") throw new GitError("nameContains 仅适用于 find。", "failed");
  if (input.ignoreCase !== undefined && operation !== "grep") throw new GitError("ignoreCase 仅适用于 grep。", "failed");
  const excerpt = input.startLine !== undefined || input.findText !== undefined;
  const maxLimit = operation === "show" ? 400 : 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
    throw new GitError(`limit 须为 1 到 ${maxLimit} 的整数。`, "failed");
  }
  if (operation === "find") {
    const query = input.fileName ?? input.nameContains;
    if (!query || (input.fileName !== undefined && input.nameContains !== undefined) || query === "." || query === ".." ||
        /[\\/\x00-\x1f:*?]/.test(query) || query.length > 255) {
      throw new GitError("find 请提供完整文件名 fileName 或文件名片段 nameContains（二选一，不含目录或通配符）。", "failed");
    }
  }
  if (operation === "grep") {
    if (!input.findText || input.startLine !== undefined) throw new GitError("grep 需要提供单行查找文本 findText，不支持 startLine。", "failed");
  } else if (excerpt && (operation !== "show" || path === undefined)) {
    throw new GitError("按行或文本定位时，请使用 show 并指定文件路径。", "failed");
  }
  if (path !== undefined && (/[\x00-\x1f:]/.test(path) || path.split("/").some((part) => !part || part === "." || part === ".."))) {
    throw new GitError("请填写项目内的相对路径。", "failed");
  }
  // Ignore inherited repository/config overrides and prevent lazy fetching in partial clones.
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))), GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" };
  const run = (args: string[]) => git(dir, ["--no-pager", "--no-replace-objects", "-c", "core.fsmonitor=false", ...args], HISTORY_MAX_BYTES, 5_000, env);
  if (operation === "diff") {
    if (!input.ref || !path || input.limit !== undefined) throw new GitError("diff 必须指定 ref 和单文件 path，不能使用 limit。", "failed");
    try {
      return await historyDiff(dir, path, ref, input.toRef, async args => {
        // Do not forward repository diagnostics (including private paths) or compare lossy UTF-8 decodes.
        const value = await run(args).catch(err => {
          if (err instanceof GitError && err.kind === "too-large") throw new GitError("Git 输出超过 256 KiB。", "too-large");
          throw new GitError("无法读取本地 Git 版本，请核对提交、文件和工作树。", "failed");
        });
        if (value.includes("\uFFFD")) throw new GitError("无法确认 Git 内容为有效 UTF-8 文本。", "failed");
        return value;
      });
    } catch (err) {
      if (err instanceof GitError) throw err;
      throw new GitError("无法安全读取或比较指定文件。", "failed");
    }
  }
  if (input.toRef !== undefined) throw new GitError("只有 diff 可以指定 toRef。", "failed");
  const commit = (await run(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])).trim();
  if (!isObjectId(commit)) throw new GitError("无法解析指定的提交。", "failed");
  if (operation === "find") {
    const exact = input.fileName?.toLowerCase();
    const partial = input.nameContains?.toLowerCase();
    // ls-tree is scoped to the session subdirectory and ignores sparsity. Do not
    // shell-expand names or search other workspaces, untracked files or the model transcript.
    const result = await git(dir, ["--no-pager", "--no-replace-objects", "-c", "core.fsmonitor=false", "ls-tree", "-rz", "--name-only", commit, "--", path ?? "."],
      64 * 1024 * 1024, 10_000, env).catch(() => { throw new GitError("冻结版本文件清单无法读取或过大。可用 path 指定更小的项目内目录。", "failed"); });
    const matches: string[] = [];
    let offset = 0;
    while (offset < result.length) {
      const end = result.indexOf("\0", offset);
      if (end < 0) throw new GitError("冻结版本文件清单不完整。", "failed");
      const file = result.slice(offset, end);
      offset = end + 1;
      const base = file.slice(file.lastIndexOf("/") + 1).toLowerCase();
      const matched = exact !== undefined ? base === exact : base.includes(partial!);
      if (!matched || /[\x00-\x1f\uFFFD]/.test(file)) continue;
      if (matches.length === limit || Buffer.byteLength(JSON.stringify([...matches, file])) > HISTORY_MAX_BYTES - 1024)
        return { commit, matches, truncated: true };
      matches.push(file);
    }
    return { commit, matches, truncated: false };
  }
  if (operation === "grep") {
    const grepArgs = [
      "--literal-pathspecs", "-c", "core.quotepath=off", "-c", "color.ui=never",
      "--no-pager", "--no-replace-objects", "-c", "core.fsmonitor=false",
      "grep", "-n", "-F", "-I", "-z", "--no-color",
      ...(input.ignoreCase ? ["-i"] : []),
      "-e", input.findText!, commit, "--", path ?? ".",
    ];
    let truncated = false;
    const output = await new Promise<string>((done, fail) => {
      execFile("git", grepArgs, { cwd: dir, maxBuffer: 8 * 1024 * 1024, timeout: 10_000, windowsHide: true, encoding: "utf8", env: { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } },
        (err, stdout, stderr) => {
          if (!err) return done(stdout);
          const e = err as { killed?: boolean; code?: number | string };
          if (e.code === 1 && !String(stderr || "").trim()) return done("");
          if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
            truncated = true;
            return done(stdout.slice(0, stdout.lastIndexOf("\n") + 1));
          }
          if (e.killed) return fail(new GitError("冻结版本检索超时，请用 path 缩小目录范围。", "timeout"));
          return fail(new GitError("冻结版本检索失败，请核对提交和路径。", "failed"));
        });
    });
    const matches: Array<{ path: string; line: number; text: string }> = [];
    let bytes = 0;
    const prefix = `${commit}:`;
    for (const rawLine of output.split(/\r?\n/)) {
      if (!rawLine) continue;
      const firstNull = rawLine.indexOf("\0");
      if (firstNull < 0) continue;
      const secondNull = rawLine.indexOf("\0", firstNull + 1);
      if (secondNull < 0) continue;
      const rawPath = rawLine.slice(0, firstNull);
      const file = rawPath.startsWith(prefix) ? rawPath.slice(prefix.length) : rawPath;
      const line = Number(rawLine.slice(firstNull + 1, secondNull));
      const text = rawLine.slice(secondNull + 1, secondNull + 401);
      if (!Number.isInteger(line) || /[\x00-\x1f\uFFFD]/.test(file)) continue;
      const entry = { path: file, line, text };
      const size = Buffer.byteLength(JSON.stringify(entry)) + 2;
      if (matches.length >= limit || bytes + size > HISTORY_MAX_BYTES - 1024) {
        truncated = true;
        break;
      }
      matches.push(entry);
      bytes += size;
    }
    return { commit, matches, truncated };
  }
  if (operation === "log") {
    const prefix = path === undefined ? (await run(["rev-parse", "--show-prefix"])).trimEnd() : "";
    const scope = path === undefined ? (prefix ? ["."] : []) : [path];
    const output = await run(["log", `-n${limit + 1}`, "--no-show-signature", "--no-notes", "--no-use-mailmap", "--no-decorate", LOG_FORMAT, commit, "--", ...scope]);
    const commits = parseLog(output);
    return { commit, commits: commits.slice(0, limit), truncated: commits.length > limit };
  }
  if (path !== undefined) {
    // Read the committed blob directly, without working-tree filters or symlink dereferencing.
    let content: string;
    try {
      content = await run(["cat-file", "blob", `${commit}:./${path}`]);
    } catch (error) {
      if (error instanceof GitError && error.kind === "too-large") throw error;
      // If the caller passed a directory path (common during read-only exploration), list its entries instead of failing.
      const kind = await run(["cat-file", "-t", `${commit}:./${path}`]).then(v => v.trim(), () => "");
      if (kind === "tree" && !excerpt) {
        const listed = await run(["ls-tree", "-z", "--name-only", `${commit}:./${path}`]);
        const all = listed.split("\0").filter(Boolean);
        return { commit, path, kind: "tree" as const, entries: all.slice(0, limit), truncated: all.length > limit };
      }
      throw new GitError("冻结版本中无法读取该文件。请先用 git_history 的 operation=find，ref 填本版提交，fileName 或 nameContains 定位文件，再用返回的项目相对路径执行 show。", "failed");
    }
    if (content.includes("\0")) throw new GitError("该文件包含二进制内容，无法作为文本返回。", "failed");
    if (excerpt) {
      // Keep the blob's line endings so adjacent excerpts reconstruct exactly the same text.
      const lines = content ? content.split(/(?<=\n)/) : [];
      const from = (input.startLine ?? 1) - 1;
      if (from >= lines.length && (input.startLine !== undefined || input.findText === undefined)) throw new GitError(`起始行超出文件范围，该版本共 ${lines.length} 行。`, "failed");
      const { findText } = input;
      const index = findText === undefined ? from : lines.findIndex((line, i) => i >= from && line.includes(findText));
      if (index < 0) return { commit, path, matched: false, totalLines: lines.length, nextLine: null, content: "" };
      const endLine = Math.min(index + limit, lines.length);
      return { commit, path, startLine: index + 1, endLine, totalLines: lines.length, nextLine: endLine < lines.length ? endLine + 1 : null, content: lines.slice(index, endLine).join("") };
    }
    return { commit, path, content };
  }
  const output = await run(["show", "--format=medium", "--patch", "--relative", "--diff-merges=first-parent", "--no-ext-diff", "--no-textconv", "--no-show-signature", "--no-notes", "--submodule=short", commit, "--"]);
  return { commit, output };
}

/**
 * Probes whether `dir` is a Git repo and its current HEAD commit in a single git invocation (overall timeout <= `timeoutMs`).
 * Strictly distinguishes `commit`, `empty-repo` (unborn HEAD), `non-git`, and `unavailable` (timeout/error) so timeouts
 * can never be misclassified as an empty repository.
 */
export async function probeGitHead(
  dir: string,
  timeoutMs = TIMEOUT_MS,
): Promise<{ state: "commit"; head: string } | { state: "empty-repo"; head: null } | { state: "non-git"; head: null } | { state: "unavailable"; head: null }> {
  return new Promise((done) => {
    execFile(
      "git",
      ["--literal-pathspecs", "-c", "core.quotepath=off", "-c", "color.ui=never", "rev-parse", "--is-inside-work-tree", "HEAD^{commit}"],
      { cwd: dir, maxBuffer: 64 * 1024, timeout: timeoutMs, windowsHide: true, encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } },
      (err, stdout, stderr) => {
        const lines = String(stdout ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        if (!err) {
          const sha = lines.find((l) => isObjectId(l));
          if (lines[0] === "true" && sha) return done({ state: "commit", head: sha });
          return done({ state: "unavailable", head: null });
        }
        const e = err as NodeJS.ErrnoException & { killed?: boolean };
        if (e.code === "ENOENT" || e.killed) return done({ state: "unavailable", head: null });
        const msg = String(stderr ?? e.message ?? "");
        if (/not a git repository/i.test(msg)) return done({ state: "non-git", head: null });
        if (lines[0] === "true" && /(?:unknown revision|ambiguous argument 'HEAD|needed a single revision|bad revision)/i.test(msg)) {
          return done({ state: "empty-repo", head: null });
        }
        return done({ state: "unavailable", head: null });
      },
    );
  });
}

/**
 * Reads whether this repository explicitly treats paths in `dir` as case-insensitive (`core.ignorecase=true` locally).
 * Returns false when unset, false, or unreadable so case-sensitive directories never silently cross-match (P0-B).
 */
export async function isRepoCaseInsensitive(dir: string): Promise<boolean> {
  try {
    const value = await maybe(dir, ["config", "--local", "--get", "--bool", "core.ignorecase"]);
    return value === "true";
  } catch {
    return false;
  }
}

/** Whether `sha` still resolves to a commit (or EMPTY_TREE) in `dir`. */
export async function hasCommit(dir: string, sha: string): Promise<boolean> {
  if (sha === EMPTY_TREE) return true;
  if (!isObjectId(sha)) return false;
  try {
    return (await maybe(dir, ["rev-parse", "--verify", "-q", `${sha}^{commit}`])) === sha;
  } catch {
    return false;
  }
}

/**
 * Lightweight tracked-only `--name-status` listing (no untracked scan, no numstat), used to discover renames and
 * exact Git casing without touching untracked files in huge workspaces. Returns null if the diff output exceeds maxBuffer.
 */
export async function readTrackedNameStatus(dir: string, range: GitRange, status: GitStatus): Promise<{ status: GitFileStatus; path: string; oldPath?: string }[] | null> {
  if (!status.repo) return [];
  try {
    const out = await git(dir, [...rangeArgs(range, status), ...DIFF_OPTIONS, "--name-status", "-z"]);
    return parseNameStatus(out);
  } catch (err) {
    if (err instanceof GitError && err.kind === "too-large") return null;
    throw err;
  }
}

/**
 * Splits atomic path groups (e.g. `[oldPath, newPath]` rename pairs) into chunks bounded by both count and Windows
 * CreateProcess command-line length, without ever splitting a group across chunks (P1-E).
 */
export function chunkPathGroups(groups: readonly (readonly string[])[], maxCount = 80, maxChars = 6000): string[][] {
  const chunks: string[][] = [];
  let cur: string[] = [];
  let chars = 0;
  for (const group of groups) {
    const unique = [...new Set(group)];
    if (!unique.length) continue;
    const groupChars = unique.reduce((sum, p) => sum + p.length + 4, 0);
    if (cur.length && (cur.length + unique.length > maxCount || chars + groupChars > maxChars)) {
      chunks.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(...unique);
    chars += groupChars;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

/** Targeted Git change lookup for explicit relative path groups (rename pairs stay in the same chunk). */
export async function readChangesForPaths(dir: string, range: GitRange, status: GitStatus, pathGroups: readonly (readonly string[])[]): Promise<GitChangedFile[]> {
  if (!status.repo || !pathGroups.length) return [];
  const safeGroups: string[][] = [];
  for (const group of pathGroups) {
    const clean: string[] = [];
    for (const p of group) {
      try {
        insidePath(dir, p);
        clean.push(p);
      } catch {
        // Ignore paths outside the project root.
      }
    }
    if (clean.length) safeGroups.push(clean);
  }
  if (!safeGroups.length) return [];
  const base = rangeArgs(range, status);
  const out = new Map<string, GitChangedFile>();
  for (const chunk of chunkPathGroups(safeGroups)) {
    const [names, nums, others] = await Promise.all([
      git(dir, [...base, ...DIFF_OPTIONS, "--name-status", "-z", "--", ...chunk]),
      git(dir, [...base, ...DIFF_OPTIONS, "--numstat", "-z", "--", ...chunk]),
      range === "staged" ? Promise.resolve("") : git(dir, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...chunk]),
    ]);
    const stats = parseNumstat(nums);
    for (const f of parseNameStatus(names)) {
      out.set(f.path, { ...f, ...(stats.get(f.path) ?? { additions: 0, deletions: 0, binary: false }) });
    }
    const untracked = split0(others).filter((p) => !out.has(p));
    for (let j = 0; j < untracked.length; j += UNTRACKED_READS) {
      for (const f of await Promise.all(untracked.slice(j, j + UNTRACKED_READS).map((p) => untrackedFile(dir, p)))) {
        out.set(f.path, f);
      }
    }
  }
  return [...out.values()];
}

/** A ref another tool names (a branch, a tag, `HEAD~2`, an id) as a full commit id; never one that reads as an option. */
export async function resolveCommit(dir: string, ref: string): Promise<string> {
  if (!/^[^\s\0-\x1f\x7f:*?[\]\\]{1,200}$/.test(ref) || ref.startsWith("-")) throw new GitError(`bad commit ${ref}`, "failed");
  const sha = await maybe(dir, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
  if (!sha) throw new GitError(`commit ${ref} not found`, "failed");
  return sha;
}

/** Where `b` left `a` (both full ids). */
export async function mergeBase(dir: string, a: string, b: string): Promise<string> {
  const sha = await maybe(dir, ["merge-base", a, b]);
  if (!sha) throw new GitError(`commit shared by ${a.slice(0, 7)} and ${b.slice(0, 7)} not found`, "failed");
  return sha;
}

/** A commit's changed files, against its first parent, or against `against` (a full id: 外部打开 Review's range). */
export async function readCommit(dir: string, ref: string, against?: string): Promise<GitCommitChanges> {
  if (!isCommitRef(ref)) throw new GitError(`bad commit ${String(ref)}`, "failed");
  const sha = await maybe(dir, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
  if (!sha) throw new GitError(`commit ${ref} not found`, "failed");
  const [commit] = parseLog(await git(dir, ["log", "-n1", "--no-color", LOG_FORMAT, sha]));
  if (!commit) throw new GitError(`commit ${ref} not found`, "failed");
  const base = against ?? commit.parents[0] ?? EMPTY_TREE;
  const [names, nums] = await Promise.all([
    git(dir, ["diff", base, sha, ...DIFF_OPTIONS, "--name-status", "-z"]),
    git(dir, ["diff", base, sha, ...DIFF_OPTIONS, "--numstat", "-z"]),
  ]);
  const stats = parseNumstat(nums);
  const files: GitChangedFile[] = parseNameStatus(names).map((f) => ({ ...f, ...(stats.get(f.path) ?? { additions: 0, deletions: 0, binary: false }) }));
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { commit, base, files: files.slice(0, MAX_FILES), truncated: files.length > MAX_FILES };
}

/** One file of a commit against `base` (both full ids, from readCommit): the whole file with its changes, one git call. */
export async function readCommitFileDiff(dir: string, base: string, sha: string, path: string, oldPath?: string): Promise<GitFileDiff> {
  if (!isObjectId(base) || !isObjectId(sha)) throw new GitError("base and sha must be full commit ids", "failed");
  insidePath(dir, path);
  if (oldPath) insidePath(dir, oldPath);
  const of = (d: GitFileDiff): GitFileDiff => ({ ...d, commit: sha });
  let out: string;
  try {
    out = await git(dir, ["diff", base, sha, ...DIFF_OPTIONS, `-U${WHOLE_FILE}`, "--", ...(oldPath ? [oldPath, path] : [path])], DIFF_MAX_BYTES);
  } catch (err) {
    if (err instanceof GitError && err.kind === "too-large") return of(fileDiff("working", path, oldPath, [], { tooLarge: true }));
    throw err;
  }
  const parsed = parseUnifiedDiff(out);
  const binary = () => imageDiff(dir, of(fileDiff("working", path, oldPath, [], { binary: true })), base);
  if (parsed.binary) return binary();
  if (parsed.lines.length) return of(fileDiff("working", path, oldPath, parsed.lines));
  // No text change (a pure rename, a mode change): the file as the commit has it.
  let text: string | null = null;
  try {
    text = await git(dir, ["show", `${sha}:./${path}`], DIFF_MAX_BYTES);
  } catch (err) {
    if (err instanceof GitError && err.kind === "too-large") return of(fileDiff("working", path, oldPath, [], { tooLarge: true }));
  }
  if (text !== null && text.includes("\0")) return binary();
  return of(fileDiff("working", path, oldPath, text ? asLines(text, "context") : []));
}
