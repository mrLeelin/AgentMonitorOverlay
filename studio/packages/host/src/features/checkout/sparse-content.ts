import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { HostError } from "../../core/shared.js";
import { gitConfig } from "../repository/review-repository.js";
import { pathBatches, sparseGit, sparseGitEnv, type SparseEntry } from "./sparse-git.js";

export interface SparseFile { path: string; entry: SparseEntry; disk: Stats }

const mismatch = (path: string) => new HostError("conflict", "新检出的文件与提交内容不符或无法核对，请保留本地修改并检查：" + path);
const unchanged = (a: Stats, b: Stats) => b.isFile() && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

// Never run a repository clean/smudge command to decide whether an interrupted checkout is intact.
// The Git object header uses the original length even when the checkout expanded LF to CRLF.
async function matches(root: string, file: SparseFile, format: "blob" | "crlf" | "lfs", oid = file.entry.oid) {
  const { path, disk, entry } = file;
  const hash = createHash(oid.length === 64 ? "sha256" : "sha1");
  if (format !== "lfs") hash.update(`blob ${entry.bytes}\0`);
  const full = join(root, path);
  const fd = await open(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!unchanged(disk, await fd.stat())) throw mismatch(path);
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, disk.size));
    let carry = "";
    for (let left = disk.size; left > 0;) {
      const { bytesRead } = await fd.read(buffer, 0, Math.min(left, buffer.length));
      if (!bytesRead) throw mismatch(path);
      left -= bytesRead;
      const bytes = buffer.subarray(0, bytesRead);
      if (format !== "crlf") hash.update(bytes);
      else {
        const text = carry + bytes.toString("latin1");
        if (/\0|(?:^|[^\r])\n/.test(text)) return false;
        carry = left && text.endsWith("\r") ? "\r" : "";
        hash.update(text.slice(0, text.length - carry.length).replaceAll("\r\n", "\n"), "latin1");
      }
    }
    // A concurrent rename can leave the open handle intact but replace the directory entry.
    if (!unchanged(disk, await lstat(full))) throw mismatch(path);
    return hash.digest("hex") === oid;
  } finally { await fd.close(); }
}

// Fallback for mixed-EOL blobs expanded to CRLF or CRLF blobs normalized to LF.
// Streams the immutable Git blob without running any repository clean/smudge filter.
async function matchesConvertedBlob(root: string, file: SparseFile, mode: "crlf" | "lf"): Promise<boolean> {
  const expected = await new Promise<{ digest: string; bytes: number } | null>((resolve, reject) => {
    const child = spawn("git", ["--no-replace-objects", ...gitConfig, "-c", "core.longpaths=true", "cat-file", "blob", file.entry.oid],
      { cwd: root, windowsHide: true, env: sparseGitEnv() });
    const hash = createHash("sha256");
    let bytes = 0, binary = false, prevCR = false, carry = "";
    child.stdin.on("error", () => {});
    child.stdin.end();
    child.stderr.resume();
    child.stdout.on("data", (chunk: Buffer) => {
      if (binary) return;
      if (chunk.includes(0)) { binary = true; child.kill(); return; }
      if (mode === "crlf") {
        let out = "";
        const text = chunk.toString("latin1");
        for (let i = 0; i < text.length; i++) {
          const ch = text[i]!;
          if (ch === "\n" && !prevCR) out += "\r\n";
          else out += ch;
          prevCR = ch === "\r";
        }
        bytes += out.length;
        hash.update(out, "latin1");
      } else {
        const text = carry + chunk.toString("latin1");
        carry = text.endsWith("\r") ? "\r" : "";
        const out = text.slice(0, text.length - carry.length).replaceAll("\r\n", "\n");
        bytes += out.length;
        hash.update(out, "latin1");
      }
    });
    child.on("error", reject);
    child.on("close", code => {
      if (binary) return resolve(null);
      if (code !== 0) return reject(mismatch(file.path));
      if (mode === "lf" && carry) { bytes += carry.length; hash.update(carry, "latin1"); }
      resolve({ digest: hash.digest("hex"), bytes });
    });
  });
  if (!expected || expected.bytes !== file.disk.size) return false;
  return matches(root, file, "lfs", expected.digest);
}

// Keep the number of open files bounded. Drain every read before allowing failed creation to be rolled back.
async function checkBatch<T>(files: T[], limit: number, check: (file: T, index: number) => Promise<void>) {
  for (let i = 0; i < files.length; i += limit) {
    const results = await Promise.allSettled(files.slice(i, i + limit).map((file, j) => check(file, i + j)));
    const failed = results.find(result => result.status === "rejected");
    if (failed) throw failed.reason;
  }
}

async function convertedFiles(root: string, head: string, files: Map<string, SparseFile>) {
  const config = async (name: string, fallback: string) => (await sparseGit(root, ["config", "--default", fallback, "--get", name])).trim().toLowerCase();
  const [auto, eol] = await Promise.all([config("core.autocrlf", "false"), config("core.eol", "native")]);
  const automatic = ["true", "1", "yes", "on"].includes(auto);
  const crlfByDefault = auto !== "input" && (eol === "crlf" || eol === "native" && process.platform === "win32");
  for (const batch of pathBatches(files.keys())) {
    const rows = (await sparseGit(root, ["check-attr", "--source=" + head, "-z", "--stdin", "filter", "text", "eol", "crlf"], batch.join("\0") + "\0")).split("\0");
    await checkBatch(batch, 4, async (path, i) => {
      const file = files.get(path)!;
      const { entry, disk } = file;
      const offset = i * 12; // check-attr emits a path, attribute and value for each of the four attributes.
      if (rows[offset] !== path || entry.bytes === null) throw mismatch(path);
      const filter = rows[offset + 2], text = rows[offset + 5], lineEnd = rows[offset + 8], legacy = rows[offset + 11];
      if (filter === "lfs" && entry.bytes <= 1024) {
        const pointer = await sparseGit(root, ["cat-file", "blob", entry.oid]);
        const match = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:([a-f0-9]{64})\nsize ([0-9]+)\n?$/.exec(pointer);
        if (match && Number(match[2]) === disk.size && await matches(root, file, "lfs", match[1])) return;
      }
      const attr = text === "unspecified" ? legacy : text;
      const expand = lineEnd === "crlf" || (lineEnd !== "lf" && attr !== "input" && (automatic || crlfByDefault && (attr === "set" || attr === "auto")));
      if (expand && attr !== "unset" && disk.size > entry.bytes && disk.size <= entry.bytes * 2 &&
          (await matches(root, file, "crlf") || await matchesConvertedBlob(root, file, "crlf"))) return;
      const shrink = lineEnd === "lf" || (lineEnd !== "crlf" && (attr === "input" || (!automatic && !crlfByDefault && (attr === "set" || attr === "auto"))));
      if (shrink && attr !== "unset" && disk.size < entry.bytes && await matchesConvertedBlob(root, file, "lf")) return;
      throw mismatch(path);
    });
  }
}

/** Verify only files outside the last acknowledged rules. Earlier paths can contain legitimate
 * edits, staged changes or deletions. The usual exact-byte case does not need another Git process. */
export async function verifySparseContent(root: string, head: string, files: SparseFile[]) {
  const converted = new Map<string, SparseFile>();
  await checkBatch(files, 32, async file => {
    if (file.disk.size !== file.entry.bytes || !await matches(root, file, "blob")) converted.set(file.path, file);
  });
  if (converted.size) await convertedFiles(root, head, converted);
}
