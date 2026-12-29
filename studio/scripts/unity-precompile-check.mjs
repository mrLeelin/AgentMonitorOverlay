import { execFile } from "node:child_process";
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { PLACEMENTS_KEY, REVIEW_ROOT_KEY, REVIEW_RUNS_KEY, refsProjectDirectory, unityPlacement, unityStorageRoot } from "../packages/host/src/store/review-layout.ts";

const exec = promisify(execFile);
const GUID_LINE = /^guid:[ \t]*([a-f0-9]{32})[ \t]*\r?$/mi;

function parseArgs(argv) {
  const args = { asmdef: "", unityProject: "", editor: "", defines: [], emitRsp: false, emitRspPath: "" };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--unity-project" && argv[i + 1]) args.unityProject = argv[++i];
    else if (token === "--editor" && argv[i + 1]) args.editor = argv[++i];
    else if (token === "--define" && argv[i + 1]) args.defines.push(argv[++i]);
    else if (token === "--emit-rsp") {
      args.emitRsp = true;
      if (argv[i + 1] && !argv[i + 1].startsWith("-")) args.emitRspPath = argv[++i];
    }
    else if (!token.startsWith("-") && !args.asmdef) args.asmdef = token;
    else throw new Error(`未知参数：${token}`);
  }
  if (!args.asmdef) {
    throw new Error("用法：node scripts/unity-precompile-check.mjs <asmdef路径> [--unity-project <完整Unity工程或共享验收树路径>] [--editor <Unity.exe路径>] [--define SYMBOL] [--emit-rsp [rsp输出路径]]");
  }
  return args;
}

function findUnityProjectUpwards(startDir) {
  let cur = resolve(startDir);
  while (true) {
    if (existsSync(join(cur, "ProjectSettings", "ProjectVersion.txt")) && existsSync(join(cur, "Assets"))) return cur;
    const parent = dirname(cur);
    if (parent === cur) return "";
    cur = parent;
  }
}

/** Pure-filesystem .git / worktree common-dir resolution so sparse checkouts work even when sandboxes forbid Node child processes. */
function findGitRepoRootSync(startDir) {
  let cur = resolve(startDir);
  while (true) {
    const dotGit = join(cur, ".git");
    const st = lstatSync(dotGit, { throwIfNoEntry: false });
    if (st?.isDirectory()) return realpathSync(cur);
    if (st?.isFile()) {
      const content = readFileSync(dotGit, "utf8");
      const match = /^gitdir:\s*(.+?)\s*$/mi.exec(content);
      if (match?.[1]) {
        const gitDir = resolve(cur, match[1]);
        const commonFile = join(gitDir, "commondir");
        const commonDir = existsSync(commonFile)
          ? resolve(gitDir, readFileSync(commonFile, "utf8").trim())
          : gitDir;
        return dirname(realpathSync(commonDir));
      }
    }
    const parent = dirname(cur);
    if (parent === cur) return "";
    cur = parent;
  }
}

async function sharedUnityRoot() {
  const data = resolve(process.env.AMO_STUDIO_DATA_DIR ?? join(import.meta.dirname, "..", ".data"));
  const path = join(data, "studio.db");
  if (!existsSync(path)) return { root: unityStorageRoot(data) };
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const layout = db.prepare("SELECT value FROM kv WHERE key = ?").get(REVIEW_ROOT_KEY)?.value;
    const saved = db.prepare("SELECT value FROM kv WHERE key = ?").get(REVIEW_RUNS_KEY)?.value;
    const rows = saved ? JSON.parse(saved) : [];
    if (!Array.isArray(rows)) throw new Error("Unity 验收登记不可读。");
    const bindings = db.prepare("SELECT value FROM kv WHERE key = ?").get(PLACEMENTS_KEY)?.value;
    return { root: unityStorageRoot(data, layout, rows.length > 0), rows, bindings: bindings ? JSON.parse(bindings) : [] };
  } finally { db.close(); }
}

async function discoverFullUnityProject(asmdefDir, explicit) {
  if (explicit) return resolve(explicit);
  const local = findUnityProjectUpwards(asmdefDir);
  if (local && existsSync(join(local, "Library", "ScriptAssemblies"))) return local;
  // Resolve main repo / Studio shared checkout via filesystem .git (no subprocess needed).
  try {
    const repoRoot = findGitRepoRootSync(asmdefDir);
    if (repoRoot) {
      const candidates = [];
      if (existsSync(join(repoRoot, "ProjectSettings", "ProjectVersion.txt"))) candidates.push(repoRoot);
      for (const entry of await readdir(repoRoot, { withFileTypes: true }).catch(() => [])) {
        if (entry.isDirectory() && existsSync(join(repoRoot, entry.name, "ProjectSettings", "ProjectVersion.txt"))) {
          candidates.push(join(repoRoot, entry.name));
        }
      }
      // Prefer Studio's shared Unity checkout if its Library/ScriptAssemblies exists (matches the exact acceptance tree).
      const studioData = await sharedUnityRoot().catch(() => undefined);
      for (const proj of candidates) {
        if (!studioData) break;
        const { root, rows = [] } = studioData;
        const { key, refs } = unityPlacement(proj, root, rows, undefined, studioData.bindings);
        const rel = relative(repoRoot, proj);
        const directory = refs ? refsProjectDirectory(key, refs) : join(root, key);
        const shared = join(directory, "worktree", rel);
        const assemblies = join(shared, "Library", "ScriptAssemblies");
        if (!existsSync(assemblies)) continue;
        if (refs && (process.platform !== "win32" || String(statSync(assemblies, { bigint: true }).dev) !== refs.serial ||
            relative(assemblies, realpathSync.native(assemblies)) || relative(repoRoot, findGitRepoRootSync(shared)))) continue;
        return shared;
      }
      for (const proj of candidates) {
        if (existsSync(join(proj, "Library", "ScriptAssemblies"))) return proj;
      }
      if (candidates[0]) return candidates[0];
    }
  } catch { /* fall back to local */ }
  return local;
}

function readJsonSafe(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; }
}

function findUnityEditor(unityProject, explicit) {
  if (explicit) return resolve(explicit);
  const versionFile = join(unityProject, "ProjectSettings", "ProjectVersion.txt");
  const version = existsSync(versionFile) ? /^m_EditorVersion:\s*([\w.]+)\s*$/m.exec(readFileSync(versionFile, "utf8"))?.[1] : undefined;
  const candidates = [];
  if (process.env.AMO_STUDIO_UNITY_EDITOR) candidates.push(process.env.AMO_STUDIO_UNITY_EDITOR);
  if (version) {
    const hub = process.env.APPDATA ? readJsonSafe(join(process.env.APPDATA, "UnityHub", "secondaryInstallPath.json")) : undefined;
    if (typeof hub === "string" && isAbsolute(hub)) candidates.push(join(hub, version, "Editor", "Unity.exe"));
    for (const pf of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean)) {
      candidates.push(join(pf, "Unity", "Hub", "Editor", version, "Editor", "Unity.exe"));
    }
  }
  const found = candidates.find((p) => p && statSync(p, { throwIfNoEntry: false })?.isFile());
  if (!found) throw new Error(`找不到 Unity Editor${version ? ` (${version})` : ""}，请通过 --editor 或 AMO_STUDIO_UNITY_EDITOR 指定 Unity.exe。`);
  return found;
}

async function walkFiles(dir, predicate, results = [], skipNestedAsmdef = false, isRoot = true) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  if (!isRoot && skipNestedAsmdef && entries.some((e) => e.isFile() && e.name.endsWith(".asmdef"))) return results;
  const subdirs = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (["Library", "Temp", "Logs", "obj", ".git", "node_modules"].includes(entry.name)) continue;
      subdirs.push(full);
    } else if (entry.isFile() && predicate(entry.name, full)) {
      results.push(full);
    }
  }
  if (subdirs.length) {
    await Promise.all(subdirs.map((sub) => walkFiles(sub, predicate, results, skipNestedAsmdef, false)));
  }
  return results;
}

async function checkMetaGuids(files) {
  const issues = [];
  const seen = new Map();
  for (const file of files) {
    const metaPath = `${file}.meta`;
    if (!existsSync(metaPath) || !lstatSync(metaPath).isFile()) {
      issues.push(`缺少 .meta 文件：${file}`);
      continue;
    }
    const content = await readFile(metaPath, "utf8");
    const guid = GUID_LINE.exec(content)?.[1]?.toLowerCase();
    if (!guid) {
      issues.push(`.meta 缺少合法 32 位十六进制 GUID：${metaPath}`);
      continue;
    }
    const prev = seen.get(guid);
    if (prev) issues.push(`.meta GUID 重复 (${guid})：${prev} 与 ${metaPath}`);
    else seen.set(guid, metaPath);
  }
  return issues;
}

async function indexAsmdefGuids(searchRoots) {
  const map = new Map();
  for (const root of searchRoots) {
    if (!existsSync(root)) continue;
    const metas = await walkFiles(root, (name) => name.endsWith(".asmdef.meta"));
    for (const metaPath of metas) {
      const guid = GUID_LINE.exec(await readFile(metaPath, "utf8").catch(() => ""))?.[1]?.toLowerCase();
      if (!guid || map.has(guid)) continue;
      const asmdef = readJsonSafe(metaPath.slice(0, -5));
      if (asmdef?.name) map.set(guid, asmdef.name);
    }
  }
  return map;
}

function isManagedPeDll(filePath) {
  let fd;
  try {
    fd = openSync(filePath, "r");
    const header = Buffer.alloc(1024);
    const n = readSync(fd, header, 0, header.length, 0);
    if (n < 0x40 || header[0] !== 0x4d || header[1] !== 0x5a) return false; // MZ
    const pe = header.readUInt32LE(0x3c);
    if (pe + 0x18 > n || header.readUInt32LE(pe) !== 0x00004550) return false; // PE\0\0
    const opt = pe + 24;
    const magic = header.readUInt16LE(opt);
    const clrOffset = magic === 0x10b ? opt + 208 : magic === 0x20b ? opt + 224 : -1;
    if (clrOffset < 0 || clrOffset + 8 > n) return false;
    return header.readUInt32LE(clrOffset) !== 0 && header.readUInt32LE(clrOffset + 4) !== 0;
  } catch { return false; } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function indexPrecompiledDlls(unityProject) {
  const map = new Map();
  const autoAssets = [];
  const add = (dll, fromAssets) => {
    if (!isManagedPeDll(dll)) return;
    const key = basename(dll).toLowerCase();
    if (!map.has(key)) map.set(key, dll);
    if (fromAssets) {
      const meta = existsSync(`${dll}.meta`) ? readFileSync(`${dll}.meta`, "utf8") : "";
      // Skip explicit non-autoReferenced or Editor-excluded plugins when auto-referencing.
      const notAuto = /^\s*autoReferenced:\s*0\s*$/m.test(meta);
      const editorDisabled = /first:\s*\n\s*Editor:\s*Editor\s*\n\s*second:\s*\n\s*enabled:\s*0/m.test(meta);
      const isEditorPath = /(?:^|[\\/])Editor(?:[\\/]|$)/i.test(relative(unityProject, dll));
      if (!notAuto && !editorDisabled && !isEditorPath) autoAssets.push(dll);
    }
  };
  // Fast path via git ls-files (avoids walking tens of thousands of art/prefab assets).
  let usedGit = false;
  try {
    const out = (await exec("git", ["--no-optional-locks", "-C", unityProject, "ls-files", "-z", "--", "Assets/*.dll", "Assets/**/*.dll", "Packages/*.dll", "Packages/**/*.dll"], {
      windowsHide: true, timeout: 15_000, maxBuffer: 8 * 1024 * 1024,
    })).stdout;
    usedGit = true;
    for (const rel of out.split("\0").filter(Boolean)) {
      const full = join(unityProject, rel);
      if (existsSync(full)) add(full, rel.startsWith("Assets/") || rel.startsWith("Assets\\"));
    }
  } catch { /* non-git directory: fall back to filesystem walk */ }
  if (!usedGit) {
    for (const [sub, fromAssets] of [["Assets", true], ["Packages", false]]) {
      const root = join(unityProject, sub);
      if (!existsSync(root)) continue;
      for (const dll of await walkFiles(root, (name) => name.toLowerCase().endsWith(".dll"))) add(dll, fromAssets);
    }
  }
  const pkgCache = join(unityProject, "Library", "PackageCache");
  if (existsSync(pkgCache)) {
    for (const dll of await walkFiles(pkgCache, (name) => name.toLowerCase().endsWith(".dll"))) add(dll, false);
  }
  return { map, autoAssets };
}

function collectDllsFlat(dir) {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir).filter((name) => name.toLowerCase().endsWith(".dll")).map((name) => join(dir, name));
  } catch { return []; }
}

function readProjectDefines(unityProject) {
  const settingsPath = join(unityProject, "ProjectSettings", "ProjectSettings.asset");
  if (!existsSync(settingsPath)) return [];
  const content = readFileSync(settingsPath, "utf8");
  const set = new Set();
  for (const match of content.matchAll(/^\s+(?:1|4|7|13|19):\s*([^\r\n]+)$/gm)) {
    for (const token of match[1].split(";")) {
      const sym = token.trim();
      if (/^[A-Za-z_]\w*$/.test(sym)) set.add(sym);
    }
  }
  return [...set];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const asmdefPath = resolve(args.asmdef);
  if (!existsSync(asmdefPath) || extname(asmdefPath).toLowerCase() !== ".asmdef") {
    throw new Error(`找不到有效的 .asmdef 文件：${asmdefPath}`);
  }
  const asmdefDir = dirname(asmdefPath);
  const asmdef = JSON.parse(await readFile(asmdefPath, "utf8"));
  const csFiles = await walkFiles(asmdefDir, (name) => name.toLowerCase().endsWith(".cs"), [], true, true);
  if (!csFiles.length) throw new Error(`目录 ${asmdefDir} 下没有可编译的 .cs 文件。`);

  const metaIssues = await checkMetaGuids([asmdefPath, ...csFiles]);
  if (metaIssues.length) {
    console.error("Meta GUID 校验失败：");
    for (const issue of metaIssues) console.error("  - " + issue);
    process.exitCode = 1;
    return;
  }

  const unityProject = await discoverFullUnityProject(asmdefDir, args.unityProject);
  if (!unityProject || !existsSync(join(unityProject, "Library", "ScriptAssemblies"))) {
    throw new Error(`找不到含 Library/ScriptAssemblies 的完整 Unity 工程（当前探测：${unityProject || "无"}）。请传 --unity-project <路径>。`);
  }
  const editorExe = findUnityEditor(unityProject, args.editor);
  const editorData = join(dirname(editorExe), "Data");
  const netcorerun = join(editorData, "netcorerun", process.platform === "win32" ? "netcorerun.exe" : "netcorerun");
  const cscDll = join(editorData, "DotNetSdkRoslyn", "csc.dll");
  if (!existsSync(netcorerun) || !existsSync(cscDll)) {
    throw new Error(`Unity Editor 缺少 Roslyn 编译器：${cscDll}`);
  }

  // Resolve references strictly according to .asmdef (matching Unity's compilation boundary).
  const scriptAssembliesDir = join(unityProject, "Library", "ScriptAssemblies");
  const asmdefRefs = Array.isArray(asmdef.references) ? asmdef.references : [];
  const needGuidLookup = asmdefRefs.some((r) => typeof r === "string" && r.startsWith("GUID:"));
  const guidMap = needGuidLookup
    ? await indexAsmdefGuids([join(unityProject, "Assets"), join(unityProject, "Packages"), join(unityProject, "Library", "PackageCache")])
    : new Map();

  const references = new Map();
  const addRef = (dllPath) => {
    const key = basename(dllPath).toLowerCase();
    if (!references.has(key)) references.set(key, dllPath);
  };

  // Unity Engine / Editor modules + unity-4.8-api reference assemblies.
  for (const dll of collectDllsFlat(join(editorData, "Managed", "UnityEngine"))) addRef(dll);
  const refApi = join(editorData, "UnityReferenceAssemblies", "unity-4.8-api");
  if (existsSync(refApi)) {
    for (const dll of collectDllsFlat(refApi)) addRef(dll);
    for (const dll of collectDllsFlat(join(refApi, "Facades"))) addRef(dll);
  } else {
    const netstd = join(editorData, "NetStandard", "ref", "2.1.0", "netstandard.dll");
    if (existsSync(netstd)) addRef(netstd);
  }

  // ScriptAssemblies referenced by this .asmdef.
  const missingRefs = [];
  for (const raw of asmdefRefs) {
    if (typeof raw !== "string" || !raw) continue;
    let name = raw;
    if (raw.startsWith("GUID:")) {
      const resolved = guidMap.get(raw.slice(5).toLowerCase());
      if (!resolved) { missingRefs.push(raw); continue; }
      name = resolved;
    }
    const dll = join(scriptAssembliesDir, name.endsWith(".dll") ? name : `${name}.dll`);
    if (existsSync(dll)) addRef(dll);
    else missingRefs.push(`${raw} (${dll})`);
  }

  // optionalUnityReferences: ["TestAssemblies"] adds UnityEngine.TestRunner / UnityEditor.TestRunner / nunit.framework.
  const hasTestAssemblies = Array.isArray(asmdef.optionalUnityReferences) && asmdef.optionalUnityReferences.includes("TestAssemblies");
  if (hasTestAssemblies) {
    for (const testDll of ["UnityEngine.TestRunner.dll", "UnityEditor.TestRunner.dll"]) {
      const p = join(scriptAssembliesDir, testDll);
      if (existsSync(p)) addRef(p);
    }
  }

  // Precompiled DLL references (honors overrideReferences like Unity does).
  const { map: precompiledMap, autoAssets } = await indexPrecompiledDlls(unityProject);
  if (asmdef.overrideReferences) {
    for (const dllName of asmdef.precompiledReferences ?? []) {
      const dll = precompiledMap.get(String(dllName).toLowerCase());
      if (dll) addRef(dll);
      else missingRefs.push(`precompiled:${dllName}`);
    }
    if (hasTestAssemblies && !references.has("nunit.framework.dll")) {
      const nunit = precompiledMap.get("nunit.framework.dll");
      if (nunit) addRef(nunit);
    }
  } else {
    for (const dll of autoAssets) addRef(dll);
    if (hasTestAssemblies) {
      const nunit = precompiledMap.get("nunit.framework.dll");
      if (nunit) addRef(nunit);
    }
  }

  if (missingRefs.length) {
    console.error("以下 .asmdef 引用未能解析为已编译 DLL：");
    for (const m of missingRefs) console.error("  - " + m);
    process.exitCode = 1;
    return;
  }

  const defines = new Set([
    "UNITY_EDITOR", "UNITY_EDITOR_WIN", "UNITY_INCLUDE_TESTS", "ENABLE_TESTS", "DEBUG", "TRACE",
    "UNITY_6000_0_OR_NEWER", "UNITY_2022_3_OR_NEWER", "UNITY_2021_3_OR_NEWER",
    ...readProjectDefines(unityProject),
    ...args.defines,
  ]);

  const scratch = args.emitRsp && args.emitRspPath ? dirname(resolve(args.emitRspPath)) : await mkdtemp(join(tmpdir(), "amo-unity-precompile-"));
  await mkdir(scratch, { recursive: true });
  const rspPath = args.emitRsp && args.emitRspPath ? resolve(args.emitRspPath) : join(scratch, "compile.rsp");
  const outDll = join(scratch, `${asmdef.name || "PrecompileCheck"}.dll`);
  const rspLines = [
    "-t:library",
    "-nostdlib+",
    "-nologo",
    "-deterministic",
    "-langversion:9.0",
    "-utf8output",
    "-preferreduilang:en-US",
    "-nowarn:0169,0649,0282,1701,1702",
    `-out:"${outDll}"`,
    ...[...defines].map((d) => `-define:${d}`),
    ...[...references.values()].map((r) => `-r:"${r}"`),
    ...csFiles.map((f) => `"${f}"`),
  ];

  const emitInfo = (mode) => ({
    ok: true,
    mode,
    assembly: asmdef.name,
    files: csFiles.length,
    references: references.size,
    unityProject,
    netcorerun,
    cscDll,
    rspPath,
    outDll,
    powershellCommand: `$env:DOTNET_MULTILEVEL_LOOKUP='0'; & '${netcorerun.replace(/'/g, "''")}' '${cscDll.replace(/'/g, "''")}' -noconfig '@${rspPath.replace(/'/g, "''")}'`,
  });

  await writeFile(rspPath, rspLines.join("\n"), "utf8");
  if (args.emitRsp) {
    console.log(JSON.stringify(emitInfo("emit-rsp"), null, 2));
    return;
  }

  let keepScratch = false;
  const startedAt = Date.now();
  try {
    const result = await exec(netcorerun, [cscDll, "-noconfig", `@${rspPath}`], {
      windowsHide: true,
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, DOTNET_MULTILEVEL_LOOKUP: "0" },
    });
    const elapsedMs = Date.now() - startedAt;
    console.log(JSON.stringify({
      ok: true,
      assembly: asmdef.name,
      files: csFiles.length,
      references: references.size,
      unityProject,
      elapsedMs,
      ...(result.stdout.trim() ? { warnings: result.stdout.trim().split(/\r?\n/).slice(0, 10) } : {}),
    }, null, 2));
  } catch (error) {
    if (error?.code === "EPERM" || error?.code === "EACCES") {
      keepScratch = true;
      console.log(JSON.stringify(emitInfo("spawn-blocked-fallback"), null, 2));
      process.exitCode = 2;
      return;
    }
    const elapsedMs = Date.now() - startedAt;
    const output = [error.stdout, error.stderr].filter(Boolean).join("\n").trim();
    const errors = output.split(/\r?\n/).filter((l) => /\berror CS\d+:/.test(l));
    console.error(`Unity Roslyn 预编译失败（${asmdef.name}，${elapsedMs}ms，${errors.length} 条错误）：`);
    console.error(errors.length ? errors.join("\n") : output || error.message);
    process.exitCode = 1;
  } finally {
    if (!keepScratch) await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
