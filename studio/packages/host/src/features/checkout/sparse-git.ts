import { execFile, spawn } from "node:child_process";
import { HostError } from "../../core/shared.js";
import { gitConfig } from "../repository/review-repository.js";

// Measuring a candidate must not materialize a partial clone's blobs. Explicit LFS downloads and
// submodule initialization also remain separate from expanding the list of checked out paths.
const config = ["--no-replace-objects", ...gitConfig, "-c", "core.longpaths=true", "-c", "core.quotepath=false", "-c", "submodule.recurse=false"];
export const sparseGitEnv = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
  GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_LFS_SKIP_SMUDGE: "1",
});
const options = (cwd: string) => ({
  cwd, windowsHide: true, timeout: 180_000,
  env: sparseGitEnv(),
});

export function sparseGit(cwd: string, args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("git", [...config, ...args], { ...options(cwd), encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
      (error, stdout, stderr) => error ? reject(new HostError("conflict", "无法核对或更新稀疏检出。 " + (stderr.trim() || error.message).slice(0, 500))) : resolve(stdout));
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

// Git for Windows has a command-line length limit. Literal paths containing brackets and spaces
// must round-trip unchanged even when the rules grew from several dispatches.
export function* pathBatches(paths: Iterable<string>) {
  let batch: string[] = [], length = 0;
  for (const path of paths) {
    if (length + path.length > 20_000 && batch.length) {
      yield batch;
      batch = [];
      length = 0;
    }
    batch.push(path);
    length += path.length + 24;
  }
  if (batch.length) yield batch;
}

export interface SparseEntry { mode: string; oid: string; bytes: number | null }

// Stop reading immediately at a project budget. Buffering the output of ls-tree before counting
// would turn a rejected whole-directory request into a large allocation on the Host.
export async function visitSparseTree(cwd: string, head: string, paths: Iterable<string>, visit: (path: string, entry: SparseEntry) => boolean) {
  for (const batch of pathBatches(paths)) {
    const complete = await new Promise<boolean>((resolve, reject) => {
      const child = spawn("git", [...config, "--literal-pathspecs", "ls-tree", "-rlz", head, "--", ...batch], options(cwd));
      let buffer = "", error = "", stop = false, failure: unknown;
      child.stdin.on("error", () => {});
      child.stdin.end();
      child.stderr.setEncoding("utf8").on("data", chunk => { if (error.length < 500) error += chunk; });
      child.stdout.setEncoding("utf8").on("data", chunk => {
        if (stop) return;
        const rows = (buffer + chunk).split("\0");
        buffer = rows.pop()!;
        try {
          for (const row of rows) {
            const tab = row.indexOf("\t");
            const [mode, , oid, size] = row.slice(0, tab).split(/ +/);
            if (tab < 0 || !mode || !oid || !size) throw new HostError("conflict", "无法解析检出路径的 Git 文件清单。");
            if (!visit(row.slice(tab + 1), { mode, oid, bytes: /^\d+$/.test(size) ? Number(size) : null })) {
              stop = true;
              break;
            }
          }
        } catch (err) { failure = err; stop = true; }
        if (stop) child.kill();
      });
      child.on("error", reject);
      child.on("close", code => {
        if (failure) reject(failure);
        else if (!stop && (code !== 0 || buffer)) reject(new HostError("conflict", "无法读取检出范围的 Git 清单，请核对本地提交。 " + error.trim().slice(0, 500)));
        else resolve(!stop);
      });
    });
    if (!complete) return false;
  }
  return true;
}
