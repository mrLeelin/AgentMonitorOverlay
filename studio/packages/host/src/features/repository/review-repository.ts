import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

export const gitConfig = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

export const gitEnv = (env?: NodeJS.ProcessEnv) => ({ ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", ...env });

const MAX_CACHE = 256;
const rootCache = new Map<string, string>();

export function reviewGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  const run = () => execFileSync("git", [...gitConfig, ...args], {
    cwd, encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"], env: gitEnv(env),
  });
  try { return run(); }
  catch (error) {
    // Git for Windows can fail in its cmd launcher before the real git process starts.
    // Retry only a metadata read, once. A conflict, partial output or write must remain observable.
    const op = args[0] === "--literal-pathspecs" ? args[1] : args[0];
    const failure = error as { stderr?: string; stdout?: string; signal?: string };
    if (process.platform !== "win32" || !["ls-tree", "ls-files", "rev-parse", "merge-base"].includes(op ?? "") ||
        failure.signal || failure.stdout || String(failure.stderr ?? "").trim() !== "error launching git:") throw error;
    return run();
  }
}

export function reviewRef(cwd: string, ref = "HEAD"): string | null {
  try { return reviewGit(cwd, ["rev-parse", "--verify", `${ref}^{commit}`]).trim(); } catch { return null; }
}

export function reviewBranch(cwd: string): string | null {
  try { return reviewGit(cwd, ["symbolic-ref", "--quiet", "HEAD"]).trim(); } catch { return null; }
}

export function repository(cwd: string, flag: "--show-toplevel" | "--git-common-dir"): string {
  return realpathSync(reviewGit(cwd, ["rev-parse", "--path-format=absolute", flag]).trim());
}

export const reviewRoot = (cwd: string) => {
  const real = realpathSync(cwd);
  const cached = rootCache.get(real);
  if (cached && existsSync(join(real, ".git"))) return cached;
  if (cached) rootCache.delete(real);
  const root = repository(real, "--show-toplevel");
  // A nested project may acquire its own Git root while the outer repository continues to exist.
  if (!relative(real, root)) {
    if (rootCache.size >= MAX_CACHE) rootCache.delete(rootCache.keys().next().value!);
    rootCache.set(real, root);
  }
  return root;
};

export function withinReviewPath(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}
