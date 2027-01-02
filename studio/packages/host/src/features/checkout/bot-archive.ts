import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, realpathSync } from "node:fs";
import { lstat, mkdir, open, opendir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isObjectId } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { worktreePathKey } from "../../core/worktree-path.js";
import type { Store } from "../../store/store.js";
import { sparseGit } from "./sparse-git.js";
import { previewLocalApply } from "./local-apply.js";

// This is a delta against the retained Git commit, plus the actual files needed to open
// published packages. A budget failure keeps the checkout intact, never a truncated archive.
const LIMIT = 2 * 1024 ** 3, MAX_ENTRIES = 20_000, MAX_MANIFEST = 16 * 1024 ** 2;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const KEY = "worktrees.bot-archive:";
const key = (cwd: string) => KEY + digest(worktreePathKey(cwd));
const directoryKey = (files: string) => KEY + "directory:" + digest(worktreePathKey(files));
const blocked = () => new HostError("conflict", "工作树成果无法完整归档，已保留工作树。请检查文件、链接和可用空间。");
const tooLarge = () => new HostError("conflict", "工作树成果超过归档上限，已保留工作树。");
const privateName = /^(?:\.git|\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|\.ssh|\.aws|\.gnupg|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)|google-services\.json|GoogleService-Info\.plist|auth\.json|\.?(?:credentials?|secrets?|private[-_]?key|service[-_]?account|api[-_]?key|passwords?|tokens?)(?:[-_.].*)?|.*\.(?:key|pem|pfx|p12|jks|keystore|kdbx))$/i;
const cache = /(?:^|\/)(?:node_modules|\.pnpm-store|\.cache|\.vite|\.venv|__pycache__|\.pytest_cache)(?:\/|$)/i;
type Receipt = { rootId: string; resultId: string; cwd: string; physical: string; generation: string; hash: string };
type Entry = { path: string; kind: "removed" } | { path: string; kind: "directory" } | { path: string; kind: "file"; size: number; mode: number; hash: string };
type Base = { cwd: string; project: string; baseCommit: string };
type Manifest = Base & { rootId: string; resultId: string; head: string; digest: string; entries: Entry[] };

export class ArchiveChangedError extends HostError {
  constructor() { super("conflict", "交付文件已变化或无法再核对，请让负责人重新交付。"); }
}

function checked(path: string) {
  const parts = path.split("/");
  if (parts.length > 100 || parts.some(p => !p || /[. ]$|[\\:\x00-\x1f\uFFFD]/.test(p) || privateName.test(p) ||
    /^(?:aux|nul|prn|con|com\d|lpt\d)(?:\.|$)/i.test(p))) throw blocked();
  return parts;
}

function receipt(store: Store, index: string): Receipt | undefined {
  const json = store.getKv(index)?.value;
  if (!json) return;
  const value = JSON.parse(json) as Receipt;
  if (isAbsolute(value.cwd) && isAbsolute(value.physical) && /^[\da-f-]{36}$/.test(value.generation) && /^[\da-f]{64}$/.test(value.hash)) return value;
}

function latest(store: Store, cwd: string) {
  const value = receipt(store, key(cwd));
  if (value && worktreePathKey(value.cwd) === worktreePathKey(cwd)) return value;
}

function home(store: Store) {
  if (store.path === ":memory:") throw blocked();
  return realpathSync.native(dirname(store.path));
}

function folder(record: Pick<Receipt, "rootId" | "resultId" | "generation">) {
  // Keep paths short for the Windows viewers used to open offline deliveries.
  return ["bot-archives", digest(record.rootId).slice(0, 20), digest(record.resultId).slice(0, 20), record.generation];
}

function existing(root: string, parts: string[], directory = true) {
  let path = root;
  for (const [i, name] of parts.entries()) {
    path = join(path, name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !(stat.isDirectory() || !directory && i === parts.length - 1 && stat.isFile() && stat.nlink === 1)) throw blocked();
  }
  return path;
}

/** Historical links use the logical checkout path even after its ReFS junction is gone. */
export function botArchiveDirectory(store: Store, cwd: string): string | undefined {
  try {
    const record = latest(store, cwd);
    if (record) return existing(home(store), [...folder(record), "files"]);
  } catch { /* Unavailable archives must not resolve through a replacement link. */ }
}

export function botArchivedPath(store: Store, cwd: string, path: string): string | undefined {
  try {
    const root = botArchiveDirectory(store, cwd);
    if (!root) return;
    const name = isAbsolute(path) ? relative(cwd, path) : path;
    if (isAbsolute(name)) return;
    return name ? existing(root, checked(name.split(sep).join("/")), false) : root;
  } catch { return; }
}

/** A linked screenshot in e.g. Unity Temp is a deliverable even when the rest of Temp is disposable. */
export function archivedDeliveryLinks(store: Store, cwd: string, report: {summary: string; verification: string; deliveryBody?: string}): boolean {
  const record = latest(store, cwd);
  if (!record) return false;
  const text = [report.summary, report.verification, report.deliveryBody].join("\n");
  let count = 0;
  for (const match of text.matchAll(/\[[^\]\n]*\]\(([^)\n]+)\)|\x60([^\x60\n]+)\x60/gu)) {
    const raw = (match[1] ?? match[2]!).trim().replace(/^<|>$/g, "").split(/[?#]/, 1)[0]!;
    if (!raw || /^(?:https?:|mailto:|data:|[\\/]{2})/i.test(raw)) continue;
    if (++count > 512) return false;
    try {
      const path = decodeURIComponent(raw.replace(/^file:\/\/\/?/i, process.platform === "win32" ? "" : "/")).replace(/:\d+(?::\d+)?$/, "");
      if (match[2] && !/\.[\w-]{1,12}$/.test(path)) continue;
      for (const base of [record.cwd, record.physical]) {
        const rel = relative(base, resolve(base, path));
        if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) continue;
        if (lstatSync(join(base, rel), { throwIfNoEntry: false }) && !botArchivedPath(store, cwd, rel)) return false;
        break;
      }
    } catch { return false; }
  }
  return true;
}

/** A chat can still refer to an earlier delivery from the same checkout. Never resolve
 * these absolute links via the current checkout or its most recent archive. */
export function archivedChatLink(store: Store, base: string, absolute: string): string | undefined {
  if (!/[\\/]bot-archives[\\/]/i.test(base) || !isAbsolute(base) || !isAbsolute(absolute)) return;
  try {
    const record = receipt(store, directoryKey(base));
    if (!record) return;
    const root = existing(home(store), [...folder(record), "files"]);
    if (worktreePathKey(root) !== worktreePathKey(base)) return;
    for (const cwd of [record.cwd, record.physical]) {
      const path = relative(cwd, absolute);
      if (isAbsolute(path) || path === ".." || path.startsWith(".." + sep)) continue;
      return path ? existing(root, checked(path.split(sep).join("/")), false) : root;
    }
  } catch { return; }
}

async function info(path: string) {
  try { return await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

async function fileHash(root: string, path: string, size: number, copyTo?: string) {
  const name = join(root, path);
  const before = await lstat(name);
  if (!before.isFile() || before.nlink !== 1 || before.size !== size || relative(name, await realpath(name))) throw blocked();
  const source = await open(name, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const start = await source.stat();
    if (start.dev !== before.dev || start.ino !== before.ino || start.size !== size) throw blocked();
    if (copyTo) await mkdir(dirname(copyTo), { recursive: true });
    const target = copyTo ? await open(copyTo, "wx", 0o600) : undefined;
    try {
      const hash = createHash("sha256");
      let length = 0;
      for await (const chunk of source.createReadStream({ autoClose: false })) {
        length += chunk.length;
        if (length > size) throw blocked();
        hash.update(chunk);
        if (target) await target.writeFile(chunk);
      }
      const end = await source.stat();
      if (length !== size || start.mtimeMs !== end.mtimeMs || start.ctimeMs !== end.ctimeMs) throw blocked();
      return hash.digest("hex");
    } finally { await target?.close(); }
  } finally { await source.close(); }
}

async function snapshot(base: Base, rootId: string, resultId: string, copyTo?: string): Promise<Manifest> {
  const { cwd, baseCommit } = base;
  if (!isObjectId(baseCommit) || !isAbsolute(cwd) || !isAbsolute(base.project)) throw blocked();
  const root = await realpath(cwd);
  const head = (await sparseGit(cwd, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  if (!isObjectId(head)) throw blocked();
  await sparseGit(cwd, ["merge-base", "--is-ancestor", baseCommit, head]);
  const preview = await previewLocalApply(base);
  const entries = new Map<string, Entry>();
  let total = 0, count = 0;
  async function visit(path: string, source: "package" | "git" | "ignored", optional = false) {
    if (entries.has(path)) return;
    if (source === "ignored" && (cache.test(path) || unity && /^(?:Library|Temp|obj)(?:\/|$)/i.test(path))) return;
    if (++count > MAX_ENTRIES) throw tooLarge();
    const parts = checked(path);
    let current = root;
    for (const part of parts.slice(0, -1)) {
      current = join(current, part);
      const parent = await info(current);
      if (!parent) break;
      if (!parent.isDirectory()) throw blocked();
    }
    const full = join(root, path), stat = await info(full);
    if (!stat) {
      if (optional) return;
      if (source !== "git") throw blocked();
      entries.set(path, { path, kind: "removed" });
    } else if (stat.isDirectory() && source !== "git") {
      entries.set(path, { path, kind: "directory" });
      if (copyTo) await mkdir(join(copyTo, path), { recursive: true });
      for await (const child of await opendir(full)) await visit(path + "/" + child.name, source);
    } else {
      if (!stat.isFile() || stat.nlink !== 1) throw blocked();
      total += stat.size;
      if (total > LIMIT) throw tooLarge();
      const hash = await fileHash(root, path, stat.size, copyTo && join(copyTo, path));
      entries.set(path, { path, kind: "file", size: stat.size, mode: stat.mode & 0o777, hash });
    }
  }
  // A package can mix unchanged Git assets with ignored bundles and new files. Capture it as a unit.
  const unity = (await info(join(root, "ProjectSettings", "ProjectVersion.txt")))?.isFile();
  for (const dir of ["release", "output"]) await visit(dir, "package", true);
  for (const path of preview.paths) await visit(path, "git");
  // Ask Git for ignored roots rather than walking every file in a Unity checkout or node_modules.
  const ignored = await sparseGit(cwd, ["-c", "core.fsmonitor=false", "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]);
  for (const item of ignored.split("\0")) {
    const path = item.replace(/\/$/, "");
    if (path) await visit(path, "ignored");
  }
  return { ...base, rootId, resultId, head, digest: preview.digest, entries: [...entries.values()].sort((a, b) => a.path < b.path ? -1 : 1) };
}

async function verifyContents(path: string, manifest: Manifest) {
  for (const entry of manifest.entries) {
    if (entry.kind === "removed") continue;
    if (entry.kind === "directory") {
      if (!(await lstat(join(path, entry.path))).isDirectory()) throw blocked();
    } else if (await fileHash(path, entry.path, entry.size) !== entry.hash) throw blocked();
  }
}

// Bind ignored evidence to the delivered revision too. Result IDs are allocated by the caller,
// independently of the source digest, so identical bytes have the same digest before and after review.
const version = (snapshot: Manifest) => digest(JSON.stringify([snapshot.head, snapshot.digest, snapshot.entries]));

export async function botTreeArchiveDigest(cwd: string, project: string, baseCommit: string, expectedChanges?: string): Promise<string> {
  const current = await snapshot({ cwd, project, baseCommit }, "", "");
  if (expectedChanges && expectedChanges !== current.digest) throw new ArchiveChangedError();
  return version(current);
}

export async function archiveBotTree(store: Store, cwd: string, rootId: string, resultId: string, project?: string, baseCommit?: string, expectedArchiveDigest?: string): Promise<void> {
  if (!rootId || !resultId || !project || !baseCommit) throw blocked();
  // A conflicting write-back can leave a complete archive without a final decision.
  // Reuse it only after the saved files and the current source both pass the same checks as reclamation.
  if (await validArchive(store, cwd, rootId, resultId, undefined, { project, baseCommit, expectedArchiveDigest })) return;
  const record = { rootId, resultId, cwd, generation: randomUUID() };
  let created: string | undefined;
  try {
    let path = home(store);
    const physical = await realpath(cwd);
    const rel = relative(physical, path);
    if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)) throw blocked();
    for (const name of folder(record)) {
      path = join(path, name);
      if (name === record.generation || !await info(path)) await mkdir(path, { mode: 0o700 });
      if (!(await lstat(path)).isDirectory()) throw blocked();
    }
    created = path;
    const files = join(path, "files");
    await mkdir(files);
    const manifest = await snapshot({ cwd, project, baseCommit }, rootId, resultId, files);
    if (expectedArchiveDigest !== undefined && version(manifest) !== expectedArchiveDigest) throw new ArchiveChangedError();
    const json = JSON.stringify(manifest);
    if (Buffer.byteLength(json) > MAX_MANIFEST) throw tooLarge();
    await writeFile(join(path, "manifest.json"), json, { flag: "wx", mode: 0o600 });
    await verifyContents(files, manifest);
    if (await readFile(join(path, "manifest.json"), "utf8") !== json) throw blocked();
    const saved = JSON.stringify({ ...record, physical, hash: digest(json) });
    store.transaction(() => {
      store.setKv(directoryKey(files), saved);
      store.setKv(key(cwd), saved);
    });
  } catch (error) {
    if (created) await rm(created, { recursive: true, force: true }).catch(() => {});
    if (expectedArchiveDigest !== undefined && !(error instanceof ArchiveChangedError) &&
        await botTreeArchiveDigest(cwd, project, baseCommit).catch(() => null) !== expectedArchiveDigest) throw new ArchiveChangedError();
    throw error instanceof HostError ? error : blocked();
  }
}

/** Verify both sides again at reclamation time. A later ignored build or evidence edit must retain the tree. */
export async function verifyBotTreeArchive(store: Store, cwd: string, rootId?: string, resultId?: string, expectedDigest?: string): Promise<boolean> {
  return validArchive(store, cwd, rootId, resultId, expectedDigest);
}

async function validArchive(store: Store, cwd: string, rootId?: string, resultId?: string, expectedDigest?: string,
    retry?: { project: string; baseCommit: string; expectedArchiveDigest?: string }): Promise<boolean> {
  try {
    const record = latest(store, cwd);
    if (!record || rootId !== undefined && record.rootId !== rootId || resultId !== undefined && record.resultId !== resultId) return false;
    const path = existing(home(store), folder(record));
    const name = existing(path, ["manifest.json"], false);
    if ((await lstat(name)).size > MAX_MANIFEST) return false;
    const json = await readFile(name, "utf8");
    if (digest(json) !== record.hash) return false;
    const manifest = JSON.parse(json) as Manifest;
    if (expectedDigest !== undefined && manifest.digest !== expectedDigest) return false;
    if (retry && (manifest.project !== retry.project || manifest.baseCommit !== retry.baseCommit ||
        retry.expectedArchiveDigest !== undefined && version(manifest) !== retry.expectedArchiveDigest)) return false;
    if (manifest.cwd !== record.cwd || manifest.rootId !== record.rootId || manifest.resultId !== record.resultId) return false;
    const files = existing(path, ["files"]);
    if (relative(await realpath(cwd), record.physical)) return false;
    await verifyContents(files, manifest);
    const current = await snapshot({ cwd: record.cwd, project: manifest.project, baseCommit: manifest.baseCommit }, record.rootId, record.resultId);
    return JSON.stringify(current) === json && store.getKv(directoryKey(files))?.value === JSON.stringify(record) &&
      store.getKv(key(cwd))?.value === JSON.stringify(record);
  } catch { return false; }
}
