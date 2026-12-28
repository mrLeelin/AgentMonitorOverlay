import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { isObjectId, type SparseCheckoutPolicy } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { gitConfig } from "../repository/review-repository.js";
import { pathBatches, sparseGitEnv } from "./sparse-git.js";
import { included, parseRules } from "./sparse-state.js";
import { rulesFor } from "./sparse.js";

type CoverageOptions = { admin?: string; head?: string; includeGitmodules?: boolean };
const conflict = (path?: string) => new HostError("conflict", "实际稀疏检出范围与登记不符，请在工作树详情核对并追加所需路径。" + (path ? " 路径：" + path : ""));

function query(root: string, ...args: string[]) {
  return execFileSync("git", ["--no-replace-objects", "--literal-pathspecs", ...gitConfig, ...args],
    { cwd: root, windowsHide: true, timeout: 5000, maxBuffer: 32 * 1024 * 1024, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: sparseGitEnv() });
}

function indexIdentity(admin: string) {
  const index = lstatSync(join(admin, "index"), { bigint: true });
  if (!index.isFile()) throw conflict();
  return [index.dev, index.ino, index.size, index.mtimeNs, index.ctimeNs].join(":");
}

// A restored rule file alone does not restore the index. Limit the query to assigned inputs
// and their companions, excluding arbitrary directories added outside AMO.
function checkIndex(root: string, required: Set<string>) {
  let cacheable = true;
  for (const batch of pathBatches(required)) {
    const data = query(root, "ls-files", "-tz", "--stage", "--", ...batch);
    for (const row of data.split("\0")) {
      if (!row.startsWith("S ") || row.startsWith("S 160000 ")) continue;
      const tab = row.indexOf("\t");
      if (tab < 0) throw conflict();
      const path = row.slice(tab + 1);
      if (!lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile()) {
        throw new HostError("conflict", "Git 索引仍跳过已登记的文件，请核对实际检出并恢复后重试。路径：" + path);
      }
      // Preserve present, hidden local edits for the delivery diff. Their disappearance
      // would not necessarily change the index, so recheck presence on the next admission.
      cacheable = false;
    }
  }
  return cacheable;
}

// Always reread the actual rule file, effective settings and index identity before reuse.
const verified = new Set<string>();

/** Verify each required input against the rules and index. A normal local or staged deletion
 * remains a delivery change. A missing file Git still marks as skipped needs explicit recovery. */
export function assertSparseCoverage(checkout: string, cwd: string, paths: string[] | undefined, policy: SparseCheckoutPolicy = {}, options: CoverageOptions = {}) {
  try {
    const [admin, root, head] = options.admin && options.head ? [options.admin, checkout, options.head] :
      query(cwd, "rev-parse", "--path-format=absolute", "--git-dir", "--show-toplevel", "--verify", "HEAD^{commit}").trim().split(/\r?\n/);
    const within = relative(checkout, cwd);
    if (!admin || !root || !isObjectId(head) || relative(root, checkout) || relative(realpathSync(cwd), cwd) ||
        isAbsolute(within) || within === ".." || within.startsWith(".." + sep)) throw conflict();
    const info = join(admin, "info"), rules = join(info, "sparse-checkout");
    const index = indexIdentity(admin);
    if (!lstatSync(info).isDirectory() ||
        lstatSync(join(admin, "amo-sparse-pending.json"), { throwIfNoEntry: false })) throw conflict();
    const stat = lstatSync(rules);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw conflict();
    const config = query(root, "config", "--type=bool", "--get-regexp", "^core\\.sparsecheckout(cone)?$");
    const values = Object.fromEntries(config.trim().split(/\r?\n/).map(line => line.split(" ")));
    if (values["core.sparsecheckout"] !== "true" || values["core.sparsecheckoutcone"] === "true") throw conflict();
    if (!paths) return; // A legacy direct tree has no recorded scope to compare against.
    const raw = readFileSync(rules, "utf8"), prefix = within ? within.split(sep).join("/") + "/" : "";
    const key = createHash("sha256").update(JSON.stringify([root, head, index, prefix, paths, policy, options.includeGitmodules])).update(raw).digest("hex");
    if (verified.has(key)) return;
    const actual = new Set(parseRules(raw));
    const { requested, automatic, all } = rulesFor(root, prefix, paths, head, policy, !!options.includeGitmodules, [...actual]);
    for (const path of requested) if (!included(actual, path)) throw conflict(path);
    // Guidance and companion files are optional until they exist at this HEAD. Looking up
    // only the uncovered candidates avoids scanning every file under selected directories.
    for (const batch of pathBatches(all.filter(path => !included(actual, path)))) {
      const found = query(root, "ls-tree", "--name-only", "-z", head, "--", ...batch);
      if (found) throw conflict(found.split("\0", 1)[0]);
    }
    const required = new Set(requested);
    for (const path of automatic) if (included(actual, path)) required.add(path);
    const cacheable = checkIndex(root, required);
    if (index !== indexIdentity(admin)) throw conflict();
    if (!cacheable) return;
    if (verified.size >= 128) verified.delete(verified.values().next().value!);
    verified.add(key);
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw conflict();
  }
}
