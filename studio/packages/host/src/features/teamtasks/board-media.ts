import { isUtf8 } from "node:buffer";
import { open, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { HostError } from "../../core/shared.js";

function mediaType(name: string, head: Buffer): string {
  const tag = (offset: number, length: number) => head.toString("latin1", offset, offset + length);
  switch (extname(name).toLowerCase()) {
    case ".htm": case ".html": return "text/html";
    case ".png": if (tag(0, 8) === "\x89PNG\r\n\x1a\n") return "image/png"; break;
    case ".jpg": case ".jpeg": if (tag(0, 3) === "\xff\xd8\xff") return "image/jpeg"; break;
    case ".gif": if (/^GIF8[79]a$/.test(tag(0, 6))) return "image/gif"; break;
    case ".webp": if (tag(0, 4) === "RIFF" && tag(8, 4) === "WEBP") return "image/webp"; break;
    case ".mp4": if (tag(4, 4) === "ftyp") return "video/mp4"; break;
    case ".webm": if (tag(0, 4) === "\x1a\x45\xdf\xa3" && head.includes("webm")) return "video/webm"; break;
  }
  throw new HostError("bad_request", "附件格式不支持或扩展名与文件头不符。请使用 HTML、PNG、JPEG、GIF、WebP、MP4 或 WebM。");
}

// Check the document signature without evaluating scripts or re-encoding the original bytes.
function checkHtml(data: Buffer) {
  if (!isUtf8(data) || data.includes(0)) throw new HostError("bad_request", "HTML 附件必须是 UTF-8 文本，不能包含空字节。");
  let start = data.subarray(0, 8192).toString("utf8").trimStart();
  while (start.startsWith("<!--")) {
    const end = start.indexOf("-->", 4);
    if (end < 0) break;
    start = start.slice(end + 3).trimStart();
  }
  if (!/^(?:<!doctype\s+html(?:\s[^>]*)?>|<html(?:\s[^>]*)?>)/i.test(start)) {
    throw new HostError("bad_request", "HTML 文件头无效，请使用以 <!doctype html> 或 <html> 开头的网页。");
  }
}

export async function readBoardMedia(cwd: string, path: string) {
  const inside = (root: string, file: string) => {
    const rel = relative(root, file);
    if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep) || rel.includes(":")) {
      throw new HostError("bad_request", "只能上传当前会话工作目录内的文件。");
    }
  };
  try {
    const file = resolve(cwd, path);
    inside(cwd, file);
    const resolved = await realpath(file);
    inside(await realpath(cwd), resolved);
    const handle = await open(resolved, "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || !stat.size) throw new HostError("bad_request", "请选择非空的普通文件。");
      const name = basename(file);
      const head = Buffer.alloc(Math.min(stat.size, 128));
      await handle.read(head, 0, head.length, 0);
      const type = mediaType(name, head);
      const limit = type.startsWith("video/") ? 100 : 20;
      if (stat.size > limit * 1024 * 1024) throw new HostError("bad_request", "附件超过 " + limit + " MB。");
      // 从同一文件句柄读取固定长度，路径被替换或文件增长时不追加上传其他内容。
      const data = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const after = await handle.stat();
      if (offset !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || !data.subarray(0, head.length).equals(head)) {
        throw new HostError("conflict", "文件读取过程中发生变化，请重新核对。");
      }
      if (type === "text/html") checkHtml(data);
      return { name, body: new Blob([data], { type }) };
    } finally { await handle.close(); }
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw new HostError("bad_request", "无法读取工单附件，请核对文件路径和权限。");
  }
}
