import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { SelectionResult, TaskPatchPart } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import type { FeatureHost } from "../../core/feature.js";
import { git } from "../repository/git.js";
import { parseGit, snapshot } from "./rehearsal.js";

const conflict = (reason = "预演已过期") => new HostError("conflict", reason + "。请重新预演并核对选择。");
const exists = (path: string) => stat(path).then(() => true, e => { if (e.code !== "ENOENT") throw e; return false; });
const diff = ["diff", "--no-ext-diff", "--no-textconv", "--relative", "--no-renames", "--full-index", "--src-prefix=a/", "--dst-prefix=b/", "--unified=3"];

// Apply at exact HEAD coordinates, accounting for earlier staged insertions/deletions. Never search
// for similar text or use the working file as the source of a blob.
function assemble(content: string, selected: TaskPatchPart[], staged: ReturnType<typeof parseGit>) {
  if (/[\r\0\uFFFD]/.test(content) || !content.endsWith("\n")) throw conflict("只支持完整的 UTF-8 文本行");
  const lines = content.split("\n");
  for (const p of [...selected].reverse()) {
    const changes = p.patch.slice(0, -1).split("\n");
    const old = changes.filter(l => l.startsWith("-")).map(l => l.slice(1));
    const added = changes.filter(l => l.startsWith("+")).map(l => l.slice(1));
    let offset = p.line - 1;
    for (const s of staged) {
      if (!s.line || s.line < p.line + Math.max(1, old.length) && s.line + Math.max(1, s.old.length) > p.line) throw conflict("片段与已有暂存重叠");
      if (s.line < p.line) offset += s.added.length - s.old.length;
    }
    if (offset < 0 || offset >= lines.length || old.some((s, i) => s !== lines[offset + i])) throw conflict("原文无法安全分离");
    lines.splice(offset, old.length, ...added);
  }
  return lines.join("\n");
}

export async function selection(host: Pick<FeatureHost<"gitReview">, "gitReview">, workspace: string, body: Record<string, unknown>): Promise<SelectionResult> {
  const { task, selected, revision, message, worktree, confirm } = body;
  if (typeof task !== "string" || worktree !== undefined && typeof worktree !== "string" || !Array.isArray(selected) || !selected.length ||
    typeof revision !== "string" || !revision || typeof message !== "string" || !message.trim() || message.length > 4096 || message.includes("\0")) throw conflict("请选择片段并填写提交说明");
  const read = () => host.gitReview.rehearsal(workspace, task, worktree);
  const r = await read();
  if (r.revision !== revision) throw conflict();
  const pieces = r.parts.filter(p => p.selectable && selected.includes(p.selectable));
  if (pieces.length !== selected.length) throw conflict("不能提交未匹配、重复或已有暂存的片段");
  const cwd = r.root;
  const path = async (name: string) => resolve(cwd, (await git(cwd, ["rev-parse", "--git-path", name])).trim());
  for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer", "hooks/pre-commit", "hooks/prepare-commit-msg", "hooks/commit-msg", "hooks/post-commit"]) {
    if (await exists(await path(name))) throw conflict("仓库有提交钩子或进行中的 Git 操作，请在 Git 中处理");
  }
  if (await git(cwd, ["ls-files", "--unmerged"])) throw conflict("仓库仍有冲突");
  const index = await path("index"), lock = index + ".lock";
  const scratch = await mkdtemp(join(dirname(index), "amo-select-"));
  const draft = join(scratch, "draft"), kept = join(scratch, "kept"), blob = join(scratch, "blob");
  const env = { ...process.env, GIT_INDEX_FILE: draft };
  const run = (...args: string[]) => git(cwd, args, undefined, undefined, env);
  let locked = false;
  try {
    if (confirm === undefined) {
      const objects = join(scratch, "objects");
      await mkdir(objects);
      Object.assign(env, { GIT_ALTERNATE_OBJECT_DIRECTORIES: await path("objects"), GIT_OBJECT_DIRECTORY: objects });
    }
    await run("read-tree", r.head);
    await copyFile(index, kept);
    const before = await snapshot(cwd);
    if (before.head !== r.head || before.branch !== r.branch || createHash("sha256").update(await readFile(kept)).digest("hex") !== before.index) throw conflict();
    const staged = parseGit(before.staged);
    const prefix = (await run("rev-parse", "--show-prefix")).replace(/\r?\n$/, "");
    for (const file of new Set(pieces.map(p => p.path))) {
      const picked = pieces.filter(p => p.path === file);
      for (const target of [draft, kept]) {
        env.GIT_INDEX_FILE = target;
        const entry = /^(100(?:644|755)) ([a-f0-9]+) 0\t([^\0]+)\0$/.exec(await run("ls-files", "-s", "-z", "--", file));
        if (!entry || entry[3] !== file) throw conflict("仅可分离已跟踪普通文件的文本改动");
        const original = await run("cat-file", "blob", entry[2]!);
        await writeFile(blob, assemble(original, picked, target === kept ? staged.filter(p => p.path === file) : []));
        const hash = (await run("hash-object", "-w", "--no-filters", blob)).trim();
        await run("update-index", "--cacheinfo", entry[1]!, hash, prefix + file);
      }
    }
    env.GIT_INDEX_FILE = draft;
    const patch = await run(...diff, "--cached", r.head, "--", ".");
    const actual = parseGit(patch);
    if (!actual.length || actual.length !== pieces.length || actual.some((a, i) => a.path !== pieces[i]!.path || a.line !== pieces[i]!.line || a.patch !== pieces[i]!.patch)) throw conflict("实际补丁无法按选择安全分离");
    const tree = (await run("write-tree")).trim();
    env.GIT_INDEX_FILE = kept;
    const pending = await run(...diff, "--cached", tree, "--", ".");
    const remaining = await run(...diff, "--", ".");
    const content = (s: string) => JSON.stringify(parseGit(s).map(p => [p.path, p.patch]));
    if (content(pending) !== content(before.staged)) throw conflict("不能完整保留原暂存");
    const token = createHash("sha256").update(JSON.stringify([revision, tree, patch, message, selected])).digest("hex");
    if (confirm === undefined) {
      if ((await snapshot(cwd)).hash !== before.hash) throw conflict();
      return { token, patch };
    }
    if (confirm !== token) throw conflict();
    const commit = (await run("commit-tree", tree, "-p", r.head, "-m", message.trim())).trim();
    const handle = await open(lock, "wx").catch(() => { throw conflict("暂存区正被占用"); });
    locked = true;
    try { await handle.writeFile(await readFile(kept)); await handle.sync(); } finally { await handle.close(); }
    if ((await read()).revision !== revision || createHash("sha256").update(await readFile(index)).digest("hex") !== before.index ||
        (await git(cwd, ["symbolic-ref", "HEAD"])).trim() !== "refs/heads/" + r.branch) throw conflict();
    const ref = "refs/heads/" + r.branch;
    await git(cwd, ["update-ref", "-m", "commit: " + message.split("\n")[0], ref, commit, r.head]);
    try { await rename(lock, index); locked = false; }
    catch {
      await git(cwd, ["update-ref", ref, r.head, commit]).catch(() => { throw new HostError("conflict", "分支已变化，请检查提交 " + commit + " 和原暂存，勿重复提交。"); });
      throw conflict("暂存区更新失败，已还原分支");
    }
    const after = await snapshot(cwd, before.names).catch(() => undefined);
    return { token, patch, commit, verified: after?.head === commit && after.staged === pending && after.unstaged === remaining && after.filesHash === before.filesHash };
  } finally {
    if (locked) await rm(lock, { force: true });
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}
