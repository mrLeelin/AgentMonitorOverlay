import { execFile } from "node:child_process";
import { posix } from "node:path";
import type { GorillaProjectPermissions, Workspace } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { git } from "../repository/git.js";
import { validRepoPath } from "./chat-policy.js";

const FILE_LIMIT = 500 * 1024; // Base64 plus its JSON wrapper also stays below the Hub's 700 KB limit.
const TEXT_LIMIT = 64 * 1024;
const MIME = new Map(Object.entries({
  ".txt": "text/plain", ".log": "text/plain", ".proto": "text/plain", ".md": "text/markdown",
  ".csv": "text/csv", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
}));
export interface RepoFile { path: string; oid: string; size: number }

export function inFileScope(grant: GorillaProjectPermissions, path: string): boolean {
  return validRepoPath(path) && (!grant.fileRoots?.length || grant.fileRoots.some((root) => path.startsWith(`${root}/`)));
}

async function repoFiles(workspace: Workspace, grant: GorillaProjectPermissions): Promise<RepoFile[]> {
  const result = await git(workspace.path, ["ls-tree", "-r", "-l", "-z", "HEAD"], 32 * 1024 * 1024);
  return result.split("\0").flatMap((row) => {
    const file = /^100(?:644|755) blob ([a-f\d]{40}(?:[a-f\d]{24})?) +([\d]+)\t([\s\S]+)$/u.exec(row);
    return file && inFileScope(grant, file[3]!) ? [{ path: file[3]!, oid: file[1]!, size: Number(file[2]) }] : [];
  });
}

/** Only literal operands from the model are used. A whole path never falls back to a basename. */
export function namedFile<T extends { path: string }>(operand: string, files: readonly T[]): T | undefined {
  const path = operand.replaceAll("\\", "/");
  if (!validRepoPath(path)) return;
  if (path.includes("/")) return files.find((file) => file.path === path);
  const matches = files.filter((file) => posix.basename(file.path) === path);
  return matches.length === 1 ? matches[0] : undefined;
}

// A model must not turn an exact private path, a suffix, or another filename into a different public attachment.
export function suppliedPath(path: string, sources: readonly string[]): boolean {
  return sources.some((source) => {
    const value = source.replaceAll("\\", "/");
    for (let start = value.indexOf(path); start >= 0 && path; start = value.indexOf(path, start + path.length)) {
      if (!/[\w./-]/u.test(value[start - 1] ?? "") && !/[\w./-]/u.test(value[start + path.length] ?? "")) return true;
    }
    return false;
  });
}

export async function findRepoFiles(workspace: Workspace, grant: GorillaProjectPermissions, query: { path?: string; terms?: readonly string[] }): Promise<RepoFile[]> {
  const files = await repoFiles(workspace, grant);
  if (query.path) {
    const exact = namedFile(query.path, files);
    return exact ? [exact] : [];
  }
  if (!grant.read.includes("file-search")) return [];
  const terms = [...new Set(query.terms?.map((term) => term.toLowerCase().replaceAll("\\", "/")))];
  return files.map((file) => ({ file, score: terms.filter((term) => file.path.toLowerCase().includes(term)).length }))
    .filter(({ score }) => !terms.length || score > 0).sort((left, right) => right.score - left.score).slice(0, 24).map(({ file }) => file);
}

/** Resolve the entire operand against all authorized paths before the search result limit can hide a duplicate. */
export async function findRepoAttachment(workspace: Workspace, grant: GorillaProjectPermissions, path: string): Promise<RepoFile | undefined> {
  if (!validRepoPath(path)) return;
  return namedFile(path, await repoFiles(workspace, grant));
}

function blob(workspace: Workspace, file: RepoFile, maxSize: number): Promise<Buffer> {
  if (file.size > maxSize) throw new HostError("bad_request", "文件超过可读取或发送的大小上限。");
  return new Promise((resolve, reject) => {
    execFile("git", ["cat-file", "blob", file.oid], { cwd: workspace.path, encoding: "buffer", windowsHide: true, timeout: 10_000, maxBuffer: maxSize }, (error, buffer) => {
      if (error || buffer.length !== file.size) reject(new HostError("conflict", "仓库文件已不可用，请重新查找。"));
      else resolve(buffer);
    });
  });
}

function utf8(buffer: Buffer): string {
  if (buffer.includes(0)) throw new HostError("bad_request", "此文件不是可读取的 UTF-8 文本。");
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buffer); }
  catch { throw new HostError("bad_request", "此文件不是可读取的 UTF-8 文本。"); }
}

export async function readRepoText(workspace: Workspace, file: RepoFile): Promise<string> {
  return utf8(await blob(workspace, file, TEXT_LIMIT)).slice(0, 5000);
}

function attachmentType(file: RepoFile) {
  const name = posix.basename(file.path);
  const extension = posix.extname(name).toLowerCase();
  const mime = MIME.get(extension);
  if (!mime) throw new HostError("bad_request", "猩球支持发送图片和指定的文本格式，此文件格式不能作为附件发送。");
  if (file.size > FILE_LIMIT) throw new HostError("bad_request", "猩球附件超过 500 KB，暂时无法发送。");
  // Hub accepts .txt for plain text. Preserve protobuf's original bytes and make the original extension visible.
  return { name: extension === ".proto" ? `${name}.txt` : name, mime };
}

export async function makeRepoAttachment(workspace: Workspace, grant: GorillaProjectPermissions, file: RepoFile) {
  if (!inFileScope(grant, file.path)) throw new HostError("conflict", "仓库文件的发送授权已变更。");
  const current = (await repoFiles(workspace, grant)).find(({ path }) => path === file.path);
  if (!current || current.oid !== file.oid || current.size !== file.size) throw new HostError("conflict", "文件版本已改变，请重新请求发送。");
  const type = attachmentType(file);
  const content = await blob(workspace, file, FILE_LIMIT);
  if (!type.mime.startsWith("image/")) utf8(content);
  return { ...type, data: content.toString("base64") };
}

export function validateRepoAttachment(file: RepoFile): void { attachmentType(file); }
