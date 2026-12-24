import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { HostError } from "../../core/shared.js";
import { childDirectories, inside, localHints, markerDirectories, markerGlob, physicalProject, projectInputs, projectMarkers, unityRoots } from "../unityproject/unity-project.js";

// Use file references as discovery hints, never as write authority. A shared dependency keeps the editor available.
export function taskProjects(path: string, task?: { title: string; description?: string | null; firstMessage?: string | null } | null, allowAmbiguous = false): string[] {
  const root = realpathSync.native(path);
  const refs = ((task?.title ?? "") + "\n" + (task?.description ?? "") + "\n" + (task?.firstMessage ?? "")).replaceAll("\\", "/");
  const targets = new Set<string>(), matches = new Set<string>();
  for (const m of refs.matchAll(/(?:^|[\s"'`(（，：])((?:[\p{L}\p{N}_.-]+\/)+[\p{L}\p{N}_.-]+\.[a-z0-9]+)\b/gimu)) {
    if (targets.size >= 32) break;
    let dir = resolve(root, m[1]!);
    if (!inside(root, dir) || !existsSync(dir)) continue;
    dir = realpathSync.native(dir);
    if (!inside(root, dir)) continue;
    targets.add(dir);
    for (let parent = dirname(dir); inside(root, parent); parent = dirname(parent)) {
      const project = physicalProject(root, parent);
      if (project) {
        if (project !== root || projectInputs.includes(relative(project, dir).split(sep)[0]!)) matches.add(project);
        break;
      }
      if (parent === root) break;
    }
  }
  if (matches.size) return [...matches];
  const roots = unityRoots(root, true);
  if (!task || !roots.length || /\b(?:Unity|EditMode|PlayMode)\b|\.(?:prefab|unity|asmdef|asmref)\b/i.test(refs)) return roots;
  // A project marker is not a declaration that every sibling application needs its editor.
  const applications = ["package.json", "go.mod", "pyproject.toml", "Cargo.toml", "pom.xml", "project.godot"];
  const app = (dir: string) => applications.some(marker => existsSync(join(dir, marker)));
  if (roots.includes(root) && [...targets].some(target => projectInputs.includes(relative(root, target).split(sep)[0]!))) return roots;
  if (!targets.size) {
    const mixed = roots.length > 1 || app(root) || childDirectories(root).some(name => {
      const child = join(root, name);
      return !roots.includes(child) && (app(child) || /^(web|frontend|server|backend|website|desktop)$/i.test(name));
    });
    if (/(?:^|[\s"'`])package\.json\b/i.test(refs)) return [];
    if (mixed && /网页|网站|前端|后端|服务端|服务器|小程序|\b(?:web|frontend|backend|server|HTML|CSS|TypeScript|React|Vue|npm|node\.js)\b/i.test(refs)) return [];
    // No reliable reference: expose discovery only, never assume the first sibling is the target.
    if (mixed && !allowAmbiguous) return [];
    return roots;
  }
  if (roots.includes(root) && ![...targets].every(path => app(join(root, relative(root, path).split(sep)[0]!)))) return roots;
  const shared = roots.some(project => {
    try {
      const manifest = JSON.parse(readFileSync(join(project, projectMarkers[1]), "utf8").replace(/^\uFEFF/, ""));
      return Object.values(manifest.dependencies ?? {}).some(dep => typeof dep !== "string" || dep.startsWith("file:"));
    } catch { return true; }
  });
  return shared ? roots : [];
}

export function hasUnityEditorProject(path: string, task?: Parameters<typeof taskProjects>[1]) {
  try { return taskProjects(path, task).length > 0; } catch { return false; }
}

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
