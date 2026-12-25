import { realpathSync } from "node:fs";
import { relative, sep } from "node:path";
import { projectMarkers as markers } from "./unity-project.js";
import { HostError } from "../../core/shared.js";
import { reviewGit, reviewRoot, withinReviewPath } from "../repository/review-repository.js";


const conflict = (message: string) => new HostError("conflict", message);

type Inventory = { files: Set<string>; assets: Map<string, number> };
const layouts = new Map<string, Inventory>();

function track({ files, assets }: Inventory, file: string, delta: 1 | -1) {
  if (markers.some(marker => file === marker || file.endsWith("/" + marker))) {
    if (delta === 1) files.add(file);
    else files.delete(file);
  }
  // A nested project contributes to its containing Assets tree as well.
  for (const match of file.matchAll(/(?:^|\/)Assets(?=\/)/g)) {
    const dir = file.slice(0, match.index);
    const count = (assets.get(dir) ?? 0) + delta;
    if (count < 0) throw new Error("Inconsistent asset count");
    if (count) assets.set(dir, count);
    else assets.delete(dir);
  }
}

function projectsAt(root: string, scope: string, commit: string, base?: string): Inventory {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit)) throw conflict("找不到工单固定的 Git 提交，无法识别 Unity 工程。");
  const key = JSON.stringify([root, scope, commit]);
  const cached = layouts.get(key);
  if (cached) return cached;
  const previous = base && layouts.get(JSON.stringify([root, scope, base]));
  const path = scope ? [scope + "/"] : [];
  let inventory: Inventory | undefined;
  // Compare immutable trees, including type changes and both sides of renames. Content
  // edits cannot change the presence of a marker or the number of regular asset files.
  if (base && previous) {
    try {
      const rows = reviewGit(root, ["--literal-pathspecs", "diff-tree", "-r", "-z", "--raw", "--no-commit-id", "--no-renames",
        "--no-ext-diff", "--no-textconv", "--diff-filter=ADT", base, commit, "--", ...path]).split("\0");
      inventory = { files: new Set(previous.files), assets: new Map(previous.assets) };
      if (rows.pop() !== "" || rows.length % 2) throw new Error("Incomplete tree delta");
      for (let i = 0; i < rows.length; i += 2) {
        const modes = /^:(\d{6}) (\d{6}) [a-f0-9]+ [a-f0-9]+ [ADT]$/.exec(rows[i]!);
        if (!modes || !rows[i + 1]) throw new Error("Unknown tree delta");
        if (modes[1]!.startsWith("100")) track(inventory, rows[i + 1]!, -1);
        if (modes[2]!.startsWith("100")) track(inventory, rows[i + 1]!, 1);
      }
    } catch { inventory = undefined; } // Fall back to the actual candidate, never the old layout.
  }
  if (!inventory) {
    inventory = { files: new Set(), assets: new Map() };
    try {
      const rows = reviewGit(root, ["--literal-pathspecs", "ls-tree", "-rz", "--format=%(objectmode)%x09%(path)", commit, "--", ...path]);
      for (const row of rows.split("\0")) if (row.startsWith("100")) track(inventory, row.slice(7), 1);
    } catch { throw conflict("读不到工单固定的 Git 提交，请检查登记项目后重试。"); }
  }
  if (layouts.size >= 64) layouts.delete(layouts.keys().next().value!);
  layouts.set(key, inventory);
  return inventory;
}

export function resolveUnityLayout(path: string, base: string, candidate?: string): { root: string; directory: string } | undefined {
  // A movable source checkout can hide a nested project or expose untracked ones. The approved Git tree is the authority.
  let root: string, registered: string;
  try { root = reviewRoot(path); registered = realpathSync(path); }
  catch { throw conflict("读不到登记项目的 Git 仓库，请确认本地项目路径。"); }
  if (!withinReviewPath(root, registered)) throw conflict("登记项目不在批准的 Git 仓库内。");
  const scope = relative(root, registered).split(sep).join("/");
  const at = (commit: string) => {
    const { files, assets } = projectsAt(root, scope, commit, commit === base ? undefined : base);
    const options = [...assets.keys()].filter(dir => markers.every(marker => files.has(dir ? dir + "/" + marker : marker))).sort();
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
