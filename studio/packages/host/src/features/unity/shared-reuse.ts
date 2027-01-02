import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, lstatSync, realpathSync } from "node:fs";
import { copyFile, lstat, mkdir, readFile, realpath, rename, rm } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import type { PlaneUnityReviewInput } from "@amo-studio/protocol";
import type { UnityRecipe } from "../../plugins/unity.js";
import { HostError } from "../../core/shared.js";
import { parseUnityPlan, unityVisualFile } from "../../core/unity-test-plan.js";
import { batchTestName, sequenceTestName, validateSequenceIndex, verifySequenceResults } from "./shared-sequence.js";
import { readUnityChecks } from "./shared-process.js";
import type { UnityReviewRun } from "./shared-review.js";
import { kitReceipt } from "./acceptance-kit.js";
import { inspectVisual } from "./visual-review.js";
import { screenshotName } from "./screenshots.js";

const hash = (values: unknown) => createHash("sha256").update(JSON.stringify(values)).digest("hex");

// The runner validates an unordered set of independent NUnit cases. Keep the
// primary, emitted steps and actual launch order intact.
export const batchIdentity = (extra?: string[]) => extra?.slice().sort().join(";");

export function testPlan(input: PlaneUnityReviewInput, automated: boolean, mode: UnityReviewRun["mode"], expected?: number) {
  if (input.additionalTests === undefined && input.reuse === undefined && input.criteria === undefined) return {};
  const primary = automated && mode !== "compile" ? batchTestName(input.method, mode) : undefined;
  const { methods, reuse } = parseUnityPlan(primary, input.additionalTests, input.reuse);
  if (mode === "editmode" && reuse) throw new HostError("bad_request", "隔离 EditMode 用例须在本轮执行，不能跨任务复用。");
  const visual = !mode || mode === "visual";
  if (!primary || (input.criteria && !visual) || ((reuse || input.criteria) && visual && (!expected || input.criteria?.length !== expected ||
      input.criteria.some(row => !row.criterion?.trim())))) {
    throw new HostError("bad_request", "共享画面证据需逐项提供相同的有序完成条件。仅 NUnit 测试不接受画面条件，编译和旧入口不能批量执行或复用。");
  }
  const criteria = input.criteria?.map(c => [c.criterion, c.entry, c.sameDisplayReason, c.videoStep, c.nonBindingReason]);
  // Step-by-step video reviews must always refer to frames from this delivery.
  const share = reuse && !input.criteria?.some(c => c.videoStep);
  return { ...(methods && { additionalTests: methods }), ...(criteria && { criteriaHash: hash(criteria) }),
    ...(share && { sharing: hash([reuse.sampleVersion, reuse.environment, criteria]) }) };
}

// Only the current Host can share an original pass. Neither a previous
// installation nor a copied result can act as a source. Never follow a link in an evidence directory.
export type EvidenceFile = { name: string; digest: string; stamp: string };
type Seal = { identity: string; files: EvidenceFile[] };
function stamp(file: string) {
  const s = lstatSync(file, { bigint: true });
  if (!s.isFile() || s.size <= 0 || s.nlink !== 1n) throw new Error("验收文件缺失或类型不符");
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join("/");
}
export function editorStamp(editor: string) {
  try { return stamp(editor); } catch { return; }
}
async function digest(file: string) {
  const before = stamp(file), h = createHash("sha256");
  for await (const chunk of createReadStream(file)) h.update(chunk);
  if (stamp(file) !== before) throw new Error("验收证据读取期间发生变化");
  return { digest: h.digest("hex"), stamp: before };
}

export function evidenceIntact(dir: string, files?: EvidenceFile[]) {
  try {
    return !!files?.length && !relative(resolve(dir), realpathSync(dir)) &&
      files.every(f => stamp(join(dir, f.name)) === f.stamp);
  } catch { return false; }
}

// Ordinary deduplication is Host-local. For an order, persist the stamp at completion
// so the same run can later be attached to the lead's delivery, including all PNGs.
export function requestStamp(run: UnityReviewRun, dir: string, order = false) {
  const steps = run.visualAudit?.screenshots;
  if (steps && !order) return;
  try {
    if (relative(resolve(dir), realpathSync(dir))) return;
    const names = ["editor.log"];
    if (run.mode === "editmode") {
      names.push("tests.xml");
      if (run.orderTestAssembly && run.image === "gif") names.push("frame-index.tsv");
    }
    else if (sequenceTestName(run.method)) {
      names.push("tests.xml");
      if (run.mode !== "test" && run.image !== "png") names.push("frame-index.tsv");
    }
    const image = unityVisualFile(run);
    if (image) names.push(image);
    if (steps) names.push("screenshots.json", ...steps.slice(1).map((_, i) => screenshotName(i + 1)));
    if (run.framework?.loaded) names.push("kit.started", "kit.complete");
    return hash([stamp(run.editor), ...names.map(name => stamp(join(dir, name)))]);
  } catch { return; }
}

async function localInputs(cwd: string) {
  // Unpinned or external packages are not covered by the frozen Git tree.
  const pack = join(cwd, "Packages");
  let direct: Record<string, unknown> | undefined;
  for (const name of ["manifest.json", "packages-lock.json"]) {
    const path = join(pack, name);
    if ((await lstat(path)).size > 4 * 1024 * 1024 || relative(path, await realpath(path))) return false;
    const deps = JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, "")).dependencies;
    if (!deps || typeof deps !== "object" || Array.isArray(deps)) return false;
    if (name === "manifest.json") direct = deps;
    else if (Object.keys(direct ?? {}).some(id => !Object.hasOwn(deps, id))) return false;
    for (const value of Object.values(deps)) {
      if (name === "packages-lock.json") {
        if (!value || typeof value !== "object") return false;
        const { source, hash } = value as { source?: string; hash?: string };
        if ((source === "git" && !hash) || !["git", "builtin", "registry", "embedded", "local", "local-tarball"].includes(source ?? "")) return false;
      }
      const version = typeof value === "string" ? value : (value as { version?: string })?.version;
      if (!version || typeof version !== "string") return false;
      if (/^file:/i.test(version)) {
        const path = resolve(pack, decodeURIComponent(version.slice(5)));
        const rel = relative(cwd, path).replaceAll("\\", "/");
        if (!/^(Assets|Packages)\//.test(rel) || relative(path, await realpath(path))) return false;
      }
    }
  }
  return true;
}

export async function reuseIdentity(run: UnityReviewRun, cwd: string, recipe: UnityRecipe) {
  if (!run.sharing || !run.tree || !run.workspaceId || !run.buildTarget || !run.automated ||
      (recipe.kind !== "sequence" && recipe.kind !== "test")) return;
  try {
    if (!await localInputs(cwd)) return;
    return hash([run.sharing, run.workspaceId, run.key, run.tree, run.mode ?? "visual", !!run.noGraphics, run.editor, stamp(run.editor), process.platform,
      run.framework?.id, run.framework?.required, run.kitDigest, run.method, batchIdentity(run.additionalTests), run.buildTarget, run.seconds, run.expectedChecks, recipe]);
  } catch { return; }
}

async function inspectedFiles(dir: string, run: UnityReviewRun) {
  if (relative(resolve(dir), await realpath(dir))) throw new Error("证据目录已变化");
  const visual = run.mode !== "test";
  const image = unityVisualFile(run);
  if (visual && !image) throw new Error("本轮缺少可复用的图片证据。");
  const names = ["tests.xml", "editor.log", ...(visual && image ? [image] : []),
    ...(visual && run.image !== "png" ? ["frame-index.tsv"] : []), ...(run.framework?.loaded ? ["kit.started", "kit.complete"] : [])];
  const files: EvidenceFile[] = [];
  for (const name of names) files.push({ name, ...await digest(join(dir, name)) });
  return files;
}

export class UnityReuseCache {
  private readonly seals = new Map<string, Seal>();

  async remember(run: UnityReviewRun, dir: string) {
    if (!run.identity || run.reusedFrom || run.visualAudit?.screenshots || run.state !== "ready" || !run.sharing ||
        (run.mode !== "test" && !unityVisualFile(run))) return;
    try {
      const files = await inspectedFiles(dir, run);
      this.seals.set(run.id, { identity: run.identity, files });
      if (this.seals.size > 128) this.seals.delete(this.seals.keys().next().value!);
    } catch { /* An incomplete recording cannot be shared. */ }
  }

  async restore(run: UnityReviewRun, source: UnityReviewRun, from: string, to: string) {
    const seal = this.seals.get(source.id);
    if (!seal || !run.identity || source.identity !== run.identity || seal.identity !== run.identity ||
        source.taskId === run.taskId || source.state !== "ready" || source.expired || source.reusedFrom ||
        !evidenceIntact(from, seal.files)) return;
    const temp = to + ".tmp-" + randomUUID();
    let created = false;
    try {
      if (relative(dirname(to), await realpath(dirname(to)))) return;
      await mkdir(temp);
      created = true;
      for (const file of seal.files) await copyFile(join(from, file.name), join(temp, file.name), constants.COPYFILE_EXCL);
      const files = await inspectedFiles(temp, source);
      if (source.framework?.loaded || run.framework?.required) {
        if (!source.framework?.loaded || !source.kitDigest || source.framework.id !== run.framework?.id || source.kitDigest !== run.kitDigest) return;
        await kitReceipt(temp, { id: source.framework.id, digest: source.kitDigest }, source.id, source.commit, sequenceTestName(source.method)!, true);
      }
      if (!files.every((file, i) => file.digest === seal.files[i]?.digest) || !evidenceIntact(from, seal.files)) return;
      await verifySequenceResults(join(temp, "tests.xml"), sequenceTestName(run.method)!, run.additionalTests, run.mode !== "test");
      if (run.mode !== "test") {
        const index = join(temp, "frame-index.tsv");
        if (source.image !== "png" && (await lstat(index)).size > 4 * 1024 * 1024) return;
        const frames = source.image === "png" ? 1 : validateSequenceIndex(await readFile(index, "utf8"));
        const visual = unityVisualFile(source);
        if (!visual || (source.image && !source.visualAudit)) return;
        if (source.visualAudit && JSON.stringify(await inspectVisual(join(temp, visual), frames)) !== JSON.stringify(source.visualAudit)) return;
        const result = await readUnityChecks(join(temp, "editor.log"), true, run.expectedChecks);
        if (!result.complete || result.checks.length !== run.expectedChecks || !result.checks.every(row => row.passed)) return;
      }
      if (!evidenceIntact(temp, files) || !evidenceIntact(from, seal.files)) return;
      await rename(temp, to);
      created = false;
      return files;
    } catch { return; }
    finally { if (created) await rm(temp, { recursive: true, force: true }).catch(() => {}); }
  }
}
