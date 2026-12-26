import { FrozenInputs, PrecheckLimit, type PrecheckTarget } from "./offline-precheck-git.js";
import { checkAssemblies } from "./offline-precheck-compiler.js";

export { publishStableAssemblies } from "./offline-precheck-mirror.js";
export type { PrecheckTarget };
export type OfflinePrecheck = {
  status: "passed" | "failed" | "inconclusive";
  message: string;
  checkedMeta: number;
  assemblies: string[];
  diagnostics: string[];
};

const guidPattern = /^guid:[ \t]*([a-f0-9]{32})[ \t]*\r?$/mi;
const byMeta = (path: string) => path.endsWith(".meta") ? path.slice(0, -5) : path;

function importable(file: string, prefix: string) {
  if (!file.startsWith(prefix + "Assets/")) return false;
  return !byMeta(file).slice(prefix.length).split("/").some(part =>
    !part || part.startsWith(".") || /(?:~|\.tmp)$/i.test(part) || /^(?:CVS|StreamingAssets)$/i.test(part));
}

async function metadata(input: FrozenInputs, assets: string[]) {
  const entries = await input.entries(assets.flatMap(file => [file, file + ".meta"]));
  const metas = new Map<string, string>();
  let missing = 0;
  for (const file of assets) {
    if (!entries.has(file)) continue; // Removed or orphaned files cannot prove an imported duplicate.
    const path = file + ".meta", id = entries.get(path);
    if (id && id !== "tree") metas.set(path, id);
    else missing++;
  }
  return { files: await input.blobs(metas), missing };
}

async function checkGuids(input: FrozenInputs, changed: string[], result: OfflinePrecheck) {
  const assets = [...new Set(changed.filter(path => importable(path, input.prefix)).map(byMeta))];
  if (!assets.length) return;
  if (assets.length > 128) throw new PrecheckLimit("涉及的资源超过 128 项，本轮未完整检查 GUID。");
  const { files, missing } = await metadata(input, assets);
  const known = new Map<string, string>();
  if (missing) result.diagnostics.push(`有 ${missing} 项资源缺少可核实的 .meta。`);
  for (const [file, source] of files) {
    const value = guidPattern.exec(source)?.[1]?.toLowerCase();
    if (!value) {
      if (/\.cs\.meta$/i.test(file) && !/^version https:\/\/git-lfs\./.test(source)) {
        result.status = "failed";
        result.diagnostics.unshift("冻结脚本缺少合法的 32 位 GUID：" + file);
      } else result.diagnostics.push("未核实资源 GUID：" + file);
      continue;
    }
    result.checkedMeta++;
    const previous = known.get(value);
    if (previous) {
      result.status = "failed";
      result.diagnostics.unshift(`GUID 重复 ${value}，${previous} 与 ${file}。若资源已移动，请同时申报旧路径和新路径。`);
    }
    known.set(value, file);
  }
  if (result.status === "failed" || !known.size) return;
  // Search only for the changed GUIDs. Recheck each hit against the same tree and ignore unrelated subprojects.
  const hits = new Set(await input.guidMatches([...known.keys()]));
  if ([...known.values()].some(path => !hits.has(path))) result.diagnostics.push("无法完整复核冻结版本中的 GUID。");
  const matches = [...hits].filter(p => importable(p, input.prefix) && !files.has(p));
  if (!matches.length) return;
  const unchanged = await metadata(input, matches.map(byMeta));
  for (const [file, source] of unchanged.files) {
    const value = guidPattern.exec(source)?.[1]?.toLowerCase(), previous = value && known.get(value);
    if (previous) {
      result.status = "failed";
      result.diagnostics.unshift(`GUID 重复 ${value}，${previous} 与 ${file}。若资源已移动，请同时申报旧路径和新路径。`);
    }
  }
}

// Use the two immutable trees only. A saved Addressables group may refer to an asset that
// the caller moved but only included the deletion for. Never add the other half by guessing.
async function checkRemovedReferences(input: FrozenInputs, changed: string[], result: OfflinePrecheck) {
  const base = input.target.base;
  if (!base) return;
  const metas = changed.filter(p => p.endsWith(".meta") && importable(p, input.prefix));
  if (!metas.length) return;
  const current = await input.entries(metas);
  const removed = metas.filter(path => !current.has(path));
  if (!removed.length) return;
  const original = new FrozenInputs({ ...input.target, commit: base });
  const detached = new Map<string, string>();
  const old = await metadata(original, removed.map(byMeta));
  for (const [file, body] of old.files) {
    const guid = guidPattern.exec(body)?.[1]?.toLowerCase();
    if (guid && !/^0+$/.test(guid)) detached.set(guid, byMeta(file));
  }
  if (!detached.size) return;
  const serialized = changed.filter(path => importable(path, input.prefix) && /\.(asset|prefab|unity|mat|anim|controller|overrideController)$/i.test(path));
  const refs = new Map<string, string>();
  for (const [path, body] of await input.blobs(await input.entries(serialized), 8 * 1024 * 1024)) {
    if (!/^%YAML\b/.test(body)) continue;
    const links = /^[ \t]*(?:-[ \t]*)?m_AssetGUID:[ \t]*([0-9a-f]{32})[ \t]*\r?$|\{[ \t]*fileID:[ \t]*-?[1-9]\d*,[ \t]*guid:[ \t]*([0-9a-f]{32})[ \t]*[,}]/gim;
    for (const match of body.matchAll(links)) {
      const guid = (match[1] ?? match[2])!.toLowerCase();
      if (detached.has(guid)) refs.set(guid, path);
    }
  }
  if (!refs.size) return;
  // A GUID retained at a new location still resolves. Check the resource itself too, not an orphaned .meta.
  const hits = await input.guidMatches([...refs.keys()], false, true);
  const moved = await metadata(input, hits.filter(p => importable(p, input.prefix) || p.startsWith(input.prefix + "Packages/")).map(byMeta));
  for (const body of moved.files.values()) {
    const guid = guidPattern.exec(body)?.[1]?.toLowerCase();
    if (guid) refs.delete(guid);
  }
  for (const [guid, path] of refs) {
    result.status = "failed";
    result.diagnostics.unshift(`${path} 仍引用已移除的资源 ${detached.get(guid)}（GUID ${guid}）。若已迁移，请同时申报旧路径和新路径及配套 .meta。`);
  }
}

async function checkDefinitions(input: FrozenInputs, changed: string[], result: OfflinePrecheck) {
  const definitions = changed.filter(path => /\.asm(?:def|ref)$/i.test(path));
  if (!definitions.length) return;
  const guids = new Set<string>();
  const files = await input.blobs(await input.entries(definitions));
  for (const [file, source] of files) {
    try {
      const parsed = JSON.parse(source);
      const refs = /\.asmref$/i.test(file) ? [parsed.reference] : parsed.references ?? [];
      if (!Array.isArray(refs) || /\.asmdef$/i.test(file) && !parsed.name?.trim()) throw new Error();
      for (const ref of refs) {
        if (typeof ref !== "string" || !ref.trim()) throw new Error();
        if (ref.startsWith("GUID:")) guids.add(ref.slice(5).toLowerCase());
      }
    } catch { result.diagnostics.push("无法解析程序集或引用：" + file); }
  }
  if (guids.size) {
    const matched = await metadata(input, (await input.guidMatches([...guids], true)).map(byMeta));
    for (const source of matched.files.values()) guids.delete(guidPattern.exec(source)?.[1]?.toLowerCase() ?? "");
    for (const guid of guids) result.diagnostics.push("冻结目录中未找到程序集引用，需核对外部包或生成内容：" + guid.slice(0, 64));
  }
}

async function inspect(target: PrecheckTarget): Promise<OfflinePrecheck> {
  const result: OfflinePrecheck = { status: "passed", message: "", checkedMeta: 0, assemblies: [], diagnostics: [] };
  try {
    const input = new FrozenInputs(target);
    const changed = await input.changed();
    await checkGuids(input, changed, result);
    if (result.status !== "failed") await checkRemovedReferences(input, changed, result);
    if (result.status !== "failed") {
      await checkDefinitions(input, changed, result);
      if (changed.some(p => /\.(?:cs|asmdef|asmref|rsp|dll)(?:\.meta)?$/i.test(p) || !p.startsWith(input.prefix + "Assets/")))
        await checkAssemblies(input, changed, result);
    }
  } catch (error) {
    result.diagnostics.push(error instanceof PrecheckLimit ? error.message : "离线依赖或编译环境无法核实，需由 Unity 复核。");
  }
  if (!result.diagnostics.length && !result.checkedMeta && !result.assemblies.length)
    result.diagnostics.push("没有可核实的资源 GUID 或受支持的源码变化。");
  if (result.status !== "failed" && result.diagnostics.length) result.status = "inconclusive";
  result.diagnostics = result.diagnostics.slice(0, 12).map(line => line.replace(/[\r\n\0]/g, " ").slice(0, 600));
  result.message = result.status === "failed" ? "冻结资源检查失败。" : result.status === "inconclusive" ? "离线检查未覆盖全部变更。" : "离线检查范围内未发现错误。";
  result.message += `已核对 ${result.checkedMeta} 份 .meta，离线编译 ${result.assemblies.length} 个程序集。` + result.diagnostics.slice(0, 3).join(" ");
  return result;
}

// Automatic screening and direct MCP requests share this budget without occupying the Editor queue.
let active = 0;
const waiting: Array<() => void> = [];
export async function offlinePrecheck(target: PrecheckTarget): Promise<OfflinePrecheck> {
  if (active >= 2) {
    if (waiting.length >= 12) return { status: "inconclusive", message: "离线检查资源繁忙，稍后重试或继续 Unity 实测。", checkedMeta: 0, assemblies: [], diagnostics: [] };
    await new Promise<void>(resolve => waiting.push(resolve));
  } else active++;
  try { return await inspect(target); }
  finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}
