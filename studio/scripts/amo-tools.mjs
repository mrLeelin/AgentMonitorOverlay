// Each desktop tool owns its program, version, changelog and GitHub channel.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const studio = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const ANDROID = { name: "AMO Android", description: "AMO Android" };
export const TOOLS = {
  studio: { name: "AMO Studio", zip: "AMO-Studio", pkg: "app", description: "AMO Studio", packages: ["app", "host", "protocol", "locate", "updates", "traymenu", "ui", "reviewer", "notes"] },
  reviewer: { name: "AMO Reviewer", zip: "AMO-Reviewer", pkg: "reviewer", description: "AMO Reviewer", packages: ["reviewer", "host", "protocol", "updates", "ui"] },
  notes: { name: "AMO Notes", zip: "AMO-Notes", pkg: "notes", description: "AMO 便签", packages: ["notes", "protocol", "updates", "ui"] },
};

export function tool(id) {
  const t = TOOLS[id];
  if (!t) throw new Error(`unknown tool ${id}: ${Object.keys(TOOLS).join(", ")}`);
  return t;
}

/** The tool's version: its package's package.json. */
export function toolVersion(id, root = studio) {
  if (id === "android") {
    const xml = readFileSync(join(root, "android-direct", "AndroidManifest.xml"), "utf8");
    const version = xml.match(/android:versionName="([^"]+)"/)?.[1];
    if (!version) throw new Error("AndroidManifest.xml 中缺少 versionName。");
    return version;
  }
  return JSON.parse(readFileSync(join(root, "packages", tool(id).pkg, "package.json"), "utf8")).version;
}

/** The section of the tool's CHANGELOG.md for `version` (its body, without the heading), or null. */
export function changelogSection(id, version, root = studio) {
  const file = join(root, "packages", tool(id).pkg, "CHANGELOG.md");
  if (!existsSync(file)) return null;
  return sectionOf(readFileSync(file, "utf8"), version);
}

export function releasedSections(markdown) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let open = null;
  const close = () => {
    if (!open) return;
    const notes = open.lines.join("\n").trim();
    if (notes) out.push({ version: open.version, date: open.date, notes });
    open = null;
  };
  for (const line of lines) {
    if (!/^##\s/.test(line)) {
      open?.lines.push(line);
      continue;
    }
    close();
    const m = /^##\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?![0-9A-Za-z.+-])\s*(?:[（(]\s*(\d{4}-\d{2}-\d{2})\s*[）)])?/.exec(line);
    if (m) open = { version: m[1], date: m[2] ?? null, lines: [] };
  }
  close();
  return out;
}

/** The tool's released CHANGELOG sections (releasedSections), or [] when it has no CHANGELOG.md. */
export function changelogHistory(id, root = studio) {
  const file = join(root, "packages", tool(id).pkg, "CHANGELOG.md");
  return existsSync(file) ? releasedSections(readFileSync(file, "utf8")) : [];
}

/** `## 0.9.1（2026-10-29）` … up to the next `## `: the heading's version must be followed by something not part of it. */
export function sectionOf(markdown, version) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const esc = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const head = new RegExp(`^##\\s+v?${esc}(?![0-9A-Za-z.+-])`);
  const start = lines.findIndex((l) => head.test(l));
  if (start < 0) return null;
  let end = lines.findIndex((l, i) => i > start && /^##\s/.test(l));
  if (end < 0) end = lines.length;
  return lines.slice(start + 1, end).join("\n").trim() || null;
}
