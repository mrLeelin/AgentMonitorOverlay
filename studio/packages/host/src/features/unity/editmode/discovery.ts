import { existsSync, lstatSync, readFileSync, realpathSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { HostError } from "../../../core/shared.js";
import { editorProject, literalDirectory } from "./unity-project.js";

function conflict(message: string): never { throw new HostError("conflict", message); }

// Never offer to place a fixture in a package cache, junction, generated folder or another checkout.
export function assetFile(project: string, file: string) {
  if (!literalDirectory(file) || !file.startsWith("Assets/") || file.split("/").some(p => p.startsWith("."))) conflict("请使用工程内 Assets 下的相对文件名。");
  const path = join(project, file);
  let current = project;
  for (const part of file.split("/")) {
    current = join(current, part);
    if (!existsSync(current)) continue;
    if (lstatSync(current).isSymbolicLink() || relative(current, realpathSync.native(current))) conflict("测试文件路径不能经过链接。");
    if (current !== path && !lstatSync(current).isDirectory()) conflict("测试目录与已有文件冲突。");
  }
  if (existsSync(path) && !lstatSync(path).isFile()) conflict("声明的改动必须是文件。");
  return path;
}

export type Change = { path: string; before: string | null; after: string; generatedGuid?: string };
// Only the auto-generated sidecars may gain importer fields. Existing business metadata stays byte-exact.
export function generatedMeta(path: string, guid: string) {
  if (!path.endsWith(".meta") || !/^[\da-f]{32}$/.test(guid) || !existsSync(path) || lstatSync(path).size > 65536) return false;
  const meta = readFileSync(path, "utf8").replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  const headers = meta.split("\n").filter(l => l && !/^\s/.test(l));
  const type = path.endsWith(".cs.meta") ? "MonoImporter" : path.endsWith(".asmdef.meta") ? "AssemblyDefinitionImporter" : "DefaultImporter";
  return headers[0] === "fileFormatVersion: 2" && headers[1] === "guid: " + guid &&
    (type !== "DefaultImporter" || headers[2] === "folderAsset: yes") &&
    headers.slice(2).every(l => l === type + ":" || /^timeCreated: \d+$/.test(l) || /^licenseType: [\w -]+$/.test(l) || type === "DefaultImporter" && l === "folderAsset: yes");
}

export function checkChanges(project: string, files: Change[], side: "before" | "after") {
  const names = new Set<string>();
  for (const file of files) {
    const path = assetFile(project, file.path);
    if (names.has(path.toLowerCase())) conflict("不能重复声明同一文件。");
    names.add(path.toLowerCase());
    if (existsSync(path) && lstatSync(path).size > 32 * 1024 * 1024) conflict("文件过大，无法核对准备差异。");
    const actual = existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : null;
    if (file[side] !== actual && !(side === "after" && file.generatedGuid && generatedMeta(path, file.generatedGuid))) conflict("文件与准备清单不符，请重新核对 " + file.path);
  }
}

type Assembly = { name: string; references?: string[]; includePlatforms?: string[]; optionalUnityReferences?: string[]; defineConstraints?: string[]; precompiledReferences?: string[] };
const rel = (root: string, file: string) => relative(root, file).split(sep).join("/");
function assembly(file: string): Assembly {
  if (lstatSync(file).size > 100_000) conflict("程序集定义过大。");
  const value = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  if (typeof value?.name !== "string" || !value.name) conflict("无法识别程序集定义。");
  return value;
}

export function discoverTests(workspace: string, target: string, method?: string, recoveringDirectory?: string) {
  const root = realpathSync.native(workspace);
  if (!literalDirectory(target)) conflict("请从任务差异中提取目标文件的工作区相对路径。");
  const path = resolve(root, target);
  if (!existsSync(path) || relative(path, realpathSync.native(path)) || !lstatSync(path).isFile()) conflict("目标文件不存在或经过链接。");
  let project = dirname(path);
  while (!existsSync(join(project, "ProjectSettings/ProjectVersion.txt")) || !existsSync(join(project, "Packages/manifest.json"))) {
    if (project === root || project === dirname(project)) conflict("目标文件不属于已识别的工程。");
    project = dirname(project);
  }
  project = editorProject(root, project);
  const source = rel(project, path);
  if (!source.startsWith("Assets/") && !source.startsWith("Packages/")) conflict("只从 Assets 或工程内包定位测试，禁止使用缓存或输出目录。");
  const assets = join(project, "Assets");
  if (!existsSync(assets) || lstatSync(assets).isSymbolicLink()) conflict("没有可用的工程资源目录。");
  let owner: Assembly | undefined, guid: string | undefined;
  for (let dir = dirname(path); dir !== project && relative(project, dir); dir = dirname(dir)) {
    const defs = readdirSync(dir).filter(f => /\.(asmdef|asmref)$/i.test(f));
    if (!defs.length) continue;
    if (defs.length !== 1 || !defs[0]!.endsWith(".asmdef")) conflict("先核对目标类型的程序集引用，无法唯一定位。");
    const file = join(dir, defs[0]!);
    if (lstatSync(file).isSymbolicLink()) conflict("程序集定义不能经过链接。");
    owner = assembly(file);
    if (existsSync(file + ".meta") && !lstatSync(file + ".meta").isSymbolicLink()) guid = readFileSync(file + ".meta", "utf8").match(/^guid:\s*([0-9a-f]{32})/mi)?.[1];
    break;
  }
  const knownNames = new Set<string>();
  const stack = [assets], candidates: { directory: string; assembly: string; matches: string[]; score: number }[] = [];
  let count = 0;
  while (stack.length) {
    if (++count > 12000) conflict("目录较多，先按模块检查已存在的测试程序集。");
    const dir = stack.pop()!;
    const entries = readdirSync(dir, { withFileTypes: true }).filter(e => !e.isSymbolicLink() && !e.name.startsWith("."));
    const defs = entries.filter(e => e.isFile() && e.name.endsWith(".asmdef"));
    for (const e of entries) if (e.isDirectory() && (!recoveringDirectory || rel(project, join(dir, e.name)) !== recoveringDirectory) && !["Plugins", "StreamingAssets"].includes(e.name)) stack.push(join(dir, e.name));
    if (defs.length !== 1) continue;
    const def = assembly(join(dir, defs[0]!.name));
    knownNames.add(def.name.toLowerCase());
    if (def.includePlatforms?.length !== 1 || def.includePlatforms[0] !== "Editor") continue;
    if (!def.optionalUnityReferences?.includes("TestAssemblies") &&
        !(def.defineConstraints?.includes("UNITY_INCLUDE_TESTS") && def.precompiledReferences?.includes("nunit.framework.dll"))) continue;
    if (owner && def.name !== owner.name && !def.references?.some(r => r === owner!.name || guid && r === "GUID:" + guid)) continue;
    const directory = rel(project, dir);
    const matches = entries.filter(e => e.isFile() && e.name.endsWith(".cs") && method && lstatSync(join(dir, e.name)).size < 512000 &&
      readFileSync(join(dir, e.name), "utf8").includes(method.split(".").at(-1)! + "(")).map(e => e.name);
    if (!owner && !matches.length) continue;
    const parts = directory.split("/"), depth = source.split("/").findIndex((p, i) => p !== parts[i]);
    candidates.push({ directory, assembly: def.name, matches, score: (matches.length ? 1000 : 0) + depth });
  }
  candidates.sort((a,b) => b.score - a.score || a.directory.localeCompare(b.directory));
  const hint = { projectPath: project, target: source, owner: owner?.name, verify: "核对目标方法、平台限制和引用可见性。只补缺失的 Editor 测试，正式程序集不得反向引用。不要要求用户指定目录。" };
  if (candidates.length) return { ...hint, kind: "reuse" as const, selected: candidates[0], candidates: candidates.slice(0, 8) };
  if (!owner) return { ...hint, kind: "inspect" as const, reason: "无法确认目标类型所在程序集。先从业务脚本查找可访问的测试入口，不修改正式程序集或自动安装依赖。" };
  const manifest = JSON.parse(readFileSync(join(project, "Packages/manifest.json"), "utf8").replace(/^\uFEFF/, ""));
  if (!manifest.dependencies?.["com.unity.test-framework"]) return { ...hint, kind: "inspect" as const, reason: "未确认 Test Framework，核对已安装依赖后再继续。" };
  const name = owner.name.replace(/[^a-zA-Z0-9_.]/g, "_") + ".EditModeTests";
  const directory = "Assets/" + name;
  if (knownNames.has(name.toLowerCase()) || directory !== recoveringDirectory && (existsSync(join(project, directory)) || existsSync(join(project, directory + ".meta")))) conflict("计划使用的测试程序集与现有目录冲突，请复核已有入口。");
  assetFile(project, directory + "/" + name + ".asmdef");
  return { ...hint, kind: "create" as const, directory, definition: { name, references: [owner.name], includePlatforms: ["Editor"], optionalUnityReferences: ["TestAssemblies"], autoReferenced: false },
    note: "仅建议新增独立测试程序集。先检查项目惯例、同名定义及引用，预编译。取得使用权并复核现场后再写入。" };
}
