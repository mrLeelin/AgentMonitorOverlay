import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export const projectVersionFile = "ProjectSettings/ProjectVersion.txt";
export const projectMarkers = [projectVersionFile, "Packages/manifest.json"] as const;
export const markerGlob = ":(glob)**/" + projectVersionFile;
export const markerDirectories = (markers: string[]) => markers.filter(m => m.endsWith(projectVersionFile)).map(m => m.slice(0, -projectVersionFile.length));
export const projectInputs = ["Assets", "Packages", "ProjectSettings"];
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
