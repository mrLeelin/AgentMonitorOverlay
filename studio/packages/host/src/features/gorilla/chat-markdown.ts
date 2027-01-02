import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, linkSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { HostError } from "../../core/shared.js";

const limit = 24_000;
const reserved = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$) *(?:\.|$)/iu;
const instructions = /^(?:agents(?:\.override)?|claude(?:\.local)?|gemini|skill|copilot-instructions|instructions|.+\.instructions)\.md$/iu;

// Require unambiguous project-relative names, including on case-insensitive Windows volumes.
export function validDocPath(path: string): boolean {
  return path.length <= 400 && !/[<>:"\\|?*~\x00-\x1f\p{Cs}]/u.test(path) && path.split("/").every((part) =>
    !!part && !part.startsWith(".") && !part.endsWith(".") && part.trim() === part && !reserved.test(part) && !instructions.test(part));
}

function unavailable(): never {
  throw new HostError("bad_request", "仅可访问已授权目录下的普通 Markdown 文档，不支持指令文件、链接或路径别名。");
}

function checked<T>(operation: () => T): T {
  try { return operation(); }
  catch (error) {
    if (error instanceof HostError) throw error;
    throw new HostError("conflict", "本地文档不可用，请检查目录、文件权限及当前版本后重试。");
  }
}

function validateText(text: string): void {
  if (text.length > limit || /[\0\p{Cs}]/u.test(text)) throw new HostError("bad_request", "本地文档须为不超过 24000 字的 UTF-8 文本。");
}

function inspect(root: string, roots: readonly string[], path: string) {
  const scoped = roots.length > 0;
  if (!isAbsolute(root) || !validDocPath(path) || !/\.md$/iu.test(path) || (scoped && !roots.some((dir) => validDocPath(dir) && path.startsWith(dir + "/")))) unavailable();
  if (!lstatSync(root).isDirectory()) unavailable();
  let target = realpathSync.native(root);
  const parts = path.split("/");
  for (const dir of parts.slice(0, -1)) {
    target = join(target, dir);
    if (!lstatSync(target).isDirectory() || realpathSync.native(target) !== target) unavailable();
  }
  target = join(target, parts.at(-1)!);
  const file = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (!file) return { target, document: null, bom: false, mode: 0o600 };
  if (!file.isFile() || file.nlink !== 1n || realpathSync.native(target) !== target) unavailable();
  const fd = openSync(target, "r");
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== file.dev || opened.ino !== file.ino || opened.nlink !== 1n) unavailable();
    if (opened.size > limit * 3 + 3) throw new HostError("bad_request", "本地文档超过 24000 字。");
    const bytes = readFileSync(fd);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    validateText(text);
    const version = createHash("sha256").update(bytes).digest("hex");
    return { target, document: { text, version }, bom: bytes.subarray(0, 3).equals(Buffer.from("\uFEFF")), mode: Number(file.mode & 0o777n) };
  } finally { closeSync(fd); }
}

export function readMarkdown(root: string, roots: readonly string[], path: string): { text: string; version: string } | null {
  return checked(() => inspect(root, roots, path).document);
}

export function writeMarkdown(root: string, roots: readonly string[], path: string, version: string | null, text: string): string {
  validateText(text);
  if (!text.trim()) throw new HostError("bad_request", "文档正文不能为空。");
  return checked(() => {
    const current = () => {
      const state = inspect(root, roots, path);
      if ((state.document?.version ?? null) !== version) throw new HostError("conflict", "本地文档版本已改变，请重新读取后再修改。");
      return state;
    };
    const { target, bom, mode } = current();
    const temp = join(dirname(target), `.amo-${randomUUID()}.tmp`);
    const bytes = Buffer.from((bom ? "\uFEFF" : "") + text);
    const fd = openSync(temp, "wx", mode);
    try {
      try { writeFileSync(fd, bytes); }
      finally { closeSync(fd); }
      if (current().target !== target) unavailable();
      // A new file must not replace a concurrent creation. Hash the published bytes, including the original BOM.
      if (version !== null) renameSync(temp, target);
      else linkSync(temp, target);
      return createHash("sha256").update(bytes).digest("hex");
    } finally {
      if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp);
    }
  });
}
