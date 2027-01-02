import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { HostError } from "../../core/shared.js";
import { gitConfig, gitEnv } from "../repository/review-repository.js";

const run = promisify(execFile);
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const conflict = (message: string) => new HostError("conflict", message);

type Candidate = {
  cwd: string;
  base: string;
  commit: string;
  /** The caller supplies this only after checking the frozen submission's verification receipts. */
  verifiedCommit?: string;
  /** Unity evidence cannot cover a new combination of code and assets. */
  strict?: boolean;
};

async function git(cwd: string, args: string[], objects?: string) {
  const env: NodeJS.ProcessEnv = gitEnv({ GCM_INTERACTIVE: "never", GIT_NO_LAZY_FETCH: "1" });
  for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) delete env[key];
  if (objects) {
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = JSON.stringify(objects);
    env.GIT_ATTR_NOSYSTEM = "1";
    env.GIT_CONFIG_NOSYSTEM = "1";
    env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
    delete env.GIT_CONFIG_PARAMETERS;
    delete env.GIT_CONFIG_COUNT;
  }
  try {
    const { stdout } = await run("git", [...gitConfig, "--no-replace-objects", ...args], {
      cwd, env, windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8",
    });
    return stdout;
  } catch (error) {
    const { code, killed } = error as { code?: number; killed?: boolean };
    // diff --check returns 2 for actual content findings. Missing objects, unsupported
    // options and timeouts must not send an already verified worker back for edits.
    if (!killed && code === 2 && args.includes("--check")) throw conflict("合入后的 Git 差异检查失败，请检查冲突标记或空白错误。");
    throw new HostError("runtime_error", killed ? "读取交付对象超时，请重试本次交付。" : "读取交付对象失败，请核对本地 Git 环境和版本记录后重试。");
  }
}

const diffOptions = ["--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=none", "--no-relative"];
async function edits(read: (args: string[]) => Promise<string>, from: string, to: string) {
  const rows = (await read(["diff", ...diffOptions, "--raw", "--no-abbrev", "-z", from, to, "--"])).split("\0");
  const result = [];
  for (let i = 0; i < rows.length - 1; i += 2) {
    const [, before, after, , blob] = /^:(\d+) (\d+) ([a-f0-9]+) ([a-f0-9]+) [AMDT]$/.exec(rows[i]!) ?? [];
    const file = rows[i + 1];
    if (!before || !after || !blob || !file || file.includes("\uFFFD")) throw conflict("无法核对验收版本中的文件变化，请检查 Git 记录。");
    const doc = [before, after].every(mode => mode === "000000" || mode === "100644") &&
      /^(?:(?:docs?|documentation)\/.+|readme|changelog)\.(?:md|rst|txt)$/i.test(file);
    result.push({ file, doc, blob: after === "100644" || after === "100755" ? blob : undefined });
  }
  return result;
}

/** Static checks on immutable Git objects only. Never run scripts supplied by the ticket or the merged project. */
export async function validateDeliveryCandidate({ cwd, base, commit, verifiedCommit, strict }: Candidate): Promise<void> {
  if (!oid.test(base) || !oid.test(commit) || (verifiedCommit !== undefined && !oid.test(verifiedCommit)))
    throw conflict("验收版本标识无效，请重新准备交付。");
  // --attr-source alone still reads .git/info/attributes and local config. Use
  // isolated metadata only, borrowing objects without fetching or checking out files.
  const objects = (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "objects"])).trimEnd();
  const dir = await mkdtemp(join(tmpdir(), "amo-delivery-meta-"));
  try {
    await git(dir, ["init", "-q", "--bare", "--template=", "--object-format=" + (commit.length === 64 ? "sha256" : "sha1")]);
    const read = (args: string[]) => git(dir, ["-c", "core.attributesFile=/dev/null", "--attr-source=" + commit, ...args], objects);
    await read(["diff", ...diffOptions, "--check", base, commit, "--"]);
    const delivered = await edits(read, base, commit);
    if (!verifiedCommit && delivered.some(edit => !edit.doc))
      throw conflict("本次交付缺少对应版本的验证记录，请先完成验证。");
    if (verifiedCommit && verifiedCommit !== commit) {
      const drift = await edits(read, verifiedCommit, commit);
      const paths = new Set(delivered.map(edit => edit.file.toLowerCase()));
      if (drift.some(edit => paths.has(edit.file.toLowerCase())))
        throw conflict("合入后的交付文件与已验证版本不同，请按最新验收分支重新验证。");
      if (strict && drift.some(edit => !edit.doc))
        throw conflict("验收分支已有其他改动，请在最新合入版本上重新验证 Unity 工程。");
    }
    for (const { file, blob } of delivered) {
      if (!blob || !/(?:^|\/)(?:package\.json|manifest\.json|packages-lock\.json|[^/]+\.(?:asmdef|asmref))$/i.test(file)) continue;
      const data = await read(["cat-file", "blob", blob]);
      try { JSON.parse(data.replace(/^\uFEFF/, "")); }
      catch { throw conflict(`合入后的 ${file} 不是有效的 JSON，请修正后重新提交。`); }
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
