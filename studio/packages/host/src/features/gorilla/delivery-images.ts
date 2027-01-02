import { createHash } from "node:crypto";
import { lstatSync, openAsBlob } from "node:fs";
import { HostError } from "../../core/shared.js";

export const MAX_VISUAL_BYTES = 100 * 1024 * 1024;

function pictureStamp(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile()) throw new HostError("conflict", "本机验收图片不可用。");
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join("/");
}

// Single PNGs and GIFs do not have a screenshot manifest. Pin the bytes for both HTML and standalone retries.
export async function pictureBlob(file: { path: string; size: number }, format: "png" | "gif", expected?: string) {
  const stamp = pictureStamp(file.path);
  const blob = await openAsBlob(file.path, { type: "image/" + format }).catch(() => null);
  if (!blob || !file.size || file.size !== blob.size || file.size > MAX_VISUAL_BYTES)
    throw new HostError("conflict", "验收图片已变更或无法读取，请检查后重试。");
  const hash = createHash("sha256");
  for await (const chunk of blob.stream()) hash.update(chunk);
  const sha256 = hash.digest("hex");
  if (expected && sha256 !== expected) throw new HostError("conflict", "本机验收图片内容已变化，请重新核对。");
  return { blob, sha256, assertCurrent: () => {
    if (pictureStamp(file.path) !== stamp) throw new HostError("conflict", "核对附件期间本机验收图片已变化。");
  } };
}

export type ScreenshotIdentity = { label: string; sha256: string };
export type DeliveryScreenshots = {
  entries: ScreenshotIdentity[];
  media: (index: number) => Promise<{ path: string; size: number }>;
  started: number;
  beforeSend: (count: number) => void;
};

export const screenshotName = (runId: string, index: number) => "AMO-Unity-" + runId + (index ? "-" + String(index).padStart(4, "0") : "") + ".png";

// Read one original at a time. Bind the actual outgoing bytes to the audited digest,
// even if another process changes the file after the initial group check.
export async function screenshotBytes(group: DeliveryScreenshots, index: number, file: { path: string; size: number }) {
  const blob = await openAsBlob(file.path);
  if (!file.size || blob.size !== file.size || file.size > 32 * 1024 * 1024)
    throw new HostError("conflict", "本版验收截图大小已变化或超限。");
  const bytes = Buffer.from(await blob.arrayBuffer());
  if (bytes.toString("hex", 0, 8) !== "89504e470d0a1a0a" ||
      createHash("sha256").update(bytes).digest("hex") !== group.entries[index]?.sha256)
    throw new HostError("conflict", "本版验收截图内容与记录不一致。");
  return bytes;
}
