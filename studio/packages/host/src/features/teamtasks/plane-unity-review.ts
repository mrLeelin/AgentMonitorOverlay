import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { PLANE_UNITY_BUILD_TARGETS, type PlaneReviewEvidence, type PlaneUnityEvidenceFile, type PlaneUnityReview, type PlaneUnityReviewInput, type PlaneUnityRun } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import type { Store } from "../../store/store.js";
import { git } from "../gitreview/git.js";
import { reviewBranch, reviewGit, reviewRef, reviewRoot, withinReviewPath } from "./plane-original-review-git.js";
import { sourceUnityBuildTarget } from "./plane-unity-build-target.js";
import { readUnityFailureDiagnostics, readUnityRunFile, type UnityFailureDiagnostics } from "./plane-unity-diagnostics.js";
import { archiveSequenceEditorOutput, restoreCheckoutLineEndings, restoreRegeneratedUnityFiles, restoreTrackedEditorModifications } from "./plane-unity-generated.js";
import { resolveUnityLayout } from "./plane-unity-layout.js";
import type { UnityLaunch, UnityProcessState } from "./plane-unity-process.js";
import { readUnityChecks } from "./plane-unity-process.js";
import { sequenceTestName } from "./plane-unity-sequence.js";

const KEY = "plane-unity.runs";
const EVIDENCE_FILES = { nunit: "tests.xml", "frame-index": "frame-index.tsv", observations: "observations.tsv" } satisfies Record<PlaneUnityEvidenceFile, string>;
const conflict = (message: string) => new HostError("conflict", message);
export type UnityCandidate = { jobId: string; taskId: string; path: string; base: string; item: string; resultId: string; commit: string; submittedAt?: string;
  executionSessionId?: string; workspaceId?: string };
type Run = PlaneUnityRun & Omit<UnityCandidate, "base"> & { base?: string; tree?: string; unityDirectory?: string; key: string; queuedAt?: number; preparingAt?: number; started?: number; launches?: number; automated?: true; expectedChecks?: number; releasedAt?: string; recoveredFrom?: string };
const live = (run: Run) => ["preparing", "opening", "recording", "playing"].includes(run.state);
const own = (candidate: Pick<UnityCandidate, "taskId" | "jobId">, run: Run) => run.taskId === candidate.taskId && run.jobId === candidate.jobId;
const same = (candidate: Omit<UnityCandidate, "path" | "item" | "base">, run: Run) => own(candidate, run) && run.resultId === candidate.resultId && run.commit === candidate.commit;
const commitTree = (repoRoot: string, commit: string): string | undefined => {
  try { return reviewGit(repoRoot, ["rev-parse", "--verify", `${commit}^{tree}`]).trim() || undefined; } catch { return; }
};
const pidAlive = (pid: unknown) => {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
};

function read<T>(file: string): T | undefined {
  try { return JSON.parse(readFileSync(file, "utf8")) as T; } catch { return; }
}

class UnityReviewFailure extends Error {
  constructor(readonly stage: NonNullable<PlaneUnityRun["failureStage"]>, message: string) { super(message); }
}

function verifyScriptGuids(checkout: string, directory: string, base: string, commit: string): void {
  const assets = directory ? `${directory}/Assets` : "Assets";
  const changed = reviewGit(checkout, ["diff", "--name-only", "--no-renames", "--diff-filter=AM", "-z", base, commit, "--", `:(glob)${assets}/**/*.cs.meta`]);
  const seen = new Map<string, string>();
  for (const path of changed.split("\0").filter(Boolean)) {
    const file = join(checkout, path);
    const meta = lstatSync(file).isFile() ? readFileSync(file, "utf8") : "";
    const guid = /^guid:[ \t]*([a-f0-9]{32})[ \t]*\r?$/mi.exec(meta)?.[1]?.toLowerCase();
    if (!guid) throw new UnityReviewFailure("candidate", `候选脚本的 .meta 缺少合法的 32 位 GUID：${path}。请修正后提交新版候选。`);
    const previous = seen.get(guid);
    if (previous) throw new UnityReviewFailure("candidate", `候选脚本的 .meta GUID 重复：${previous}、${path}。请修正后提交新版候选。`);
    seen.set(guid, path);
  }
}

/**
 * Where an Editor of this version may be installed, in order: the Host's own setting, the install location set in Unity
 * Hub (2026-12-02: a team machine had moved it to another drive, and the bot's verification could not find any Editor),
 * then Hub's default under Program Files.
 */
export function unityEditorCandidates(version: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const hub = env.APPDATA ? read<unknown>(join(env.APPDATA, "UnityHub", "secondaryInstallPath.json")) : undefined;
  return [
    ...(env.AMO_STUDIO_UNITY_EDITOR ? [env.AMO_STUDIO_UNITY_EDITOR] : []),
    ...(typeof hub === "string" && isAbsolute(hub) ? [join(hub, version, "Editor", "Unity.exe")] : []),
    ...[env.ProgramFiles, env["ProgramFiles(x86)"]].filter((dir): dir is string => !!dir).map((dir) => join(dir, "Unity", "Hub", "Editor", version, "Editor", "Unity.exe")),
  ];
}

// Clear a 0-byte Temp/UnityLockfile left behind by an exited Editor (e.g. batchmode compile failure, 2026-12-03).
// On Windows an active Editor holds an exclusive handle so unlink fails with EBUSY/EPERM/EACCES and still blocks.
export function lockEditor(cwd: string, reclaimEmptyLock = true): void {
  for (const name of ["Library", "Temp", "Logs", "UserSettings", "obj"]) {
    const dir = join(cwd, name);
    if (existsSync(dir) && lstatSync(dir).isSymbolicLink()) throw conflict(`验收树的 ${name} 指向其他目录，请检查隔离目录后重试。`);
  }
  const instance = read<{ process_id?: number }>(join(cwd, "Library", "EditorInstance.json"));
  if (pidAlive(instance?.process_id)) throw new UnityReviewFailure("environment", "共享验收树仍有 Editor 或锁文件，请关闭该验收 Editor 并确认已退出。");
  const lockfile = join(cwd, "Temp", "UnityLockfile");
  const stat = lstatSync(lockfile, { throwIfNoEntry: false });
  if (!stat) return;
  if (reclaimEmptyLock && stat.isFile() && stat.size === 0) {
    try { unlinkSync(lockfile); return; } catch { /* Still held by an active process or protected; fall through to block. */ }
  }
  throw new UnityReviewFailure("environment", "共享验收树仍有 Editor 或锁文件，请关闭该验收 Editor 并确认已退出。");
}

function unityCwd(checkout: string, directory: string): string {
  const cwd = join(checkout, directory);
  if (!withinReviewPath(checkout, cwd) || existsSync(cwd) && relative(cwd, realpathSync(cwd))) throw conflict("Unity 工程目录不能指向共享工作树之外或其他目录。");
  return cwd;
}

function verifyTree(checkout: string, cwd: string, commit?: string, preserveLocalEdits = false): void {
  lockEditor(cwd, !preserveLocalEdits);
  if (commit && reviewRef(checkout) !== commit) throw conflict("共享验收树的实际提交已变化。");
  if (preserveLocalEdits) {
    const hidden = reviewGit(checkout, ["ls-files", "-v", "-z"]).split("\0").filter((row) => /^[Sa-z] /.test(row));
    if (hidden.length) throw new UnityReviewFailure("environment", `共享验收树有 Git 索引隐藏的文件，已停止切换：${hidden.slice(0, 6).map((row) => row.slice(2)).join("、")}。`);
  }
  const workspace = relative(checkout, cwd).replaceAll("\\", "/");
  const cache = new Set(["Library", "Temp", "Logs", "UserSettings", "obj"].map((name) => workspace ? workspace + "/" + name : name));
  const status = reviewGit(checkout, ["status", "--porcelain=v1", "-z", "--no-renames", "--ignored=matching", "--untracked-files=normal"])
    .split("\0").filter(Boolean);
  const unexpected = status.filter((row) => {
    if (!row.startsWith("!! ")) return true;
    const path = row.slice(3).replace(/\/$/, "");
    return ![...cache].some((prefix) => path === prefix || path.startsWith(prefix + "/"));
  });
  if (unexpected.length) throw new UnityReviewFailure("environment", `共享验收树有残留，已停止切换：${unexpected.slice(0, 6).map((row) => `${row.slice(0, 2).trim()} ${row.slice(3)}`).join("、")}。请由 Host 管理方核对这些路径，恢复隔离验收环境后重试同一候选。`);
}

export class PlaneUnityReviews {
  private timer?: ReturnType<typeof setTimeout>;
  private readonly running = new Set<string>();
  private readonly removing = new Set<string>();
  constructor(private readonly getStore: () => Store, private readonly current: (run: Run) => boolean, private readonly changed: (jobId: string) => void,
    private readonly enabled: (run: UnityCandidate | Run) => boolean, private readonly startProcess = (dir: string) => {
      const child = spawn(process.execPath, [fileURLToPath(new URL("./plane-unity-process.js", import.meta.url)), dir],
        { detached: true, windowsHide: true, stdio: "ignore", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
      child.on("error", (error) => { console.warn("Could not start Plane Unity runner:", error.message); });
      child.unref();
    }) {}

  private get store(): Store { return this.getStore(); }

  private root() { return join(this.store.path === ":memory:" ? tmpdir() : dirname(this.store.path), "plane-unity"); }
  private key(root: string, directory: string) {
    const path = join(root, directory);
    return createHash("sha256").update(process.platform === "win32" ? path.toLowerCase() : path).digest("hex").slice(0, 24);
  }
  private runs(): Run[] { return JSON.parse(this.store.getKv(KEY)?.value ?? "[]") as Run[]; }
  private save(run: Run, followup?: Run): void {
    if (!this.store.db.isOpen) return;
    const runs = this.runs(), i = runs.findIndex((row) => row.id === run.id);
    if (i >= 0 && live(runs[i]!) && run.state === "ready") run = { ...run, releasedAt: new Date().toISOString() };
    if (i < 0) runs.push(run); else runs[i] = run;
    if (followup) runs.push(followup);
    this.store.setKv(KEY, JSON.stringify(runs));
    for (const jobId of new Set(runs.filter((row) => row.key === run.key && (live(row) || row.state === "queued" || row.id === run.id)).map((row) => row.jobId))) this.changed(jobId);
  }

  worktreeCheckouts() {
    const runs = this.runs();
    return [...new Map(runs.map((run) => [run.key, run])).values()].map((run) => ({
      key: run.key, taskId: run.taskId, source: run.path, name: `${run.item} 全量验收树`,
      checkout: join(this.root(), run.key, "worktree"), cwd: run.project ?? join(this.root(), run.key, "worktree"),
      releasedAt: run.releasedAt ?? null, busy: this.worktreeBusy(run.key),
    }));
  }

  private worktreeBusy(key: string): boolean {
    return this.running.has(key) || this.runs().some((run) => run.key === key && (live(run) || run.state === "queued"));
  }

  async removeWorktree(key: string, remove: () => Promise<void>, force = false): Promise<void> {
    if (this.removing.has(key)) throw conflict("Unity 验收工作树正在删除，请稍后重试。");
    if (!force && this.worktreeBusy(key)) throw conflict("Unity 验收正在使用这棵工作树。");
    this.removing.add(key);
    try { await remove(); }
    finally {
      this.removing.delete(key);
      this.resume();
    }
  }
  private directory(run: Run) { return join(this.root(), run.key, "runs", run.id); }
  private viewRun(run: Run, includeEvidence = false): PlaneUnityRun {
    const { id, resultId, commit, item, state, seconds, method, editor, buildTarget, project, video, awaitingRecord, message, failureStage, timings } = run;
    const evidenceFiles = includeEvidence && (state === "ready" || state === "failed") && method
      ? (Object.keys(EVIDENCE_FILES) as PlaneUnityEvidenceFile[]).filter((kind) => this.evidenceFile(run, EVIDENCE_FILES[kind]))
      : [];
    return { id, resultId, commit, item, state, seconds, method, editor, buildTarget, project, video, awaitingRecord, message,
      ...(failureStage && { failureStage }), ...(evidenceFiles.length && { evidenceFiles }), ...(timings && { timings }) };
  }

  view(candidate: UnityCandidate): PlaneUnityReview | undefined {
    const all = this.runs();
    const current = all.findLast((run) => same(candidate, run));
    const history = all.filter((run) => own(candidate, run) && run.id !== current?.id).reverse().map((run) => this.viewRun(run));
    let layout: ReturnType<typeof resolveUnityLayout>;
    try { layout = resolveUnityLayout(candidate.path, candidate.base, candidate.commit); }
    catch (error) { return { usesSharedRunner: true, blocked: (error as Error).message, history, current: current && this.viewRun(current, true) }; }
    if (!layout) return;
    const key = this.key(layout.root, layout.directory), runs = all.filter((row) => row.key === key);
    const occupant = runs.find(live);
    return { current: current && this.viewRun(current, true), occupant: occupant && { id: occupant.id, item: occupant.item, state: occupant.state },
      usesSharedRunner: true, projectDirectory: layout.directory || ".", editorHint: runs.at(-1)?.editor, history,
      buildTargetHint: runs.findLast((run) => run.buildTarget)?.buildTarget,
      ...(current?.state === "queued" ? { position: runs.filter((run) => run.state === "queued").findIndex((run) => run.id === current.id) + 1 } : {}) };
  }

  assertTaskWorktree(candidate: UnityCandidate): void {
    const layout = resolveUnityLayout(candidate.path, candidate.base, candidate.commit);
    if (!layout) throw conflict("找不到本任务对应的 Unity 工程。");
    const key = this.key(layout.root, layout.directory), checkout = join(this.root(), key, "worktree");
    try {
      this.assertExistingTaskTree(layout.root, checkout, layout.directory);
      if (!this.worktreeBusy(key)) verifyTree(checkout, unityCwd(checkout, layout.directory), undefined, true);
    } catch (error) {
      const message = error instanceof UnityReviewFailure || error instanceof HostError ? error.message : "读不到现有共享 Unity 验收树。";
      throw conflict(message + " 请保留现场并向用户确认后再继续。");
    }
  }

  enqueue(candidate: UnityCandidate, input: PlaneUnityReviewInput, automated?: true, expectedChecks?: number): string {
    if (process.platform !== "win32") throw conflict("共享 Unity 录像目前支持 Windows。");
    const layout = resolveUnityLayout(candidate.path, candidate.base, candidate.commit);
    if (!layout) throw conflict("批准的 Git 版本在登记目录内没有 Unity 工程。");
    const { editor, method, buildTarget: requestedTarget, seconds = 20 } = input;
    if (typeof editor !== "string" || !isAbsolute(editor) || basename(editor).toLowerCase() !== "unity.exe" || !statSync(editor, { throwIfNoEntry: false })?.isFile()) {
      throw new HostError("bad_request", "请选择本机已安装的 Unity.exe 的完整路径。");
    }
    if (method !== undefined && (typeof method !== "string" || method.length > 250 || !/^(?:[A-Za-z_]\w*\.)+[A-Za-z_]\w*$/.test(method)) ||
        !Number.isInteger(seconds) || seconds < 3 || seconds > 600) throw new HostError("bad_request", "请填写 3 至 600 秒的录制时长，以及可选的 Unity 类名.方法名。");
    if (requestedTarget !== undefined && (typeof requestedTarget !== "string" || !Object.hasOwn(PLANE_UNITY_BUILD_TARGETS, requestedTarget))) {
      throw new HostError("bad_request", "请选择支持的 Unity 构建目标。");
    }
    if (automated && !method) throw new HostError("bad_request", "机器人验收须提供自动运行游戏的 Unity Editor 入口。");
    const key = this.key(layout.root, layout.directory);
    if (candidate.executionSessionId) this.assertTaskWorktree(candidate);
    const buildTarget = requestedTarget ?? (automated ? sourceUnityBuildTarget(join(layout.root, layout.directory)) : undefined);
    const old = this.runs().findLast((run) => same(candidate, run));
    const sameTest = !candidate.executionSessionId || old?.method === method && old?.buildTarget === buildTarget && old?.seconds === seconds;
    if (old && (live(old) || old.state === "queued")) {
      if (!sameTest) throw conflict("本任务这版已有另一项 Unity 验收在排队或运行，请等它结束后再启动。");
      return old.id;
    }
    if (old?.state === "ready" && sameTest && (!automated || old.automated)) return old.id;
    const tree = commitTree(layout.root, candidate.commit);
    const id = randomUUID();
    const queuedAt = Date.now(), submittedAt = Date.parse(candidate.submittedAt ?? "");
    const freezeMs = old?.timings?.freezeMs ?? (Number.isFinite(submittedAt) ? Math.max(0, queuedAt - submittedAt) : undefined);
    this.save({ ...candidate, ...(tree ? { tree } : {}), unityDirectory: layout.directory, key, editor: realpathSync(editor), buildTarget, method, seconds, id, state: "queued", queuedAt,
      ...(freezeMs !== undefined && { timings: { freezeMs } }), ...(automated ? { automated, expectedChecks } : {}) });
    this.resume();
    return id;
  }

  /** Lightweight KV-only lookup of the latest run for one candidate (no Git I/O; safe for compact sidebar views). */
  latestRun(jobId: string, taskId: string, resultId: string, commit?: string): PlaneUnityRun | undefined {
    const run = this.runs().findLast((row) => row.jobId === jobId && row.taskId === taskId && row.resultId === resultId && (!commit || row.commit === commit));
    return run && this.viewRun(run);
  }

  failedBotRuns(candidate: UnityCandidate, method: string): PlaneUnityRun[] {
    // An environmental retry can reuse the same result; only completed failures can justify a new candidate.
    const runs = this.runs().filter((run) => own(candidate, run) && run.automated && run.method === method && (run.base === undefined || run.base === candidate.base));
    return runs.slice(runs.findLastIndex((run) => run.state === "ready") + 1)
      .filter((run) => run.state === "failed" && run.failureStage !== "environment").reverse().map((run) => this.viewRun(run));
  }

  failedBotRun(jobId: string, taskId: string, runId: string): PlaneUnityRun | undefined {
    const run = this.runs().find((row) => row.jobId === jobId && row.taskId === taskId && row.id === runId && row.automated &&
      row.state === "failed" && row.failureStage !== "environment");
    return run && this.viewRun(run);
  }

  validateRepairFiles(candidate: UnityCandidate, paths: readonly string[], newPaths: readonly string[]): void {
    if (!paths.length && !newPaths.length) return;
    const layout = resolveUnityLayout(candidate.path, candidate.base, candidate.commit);
    if (!layout) throw conflict("找不到失败运行的冻结提交，无法核对返工文件。");
    const names = [...new Set([...paths, ...newPaths])];
    const entries = new Map<string, string>();
    const tree = reviewGit(layout.root, ["--literal-pathspecs", "ls-tree", "-z", "--full-tree", candidate.commit, "--", ...names]);
    for (const entry of tree.split("\0")) {
      const match = /^\d+ (blob|tree|commit) [0-9a-f]+\t(.+)$/s.exec(entry);
      if (match) entries.set(match[2]!, match[1]!);
    }
    const missing = paths.filter((path) => entries.get(path) !== "blob");
    if (missing.length) throw new HostError("bad_request", "失败运行的冻结提交中找不到以下返工文件：" + missing.join("、") + "。请用 git ls-tree 核对实际相对路径；确实需要新增的文件填写 newRepairPaths。");
    const unavailable = newPaths.filter((path) => entries.has(path));
    if (unavailable.length) throw new HostError("bad_request", "以下新增文件路径已被占用：" + unavailable.join("、") + "。修改已有文件请使用 repairPaths。");
  }

  hasRepairChange(candidate: UnityCandidate, failedCommit: string, paths: readonly string[]): boolean {
    const layout = resolveUnityLayout(candidate.path, candidate.base, candidate.commit);
    if (!layout) throw conflict("无法核对验收候选中的返工文件。");
    const changed = new Set(reviewGit(layout.root, ["diff", "--name-only", "--no-renames", "-z", failedCommit, candidate.commit, "--", ...paths.map((path) => `:(literal)${path}`)]).split("\0"));
    return paths.some((path) => changed.has(path));
  }

  /** Detect a prior non-environment failed run in the same job whose Git tree and test entry are identical (2026-12-04). */
  sameTreeFailedRun(candidate: UnityCandidate, method?: string): Pick<Run, "id" | "resultId" | "commit" | "method"> | undefined {
    let layout: ReturnType<typeof resolveUnityLayout>;
    try { layout = resolveUnityLayout(candidate.path, candidate.base, candidate.commit); } catch { return; }
    if (!layout) return;
    const targetTree = commitTree(layout.root, candidate.commit);
    if (!targetTree) return;
    const match = this.runs().findLast((row) => own(candidate, row) && row.resultId !== candidate.resultId && row.state === "failed"
      && row.failureStage !== "environment" && row.method === method && (row.tree ?? commitTree(layout.root, row.commit)) === targetTree);
    return match ? { id: match.id, resultId: match.resultId, commit: match.commit, method: match.method } : undefined;
  }

  botEditor(candidate: UnityCandidate): string {
    const layout = resolveUnityLayout(candidate.path, candidate.base, candidate.commit);
    if (!layout) throw conflict("找不到本版 Unity 工程。");
    const versionFile = [layout.directory, "ProjectSettings/ProjectVersion.txt"].filter(Boolean).join("/");
    const text = reviewGit(layout.root, ["show", `${candidate.commit}:${versionFile}`]);
    const version = /^m_EditorVersion:\s*([\w.]+)\s*$/m.exec(text)?.[1];
    if (!version) throw conflict("验收提交的 ProjectVersion.txt 缺少 Unity 版本。");
    const key = this.key(layout.root, layout.directory);
    const editors = [...unityEditorCandidates(version),
      this.runs().findLast((run) => run.key === key && run.editor.split(/[\\/]/).includes(version))?.editor];
    const editor = editors.find((path): path is string => !!path && isAbsolute(path) && basename(path).toLowerCase() === "unity.exe" && !!statSync(path, { throwIfNoEntry: false })?.isFile());
    if (!editor) throw conflict(`找不到 Unity ${version}（已查 Unity Hub 安装位置和 Program Files）。请在 Unity Hub 安装该版本，或为 Host 配置 AMO_STUDIO_UNITY_EDITOR。`);
    return editor;
  }

  async botOutcome(candidate: UnityCandidate): Promise<(PlaneUnityRun & { checks: { index: number; passed: boolean; observed: string }[]; complete: boolean; diagnostics?: UnityFailureDiagnostics }) | undefined> {
    const run = this.runs().findLast((row) => same(candidate, row) && row.automated);
    if (!run) return;
    const view = this.viewRun(run, true);
    const empty = { ...view, checks: [] as { index: number; passed: boolean; observed: string }[], complete: false };
    if (run.state !== "ready" && run.state !== "failed") return empty;
    const diagnostics = run.state === "failed" ? await readUnityFailureDiagnostics(this.directory(run)).catch(() => undefined) : undefined;
    try {
      return { ...view, ...await readUnityChecks(this.media(run.taskId, run.id, "log").path, !!sequenceTestName(run.method)), ...(diagnostics ? { diagnostics } : {}) };
    } catch {
      if (run.state === "failed") return { ...empty, ...(diagnostics ? { diagnostics } : {}) };
      return { ...empty, state: "failed" as const, message: "找不到可读取的本轮 Unity 运行日志。" };
    }
  }

  async readRunLog(
    candidate: Pick<UnityCandidate, "jobId" | "taskId" | "resultId" | "commit" | "executionSessionId">,
    input: { runId?: string; file?: "log" | "nunit" | "capture" | "frame-index"; offset?: number; limit?: number; tail?: boolean; query?: string },
  ) {
    const all = this.runs();
    const run = input.runId
      ? all.find((row) => own(candidate, row) && row.id === input.runId)
      : all.findLast((row) => same(candidate, row)) ?? (!candidate.executionSessionId ? all.findLast((row) => own(candidate, row)) : undefined);
    if (!run) throw new HostError("not_found", "找不到该任务对应的 Unity 运行记录。");
    const file = input.file ?? "log";
    const { path } = this.media(run.taskId, run.id, file);
    const result = await readUnityRunFile(path, { offset: input.offset, limit: input.limit, tail: input.tail, query: input.query });
    return { runId: run.id, resultId: run.resultId, commit: run.commit, state: run.state, file, ...result };
  }

  proof(candidate: Omit<UnityCandidate, "path" | "item" | "base">): PlaneReviewEvidence | undefined {
    const run = this.runs().findLast((row) => same(candidate, row) && row.state === "ready" && row.video);
    if (!run) return;
    try { this.media(run.taskId, run.id, "video"); } catch { return; }
    const target = run.buildTarget ? ` · ${PLANE_UNITY_BUILD_TARGETS[run.buildTarget]}` : "";
    return { environment: `共享隔离验收树${target} · ${run.editor}\n验收提交 ${run.commit}`,
      tested: run.method ? `Unity 已运行 ${run.method}，并保存了本次运行录像。` : "已启动隔离工程并保存试玩录像，请查看实际操作。",
      untested: "录像外的功能及平台需按工单要求另行检查。", artifacts: "" };
  }

  async record(taskId: string, runId: string): Promise<void> {
    const run = this.runs().find((row) => row.taskId === taskId && row.id === runId);
    if (!run || run.method || !live(run) || !this.current(run)) throw conflict("这版运行已结束或工单已换版，请刷新验收卡片。");
    const dir = this.directory(run), marker = join(dir, "record");
    if (existsSync(marker)) return;
    const status = read<UnityProcessState>(join(dir, "status.json"));
    if (!status?.awaitingRecord || !pidAlive(status.editorPid)) throw conflict("请等共享验收 Editor 打开后再开始录制。");
    await writeFile(marker, "");
  }

  private evidenceFile(run: Run, name: string): { path: string; size: number } | undefined {
    const path = join(this.directory(run), name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    return stat?.isFile() ? { path, size: stat.size } : undefined;
  }

  media(taskId: string, runId: string, kind: "video" | "log" | "capture" | PlaneUnityEvidenceFile): { path: string; size: number } {
    const run = this.runs().find((row) => row.taskId === taskId && row.id === runId);
    if (!run || kind === "video" && !run.video) throw new HostError("not_found", "找不到这版运行证据。");
    const file = this.evidenceFile(run, { video: "runtime.mp4", log: "editor.log", capture: "capture.log", ...EVIDENCE_FILES }[kind]);
    if (!file) throw new HostError("not_found", "运行证据未保存。");
    return file;
  }

  resume(): void {
    if (this.timer || !this.store.db.isOpen) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.store.db.isOpen) return;
      const rows = this.runs().filter((run) => live(run) || run.state === "queued");
      for (const key of new Set(rows.map((row) => row.key))) {
        if (this.running.has(key) || this.removing.has(key)) continue;
        const run = rows.find((row) => row.key === key && live(row)) ?? rows.find((row) => row.key === key && this.enabled(row));
        if (!run) continue;
        this.running.add(key);
        void this.advance(run).catch((error: unknown) => console.warn("Plane Unity review:", error)).finally(() => this.running.delete(key));
      }
      if (rows.length) this.resume();
    }, 750);
    this.timer.unref();
  }

  private async advance(run: Run): Promise<void> {
    const dir = this.directory(run);
    if (run.state === "queued" || run.state === "preparing") {
      if (!this.enabled(run)) return;
      const preparingAt = run.preparingAt ?? Date.now();
      const timings = { ...run.timings, ...(run.queuedAt !== undefined && { queueMs: preparingAt - run.queuedAt }) };
      let preparing = run.state === "preparing";
      try {
        if (!this.current(run)) throw conflict(run.executionSessionId ? "任务候选已换版或原执行会话已不可用，请核对当前提交后再排队。" : "工单已换版或已验收，请从最新交付重新排队。");
        if (run.state === "queued") this.save({ ...run, state: "preparing", preparingAt, timings });
        preparing = true;
        const cwd = await this.prepare(run);
        if (!this.store.db.isOpen) return;
        if (!this.current(run)) throw conflict(run.executionSessionId ? "准备期间任务候选已变化，请核对当前提交后再排队。" : "准备期间工单已换版，请从最新交付重新排队。");
        await mkdir(dir, { recursive: true });
        const spec: UnityLaunch = { runId: run.id, cwd, editor: run.editor, buildTarget: run.buildTarget, method: run.method, seconds: run.seconds, commit: run.commit, automated: run.automated, expectedChecks: run.expectedChecks,
          ...(run.executionSessionId ? { preserveTrackedEdits: true } : {}) };
        await writeFile(join(dir, "launch.json"), JSON.stringify(spec));
        const started = Date.now();
        this.save({ ...run, project: cwd, state: "opening", preparingAt, started, launches: 1, timings: { ...timings, checkoutMs: started - preparingAt } });
        this.startProcess(dir);
      } catch (error) {
        this.save({ ...run, state: "failed", timings: { ...timings, ...(preparing && { checkoutMs: Date.now() - preparingAt }) }, failureStage: error instanceof UnityReviewFailure ? error.stage : undefined,
          message: error instanceof Error ? error.message.slice(0, 900) : "无法准备共享验收树。" });
      }
      return;
    }
    const status = read<UnityProcessState>(join(dir, "status.json"));
    const ownerFile = join(dir, "owner.json"), owner = read<{ pid: number }>(ownerFile);
    if (status?.state === "ready" || status?.state === "failed") {
      let { state, message } = status;
      let failureStage: PlaneUnityRun["failureStage"] = status.failureStage;
      if (state === "ready") {
        try {
          const { checkout, cwd } = this.runTree(run);
          if (!run.project || relative(cwd, run.project)) throw conflict("录制使用的 Unity 工程目录与这版验收记录不匹配。");
          verifyTree(checkout, cwd, run.commit, !!run.executionSessionId);
          if (!this.current(run)) throw conflict(run.executionSessionId ? "录制期间任务候选已变化，视频保留为历史。" : "录制期间工单已换版，视频保留为历史。");
        } catch (error) {
          state = "failed";
          failureStage = error instanceof UnityReviewFailure ? error.stage : undefined;
          message = error instanceof Error ? error.message : "无法核对运行版本。";
        }
      }
      this.save({ ...run, state, message, failureStage, video: status.video, awaitingRecord: undefined,
        timings: { ...run.timings, ...status.timings, ...(run.started !== undefined && status.timings?.editorMs === undefined && { editorMs: Date.now() - run.started }) } });
      return;
    }
    if (status && (status.state !== run.state || status.message !== run.message || status.video !== run.video || status.awaitingRecord !== run.awaitingRecord)) {
      this.save({ ...run, state: status.state, message: status.message, video: status.video, awaitingRecord: status.awaitingRecord });
    }
    if (pidAlive(owner?.pid) || pidAlive(status?.editorPid)) return;
    if (Date.now() - (run.started ?? 0) < 12_000) return;
    if (!existsSync(ownerFile) && !status && (run.launches ?? 0) < 2 && this.current(run)) {
      // The detached supervisor takes an exclusive on-disk claim before it opens Unity.
      this.save({ ...run, started: Date.now(), launches: (run.launches ?? 0) + 1 });
      this.startProcess(dir);
    } else {
      const followup = owner && run.automated && !run.executionSessionId && !run.recoveredFrom && run.base && sequenceTestName(run.method) && this.current(run)
        ? this.crashRecovery(run) : undefined;
      const message = followup ? "运行进程已中断，Host 已按同一冻结提交自动重排一次。" : "运行进程已中断。请确认共享验收 Editor 已退出，再重试。";
      this.save({ ...run, state: "failed", failureStage: "environment", message, video: status?.video, awaitingRecord: undefined }, followup);
    }
  }

  private crashRecovery(run: Run): Run {
    const { jobId, taskId, resultId, item, path, base, commit, submittedAt, tree, unityDirectory, key, editor, method, buildTarget, seconds, automated, expectedChecks } = run;
    return { jobId, taskId, resultId, item, path, base, commit, submittedAt, tree, unityDirectory, key, editor, method, buildTarget, seconds, automated, expectedChecks,
      id: randomUUID(), state: "queued", queuedAt: Date.now(), recoveredFrom: run.id, timings: { freezeMs: run.timings?.freezeMs } };
  }

  private runTree(run: Run) {
    const layout = resolveUnityLayout(run.path, run.base ?? run.commit, run.commit);
    if (!layout || run.unityDirectory !== undefined && run.unityDirectory !== layout.directory || this.key(layout.root, layout.directory) !== run.key) {
      throw conflict("验收记录的 Unity 工程目录已变化，请从最新交付重新排队。");
    }
    const source = layout.root, directory = join(this.root(), run.key), checkout = join(directory, "worktree");
    return { source, directory, checkout, cwd: unityCwd(checkout, layout.directory), unityDirectory: layout.directory };
  }

  private assertExistingTaskTree(source: string, checkout: string, unityDirectory: string): void {
    const common = (dir: string) => realpathSync(reviewGit(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim());
    try {
      const cwd = unityCwd(checkout, unityDirectory);
      if (!relative(source, checkout) || withinReviewPath(source, checkout) || withinReviewPath(checkout, source) ||
          relative(checkout, realpathSync(checkout)) || relative(checkout, reviewRoot(checkout)) ||
          relative(common(source), common(checkout)) || !lstatSync(join(checkout, ".git")).isFile() ||
          !existsSync(join(cwd, "ProjectSettings", "ProjectVersion.txt"))) throw new Error();
      // A sparse tree must not be expanded as a side effect of borrowing it for an ordinary task.
      if (reviewGit(checkout, ["config", "--type=bool", "--get", "--default=false", "core.sparseCheckout"]).trim() === "true") throw new Error();
    } catch {
      throw new UnityReviewFailure("environment", "现有的共享全量 Unity 验收树缺失或不可用。请暂停验证并向用户确认如何恢复现有验收树。");
    }
  }

  private async prepare(run: Run): Promise<string> {
    const { source, directory, checkout, cwd, unityDirectory } = this.runTree(run);
    if (!withinReviewPath(source, run.path) || withinReviewPath(source, directory) || withinReviewPath(directory, source)) {
      throw conflict("共享验收数据目录须在原 Git 仓库之外。");
    }
    if (run.executionSessionId) {
      // Ordinary runs may borrow an existing clean tree, but never provision one or restore someone's local edits.
      this.assertExistingTaskTree(source, checkout, unityDirectory);
      verifyTree(checkout, cwd, undefined, true);
      if (!this.current(run)) throw conflict("任务执行目录已换版，请核对当前候选提交。");
      if (reviewRef(checkout) !== run.commit || reviewBranch(checkout)) {
        await git(checkout, ["-c", "core.hooksPath=/dev/null", "checkout", "--detach", "--no-overwrite-ignore", run.commit], undefined, 180_000);
      }
      verifyTree(checkout, cwd, run.commit, true);
      if (run.base && sequenceTestName(run.method)) verifyScriptGuids(checkout, unityDirectory, run.base, run.commit);
      return cwd;
    }
    await mkdir(directory, { recursive: true });
    if (relative(directory, realpathSync(directory)) || existsSync(checkout) && relative(checkout, realpathSync(checkout))) throw conflict("共享验收路径不能指向其他目录。");
    if (!existsSync(checkout)) {
      await git(source, ["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", "--", checkout, run.commit], undefined, 180_000);
    } else {
      const common = (dir: string) => realpathSync(reviewGit(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim());
      if (relative(checkout, reviewRoot(checkout)) || relative(common(source), common(checkout)) || !lstatSync(join(checkout, ".git")).isFile()) {
        throw conflict("共享验收目录与已登记的 Git 工作树不匹配。");
      }
      lockEditor(cwd);
      const previousCommit = reviewRef(checkout);
      const recovery = join(directory, "environment-recovery", run.id);
      if (previousCommit) {
        const previousRuns = this.runs().filter((row) => row.key === run.key && row.started && row.project && !relative(cwd, row.project));
        const previousRun = previousRuns.findLast((row) => row.commit === previousCommit);
        const earlierRun = previousRuns.findLast((row) => row.commit !== previousCommit);
        if (previousRun?.executionSessionId) verifyTree(checkout, cwd, undefined, true);
        else try {
          if (earlierRun && commitTree(checkout, earlierRun.commit)) {
            await restoreCheckoutLineEndings(checkout, earlierRun.commit, previousCommit, join(recovery, "checkout-line-endings-before-switch"));
          }
          if (previousRun?.state === "failed") await archiveSequenceEditorOutput(cwd, previousCommit, recovery, { recovery: true });
          else await restoreRegeneratedUnityFiles(cwd, previousCommit, join(recovery, "editor-regenerated"));
          await restoreTrackedEditorModifications(cwd, previousCommit, join(recovery, "editor-modified"));
        } catch (error) {
          throw new UnityReviewFailure("environment", `共享验收树恢复失败：${error instanceof Error ? error.message : "无法备份或恢复 Unity 生成物"}`);
        }
      }
      // A retry on the same frozen commit still gets the final cleanliness and GUID checks below.
      if (previousCommit !== run.commit || reviewBranch(checkout)) {
        verifyTree(checkout, cwd);
        if (!this.current(run)) throw conflict("工单已换版，已停止切换运行版本。");
        await git(checkout, ["-c", "core.hooksPath=/dev/null", "checkout", "--detach", "--no-overwrite-ignore", run.commit], undefined, 180_000);
        if (previousCommit) {
          try { await restoreCheckoutLineEndings(checkout, previousCommit, run.commit, join(recovery, "checkout-line-endings")); }
          catch (error) { throw new UnityReviewFailure("environment", `共享验收树检出校正失败：${error instanceof Error ? error.message : "无法校正 Git 换行"}`); }
        }
      }
    }
    if ((await git(checkout, ["config", "--bool", "core.sparseCheckout"]).catch(() => "")).trim() === "true") await git(checkout, ["sparse-checkout", "disable"], undefined, 180_000);
    unityCwd(checkout, unityDirectory);
    if (!existsSync(join(cwd, "ProjectSettings", "ProjectVersion.txt"))) throw conflict("待验收版本没有 Unity 项目设置。");
    verifyTree(checkout, cwd, run.commit);
    if (run.base && sequenceTestName(run.method)) verifyScriptGuids(checkout, unityDirectory, run.base, run.commit);
    return cwd;
  }
}
