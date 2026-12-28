import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { isObjectId } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { gitConfig } from "../repository/review-repository.js";
import { snapshotIndexEntry } from "./snapshot.js";
import { normalizeSparsePaths } from "./sparse-input.js";
import { sparseGitEnv } from "./sparse-git.js";

type Request = { query: string; path?: string; kind?: "path" | "text"; limit?: number };
type Entry = { path: string; mode: string; object: string };
type State = "sparse" | "present" | "modified" | "deleted" | "unverified";
const conflict = () => new HostError("conflict", "无法核对本地 Git 提交或工作树，请检查本地对象是否齐全，或缩小搜索目录。");

// Never collect an entire large tree in the Host. Stop Git on the first extra match. Only bounded
// metadata commands use the ordinary string result. Neither stderr nor the grep input is logged.
function reader(cwd: string, signal: AbortSignal) {
  const env = sparseGitEnv();
  return (args: string[], input = "", record?: (row: string) => boolean) => new Promise<string>((resolve, reject) => {
    const child = spawn("git", ["--no-pager", "--no-replace-objects", "--literal-pathspecs", ...gitConfig, "-c", "submodule.recurse=false", ...args],
      { cwd, env, signal, windowsHide: true });
    let data = "", stopped = false, diagnostic = false;
    child.on("error", () => reject(conflict()));
    child.stderr.on("data", () => { diagnostic = true; });
    child.stdin.on("error", () => {}); // The reader may stop after a single page.
    child.stdin.end(input);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (stopped) return;
      data += chunk;
      if (record) {
        let start = 0, end: number;
        while ((end = data.indexOf("\0", start)) !== -1) {
          if (!record(data.slice(start, end))) {
            stopped = true;
            child.kill();
            return;
          }
          start = end + 1;
        }
        data = data.slice(start);
      }
      if (data.length > 1024 * 1024) { child.kill(); reject(conflict()); }
    });
    child.on("close", code => {
      if (stopped) return resolve("");
      if (code === 1 && args[0] === "grep" && !diagnostic && !data) return resolve("");
      // A partial clone can report missing blobs on stderr even after matching another file.
      if (code !== 0 || (record && (data || diagnostic))) return reject(conflict());
      resolve(data);
    });
  });
}

function treeEntry(row: string): Entry | undefined {
  const tab = row.indexOf("\t"), [mode, type, object] = row.slice(0, tab).split(" ");
  if (tab < 0 || type !== "blob" || !object || (mode !== "100644" && mode !== "100755")) return;
  return { path: row.slice(tab + 1), mode, object };
}

// Compare only small regular files to the committed blob, without invoking repository-supplied
// clean filters. A missing file inside the sparse rules is a deletion, even with skip-worktree.
async function localState(cwd: string, file: Entry, index: ReturnType<typeof snapshotIndexEntry> | undefined, excluded: boolean | undefined): Promise<State> {
  if (!index) return "deleted"; // Staged deletion, even if an untracked replacement exists.
  if (index.stage !== "0" || index.mode !== file.mode || index.object !== file.object) return "modified";
  try {
    const parts = file.path.split("/");
    let parent = cwd;
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part);
      if (!(await lstat(parent)).isDirectory()) return "unverified";
    }
    const full = join(cwd, file.path);
    const stat = await lstat(full);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512 * 1024) return "unverified";
    const handle = await open(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await handle.stat();
      if (opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size !== stat.size) return "unverified";
      const data = Buffer.alloc(stat.size + 1);
      if ((await handle.read(data)).bytesRead !== stat.size) return "unverified";
      const content = data.subarray(0, stat.size);
      const matches = (bytes: Buffer) => createHash(file.object.length === 64 ? "sha256" : "sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") === file.object;
      if (matches(content)) return "present";
      if (!content.includes(0) && content.includes("\r\n") && matches(Buffer.from(content.toString("latin1").replaceAll("\r\n", "\n"), "latin1"))) return "present";
      return "modified";
    } finally { await handle.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "unverified";
    if (index.tag.toUpperCase() !== "S") return "deleted";
    return excluded === undefined ? "unverified" : excluded ? "sparse" : "deleted";
  }
}

/** Searches one immutable HEAD under the caller's project. Worktree state annotates the hits;
 * local-only changes, untracked files and ignored files never become an additional search source. */
export async function searchSparseCheckout(cwd: string, request: Request, signal?: AbortSignal) {
  const { query, kind = "path", limit = 20 } = request;
  if (typeof query !== "string" || !query.trim() || query.length > 200 || /[\0\r\n]/.test(query) || (kind !== "path" && kind !== "text") ||
      !Number.isInteger(limit) || limit < 1 || limit > 50) throw new HostError("bad_request", "请提供 1 至 200 字的单行关键词、路径或正文类型及 1 至 50 条的结果上限。");
  const scope = request.path === undefined || request.path === "." ? "." : normalizeSparsePaths([request.path])[0]!;
  const timeout = AbortSignal.timeout(15_000), stop = signal ? AbortSignal.any([timeout, signal]) : timeout;
  const git = reader(cwd, stop);
  try {
    const revision = () => git(["rev-parse", "--show-prefix", "--verify", "HEAD^{commit}"]);
    stop.throwIfAborted();
    const version = await revision(), [prefix, head] = version.split(/\r?\n/);
    if (prefix === undefined || !head || !isObjectId(head)) throw conflict();
    const entries = new Map<string, Entry>(), paths: string[] = [];
    const search = query.replaceAll("\\", "/").toLowerCase();
    let truncated = false;
    const add = (path: string, file?: Entry) => {
      if (!path || path.includes("\uFFFD") || (scope !== "." && path !== scope && !path.startsWith(scope + "/"))) return true;
      try { if (normalizeSparsePaths([path])[0] !== path) return true; } catch { return true; }
      if (paths.length === limit) { truncated = true; return false; }
      paths.push(path);
      if (file) entries.set(path, file);
      return true;
    };
    if (kind === "path") {
      await git(["ls-tree", "-rz", head, "--", scope], "", row => {
        const file = treeEntry(row);
        if (!file || !file.path.toLowerCase().includes(search)) return true;
        return add(file.path, file);
      });
    } else {
      await git(["grep", "--no-full-name", "--no-textconv", "--no-recurse-submodules", "--threads=2", "-I", "-l", "-z", "-F", "-f", "-", head, "--", scope],
        query + "\n", row => !row.startsWith(head + ":") || add(row.slice(head.length + 1)));
      if (paths.length) for (const row of (await git(["ls-tree", "-rz", head, "--", ...paths])).split("\0")) {
        const file = treeEntry(row);
        if (file) entries.set(file.path, file);
      }
    }
    const matches: { path: string; state: State }[] = [];
    if (paths.length) {
      const rows = (await git(["ls-files", "-v", "-s", "-z", "--", ...paths])).split("\0").filter(Boolean).map(snapshotIndexEntry);
      const index = new Map(rows.map(entry => [entry.path, entry]));
      const skipped = rows.filter(row => row.tag.toUpperCase() === "S").map(row => prefix + row.path);
      const kept = skipped.length ? await git(["sparse-checkout", "check-rules", "-z"], skipped.join("\0") + "\0").then(out => new Set(out.split("\0")), () => undefined) : undefined;
      for (const path of paths) {
        const file = entries.get(path);
        if (file) matches.push({ path, state: await localState(cwd, file, index.get(path), kept && !kept.has(prefix + path)) });
        stop.throwIfAborted();
      }
    }
    if (await revision() !== version) throw new HostError("conflict", "检索期间项目版本发生变化，请重新搜索。");
    return { source: "HEAD" as const, head, kind, matches, truncated };
  } catch (error) {
    if (stop.aborted) throw new HostError("conflict", timeout.aborted ? "搜索超时，请用项目相对路径缩小范围。" : "已取消搜索。");
    throw error instanceof HostError ? error : conflict();
  }
}
