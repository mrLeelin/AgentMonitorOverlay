import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import type { FileDiff } from "@amo-studio/protocol";

export const reportScheme = "amo-review";
export const reportMarker = '<script type="application/json" id="amo-review-v1">';
const maxBytes = 20 * 1024 * 1024;
export type ReportRequest = { digest: string; index: number; name: string };
export type Report = { digest: string; index: number; files: FileDiff[] };

// No paths, code, workspace identifiers or credentials in the protocol. Only try the download folder automatically.
export function reportRequest(arg: string): ReportRequest | null {
  if (arg.length > 2400) return null;
  const m = /^amo-review:\/\/report\/([a-f0-9]{64})\/(\d{1,3})\/([^/?#]+)$/.exec(arg);
  if (!m) return null;
  let name: string;
  try { name = decodeURIComponent(m[3]!); } catch { return null; }
  if (name.length > 255 || !/\.html?$/i.test(name) || /[\\/:*?"<>|\x00-\x1f]/.test(name) ||
      /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *\./i.test(name)) return null;
  return { digest: m[1]!, index: Number(m[2]), name };
}

// Parse a data block only. Never load the document or resolve a patch path on disk.
export function readReport(html: string, index: number, expected?: string): Report | null {
  if (typeof html !== "string" || html.length > maxBytes || !Number.isSafeInteger(index) || index < 0) return null;
  const start = html.indexOf(reportMarker);
  if (start < 0 || html.indexOf(reportMarker, start + 1) !== -1) return null;
  const end = html.indexOf("</script>", start);
  if (end < 0 || end - start > 8 * 1024 * 1024) return null;
  const data = html.slice(start + reportMarker.length, end).replace(/\r\n/g, "\n");
  const digest = createHash("sha256").update(data).digest("hex");
  if (expected !== undefined && expected !== digest) return null;
  let changes: unknown;
  try { changes = JSON.parse(data); } catch { return null; }
  if (!Array.isArray(changes) || changes.length > 1000 || index >= changes.length) return null;
  const files: FileDiff[] = [];
  const paths = new Set<string>();
  let lines = 0;
  for (const item of changes) {
    const path: unknown = item?.file, patch: unknown = item?.patch;
    if (typeof path !== "string" || !path || path.length > 512 || /[:\\\x00-\x1f]/.test(path) || paths.has(path) ||
        path.split("/").some(p => !p || p === "." || p === "..") || path.split("/").length > 64 ||
        typeof patch !== "string" || !patch.startsWith("@@ ") || patch.length > 4 * 1024 * 1024) return null;
    paths.add(path);
    let added = 0, removed = 0, old = 0, next = 0;
    const diff = patch.replace(/\r\n/g, "\n").replace(/\n$/, "");
    for (const row of diff.split("\n")) {
      if (++lines > 100000 || row.length > 65536) return null;
      if (row.startsWith("@@")) {
        const h = /^@@ -\d{1,8}(?:,(\d{1,8}))? \+\d{1,8}(?:,(\d{1,8}))? @@/.exec(row);
        if (!h || old || next) return null;
        old = Number(h[1] ?? 1);
        next = Number(h[2] ?? 1);
      } else if (row.startsWith("+")) { added++; next--; }
      else if (row.startsWith("-")) { removed++; old--; }
      else if (row.startsWith(" ")) { old--; next--; }
      else if (row !== "\\ No newline at end of file") return null;
      if (old < 0 || next < 0) return null;
    }
    if (old || next || !(added || removed)) return null;
    files.push({ path, diff, added, removed, change: item.change === "add" || item.change === "delete" ? item.change : "update" });
  }
  return { digest, files, index };
}

export async function loadReport(path: string, request: ReportRequest): Promise<Report | null> {
  try {
    const file = await open(path, "r");
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > maxBytes) return null;
      const data = Buffer.alloc(stat.size);
      const { bytesRead } = await file.read(data);
      return bytesRead === stat.size ? readReport(data.toString("utf8"), request.index, request.digest) : null;
    } finally { await file.close(); }
  } catch { return null; }
}
