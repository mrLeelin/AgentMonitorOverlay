import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { copyFile, link, lstat, mkdir, open, realpath, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { isObjectId } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { snapshotIndexEntry } from "./snapshot.js";
import { verifySparseContent, type SparseFile } from "./sparse-content.js";
import { pathBatches, sparseGit, visitSparseTree, type SparseEntry } from "./sparse-git.js";
import { normalizeSparsePaths } from "./sparse-input.js";

type Input = { project: string; cwd: string; baseCommit: string };
type Change = { path: string; hash: string | null; base?: SparseEntry };
const conflict = (message: string) => new HostError("conflict", message);
const changed = () => conflict("交付版本或目标分支已变化，请重新核对后再采用。");
export class LocalFileConflict extends HostError {
  constructor(message: string) { super("conflict", message); }
}
const occupied = (path: string) => new LocalFileConflict("原工程同一路径已有改动，请让负责人核对后重新交付：" + path);
const invalid = (path: string) => conflict("文件路径越界、包含链接或无法安全写回，请核对：" + path);
const names = (text: string) => text.split("\0").filter(Boolean);
const statOrMissing = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error;
  return null;
});

async function checkout(folder: string) {
  const cwd = await realpath(folder);
  const [top, shared, gitdir, head, branch] = (await sparseGit(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel",
    "--git-common-dir", "--absolute-git-dir", "HEAD", "--abbrev-ref", "HEAD"])).trimEnd().split(/\r?\n/);
  if (!top || !shared || !gitdir || !isObjectId(head) || !branch) throw changed();
  const [root, common, admin] = await Promise.all([realpath(top), realpath(shared), realpath(gitdir)]);
  const within = relative(root, cwd).split(sep).join("/");
  if (within === ".." || within.startsWith("../") || isAbsolute(within)) throw invalid(folder);
  return { cwd, root, common, admin, head, branch, within };
}

// Resolve every existing component, including a nested repository's administrative
// file. Neither its files nor a junction to a sibling belong to this checkout.
async function inspect(root: string, path: string, created?: string[]) {
  if (relative(root, await realpath(root))) throw invalid(path);
  const parts = path.split("/");
  let dir = root;
  for (const part of parts.slice(0, -1)) {
    dir = join(dir, part);
    let info = await statOrMissing(dir);
    if (!info) {
      if (!created) return null;
      await mkdir(dir);
      created.push(dir);
      info = await lstat(dir);
    }
    if (!info.isDirectory() || relative(dir, await realpath(dir)) || await statOrMissing(join(dir, ".git"))) throw invalid(path);
  }
  const file = join(root, path), info = await statOrMissing(file);
  if (info && (!info.isFile() || info.nlink !== 1 || relative(file, await realpath(file)))) throw invalid(path);
  return info;
}

async function fingerprint(file: string, before: Stats | null) {
  if (!before) return null;
  const same = (other: Stats) => before.isFile() && other.isFile() && before.ino === other.ino && before.dev === other.dev &&
    before.size === other.size && before.mtimeMs === other.mtimeMs && before.ctimeMs === other.ctimeMs;
  const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!same(await fd.stat())) throw changed();
    const hash = createHash("sha256").update(String(before.mode) + "\0");
    for await (const bytes of fd.createReadStream({ autoClose: false })) hash.update(bytes);
    if (!same(await lstat(file))) throw changed();
    return hash.digest("hex");
  } finally { await fd.close(); }
}

const fileHash = async (root: string, path: string) => fingerprint(join(root, path), await inspect(root, path));

async function entries(cwd: string, commit: string, paths: string[]) {
  const exact = new Set(paths);
  const files = new Map<string, SparseEntry>();
  await visitSparseTree(cwd, commit, paths, (path, file) => {
    if (!exact.has(path) || !/^100(644|755)$/.test(file.mode)) throw invalid(path);
    files.set(path, file);
    return true;
  });
  return files;
}

async function index(cwd: string, paths: string[]) {
  const exact = new Set(paths);
  const files = new Map<string, ReturnType<typeof snapshotIndexEntry>>();
  for (const batch of pathBatches(paths)) {
    for (const row of names(await sparseGit(cwd, ["--literal-pathspecs", "ls-files", "-vs", "-z", "--", ...batch]))) {
      const entry = snapshotIndexEntry(row);
      if (!exact.has(entry.path) || entry.tag !== "H" || entry.stage !== "0" || !/^100(644|755)$/.test(entry.mode)) throw invalid(entry.path);
      files.set(entry.path, entry);
    }
  }
  return files;
}

async function plan({ project, cwd, baseCommit }: Input) {
  if (!isObjectId(baseCommit)) throw changed();
  const [target, source] = await Promise.all([checkout(project), checkout(cwd)]);
  if (relative(target.common, source.common) || !relative(source.root, target.root) || !relative(source.admin, target.admin) ||
      source.within !== target.within || relative(dirname(source.admin), join(source.common, "worktrees"))) throw changed();
  const prefix = source.within ? source.within + "/" : "";
  const [tracked, extra, flags, worktrees] = await Promise.all([
    sparseGit(source.root, ["diff", "--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", "-z", baseCommit, "--"]),
    sparseGit(source.root, ["ls-files", "--others", "--exclude-standard", "-z"]),
    sparseGit(source.root, ["ls-files", "-v", "-z"]),
    sparseGit(target.root, ["worktree", "list", "--porcelain", "-z"]),
    source.head !== baseCommit && sparseGit(source.root, ["merge-base", "--is-ancestor", baseCommit, source.head]).catch(() => { throw changed(); }),
  ]);
  const registered = names(worktrees).filter(row => row.startsWith("worktree ")).map(row => row.slice(9));
  if (![source.root, target.root].every(root => registered.some(dir => !relative(root, dir)))) throw changed();
  if (/(?:^|\0)[a-zM] /.test(flags) || /(?:^|\0)S /.test(flags) &&
      (await sparseGit(source.root, ["config", "--bool", "--default", "false", "--get", "core.sparseCheckout"])).trim() !== "true") {
    throw conflict("工作树存在隐藏改动或未解决的冲突，请核对后重新交付。");
  }
  const untracked = new Set(names(extra));
  const paths = [...new Set([...names(tracked), ...untracked])].map(file => {
    const path = file.slice(prefix.length);
    if (!file.startsWith(prefix) || path.includes("\uFFFD") || normalizeSparsePaths([path])[0] !== path) throw invalid(file);
    return path;
  }).sort();
  if (new Set(paths.map(path => path.toLowerCase())).size !== paths.length) throw conflict("交付路径存在大小写冲突。");
  const [base, staged] = await Promise.all([entries(source.cwd, baseCommit, paths), index(source.cwd, paths)]);
  const changes: Change[] = [];
  for (const path of paths) {
    const original = base.get(path), entry = staged.get(path);
    if (entry && (original?.mode ?? "100644") !== entry.mode) throw invalid(path);
    const hash = await fileHash(source.cwd, path);
    if (hash === null && !original) throw changed();
    if (!entry && hash && !untracked.has(prefix + path)) throw invalid(path);
    changes.push({ path, hash, base: original });
  }
  const digest = createHash("sha256").update(JSON.stringify([source.cwd, source.admin, source.head, target.cwd, target.admin, target.branch, baseCommit, changes])).digest("hex");
  return { source, target, changes, paths, digest };
}

export async function previewLocalApply(input: Input): Promise<{ digest: string; paths: string[] }> {
  const { digest, paths } = await plan(input);
  return { digest, paths };
}

// Applying a delivery leaves local edits. The next independent task checks out a commit,
// so only that commit's contents can satisfy the prerequisite, regardless of staging.
export async function commitContainsDelivery(input: Input, digest: string, commit: string): Promise<boolean> {
  const candidate = await plan(input);
  if (candidate.digest !== digest || candidate.target.head !== commit) return false;
  const files = await entries(candidate.target.cwd, commit, candidate.paths);
  const verify: SparseFile[] = [];
  for (const { path, base, hash } of candidate.changes) {
    const entry = files.get(path);
    if (!hash) {
      if (entry) return false;
      continue;
    }
    const disk = await inspect(candidate.source.cwd, path);
    if (!disk || !entry || entry.mode !== (base?.mode ?? "100644")) return false;
    verify.push({ path, entry, disk });
  }
  await verifySparseContent(candidate.source.cwd, commit, verify);
  return true;
}

// Keep the person's index untouched. Verify the target commit, its index *and* the
// actual bytes on disk, including ignored files at newly added paths and LFS assets.
async function preflight({ target, paths, changes }: Awaited<ReturnType<typeof plan>>) {
  const [head, staged] = await Promise.all([entries(target.cwd, target.head, paths), index(target.cwd, paths)]);
  const verify: SparseFile[] = [], writes: (Change & { before: string | null })[] = [];
  for (const change of changes) {
    const { path, hash, base } = change;
    const disk = await inspect(target.cwd, path), before = await fingerprint(join(target.cwd, path), disk);
    if (before === hash) continue;
    const current = head.get(path), entry = staged.get(path);
    if (base?.oid !== current?.oid || base?.mode !== current?.mode || base?.oid !== entry?.object || base?.mode !== entry?.mode ||
        !!base !== !!disk || (disk && process.platform !== "win32" && !!(disk.mode & 0o111) !== (entry?.mode === "100755"))) throw occupied(path);
    if (base && disk) verify.push({ path, entry: base, disk });
    writes.push({ ...change, before });
  }
  try { await verifySparseContent(target.cwd, target.head, verify); }
  catch (error) {
    const path = error instanceof HostError && verify.find(item => error.message.endsWith("：" + item.path))?.path;
    throw new LocalFileConflict("原工程存在与交付重叠的本地修改，请让负责人核对后重新交付。" + (path ? "涉及文件 " + path : ""));
  }
  return { writes, index: JSON.stringify([...staged.values()]) };
}

// The directory doubles as a cross-process lock. A crash between moving the old
// file and installing the new one must block retries, even for empty deliveries.
async function reserve(target: Awaited<ReturnType<typeof checkout>>) {
  const [admin, root] = await Promise.all([lstat(target.admin), lstat(target.root)]);
  const dir = join(admin.dev === root.dev ? target.admin : target.root, ".amo-local-apply");
  try { await mkdir(dir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw conflict("原工程正在写回或上次写回中断，请勿重复采用。若已中断，请核对备份目录和 files.json：" + dir);
    }
    throw conflict("无法建立写回备份目录，请检查原工程权限。");
  }
  return dir;
}

export async function applyLocalDelivery(input: Input & { digest: string }, guard: () => void, finalize?: () => void): Promise<void> {
  guard();
  const delivery = await plan(input);
  if (delivery.digest !== input.digest) throw changed();
  const { target, source } = delivery, root = target.cwd;
  const scratch = await reserve(target);
  let retain = false;
  try {
    const { writes, index: originalIndex } = await preflight(delivery);
    guard();
    if (!writes.length) {
      const final = await plan(input);
      if (final.digest !== input.digest || final.target.head !== target.head || (await preflight(final)).writes.length) throw changed();
      guard();
      finalize?.();
      return;
    }
    const journal = join(scratch, "files.json"), dirs: string[] = [];
    const steps = writes.map(({ path, before, hash }, i) => ({
      path, before, hash, file: join(root, path), backup: join(scratch, i + ".old"), staged: join(scratch, i + ".new"), moved: false, installed: false,
    }));
    try {
      await writeFile(journal, JSON.stringify({ root, digest: input.digest, files: steps.map(({ file, backup, staged, before, hash }) =>
        ({ file, backup, staged, before, hash })) }, null, 2), { flag: "wx", flush: true });
      for (const { path, hash, staged } of steps) {
        if (hash === null) continue;
        await inspect(source.cwd, path);
        await copyFile(join(source.cwd, path), staged, constants.COPYFILE_EXCL);
        if (await fingerprint(staged, await lstat(staged)) !== hash) throw changed();
      }
      const latest = await plan(input);
      if (latest.digest !== input.digest || latest.target.head !== target.head ||
          JSON.stringify((await preflight(latest)).writes) !== JSON.stringify(writes)) throw changed();
      for (const step of steps) {
        guard();
        const { path, file, backup, staged, hash, before } = step;
        const disk = await inspect(root, path, dirs);
        if (before === null && disk) throw occupied(path);
        if (before !== null) {
          await rename(file, backup);
          step.moved = true;
          if (await fingerprint(backup, await lstat(backup)) !== before) throw occupied(path);
        }
        // link is create-only. A concurrent write to a newly added or just moved
        // path cannot be silently replaced by rename on Windows or on POSIX.
        if (hash !== null) {
          await link(staged, file);
          step.installed = true;
          await unlink(staged);
        }
      }
      const final = await plan(input);
      if (final.digest !== input.digest || final.target.head !== target.head) throw changed();
      if (JSON.stringify([...(await index(root, final.paths)).values()]) !== originalIndex) throw conflict("原工程暂存状态变化，请核对后重试。");
      for (const { path, hash } of final.changes) if (await fileHash(root, path) !== hash) throw occupied(path);
      for (const { backup, moved, path, before } of steps) {
        if (moved && await fingerprint(backup, await lstat(backup)) !== before) throw occupied(path);
      }
      guard();
      finalize?.();
    } catch (error) {
      for (const { moved, installed, path, file, hash, backup } of steps.reverse()) {
        if (!moved && !installed) continue;
        try {
          if (installed) {
            if (await fileHash(root, path) !== hash) throw occupied(path);
            await unlink(file);
          }
          if (moved) {
            await inspect(root, path);
            await link(backup, file);
            await unlink(backup);
          }
        } catch { retain = true; }
      }
      for (const dir of dirs.reverse()) await rmdir(dir).catch(() => {});
      if (retain) throw conflict("写回时发现并发修改，已停止。请核对原工程和保留的备份目录：" + scratch);
      throw error;
    } finally {
      if (!retain) {
        for (const file of [journal, ...steps.flatMap(step => [step.backup, step.staged])]) await unlink(file).catch(() => {});
      }
    }
  } catch (error) {
    if (!(error instanceof HostError) && (error as NodeJS.ErrnoException)?.syscall) throw conflict("原工程或交付文件被占用、路径变化或不可写。请核对后重试。");
    throw error;
  } finally {
    if (!retain) await rmdir(scratch).catch(() => {});
  }
}
