import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { PLANE_UNITY_BUILD_TARGETS, type PlaneReviewEvidence, type PlaneUnityEvidenceFile, type PlaneUnityReview, type PlaneUnityReviewInput, type PlaneUnityRun } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { callPlugin, pluginEnabled, withPluginWork } from "../../plugins/ports.js";
import { unityRunEvidence, type UnityRecipe } from "../../plugins/unity.js";
import type { Store } from "../../store/store.js";
import { git } from "../repository/git.js";
import { reviewBranch, reviewGit, reviewRef, reviewRoot, withinReviewPath } from "../repository/review-repository.js";

import { projectVersionFile } from "../unityproject/unity-project.js";
import { sourceUnityBuildTarget } from "./build-target.js";
import { readUnityFailureDiagnostics, readUnityRunFile } from "./diagnostics.js";
import type { UnityCandidate, UnityFailureDiagnostics } from "../verification/order-contract.js";
import { clearUnityCheckoutIndexFlags, restoreCheckoutLineEndings } from "./generated.js";
import { resolveUnityLayout } from "../unityproject/unity-layout.js";
import type { UnityLaunch, UnityProcessState } from "./shared-process.js";
import { readUnityChecks } from "./shared-process.js";
import { sequenceTestName } from "./shared-sequence.js";
import { reclaimUnityStorage } from "./shared-retention.js";

import { REVIEW_RUNS_KEY as KEY, reviewCheckouts, reviewCheckoutRoot } from "../../store/review-checkouts.js";
const EVIDENCE_FILES = { nunit: "tests.xml", "frame-index": "frame-index.tsv", observations: "observations.tsv" } satisfies Record<PlaneUnityEvidenceFile, string>;
const conflict = (message: string) => new HostError("conflict", message);
const evidenceError = {
  runner: "Unity 运行进程未成功结束。",
  missing: "本轮 Unity 运行缺少验收所需的完整证据。",
  nunit: "本轮 tests.xml 未证实指定 PlayMode 用例单独通过。",
  log: "本轮没有可核对的 Editor 日志。",
  count: "本轮实测断言数量与候选交付固定的数量不一致。",
  assertions: "本轮 Editor 日志缺少完整且通过的逐项实测回执。",
  video: "没有保存可播放录像，请查看录制日志。",
  completion: "游戏运行未输出完成回执 AMO_UNITY_RUN_COMPLETE，请查看 Unity 日志。",
};
type Run = PlaneUnityRun & Omit<UnityCandidate, "base"> & { base?: string; tree?: string; unityDirectory?: string; key: string; queuedAt?: number; preparingAt?: number; started?: number; launches?: number; automated?: true; expectedChecks?: number; releasedAt?: string; recoveredFrom?: string; finishedAt?: number; expired?: true;
  recipe?: Pick<UnityRecipe, "kind" | "waitForCompletion"> };
export type UnityReviewRun = Run;
const live = (run: Run) => ["preparing", "opening", "recording", "playing"].includes(run.state);
const pending = (run: Run) => live(run) || run.state === "queued";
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
export function lockEditor(cwd: string): void {
  for (const name of ["Library", "Temp", "Logs", "UserSettings", "obj"]) {
    const dir = join(cwd, name);
    if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw conflict(`验收树的 ${name} 指向其他目录，请检查隔离目录后重试。`);
  }
  const instance = read<{ process_id?: number }>(join(cwd, "Library", "EditorInstance.json"));
  if (pidAlive(instance?.process_id)) throw new UnityReviewFailure("environment", "共享验收树仍有 Editor 或锁文件，请关闭该验收 Editor 并确认已退出。");
  const lockfile = join(cwd, "Temp", "UnityLockfile");
  const stat = lstatSync(lockfile, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isFile() && stat.size === 0) {
    try { unlinkSync(lockfile); return; } catch { /* Still held by an active process or protected; fall through to block. */ }
  }
  throw new UnityReviewFailure("environment", "共享验收树仍有 Editor 或锁文件，请关闭该验收 Editor 并确认已退出。");
}

function unityCwd(checkout: string, directory: string): string {
  const cwd = join(checkout, directory);
  if (!withinReviewPath(checkout, cwd) || existsSync(cwd) && relative(cwd, realpathSync(cwd))) throw conflict("Unity 工程目录不能指向共享工作树之外或其他目录。");
  return cwd;
}

function verifyTree(checkout: string, library: string, commit: string): void {
  if (reviewRef(checkout) !== commit || reviewBranch(checkout)) throw conflict("共享验收树未检出本轮冻结提交。");
  const status = reviewGit(checkout, ["status", "--porcelain=v1", "-z", "--no-renames", "--ignore-submodules=none", "--ignored=matching", "--untracked-files=normal"])
    .split("\0").filter(Boolean);
  const unexpected = status.filter((row) => !/^(?:!!|\?\?) /.test(row) || !row.slice(3).startsWith(`${library}/`));
  if (unexpected.length) throw new UnityReviewFailure("environment", `共享验收树清理后仍有残留：${unexpected.slice(0, 6).map((row) => `${row.slice(0, 2).trim()} ${row.slice(3)}`).join("、")}。`);
}

export class SharedUnityReviews {
  private timer?: ReturnType<typeof setTimeout>;
  private readonly running = new Map<string, Promise<void>>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private stopped = false;
  constructor(private readonly getStore: () => Store, private readonly current: (run: Run) => boolean, private readonly changed: (jobId: string) => void,
    private readonly enabled: (run: UnityCandidate | Run) => boolean, private readonly startProcess = (dir: string) => {
      const child = spawn(process.execPath, [fileURLToPath(new URL("./shared-process.js", import.meta.url)), dir],
        { detached: true, windowsHide: true, stdio: "ignore", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
      child.on("error", (error) => { console.warn("Could not start Plane Unity runner:", error.message); });
      child.unref();
    }, private readonly attached: (run: Run) => boolean = () => true) {}

  private get store(): Store { return this.getStore(); }
  private available() { return !this.stopped && this.store.db.isOpen && pluginEnabled(this.store, "unity"); }
  private requirePlugin() {
    if (!this.available()) throw conflict("Unity 验收插件当前不可用。");
  }
  private canAdvance(run: UnityCandidate | Run) {
    return this.available() && (!!run.executionSessionId || pluginEnabled(this.store, "orders")) && this.enabled(run);
  }
  private requireRun(run: UnityCandidate | Run) {
    this.requirePlugin();
    if (!this.canAdvance(run)) throw new HostError("read_only", "团队工单验收当前不可用。");
  }
  private withRunWork<T>(run: Run, work: () => Promise<T>) {
    return withPluginWork(this.store, "unity", () =>
      run.executionSessionId ? work() : withPluginWork(this.store, "orders", work));
  }

  private root() { return reviewCheckoutRoot(this.store); }
  private key(root: string, directory: string) {
    const path = join(root, directory);
    return createHash("sha256").update(process.platform === "win32" ? path.toLowerCase() : path).digest("hex").slice(0, 24);
  }
  private runs(): Run[] { return JSON.parse(this.store.getKv(KEY)?.value ?? "[]") as Run[]; }
  // Wait on the existing scheduler's save, without polling Git or opening a second runner.
  async waitForRun(candidate: UnityCandidate, runId: string) {
    this.requirePlugin();
    const run = this.runs().findLast(row => same(candidate, row));
    if (!run || run.id !== runId) throw conflict("运行编号与本任务当前候选不一致，请重新查询 status。");
    if (!pending(run)) return;
    await new Promise<void>(resolve => {
      const listeners = this.waiters.get(runId) ?? new Set<() => void>();
      const done = () => {
        clearTimeout(timer);
        listeners.delete(done);
        if (!listeners.size) this.waiters.delete(runId);
        resolve();
      };
      const timer = setTimeout(done, 20_000);
      listeners.add(done);
      this.waiters.set(runId, listeners);
    });
    this.requirePlugin();
  }
  private save(run: Run, followup?: Run): void {
    if (!this.canAdvance(run)) return;
    const runs = this.runs(), i = runs.findIndex((row) => row.id === run.id);
    if (run.state === "failed" || run.state === "ready") run = { ...run, finishedAt: run.finishedAt ?? Date.now() };
    if (i >= 0 && live(runs[i]!) && run.state === "ready") run = { ...run, releasedAt: new Date().toISOString() };
    if (i < 0) runs.push(run); else runs[i] = run;
    if (followup) runs.push(followup);
    this.store.setKv(KEY, JSON.stringify(runs));
    if (!pending(run)) this.waiters.get(run.id)?.forEach(done => done());
    const notified = new Set<string>();
    for (const row of runs) {
      if (row.executionSessionId || row.key !== run.key || (!pending(row) && row.id !== run.id) || notified.has(row.jobId)) continue;
      try {
        if (!this.attached(row) || !this.canAdvance(row) || !this.current(row)) continue;
        notified.add(row.jobId);
        this.changed(row.jobId);
      }
      catch (error) { console.warn("Unity review notification:", error); }
    }
  }

  worktreeCheckouts() {
    return reviewCheckouts(this.store, key => this.worktreeBusy(key));
  }

  private worktreeBusy(key: string): boolean {
    return this.running.has(key) || this.runs().some((run) => run.key === key && pending(run));
  }

  pluginBusy(): boolean {
    // Detached runners and unattached orders can still need recovery after a Host restart.
    return !!this.running.size || this.store.db.isOpen && this.runs().some(pending);
  }

  async reclaimStorage(now: number, stopping: () => boolean, log: (message: string) => void, includeOrders: boolean): Promise<void> {
    if (this.store.path === ":memory:" || !this.available() || stopping()) return;
    includeOrders = includeOrders && pluginEnabled(this.store, "orders");
    // An unattached order waiting in the queue cannot start here. An already running Editor still owns the tree.
    const idle = () => this.available() && (!includeOrders || pluginEnabled(this.store, "orders")) && !stopping() && !this.running.size &&
      !this.runs().some(r => live(r) || r.state === "queued" && (includeOrders || this.attached(r) && this.canAdvance(r)));
    if (!idle()) return;
    const reclaim = () => reclaimUnityStorage(this.store, this.root(), this.runs(), now, idle, run => {
      if (!this.available() || (includeOrders && !pluginEnabled(this.store, "orders"))) return;
      // Keep the summary and checkout provenance, including failed attempts used for retry limits.
      const rows = this.runs(), current = rows.find(r => r.id === run.id);
      if (current?.state === "failed") {
        // Housekeeping must not fire the completion callback (it can wake the Bot).
        current.expired = true;
        this.store.setKv(KEY, JSON.stringify(rows));
      }
    }, log, includeOrders);
    await withPluginWork(this.store, "unity", () => includeOrders ? withPluginWork(this.store, "orders", reclaim) : reclaim());
  }
  private directory(run: Run) { return join(this.root(), run.key, "runs", run.id); }
  private viewRun(run: Run, includeEvidence = false): PlaneUnityRun {
    const { id, resultId, commit, item, state, seconds, method, editor, buildTarget, project, video, awaitingRecord, message, failureStage, timings } = run;
    if (run.expired) return { mode: run.mode, id, resultId, commit, item, state, seconds, method, editor, buildTarget, failureStage, timings,
      message: [message, "诊断文件已按保留期限清理。"].filter(Boolean).join(" ") };
    const evidenceFiles = includeEvidence && (state === "ready" || state === "failed") && method
      ? (Object.keys(EVIDENCE_FILES) as PlaneUnityEvidenceFile[]).filter((kind) => this.evidenceFile(run, EVIDENCE_FILES[kind]))
      : [];
    return { mode: run.mode, id, resultId, commit, item, state, seconds, method, editor, buildTarget, project, video, awaitingRecord, message,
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
    const key = this.key(layout.root, layout.directory);
    // The first bot run may still be creating the registered checkout. Ordinary tasks can queue behind it.
    if (this.runs().some((run) => run.key === key && !run.executionSessionId &&
        (run.state === "queued" || run.state === "preparing") && this.canAdvance(run))) return;
    const checkout = join(this.root(), key, "worktree");
    // Only the approved order flow owns tree creation. A local task can use an existing tree.
    try { this.assertSharedCheckout(layout.root, checkout); }
    catch (error) {
      if (error instanceof UnityReviewFailure) throw conflict(error.message);
      throw error;
    }
    unityCwd(checkout, layout.directory);
  }

  enqueue(candidate: UnityCandidate, input: PlaneUnityReviewInput, automated?: true, expectedChecks?: number, mode?: PlaneUnityRun["mode"]): string {
    if (this.stopped) throw conflict("工作台正在关闭，请稍后重试。");
    this.requireRun(candidate);
    if (mode && (!candidate.executionSessionId || !automated)) throw conflict("普通任务的验证模式仅适用于本地执行会话。");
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
    if (automated && !method && mode !== "compile") throw new HostError("bad_request", "机器人验收须提供自动运行游戏的 Unity Editor 入口。");
    const key = this.key(layout.root, layout.directory);
    if (candidate.executionSessionId) this.assertTaskWorktree(candidate);
    const buildTarget = requestedTarget ?? (automated ? sourceUnityBuildTarget(join(layout.root, layout.directory)) : undefined);
    const old = this.runs().findLast((run) => same(candidate, run));
    const sameTest = !candidate.executionSessionId || (old?.mode ?? "visual") === (mode ?? "visual") && old?.method === method && old?.buildTarget === buildTarget && old?.seconds === seconds;
    if (old && (live(old) || old.state === "queued")) {
      if (!sameTest) throw conflict("本任务这版已有另一项 Unity 验收在排队或运行，请等它结束后再启动。");
      return old.id;
    }
    if (old?.state === "ready" && sameTest && (!automated || old.automated)) return old.id;
    const tree = commitTree(layout.root, candidate.commit);
    const id = randomUUID();
    const queuedAt = Date.now(), submittedAt = Date.parse(candidate.submittedAt ?? "");
    const freezeMs = old?.timings?.freezeMs ?? (Number.isFinite(submittedAt) ? Math.max(0, queuedAt - submittedAt) : undefined);
    this.save({ ...candidate, ...(tree ? { tree } : {}), unityDirectory: layout.directory, key, editor: realpathSync(editor), buildTarget, mode, method, seconds, id, state: "queued", queuedAt,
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
    const versionFile = [layout.directory, projectVersionFile].filter(Boolean).join("/");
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
    if (run.mode === "compile" || run.mode === "test") return { ...empty, complete: run.state === "ready", ...(diagnostics ? { diagnostics } : {}) };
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
    this.requirePlugin();
    const run = this.runs().find((row) => row.taskId === taskId && row.id === runId);
    if (!run || run.method || !live(run)) throw conflict("这版运行已结束或工单已换版，请刷新验收卡片。");
    await this.withRunWork(run, async () => {
      this.requireRun(run);
      if (!this.current(run)) throw conflict("这版运行已结束或工单已换版，请刷新验收卡片。");
      const dir = this.directory(run), marker = join(dir, "record");
      if (existsSync(marker)) return;
      const status = read<UnityProcessState>(join(dir, "status.json"));
      if (!status?.awaitingRecord || !pidAlive(status.editorPid)) throw conflict("请等共享验收 Editor 打开后再开始录制。");
      this.requireRun(run);
      writeFileSync(marker, "");
    });
  }

  private evidenceFile(run: Run, name: string): { path: string; size: number } | undefined {
    const path = join(this.directory(run), name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    return stat?.isFile() ? { path, size: stat.size } : undefined;
  }

  screenshots(taskId: string, runId: string): string[] {
    const run = this.runs().find((row) => row.taskId === taskId && row.id === runId && row.video && !row.expired);
    if (!run) return [];
    const dir = join(this.directory(run), "frames");
    try {
      if (!lstatSync(dir).isDirectory()) return [];
      const frames = readdirSync(dir, { withFileTypes: true }).filter((f) => f.isFile() && /^frame-\d{4,}\.png$/.test(f.name)).map((f) => f.name).sort();
      return [...new Set([frames[0], frames[Math.floor(frames.length / 2)], frames.at(-1)])].flatMap((name) => name ? [join(dir, name)] : []);
    } catch { return []; } // Retention may have already reclaimed the frames.
  }

  media(taskId: string, runId: string, kind: "video" | "log" | "capture" | PlaneUnityEvidenceFile): { path: string; size: number } {
    const run = this.runs().find((row) => row.taskId === taskId && row.id === runId);
    if (!run || kind === "video" && !run.video) throw new HostError("not_found", "找不到这版运行证据。");
    const file = this.evidenceFile(run, { video: "runtime.mp4", log: "editor.log", capture: "capture.log", ...EVIDENCE_FILES }[kind]);
    if (!file) throw new HostError("not_found", "运行证据未保存。");
    return file;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.waiters.forEach(listeners => listeners.forEach(done => done()));
    clearTimeout(this.timer);
    this.timer = undefined;
    // Hand off already launched runners through their persisted ownership records.
    await Promise.all(this.running.values());
  }

  resume(): void {
    if (this.timer || !this.available()) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.available()) return;
      const rows = this.runs().filter(pending);
      for (const key of new Set(rows.map((row) => row.key))) {
        if (this.running.has(key)) continue;
        const run = rows.find((row) => row.key === key && live(row)) ?? rows.find((row) => row.key === key && this.attached(row) && this.canAdvance(row));
        if (!run || !this.attached(run) || !this.canAdvance(run)) continue;
        const advance = this.withRunWork(run, () => this.advance(run))
          .catch((error: unknown) => { if (this.canAdvance(run)) console.warn("Unity review:", error); }).finally(() => this.running.delete(key));
        this.running.set(key, advance);
      }
      if (rows.some(row => this.attached(row))) this.resume();
    }, 750);
    this.timer.unref();
  }

  private async recipe(run: Run): Promise<UnityRecipe> {
    const reply = await callPlugin(this.store, "unity", "unity.planRun", () => {
      this.requireRun(run);
      if (!this.current(run)) throw conflict(run.executionSessionId ? "任务候选已换版或原执行会话已不可用，请核对当前提交后再排队。" : "工单已换版或已验收，请从最新交付重新排队。");
      return { mode: run.mode, method: sequenceTestName(run.method) ? "playmode" : run.method ? "editor" : "none",
        hasBuildTarget: !!run.buildTarget, automated: !!run.automated };
    });
    if (!reply.ok) throw conflict("Unity 验证模式与测试方法不匹配。");
    return reply.recipe;
  }

  private async launchSpec(run: Run, cwd: string, recipe: UnityRecipe): Promise<NonNullable<Run["recipe"]>> {
    const dir = this.directory(run);
    await mkdir(dir, { recursive: true });
    this.requireRun(run);
    const spec: UnityLaunch = { recipe, runId: run.id, mode: run.mode, cwd, editor: run.editor, buildTarget: run.buildTarget, method: run.method,
      seconds: run.seconds, commit: run.commit, automated: run.automated, expectedChecks: run.expectedChecks };
    const file = join(dir, "launch.json");
    await writeFile(file + ".tmp", JSON.stringify(spec));
    this.requireRun(run);
    await rename(file + ".tmp", file);
    return { kind: recipe.kind, waitForCompletion: recipe.waitForCompletion };
  }

  private async advance(run: Run): Promise<void> {
    if (!this.canAdvance(run)) return;
    const dir = this.directory(run);
    if (run.state === "queued" || run.state === "preparing") {
      const preparingAt = run.preparingAt ?? Date.now();
      const timings = { ...run.timings, ...(run.queuedAt !== undefined && { queueMs: preparingAt - run.queuedAt }) };
      let preparing = run.state === "preparing";
      try {
        if (!this.current(run)) throw conflict(run.executionSessionId ? "任务候选已换版或原执行会话已不可用，请核对当前提交后再排队。" : "工单已换版或已验收，请从最新交付重新排队。");
        const recipe = await this.recipe(run);
        if (!this.canAdvance(run)) return;
        if (!this.current(run)) throw conflict(run.executionSessionId ? "任务候选已换版或原执行会话已不可用，请核对当前提交后再排队。" : "工单已换版或已验收，请从最新交付重新排队。");
        if (run.state === "queued") this.save({ ...run, state: "preparing", preparingAt, timings });
        preparing = true;
        const cwd = await this.prepare(run);
        if (!this.canAdvance(run)) return;
        if (!this.current(run)) throw conflict(run.executionSessionId ? "准备期间任务候选已变化，请核对当前提交后再排队。" : "准备期间工单已换版，请从最新交付重新排队。");
        const issued = await this.launchSpec(run, cwd, recipe);
        if (!this.canAdvance(run)) return;
        if (!this.current(run)) throw conflict(run.executionSessionId ? "准备期间任务候选已变化，请核对当前提交后再排队。" : "准备期间工单已换版，请从最新交付重新排队。");
        const started = Date.now();
        this.save({ ...run, recipe: issued, project: cwd, state: "opening", preparingAt, started, launches: 1, timings: { ...timings, checkoutMs: started - preparingAt } });
        if (this.canAdvance(run)) this.startProcess(dir);
      } catch (error) {
        if (!this.canAdvance(run)) return;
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
      const recipe = run.recipe;
      if (recipe) {
        const verdict = await callPlugin(this.store, "unity", "unity.assessRun", () => {
          this.requireRun(run);
          const evidence = unityRunEvidence.safeParse(status.evidence);
          return { ...recipe, expectedChecks: run.expectedChecks, runnerFailed: status.state === "failed",
            evidence: evidence.success ? evidence.data : null };
        });
        if (!this.canAdvance(run)) return;
        if (!verdict.ready) {
          state = "failed";
          // Legacy and new runners retain their detailed error text when available.
          message ??= evidenceError[verdict.reason];
        }
      }
      if (state === "ready") {
        try {
          const { source, directory, checkout, cwd } = this.runTree(run);
          if (!run.project || relative(cwd, run.project)) throw conflict("录制使用的 Unity 工程目录与这版验收记录不匹配。");
          this.assertSharedCheckout(source, checkout);
          if (reviewRef(checkout) !== run.commit || reviewBranch(checkout)) throw conflict("录制期间共享验收树的提交已变化。");
          await this.cleanCheckout(run, checkout, cwd, join(directory, "environment-recovery", run.id));
          if (!this.canAdvance(run)) return;
          if (!this.current(run)) throw conflict(run.executionSessionId ? "录制期间任务候选已变化，视频保留为历史。" : "录制期间工单已换版，视频保留为历史。");
        } catch (error) {
          state = "failed";
          failureStage = error instanceof UnityReviewFailure ? error.stage : undefined;
          message = error instanceof Error ? error.message : "无法核对运行版本。";
        }
      }
      if (!this.canAdvance(run)) return;
      this.save({ ...run, state, message, failureStage, video: status.video, awaitingRecord: undefined,
        timings: { ...run.timings, ...status.timings, ...(run.started !== undefined && status.timings?.editorMs === undefined && { editorMs: Date.now() - run.started }) } });
      return;
    }
    if (status && ["opening", "recording", "playing"].includes(status.state) &&
        (status.state !== run.state || status.message !== run.message || status.video !== run.video || status.awaitingRecord !== run.awaitingRecord)) {
      this.save({ ...run, state: status.state, message: status.message, video: status.video, awaitingRecord: status.awaitingRecord });
    }
    if (pidAlive(owner?.pid) || pidAlive(status?.editorPid)) return;
    if (Date.now() - (run.started ?? 0) < 12_000) return;
    if (!this.canAdvance(run)) return;
    if (!existsSync(ownerFile) && !status && (run.launches ?? 0) < 2 && this.current(run)) {
      // The detached supervisor takes an exclusive on-disk claim before it opens Unity.
      let issued = run.recipe;
      // An earlier Host may have persisted the launch before it started a supervisor.
      if (!issued) {
        const recipe = await this.recipe(run);
        if (!this.canAdvance(run) || !this.current(run) || existsSync(ownerFile)) return;
        const { cwd } = this.runTree(run);
        issued = await this.launchSpec(run, cwd, recipe);
        if (!this.canAdvance(run) || !this.current(run) || existsSync(ownerFile)) return;
      }
      this.save({ ...run, recipe: issued, started: Date.now(), launches: (run.launches ?? 0) + 1 });
      if (this.canAdvance(run)) this.startProcess(dir);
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

  private assertSharedCheckout(source: string, checkout: string): void {
    const common = (dir: string) => realpathSync(reviewGit(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim());
    try {
      if (withinReviewPath(source, checkout) || withinReviewPath(checkout, source) ||
          relative(checkout, realpathSync(checkout)) || relative(checkout, reviewRoot(checkout)) ||
          relative(common(source), common(checkout)) || !lstatSync(join(checkout, ".git")).isFile() ||
          !reviewGit(source, ["worktree", "list", "--porcelain", "-z"]).split("\0").some((row) => row.startsWith("worktree ") && !relative(checkout, row.slice(9)))) throw new Error();
    } catch {
      throw new UnityReviewFailure("environment", "共享全量 Unity 验收树缺失，或与已登记的 Git 工作树不匹配。");
    }
  }

  private async cleanCheckout(run: Run, checkout: string, cwd: string, recovery: string, before?: string): Promise<void> {
    this.requireRun(run);
    const { commit } = run;
    lockEditor(cwd);
    try {
      const previous = reviewRef(checkout);
      if (!previous) throw new Error("验收树没有有效的 Git 提交。");
      await clearUnityCheckoutIndexFlags(checkout);
      this.requireRun(run);
      await git(checkout, ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "checkout", "--force", "--detach", "--no-recurse-submodules", commit], undefined, 180_000);
      this.requireRun(run);
      if (reviewGit(checkout, ["config", "--type=bool", "--get", "--default=false", "core.sparseCheckout"]).trim() === "true") {
        await git(checkout, ["-c", "core.hooksPath=/dev/null", "sparse-checkout", "disable"], undefined, 180_000);
        this.requireRun(run);
      }
      const from = previous === commit ? before : previous;
      if (from && commitTree(checkout, from)) await restoreCheckoutLineEndings(checkout, from, commit, join(recovery, "checkout-line-endings"));
      this.requireRun(run);
      lockEditor(cwd);
      // Keep the import cache. Local settings, logs and all other residue are recreated by the next run.
      const library = relative(checkout, join(cwd, "Library")).replaceAll("\\", "/");
      const exclude = `/${library.replace(/[\\*?\[\]]/g, "\\$&")}/`;
      await git(checkout, ["-c", "core.fsmonitor=false", "clean", "-qffdx", "-e", exclude], undefined, 180_000);
      verifyTree(checkout, library, commit);
    } catch (error) {
      if (error instanceof UnityReviewFailure) throw error;
      throw new UnityReviewFailure("environment", `共享验收树清理失败：${error instanceof Error ? error.message : "无法恢复冻结提交"}`);
    }
  }

  private async prepare(run: Run): Promise<string> {
    this.requireRun(run);
    const { source, directory, checkout, cwd, unityDirectory } = this.runTree(run);
    if (!withinReviewPath(source, run.path) || withinReviewPath(source, directory) || withinReviewPath(directory, source)) {
      throw conflict("共享验收数据目录须在原 Git 仓库之外。");
    }
    if (!run.executionSessionId && !lstatSync(checkout, { throwIfNoEntry: false })) {
      await mkdir(directory, { recursive: true });
      this.requireRun(run);
      if (relative(directory, realpathSync(directory))) throw conflict("共享验收路径不能指向其他目录。");
      await git(source, ["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", "--", checkout, run.commit], undefined, 180_000);
      this.requireRun(run);
    }
    this.assertSharedCheckout(source, checkout);
    if (!this.current(run)) throw conflict("候选已换版，已停止准备共享验收树。");
    // A restarted Host can find the new HEAD before checkout normalization was completed.
    const before = this.runs().findLast((row) => row.key === run.key && row.started && row.commit !== run.commit)?.commit;
    await this.cleanCheckout(run, checkout, cwd, join(directory, "environment-recovery", run.id), before);
    this.requireRun(run);
    unityCwd(checkout, unityDirectory);
    if (!existsSync(join(cwd, projectVersionFile))) throw conflict("待验收版本没有 Unity 项目设置。");
    if (run.base && (run.mode === "compile" || sequenceTestName(run.method))) verifyScriptGuids(checkout, unityDirectory, run.base, run.commit);
    return cwd;
  }
}
