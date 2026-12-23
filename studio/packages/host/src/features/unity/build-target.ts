import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { PlaneUnityBuildTarget } from "@amo-studio/protocol";

// UnityEditor.BuildTarget values mapped to Unity's -buildTarget arguments.
const targets = new Map<number, PlaneUnityBuildTarget>([
  [2, "osxuniversal"], [9, "ios"], [13, "android"], [19, "win64"], [20, "webgl"],
  [21, "windowsstoreapps"], [24, "linux64"], [37, "tvos"], [47, "visionos"],
]);
const align = (position: number) => Math.ceil(position / 4) * 4;

function activeTargetId(asset: Buffer): number | undefined {
  // Unity's format 22 stores a big-endian header and, on Windows, little-endian metadata and payload.
  const headerSize = 48;
  if (asset.length < headerSize || asset.readUInt32BE(8) !== 22 || asset[16] !== 0 || asset.readBigUInt64BE(24) !== BigInt(asset.length)) return;
  const metadataEnd = headerSize + asset.readUInt32BE(20);
  const dataOffset = Number(asset.readBigUInt64BE(32));
  if (dataOffset < metadataEnd || dataOffset > asset.length - 12) return;

  const versionEnd = asset.indexOf(0, headerSize);
  const treeFlag = versionEnd + 5; // Unity version terminator, then the serialized file's platform field.
  const type = treeFlag + 5; // Type-tree flag and serialized type count.
  const tree = type + 23; // Class ID, stripped flag, script index and type hash.
  if (versionEnd < headerSize || tree + 8 > metadataEnd || asset[treeFlag] !== 1 || asset.readUInt32LE(treeFlag + 1) !== 1 ||
      asset.readUInt32LE(type) !== 1051) return; // EditorUserBuildSettings

  const nodes = asset.readUInt32LE(tree), nodeSize = 32, firstNode = tree + 8;
  const strings = firstNode + nodes * nodeSize, stringsEnd = strings + asset.readUInt32LE(tree + 4);
  if (nodes < 10 || stringsEnd + 8 > metadataEnd) return;
  const field = (index: number) => {
    const name = strings + asset.readUInt32LE(firstNode + index * nodeSize + 8);
    if (name >= stringsEnd) return;
    const end = asset.indexOf(0, name);
    if (end >= name && end < stringsEnd) return asset.toString("utf8", name, end);
  };
  // Check the serialized layout up to m_ActiveBuildTarget: hide flags, then a vector of aligned build-location strings.
  const sizes = [-1, 4, -1, -1, 4, -1, -1, 4, 1, 4];
  const levels = [0, 1, 1, 2, 3, 3, 4, 5, 5, 1];
  if (field(2) !== "m_BuildLocation" || field(9) !== "m_ActiveBuildTarget" || sizes.some((size, index) => {
    const node = firstNode + index * nodeSize;
    return asset[node + 2] !== levels[index] || asset.readInt32LE(node + 12) !== size;
  })) return;

  const object = align(stringsEnd + 8); // Type dependencies (zero), object count, then the aligned object record.
  if (object + 24 > metadataEnd || asset.readUInt32LE(stringsEnd) !== 0 || asset.readUInt32LE(stringsEnd + 4) !== 1 ||
      asset.readUInt32LE(object + 20) !== 0) return;
  const start = dataOffset + Number(asset.readBigUInt64LE(object + 8));
  const end = start + asset.readUInt32LE(object + 16);
  if (end > asset.length || end - start < 12) return;
  const locations = asset.readUInt32LE(start + 4);
  let offset = start + 8;
  if (locations > (end - offset - 4) / 4) return;
  for (let index = 0; index < locations; index++) {
    offset = align(offset + 4 + asset.readUInt32LE(offset));
    if (offset + 4 > end) return;
  }
  return asset.readInt32LE(offset);
}

export function sourceUnityBuildTarget(project: string): PlaneUnityBuildTarget | undefined {
  const file = join(project, "Library", "EditorUserBuildSettings.asset");
  try {
    const stat = statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 1024 * 1024) return;
    const id = activeTargetId(readFileSync(file));
    return id === undefined ? undefined : targets.get(id);
  } catch { return; }
}
