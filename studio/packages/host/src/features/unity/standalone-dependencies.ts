import { withoutComments } from "../../core/unity-declaration.js";
import type { UnityReviewRun } from "./shared-review.js";
import type { FrozenEditModeSource } from "./external-editmode.js";
import type { FrozenInputs } from "./offline-precheck-git.js";

export type DependencyContext = Pick<UnityReviewRun, "key" | "buildTarget" | "noGraphics" | "snapshot"> & { editor?: string };

// Limit negative evidence to an actual compiler error in the Host-generated entry.
// Package installation alone says nothing about a DLL's visibility to this asmdef.
export function missingJsonReference(rows: readonly UnityReviewRun[], current: DependencyContext) {
  const snapshot = current.snapshot, source = snapshot?.testSource;
  if (!snapshot || !source || !current.editor || !snapshot.head || !ordinaryInputs(snapshot)) return false;
  const references = source.assemblyReferences ?? [];
  if (!Array.isArray(references)) return false;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!, prior = row.snapshot, test = prior?.testSource;
    if (row.key !== current.key || row.mode !== "editmode" || !prior || !test || prior.head !== snapshot.head ||
        prior.directory !== snapshot.directory || row.editor !== current.editor || row.buildTarget !== current.buildTarget ||
        row.noGraphics !== current.noGraphics || !row.started || !row.report?.pid || row.canceled || row.reusedFrom ||
        row.commit !== prior.commit || row.unityTestSource !== test.projectedFile || !ordinaryInputs(prior)) continue;
    const known = test.assemblyReferences ?? [];
    if (!Array.isArray(known) || !references.every(name => known.includes(name))) continue;
    if (row.report.nunit === "passed" && test.sha256 === source.sha256 && references.length === known.length) return false;
    if (row.state !== "failed" || row.report.nunit !== "unverified" || typeof row.message !== "string" ||
        !row.message.includes("Unity 脚本编译失败")) continue;
    const path = test.projectedFile.slice(prior.directory ? prior.directory.length + 1 : 0);
    for (const line of row.message.replaceAll("\\", "/").split(/\r?\n/)) {
      const match = /^L\d+: (Assets\/AmoEditMode_[0-9a-f]{16}\/Tests\.cs)\(\d+,\d+\): error CS0246: The type or namespace name 'Newtonsoft' could not be found\b/.exec(line);
      if (match?.[1] === path) return true;
    }
  }
  return false;
}

function ordinaryInputs(snapshot: NonNullable<DependencyContext["snapshot"]>) {
  const prefix = snapshot.directory ? snapshot.directory + "/" : "";
  return Array.isArray(snapshot.changedPaths) && snapshot.changedPaths.every(p => typeof p === "string" &&
    p.startsWith(prefix + "Assets/") && p.endsWith(".cs"));
}

// Conditional branches depend on Editor symbols. Only unambiguous imports or
// fully-qualified references are eligible. A string, comment or alias is not an import.
const provider = /\b(?:namespace|class|struct|interface|enum|record)\s+@?Newtonsoft\b/;
export function importsJson(source: string) {
  const code = withoutComments(source);
  if (provider.test(code) || /\busing\s+@?Newtonsoft\s*=|\bextern\s+alias\b/.test(code)) return false;
  let depth = 0;
  for (const line of code.split(/\r?\n/)) {
    if (/^\s*#\s*if\b/.test(line)) depth++;
    else if (/^\s*#\s*endif\b/.test(line)) depth = Math.max(0, depth - 1);
    else if (!depth && /(?:(?:^|[;{}])\s*(?:global\s+)?using\s+(?:static\s+|[\w@]+\s*=\s*)?(?:global\s*::\s*)?|\bglobal\s*::\s*)Newtonsoft\s*\.\s*Json\b/.test(line)) return true;
  }
  return false;
}

async function noProviderIn(input: FrozenInputs, paths: string[]) {
  const entries = await input.entries(paths);
  if (entries.size !== paths.length) return false;
  for (const text of (await input.blobs(entries)).values()) {
    if (text.includes("\0") || text.startsWith("version https://git-lfs.") || provider.test(withoutComments(text))) return false;
  }
  return true;
}

// With no matching diagnostic, prove absence only in a closed, source-only
// project. A package, embedded dependency, DLL or compiler override is ambiguous.
async function noExternalJsonProvider(input: FrozenInputs) {
  const names = ["Packages/manifest.json", "Packages/packages-lock.json"].map(p => input.prefix + p);
  const manifests = await input.blobs(await input.entries(names));
  if (!manifests.has(names[0]!)) return false;
  for (const body of manifests.values()) {
    const deps = JSON.parse(body).dependencies;
    if (!deps || typeof deps !== "object" || Array.isArray(deps) || Object.keys(deps).length) return false;
  }
  const files = await input.projectFiles();
  if (files.some(p => /\.(dll|rsp|winmd)$/i.test(p) || p.startsWith(input.prefix + "Packages/") && !names.includes(p))) return false;
  return noProviderIn(input, files.filter(p => /\.cs$/i.test(p)));
}

export async function checkJsonDependency(input: FrozenInputs, source: FrozenEditModeSource, code: string, previouslyMissing: () => boolean) {
  if (!importsJson(code)) return;
  let missing: string | undefined;
  try {
    if (previouslyMissing()) {
      // A changed C# file could itself introduce a provider, even on the same HEAD.
      const paths = (await input.changed()).filter(p => p.endsWith(".cs") && p !== source.projectedFile);
      if (await noProviderIn(input, paths)) missing = "同一工程基线、Editor 和平台的独立测试已报 CS0246，本轮没有新增程序集引用。";
    } else if (await noExternalJsonProvider(input)) {
      missing = "冻结工程没有外部包、预编译依赖或提供该命名空间的源码。";
    }
  } catch { /* Incomplete inputs cannot prove a missing reference. */ }
  if (missing) throw new Error("独立 EditMode 测试 " + source.file + " 引用了 Newtonsoft.Json。" + missing +
    "请核对 testSource.assemblyReferences 中实际提供该命名空间的程序集，或移除不需要的引用。简单 JSON 可用 UnityEngine.JsonUtility。未启动 Unity。");
  return "独立测试使用 Newtonsoft.Json，尚未确认该程序集能否访问此依赖。工程安装了包也可能缺少引用，请核对 testSource.assemblyReferences。";
}
