import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import { ready, text, type ResidentContext } from "./resident-context.js";

type Asset = { path: string; hash: string; guid: string; meta: string; dependency: string; assembly: string; loaded: string };

export function eligibleChanges(paths: readonly string[]) {
  return paths.length > 0 && paths.length <= 8 && new Set(paths.map(p => p.toLowerCase())).size === paths.length &&
    paths.every(path => path.length <= 220 && path.startsWith("Assets/") && /\.(cs|prefab)$/.test(path) &&
      path.split("/").every(part => part.length && !part.startsWith(".") && !/[ .]$|[\0-\x1f<>:"\\|?*]/.test(part)));
}

async function ordinary(path: string, max: number) {
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > max || relative(path, await realpath(path))) throw new Error("换版资源缺失、过大或路径不一致。");
  return readFile(path);
}

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const pathsArray = (paths: readonly string[]) => 'new [] { ' + paths.map(text).join(", ") + ' }';

// A new file on disk is insufficient. Verify that Unity has imported that file, and that the loaded
// managed module (or serialized prefab) has also changed. An unsupported asset forces a clean launch.
function observe(ctx: ResidentContext, paths: readonly string[]) {
  return [
    ready(ctx),
    'var assets = new List<object>();',
    'using (var sha = System.Security.Cryptography.SHA256.Create()) {',
    'foreach (var path in ' + pathsArray(paths) + ') {',
    '    var guid = AssetDatabase.AssetPathToGUID(path);',
    '    if (String.IsNullOrEmpty(guid) || AssetDatabase.GUIDToAssetPath(guid) != path) return "path";',
    '    var dep = AssetDatabase.GetAssetDependencyHash(path);',
    '    if (!dep.isValid) return "unknown";',
    '    var hash = BitConverter.ToString(sha.ComputeHash(File.ReadAllBytes(path))).Replace("-", "").ToLowerInvariant();',
    '    string loaded, assembly = "";',
    '    if (path.EndsWith(".cs", StringComparison.Ordinal)) {',
    '        var script = AssetDatabase.LoadAssetAtPath<MonoScript>(path);',
    '        if (!script || script.text.Replace("\\r\\n", "\\n") != File.ReadAllText(path).Replace("\\r\\n", "\\n")) return "source";',
    '        assembly = UnityEditor.Compilation.CompilationPipeline.GetAssemblyNameFromScriptPath(path);',
    '        if (String.IsNullOrEmpty(assembly)) return "unknown";',
    '        if (assembly.EndsWith(".dll")) assembly = assembly.Substring(0, assembly.Length - 4);',
    '        var matches = AppDomain.CurrentDomain.GetAssemblies().Where(a => !a.IsDynamic && a.GetName().Name == assembly).ToArray();',
    '        if (matches.Length != 1) return "assembly";',
    '        loaded = matches[0].ManifestModule.ModuleVersionId.ToString();',
    '    } else {',
    '        var root = AssetDatabase.LoadAssetAtPath<GameObject>(path);',
    '        if (!root || PrefabUtility.GetPrefabAssetType(root) != PrefabAssetType.Regular) return "prefab";',
    '        var nodes = root.GetComponentsInChildren<Transform>(true);',
    '        if (nodes.Length > 1024) return "large";',
    '        var state = new System.Text.StringBuilder();',
    '        foreach (var node in nodes) {',
    '            state.AppendLine(EditorJsonUtility.ToJson(node.gameObject));',
    '            foreach (var c in node.GetComponents<Component>()) {',
    '                if (c == null) return "missing";',
    '                state.AppendLine(EditorJsonUtility.ToJson(c));',
    '                if (state.Length > 4194304) return "large";',
    '            }',
    '        }',
    '        loaded = BitConverter.ToString(sha.ComputeHash(System.Text.Encoding.UTF8.GetBytes(state.ToString()))).Replace("-", "").ToLowerInvariant();',
    '    }',
    '    assets.Add(new { path, hash, guid, dependency = dep.ToString(), assembly, loaded });',
    '}',
    '}',
    'return assets;',
  ].join("\n");
}

type Send = (script: string) => Promise<unknown>;
async function readAssets(cwd: string, ctx: ResidentContext, paths: readonly string[], send: Send) {
  const expected = [];
  for (const path of paths) {
    const file = join(cwd, path);
    const bytes = await ordinary(file, 4 * 1024 * 1024);
    const meta = await ordinary(file + ".meta", 64 * 1024);
    const guid = /^guid:\s*([a-f0-9]{32})\s*$/m.exec(meta.toString("utf8"))?.[1];
    if (!guid || !guid.replaceAll("0", "")) throw new Error("换版资源缺少 GUID。");
    expected.push({ path, hash: hash(bytes), guid, meta: hash(meta) });
  }
  const observed = await send(observe(ctx, paths));
  if (!Array.isArray(observed) || observed.length !== paths.length) throw new Error("无法确认已加载的换版资源。");
  return expected.map((row, i): Asset => {
    const actual = observed[i];
    if (actual?.path !== row.path || actual.hash !== row.hash || actual.guid !== row.guid || typeof actual.dependency !== "string" ||
        !/^[a-f0-9]{32}$/.test(actual.dependency) || typeof actual.loaded !== "string" || typeof actual.assembly !== "string" ||
        (row.path.endsWith(".cs") ? !actual.assembly || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(actual.loaded)
          : actual.assembly !== "" || !/^[a-f0-9]{64}$/.test(actual.loaded))) throw new Error("换版资源与 Editor 实际导入不符。");
    return { ...row, dependency: actual.dependency, loaded: actual.loaded, assembly: actual.assembly };
  });
}

export async function transitionAssets(cwd: string, ctx: ResidentContext, paths: readonly string[], nonce: string, send: Send,
  sync: () => Promise<void>, waitForReload: () => Promise<void>) {
  if (!eligibleChanges(paths)) throw new Error("不支持常驻换版的资源清单。");
  const before = await readAssets(cwd, ctx, paths, send);
  const pause = [
    ready(ctx),
    'EditorApplication.LockReloadAssemblies();',
    'AssetDatabase.DisallowAutoRefresh();',
    'AssetDatabase.StartAssetEditing();',
    'SessionState.SetString(generation + "/frozen", ' + text(nonce) + ');',
    'return "frozen";',
  ].join("\n");
  if (await send(pause) !== "frozen") throw new Error("无法停止验收树的自动刷新。");
  // Any failure at this point makes the process disposable. No partially updated tree may resume work.
  await sync();
  const resume = [
    ready(ctx),
    'var expected = ' + text(nonce) + ';',
    'if (SessionState.GetString(generation + "/frozen", "") != expected) return "foreign";',
    'SessionState.EraseString(generation + "/frozen");',
    'AppDomain.CurrentDomain.SetData(generation + "/reload", true);',
    'SessionState.SetString(generation + "/reload", expected);',
    'try {',
    '    AssetDatabase.StopAssetEditing();',
    '    foreach (var path in ' + pathsArray(paths) + ') AssetDatabase.ImportAsset(path, ImportAssetOptions.ForceSynchronousImport | ImportAssetOptions.ForceUpdate);',
    '} finally {',
    '    AssetDatabase.AllowAutoRefresh();',
    '    EditorApplication.UnlockReloadAssemblies();',
    '}',
    'EditorUtility.RequestScriptReload();',
    'return "importing";',
  ].join("\n");
  const result = await send(resume).catch(() => undefined); // The domain can unload before the response.
  if (result !== undefined && result !== "importing") throw new Error("后台 Unity 无法重新导入。");
  await waitForReload();
  const after = await readAssets(cwd, ctx, paths, send);
  if (after.some((asset, i) => {
    const old = before[i]!;
    return asset.guid !== old.guid || asset.meta !== old.meta || asset.hash === old.hash || asset.dependency === old.dependency ||
      asset.assembly !== old.assembly || asset.loaded === old.loaded;
  })) throw new Error("不能证明后台 Editor 已加载本轮资源。");
}
