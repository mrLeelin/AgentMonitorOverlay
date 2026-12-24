import { realpathSync } from "node:fs";
import { relative, sep } from "node:path";
import { projectMarkers as markers } from "./unity-project.js";
import { HostError } from "../../core/shared.js";
import { reviewGit, reviewRoot, withinReviewPath } from "../repository/review-repository.js";


const conflict = (message: string) => new HostError("conflict", message);

const layouts = new Map<string, string[]>();

function projectsAt(root: string, scope: string, commit: string): string[] {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit)) throw conflict("找不到工单固定的 Git 提交，无法识别 Unity 工程。");
  const key = JSON.stringify([root, scope, commit]);
  const cached = layouts.get(key);
  if (cached) return cached;
  let rows: string[];
  try { rows = reviewGit(root, ["--literal-pathspecs", "ls-tree", "-rz", commit, "--", ...(scope ? [scope + "/"] : [])]).split("\0"); }
  catch { throw conflict("读不到工单固定的 Git 提交，请检查登记项目后重试。"); }
  const files = new Set<string>(), assets = new Set<string>();
  for (const row of rows) {
    const tab = row.indexOf("\t");
    if (!row.startsWith("100") || tab < 0) continue;
    const file = row.slice(tab + 1), parts = file.split("/");
    if (markers.some((marker) => file === marker || file.endsWith("/" + marker))) files.add(file);
    parts.slice(0, -1).forEach((part, index) => { if (part === "Assets") assets.add(parts.slice(0, index).join("/")); });
  }
  const directories = [...assets].filter((dir) => markers.every((marker) => files.has(dir ? dir + "/" + marker : marker))).sort();
  if (layouts.size >= 64) layouts.delete(layouts.keys().next().value!);
  layouts.set(key, directories);
  return directories;
}

export function resolveUnityLayout(path: string, base: string, candidate?: string): { root: string; directory: string } | undefined {
  // A movable source checkout can hide a nested project or expose untracked ones. The approved Git tree is the authority.
  let root: string, registered: string;
  try { root = reviewRoot(path); registered = realpathSync(path); }
  catch { throw conflict("读不到登记项目的 Git 仓库，请确认本地项目路径。"); }
  if (!withinReviewPath(root, registered)) throw conflict("登记项目不在批准的 Git 仓库内。");
  const scope = relative(root, registered).split(sep).join("/");
  const at = (commit: string) => {
    const options = projectsAt(root, scope, commit);
    if (options.length > 1) throw conflict(`登记目录内有多个 Unity 工程：${options.slice(0, 5).map((dir) => dir || "Git 根目录").join("、")}。请登记要验收的具体工程目录并重新接单。`);
    return options[0];
  };
  const directory = at(base);
  if (candidate && candidate !== base && at(candidate) !== directory) throw conflict("验收提交的 Unity 工程目录与开工基准不同，请核对工程目录后重新接单。");
  return directory === undefined ? undefined : { root, directory };
}

// Only a complete, frozen list confined to sibling folders can use ordinary verification.
// Root files, linked packages, ambiguous scopes and explicit runtime requirements stay on the shared path.
export function independentChanges(path: string, base: string, changed: readonly string[], candidate?: string): boolean {
  if (!changed.length) return false;
  const layout = resolveUnityLayout(path, base, candidate);
  if (!layout?.directory) return false;
  const root = layout.directory.split("/")[0]!.toLowerCase();
  if (!changed.every(file => {
    const [top, ...rest] = file.split("/");
    return top && !top.startsWith(".") && top.toLowerCase() !== root && rest.length && rest.every(part => part && part !== "." && part !== "..");
  })) return false;
  // Local packages can reach outside the project. Never skip validation on unknown dependencies.
  return [...new Set([base, ...(candidate ? [candidate] : [])])].every(commit => {
    try {
      const manifest = JSON.parse(reviewGit(layout.root, ["show", commit + ":" + layout.directory + "/Packages/manifest.json"]));
      return !Object.values(manifest.dependencies ?? {}).some(value => typeof value !== "string" || /^file:/i.test(value));
    } catch { return false; }
  });
}
