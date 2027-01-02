import { realpathSync } from "node:fs";
import { relative, sep } from "node:path";
import { HostError } from "../../core/shared.js";
import { reviewGit, reviewRoot } from "../repository/review-repository.js";
import { literalDirectory } from "./unity-project.js";

const conflict = (message: string) => new HostError("conflict", message);
const fixtureManifest = ".amo/acceptance.json";

export function unityAssetFixture(dir: string, project: string) {
  return dir.startsWith((project ? project + "/" : "") + "Assets/");
}

// Some older projects explicitly ignored a single private test subtree before manifests existed.
// Never infer policy from a checkout, from a project name, or merely from a folder named Tests.
function migratingFixtures(root: string, target: string, project: string): string[] {
  if (!reviewGit(root, ["ls-tree", target, "--", ".gitignore"]).startsWith("100")) return [];
  const prefix = project ? project + "/" : "";
  const declarations = reviewGit(root, ["show", target + ":.gitignore"]).split(/\r?\n/);
  const matches = declarations.map(line => line.replace(/^\//, "").replace(/\/$/, ""))
    .filter(dir => literalDirectory(dir) && dir.startsWith(prefix) && /^Assets\/[^/]+\/Tests$/.test(dir.slice(prefix.length)));
  if (matches.length !== 1) return [];
  // An ignored pattern is not sufficient to hide any tracked business code.
  const dir = matches[0]!;
  if (reviewGit(root, ["--literal-pathspecs", "ls-tree", target, "--", dir, dir + ".meta"])) return [];
  return matches;
}

export function fixturePolicy(cwd: string, target: string, sharedProject?: string, changes: readonly string[] = [], optional = false) {
  const root = reviewRoot(cwd);
  const prefix = relative(root, realpathSync.native(cwd)).split(sep).join("/");
  if (prefix && !literalDirectory(prefix)) throw conflict("登记目录不在目标仓库中。");
  const entry = reviewGit(root, ["ls-tree", target, "--", fixtureManifest]);
  let dirs: string[] = [];
  if (entry) {
    try {
      if (!entry.startsWith("100644 blob ") && !entry.startsWith("100755 blob ")) throw new Error();
      const config = JSON.parse(reviewGit(root, ["show", target + ":" + fixtureManifest]).replace(/^\uFEFF/, ""));
      const declared: unknown = config.fixturePaths === undefined && Array.isArray(config.projectPaths) ? [] : config.fixturePaths;
      if (!Array.isArray(declared) || declared.length > 32 || !declared.every(literalDirectory) || declared.some(dir => /(?:^|\/)(?:Assets|Packages|ProjectSettings)$/i.test(dir))) throw new Error();
      if (declared.some((dir, i) => declared.some((other, j) => i !== j &&
          ((dir.toLowerCase() + "/").startsWith(other.toLowerCase() + "/") || dir.toLowerCase() === other.toLowerCase() + ".meta")))) throw new Error();
      dirs = declared;
    } catch {
      throw conflict("请核对目标分支 .amo/acceptance.json 的 fixturePaths。只允许互不重叠的仓库相对专用目录。");
    }
  } else if (sharedProject !== undefined) {
    dirs = migratingFixtures(root, target, sharedProject);
  }
  const scoped = dirs.filter(dir => (!prefix || dir.startsWith(prefix + "/")) && (!sharedProject || dir.startsWith(sharedProject + "/")));
  if (!optional && sharedProject !== undefined && !scoped.length) throw conflict("目标版本未确认本工程的验收专用目录。请在 .amo/acceptance.json 的 fixturePaths 声明后重新准备。");
  // Mixed deliveries can also include declared fixtures of a sibling service.
  const fixturePaths = [...scoped, ...dirs.filter(dir => !scoped.includes(dir) && (!prefix || dir.startsWith(prefix + "/")) &&
    changes.some(file => isFixtureFile(file, [dir])))];
  // Git evidence stays relative to the repository. Dispatch and task_git are relative to the registered project.
  const ownership = fixturePaths.map(dir => {
    const path = prefix ? dir.slice(prefix.length + 1) : dir;
    return { path, meta: sharedProject !== undefined && unityAssetFixture(dir, sharedProject) ? path + ".meta" : undefined };
  });
  return { fixturePaths, ownership, source: entry ? "manifest" as const : "gitignore" as const };
}

export function orderTestPath(cwd: string, base: string, project: string, file: string) {
  const { fixturePaths, ownership } = fixturePolicy(cwd, base, project);
  const i = ownership.findIndex((entry, index) => unityAssetFixture(fixturePaths[index]!, project) &&
    file.startsWith(entry.path + "/AmoEditMode/") && file.slice(entry.path.length + 1).split("/").length === 2);
  if (i < 0) throw conflict("独立测试须位于批准的 Assets 测试专用目录下的 AmoEditMode 子目录。");
  return fixturePaths[i]! + file.slice(ownership[i]!.path.length);
}

export const isFixtureFile = (path: string, dirs: readonly string[]) =>
  dirs.some(dir => path.startsWith(dir + "/") || path === dir + ".meta" && /(?:^|\/)Assets\//.test(dir));
