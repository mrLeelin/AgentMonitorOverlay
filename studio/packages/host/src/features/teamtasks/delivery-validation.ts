import { execFile } from "node:child_process";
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

async function git(cwd: string, args: string[]) {
  const { stdout } = await run("git", [...gitConfig, "--no-replace-objects", ...args], {
    cwd, env: gitEnv({ GCM_INTERACTIVE: "never", GIT_NO_LAZY_FETCH: "1" }),
    windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8",
  });
  return stdout;
}

const diffOptions = ["--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=none", "--no-relative"];
async function edits(cwd: string, from: string, to: string) {
  const rows = (await git(cwd, ["diff", ...diffOptions, "--raw", "--no-abbrev", "-z", from, to, "--"])).split("\0");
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
  try {
    await git(cwd, ["diff", ...diffOptions, "--check", base, commit, "--"]);
  } catch {
    throw conflict("合入后的 Git 差异检查失败，请检查冲突标记、空白错误和目标版本后重试。");
  }
  try {
    const delivered = await edits(cwd, base, commit);
    if (!verifiedCommit && delivered.some(edit => !edit.doc))
      throw conflict("本次交付缺少对应版本的验证记录，请先完成验证。");
    if (verifiedCommit && verifiedCommit !== commit) {
      const drift = await edits(cwd, verifiedCommit, commit);
      const paths = new Set(delivered.map(edit => edit.file.toLowerCase()));
      if (drift.some(edit => paths.has(edit.file.toLowerCase())))
        throw conflict("合入后的交付文件与已验证版本不同，请按最新验收分支重新验证。");
      if (strict && drift.some(edit => !edit.doc))
        throw conflict("验收分支已有其他改动，请在最新合入版本上重新验证 Unity 工程。");
    }
    for (const { file, blob } of delivered) {
      if (!blob || !/(?:^|\/)(?:package\.json|manifest\.json|packages-lock\.json|[^/]+\.(?:asmdef|asmref))$/i.test(file)) continue;
      const data = await git(cwd, ["cat-file", "blob", blob]);
      try { JSON.parse(data.replace(/^\uFEFF/, "")); }
      catch { throw conflict(`合入后的 ${file} 不是有效的 JSON，请修正后重新提交。`); }
    }
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw conflict("读取合入版本失败，请检查 Git 对象和验证记录后重试。");
  }
}
