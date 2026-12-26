import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export const projectVersionFile = "ProjectSettings/ProjectVersion.txt";
export const projectMarkers = [projectVersionFile, "Packages/manifest.json"] as const;
export const markerGlob = ":(glob)**/" + projectVersionFile;
export const markerDirectories = (markers: string[]) => markers.filter(m => m.endsWith(projectVersionFile)).map(m => m.slice(0, -projectVersionFile.length));
export const projectInputs = ["Assets", "Packages", "ProjectSettings"];

// Delivery and editor workers must hash the same ignored inputs, including nested projects.
export function unitySnapshotInputs(root: string, repo: string, tracked: (glob: string) => string[]) {
  const nested = markerDirectories(tracked(markerGlob));
  const inputs = unityRoots(root, false, nested).flatMap(project =>
    projectInputs.map(dir => relative(root, join(project, dir)).replaceAll("\\", "/")));
  for (const dir of localHints(repo).fixturePaths) {
    const local = relative(root, join(repo, dir));
    if (local && local !== ".." && !local.startsWith(".." + sep) && !isAbsolute(local)) inputs.push(local.replaceAll("\\", "/"));
  }
  return inputs;
}

/** Absent or exited is undefined. An unreadable instance can never establish that the tree is free. */
export function editorInstance(project: string): number | null | undefined {
  const file = join(project, "Library", "EditorInstance.json");
  try {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info) return;
    if (!info.isFile() || info.size > 64 * 1024) return null;
    const pid = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")).process_id;
    if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) return null;
    try { process.kill(pid, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return; }
    return pid;
  } catch { return null; }
}

const skip = new Set([".git", "library", "node_modules", "temp", "logs", "obj", "build", "dist"]);
const probeCache = new Map<string, { until: number; roots: string[] }>();

export function inside(root: string, path: string) {
  const dir = relative(root, path);
  return dir !== ".." && !dir.startsWith(".." + sep) && !isAbsolute(dir);
}

export function literalDirectory(path: unknown): path is string {
  return typeof path === "string" && path.length <= 300 && path.split("/").every(part =>
    !!part && part === part.trim() && !/[. ]$|^\.(?:git|amo)$|[\\:*?"<>|\x00-\x1f]/i.test(part));
}

// Discovery hints never authorize a checkout or decide which files to remove from a delivery.
export function localHints(root: string): { projectPaths: string[]; fixturePaths: string[] } {
  const file = join(root, ".amo", "acceptance.json");
  if (!existsSync(file)) return { projectPaths: [], fixturePaths: [] };
  const path = realpathSync.native(file);
  if (!inside(root, path) || lstatSync(path).size > 65536) throw new Error("无法读取工程配置。");
  const hints = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  const dirs = (items: unknown) => {
    if (items === undefined) return [];
    if (!Array.isArray(items) || items.length > 32 || !items.every(literalDirectory)) throw new Error("请核对 .amo/acceptance.json 的相对目录。");
    return items as string[];
  };
  return { projectPaths: dirs(hints.projectPaths), fixturePaths: dirs(hints.fixturePaths) };
}

export function childDirectories(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory() && !skip.has(e.name.toLowerCase()) && !e.name.startsWith(".")).map(e => e.name);
}

export function hasProjectMarkers(directory: string): boolean {
  return projectMarkers.every(marker => existsSync(join(directory, marker)));
}

export function physicalProject(root: string, candidate: string): string | undefined {
  if (!inside(root, candidate) || !existsSync(candidate)) return;
  const actual = realpathSync.native(candidate);
  if (inside(root, actual) && hasProjectMarkers(actual)) return actual;
}

// Only hints in roles/tool lists may use the short cache. Acquisition, reuse and snapshots re-probe.
export function unityRoots(path: string, cached = false, additional: string[] = []): string[] {
  const hit = cached && probeCache.get(path);
  if (hit && hit.until > Date.now()) return hit.roots;
  const root = realpathSync.native(path);
  const children = childDirectories(root);
  const hints = localHints(root);
  const roots = [...new Set(["", ...children, ...hints.projectPaths, ...additional].flatMap(dir => {
    const project = physicalProject(root, resolve(root, dir));
    return project ? [project] : [];
  }))];
  if (cached) {
    if (probeCache.size >= 128) probeCache.delete(probeCache.keys().next().value!);
    probeCache.set(path, { until: Date.now() + 3000, roots });
  }
  return roots;
}
