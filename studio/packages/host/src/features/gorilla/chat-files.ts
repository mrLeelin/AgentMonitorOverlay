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
const ignoredTerms = new Set(["git", "doc", "docs", "readme", "md", "txt", "proto", "protobuf", "file", "files"]);
export const fileQuestion = /文件|文档|仓库|协议|路径|目录|代码|\.\w{2,5}\b|\bproto\b/i;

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

function scoreFile(filePath: string, request: string, terms: readonly string[]): number {
  const lowerPath = filePath.toLowerCase();
  const name = posix.basename(lowerPath);
  if (request.includes(lowerPath) || request.includes(name)) return 100;
  const matches = terms.filter((term) => lowerPath.includes(term));
  const extension = posix.extname(name);
  const wanted = (request.includes("proto") && extension === ".proto") || (request.includes("文档") && [".md", ".txt"].includes(extension));
  if (!matches.length && (terms.length || !wanted)) return 0;
  return matches.length * 4 + (wanted ? 2 : 0) + (matches.some((term) => name.includes(term)) ? 1 : 0) + 1;
}

export async function findRepoFiles(workspace: Workspace, grant: GorillaProjectPermissions, question: string): Promise<RepoFile[]> {
  const request = question.toLowerCase().replaceAll("\\", "/");
  const terms = [...new Set((request.replaceAll(workspace.name.toLowerCase(), " ").match(/[\w-]{3,}|(?<=[「『“])[^」』”]{2,30}/gu) ?? []))]
    .filter((term) => !ignoredTerms.has(term));
  return (await repoFiles(workspace, grant)).map((file) => ({ file, score: scoreFile(file.path, request, terms) }))
    .filter(({ score }) => score > 0).sort((left, right) => right.score - left.score).slice(0, 24).map(({ file }) => file);
}

// Sending is a write. Only a complete imperative can supply an attachment; search terms and quoted examples cannot.
function attachmentOperand(question: string): string | undefined {
  const command = question.trim().replace(/[。！!]$/u, "").trim().replace(/^(?:(?:请你?|麻烦你?)\s*)?(?:(?:帮我|替我|帮忙)\s*)?/u, "");
  if (/[?？\r\n]|不要|不用|别发|别传|不发|禁止|取消|如何|怎么|是否|能否|可以吗|吗$|如果|假如/u.test(command)) return;
  const objectFirst = /^(?:把|将)\s*(.+?)\s*(?:发送?|上传|贴)(?:给我|给我一份|回(?:来)?|过来|到(?:群里|群内|本群|当前群|当前对话|原对话|这里|私聊))?$/u.exec(command);
  const verbFirst = /^(?:发送(?:给我)?|发给我|发回|发一份|上传)\s*(.+?)(?:到(?:群里|群内|本群|当前群|当前对话|原对话|这里|私聊))?$/u.exec(command);
  const operand = (objectFirst ?? verbFirst)?.[1]?.trim();
  return operand?.replace(/(?:作为附件|以附件形式|原文件|文件|附件)$/u, "").trim() || undefined;
}

export function requestsFile(question: string): boolean { return !!attachmentOperand(question); }

/** Resolve the entire operand against all authorized paths before the search result limit can hide a duplicate. */
export async function findRepoAttachment(workspace: Workspace, grant: GorillaProjectPermissions, question: string): Promise<RepoFile | undefined> {
  const operand = attachmentOperand(question);
  if (!operand) return;
  const prefix = [workspace.name, workspace.id].flatMap((name) => [name, `「${name}」`, `『${name}』`, `项目「${name}」`, `项目『${name}』`])
    .find((label) => operand.startsWith(label + "的"));
  const target = prefix ? operand.slice(prefix.length + 1).trim() : operand;
  const name = target.replace(/^(?:原文件|文件|附件)(?:\s+|[：:]\s*|(?=[「『“"]))/u, "");
  const quoted = ["「」", "『』", "“”", '""'].some((pair) => name.startsWith(pair[0]!) && name.endsWith(pair[1]!));
  const path = (quoted ? name.slice(1, -1) : name).replaceAll("\\", "/");
  if (!validRepoPath(path)) return;
  const files = await repoFiles(workspace, grant);
  if (path.includes("/")) return files.find((file) => file.path === path);
  const matches = files.filter((file) => posix.basename(file.path) === path);
  return matches.length === 1 ? matches[0] : undefined;
}

export function namedFile(question: string, files: readonly RepoFile[]): RepoFile | undefined {
  const normalized = question.replaceAll("\\", "/");
  const mentions = (path: string) => {
    for (let start = normalized.indexOf(path); start >= 0; start = normalized.indexOf(path, start + path.length)) {
      if (!/[\w./-]/u.test(normalized[start - 1] ?? "") && !/[\w./-]/u.test(normalized[start + path.length] ?? "")) return true;
    }
    return false;
  };
  const exact = files.filter(({ path }) => path.includes("/") && mentions(path));
  if (exact.length === 1) return exact[0];
  const byName = files.filter(({ path }) => mentions(posix.basename(path)));
  return byName.length === 1 ? byName[0] : undefined;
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
