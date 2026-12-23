import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { HostError } from "../../core/shared.js";

export const projectMarkers = ["ProjectSettings/ProjectVersion.txt", "Packages/manifest.json"] as const;
export const markerGlob = ":(glob)**/" + projectMarkers[0];
export const markerDirectories = (markers: string[]) => markers.filter(m => m.endsWith(projectMarkers[0])).map(m => m.slice(0, -projectMarkers[0].length));
export const projectInputs = ["Assets", "Packages", "ProjectSettings"];
const skip = new Set([".git", "library", "node_modules", "temp", "logs", "obj", "build", "dist"]);
const probeCache = new Map<string, { until: number; roots: string[] }>();

function inside(root: string, path: string) {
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

function physicalProject(root: string, candidate: string): string | undefined {
  if (!inside(root, candidate) || !existsSync(candidate)) return;
  const actual = realpathSync.native(candidate);
  if (inside(root, actual) && projectMarkers.every(marker => existsSync(join(actual, marker)))) return actual;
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

export function hasUnityEditorProject(path: string): boolean {
  try { return unityRoots(path, true).length > 0; } catch { return false; }
}

export function editorProject(path: string, projectPath?: string): string {
  try {
    const root = realpathSync.native(path);
    const roots = projectPath ? [physicalProject(root, resolve(root, projectPath))] : unityRoots(root);
    if (roots.length > 1) throw new HostError("bad_request", "有多个工程，请用 projectPath 指定本次要操作的工程目录。");
    const project = roots[0];
    if (project) return process.platform === "win32" ? project.toLowerCase() : project;
  } catch (error) { if (error instanceof HostError) throw error; }
  throw new HostError("bad_request", "请用 projectPath 指定当前登记目录内的实际 Unity 工程目录（含 ProjectSettings 和 Packages）。");
}
