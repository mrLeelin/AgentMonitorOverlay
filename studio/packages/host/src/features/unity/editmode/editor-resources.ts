import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { editorInstance, inside, projectInputs } from "../../unityproject/unity-project.js";

// Only compare physical inputs and editor state. Two games can live under one repository.
export function editorResources(project: string): string[] | null {
  try {
    const paths = new Set<string>(), visited = new Set<string>();
    project = realpathSync.native(project);
    for (const name of [...projectInputs, "Library", "Temp", "UserSettings"]) {
      const path = join(project, name);
      paths.add(existsSync(path) ? realpathSync.native(path) : path);
    }
    // Resolve local packages relative to the declaring manifest. A cycle is safe
    // to revisit once, but unbounded reads would block the Host's scheduling loop.
    let remaining = 4 * 1024 * 1024;
    const collect = (base: string, name: "manifest.json" | "packages-lock.json" | "package.json"): boolean => {
      const file = join(base, name);
      const size = statSync(file).size;
      if (size > 1024 * 1024 || (remaining -= size) < 0) return false;
      const manifest = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
      if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return false;
      const deps = manifest.dependencies;
      if (deps === undefined && name === "package.json") return true;
      if (!deps || typeof deps !== "object" || Array.isArray(deps)) return false;
      for (const entry of Object.values(deps)) {
        const dep = name === "packages-lock.json" ? (entry as { version?: unknown } | null)?.version : entry;
        if (typeof dep !== "string" || !dep.trim()) return false;
        if (!/^file:/i.test(dep)) continue;
        const local = decodeURIComponent(dep.slice(5));
        if (!local || /^[/\\]{2}/.test(local)) return false;
        const path = realpathSync.native(resolve(base, local));
        if (visited.has(path)) continue;
        paths.add(path);
        if (paths.size > 128) return false;
        visited.add(path);
        if (statSync(path).isDirectory() && !collect(path, "package.json")) return false;
      }
      return true;
    };
    const packages = join(project, "Packages");
    if (!collect(packages, "manifest.json")) return null;
    if (existsSync(join(packages, "packages-lock.json")) && !collect(packages, "packages-lock.json")) return null;
    return [...paths];
  } catch { return null; }
}

// The project path is still exclusive when no Editor is open. A live instance
// is an additional identity, never permission to bypass a project or input lock.
export function editorLocks(project: string) {
  return { heldPaths: editorResources(project), heldPid: editorInstance(project) };
}

export function editorConflicts() {
  const cache = new Map<string, ReturnType<typeof editorLocks>>();
  function current(project: string) {
    if (!cache.has(project)) cache.set(project, editorLocks(project));
    return cache.get(project)!;
  }
  type Target = { project: string } & Partial<ReturnType<typeof editorLocks>>;
  return (a: Target, b: Target) => {
    if (a.project === b.project) return true;
    const { heldPaths: left, heldPid: leftPid } = current(a.project);
    const { heldPaths: right, heldPid: rightPid } = current(b.project);
    if ([leftPid, a.heldPid, rightPid, b.heldPid].includes(null)) return true;
    if ([leftPid, a.heldPid].some(pid => pid !== undefined && (pid === rightPid || pid === b.heldPid))) return true;
    if (!left || !right || a.heldPaths === null || b.heldPaths === null) return true;
    const other = [...new Set([...right, ...(b.heldPaths ?? [])])];
    return [...new Set([...left, ...(a.heldPaths ?? [])])].some(x => other.some(y => inside(x, y) || inside(y, x)));
  };
}
