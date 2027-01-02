import { existsSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { splitFileRefItems } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { childDirectories, inside, physicalProject, projectInputs, unityRoots } from "../unityproject/unity-project.js";
export { unitySnapshotInputs } from "../unityproject/unity-project.js";

// Only a structured file attachment can narrow discovery. Prose can quote any project or exclude a particular file.
export function taskProjects(path: string, task?: { title: string; description?: string | null; firstMessage?: string | null } | null, allowAmbiguous = false): string[] {
  const root = realpathSync.native(path);
  const roots = unityRoots(root, true);
  if (!task) return roots;
  const matches = new Set<string>();
  for (const ref of splitFileRefItems(task.firstMessage ?? "").refs.slice(0,32)) {
    const file = resolve(root,ref.path);
    if (!inside(root,file) || !existsSync(file)) continue;
    const real = realpathSync.native(file);
    if (!inside(root,real)) continue;
    for (let dir=dirname(real);inside(root,dir);dir=dirname(dir)) {
      const project=physicalProject(root,dir);
      if (project) {
        if (projectInputs.includes(relative(project,real).split(sep)[0]!)) matches.add(project);
        break;
      }
      if (dir===root) break;
    }
  }
  if (matches.size===1) return [...matches];
  if (allowAmbiguous) return [...new Set([...roots,...matches])];
  if (roots.length!==1 || matches.size) return [];
  // A sibling app can share this checkout. Keep discovery available until the model identifies its actual target.
  const manifests = ["package.json", "go.mod", "pyproject.toml", "Cargo.toml", "pom.xml", "project.godot"];
  const app = (dir: string) => manifests.some(marker => existsSync(join(dir, marker)));
  if (app(root) || childDirectories(root).some(name=>{
    const child=join(root,name);
    return !inside(child,roots[0]!) && (roots[0]!==root || app(child));
  })) return [];
  return roots;
}

export function hasUnityEditorProject(path: string, task?: Parameters<typeof taskProjects>[1]) {
  try { return taskProjects(path, task).length > 0; } catch { return false; }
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
