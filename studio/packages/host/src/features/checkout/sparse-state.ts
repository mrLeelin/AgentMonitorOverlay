import { lstat, readFile, realpath, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { HostError } from "../../core/shared.js";
import { normalizeSparsePaths } from "./sparse-input.js";
import { pathBatches, sparseGit, type SparseEntry } from "./sparse-git.js";
import { verifySparseContent, type SparseFile } from "./sparse-content.js";

const conflict = (message: string) => new HostError("conflict", message);
const unsafeRules = () => conflict("已有稀疏范围包含无法安全合并的外部规则，请先核对工作树。");
const modified = () => conflict("检出期间工作树、索引或稀疏规则发生变化，请核对后重试。");
const interrupted = () => conflict("上次追加检出未完成，请核对工作树后重试。");
const maybeStat = async (path: string) => lstat(path).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return null; });

export const toPattern = (path: string) => "/" + path.replace(/[\\[\]*?]/g, "\\$&");

// The 400-character input limit applies to project-relative requests. The repository prefix and
// generated companions can legitimately make an internal Git path longer.
export function checkRepositoryPath(path: string) {
  const parts = path.split("/");
  normalizeSparsePaths(parts, parts.length);
  if (path.includes("\\")) throw unsafeRules();
}

export function parseRules(contents: string): string[] {
  const rules = new Set<string>();
  for (const line of contents.split(/\r?\n/)) {
    if (!line) continue;
    const path = line.slice(1).replace(/\/$/, "").replace(/\\([\[\]])/g, "$1");
    if (!path || toPattern(path) !== line.replace(/\/$/, "")) throw unsafeRules();
    checkRepositoryPath(path);
    rules.add(path);
  }
  return [...rules];
}

async function readRegular(path: string) {
  const info = await maybeStat(path);
  if (!info) return null;
  if (!info.isFile() || info.size > 4 * 1024 * 1024) throw unsafeRules();
  return readFile(path, "utf8");
}

// A failed Git invocation can leave a newly selected file marked as deleted in the index.
// Remember which rules were already verified, so a retry cannot accept that as a user's deletion.
interface Pending { head: string; original: string }

export async function sparseState(checkout: string, treeRef?: string, apply = false, initial = false) {
  if (treeRef !== undefined && !/^(?:HEAD|[a-f0-9]{40}|[a-f0-9]{64})$/i.test(treeRef)) throw conflict("请使用已核对的 Git 提交。");
  const [root, prefix, admin, common, head] = (await sparseGit(checkout, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--show-prefix", "--git-dir", "--git-common-dir", treeRef ?? "HEAD"])).split(/\r?\n/);
  if (!root || prefix === undefined || !admin || !common || !head) throw modified();
  const info = join(admin, "info"), rules = join(info, "sparse-checkout"), index = join(admin, "index"), pending = join(admin, "amo-sparse-pending.json");
  if (treeRef === undefined && (await maybeStat(info))?.isSymbolicLink()) throw unsafeRules();
  if (apply) {
    const gitdir = await readRegular(join(admin, "gitdir"));
    if (prefix || !gitdir || relative(resolve(admin, gitdir.trim()), join(root, ".git")) || relative(dirname(admin), join(common, "worktrees")) ||
        relative(await realpath(admin), join(await realpath(common), "worktrees", basename(admin)))) throw conflict("请在已登记的独立 Git 工作树里追加检出。");
  }
  const indexInfo = await maybeStat(index);
  if (indexInfo && !indexInfo.isFile()) throw modified();
  const fresh = treeRef !== undefined || !indexInfo;
  if (apply && fresh && !initial) throw conflict("已登记的稀疏树缺少 Git 索引，请检查该树。");
  const raw = treeRef === undefined ? await readRegular(rules) : null;
  const active = !fresh && raw !== null;
  if (apply && !fresh && !active) throw unsafeRules();
  if (active) {
    const config = await sparseGit(root, ["config", "--type=bool", "--get-regexp", "^core\\.sparsecheckout(cone)?$"]).catch(() => { throw unsafeRules(); });
    const values = Object.fromEntries(config.trim().split(/\r?\n/).map(item => item.split(" ")));
    if (values["core.sparsecheckout"] !== "true" || values["core.sparsecheckoutcone"] === "true") throw unsafeRules();
  }
  const marker = treeRef === undefined ? await readRegular(pending) : null;
  const oldRules = active ? parseRules(raw) : [];
  let verified = oldRules;
  if (marker !== null) {
    let prior: Pending;
    try { prior = JSON.parse(marker); } catch { throw interrupted(); }
    if (prior?.head !== head || typeof prior.original !== "string") throw interrupted();
    verified = parseRules(prior.original);
  }
  return { root, head, prefix, admin, index, indexTime: indexInfo?.mtimeMs, rules, pending, raw, marker, oldRules, verified, active, fresh };
}

export type SparseState = Awaited<ReturnType<typeof sparseState>>;

export async function writeSparseRules(state: SparseState, paths: Set<string>, beforeApply?: () => void) {
  const now = await sparseState(state.root, undefined, true, state.fresh);
  if (now.admin !== state.admin || now.head !== state.head || now.indexTime !== state.indexTime || now.raw !== state.raw || now.marker !== state.marker) throw modified();
  beforeApply?.();
  const input = [...paths].map(toPattern).join("\n") + (paths.size ? "\n" : "");
  if (!state.fresh && state.marker === null && state.raw === input) return;
  const journal = state.marker ?? JSON.stringify({ head: state.head, original: state.active ? state.raw! : "" } satisfies Pending);
  if (state.marker === null) await writeFile(state.pending, journal, { flag: "wx" });
  await sparseGit(state.root, ["sparse-checkout", "set", "--no-cone", "--stdin"], input);
  if (state.fresh) await sparseGit(state.root, ["read-tree", "-m", "-u", state.head]);
  const written = await maybeStat(state.index);
  if (!written?.isFile()) throw modified();
  return async () => {
    const after = await sparseState(state.root, undefined, true);
    if (after.admin !== state.admin || after.head !== state.head || after.indexTime !== written.mtimeMs ||
        after.marker !== journal || after.raw?.replaceAll("\r\n", "\n") !== input) throw modified();
    await unlink(state.pending);
  };
}

export function included(rules: Set<string>, path: string) {
  for (;;) {
    if (rules.has(path)) return true;
    const slash = path.lastIndexOf("/");
    if (slash < 0) return false;
    path = path.slice(0, slash);
  }
}

interface IndexEntry { skipped: boolean; identity: string; disk?: string }

// Compare the literal request against Git's case-insensitive matches too. ls-tree is case-sensitive
// even on Windows, where the same no-cone rule can check out an entire differently cased directory.
async function matchingIndex(state: SparseState, rules: Set<string>) {
  const indexed = new Map<string, IndexEntry>();
  for (const batch of pathBatches(rules)) {
    const fields = state.fresh ? ["--with-tree=" + state.head] : ["--stage"];
    const rows = await sparseGit(state.root, ["ls-files", "-zt", ...fields, "--", ...batch.map(path => ":(icase,literal)" + path)]);
    for (const row of rows.split("\0")) {
      if (!row) continue;
      const split = state.fresh ? 1 : row.indexOf("\t");
      const path = row.slice(split + 1);
      if (!included(rules, path)) throw conflict("路径大小写与仓库不一致，请核对：" + path);
      const identity = row.slice(2, split);
      if (!state.fresh && !identity.endsWith(" 0")) throw conflict("检出范围有未解决的合并冲突：" + path);
      indexed.set(path, { skipped: row[0] === "S", identity });
    }
  }
  return indexed;
}

export async function checkSparseFiles(state: SparseState, rules: Set<string>, entries: Map<string, SparseEntry>, before?: Map<string, IndexEntry>) {
  const indexed = await matchingIndex(before ? { ...state, fresh: false } : state, rules);
  const prior = new Set(state.oldRules), verified = new Set(state.verified);
  const checked = new Set<string>();
  async function checkParents(path: string) {
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
      const parent = path.slice(0, i);
      if (checked.has(parent)) continue;
      const info = await maybeStat(join(state.root, parent));
      if (info && !info.isDirectory()) throw conflict("检出路径经过链接或文件：" + parent);
      checked.add(parent);
    }
  }
  // A literal path may refer to a file the task intends to create; check its ancestors even if HEAD has no match.
  for (const path of rules) {
    await checkParents(path);
    if (!entries.has(path) && (await maybeStat(join(state.root, path)))?.isSymbolicLink()) throw conflict("检出路径指向链接：" + path);
  }
  const paths = [...entries.keys()];
  const unverified: SparseFile[] = [];
  for (let i = 0; i < paths.length; i += 32) {
    await Promise.all(paths.slice(i, i + 32).map(async path => {
      const entry = entries.get(path)!, item = indexed.get(path);
      const existing = included(prior, path);
      await checkParents(path);
      const disk = await maybeStat(join(state.root, path));
      // After a crash the *current* index can already contain a staged replacement. Both
      // it and the materialized bytes must agree with the immutable HEAD, not each other.
      if (!included(verified, path)) {
        if ((before || !state.fresh) && item?.identity !== `${entry.mode} ${entry.oid} 0`) throw conflict("新检出路径的索引与提交不一致，请保留本地修改并核对：" + path);
        if ((before || existing) && disk?.isFile() && entry.mode !== "160000") unverified.push({ path, disk, entry });
      }
      if (entry.mode === "160000") {
        if (disk && !disk.isDirectory()) throw conflict("子模块路径指向链接或文件：" + path);
        return;
      }
      if (disk && !disk.isFile()) throw conflict("检出路径已有链接或同名目录：" + path);
      if (item && disk) item.disk = disk.size + ":" + disk.mtimeMs;
      if (!before) {
        if (!existing && (disk || (!state.fresh && !item?.skipped))) throw conflict("待检出文件已有本地内容、改动或删除，请先核对：" + path);
        // Allow retry when a prior run wrote the rule file but crashed before clearing skip-worktree or writing disk.
        if (existing && (item?.skipped ? (included(verified, path) || !!disk) : (!included(verified, path) && (!disk || !item)))) throw conflict("上次检出未完成，文件仍然缺失：" + path);
      } else {
        if (!included(verified, path) && (!disk || !item || item.skipped)) throw conflict("检出后文件仍然缺失，请勿交付：" + path);
        if (included(verified, path) && item?.disk !== before.get(path)?.disk) throw modified();
        if (item?.identity !== (state.fresh ? entry.mode + " " + entry.oid + " 0" : before.get(path)?.identity)) throw modified();
      }
    }));
  }
  await verifySparseContent(state.root, state.head, unverified);
  return indexed;
}
