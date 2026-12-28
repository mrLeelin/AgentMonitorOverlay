import { execFileSync } from "node:child_process";
import { relative, sep } from "node:path";
import { HostError } from "../../core/shared.js";
import type { Store } from "../../store/store.js";
import { workOrder } from "../../store/work-order.js";
import { markerDirectories, markerGlob, projectVersionFile } from "../unityproject/unity-project.js";
import { gitConfig } from "../repository/review-repository.js";
import { shellWorktree, worktreePathKey, type DirectWorktree } from "./registry.js";
import { pathBatches, sparseGitEnv } from "./sparse-git.js";

export const SPARSE_UNITY_REASON = "稀疏开发树禁止检出整个 Unity 工程、整个 Assets、关闭稀疏检出或启动 Unity。请只取需要的文件或子目录，编译和测试走共享 Unity 验收。";
export const SHARED_UNITY_REASON = "共享 Unity 验收工单的开发树不能直接启动 Unity。请由工单主控安排共享验收。";

// The approved order owns the Editor restriction, even while its plugin is disabled.
// A full checkout, a Unity marker or a team task on its own does not imply shared verification.
export function sharedUnityDevelopmentTree(store: Store, record: DirectWorktree | undefined): boolean {
  if (!record || record.kind !== "plane" || !record.taskId || !record.projectPath) return false;
  const order = workOrder(store, record.taskId);
  return !!order?.sharedVerification && order.workspaceId === record.workspaceId &&
    worktreePathKey(order.projectPath) === worktreePathKey(record.projectPath) &&
    (order.rootTaskId === record.taskId || order.hasMember(record.taskId));
}

// --with-tree also sees markers in a freshly created --no-checkout worktree with an empty index.
export function unityRoots(checkout: string, tree = "HEAD", requested?: string[]): string[] {
  const queries = new Set<string>();
  if (!requested) queries.add(markerGlob);
  for (const path of requested ?? []) {
    // The requested folder may contain a nested project. A direct asset reference instead needs
    // its ancestor's marker. Do not enumerate unrelated project roots on each dispatch.
    const folderMarker = (candidate: string) => ":(glob,icase)" + candidate.replace(/[\\[\]*?]/g, "\\$&") + "/**/" + projectVersionFile;
    queries.add(folderMarker(path));
    if (path.endsWith(".meta") && path.length > 5) queries.add(folderMarker(path.slice(0, -5)));
    for (const folder of path.matchAll(/(?:^|\/)(?:assets|packages)(?=\/|$)/gi)) {
      const root = path.slice(0, folder.index);
      queries.add(":(icase,literal)" + (root ? root + "/" : "") + projectVersionFile);
    }
  }
  const roots = new Set<string>();
  for (const batch of pathBatches(queries)) {
    const result = execFileSync("git", ["--no-replace-objects", ...gitConfig, "ls-files", "--with-tree=" + tree, "-z", "--", ...batch],
      { cwd: checkout, windowsHide: true, encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"], env: sparseGitEnv() });
    for (const marker of markerDirectories(result.split("\0"))) roots.add(marker.replace(/\/$/, ""));
  }
  return [...roots];
}

export function guardSparsePaths(checkout: string, within: string, paths: string[], tree = "HEAD") {
  if (!paths.length) return;
  guardUnityPaths(unityRoots(checkout, tree), within, paths);
}

export function guardUnityPaths(roots: string[], within: string, paths: string[]) {
  for (const path of paths) {
    const target = [within, path].filter(Boolean).join("/").replaceAll("\\", "/").replace(/^\/+|\/+$/g, "").toLowerCase();
    for (const root of roots) {
      const assets = (root ? root + "/Assets" : "Assets").toLowerCase();
      if (!target || assets === target || assets.startsWith(target + "/")) throw new HostError("bad_request", SPARSE_UNITY_REASON + " 路径：" + path);
    }
  }
}

// Only a direct reference to a metadata file can bring its asset into the checkout. Reversing an
// automatically added folder sidecar would otherwise expand every parent all the way up to Assets.
export function unitySparseCompanions(roots: string[], requested: string[]) {
  const folders = roots.flatMap(root => ["Assets", "Packages"].map(dir => root ? root + "/" + dir : dir))
    .sort((a, b) => b.length - a.length);
  const assets = new Set<string>(), metadata = new Set<string>();
  for (const path of requested) {
    const folder = folders.find(dir => path.startsWith(dir + "/"));
    if (!folder) continue;
    if (path.endsWith(".meta")) {
      const asset = path.slice(0, -5);
      if (asset && !asset.endsWith("/")) assets.add(asset);
    }
    const parts = path.split("/");
    for (let i = folder.split("/").length; i <= parts.length; i++) {
      const item = parts.slice(0, i).join("/");
      if (!item.endsWith(".meta")) metadata.add(item + ".meta");
    }
  }
  return { assets, metadata };
}

// Match the executable position, not e.g. a git grep for a Unity invocation.
function launchesUnity(command: string): boolean {
  for (const part of command.match(/(?:"[^"]*"|'[^']*'|[^"';|&\r\n])+/g) ?? []) {
    const tokens = part.toLowerCase().match(/"[^"]*"|'[^']*'|[^\s"']+/g);
    if (!tokens) continue;
    const words = tokens.map(word => word.replace(/^["']|["']$/g, ""));
    const tool = words[0]!.split(/[\\/]/).pop()!.replace(/\.exe$/, "");
    if (["powershell", "pwsh", "bash", "sh", "cmd"].includes(tool)) {
      const flag = words.findIndex(word => /^(?:-command|-c|-lc|\/c)$/.test(word));
      if (flag >= 0 && launchesUnity(flag + 2 === tokens.length ? words[flag + 1]! : tokens.slice(flag + 1).join(" "))) return true;
      continue;
    }
    let index = 0;
    if (tool === "start-process" || tool === "start") {
      const file = words.indexOf("-filepath");
      index = file >= 1 ? file + 1 : words[1] === "" ? 2 : 1;
    }
    if (!/(?:^|[\\/])unity(?:\.exe)?$/.test(words[index] ?? "")) continue;
    const args = words.slice(index + 1);
    if (!args.includes("--help") && !args.includes("--version") && !["help", "version", "list", "status"].includes(args[0] ?? "")) return true;
  }
  return false;
}

// For runtimes that also report command input before execution, check explicit executable paths
// and Start-Process as well. Avoid scanning unrelated file edits, tool descriptions and output.
export function sparseCommandProblem(store: Store, cwd: string | undefined, command?: string | null): string | undefined {
  if (!command) return;
  const launch = /\bunity\b/i.test(command) && launchesUnity(command);
  if (!launch && !/sparse-checkout|core\.sparsecheckout|unity(?:\.exe)?["']?\s+(?:open|batch|-)|-projectpath/i.test(command)) return;
  const record = shellWorktree(store, cwd);
  if (launch && sharedUnityDevelopmentTree(store, record)) return SHARED_UNITY_REASON;
  const roots = sparseUnityRoots(record);
  if (!roots.length) return;
  for (const part of command.toLowerCase().split(/[\r\n;|]/)) {
    if (/(?:^|[\s&\\/"'])(?:unity(?:\.exe)?["']?\s+(?:open\b|batch\b|-(?:batchmode|projectpath|executemethod)\b)|unity\.exe["']?.*?-(?:argumentlist|projectpath|batchmode)\b)/.test(part)) return SPARSE_UNITY_REASON;
    if (!/\bgit(?:\.exe)?["']?\s/.test(part)) continue;
    if (/\bsparse-checkout\s+(disable|init)\b|\bconfig\b.*\bcore\.sparsecheckout\b[\s=]+(?:false|off|0)/.test(part)) return SPARSE_UNITY_REASON;
    const add = /\bsparse-checkout\s+(?:set|add)\b(.*)/.exec(part);
    if (!add) continue;
    for (const token of add[1]!.match(/'[^']*'|"[^"]*"|[^\s]+/g) ?? []) {
      if (token === "--stdin" || token === "--cone") return SPARSE_UNITY_REASON;
      if (token.startsWith("--")) continue;
      const path = token.replace(/['"]/g, "").replaceAll("\\", "/").replace(/^(\.\/|\/)+|\/+$/g, "");
      if (!path || path === "." || /[*?[]/.test(path) || roots.some((root) => {
        const assets = (root ? root + "/assets" : "assets").toLowerCase();
        return assets === path || assets.startsWith(path + "/");
      })) return SPARSE_UNITY_REASON;
    }
  }
}

const MAX_UNITY_ROOTS_CACHE = 128;
const sparseUnityRootsCache = new Map<string, string[]>();

export function sparseUnityRoots(record: DirectWorktree | undefined): string[] {
  if (!record || (!record.sparse && record.kind !== "plane" && record.kind !== "lead")) return [];
  try {
    if (!record.sparse && execFileSync("git", ["--no-replace-objects", ...gitConfig, "config", "--bool", "--default", "false", "--get", "core.sparseCheckout"],
      { cwd: record.checkout, windowsHide: true, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"], env: sparseGitEnv() }).trim() !== "true") return [];
    const head = execFileSync("git", ["--no-replace-objects", ...gitConfig, "rev-parse", "--verify", "HEAD^{commit}"],
      { cwd: record.checkout, windowsHide: true, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"], env: sparseGitEnv() }).trim();
    const within = relative(record.checkout, record.cwd).split(sep).join("/");
    const key = `${worktreePathKey(record.checkout)}\0${head}\0${within}`;
    const cached = sparseUnityRootsCache.get(key);
    if (cached) return cached;
    const roots = unityRoots(record.checkout, head).filter((root) => !within || root === within || root.startsWith(within + "/"));
    if (sparseUnityRootsCache.size >= MAX_UNITY_ROOTS_CACHE) sparseUnityRootsCache.delete(sparseUnityRootsCache.keys().next().value!);
    sparseUnityRootsCache.set(key, roots);
    return roots;
  } catch {
    return [];
  }
}
