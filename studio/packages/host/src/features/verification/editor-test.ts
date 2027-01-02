import { createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { HostError } from "../../core/shared.js";
import type { ExternalTestSource } from "./editmode-source.js";
import { withoutComments } from "../../core/unity-declaration.js";

export type FrozenEditModeSource = ExternalTestSource & { sha256: string; assembly: string; projectedFile: string };
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

// Inspect the whole entry file, including setup and local helpers. An EditMode
// test can build content and rewrite Assets even when its name only says Verify.
export const packagingMethods = [
  "BuildPlayerContent", "CleanPlayerContent", "BuildContentUpdate", "BuildAssetBundles",
  "BuildAssetBundle", "BuildAssetBundleExplicitAssetNames", "BuildStreamedSceneAssetBundle", "BuildPlayer",
];
const buildCall = new RegExp("\\b(" + packagingMethods.join("|") + ")\\s*\\(", "g");

export function checkBackgroundSource(source: string, path: string) {
  const code = withoutComments(source);
  // Game tests can also have a BuildPlayer helper for creating a character.
  const call = [...code.matchAll(buildCall)].find(match =>
    match[1] !== "BuildPlayer" || /\b(?:BuildPipeline|BuildPlayerOptions|BuildPlayerWindow)\b/.test(code));
  if (call) throw new HostError("conflict",
    "打包验证只允许在前台进行。后台已拦截 " + call[1] + "（" + path + "）。请在已打开的原工程用 unity_editor_slot 申请已有的 EditMode 用例。前台不可用时停止，不要改用后台。普通测试请与打包代码分文件。");
}

export const editModeAssembly = (file: string) => "Amo.EditMode.Tests." + hash(file).slice(0, 16);

export function projectEditorTest(source: ExternalTestSource, bytes: Buffer, layout: {
  folder: string; assembly: string; projectedFile: string; definition: string;
}) {
  const sha256 = hash(bytes);
  if (source.sha256 && sha256 !== source.sha256)
    throw new HostError("conflict", "独立测试源码已变化，请重新预检并核对 sha256。");
  if (!bytes.length || !isUtf8(bytes) || bytes.includes(0))
    throw new HostError("bad_request", "独立测试源码须是非空的 UTF-8 C# 文件。");
  checkBackgroundSource(bytes.toString("utf8"), source.file);
  const { folder, assembly, projectedFile, definition } = layout;
  const references = [...(source.assemblyReferences ?? [])].sort();
  const frozen: FrozenEditModeSource = { file: source.file, assemblyReferences: references, sha256, assembly, projectedFile };
  const meta = editorTestMeta;
  const files = new Map<string, Buffer>([
    [folder + ".meta", meta(folder, "DefaultImporter")],
    [projectedFile, bytes],
    [projectedFile + ".meta", meta(projectedFile, "MonoImporter")],
    [definition, Buffer.from(JSON.stringify({ name: assembly, references, includePlatforms: ["Editor"],
      optionalUnityReferences: ["TestAssemblies"], autoReferenced: false }, null, 2) + "\n")],
    [definition + ".meta", meta(definition, "AssemblyDefinitionImporter")],
  ]);
  return { folder, frozen, files };
}

export function editorTestMeta(name: string, importer: string) {
  return Buffer.from("fileFormatVersion: 2\nguid: " + hash("amo-editmode:" + name).slice(0, 32) + "\n" +
    (importer === "DefaultImporter" ? "folderAsset: yes\n" : "") + importer + ":\n  externalObjects: {}\n  userData: \n  assetBundleName: \n  assetBundleVariant: \n");
}
