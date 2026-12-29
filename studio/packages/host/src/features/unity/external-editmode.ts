import { createHash } from "node:crypto";
import { posix } from "node:path";
import { isUtf8 } from "node:buffer";
import { HostError } from "../../core/shared.js";
import type { ExternalTestSource } from "../verification/editmode-source.js";
import { checkBackgroundSource } from "./packaging.js";

export type FrozenEditModeSource = ExternalTestSource & { sha256: string; assembly: string; projectedFile: string };
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

export function editModeLayout(directory: string, file: string) {
  const id = hash(file).slice(0, 16);
  const folder = posix.join(directory, "Assets", "AmoEditMode_" + id);
  const assembly = "Amo.EditMode.Tests." + id;
  const projectedFile = folder + "/Tests.cs";
  const definition = folder + "/" + assembly + ".asmdef";
  return { folder, assembly, projectedFile, definition };
}

export type ProjectionChange = ReturnType<typeof editModeLayout> & { remove: boolean };

// The host owns the destination, importer metadata and assembly settings. They exist only
// in the ephemeral Git tree. Stable paths/GUIDs avoid re-importing an unrelated assembly.
export function editModeProjection(directory: string, source: ExternalTestSource, bytes: Buffer) {
  const sha256 = hash(bytes);
  if (source.sha256 && sha256 !== source.sha256)
    throw new HostError("conflict", "独立测试源码已变化，请重新预检并核对 sha256。");
  if (!bytes.length || !isUtf8(bytes) || bytes.includes(0))
    throw new HostError("bad_request", "独立测试源码须是非空的 UTF-8 C# 文件。");
  checkBackgroundSource(bytes.toString("utf8"), source.file);
  const { folder, assembly, projectedFile, definition } = editModeLayout(directory, source.file);
  const references = [...(source.assemblyReferences ?? [])].sort();
  const frozen: FrozenEditModeSource = { file: source.file, assemblyReferences: references, sha256, assembly, projectedFile };
  const meta = (name: string, importer: string) => Buffer.from("fileFormatVersion: 2\nguid: " +
    hash("amo-editmode:" + name).slice(0, 32) + "\n" + (name === folder ? "folderAsset: yes\n" : "") +
    importer + ":\n  externalObjects: {}\n  userData: \n  assetBundleName: \n  assetBundleVariant: \n");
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
