import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import { ready, text, type ResidentContext } from "./resident-context.js";
import type { ProjectionChange } from "./external-editmode.js";
import { confirmCompile, observeCompile } from "./resident-compile.js";

type Asset = { path: string; hash: string; guid: string; meta: string; dependency: string; assembly: string; loaded: string };

export const maxScripts = 32;
export function eligibleChanges(paths: readonly string[], projection?: ProjectionChange) {
  if (projection && paths.at(-1) !== projection.projectedFile) return false;
  // The five generated files are checked as one complete projection in liveChanges.
  // Larger batches are for ordinary, tracked scripts only. Prefab and package limits stay unchanged.
  const count = paths.length - (projection ? 1 : 0);
  const scriptsOnly = paths.every(p => p.startsWith("Assets/") && p.endsWith(".cs"));
  return paths.length > 0 && (scriptsOnly ? count <= maxScripts : paths.length <= 8) && new Set(paths.map(p => p.toLowerCase())).size === paths.length &&
    paths.every(path => path.length <= 220 && (path.startsWith("Assets/") && /\.(cs|prefab)$/.test(path) ||
      paths.length === 1 && /^Packages\/[a-z0-9]+(?:[.-][a-z0-9]+)+\/Tests\/.+\.cs$/.test(path)) &&
      path.split("/").every(part => part.length && !part.startsWith(".") && !/[ .]$|[\0-\x1f<>:"\\|?*]/.test(part)));
}

async function ordinary(path: string, max: number) {
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > max || relative(path, await realpath(path))) throw new Error("换版资源缺失、过大或路径不一致。");
  return readFile(path);
}

// A package can contain both runtime and test assemblies. Only accept an unambiguous test
// definition below Tests/ and verify Unity resolved the very same file at each handshake.
export async function embeddedTestAssembly(cwd: string, path: string) {
  const root = path.split("/").slice(0, 2).join("/");
  for (let dir = posix.dirname(path); dir.startsWith(root + "/Tests"); dir = posix.dirname(dir)) {
    const definitions = (await readdir(join(cwd, dir))).filter(name => /\.asm(def|ref)$/i.test(name));
    if (!definitions.length) continue;
    if (definitions.length !== 1 || !definitions[0]!.endsWith(".asmdef")) break;
    const definition = dir + "/" + definitions[0];
    const bytes = await ordinary(join(cwd, definition), 256 * 1024);
    const { name, optionalUnityReferences } = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
    if (typeof name === "string" && name.trim() && Array.isArray(optionalUnityReferences) && optionalUnityReferences.includes("TestAssemblies"))
      return { root, definition, name };
    break;
  }
  throw new Error("无法确认嵌入包测试脚本所属的测试程序集。");
}

// The Editor may report the short project junction or its physical path.
async function sameProjectPath(cwd: string, project: string, expected: string, value: unknown) {
  if (typeof value !== "string" || !value) return false;
  const actual = resolve(project, value), physical = join(cwd, expected);
  return (!relative(physical, actual) || !relative(join(project, expected), actual)) && !relative(physical, await realpath(actual));
}

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
// Encode once so a long list of non-ASCII paths does not duplicate CLI boilerplate.
const pathsArray = (paths: readonly string[]) => paths.length > 8 ? text(paths.join("\n")) + ".Split('\\n')" : 'new [] { ' + paths.map(text).join(", ") + ' }';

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
    ...(paths[0]!.startsWith("Packages/") ? [
      '    var packageInfo = UnityEditor.PackageManager.PackageInfo.FindForAssetPath(path);',
      '    if (packageInfo == null || packageInfo.source != UnityEditor.PackageManager.PackageSource.Embedded ||',
      '        packageInfo.name != path.Split(\'/\')[1] || packageInfo.assetPath != "Packages/" + packageInfo.name) return "package";',
      '    var definition = UnityEditor.Compilation.CompilationPipeline.GetAssemblyDefinitionFilePathFromScriptPath(path);',
      '    assets.Add(new { path, hash, guid, dependency = dep.ToString(), assembly, loaded, packageInfo.resolvedPath, definition });',
    ] : ['    assets.Add(new { path, hash, guid, dependency = dep.ToString(), assembly, loaded });']),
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
  const observed: Record<string, unknown>[] = [];
  for (let i = 0; i < paths.length; i += 8) {
    const part = paths.slice(i, i + 8);
    const values = await send(observe(ctx, part));
    if (!Array.isArray(values) || values.length !== part.length || values.some(v => !v || typeof v !== "object")) throw new Error("无法确认已加载的换版资源。");
    observed.push(...values);
  }
  if (paths[0]!.startsWith("Packages/")) {
    const test = await embeddedTestAssembly(cwd, paths[0]!);
    const actual = observed[0];
    if (actual?.assembly !== test.name || typeof actual.resolvedPath !== "string" || !isAbsolute(actual.resolvedPath) ||
        !await sameProjectPath(cwd, ctx.project, test.root, actual.resolvedPath) ||
        !await sameProjectPath(cwd, ctx.project, test.definition, actual.definition)) throw new Error("Editor 加载的测试包或程序集与冻结版本不一致。");
  }
  return expected.map((row, i): Asset => {
    const actual = observed[i];
    if (actual?.path !== row.path || actual.hash !== row.hash || actual.guid !== row.guid || typeof actual.dependency !== "string" ||
        !/^[a-f0-9]{32}$/.test(actual.dependency) || typeof actual.loaded !== "string" || typeof actual.assembly !== "string" ||
        (row.path.endsWith(".cs") ? !actual.assembly || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(actual.loaded)
          : actual.assembly !== "" || !/^[a-f0-9]{64}$/.test(actual.loaded))) throw new Error("换版资源与 Editor 实际导入不符。");
    return { ...row, dependency: actual.dependency, loaded: actual.loaded, assembly: actual.assembly };
  });
}

async function checkProjection(cwd: string, ctx: ResidentContext, p: ProjectionChange, installed: boolean, send: Send) {
  if (installed) {
    const [script] = await readAssets(cwd, ctx, [p.projectedFile], send);
    if (script?.assembly !== p.assembly) throw new Error("加载的独立测试程序集与冻结版本不同。");
    return;
  }
  const absent = await send([
    ready(ctx),
    'if (AppDomain.CurrentDomain.GetAssemblies().Any(a => !a.IsDynamic && a.GetName().Name == ' + text(p.assembly) + ')) return "loaded";',
    'var folder = ' + text(p.folder) + ';',
    'if (Directory.Exists(folder) || File.Exists(folder + ".meta") || AssetDatabase.IsValidFolder(folder)) return "folder";',
    'foreach (var path in ' + pathsArray([p.projectedFile, p.definition]) + ')',
    '    if (AssetDatabase.LoadMainAssetAtPath(path) != null) return "asset";',
    'return "absent";',
  ].join("\n"));
  if (absent !== "absent") throw new Error("未能确认独立测试文件和程序集均已移除。");
}

export async function transitionAssets(cwd: string, ctx: ResidentContext, paths: readonly string[], nonce: string, send: Send,
  sync: () => Promise<void>, waitForReload: () => Promise<void>, projection?: ProjectionChange, compile = false) {
  if (compile && (projection || paths.some(p => !p.startsWith("Assets/") || !p.endsWith(".cs"))))
    throw new Error("增量编译只支持已跟踪的普通脚本。");
  if (projection && paths.at(-1) !== projection.projectedFile) throw new Error("独立测试换版清单不一致。");
  if (!eligibleChanges(paths, projection)) throw new Error("不支持常驻换版的资源清单。");
  const business = projection ? paths.slice(0, -1) : paths;
  if (projection) await checkProjection(cwd, ctx, projection, projection.remove, send);
  const before = business.length ? await readAssets(cwd, ctx, business, send) : [];
  const pause = [
    ready(ctx),
    ...(compile ? observeCompile(nonce, before.map(asset => asset.assembly)) : []),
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
    ...(projection ? ['    AssetDatabase.Refresh(ImportAssetOptions.ForceSynchronousImport);'] : []),
    ...(business.length ? ['    foreach (var path in ' + pathsArray(business) + ') AssetDatabase.ImportAsset(path, ImportAssetOptions.ForceSynchronousImport | ImportAssetOptions.ForceUpdate);'] : []),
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
  if (projection) await checkProjection(cwd, ctx, projection, !projection.remove, send);
  const after = business.length ? await readAssets(cwd, ctx, business, send) : [];
  if (after.some((asset, i) => {
    const old = before[i]!;
    return asset.guid !== old.guid || asset.meta !== old.meta || asset.hash === old.hash || asset.dependency === old.dependency ||
      asset.assembly !== old.assembly || asset.loaded === old.loaded;
  })) throw new Error("不能证明后台 Editor 已加载本轮资源。");
  if (compile && await send(confirmCompile(ctx, nonce)) !== "compiled") throw new Error("未取得本轮全部程序集的编译回执。");
}
