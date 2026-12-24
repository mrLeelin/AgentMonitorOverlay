import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { isUtf8 } from "node:buffer";
import type { LeadPatch } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";

const denied = (message: string) => new HostError("read_only", message);
const changed = () => new HostError("conflict", "文件已变化，原提案失效。请重新核对文件后再提出修改。");
export const patchHash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
type Edit = Pick<LeadPatch, "path" | "before" | "after">;
const unsafeText = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;

// Keep this a narrow document operation. In particular, a Markdown suffix alone is not
// enough: a repository can use Markdown as agent instructions, a skill or a build input.
function documentPath(root: string, path: string) {
  const parts = path.split("/");
  const name = parts.at(-1)!;
  if (path.length > 512 || unsafeText.test(path) || /[\\:*?"<>|~]/.test(path) ||
    parts.some(p => !p || /^[. ]|[ .]$/.test(p) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(p))) {
    throw denied("请填写用 / 分隔的项目相对文件路径，不能经过隐藏目录、上级目录或设备路径。");
  }
  const named = /^(?:readme|changelog|release[-_]notes)(?:[._-][a-z]{2,3}(?:[-_][a-z]{2,4})?)?\.(?:md|txt)$/i.test(name);
  const doc = parts.slice(0, -1).some(p => /^(?:docs?|plans|help)$/i.test(p)) && /\.(?:md|txt)$/i.test(name);
  if ((!named && !doc) || parts.some(p => /^(?:agents?|claude|gemini|codex|skills?|prompts?|instructions?|copilot-instructions|cmakelists|requirements|constraints|node_modules|vendor|build|dist)(?:[._-]|$)/i.test(p))) {
    throw denied("单次修改仅限已有 README、CHANGELOG、RELEASE_NOTES 或 docs、doc、plans、help 目录的普通 Markdown 和 TXT 说明。代码、配置和指令文件请派执行卡。");
  }
  let file = root;
  for (const [i, part] of parts.entries()) {
    file = join(file, part);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) {
      throw denied("只支持已存在的普通文件，不能新建、删除或经过软链接、目录联接和硬链接。");
    }
  }
  if (relative(file, realpathSync.native(file))) throw denied("文件实际位置与提案路径不一致。");
  return file;
}

export function previewDocument(root: string, edit: Edit) {
  const { before, after } = edit;
  if (before === after || [before, after].some(t => !t.trim() || t.length > 1000 || unsafeText.test(t) || /^(?: {4}| *[<>]| *---\s*$)/.test(t))) {
    throw denied("请提供有差异的单行正文，包含完整原行和替换行，不含换行、控制符或代码。每行最多 1000 字符。");
  }
  const file = documentPath(root, edit.path);
  const stat = lstatSync(file);
  if (stat.size > 1024 * 1024 || !(stat.mode & 0o222)) throw denied("仅支持可写且不超过 1 MB 的说明文档。");
  const bytes = readFileSync(file);
  if (!isUtf8(bytes) || bytes.includes(0)) throw denied("只支持 UTF-8 文本文件。");
  // Replace exactly one whole line, preserving even mixed line endings, BOM and final newline.
  const text = bytes.toString("utf8");
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const parts = text.slice(bom.length).split(/(\r\n|\n|\r)/);
  const lines = parts.filter((_, i) => i % 2 === 0);
  const index = lines.indexOf(before);
  if (index < 0) throw changed();
  if (lines.lastIndexOf(before) !== index) throw denied("原文匹配多行，无法唯一定位。请交给执行卡核对。");
  let fence = "";
  for (const line of lines.slice(0, index + 1)) {
    const token = /^ {0,3}(\x60{3,}|~{3,})/.exec(line)?.[1];
    if (token) fence = !fence ? token : token.startsWith(fence) ? "" : fence;
  }
  const header = lines[0]?.trim() === "---" && !lines.slice(1, index).some(line => /^(---|\.\.\.)$/.test(line.trim()));
  if (fence || header || [before, after].some(t => /[<>\x60]|^ *~{3,}|!?\[[^\]]*\]\s*[(\[]|^ *\[[^\]]+\]:/.test(t))) {
    throw denied("文档中的代码、链接、标记或配置请交给执行卡修改。");
  }
  parts[index * 2] = after;
  const output = Buffer.from(bom + parts.join(""));
  return { file, line: index + 1, baseHash: patchHash(bytes), resultHash: patchHash(output), output, mode: stat.mode & 0o777, identity: [stat.dev, stat.ino].join("/") };
}

// No await between the final validation and rename. A failed write leaves the original
// intact. Recheck the original after flushing the sibling file, before replacing it.
export function applyDocument(root: string, edit: LeadPatch, preview: ReturnType<typeof previewDocument>) {
  const tmp = join(dirname(preview.file), ".amo-patch-" + randomUUID() + ".tmp");
  const fd = openSync(tmp, "wx", preview.mode);
  let renamed = false;
  try {
    try {
      writeFileSync(fd, preview.output);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    const current = previewDocument(root, edit);
    if (current.baseHash !== edit.baseHash || current.resultHash !== edit.resultHash || current.identity !== preview.identity || current.mode !== preview.mode) throw changed();
    renameSync(tmp, preview.file);
    renamed = true;
  } finally {
    if (!renamed) unlinkSync(tmp);
  }
}
