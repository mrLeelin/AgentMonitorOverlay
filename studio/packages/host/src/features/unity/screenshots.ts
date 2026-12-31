import { createHash } from "node:crypto";
import { constants, createReadStream, lstatSync, readFileSync, realpathSync } from "node:fs";
import { copyFile, opendir, readFile, rename, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import type { UnityVisualAudit } from "@amo-studio/protocol";
import { inspectVisual, isUnityImage } from "./visual-review.js";

export const maxScreenshots = 32;
const maxBytes = 32 * 1024 * 1024;
const maxGroupBytes = 256 * 1024 * 1024;
export const screenshotName = (n: number) => n === 0 ? "runtime.png" : "runtime-" + String(n).padStart(4, "0") + ".png";
export const frameName = (n: number) => "frame-" + String(n).padStart(4, "0") + ".png";

// Static steps are explicitly declared. A broken animation index must never change the interpretation of a run.
export function screenshotLabels(dir: string): string[] | undefined {
  const path = join(dir, "screenshots.json");
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  if (!regularEvidence(path, 16384)) throw new Error("独立截图清单无效。");
  let labels: unknown;
  try { labels = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")); } catch { /* Report an actionable error below. */ }
  if (!Array.isArray(labels) || labels.length < 2 || labels.length > maxScreenshots ||
      labels.some(s => typeof s !== "string" || !s.trim() || s.length > 80 || /[\x00-\x1f]/.test(s)))
    throw new Error("screenshots.json 应为 2 至 " + maxScreenshots + " 个步骤名称组成的 JSON 数组，每项 1 至 80 个字符。");
  return labels.map(s => s.trim());
}

export function regularEvidence(path: string, max = maxBytes) {
  try {
    const file = lstatSync(path);
    if (file.isFile() && file.nlink === 1 && file.size > 0 && file.size <= max && !relative(path, realpathSync(path)))
      return { path, size: file.size };
  } catch { /* Absent, redirected or reclaimed. */ }
}

// Test-only renders stay in the run directory. They have no signed-off visual audit or runtime.png.
export async function testScreenshotPaths(dir: string, state: "ready" | "failed"): Promise<string[] | undefined> {
  const frames = join(dir, "frames");
  try {
    if (!lstatSync(frames, { throwIfNoEntry: false })?.isDirectory() || relative(frames, realpathSync(frames)) ||
        lstatSync(join(dir, "frame-index.tsv"), { throwIfNoEntry: false })) return;
    // A failed test can exit between rendering its last PNG and writing the final label array.
    const declared = screenshotLabels(dir)?.length;
    const limit = declared ?? (state === "failed" ? maxScreenshots : 1);
    const names = new Set<string>();
    for await (const entry of await opendir(frames)) {
      if (!entry.isFile() || names.size >= limit) return;
      names.add(entry.name);
    }
    if (!names.size || declared !== undefined && names.size !== declared) return;
    const paths: string[] = [];
    let total = 0;
    for (let i = 0; i < names.size; i++) {
      const name = frameName(i);
      if (!names.has(name)) return;
      const file = regularEvidence(join(frames, name));
      if (!file || (total += file.size) > maxGroupBytes || !isUnityImage(file.path, "png")) return;
      paths.push(file.path);
    }
    return paths;
  } catch { /* Missing or malformed diagnostic files cannot change the NUnit verdict. */ }
}

function original(dir: string, audit: UnityVisualAudit, index: number) {
  const entry = audit.screenshots?.[index];
  if (!entry || !Number.isSafeInteger(index) || index < 0 || index >= maxScreenshots || !/^[a-f0-9]{64}$/.test(entry.sha256)) return;
  const file = regularEvidence(join(dir, screenshotName(index)));
  if (file && isUnityImage(file.path, "png")) return file;
}

export function savedScreenshot(dir: string, audit: UnityVisualAudit, index: number) {
  const file = original(dir, audit, index);
  try {
    if (file && createHash("sha256").update(readFileSync(file.path)).digest("hex") === audit.screenshots![index]!.sha256) return file;
  } catch { /* The file may have been reclaimed while inspecting it. */ }
}

function confirmedSteps(dir: string, audit: UnityVisualAudit) {
  const entries = audit.screenshots;
  try {
    if (!entries || entries.length !== audit.frames || lstatSync(join(dir, "frame-index.tsv"), { throwIfNoEntry: false })) return;
    const labels = screenshotLabels(dir);
    if (labels?.length === entries.length && labels.every((label, i) => label === entries[i]?.label)) return entries;
  } catch { /* A damaged manifest cannot establish an ordered group. */ }
}

// Queue finalization, status, retention and report inspection may have to check up to 256 MiB.
// Stream one file at a time so the Host can continue serving other sessions.
export async function verifiedScreenshots(dir: string, audit: UnityVisualAudit) {
  const entries = confirmedSteps(dir, audit);
  if (!entries) return;
  const files: string[] = [];
  try {
    let total = 0;
    for (const [i, entry] of entries.entries()) {
      const file = original(dir, audit, i);
      if (!file || (total += file.size) > maxGroupBytes) return;
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(file.path, { end: file.size - 1 })) hash.update(chunk);
      if (hash.digest("hex") !== entry.sha256 || regularEvidence(file.path)?.size !== file.size) return;
      files.push(file.path);
    }
    return files;
  } catch { /* Missing, changed or reclaimed during the check. */ }
}

export function intactScreenshots(dir: string, audit: UnityVisualAudit) {
  const entries = confirmedSteps(dir, audit);
  return !!entries && entries.every((_, i) => !!savedScreenshot(dir, audit, i));
}

/** Each original is decoded separately. The first PNG remains the cover for older consumers. */
export async function inspectScreenshots(dir: string, labels: string[], options: { signal?: AbortSignal; output: string } | { published: true }): Promise<UnityVisualAudit> {
  const { signal, output } = "published" in options ? { signal: undefined, output: undefined } : options;
  const entries: NonNullable<UnityVisualAudit["screenshots"]> = [], warnings: UnityVisualAudit["warnings"] = [];
  const changes = Buffer.alloc(Math.ceil(labels.length / 8));
  let total = 0;
  for (const [i, label] of labels.entries()) {
    signal?.throwIfAborted();
    const source = output ? join(dir, "frames", frameName(i)) : join(dir, screenshotName(i)), file = regularEvidence(source);
    if (!file || (total += file.size) > maxGroupBytes) throw new Error("第 " + (i + 1) + " 张截图缺失、重定向或超出大小限制。");
    const path = output ? join(output, "pending-" + screenshotName(i)) : source;
    if (output) await copyFile(source, path, constants.COPYFILE_EXCL);
    const audit = await inspectVisual(path, 1, signal);
    const sha256 = createHash("sha256").update(await readFile(path)).digest("hex");
    if (i && entries[i - 1]?.sha256 !== sha256) changes[i >> 3] = changes[i >> 3]! | (1 << (i & 7));
    entries.push({ label, sha256 });
    for (const row of audit.warnings) warnings.push({ first: i, last: i, issue: row.issue });
  }
  signal?.throwIfAborted();
  if (output) {
    await writeFile(join(output, "capture.log"), "已逐张核对 " + entries.length + " 张独立 PNG 截图。\n");
    for (let i = labels.length - 1; i >= 0; i--) await rename(join(output, "pending-" + screenshotName(i)), join(output, screenshotName(i)));
  }
  return { frames: entries.length, changes: changes.toString("base64"), warnings, screenshots: entries };
}
