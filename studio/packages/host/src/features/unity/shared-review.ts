import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import type { UnityAcceptanceMode, UnityAcceptanceSource, UnityControl, UnityRefsVolume } from "@amo-studio/protocol";
import { PLANE_UNITY_BUILD_TARGETS, type PlaneReviewEvidence, type PlaneUnityEvidenceFile, type PlaneUnityReview, type PlaneUnityReviewInput, type PlaneUnityRun } from "@amo-studio/protocol";
import { unityVisualFile } from "../../core/unity-test-plan.js";
import { HostError } from "../../core/shared.js";
import { callPlugin, pluginEnabled, withPluginWork } from "../../plugins/ports.js";
import { unityRunEvidence, type UnityRecipe } from "../../plugins/unity.js";
import type { Store } from "../../store/store.js";
import { git } from "../repository/git.js";
import { reviewBranch, reviewGit, reviewRef, reviewRoot, withinReviewPath } from "../repository/review-repository.js";

import { editorInstance, projectVersionFile } from "../unityproject/unity-project.js";
import { sourceUnityBuildTarget } from "./build-target.js";
import { inspectInitialImport, readUnityFailureDiagnostics, readUnityRunFile } from "./diagnostics.js";
import type { UnityCandidate, UnityFailureDiagnostics } from "../verification/order-contract.js";
import { archiveSequenceEditorOutput, clearUnityCheckoutIndexFlags, restoreCheckoutLineEndings, restoreMaterials, restoreTrackedEditorModifications } from "./generated.js";
import { resolveUnityLayout } from "../unityproject/unity-layout.js";
import { FixtureMetaError, verifyFixtureMetas } from "../unityproject/fixture-meta.js";
import { fixturePolicy } from "../unityproject/fixture-policy.js";
import type { UnityLaunch, UnityProcessState } from "./shared-process.js";
import { readUnityChecks } from "./shared-process.js";
import { batchTestName, runSequenceEditor, sequenceTestName, validateSequenceIndex } from "./shared-sequence.js";
import { configureStandby, configureUnity, pauseUnity, setAutoBaseline, standbyPreference, unityPaused, unityRoute, unitySettings } from "./acceptance-settings.js";
import { checkHydration, hydrateBaseline, latestBaselineSources, UnityBaselines } from "./auto-baseline.js";
import { reserveVolume } from "../../plugins/refs-volumes.js";
import { assignedVolume } from "../../plugins/refs-storage.js";
import { unityPlacement } from "../../store/review-layout.js";
import { checkUnityVolume, createUnityCheckout, prepareUnityVolume, unityProjectKey } from "./refs-storage.js";
import { BackgroundUnity } from "./background.js";
import type { WarmProgress } from "./resident-unity.js";
import { UnityStandby } from "./standby.js";
import { activeStandby, baselineRows, UnityRelocations, type MoveRequest } from "./relocation.js";
import { readBindings } from "../../store/review-checkouts.js";
import { checkLiveTree, incompatibleProjection, inspectEditorOutput, liveChanges, MaterialChanges, repinLiveTree, syncLiveTree, UnknownEditorOutput } from "./live-checkout.js";
import { archiveTeamOutput } from "./team-output.js";
import { legacyFolderMeta } from "./legacy-fixture-output.js";
import { editModeLayout, type ProjectionChange } from "./external-editmode.js";
import { intactScreenshots, regularEvidence, savedScreenshot, testScreenshotPaths, verifiedScreenshots } from "./screenshots.js";
import { inspectRun, runDetailFile } from "./run-detail.js";
import { editorRecorder } from "./editor-events.js";
import { eligibleChanges } from "./resident-transition.js";
import { isolateInterruptedLibrary } from "./library-recovery.js";
import { consoleView, runMessage, summaryView } from "./console-view.js";
import { UnitySelfCheck } from "./self-test.js";
import { offlinePrecheck, publishStableAssemblies } from "./offline-precheck.js";
import { compatibleSnapshotHead, isWorkingSnapshotValid, matchesWorkingSnapshot, type WorkingSnapshot } from "./working-snapshot.js";
import { WorkingSnapshotLeases } from "./working-snapshot-leases.js";
import { reclaimUnityStorage } from "./shared-retention.js";
import { batchIdentity, editorStamp, evidenceIntact, requestStamp, reuseIdentity, testPlan, UnityReuseCache, type EvidenceFile } from "./shared-reuse.js";
import { KitError, kitId, kitVersion, kitMatches, prepareKit, kitReceipt, type Kit } from "./acceptance-kit.js";
import { isUnityImage } from "./visual-review.js";
import { preflightFrozenTest } from "./frozen-test.js";
import { missingJsonReference, type DependencyContext } from "./standalone-dependencies.js";

import { REVIEW_RUNS_KEY as KEY, claimReviewCheckoutRoot, readReviewRuns, reviewCheckouts, reviewCheckoutRoot, reviewPathSegment, reviewProjectDirectory, UnityRecordError } from "../../store/review-checkouts.js";
const EVIDENCE_FILES = { nunit: "tests.xml", "frame-index": "frame-index.tsv", observations: "observations.tsv" } satisfies Record<PlaneUnityEvidenceFile, string>;
const conflict = (message: string) => new HostError("conflict", message);
const evidenceError = {
  runner: "Unity 运行进程未成功结束。",
  missing: "本轮 Unity 运行缺少验收所需的完整证据。",
  nunit: "本轮 tests.xml 未证实指定的 NUnit 用例全部通过。",
  log: "本轮没有可核对的 Editor 日志。",
  count: "本轮实测断言数量与候选交付固定的数量不一致。",
  assertions: "本轮 Editor 日志缺少完整且通过的逐项实测回执。",
  video: "未保存本轮截图或 GIF，请查看画面采集日志。",
  completion: "游戏运行未输出完成回执 AMO_UNITY_RUN_COMPLETE，请查看 Unity 日志。",
};
type Run = PlaneUnityRun & Omit<UnityCandidate, "base"> & { base?: string; tree?: string; unityDirectory?: string; key: string; queuedAt?: number; preparingAt?: number; waitingEditor?: number; started?: number; launches?: number; automated?: true; expectedChecks?: number; releasedAt?: string; recoveredFrom?: string; finishedAt?: number; expired?: true;
  sharing?: string; criteriaHash?: string; identity?: string; reusedEvidence?: EvidenceFile[]; kitDigest?: string;
  screeningAt?: number; screenedCommit?: string; packagingChecked?: true; waitingEditorAt?: number; dependencyCheck?: "checked" | "uncertain";
  requested?: UnityAcceptanceMode; routeRevision?: number; backgroundAt?: number; canceled?: boolean;
  snapshot?: WorkingSnapshot; checkNote?: string; noGraphics?: true; requestSource?: UnityAcceptanceSource; peakBytes?: number;
  resident?: boolean; instanceSince?: number; preparedPid?: number; importing?: true; warmupDirectory?: string;
  interrupted?: true; restoredTree?: string;
  refs?: UnityRefsVolume;
  requestedAt?: number; finalizingAt?: number; cleanupMs?: number;
  explicitRerun?: true;
  orderStamp?: string; orderCandidateId?: string;
  fixtureChecked?: string;
  invalidatedAt?: NonNullable<PlaneUnityRun["accounting"]>["invalidatedAt"];
  // Written before projecting any standalone files. Kept independently of the
  // queue state until recovery has confirmed the original or restored checkout.
  cleanup?: { from: string | null; retryAt?: number; liveSync?: true };
  recipe?: Pick<UnityRecipe, "kind" | "waitForCompletion"> };
export type UnityReviewRun = Run;

function sameSnapshotScope(row: Run, run: Run) {
  return !!(row.snapshot && run.snapshot && row.executionSessionId === run.executionSessionId && own(run, row) &&
    row.workspaceId === run.workspaceId && row.path === run.path && !relative(row.editor, run.editor) &&
    row.key === run.key && row.mode === run.mode && row.method === run.method && row.buildTarget === run.buildTarget &&
    row.noGraphics === run.noGraphics && row.unityTestSource === run.unityTestSource && row.criteriaHash === run.criteriaHash &&
    row.framework?.required === run.framework?.required && row.seconds === run.seconds && row.expectedChecks === run.expectedChecks &&
    batchIdentity(row.additionalTests) === batchIdentity(run.additionalTests) &&
    row.snapshot.worktree === run.snapshot.worktree && JSON.stringify(row.snapshot.changedPaths) === JSON.stringify(run.snapshot.changedPaths));
}

function accounting(run: Run, previous: Run[]): PlaneUnityRun["accounting"] {
  if (run.requestedAt === undefined || run.finishedAt === undefined || run.finishedAt < run.requestedAt) return;
  const earlier = run.recoveredFrom ? previous.findLast(row => row.id === run.recoveredFrom && same(run, row))
    : run.snapshot && run.started !== undefined ? previous.findLast(row => sameSnapshotScope(row, run)) : undefined;
  return {
    elapsedMs: run.finishedAt - run.requestedAt,
    ...(run.finalizingAt !== undefined && { finalizeMs: Math.max(0, run.finishedAt - run.finalizingAt) }),
    ...(run.cleanupMs !== undefined && { cleanupMs: run.cleanupMs }),
    ...(run.invalidatedAt && !run.canceled && { invalidatedAt: run.invalidatedAt }),
    ...(earlier?.accounting && (run.recoveredFrom || earlier.accounting.invalidatedAt) && { retryOf: earlier.id, previousElapsedMs: earlier.accounting.elapsedMs }),
  };
}

export function invalidatedMessage(run: Run, head: string | null) {
  const snapshot = run.snapshot;
  const frozen = snapshot ? "原快照 " + run.commit.slice(0, 12) + "，基线 " + snapshot.head.slice(0, 12) : "原候选 " + run.commit.slice(0, 12);
  const current = head && head !== (snapshot?.head ?? run.commit) ? "，当前 HEAD " + head.slice(0, 12) : "";
  const passed = run.report?.nunit === "passed" ? "本轮 NUnit 已通过，仅作为历史记录，未确认当前版本通过。" : "";
  return [run.message, frozen + current + "。" + passed].filter(Boolean).join("\n");
}
function processReport(run: Run, status: UnityProcessState) {
  const report = status.report;
  if (!report) return run.report;
  // The Pipeline can disconnect while preparing the framework after a successful transition.
  const replaced = run.preparedPid && report.execution && (report.execution !== "reused" || run.preparedPid !== report.pid);
  const reuseReason = replaced ? `准备完成后，进程 ${run.preparedPid} 未能接手本轮测试。` : run.report?.reuseReason;
  return reuseReason ? { ...report, reuseReason } : report;
}
const live = (run: Run) => ["preparing", "opening", "recording", "playing"].includes(run.state);
export const needsBackground = (run: Run) => run.state === "queued" && run.requested === "foreground" && run.backgroundAt === undefined;
const admission = (run: Run) => run.queuedAt ?? 0;
function checkoutPosition(current: Run, runs: Run[]) {
  if (current.state !== "queued" || current.screeningAt !== undefined || needsBackground(current)) return;
  return runs.filter(row => row.state === "queued" && row.screeningAt === undefined && !needsBackground(row))
    .sort((a, b) => admission(a) - admission(b)).findIndex(row => row.id === current.id) + 1 || undefined;
}
const pending = (run: Run) => live(run) || run.state === "queued";
const restoring = (run: Run) => !!run.cleanup && !pending(run);
const holdsCheckout = (run: Run) => pending(run) || !!run.cleanup;
function verifiedOrderTest(run: Run) {
  return !!run.orderTestAssembly && run.mode === "editmode" && !run.executionSessionId && !run.snapshot &&
    !run.expired && !run.canceled && !run.invalidatedAt && !run.reusedFrom && run.requestSource === "team" && run.report?.nunit === "passed" &&
    run.report.environment !== "failed" &&
    run.report.nunitCount === 1 && run.report.assertions?.state === "passed" && run.report.assertions.total === run.expectedChecks &&
    run.report.assertions.passed === run.expectedChecks && (run.logicOnly || run.report.visual === "passed" && !!run.image);
}

function unavailableOrderProof(run: Run): Run {
  const message = "无法核对本轮独立测试的 Editor 或原始证据。请保留冻结候选，确认环境后重试本版。";
  return { ...run, state: "failed", failureStage: "environment", message, report: { ...run.report, environment: "failed", reason: message } };
}

const teamTest = (run: Run) => !run.executionSessionId && !run.snapshot && run.requestSource === "team" &&
  (run.mode === "compile" || run.mode === "editmode" || !!run.method?.startsWith("UnityTests.PlayMode."));

// failureStage routes the next action. A confirmed test failure still needs rework if
// the subsequent checkout check also fails. Never infer a failed test from missing results.
export function recordTeamRecoveryFailure(run: Run, error: unknown) {
  const detail = error instanceof Error ? error.message : "无法确认验收树状态。";
  const report = run.report ??= {};
  const testFailed = !run.failureStage && !run.canceled && !run.invalidatedAt &&
    (report.nunit === "failed" || report.nunit === "passed" && report.assertions?.state === "failed");
  if (!testFailed) run.failureStage = "environment";
  report.environment = "failed";
  report.reason = detail;
  run.state = "failed";
  if (!run.message?.includes(detail)) run.message = [run.message, "验收环境恢复失败，已保留现场。" + detail].filter(Boolean).join("\n");
}

function scriptCompile(run: Run) {
  const snapshot = run.snapshot;
  if (run.mode !== "compile" || !run.automated || run.method || run.noGraphics || !snapshot || snapshot.testSource ||
      snapshot.commit !== run.commit || snapshot.directory !== (run.unityDirectory ?? "")) return false;
  const prefix = snapshot.directory ? snapshot.directory + "/" : "";
  const names = snapshot.changedPaths;
  return Array.isArray(names) && names.every(p => typeof p === "string" && p.startsWith(prefix + "Assets/") && p.endsWith(".cs")) &&
    eligibleChanges(names.map(p => p.slice(prefix.length)));
}

function projectedTest(run: Run, remove: boolean): ProjectionChange | undefined {
  const source = run.snapshot?.testSource;
  if (!source || run.mode !== "editmode" || run.snapshot?.commit !== run.commit || run.screenedCommit !== run.commit ||
      run.unityTestSource !== source.projectedFile || run.snapshot.directory !== (run.unityDirectory ?? "")) return;
  const layout = editModeLayout(run.snapshot.directory, source.file);
  if (layout.projectedFile !== source.projectedFile || layout.assembly !== source.assembly) return;
  return { ...editModeLayout("", source.file), remove };
}

// A rejected timeline never supplies a screenshot or a passing verdict. Only this precise
// runner outcome can use the same checkout/ownership checks as a clean assertion failure.
export function rejectedFrameClock(run: Pick<Run, "recipe" | "expectedChecks">, status: UnityProcessState) {
  const report = status.report;
  if (run.recipe?.kind !== "sequence" || status.state !== "failed" || status.failureStage || status.visualFailure !== "sampling" ||
      !report?.pid || (report.execution !== "resident" && report.execution !== "reused") || report.released ||
      report.visual !== "failed" || report.environment !== "passed" || report.nunit !== "passed" ||
      report.assertions?.state !== "passed" || status.image || status.video || status.visualAudit) return false;
  const evidence = unityRunEvidence.safeParse(status.evidence);
  if (!evidence.success || !evidence.data.nunitPassed || evidence.data.image || evidence.data.video) return false;
  const checks = evidence.data.assertions;
  return !!checks?.complete && checks.passed && checks.count > 0 && checks.count === report.assertions.passed &&
    checks.count === report.assertions.total && (run.expectedChecks === undefined || checks.count === run.expectedChecks) &&
    (!report.assertions.samples || report.assertions.samples.total === report.assertions.samples.matched);
}

// The runner saw every original CHECK before applying the length limit. Its bounded error
// message and the surviving subset of checks cannot establish that on their own.
export function rejectedOversizeChecks(run: Pick<Run, "recipe" | "expectedChecks">, status: UnityProcessState) {
  const report = status.report, count = run.expectedChecks;
  if (run.recipe?.kind !== "sequence" || !count || status.onlyOversizeChecks !== true || status.state !== "failed" ||
      status.failureStage || status.visualFailure || status.image || status.video || status.visualAudit ||
      !report?.pid || (report.execution !== "resident" && report.execution !== "reused") || report.released ||
      report.environment !== "passed" || report.nunit !== "passed" || report.visual || report.visualIssue ||
      report.assertions?.state !== "unverified" || report.assertions.total !== count ||
      report.assertions.samples && report.assertions.samples.matched !== report.assertions.samples.total) return false;
  const evidence = unityRunEvidence.safeParse(status.evidence);
  if (!evidence.success || !evidence.data.nunitPassed || evidence.data.image || evidence.data.video) return false;
  const checks = evidence.data.assertions;
  return !!checks && !checks.complete && checks.count < count && checks.count === report.assertions.passed;
}

function hasImportCache(cwd: string) {
  const db = lstatSync(join(cwd, "Library", "ArtifactDB"), { throwIfNoEntry: false });
  return !!db?.isFile() && db.size > 0;
}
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

class EditorBusy extends UnityReviewFailure {
  constructor(readonly pid: number) { super("environment", "共享验收树仍有 Editor 或锁文件，等待该 Editor 退出后自动继续。"); }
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
  const pid = editorInstance(cwd);
  if (pid === null) throw new UnityReviewFailure("environment", "无法核实共享验收树的 Library/EditorInstance.json，已保留现场。请核对 Editor 状态后重试。");
  if (pid !== undefined) throw new EditorBusy(pid);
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
  readonly snapshots = new WorkingSnapshotLeases(() => this.store);
  private timer?: ReturnType<typeof setTimeout>;
  private readonly running = new Map<string, Promise<void>>();
  private readonly screenings = new Map<string, Promise<void>>();
  private readonly reuseCache = new UnityReuseCache();
  private readonly startedEditors = new Map<string, string>();
  private readonly completedRequests = new Map<string, string>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private stopped = false;
  private draining = false;
  private restartFence = false;
  private readonly recordEditor = editorRecorder(() => this.store);
  private baselines = new UnityBaselines(() => this.store);
  private maintaining?: string;
  private readonly relocations = new UnityRelocations(() => this.store);
  private moving?: { key: string; abort: AbortController };
  private readonly background = new BackgroundUnity(() => {
    if (this.available()) pauseUnity(this.store, true);
  }, this.recordEditor, () => { if (this.available() && this.schedule()?.settings.autoBaseline) this.dispatch(); });
  private blockedUntil = 0;
  private readonly selfCheck = new UnitySelfCheck(() => this.store, this.background, () => this.dispatch());
  private readonly standby = new UnityStandby(this.background, () => this.dispatch(), (row, signal) => this.warmStandby(row, signal));
  private releasing = false;
  constructor(private readonly getStore: () => Store, private readonly current: (run: Run) => boolean, private readonly changed: (jobId: string) => void,
    private readonly enabled: (run: UnityCandidate | Run) => boolean, private readonly startProcess?: (dir: string) => void,
    private readonly attached: (run: Run) => boolean = () => true, private readonly progress?: (id: string) => void,
    private readonly shareable: (run: Run) => boolean = run => !!run.executionSessionId) {}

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
  private requireTree(run: Run) {
    this.requireRun(run);
    if (run.refs) checkUnityVolume(reviewProjectDirectory(this.root(), run.key, run.refs), run.refs);
  }
  private withRunWork<T>(run: Run, work: () => Promise<T>) {
    return withPluginWork(this.store, "unity", async () => {
      const release = run.refs ? reserveVolume(run.refs.drive) : undefined;
      try { return await (run.executionSessionId ? work() : withPluginWork(this.store, "orders", work)); }
      finally { release?.(); }
    });
  }

  private root() { return reviewCheckoutRoot(this.store); }
  private placement(root: string, directory: string) {
    const rows = this.runs();
    return unityPlacement(join(root, directory), this.root(), rows, () => assignedVolume(this.store, "acceptance"), readBindings(this.store, rows));
  }
  private key(root: string, directory: string) { return this.placement(root, directory).key; }
  private targets(rows: Run[]) {
    // A storage provider can stop while an existing project and its Editor are still usable.
    return activeStandby(rows, this.root(), readBindings(this.store, rows));
  }
  private baselineRows(rows: Run[]) {
    return baselineRows(rows, readBindings(this.store, rows), this.root());
  }
  private runs(): Run[] {
    const runs = readReviewRuns<Run>(this.store), ids = new Set<string>();
    for (const row of runs) {
      if (!reviewPathSegment(row.key) || !reviewPathSegment(row.id) || ids.has(row.id) ||
          !pending(row) && row.state !== "ready" && row.state !== "failed") throw new UnityRecordError();
      if (row.refs !== undefined) reviewProjectDirectory("", row.key, row.refs);
      ids.add(row.id);
    }
    return runs;
  }
  private records() {
    const rows = this.runs();
    readBindings(this.store, rows);
    return { rows, root: this.root(), settings: unitySettings(this.store), standby: standbyPreference(this.store) };
  }
  // A damaged plugin registry cannot prevent unrelated Host workflows from starting.
  // Only unattended callers can defer. User actions must see the conflict before any write.
  private schedule() {
    try { return this.records(); }
    catch (error) {
      if (!(error instanceof UnityRecordError)) throw error;
      return undefined;
    }
  }
  // A saved order from a distribution without its provider is protected on disk, but is not
  // running in this Host. Don't let it occupy an unrelated project's single execution slot.
  private admitted(row: Run) {
    return this.background.activeRunId === row.id || this.attached(row) && this.canAdvance(row);
  }
  private visibleRuns(rows = this.runs()) { return rows.filter(row => !pending(row) || this.admitted(row)); }
  snapshotFor(candidate: UnityCandidate, id: string) {
    const row = this.runs().find(run => run.id === id && own(candidate, run));
    if (!row?.snapshot) return;
    if (row.executionSessionId !== candidate.executionSessionId || row.path !== candidate.path || row.workspaceId !== candidate.workspaceId)
      throw conflict("个人快照仅可由原执行会话核对。");
    return row.snapshot;
  }
  private checkInput(run: Run) {
    return { root: reviewRoot(run.path), directory: run.unityDirectory ?? "", commit: run.commit, base: run.base ?? run.commit,
      editor: run.editor, buildTarget: run.buildTarget, cacheRoot: join(this.root(), run.key),
      checkout: join(reviewProjectDirectory(this.root(), run.key, run.refs), "worktree") };
  }
  private standaloneDependencies(context: DependencyContext) {
    const snapshot = context.snapshot;
    if (!snapshot?.testSource) return;
    return { source: snapshot.testSource, head: snapshot.head, missingJson: () => missingJsonReference(this.runs(), context) };
  }
  async precheck(candidate: UnityCandidate & { snapshot?: WorkingSnapshot }, { buildTarget, method, mode, additionalTests }: Pick<Run, "buildTarget" | "method" | "mode" | "additionalTests">) {
    this.requireRun(candidate);
    const layout = resolveUnityLayout(candidate.path, candidate.base, candidate.commit);
    if (!layout) throw conflict("当前冻结版本没有 Unity 工程。");
    let editor: string | undefined;
    try { editor = this.botEditor(candidate); } catch { /* File checks can run without an Editor installation. */ }
    const root = this.root();
    const target = buildTarget ?? sourceUnityBuildTarget(join(layout.root, layout.directory)), key = this.key(layout.root, layout.directory);
    const result = await offlinePrecheck({ root: layout.root, directory: layout.directory, commit: candidate.commit, base: candidate.base, editor,
      buildTarget: target, cacheRoot: join(root, key) });
    if (!method && !candidate.unityTestSource) {
      if (!mode || mode === "compile") return result;
      const message = "未指定主用例，本次只检查文件，未核对测试入口。";
      return { ...result, sourcePreflight: "undeclared", status: result.status === "failed" ? "failed" : "inconclusive",
        diagnostics: [message, ...result.diagnostics], message: message + " " + result.message };
    }
    const test = batchTestName(method, mode);
    if (!test) throw new HostError("bad_request", "核对测试入口需要完整的 EditMode 或 PlayMode 测试方法。");
    try {
      const warning = await preflightFrozenTest(layout.root, candidate.commit, layout.directory, test, candidate.unityTestSource, false, additionalTests,
        this.standaloneDependencies({ ...candidate, key, buildTarget: target, editor }));
      if (warning) return { ...result, status: result.status === "failed" ? "failed" : "inconclusive", sourcePreflight: "checked",
        method: test, additionalTests, diagnostics: [warning, ...result.diagnostics], message: warning + " " + result.message };
      if (candidate.unityTestSource) return { ...result, sourcePreflight: "checked", method: test, additionalTests, message: result.message + " 已在冻结源码核对方法声明，未启动 Unity。" };
    } catch (e) {
      const message = e instanceof Error ? e.message.slice(0, 900) : "无法核实冻结版本的测试源码。";
      const status = e instanceof KitError && result.status !== "failed" ? "inconclusive" : "failed";
      return { ...result, sourcePreflight: "unverified", method: test, status, diagnostics: [message, ...result.diagnostics],
        message: message + " " + result.message };
    }
    const message = "未声明对应的测试源码，无法离线核实方法。请提供 editModeFile 或 playModeFile。";
    return { ...result, sourcePreflight: "undeclared", method: test, status: result.status === "failed" ? "failed" : "inconclusive",
      diagnostics: [message, ...result.diagnostics], message: message + " " + result.message };
  }
  summary() {
    const data = this.schedule();
    if (!data) return { ...summaryView([], this.background, true, false), state: "error" as const, stage: "验收数据异常，已暂停" };
    const summary = this.selfCheck.decorate(this.standby.decorate(summaryView(this.visibleRuns(data.rows), this.background, unityPaused(this.store), this.releasing)));
    if (this.moving) return { ...summary, state: "busy" as const, stage: "正在处理验收工程" };
    return this.draining ? { ...summary, stoppingPlugin: true as const, state: "stopping" as const, stage: "插件停用中" } : summary;
  }
  consoleState(taskId?: string) {
    const { root, rows, settings, standby } = this.records();
    const visible = this.visibleRuns(rows);
    const view = consoleView(taskId ? visible.filter(run => run.taskId === taskId) : visible, this.background, settings, unityPaused(this.store), this.releasing, run => this.directory(run, root));
    if (this.draining) { view.stoppingPlugin = true; view.state = "stopping"; view.stage = "插件停用中"; }
    if (taskId) return view;
    if (settings.refs && settings.autoBaseline) view.baselines = this.baselines.status(this.baselineRows(rows), settings.refs.id);
    view.relocations = this.relocations.view(rows, this.moveBlock(rows));
    if (this.moving) {
      view.state = "busy";
      view.stage = view.relocations.find(row => row.phase)?.phase ?? "正在处理验收工程";
    }
    view.standby = this.standby.view(standby, this.targets(rows));
    if (view.instance && !view.current && view.standby.phase === "ready") view.instance.idleSince ??= view.standby.readySince;
    return this.selfCheck.decorate(this.standby.decorate(view));
  }
  private completedRun(taskId: string, runId: string) {
    this.requirePlugin();
    const run = this.runs().find(row => row.taskId === taskId && row.id === runId && !pending(row) && !row.expired && row.started);
    if (!run || run.reusedFrom && !evidenceIntact(this.directory(run), run.reusedEvidence))
      throw new HostError("not_found", "找不到该任务的本轮验收证据。");
    if (!run.executionSessionId && run.requestSource !== "personal") this.requireRun(run);
    return run;
  }
  details(taskId: string, runId: string) {
    const run = this.completedRun(taskId, runId);
    return inspectRun(this.directory(run), run);
  }
  detailFile(taskId: string, runId: string, kind: string) {
    const run = this.completedRun(taskId, runId);
    const file = runDetailFile(this.directory(run), run, kind);
    if (!file) throw new HostError("not_found", "该证据文件不可用。");
    return file;
  }
  private moveBlock(rows: Run[]) {
    if (this.moving) return "正在处理验收工程，请等待操作完成。";
    if (this.stopped || this.draining || this.restartFence) return "工作台或验收插件正在关闭。";
    if (this.releasing || this.selfCheck.busy || this.running.size || this.screenings.size || this.standby.busy ||
        this.background.busy || rows.some(row => pending(row) || row.cleanup)) return "请等待验收队列、常驻预热或恢复工作完成。";
  }
  private move(input: MoveRequest, rows: Run[]) {
    const blocked = this.moveBlock(rows);
    if (blocked) throw conflict(blocked);
    const plan = this.relocations.plan(input, rows, () => this.available() && !this.draining && !this.restartFence);
    const { run } = plan;
    this.requireTree(run);
    const abort = new AbortController();
    this.moving = { key: run.key, abort };
    plan.start();
    // Reserve synchronously, before the first await. A restart before the SQLite commit always selects the old checkout.
    const task = Promise.resolve().then(() => this.withRunWork(run, async () => {
      await this.standby.suspend();
      await this.background.release("manual");
      const wait = await this.background.reserveCleanup();
      if (wait) throw conflict(wait);
      try {
        await plan.execute(async (target, progress) => {
          const wait = await this.background.reserve();
          if (wait) throw conflict(wait);
          try {
            await this.warmStandby(target, abort.signal, progress);
          } finally {
            await this.background.release("standby");
          }
          const warning = await this.background.reserveCleanup();
          if (warning) throw conflict(warning);
        });
      } finally { this.background.idle(); }
    })).catch(plan.fail).finally(() => {
      this.moving = undefined;
      this.running.delete(run.key);
      if (this.available()) { this.standby.resume(); this.dispatch(); }
    });
    this.running.set(run.key, task);
  }
  async control(input: UnityControl) {
    this.requirePlugin();
    if (this.moving) throw conflict("正在处理验收工程，请等待操作完成。");
    if (this.draining && !["cancel", "stop", "release"].includes(input.action)) throw conflict("Unity 验收正在停用，仅可取消或结束已有运行。");
    const { rows, standby } = this.records();
    if (input.action === "relocate" || input.action === "remove-backup") return this.move(input, rows);
    if (input.action === "auto-baseline" || input.action === "rebuild-baseline") {
      if (this.restartFence) throw conflict("工作台正在关闭，请稍后重试。");
      const settings = unitySettings(this.store);
      if (input.action === "auto-baseline") {
        setAutoBaseline(this.store, input.revision, input.enabled, input.volume);
        if (input.enabled !== !!settings.autoBaseline) this.baselines = new UnityBaselines(() => this.store);
      } else {
        if (!settings.refs || settings.refs.id !== input.volume || !settings.autoBaseline || settings.revision !== input.revision) throw conflict("存储设置已变化，请刷新后重试。");
        if (this.maintaining || !latestBaselineSources(this.baselineRows(rows), settings.refs.id).some(row => row.key === input.key))
          throw conflict("请等待快照完成，或先用干净提交通过一次后台验收。");
        this.baselines.retry(input.key);
      }
      this.dispatch();
      return;
    }
    if (input.action === "standby" || input.action === "retry-standby") {
      if (this.restartFence) throw conflict("工作台正在关闭，请稍后重试。");
      const next = configureStandby(this.store, input, this.targets(rows).map(row => row.key));
      if (next.revision !== standby.revision || input.action === "retry-standby") {
        this.standby.reset(standby.enabled && !next.enabled);
        this.dispatch();
      }
      return;
    }
    if (input.action === "self-test" || input.action === "clean-self-test") {
      if (this.restartFence || this.running.size || this.screenings.size || this.standby.busy || this.background.busy || this.background.pid && !this.standby.ready ||
          this.visibleRuns(rows).some(pending)) throw conflict("已有验收申请或后台实例，请先完成验收并释放内存。");
      // Verify the previous self-test id and reserve its queue slot before releasing the idle owner.
      const yieldStandby = this.standby.ready ? () => this.standby.yieldToSelfTest() : undefined;
      if (input.action === "clean-self-test") return this.selfCheck.clean(input.id, yieldStandby);
      return this.selfCheck.start(input.scenario, input.previousId, yieldStandby);
    }
    if (this.selfCheck.busy && input.action === "stop") return this.selfCheck.stopRun(input.runId);
    if (input.action === "configure") {
      const settings = configureUnity(this.store, input);
      if (!this.selfCheck.busy && settings.personal === "foreground" && settings.team === "foreground" && !this.visibleRuns().some(row => pending(row) && !needsBackground(row))) {
        this.standby.reset(false, "两种验收方式均已改为前台。");
        if (!this.maintaining) await this.background.release("manual");
      }
    } else if ("runId" in input) {
      const run = rows.find(row => row.id === input.runId);
      if (!run || !pending(run) || run.canceled) throw conflict("这次验收已结束或已取消，请刷新。");
      if (input.action === "background") {
        if (!needsBackground(run)) throw conflict("本轮已选定执行方式。");
        this.requireRun(run);
        if (!this.attached(run) || !this.current(run)) throw conflict("任务、候选或权限已经变化，请重新申请。");
        const at = Date.now();
        this.save({ ...run, backgroundAt: at, queuedAt: at, screeningAt: run.automated ? at : undefined, message: "本次已改用后台验收。" });
      } else {
        this.requireRun(run);
        const active = live(run);
        if ((input.action === "stop") !== active) throw conflict("验收状态已经变化，请刷新后重新选择操作。");
        if (active) {
          pauseUnity(this.store, true);
          this.releasing = true;
          this.background.cancel(run.id);
        }
        this.save({ ...run, canceled: true, ...(!active && { state: "failed" as const, failureStage: "environment" as const }),
          message: active ? "正在停止本轮，已暂停接单。" : "已取消排队。" });
      }
    } else {
      if (input.action === "release" && input.expected) {
        // A delayed confirmation must never bind to a replacement Editor or the following task.
        // PID and timestamps only compare identity; they never select a process to terminate.
        const current = this.consoleState();
        const { runId, pid, startedAt } = input.expected;
        if (current.current?.id !== runId || current.pid !== pid || current.editorStartedAt !== startedAt)
          throw conflict("后台 Unity 的运行或实例已变化，未暂停或退出。请核对当前状态后重试。");
      }
      pauseUnity(this.store, input.action !== "resume");
      if (this.selfCheck.busy) {
        if (input.action === "release") this.selfCheck.finish();
        if (input.action === "resume") this.selfCheck.resume();
        return;
      }
      if (input.action === "resume") { this.blockedUntil = 0; this.releasing = false; }
      if (input.action === "release") {
        this.standby.reset(false, "已按要求释放后台实例并暂停接单。");
        this.releasing = true;
        if (this.maintaining) this.releasing = false;
        else if (!this.visibleRuns().some(live)) {
          try { await this.background.release("manual"); } finally { this.releasing = false; }
        }
      }
    }
    if (input.action === "resume") this.resume();
    else this.dispatch();
  }
  beginDrain() {
    this.draining = true;
    this.moving?.abort.abort();
    this.waiters.forEach(listeners => listeners.forEach(done => done()));
    if (this.selfCheck.busy) this.selfCheck.finish();
    this.standby.reset();
    // A retry from plugin management must not wait for a previous background backoff.
    // Only override this scheduling snapshot. The durable cleanup marker stays until restoration succeeds.
    const data = this.records();
    for (const row of data.rows) if (row.cleanup?.retryAt) row.cleanup.retryAt = 0;
    this.dispatch(data);
  }
  endDrain() { this.draining = false; }

  async releaseBackground() {
    if (this.moving) await this.running.get(this.moving.key);
    await this.standby.suspend();
    if (this.maintaining) await this.running.get(this.maintaining);
    await Promise.all([this.background.release("shutdown"), this.snapshots.drain()]);
  }
  // Wait on the existing scheduler's save, without polling Git or opening a second runner.
  async waitForRun(candidate: UnityCandidate, runId: string) {
    this.requirePlugin();
    const run = this.runs().findLast(row => same(candidate, row));
    if (run?.recoveredFrom === runId && run.executionSessionId === candidate.executionSessionId) runId = run.id;
    if (!run || run.id !== runId) throw conflict("运行编号与本任务当前候选不一致，请重新查询 status。");
    if (this.draining || !pending(run) || needsBackground(run) || run.state === "queued" && unityPaused(this.store)) return;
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
  private sameEditor(run: Run) {
    const original = this.startedEditors.get(run.id);
    return !!original && original === editorStamp(run.editor);
  }
  private save(run: Run, followup?: Run): void {
    if (!this.canAdvance(run)) return;
    const runs = this.runs(), i = runs.findIndex((row) => row.id === run.id);
    const prior = runs[i];
    if (prior?.canceled && !(restoring(prior) && run.canceled && run.state === "failed")) {
      if (!pending(prior)) return;
      if (pending(run) && run.state !== "queued") return;
      run = { ...run, state: "failed", failureStage: "environment", canceled: true, message: "本轮验收已取消，未计为通过。" };
      followup = undefined;
    }
    // Seal the original files once. A recovered status.json cannot attest which Editor started the run.
    if (run.state === "ready" && run.orderTestAssembly) {
      const stamp = prior?.state === "ready" ? prior.orderStamp : this.sameEditor(run) ? requestStamp(run, this.directory(run), true) : undefined;
      run = stamp && verifiedOrderTest(run) ? { ...run, orderStamp: stamp } : unavailableOrderProof(run);
    }
    if (run.state === "failed" || run.state === "ready") {
      if (run.invalidatedAt && !run.finishedAt && !run.canceled && run.executionSessionId) {
        const cwd = run.snapshot?.worktree ?? this.store.getSession(run.executionSessionId)?.cwd ?? run.path;
        run.message = invalidatedMessage(run, reviewRef(cwd));
        if (run.report) run.report.reason = run.message;
      }
      run = { ...run, finishedAt: run.finishedAt ?? Date.now() };
      run.accounting ??= accounting(run, i >= 0 ? runs.slice(0, i) : runs);
    }
    if (i >= 0 && live(runs[i]!) && run.state === "ready") run = { ...run, releasedAt: new Date().toISOString() };
    if (run.state === "ready" && this.sameEditor(run)) {
      if (!run.executionSessionId && !run.orderTestAssembly && run.resultId.startsWith("candidate-")) run.orderStamp = requestStamp(run, this.directory(run), true);
      const stamp = requestStamp(run, this.directory(run));
      if (stamp) this.completedRequests.set(run.id, stamp);
      if (this.completedRequests.size > 256) this.completedRequests.delete(this.completedRequests.keys().next().value!);
    }
    if (!pending(run)) this.startedEditors.delete(run.id);
    if (i < 0) runs.push(run); else runs[i] = run;
    if (followup) runs.push(followup);
    this.store.setKv(KEY, JSON.stringify(runs));
    if (!holdsCheckout(run) && run.snapshot && !runs.some(row => holdsCheckout(row) && row.snapshot?.snapshotId === run.snapshot?.snapshotId))
      void this.snapshots.release(run.snapshot);
    if (!pending(run)) this.waiters.get(run.id)?.forEach(done => done());
    // Updating queue positions must not run the full worktree preflight for every waiter.
    const notified = new Set<string>();
    if (!run.executionSessionId && !pending(run) && !followup && this.attached(run) && this.canAdvance(run)) {
      notified.add(run.jobId);
      // A stale pre-lead candidate still has a child waiting for a disposition.
      try { if (run.resultId.startsWith("candidate-") || this.current(run)) this.changed(run.jobId); }
      catch (error) { console.warn("Unity review notification:", error); }
    }
    if (!this.progress) return;
    for (const row of runs) {
      if (row.executionSessionId || row.key !== run.key || !pending(row) || notified.has(row.jobId)) continue;
      try {
        if (!this.attached(row) || !this.canAdvance(row)) continue;
        notified.add(row.jobId);
        this.progress(row.jobId);
      }
      catch (error) { console.warn("Unity review notification:", error); }
    }
  }

  worktreeCheckouts() {
    return reviewCheckouts(this.store, key => this.worktreeBusy(key));
  }

  private worktreeBusy(key: string): boolean {
    if (this.moving) return true;
    // Between migration and the first business run, the target has no history row of its own.
    if (this.background.pid && this.targets(this.runs()).some(row => row.key === key && this.background.owns(row.project))) return true;
    const accepting = !this.draining && this.available();
    return this.running.has(key) || this.standby.key === key || this.runs().some((run) => run.key === key &&
      (live(run) || run.cleanup || accepting && pending(run) || this.background.owns(run.project)));
  }

  pluginBusy(): boolean {
    if (this.draining) {
      if (this.selfCheck.busy || this.running.size || this.screenings.size || this.standby.busy || this.background.busy) return true;
      // A frozen queue is durable. Cleanup and actual launches, including crash recovery, must finish first.
      const rows = this.runs().filter(row => this.attached(row) && this.enabled(row));
      const blocked = rows.find(row => row.cleanup?.retryAt);
      if (blocked) throw conflict(blocked.message || "隔离工程等待恢复，请核对原卷和工作树后重试。");
      return rows.some(row => live(row) || !!row.cleanup);
    }
    // Keep inaccessible orders on disk. Only an actual owner can act on them or prevent an unload.
    return this.selfCheck.busy || !!this.running.size || this.background.busy || this.store.db.isOpen &&
      !!this.schedule()?.rows.some(row => pending(row) && this.attached(row) && this.enabled(row));
  }

  hasActiveWork(): boolean {
    if (this.selfCheck.busy || this.running.size || this.screenings.size || this.background.busy) return true;
    if (!this.available()) return false;
    // A capacity or lease retry has gaps between probes, sometimes longer than the desktop
    // idle timer. Only a runnable request holds the Host open during these gaps.
    const paused = this.draining || unityPaused(this.store);
    return !!this.schedule()?.rows.some(row => pending(row) && this.admitted(row) && (live(row) || !paused && !needsBackground(row)));
  }

  hasPendingOrders() {
    return this.store.db.isOpen && !!this.schedule()?.rows.some(row => !row.executionSessionId && pending(row) && this.admitted(row));
  }

  // Queued work is durable. In-process execution is not transferable to a different Runtime.
  // Close the admission gap between a successful shutdown response and actual disposal.
  fenceRestart(hold: boolean): boolean {
    if (hold && (this.selfCheck.busy || this.running.size || this.standby.busy || this.background.busy ||
        this.available() && this.schedule()?.rows.some(row => live(row) && this.admitted(row)))) return false;
    const release = this.restartFence && !hold;
    this.restartFence = hold;
    if (release) this.dispatch();
    return true;
  }

  async reclaimStorage(now: number, stopping: () => boolean, log: (message: string) => void, includeOrders: boolean): Promise<void> {
    if (this.store.path === ":memory:" || !this.available() || stopping()) return;
    includeOrders = includeOrders && pluginEnabled(this.store, "orders");
    // An unattached order waiting in the queue cannot start here. An already running Editor still owns the tree.
    const idle = () => !this.draining && this.available() && (!includeOrders || pluginEnabled(this.store, "orders")) && !stopping() && !this.running.size && !this.standby.busy &&
      this.schedule()?.rows.some(r => r.cleanup || live(r) || r.state === "queued" && (includeOrders || this.attached(r) && this.canAdvance(r))) === false;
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
  private directory(run: Run, root = this.root()) {
    // A crash between publishing a copied directory and saving its receipt must leave
    // an empty launch path. An uncommitted copy is never input to a new runner.
    return join(root, run.key, "runs", run.reusedFrom ? run.id + ".evidence" : run.id);
  }
  private orderProofIntact(run: Run) {
    return !!run.orderStamp && verifiedOrderTest(run) && run.orderStamp === requestStamp(run, this.directory(run), true);
  }
  private viewRun(run: Run, includeEvidence = false, current = includeEvidence): PlaneUnityRun {
    if (current && run.state === "ready" && run.orderTestAssembly && !this.orderProofIntact(run)) run = unavailableOrderProof(run);
    const { id, resultId, commit, item, state, seconds, method, editor, buildTarget, project, image, video, awaitingRecord, failureStage, timings } = run;
    const message = runMessage(run);
    if (run.expired) return { mode: run.mode, id, resultId, commit, item, state, seconds, method, editor, buildTarget, failureStage, timings, accounting: run.accounting, ...(run.snapshot && { ephemeral: true }),
      message: [message, "诊断文件已按保留期限清理。"].filter(Boolean).join(" ") };
    const evidenceFiles = includeEvidence && (state === "ready" || state === "failed") && method
      ? (Object.keys(EVIDENCE_FILES) as PlaneUnityEvidenceFile[]).filter((kind) => this.evidenceFile(run, EVIDENCE_FILES[kind]))
      : [];
    return { mode: run.mode, id, resultId, commit, item, state, seconds, method, editor, buildTarget, project, image, video, awaitingRecord, message, report: run.report, warmup: run.warmup, accounting: run.accounting,
      ...(run.snapshot && { ephemeral: true }),
      ...(state === "queued" && { waitReason: needsBackground(run) ? "foreground" as const : run.screeningAt !== undefined ? "preflight" as const :
        unityPaused(this.store) ? "paused" as const : run.waitingEditor ? "externalEditor" as const : "checkout" as const }),
      ...(run.automated && (run.mode === "editmode" || method?.startsWith("UnityTests.PlayMode.")) && (!run.unityTestSource ? { sourcePreflight: "undeclared" as const }
        : run.screenedCommit === commit ? { sourcePreflight: "checked" as const } : {})),
      ...((includeEvidence || run.visualAudit?.screenshots) && run.visualAudit && { visualAudit: run.visualAudit }),
      ...(run.framework && { framework: run.framework }), ...(run.additionalTests && { additionalTests: run.additionalTests }), ...(run.reusedFrom && { reusedFrom: run.reusedFrom }),
      ...(failureStage && { failureStage }), ...(evidenceFiles.length && { evidenceFiles }), ...(timings && { timings }) };
  }

  view(candidate: UnityCandidate): PlaneUnityReview | undefined {
    const all = this.runs();
    const visible = (run: Run) => !run.snapshot || candidate.executionSessionId === run.snapshot.sessionId &&
      candidate.workspaceId === run.workspaceId && candidate.path === run.path && own(candidate, run);
    const current = all.findLast((run) => visible(run) && same(candidate, run));
    const history = all.filter((run) => visible(run) && own(candidate, run) && run.id !== current?.id).reverse().map((run) => this.viewRun(run));
    let layout: ReturnType<typeof resolveUnityLayout>;
    try { layout = resolveUnityLayout(candidate.path, candidate.base, candidate.commit); }
    catch (error) { return { usesSharedRunner: true, blocked: (error as Error).message, history, current: current && this.viewRun(current, true) }; }
    if (!layout) return;
    const key = current && pending(current) ? current.key : this.key(layout.root, layout.directory), runs = all.filter((row) => row.key === key);
    const occupant = runs.find(row => live(row) && visible(row));
    return { current: current && this.viewRun(current, true), occupant: occupant && { id: occupant.id, item: occupant.item, state: occupant.state },
      usesSharedRunner: true, projectDirectory: layout.directory || ".", editorHint: runs.at(-1)?.editor, history,
      buildTargetHint: runs.findLast((run) => run.buildTarget)?.buildTarget,
      ...(current?.state === "queued" && current.screeningAt === undefined && { position: checkoutPosition(current, runs) }) };
  }

  assertTaskWorktree(candidate: UnityCandidate): void {
    const layout = resolveUnityLayout(candidate.path, candidate.base, candidate.commit);
    if (!layout) throw conflict("找不到本任务对应的 Unity 工程。");
    const { key, refs } = this.placement(layout.root, layout.directory);
    // The first bot run may still be creating the registered checkout. Ordinary tasks can queue behind it.
    if (this.runs().some((run) => run.key === key && !run.executionSessionId &&
        run.screeningAt === undefined && (run.state === "queued" || run.state === "preparing") && this.canAdvance(run))) return;
    const directory = reviewProjectDirectory(this.root(), key, refs);
    if (refs) checkUnityVolume(directory, refs);
    const checkout = join(directory, "worktree");
    if (!lstatSync(checkout, { throwIfNoEntry: false })) return;
    try { this.assertSharedCheckout(layout.root, checkout); }
    catch (error) {
      if (error instanceof UnityReviewFailure) throw conflict(error.message);
      throw error;
    }
    unityCwd(checkout, layout.directory);
  }

  enqueue(candidate: UnityCandidate & { snapshot?: WorkingSnapshot; noGraphics?: true }, input: PlaneUnityReviewInput, automated?: true, expectedChecks?: number, mode?: PlaneUnityRun["mode"], rerun?: true): string {
    if (this.moving) throw conflict("正在处理验收工程，请等待操作完成后再申请。");
    if (rerun && (!candidate.executionSessionId || !automated || input.reuse)) throw conflict("个人复测需要重新执行，不能同时复用证据。");
    if (this.draining) throw conflict("Unity 验收正在停用，已停止接收新申请。");
    if (this.stopped || this.restartFence) throw conflict("工作台正在关闭，请稍后重试。");
    this.requireRun(candidate);
    if (candidate.orderTestAssembly !== undefined) {
      if (mode || !automated || candidate.executionSessionId || candidate.snapshot || candidate.noGraphics || !candidate.unityTestSource ||
          !expectedChecks || !input.method?.startsWith("UnityTests.EditMode.") || input.reuse || input.additionalTests || input.requireFramework ||
          candidate.orderTestAssembly !== editModeLayout("", candidate.unityTestSource).assembly)
        throw conflict("团队独立测试须绑定本单冻结源码、程序集、方法与检查项，不能复用个人快照。");
      mode = "editmode";
    } else if (candidate.logicOnly || !candidate.executionSessionId && input.method?.startsWith("UnityTests.EditMode.")) {
      throw conflict("本单未登记独立 EditMode 测试。");
    } else if (mode && (!candidate.executionSessionId || !automated)) throw conflict("普通任务的验证模式仅适用于本地执行会话。");
    if (process.platform !== "win32") throw conflict("共享 Unity 截图目前支持 Windows。");
    const layout = resolveUnityLayout(candidate.path, candidate.base, candidate.commit);
    if (!layout) throw conflict("批准的 Git 版本在登记目录内没有 Unity 工程。");
    const { editor, method, buildTarget: requestedTarget, seconds = 20 } = input;
    const plan = testPlan(input, !!automated, mode, expectedChecks);
    if (candidate.snapshot && (!candidate.executionSessionId || input.reuse || candidate.snapshot.commit !== candidate.commit || !isWorkingSnapshotValid(candidate.path, candidate.snapshot) ||
        candidate.snapshot.taskId !== candidate.taskId || candidate.snapshot.sessionId !== candidate.executionSessionId))
      throw conflict("个人快照只允许原会话验证，不能用于正式验收或跨任务复用。");
    if (input.requireFramework !== undefined && (input.requireFramework !== true || !automated || mode === "compile" || !sequenceTestName(method)))
      throw new HostError("bad_request", "公共测试框架须使用自动 PlayMode 测试入口。");
    const framework = automated && mode !== "compile" && method?.startsWith("UnityTests.PlayMode.")
      ? { id: kitId, version: kitVersion, required: !!input.requireFramework, loaded: false } : undefined;
    if (typeof editor !== "string" || !isAbsolute(editor) || basename(editor).toLowerCase() !== "unity.exe" || !statSync(editor, { throwIfNoEntry: false })?.isFile()) {
      throw new HostError("bad_request", "请选择本机已安装的 Unity.exe 的完整路径。");
    }
    if (method !== undefined && (typeof method !== "string" || method.length > 250 || !/^(?:[A-Za-z_]\w*\.)+[A-Za-z_]\w*$/.test(method)) ||
        !Number.isInteger(seconds) || seconds < 3 || seconds > 600) throw new HostError("bad_request", "请核对 Unity 类名.方法名。旧版 seconds 参数如有填写须在 3 至 600 之间。");
    if (requestedTarget !== undefined && (typeof requestedTarget !== "string" || !Object.hasOwn(PLANE_UNITY_BUILD_TARGETS, requestedTarget))) {
      throw new HostError("bad_request", "请选择支持的 Unity 构建目标。");
    }
    if (automated && !method && mode !== "compile") throw new HostError("bad_request", "机器人验收须提供自动运行游戏的 Unity Editor 入口。");
    const { key, refs } = this.placement(layout.root, layout.directory);
    if (candidate.executionSessionId) this.assertTaskWorktree(candidate);
    const buildTarget = requestedTarget ?? (automated ? sourceUnityBuildTarget(join(layout.root, layout.directory)) : undefined);
    const rows = this.runs(), frozen = candidate.snapshot;
    // Compare against the latest matching scope only. A later failure must not
    // silently fall through to an older pass. Never attach a new ref to old evidence.
    const last = frozen ? rows.findLast(row => own(candidate, row) && row.snapshot &&
      row.executionSessionId === candidate.executionSessionId && row.workspaceId === candidate.workspaceId && row.path === candidate.path &&
      row.snapshot.worktree === frozen.worktree && row.snapshot.directory === frozen.directory &&
      row.snapshot.digest === frozen.digest && row.snapshot.headOnly === frozen.headOnly)
      : rows.findLast((run) => same(candidate, run));
    const old = frozen && last?.snapshot && !(last.snapshot.head === frozen.head ? last.snapshot.tree === frozen.tree :
      compatibleSnapshotHead(last.snapshot, frozen.head)) ? undefined : last;
    const resolvedEditor = realpathSync(editor);
    const sameTest = old && old.key === key && old.workspaceId === candidate.workspaceId && old.unityTestSource === candidate.unityTestSource &&
      old.orderTestAssembly === candidate.orderTestAssembly && old.logicOnly === candidate.logicOnly &&
      old.framework?.id === framework?.id && old.framework?.required === framework?.required &&
      (old.mode ?? "visual") === (mode ?? "visual") && old.method === method && old.buildTarget === buildTarget && old.noGraphics === candidate.noGraphics &&
      old.sharing === plan.sharing && old.criteriaHash === plan.criteriaHash && batchIdentity(old.additionalTests) === batchIdentity(plan.additionalTests) &&
      old.seconds === seconds && !relative(old.editor, resolvedEditor) && !!old.automated === !!automated && old.expectedChecks === (automated ? expectedChecks : undefined);
    if (old && pending(old) && (!old.snapshot || !old.canceled)) {
      if (old.snapshot && !isWorkingSnapshotValid(old.path, old.snapshot)) throw conflict("已有申请的冻结引用已失效，请核对原运行。");
      if (!sameTest) throw conflict("本任务这版已有另一项 Unity 验收在排队或运行，请等它结束后再启动。");
      return old.id;
    }
    const settings = unitySettings(this.store);
    const requestSource = candidate.executionSessionId ? unityRoute(this.store, candidate.taskId).source : "team";
    const requested = settings[requestSource];
    if (!rerun && requested === "background" && old?.state === "ready" && sameTest && !old.expired && this.completedRequests.has(old.id) &&
        (!old.snapshot || !old.cleanup && old.requested === "background" && old.commit === old.snapshot.commit &&
          old.resultId === "snapshot:" + old.snapshot.snapshotId && commitTree(old.path, old.commit) === old.snapshot.tree) &&
        (!old.framework || kitMatches(this.root(), old.kitDigest)) &&
        this.completedRequests.get(old.id) === requestStamp(old, this.directory(old)) &&
        (!old.reusedFrom || evidenceIntact(this.directory(old), old.reusedEvidence))) return old.id;
    const tree = commitTree(layout.root, candidate.commit);
    const id = randomUUID();
    const queuedAt = Date.now(), freezeMs = candidate.freezeMs;
    // Claim an idle checkout in the same turn as the request. A persisted owner takes
    // precedence even before the provider has reattached after a restart.
    const foreground = requested === "foreground";
    const busy = this.selfCheck.busy || foreground || unityPaused(this.store) || this.running.size > 0 || rows.some(row =>
      row.key === key && !!row.cleanup ||
      (live(row) || row.state === "queued" && !needsBackground(row) && row.screeningAt === undefined) && this.admitted(row));
    const screen = !foreground && automated && (!this.startProcess || (candidate.unityTestSource || framework?.required) && batchTestName(method, mode));
    claimReviewCheckoutRoot(this.store);
    this.save({ ...candidate, ...plan, framework, ...(tree ? { tree } : {}), unityDirectory: layout.directory, key, editor: resolvedEditor, buildTarget, mode, method, seconds, id, requestedAt: queuedAt,
      ...(rerun && { explicitRerun: true as const }),
      refs, requested, requestSource, routeRevision: settings.revision, ...(foreground && { message: "已选择前台。当前申请需要隔离树核对冻结版本或专用测试证据，无法直接在原工程执行。请在 Unity 验收插件中选择本次改用后台或取消。" }),
      state: busy || screen ? "queued" : "preparing", ...(screen ? { screeningAt: queuedAt, message: "正在预检冻结提交，尚未占用共享验收树。" }
        : { queuedAt, ...(!busy && { preparingAt: queuedAt }) }),
      timings: { ...(freezeMs !== undefined && { freezeMs }), ...(!busy && !screen && { queueMs: 0 }) }, ...(automated ? { automated, expectedChecks } : {}) });
    this.dispatch();
    return id;
  }

  /** No Git I/O. A completed order EditMode run also checks the stamps needed for acceptance and same-version retry. */
  latestRun(jobId: string, taskId: string, resultId: string, commit?: string): PlaneUnityRun | undefined {
    const run = this.runs().findLast((row) => row.jobId === jobId && row.taskId === taskId && row.resultId === resultId && (!commit || row.commit === commit));
    return run && this.viewRun(run, false, true);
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

  async botOutcome(candidate: UnityCandidate): Promise<(PlaneUnityRun & { recoveredFrom?: string; checks: { index: number; passed: boolean; observed: string }[]; complete: boolean; diagnostics?: UnityFailureDiagnostics; frameCount?: number; screenshotPaths?: string[]; diagnosticPaths?: string[]; protocolError?: string }) | undefined> {
    const runs = this.runs(), run = runs.findLast((row) => same(candidate, row) && row.automated && (!row.snapshot ||
      row.executionSessionId === candidate.executionSessionId && candidate.workspaceId === row.workspaceId && candidate.path === row.path));
    if (!run) return;
    const view = { ...this.viewRun(run, true), ...(run.recoveredFrom && { recoveredFrom: run.recoveredFrom }) };
    if (run.state === "queued" && run.screeningAt === undefined) view.position = checkoutPosition(run, runs);
    const empty = { ...view, checks: [] as { index: number; passed: boolean; observed: string }[], complete: false };
    if (view.state !== run.state || run.state !== "ready" && run.state !== "failed") return empty;
    if (run.state === "ready" && run.framework && (run.framework.required || run.framework.loaded)) {
      const loaded = run.framework.loaded && run.kitDigest && await kitReceipt(this.directory(run), { id: run.framework.id, digest: run.kitDigest },
        run.reusedFrom?.runId ?? run.id, run.reusedFrom?.commit ?? run.commit, sequenceTestName(run.method)!, true).catch(() => false);
      if (!loaded) return { ...empty, state: "failed" as const, failureStage: "environment" as const, message: "框架加载或清理回执已变化，请重新核对本轮验收。" };
    }
    if (run.reusedFrom && !evidenceIntact(this.directory(run), run.reusedEvidence))
      return { ...empty, state: "failed" as const, failureStage: "environment" as const, message: "复用的证据已变化，请重新运行本版测试。" };
    const diagnostics = run.state === "failed" ? await readUnityFailureDiagnostics(this.directory(run), run.mode).catch(() => undefined) : undefined;
    if (run.mode === "compile" || run.mode === "test" || run.mode === "editmode" && !run.orderTestAssembly) {
      const screenshotPaths = run.mode !== "compile" && run.started !== undefined && !run.expired && !run.reusedFrom &&
        run.executionSessionId && run.executionSessionId === candidate.executionSessionId && run.workspaceId === candidate.workspaceId && run.path === candidate.path
        ? await testScreenshotPaths(this.directory(run), run.state) : undefined;
      return { ...empty, complete: run.state === "ready", ...(diagnostics ? { diagnostics } : {}), ...(screenshotPaths && { screenshotPaths }) };
    }
    // Failed captures are diagnostic only. Never populate frameCount or passing proof from these files.
    const diagnosticPaths = run.state === "failed" && run.started !== undefined && !run.expired && !run.reusedFrom &&
      !run.executionSessionId && !run.snapshot ? await testScreenshotPaths(this.directory(run), "failed") : undefined;
    const failure = { ...(diagnostics && { diagnostics }), ...(diagnosticPaths && { diagnosticPaths }) };
    try {
      const ordered = !!batchTestName(run.method, run.mode);
      let frameCount = run.image === "png" ? run.visualAudit?.screenshots?.length ?? 1 : undefined;
      const screenshotPaths = run.image === "png" && run.visualAudit?.screenshots ? await verifiedScreenshots(this.directory(run), run.visualAudit) : undefined;
      if (run.state === "ready" && run.image && !(run.visualAudit?.screenshots ? screenshotPaths : this.savedImage(run)))
        return { ...empty, state: "failed" as const, failureStage: "environment" as const, message: "本轮截图或 GIF 缺失或格式异常，请核对原始画面。" };
      if (ordered && run.state === "ready" && run.image !== "png" && unityVisualFile(run)) {
        const file = this.evidenceFile(run, EVIDENCE_FILES["frame-index"]);
        if (file && file.size <= 4 * 1024 * 1024) {
          try { frameCount = validateSequenceIndex(await readFile(file.path, "utf8")); }
          catch { /* Older recordings may still be shown, but cannot substantiate new visual steps. */ }
        }
      }
      const checks = await readUnityChecks(this.media(run.taskId, run.id, "log").path, ordered, ordered ? run.expectedChecks : undefined);
      if (run.state === "ready" && run.orderTestAssembly && !this.orderProofIntact(run))
        return { ...empty, ...this.viewRun(unavailableOrderProof(run)) };
      return { ...view, ...checks,
        ...(frameCount && { frameCount }), ...(screenshotPaths && { screenshotPaths }), ...failure };
    } catch {
      if (run.state === "failed") return { ...empty, ...failure };
      if (run.orderTestAssembly) return { ...empty, ...this.viewRun(unavailableOrderProof(run)) };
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
    if (!run || run.snapshot && run.executionSessionId !== candidate.executionSessionId) throw new HostError("not_found", "找不到该任务对应的 Unity 运行记录。");
    const file = input.file ?? "log";
    const { path } = this.media(run.taskId, run.id, file);
    const result = await readUnityRunFile(path, { offset: input.offset, limit: input.limit, tail: input.tail, query: input.query });
    return { runId: run.id, resultId: run.resultId, commit: run.commit, state: run.state, file, ...result };
  }

  bindCandidate(candidate: UnityCandidate, candidateId: string, runId: string, method: string, checks: number): boolean {
    const rows = this.runs();
    const run = rows.findLast(row => same({ ...candidate, resultId: candidateId }, row));
    if (!run || !candidateId.startsWith("candidate-") || run.id !== runId || run.state !== "ready" || !run.automated ||
        !run.orderStamp || run.orderCandidateId || run.expired || run.canceled || run.invalidatedAt || run.snapshot || run.executionSessionId ||
        candidate.executionSessionId || run.reusedFrom || run.path !== candidate.path || run.base !== candidate.base ||
        run.workspaceId !== candidate.workspaceId || run.unityTestSource !== candidate.unityTestSource ||
        run.method !== method || run.expectedChecks !== checks || run.additionalTests?.length || run.sharing || run.framework?.required ||
        run.orderTestAssembly !== candidate.orderTestAssembly || run.logicOnly !== candidate.logicOnly ||
        (run.orderTestAssembly ? run.mode !== "editmode" || !!run.framework || !verifiedOrderTest(run) :
          run.framework?.id !== kitId || run.framework.version !== kitVersion || !kitMatches(this.root(), run.kitDigest)) ||
        run.requestSource !== "team" || run.requested !== unitySettings(this.store).team || run.seconds !== 20 ||
        !run.logicOnly && !unityVisualFile(run) || rows.some(row => own(candidate, row) && row.resultId === candidate.resultId)) return false;
    const layout = resolveUnityLayout(candidate.path, candidate.base, candidate.commit);
    if (!layout || !run.tree || run.key !== this.key(layout.root, layout.directory) || run.tree !== commitTree(layout.root, candidate.commit) ||
        run.buildTarget !== sourceUnityBuildTarget(join(layout.root, layout.directory)) ||
        relative(run.editor, realpathSync(this.botEditor(candidate))) || run.orderStamp !== requestStamp(run, this.directory(run), true)) return false;
    run.orderCandidateId = candidateId;
    run.resultId = candidate.resultId;
    this.store.setKv(KEY, JSON.stringify(rows));
    return true;
  }

  proof(candidate: Omit<UnityCandidate, "path" | "item" | "base">, deliveryRunId?: string): PlaneReviewEvidence | undefined {
    const run = this.runs().findLast((row) => same(candidate, row));
    if (run?.state !== "ready" || run.snapshot || run.reusedFrom && !evidenceIntact(this.directory(run), run.reusedEvidence)) return;
    // A new visual submission must still match the sealed PlayMode run. Older runs may not have a stamp.
    if (deliveryRunId !== undefined && (run.id !== deliveryRunId || !run.image ||
        !run.orderTestAssembly && run.orderStamp && run.orderStamp !== requestStamp(run, this.directory(run), true))) return;
    if (run.orderTestAssembly) {
      if (!this.orderProofIntact(run)) return;
      if (run.logicOnly) return { environment: "共享隔离 EditMode · " + run.editor + "\n验收提交 " + run.commit,
        tested: "Unity 已运行 " + run.method + "，NUnit 和逐项断言通过。", untested: "纯逻辑验收，不覆盖画面与游戏启动。", artifacts: "" };
    }
    if (!unityVisualFile(run)) return;
    try { this.media(run.taskId, run.id, run.image ? "image" : "video"); } catch { return; }
    const target = run.buildTarget ? ` · ${PLANE_UNITY_BUILD_TARGETS[run.buildTarget]}` : "";
    return { environment: `共享隔离验收树${target} · ${run.editor}\n验收提交 ${run.commit}`,
      tested: run.reusedFrom ? `已核对同一代码树的 ${run.method}，图片证据来自运行 ${run.reusedFrom.runId}（${run.reusedFrom.commit}）。` : run.method ? `Unity 已运行 ${run.method}，并保存了本次运行画面。` : "已启动隔离工程并保存试玩画面，请查看实际操作。",
      untested: "图片未覆盖的功能及平台需按工单要求另行检查。", artifacts: "" };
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
      if (!status?.awaitingRecord || !pidAlive(status.editorPid)) throw conflict("请等共享验收 Editor 打开后再保存截图。");
      this.requireRun(run);
      writeFileSync(marker, "");
    });
  }

  private evidenceFile(run: Run, name: string): { path: string; size: number } | undefined {
    const path = join(this.directory(run), name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    return stat?.isFile() ? { path, size: stat.size } : undefined;
  }

  private savedImage(run: Run) {
    const name = unityVisualFile(run);
    if (!name || !run.image || name === "runtime.mp4") return;
    if (run.visualAudit?.screenshots && (run.image !== "png" || !intactScreenshots(this.directory(run), run.visualAudit))) return;
    const file = this.evidenceFile(run, name);
    if (file && isUnityImage(file.path, run.image)) return file;
  }

  // A previous successful upload can be reconciled against the saved audit after files or Editor have moved.
  // This only matches identity. It does not issue proof, validate a new result or allow a new upload.
  matchesDeliveryMedia(candidate: UnityCandidate, runId: string, format: "png" | "gif", entries?: { label: string; sha256: string }[]) {
    const run = this.runs().findLast(row => own(candidate, row) && row.resultId === candidate.resultId);
    return !!(run && same(candidate, run) && run.id === runId && run.state === "ready" && run.image === format &&
      !run.expired && !run.canceled && !run.invalidatedAt && !run.executionSessionId && !run.snapshot &&
      run.path === candidate.path && run.base === candidate.base && run.workspaceId === candidate.workspaceId &&
      run.orderTestAssembly === candidate.orderTestAssembly && (!run.orderTestAssembly || run.orderStamp && verifiedOrderTest(run)) &&
      (!entries || format === "png" && run.visualAudit?.frames === entries.length) && JSON.stringify(run.visualAudit?.screenshots) === JSON.stringify(entries));
  }

  // A team delivery needs every original, never the sampled animation frames or failed-run diagnostics.
  async deliveryScreenshots(taskId: string, runId: string) {
    const run = this.runs().find(row => row.taskId === taskId && row.id === runId && !row.expired && row.state === "ready" && row.image === "png");
    const entries = run?.visualAudit?.screenshots;
    if (!run || !entries || !run.visualAudit || run.orderTestAssembly && !this.orderProofIntact(run)) throw conflict("缺少本版验收截图记录。");
    const files = await verifiedScreenshots(this.directory(run), run.visualAudit);
    if (!files || files.length !== entries.length) throw conflict("本版验收截图或步骤清单已变化。");
    return entries.map((entry, index) => {
      const file = regularEvidence(files[index]!);
      if (!file) throw conflict("本版验收截图已变化。");
      return { ...file, label: entry.label, sha256: entry.sha256 };
    });
  }

  screenshots(taskId: string, runId: string): string[] {
    const run = this.runs().find((row) => row.taskId === taskId && row.id === runId && unityVisualFile(row) && !row.expired);
    if (!run) return [];
    if (run.image === "png") {
      if (run.visualAudit?.screenshots) {
        if (run.visualAudit.frames !== run.visualAudit.screenshots.length) return [];
        const paths = run.visualAudit.screenshots.flatMap((_, i) => savedScreenshot(this.directory(run), run.visualAudit!, i)?.path ?? []);
        return paths.length === run.visualAudit.screenshots.length ? paths : [];
      }
      const image = this.savedImage(run);
      return image ? [image.path] : [];
    }
    const dir = join(this.directory(run), "frames");
    try {
      if (!lstatSync(dir).isDirectory()) return [];
      const frames = readdirSync(dir, { withFileTypes: true }).filter((f) => f.isFile() && /^frame-\d{4,}\.png$/.test(f.name)).map((f) => f.name).sort();
      return [...new Set([frames[0], frames[Math.floor(frames.length / 2)], frames.at(-1)])].flatMap((name) => name ? [join(dir, name)] : []);
    } catch { return []; } // Retention may have already reclaimed the frames.
  }

  media(taskId: string, runId: string, kind: "image" | "video" | "log" | "capture" | PlaneUnityEvidenceFile): { path: string; size: number } {
    const run = this.runs().find((row) => row.taskId === taskId && row.id === runId);
    if (!run || run.expired || kind === "video" && (!run.video || run.image)) throw new HostError("not_found", "找不到这版运行证据。");
    const file = kind === "image" ? this.savedImage(run) : this.evidenceFile(run, { video: "runtime.mp4", log: "editor.log", capture: "capture.log", ...EVIDENCE_FILES }[kind]);
    if (!file?.size) throw new HostError("not_found", "运行证据未保存。");
    return file;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.moving) {
      this.moving.abort.abort();
      await this.running.get(this.moving.key);
    }
    this.waiters.forEach(listeners => listeners.forEach(done => done()));
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.standby.suspend();
    await this.selfCheck.shutdown();
    if (this.maintaining) await this.running.get(this.maintaining);
    await this.background.stop();
    await Promise.all([...this.running.values(), ...this.screenings.values()]);
    await this.snapshots.drain();
  }

  resume(): void {
    if (!this.available()) return;
    this.standby.resume();
    const data = this.schedule();
    if (!data) {
      if (this.background.pid || this.background.activeRunId) void this.releaseEditor();
      return;
    }
    this.snapshots.recover(() => new Set(data.rows.flatMap(run => holdsCheckout(run) && run.snapshot ? [run.snapshot.snapshotId] : [])));
    this.dispatch(data);
  }

  private async releaseEditor() {
    try { await this.background.release(this.releasing ? "manual" : "release"); } catch (error) { console.warn("Unity release:", error); }
    finally { this.releasing = false; }
  }

  // A persisted pending request has an identity for deduplication and recovery,
  // but no checkout position until its immutable Git inputs pass inspection.
  private async checkTeamFixtures(run: Run) {
    if (!teamTest(run) || !run.base || run.fixtureChecked === run.commit) return;
    try {
      const dirs = fixturePolicy(run.path, run.base, run.unityDirectory ?? "", [], true).fixturePaths;
      await verifyFixtureMetas(reviewRoot(run.path), run.commit, dirs, run.unityDirectory);
    } catch (error) {
      if (error instanceof FixtureMetaError) throw error;
      throw new UnityReviewFailure("environment", error instanceof Error ? error.message : "无法读取验收专用目录。");
    }
    run.fixtureChecked = run.commit;
  }

  private async screen(run: Run) {
    const start = Date.now();
    let error: unknown;
    try {
      const method = batchTestName(run.method, run.mode) ?? run.method;
      await this.checkTeamFixtures(run);
      const warning = method && await preflightFrozenTest(reviewRoot(run.path), run.commit, run.unityDirectory ?? "", method,
        run.unityTestSource, run.framework?.required, run.additionalTests, run.orderTestAssembly ?? this.standaloneDependencies(run));
      if (run.snapshot?.testSource) run.dependencyCheck = warning ? "uncertain" : "checked";
      const result = await offlinePrecheck(this.checkInput(run));
      run.checkNote = warning ? warning + " " + result.message : result.message;
      if (result.status === "failed") throw new Error(result.message);
    } catch (e) { error = e; }
    if (!this.canAdvance(run) || !this.attached(run)) return;
    const saved = this.runs().find(row => row.id === run.id);
    if (!saved || saved.state !== "queued" || saved.screeningAt !== run.screeningAt || saved.commit !== run.commit) return;
    let current = false;
    try { current = this.current(run); }
    catch { /* A failed candidate lookup cannot authorize checkout or an automatic retry. */ }
    const now = Date.now(), timings = { ...run.timings, preflightWaitMs: Math.max(0, start - (run.screeningAt ?? start)), preflightMs: Math.max(0, now - start) };
    const next = { ...run, screeningAt: undefined, timings };
    if (!current) {
      this.save({ ...next, state: "failed", invalidatedAt: "preflight", failureStage: "environment", message: "预检期间候选或会话已变化，未进入验收队列。" });
    } else if (error) {
      this.save({ ...next, state: "failed", failureStage: error instanceof UnityReviewFailure ? error.stage : error instanceof KitError ? "environment" : "candidate",
        message: error instanceof Error ? error.message.slice(0, 900) : "冻结入口预检失败。" });
    } else {
      this.save({ ...next, queuedAt: now, screenedCommit: run.commit, packagingChecked: true, message: undefined });
      // A newer request can supersede a pending input only after screening, in this
      // same session and scope. Explicit reruns and started work keep their own results.
      if (run.snapshot) for (const older of this.runs()) {
        if (older.id === run.id) break;
        if (!older.snapshot || older.key !== run.key || older.snapshot.worktree !== run.snapshot.worktree ||
            older.state !== "queued" || older.screeningAt !== undefined || older.started ||
            older.cleanup || older.canceled || needsBackground(older) || !this.attached(older) || !this.canAdvance(older)) continue;
        const superseded = !older.explicitRerun && !run.explicitRerun && older.snapshot.digest !== run.snapshot.digest && sameSnapshotScope(older, run);
        if (superseded || older.snapshot.head !== run.snapshot.head && !this.current(older)) this.save({ ...older, state: "failed", invalidatedAt: "queue", failureStage: "environment",
          timings: { ...older.timings, queueMs: older.queuedAt === undefined ? undefined : Math.max(0, now - older.queuedAt) },
          message: superseded ? "同一会话已提交相同范围的新输入，旧申请已移出队列，未启动 Unity。" :
            "排队期间任务候选或会话已变化，已移出队列，未启动 Unity。" });
      }
    }
  }

  // Use the same queue and lease as a checkout. No second editor, no concurrent reset or standby launch.
  private maintainBaseline(rows: Run[], settings: ReturnType<typeof unitySettings>) {
    if (!settings.autoBaseline || !settings.refs || this.running.size || this.screenings.size || this.standby.busy ||
        this.background.busy || this.releasing || this.startProcess || rows.some(row => live(row) || row.cleanup ||
          pending(row) && !needsBackground(row) && this.admitted(row))) return false;
    const manager = this.baselines, run = manager.next(this.baselineRows(rows), settings.refs.id);
    if (!run) return false;
    if (this.background.pid) { this.baselines.waiting(run); return false; }
    const valid = () => {
      this.requireTree(run);
      const config = unitySettings(this.store);
      if (this.restartFence || !config.autoBaseline || manager !== this.baselines ||
          config.refs?.id !== run.refs?.id || this.background.pid || this.background.busy ||
          !latestBaselineSources(this.baselineRows(this.runs()), run.refs!.id).some(row => row.id === run.id))
        throw conflict("磁盘、工程或设置已变化，已停止更新快照。");
      const workspace = run.workspaceId && this.store.getWorkspace(run.workspaceId);
      if (!workspace || workspace.archivedAt || !isAbsolute(run.path) || relative(workspace.path, run.path))
        throw conflict("验收工作区已变化，已跳过快照。");
      checkUnityVolume(reviewProjectDirectory(this.root(), run.key, run.refs), run.refs!, run.unityDirectory ?? "", run.id);
    };
    this.maintaining = run.key;
    const task = Promise.resolve().then(() => this.withRunWork(run, async () => {
      const warning = await this.background.reserveCleanup();
      await manager.maintain(run, () => {
        if (warning) throw conflict(warning);
        valid();
        const tree = this.runTree(run);
        this.assertSharedCheckout(tree.source, tree.checkout);
        return tree;
      }, valid);
    })).catch(() => manager.failed(run)).finally(() => {
      this.running.delete(run.key);
      this.maintaining = undefined;
      this.background.idle();
      if (this.available()) this.dispatch();
    });
    this.running.set(run.key, task);
    return true;
  }

  prepareWorker(workspaceId: string, path: string, base: string) {
    if (!this.available() || this.draining || this.background.pid || this.background.busy || !standbyPreference(this.store).enabled) return;
    const data = this.schedule();
    if (!data || data.settings.team === "foreground" || unityPaused(this.store)) return;
    const rows = this.targets(data.rows);
    const row = data.standby.projectKey ? rows.find(r => r.key === data.standby.projectKey) : rows[0];
    if (row?.workspaceId === workspaceId && row.path === path && row.commit === base && row.mode === "compile" && row.state === "ready")
      this.dispatch(data, row.id);
  }

  private dispatch(snapshot?: ReturnType<SharedUnityReviews["records"]>, preparing?: string) {
    if (!this.available() || this.restartFence || this.selfCheck.busy || this.maintaining || this.moving) return;
    const data = snapshot ?? this.schedule();
    if (!data) { this.standby.reset(); return; }
    if (!this.draining && this.maintainBaseline(data.rows, data.settings)) return;
    // Screening reads frozen Git objects and the published compiler mirror, never the
    // checkout. It must not wait behind a projected assembly, its cleanup or standby.
    for (const row of data.rows) {
      if (this.draining || this.screenings.size >= 2) break;
      if (row.state !== "queued" || row.screeningAt === undefined || row.canceled || row.cleanup || needsBackground(row) ||
          this.screenings.has(row.key) || !this.attached(row) || !this.canAdvance(row)) continue;
      const work = Promise.resolve().then(() => {
        if (!this.draining && this.canAdvance(row)) return this.withRunWork(row, () => this.screen(row));
      }).catch(error => { if (this.canAdvance(row)) console.warn("Unity preflight:", error); }).finally(() => {
        this.screenings.delete(row.key);
        if (this.available() && this.schedule()?.rows.some(r => r.id === row.id && r.screeningAt !== undefined) === false) this.dispatch();
      });
      this.screenings.set(row.key, work);
    }
    // A canceled/failed attempt can still own an installed test. Do not let
    // another candidate replace its checkout before cleanup, even after restart.
    const protectedKeys = new Set(data.rows.filter(row => row.cleanup).map(row => row.key));
    // A saved preparation has not launched anything and must wait too. Drain
    // actual in-flight Editors before attempting recovery of their checkout.
    const rows = data.rows.filter(row => holdsCheckout(row) && this.admitted(row) &&
      (row.cleanup || !protectedKeys.has(row.key) || live(row) && row.state !== "preparing"));
    const first = new Map<string, Run>();
    const paused = this.draining || unityPaused(this.store);
    // Capacity pressure may have requeued an import AFTER projecting standalone files.
    // During deactivation restore the checkout but keep the queued snapshot and its Git ref.
    const cleanupOnly = (row: Run) => restoring(row) || this.draining && row.state === "queued" && !!row.cleanup;
    const next = rows.find(row => !cleanupOnly(row) && !needsBackground(row) && (!paused || live(row)));
    if (this.standby.reconcile({ setting: data.standby, projects: data.standby.enabled ? this.targets(data.rows) : [], paused, preparing,
      foreground: data.settings.team === "foreground" && data.settings.personal === "foreground",
      work: !!(next || protectedKeys.size || this.running.size || this.screenings.size || this.releasing), next })) return;
    // After a crash the preparation promise is gone. A persisted pause must not launch an
    // Editor on reopening, but an already owned Editor still needs its terminal receipt.
    if (paused) for (const row of rows) {
      if (row.state !== "preparing" || row.canceled || this.running.has(row.key)) continue;
      row.state = "queued";
      row.preparingAt = undefined;
      row.message = "已保留中断的准备申请，等待恢复接单。";
      this.save(row);
    }
    const executing = rows.some(r => live(r) && r.state !== "preparing");
    const occupied = executing || rows.some(r => r.state === "preparing");
    for (const row of rows) {
      if (cleanupOnly(row)) {
        if (!occupied && !this.running.size && (!this.draining || !row.cleanup!.retryAt) && (row.cleanup!.retryAt ?? 0) <= Date.now()) first.set(row.key, row);
        continue;
      }
      if (needsBackground(row)) continue;
      if (row.screeningAt !== undefined) continue;
      if (this.running.has(row.key) || !live(row) && (paused || occupied || this.running.size || Date.now() < this.blockedUntil)) continue;
      // Pre-singleton Hosts may have saved one owner per project. Drain running processes
      // before advancing a single persisted preparation. A second one cannot reserve a slot yet.
      if (row.state === "preparing" && (executing || this.running.size)) continue;
      const head = first.get(row.key);
      if (head && (live(head) || !live(row) && admission(head) <= admission(row))) continue;
      if (live(row) || this.attached(row) && this.canAdvance(row)) first.set(row.key, row);
    }
    for (const [key, run] of [...first].sort(([, a], [, b]) => admission(a) - admission(b))) {
      if (!this.attached(run) || !this.canAdvance(run)) continue;
      if (!cleanupOnly(run) && run.waitingEditor && Date.now() - (run.preparingAt ?? 0) < 30_000 &&
          editorInstance(join(reviewProjectDirectory(this.root(), key, run.refs), "worktree", run.unityDirectory ?? "")) === run.waitingEditor) continue;
      // Register ownership before plugin callbacks or notifications can re-enter the scheduler.
      const advance = Promise.resolve().then(() => {
        const latest = this.runs().find(row => row.id === run.id);
        if (latest && cleanupOnly(latest) && this.canAdvance(latest)) {
          if (latest.state === "queued") { latest.importing = undefined; latest.preparedPid = undefined; }
          return this.withRunWork(latest, () => this.finishRun(latest));
        }
        if (latest && pending(latest) && this.canAdvance(latest) && (live(latest) || !this.draining && !unityPaused(this.store) && !needsBackground(latest)))
          return this.withRunWork(latest, () => this.advance(latest));
      }).catch((error: unknown) => { if (this.canAdvance(run)) console.warn("Unity review:", error); }).finally(async () => {
        this.running.delete(key);
        if (!this.available()) return;
        const data = this.schedule();
        // reserve() may already own the cross-Host pipe even before an Editor PID exists.
        if (!data) return this.releaseEditor();
        const next = data.rows.filter(row => pending(row) && this.admitted(row));
        if (!next.some(live)) {
          const { settings } = data;
          if (this.releasing || settings.personal === "foreground" && settings.team === "foreground" && !next.some(row => !needsBackground(row))) {
            await this.releaseEditor();
          } else this.background.idle();
        }
        if (!next.some(row => row.id === run.id)) this.dispatch();
      });
      this.running.set(key, advance);
      if (!live(run) || run.state === "preparing") break;
    }
    if (this.timer || !rows.some(row => this.attached(row) && (cleanupOnly(row) ? !this.draining || !row.cleanup?.retryAt : !needsBackground(row) && (!paused || live(row))))) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.resume();
    }, 750);
    this.timer.unref();
  }

  private async recipe(run: Run): Promise<UnityRecipe> {
    const reply = await callPlugin(this.store, "unity", "unity.planRun", () => {
      this.requireRun(run);
      if (!this.current(run)) throw conflict(run.executionSessionId ? "任务候选已换版或原执行会话已不可用，请核对当前提交后再排队。" : "工单已换版或已验收，请从最新交付重新排队。");
      return { mode: run.mode, ...(run.mode === "editmode" && run.orderTestAssembly && { orderEditMode: true as const }), method: run.mode === "editmode" ? "editmode" : sequenceTestName(run.method) ? "playmode" : run.method ? "editor" : "none",
        hasBuildTarget: !!run.buildTarget, automated: !!run.automated };
    });
    if (!reply.ok) throw conflict("Unity 验证模式与测试方法不匹配。");
    if (run.mode === "editmode" && run.orderTestAssembly && (reply.recipe.kind !== "sequence" || !reply.recipe.args.includes("EditMode")))
      throw conflict("Unity 插件未提供团队 EditMode 验收方案。");
    return reply.recipe;
  }

  private async launchSpec(run: Run, cwd: string, recipe: UnityRecipe, kit?: Kit): Promise<UnityLaunch> {
    const dir = this.directory(run);
    await mkdir(dir, { recursive: true });
    this.requireRun(run);
    const archive = run.refs && join(this.runTree(run).directory, "environment-recovery", run.id, "runner");
    if (archive) {
      await mkdir(archive, { recursive: true });
      if (relative(archive, realpathSync(archive))) throw conflict("ReFS 归档目录不能经过链接。");
    }
    const spec: UnityLaunch = { recipe, archive, ...(teamTest(run) && { teamCheckout: true }), testAssembly: run.orderTestAssembly ?? run.snapshot?.testSource?.assembly, logicOnly: run.logicOnly, runId: run.id, mode: run.mode, cwd, editor: run.editor, buildTarget: run.buildTarget, method: run.method, additionalTests: run.additionalTests,
      seconds: run.seconds, commit: run.commit, automated: run.automated, expectedChecks: run.expectedChecks, kit, noGraphics: run.noGraphics,
      ...(run.framework?.required && { requireFramework: true }) };
    const file = join(dir, "launch.json");
    await writeFile(file + ".tmp", JSON.stringify(spec));
    this.requireTree(run);
    await rename(file + ".tmp", file);
    return spec;
  }

  private async tryReuse(run: Run, cwd: string, recipe: UnityRecipe, preparingAt: number, timings: PlaneUnityRun["timings"]) {
    const identity = await reuseIdentity(run, cwd, recipe);
    if (!identity || !this.canAdvance(run)) return false;
    run.identity = identity;
    // Never reach past a newer failure to pick an older pass. The latest genuine run must
    // belong to another task in this workspace. A replay is never a source for another replay.
    const source = this.runs().findLast(s => !s.snapshot && s.id !== run.id && s.key === run.key && s.tree === run.tree && s.method === run.method &&
      !pending(s) && !s.reusedFrom && s.workspaceId === run.workspaceId);
    if (!source || source.identity !== identity || !this.shareable(source)) return false;
    const reusedFrom = { runId: source.id, commit: source.commit };
    const destination = this.directory({ ...run, reusedFrom });
    const files = await this.reuseCache.restore(run, source, this.directory(source), destination);
    if (!files) return false;
    if (!this.canAdvance(run)) return true;
    if (!this.current(run) || !this.shareable(source) || !evidenceIntact(destination, files) ||
        await reuseIdentity(run, cwd, recipe) !== identity)
      throw new UnityReviewFailure("environment", "复用期间候选、环境或证据已变化，请重新核对后运行。");
    if (!this.canAdvance(run)) return true;
    if (!this.current(run) || !this.shareable(source)) throw conflict("候选或来源已换版，请重新核对。");
    if (this.background.owns(cwd)) {
      if (!this.background.resident.canReuse({ ...run, cwd })) throw conflict("常驻验收版本已变化。");
      const { source, checkout } = this.runTree(run);
      this.assertSharedCheckout(source, checkout);
      await checkLiveTree(checkout, cwd, run.commit);
    } else lockEditor(cwd);
    this.save({ ...run, state: "ready", project: cwd, preparingAt, image: source.image, video: source.video, reusedEvidence: files, framework: source.framework, visualAudit: source.visualAudit,
      reusedFrom, message: "已核对同一代码树、测试环境及证据，复用实测记录 " + source.id + "。本轮未启动 Unity。",
      timings: { ...timings, editorMs: 0 } });
    return true;
  }

  // A first import can rewrite tracked assets long before a test has started. Finish it
  // under the existing lease, then verify the original candidate again with Unity closed.
  private async initialImport(run: Run, cwd: string) {
    const { source, directory, checkout } = this.runTree(run);
    const check = () => {
      this.requireTree(run);
      const current = this.runs().find(row => row.id === run.id);
      if (!current || current.state !== "preparing" || current.commit !== run.commit || current.canceled || !this.current(run))
        throw conflict("首次导入期间验收已取消或版本已变化。");
      this.assertSharedCheckout(source, checkout);
      if (reviewRef(checkout) !== run.commit || reviewBranch(checkout)) throw conflict("首次导入期间共享验收树的提交已变化。");
      lockEditor(cwd);
    };
    const recipe = await this.recipe({ ...run, mode: "compile", method: undefined });
    if (recipe.kind !== "compile" || !recipe.args.includes("-quit")) throw conflict("首次导入没有取得编译方案。");
    const dir = join(directory, "environment-recovery", run.id, "initial-import-" + randomUUID());
    await mkdir(dir, { recursive: true });
    if (relative(dir, realpathSync(dir))) throw conflict("首次导入日志目录不能经过链接。");
    check();
    const spec: UnityLaunch = { recipe, runId: run.id, mode: "compile", cwd, editor: run.editor, buildTarget: run.buildTarget, seconds: run.seconds, commit: run.commit, automated: true };
    run.warmupDirectory = dir;
    await this.background.bootstrap(run.id, cwd, join(dir, "editor.log"), (signal, started) =>
      runSequenceEditor(dir, spec, undefined, async pid => {
        await started(pid, run.editor);
        run.warmup = { pid };
      }, signal, this.recordEditor));
    check();
    run.warmup = { ...run.warmup, ...await inspectInitialImport(dir) };
    if (!hasImportCache(cwd)) throw conflict("首次导入未生成有效的资源缓存。");
    if (!teamTest(run)) {
      await archiveSequenceEditorOutput(cwd, run.commit, dir);
      await restoreTrackedEditorModifications(cwd, run.commit, join(dir, "editor-modified"));
    }
    check();
    await this.cleanCheckout(run, checkout, cwd, dir);
  }

  // Persist before the first worktree mutation. A later queue transition is not
  // evidence of a clean checkout, and a restarted Host has no preparation promise.
  private armCleanup(run: Run, cwd: string, from: string | null, liveSync = false) {
    const row = this.runs().find(r => r.id === run.id);
    if (!row || row.state !== "preparing" || row.canceled || row.commit !== run.commit || !this.current(run))
      throw conflict("准备独立测试前申请或快照已变化。");
    if (row.cleanup && from !== row.cleanup.from && from !== run.commit && from !== run.snapshot?.head)
      throw conflict("重试之前隔离树已换版，保留现场。");
    run.project = cwd;
    run.cleanup = { ...(row.cleanup ?? { from }), ...(liveSync && { liveSync: true as const }) };
    this.save({ ...row, project: cwd, cleanup: run.cleanup });
  }

  private async restoreStandalone(run: Run) {
    const { snapshot, cleanup, project } = run;
    if (!snapshot?.testSource || !cleanup || !project || run.commit !== snapshot.commit ||
        run.executionSessionId !== snapshot.sessionId || run.taskId !== snapshot.taskId ||
        this.store.getWorkspace(run.workspaceId!)?.path !== run.path)
      throw conflict("无法核实独立测试的工程和快照归属。");
    if (!this.startProcess) {
      const warning = await this.background.reserveCleanup();
      if (warning) throw conflict(warning);
    }
    const { source, directory, checkout, cwd } = this.runTree(run);
    const verifyOwner = () => {
      this.requireTree(run);
      if (relative(project, cwd) || !isWorkingSnapshotValid(run.path, snapshot)) throw conflict("隔离工程归属或快照已变化。");
      this.assertSharedCheckout(source, checkout);
      if (reviewBranch(checkout)) throw conflict("隔离工程已切换到分支，保留现场。");
    };
    // Interrupted before worktree add, or after the reset but before saving the receipt.
    if (cleanup.from === null && !lstatSync(checkout, { throwIfNoEntry: false }) && !run.started) return;
    if (run.refs) await prepareUnityVolume(directory, run.refs, false);
    verifyOwner();
    let attempted = false;
    if (this.background.owns(cwd)) {
      const status = this.background.status;
      if (this.background.busy || (status.runId !== run.id && (run.started || !run.preparedPid || status.pid !== run.preparedPid)))
        throw conflict("无法确认后台 Editor 已结束本轮用例。");
      const projection = projectedTest(run, true);
      const resident = this.background.resident;
      const queued = () => this.runs().filter(r => r.state === "queued" && r.queuedAt && !r.screeningAt && !r.canceled && !needsBackground(r) && this.admitted(r))
        .sort((a, b) => admission(a) - admission(b))[0];
      const next = queued();
      // Skip a domain reload when the next dispatch must retire this Editor anyway.
      let compatible = !next || next.key === run.key && (next.mode !== "compile" || next.snapshot?.head === snapshot.head && scriptCompile(next)) && next.buildTarget === run.buildTarget &&
        next.noGraphics === run.noGraphics && (!next.snapshot?.testSource || next.snapshot.head === snapshot.head);
      const upcoming = next?.packagingChecked && projectedTest(next, false);
      if (compatible && projection && next && upcoming &&
          await incompatibleProjection(checkout, cwd, snapshot.head, next.commit, upcoming).catch(() => false)) {
        const head = queued();
        if (head?.id === next.id && head.commit === next.commit && head.screenedCommit === next.commit && this.current(head)) {
          compatible = false;
          this.recordEditor({ event: "skip-restore-reload", runId: run.id, nextId: head.id, pid: status.pid, started: status.started });
        }
      }
      if (compatible && projection && status.state === "idle" && status.runId === run.id && status.pid === run.report?.pid &&
          run.report?.environment === "passed" && run.report.released === false && status.started === run.instanceSince && !run.canceled) {
        const target = { cwd, commit: snapshot.head, editor: run.editor, buildTarget: run.buildTarget, noGraphics: run.noGraphics };
        try {
          const files = await liveChanges(checkout, cwd, run.commit, snapshot.head, undefined, projection);
          if (files && await resident.transition(target, run.commit, files, async () => {
            verifyOwner();
            attempted = true;
            await syncLiveTree(checkout, cwd, run.commit, snapshot.head, files, undefined, projection);
          }, projection)) {
            verifyOwner();
            await checkLiveTree(checkout, cwd, snapshot.head);
            const tree = commitTree(checkout, snapshot.head);
            if (tree && resident.canReuse(target)) {
              run.restoredTree = tree;
              return;
            }
          }
        } catch { /* A failed unload or checkout proof requires the closed-Editor recovery below. */ }
      }
      await this.background.resident.release(compatible ? "restore" : "next-incompatible");
      if (run.report) run.report.released = true;
      verifyOwner();
    }
    lockEditor(cwd);
    const actual = reviewRef(checkout);
    // Live restore updates the index and files before advancing detached HEAD. After an
    // interruption the baseline ref alone does not prove those changes were undone.
    if (actual === snapshot.commit || (attempted || cleanup.liveSync && cleanup.from === snapshot.head) && actual === snapshot.head) {
      await this.cleanCheckout({ ...run, commit: snapshot.head }, checkout, cwd, join(directory, "environment-recovery", run.id));
    } else if (actual && (actual === snapshot.head || !run.started && actual === cleanup.from)) {
      // Never reset a different checkout. Only recognize an already clean, known tree.
      verifyTree(checkout, relative(checkout, join(cwd, "Library")).replaceAll("\\", "/"), actual);
      if (actual !== snapshot.head) return;
    } else throw conflict("隔离工程提交已变化，保留现场。");
    verifyOwner();
    const tree = commitTree(checkout, snapshot.head);
    if (!tree || reviewRef(checkout) !== snapshot.head) throw conflict("无法核实已恢复的基线。");
    run.restoredTree = tree;
  }

  private async recoverMaterials(run: Run, changes: MaterialChanges) {
    const { source, checkout, cwd } = this.runTree(run);
    const editor = this.background.status;
    if (this.startProcess || this.background.busy || !this.background.owns(cwd) || editor.state !== "idle" ||
        !run.instanceSince || editor.started !== run.instanceSince || editor.runId !== run.id || !run.report?.pid || editor.pid !== run.report.pid)
      throw conflict("无法核对材质变化时的常驻 Editor，已停止恢复。");
    // Retire this child only. Keep the cross-Host lease until verification and any standalone cleanup finish.
    await this.background.resident.release("restore");
    run.report.released = true;
    const warning = await this.background.reserveCleanup();
    if (warning) throw conflict(warning);
    const verify = () => {
      this.requireTree(run);
      if (this.background.busy || this.background.pid || this.releasing) throw conflict("后台 Editor 归属变化，停止恢复材质。");
      this.assertSharedCheckout(source, checkout);
      if (reviewRef(checkout) !== run.commit || reviewBranch(checkout)) throw conflict("恢复材质前隔离工程已换版。");
      lockEditor(cwd);
    };
    const archive = join(this.directory(run), "editor-modified");
    const equivalent = await restoreMaterials(cwd, run.commit, archive, changes.files, verify);
    await checkLiveTree(checkout, cwd, run.commit);
    verify();
    if (!equivalent) throw conflict(changes.message + "。材质内容与冻结版本不一致，已归档两个版本并恢复隔离工程。本轮未通过。");
    return "材质仅有换行差异，已归档并恢复冻结版本，重新核对验收树通过。";
  }

  private async finishRun(run: Run, followup?: Run) {
    // The opening record binds this run, checkout and commit across cancellation or a Host restart.
    // A stopped runner (including a failed batch) must not bypass the same verification as a live one.
    if (teamTest(run) && run.started && run.project && !run.reusedFrom && run.state === "failed" &&
        !this.background.owns(run.project) && this.canAdvance(run) && !run.interrupted && !run.invalidatedAt) {
      try {
        if (!this.startProcess) {
          const warning = await this.background.reserveCleanup();
          if (warning) throw conflict(warning);
        }
        const { source, checkout, cwd, directory } = this.runTree(run);
        this.assertSharedCheckout(source, checkout);
        if (relative(cwd, run.project) || reviewRef(checkout) !== run.commit || reviewBranch(checkout)) throw conflict("本轮验收树归属或版本已变化，已保留现场。");
        await this.cleanCheckout(run, checkout, cwd, join(directory, "environment-recovery", run.id));
      } catch (error) {
        recordTeamRecoveryFailure(run, error);
        followup = undefined;
      }
    }
    if (run.cleanup && this.canAdvance(run)) {
      const cleanupStart = Date.now();
      const retry = restoring(run) && !!run.cleanup.retryAt;
      try {
        await this.restoreStandalone(run);
        run.cleanup = undefined;
        if (this.draining && run.state === "queued") run.message = "原工程已恢复，排队申请保留到重新启用插件。";
        if (retry) run.message = [run.message?.replace("独立测试待恢复，将重试清理。", ""), "隔离树已恢复，原失败结论保留。"].filter(Boolean).join("\n");
        if (run.state === "ready" && !this.current(run)) {
          run.invalidatedAt = "cleanup";
          throw conflict("清理期间任务候选已变化。");
        }
      } catch (error) {
        if (run.cleanup) run.cleanup.retryAt = Date.now() + 10_000;
        if (this.draining && run.state === "queued" && run.cleanup) {
          run.message = "停用前须恢复隔离工程。" + (error instanceof Error ? error.message : "请核对占用后重试。");
          this.save(run);
          return;
        }
        run.state = "failed";
        run.failureStage = "environment";
        if (run.report) run.report.environment = "failed";
        if (!retry) run.message = [run.message, run.cleanup ? "独立测试待恢复，将重试清理。" : "", error instanceof Error ? error.message : ""].filter(Boolean).join("\n");
      } finally { if (!retry) run.cleanupMs = Math.max(0, Date.now() - cleanupStart); }
    }
    // Only a live, pre-dispatch handshake failure can request this. Never replay a started test,
    // recover from the text of an old status file, or let a retry overtake a newer request.
    if (run.state === "failed" && !followup && !this.startProcess && !this.draining && !this.restartFence && !this.releasing && this.canAdvance(run) &&
        this.background.failedBeforeDispatch(run.id) && !unityPaused(this.store) && this.sameEditor(run) && this.attached(run)) {
      const rows = this.runs();
      const index = rows.findIndex(row => row.id === run.id);
      if (index >= 0 && !rows[index]!.canceled && !rows.slice(index + 1).some(row => same(run, row) || sameSnapshotScope(row, run))) {
        try { if (this.current(run)) followup = this.searchRecovery(run); }
        catch { /* A missing provider cannot authorize a retry. Keep the original failure. */ }
        if (followup) run.message = [run.message, "已按原冻结版本自动重排一次，运行号 " + followup.id + "。"].join("\n");
      }
    }
    this.save(run, followup);
  }

  private async advance(run: Run): Promise<void> {
    if (!this.canAdvance(run) || this.draining && run.state === "queued") return;
    const dir = this.directory(run);
    if (run.state === "queued" || run.state === "preparing") {
      const canceled = () => {
        const current = this.runs().find(row => row.id === run.id);
        if (!current || !pending(current)) return true;
        if (!current.canceled) return false;
        if (run.snapshot?.testSource && run.project) throw conflict("准备独立测试时验收已取消。");
        this.save({ ...current, state: "failed" });
        return true;
      };
      if (run.waitingEditor) {
        const editorWaitMs = (run.timings?.editorWaitMs ?? 0) + Math.max(0, Date.now() - (run.waitingEditorAt ?? run.preparingAt ?? Date.now()));
        run = { ...run, preparingAt: undefined, waitingEditor: undefined, waitingEditorAt: undefined, message: undefined, timings: { ...run.timings, editorWaitMs } };
      }
      const preparingAt = run.preparingAt ?? Date.now();
      const timings: NonNullable<PlaneUnityRun["timings"]> = { ...run.timings, ...(run.queuedAt !== undefined && { queueMs: preparingAt - run.queuedAt }) };
      let checkoutStart: number | undefined;
      try {
        if (canceled()) return;
        if (!this.current(run)) {
          run.invalidatedAt = run.state === "queued" ? "queue" : "preparing";
          throw conflict(run.executionSessionId ? "任务候选已换版或原执行会话已不可用，请核对当前提交后再排队。" : "工单已换版或已验收，请从最新交付重新排队。");
        }
        const recipe = await this.recipe(run);
        if (!this.canAdvance(run) || canceled()) return;
        if (!this.current(run)) {
          run.invalidatedAt = "preparing";
          throw conflict(run.executionSessionId ? "任务候选已换版或原执行会话已不可用，请核对当前提交后再排队。" : "工单已换版或已验收，请从最新交付重新排队。");
        }
        if (run.state === "queued") {
          if (this.draining || unityPaused(this.store) || needsBackground(run)) return;
          this.save({ ...run, state: "preparing", preparingAt, timings });
        }
        const test = batchTestName(run.method, run.mode);
        // Older persisted queue entries can have a screened commit but no packaging check.
        const entry = test ?? run.method;
        // A preceding queued test may have produced the first compiler diagnostic
        // after our preflight. Recheck before reserving or touching the live checkout.
        const recheck = run.snapshot?.testSource && (!run.dependencyCheck || run.dependencyCheck === "uncertain" && missingJsonReference(this.runs(), run));
        // Persisted candidates can predate the folder/asset meta check.
        if (teamTest(run) && run.fixtureChecked !== run.commit) {
          try { await this.checkTeamFixtures(run); }
          catch (error) {
            if (error instanceof UnityReviewFailure) throw error;
            throw new UnityReviewFailure("candidate", error instanceof Error ? error.message : "无法核实验收专用目录。");
          }
        }
        if (entry && (run.screenedCommit !== run.commit || !run.packagingChecked || recheck)) {
          const start = Date.now();
          try {
            const warning = await preflightFrozenTest(reviewRoot(run.path), run.commit, run.unityDirectory ?? "", entry,
              run.unityTestSource, run.framework?.required, run.additionalTests, run.orderTestAssembly ?? this.standaloneDependencies(run));
            if (run.snapshot?.testSource) run.dependencyCheck = warning ? "uncertain" : "checked";
            run = { ...run, screenedCommit: run.commit, packagingChecked: true };
          } catch (error) {
            if (error instanceof KitError) throw error;
            throw new UnityReviewFailure("candidate", error instanceof Error ? error.message : "冻结版本入口预检失败。");
          } finally { timings.preflightMs = (timings.preflightMs ?? 0) + Date.now() - start; }
        }
        if (!this.startProcess) {
          if (!recipe.args.includes("-batchmode")) throw new UnityReviewFailure("environment", "后台验收不允许打开普通 Unity 窗口。请提供可运行的 PlayMode 测试入口。");
          const warning = await this.background.reserve(run.id);
          if (!this.canAdvance(run) || canceled()) return;
          if (warning) {
            this.blockedUntil = Date.now() + 10_000;
            this.save({ ...run, state: "queued", preparingAt: undefined, message: warning });
            return;
          }
        }
        checkoutStart = Date.now();
        const cwd = await this.prepare(run, timings);
        timings.checkoutMs = Date.now() - checkoutStart;
        checkoutStart = undefined;
        if (!this.canAdvance(run) || canceled()) return;
        if (!this.current(run)) {
          run.invalidatedAt = "preparing";
          throw conflict(run.executionSessionId ? "准备期间任务候选已变化，请核对当前提交后再排队。" : "准备期间工单已换版，请从最新交付重新排队。");
        }
        // A restarted Host can finish an in-flight run, but cannot vouch for its original Editor.
        const fingerprint = editorStamp(run.editor);
        if (fingerprint) this.startedEditors.set(run.id, fingerprint);
        else this.startedEditors.delete(run.id);
        let kit: Kit | undefined;
        if (run.framework) {
          if (recipe.framework !== kitVersion || run.framework.id !== kitId) throw new KitError("框架版本已变化，请重新申请本版验收。");
          const start = Date.now();
          try { kit = await prepareKit(this.root()); }
          catch (error) { if (run.framework.required) throw error; }
          timings.frameworkMs = Date.now() - start;
          if (!this.canAdvance(run)) return;
          run.kitDigest = kit?.digest;
        }
        if (!run.recoveredFrom && run.sharing && (!run.framework || kit) && await this.tryReuse(run, cwd, recipe, preparingAt, timings)) return;
        if (!this.canAdvance(run)) return;
        if (!this.startProcess && test && !this.background.pid && !hasImportCache(cwd) &&
            this.background.resident.supports({ ...run, cwd })) {
          const begin = Date.now();
          this.save({ ...run, state: "preparing", project: cwd, preparingAt, timings, importing: true, message: "正在首次导入资源、编译脚本，尚未执行测试。" });
          try { await this.initialImport(run, cwd); }
          catch (error) {
            if (!this.canAdvance(run) || canceled()) return;
            throw new UnityReviewFailure("environment", "首次导入未完成，未启动测试。" + (error instanceof Error ? error.message : ""));
          } finally { timings.warmupMs = Date.now() - begin; }
          if (!this.canAdvance(run) || canceled()) return;
          const blocked = await this.background.reserve(run.id);
          if (!this.canAdvance(run) || canceled()) return;
          if (blocked) {
            this.blockedUntil = Date.now() + 10_000;
            this.save({ ...run, state: "queued", preparingAt: undefined, importing: undefined, timings, message: blocked });
            return;
          }
        }
        const spec = await this.launchSpec(run, cwd, recipe, kit);
        if (!this.canAdvance(run) || canceled()) return;
        if (!this.current(run)) {
          run.invalidatedAt = "preparing";
          throw conflict(run.executionSessionId ? "准备期间任务候选已变化，请核对当前提交后再排队。" : "准备期间工单已换版，请从最新交付重新排队。");
        }
        if (!this.background.owns(cwd)) lockEditor(cwd);
        const started = Date.now();
        this.save({ ...run, recipe: { kind: recipe.kind, waitForCompletion: recipe.waitForCompletion }, project: cwd,
          state: "opening", importing: undefined, preparingAt, started, launches: (run.launches ?? 0) + 1, timings, message: undefined });
        if (this.canAdvance(run) && !canceled()) {
          if (this.startProcess) this.startProcess(dir);
          else this.background.start(dir, run, spec);
        }
      } catch (error) {
        if (!this.canAdvance(run)) return;
        if (error instanceof EditorBusy) {
          this.save({ ...run, state: "queued", preparingAt: Date.now(), waitingEditorAt: Date.now(), waitingEditor: error.pid, message: error.message });
          return;
        }
        await this.finishRun({ ...run, state: "failed", timings: { ...timings, ...(checkoutStart !== undefined && timings.checkoutMs === undefined && { checkoutMs: Date.now() - checkoutStart }) }, failureStage: error instanceof UnityReviewFailure ? error.stage : error instanceof KitError || run.refs ? "environment" : undefined,
          message: error instanceof Error ? error.message.slice(0, 900) : "无法准备共享验收树。" });
      }
      return;
    }
    const status = read<UnityProcessState>(join(dir, "status.json"));
    const ownerFile = join(dir, "owner.json"), owner = read<{ pid: number; hostRunId?: string }>(ownerFile);
    const problem = this.background.error(run.id);
    if (problem) {
      await this.background.release("failure");
      await this.finishRun({ ...run, state: "failed", failureStage: "environment", message: problem.slice(0, 900) });
      return;
    }
    if (status?.editorPid && run.project && run.started && !this.startProcess && !this.background.pid) {
      const resident = this.background.status;
      this.background.metrics.update({ pid: status.editorPid, project: run.project, editor: run.editor, startedAt: resident.started ?? run.started,
        runnerPid: resident.pid ? undefined : owner?.pid, runId: run.id, logPath: resident.logPath ?? join(dir, "editor.log") });
    }
    if (status?.state === "ready" || status?.state === "failed") {
      if (!this.startProcess && this.background.busy) return;
      run.finalizingAt = Date.now();
      if (run.started) run.peakBytes = this.background.metrics.peakFor(run.id);
      run.report = processReport(run, status);
      if (this.background.status.runId === run.id) {
        run.instanceSince = this.background.status.started;
        run.resident = true;
      } else if (run.report?.execution) run.resident = run.report.execution !== "batch";
      else if (owner?.pid === process.pid && !this.startProcess) run.resident = false;
      if (run.canceled) {
        await this.background.release("canceled");
        await this.finishRun({ ...run, state: "failed", failureStage: "environment", awaitingRecord: undefined });
        return;
      }
      let { state, message } = status;
      let failureStage: PlaneUnityRun["failureStage"] = status.failureStage;
      const requiredAssembly = run.orderTestAssembly ?? run.snapshot?.testSource?.assembly;
      if (state === "ready" && requiredAssembly && (status.verifiedAssembly !== requiredAssembly ||
          run.orderTestAssembly && (!verifiedOrderTest({ ...run, image: status.image }) || run.recipe?.kind !== "sequence"))) {
        state = "failed";
        failureStage = "environment";
        message = "缺少本轮独立测试程序集的 NUnit 归属回执，请重新验收。";
        if (run.report) run.report.nunit = "unverified";
      }
      const recipe = run.recipe;
      if (recipe) {
        const verdict = await callPlugin(this.store, "unity", "unity.assessRun", () => {
          this.requireRun(run);
          const evidence = unityRunEvidence.safeParse(status.evidence);
          return { ...recipe, logicOnly: run.logicOnly, expectedChecks: run.expectedChecks, runnerFailed: status.state === "failed",
            evidence: evidence.success ? evidence.data : null };
        }).catch(() => undefined);
        if (!this.canAdvance(run)) return;
        if (!verdict) {
          await this.background.release("failure");
          await this.finishRun({ ...run, state: "failed", failureStage: "environment", awaitingRecord: undefined,
            message: "Unity 验收插件未能核对本轮结果。已保留原始证据，恢复插件后请重新核验。", image: status.image, video: status.video });
          return;
        }
        if (!verdict.ready) {
          state = "failed";
          // Legacy and new runners retain their detailed error text when available.
          message ??= evidenceError[verdict.reason];
        }
      }
      // A failed assertion does not poison an otherwise clean Editor. Require exactly the
      // same ownership, project, framework and version checks as a successful run.
      let retainFailed = state === "failed" && !failureStage && !run.canceled && run.report?.environment === "passed" &&
        !!run.report.pid && run.report.pid === this.background.status.pid && this.background.status.runId === run.id &&
        (run.report.nunit === "failed" || run.report.nunit === "passed" && run.report.assertions?.state === "failed" ||
          rejectedFrameClock(run, status) || rejectedOversizeChecks(run, status)) && !!recipe;
      if (state === "ready" || retainFailed) {
        try {
          if (status.image || status.evidence?.image) {
            const valid = status.image === status.evidence?.image && (status.visualAudit?.screenshots
              ? status.image === "png" && await verifiedScreenshots(dir, status.visualAudit)
              : this.savedImage({ ...run, image: status.image, visualAudit: status.visualAudit }));
            if (!valid) throw new UnityReviewFailure("environment", "截图或 GIF 与本轮回执不一致，请检查证据文件。");
          }
          const { source, directory, checkout, cwd } = this.runTree(run);
          if (!run.project || relative(cwd, run.project)) throw conflict("验收使用的 Unity 工程目录与这版验收记录不匹配。");
          this.assertSharedCheckout(source, checkout);
          if (reviewRef(checkout) !== run.commit || reviewBranch(checkout)) throw conflict("验收期间共享验收树的提交已变化。");
          if (retainFailed && (!this.background.owns(cwd) || !run.instanceSince || this.background.status.started !== run.instanceSince ||
              this.background.status.state !== "idle" || this.background.status.runId !== run.id || this.background.status.pid !== run.report?.pid))
            throw new UnityReviewFailure("environment", "收尾时无法核对本轮常驻 Editor 的归属。");
          if (this.background.owns(cwd)) {
            try { await checkLiveTree(checkout, cwd, run.commit); }
            catch (error) {
              if (error instanceof UnknownEditorOutput) throw error;
              if (!(error instanceof MaterialChanges)) throw new UnityReviewFailure("environment", error instanceof Error ? error.message : "验收树残留无法确认。");
              const recovery = await this.recoverMaterials(run, error);
              message = [message, recovery].filter(Boolean).join("\n");
              retainFailed = false;
            }
          }
          else await this.cleanCheckout(run, checkout, cwd, join(directory, "environment-recovery", run.id));
          if (run.framework && (run.framework.required || status.kitLoaded)) {
            if (!run.kitDigest || !status.kitLoaded) throw new UnityReviewFailure("environment", "未取得本轮框架加载回执，不能确认通过。");
            await kitReceipt(dir, { id: run.framework.id, digest: run.kitDigest }, run.id, run.commit, sequenceTestName(run.method)!, true);
            run.framework = { ...run.framework, loaded: true };
          }
          if (!this.canAdvance(run)) return;
          if (!this.current(run)) {
            run.invalidatedAt = "execution";
            throw conflict(run.executionSessionId ? "验收期间候选或会话已变化，原快照结果仅保留为历史。" : "验收期间工单已换版，画面保留为历史。");
          }
          if (run.snapshot && reviewRef(run.snapshot.worktree) !== run.snapshot.head &&
              (!await matchesWorkingSnapshot(run.snapshot.worktree, run.snapshot) || !this.current(run))) {
            run.invalidatedAt = "execution";
            throw conflict("基线变化后无法核实申报文件与原快照一致，请按当前版本重新验收。");
          }
        } catch (error) {
          state = "failed";
          retainFailed = false;
          if (teamTest(run) && error instanceof UnknownEditorOutput) {
            const failed: Run = { ...run, state, message, failureStage };
            recordTeamRecoveryFailure(failed, error);
            run.report = failed.report;
            ({ message, failureStage } = failed);
          } else {
            failureStage = error instanceof UnityReviewFailure ? error.stage : "environment";
            message = [message, error instanceof Error ? error.message : "无法核对运行版本。"].filter(Boolean).join("\n");
          }
        }
      }
      if (!this.canAdvance(run)) return;
      if ((state === "failed" && !retainFailed) || run.canceled) {
        if (run.report && run.resident) {
          run.report.released = true;
          run.report.reason ??= message;
          if (failureStage === "environment") run.report.environment = "failed";
        }
        await this.background.release(run.canceled ? "canceled" : "failure");
      } else if (state === "ready" && run.project && !this.startProcess && !this.background.owns(run.project) && !run.snapshot) {
        try { await publishStableAssemblies(this.checkInput(run), run.project); }
        catch { run.checkNote = "本轮未更新离线编译镜像。"; }
        if (!this.canAdvance(run)) return;
        if (!this.current(run)) { state = "failed"; failureStage = "environment"; message = "保存编译镜像时验收版本变化，已保留历史证据。"; }
      }
      if (state === "ready" && run.identity && run.project && this.sameEditor(run)) {
        await this.reuseCache.remember({ ...run, state, image: status.image, video: status.video, visualAudit: status.visualAudit }, dir);
        if (!this.canAdvance(run)) return;
        if (!this.current(run)) { state = "failed"; message = "验收候选已变化，请重新核对。"; }
      }
      // This records the decision at finalization, not whether a later request or memory
      // pressure has since retired the process. Legacy reports without proof stay unknown.
      const liveEditor = this.background.status;
      if (run.report?.pid && !run.report.released && (state === "ready" || retainFailed) && !this.releasing &&
          liveEditor.state === "idle" && liveEditor.runId === run.id && liveEditor.pid === run.report.pid &&
          liveEditor.started === run.instanceSince && this.background.owns(run.project)) run.report.released = false;
      await this.finishRun({ ...run, state, message, failureStage, image: status.image, video: status.video, visualAudit: status.visualAudit, awaitingRecord: undefined,
        timings: { ...run.timings, ...status.timings, ...(run.started !== undefined && status.timings?.editorMs === undefined && { editorMs: Date.now() - run.started }) } });
      return;
    }
    if (status && ["opening", "recording", "playing"].includes(status.state) &&
        (status.state !== run.state || status.message !== run.message || status.image !== run.image || status.video !== run.video || status.awaitingRecord !== run.awaitingRecord)) {
      this.save({ ...run, state: status.state, message: status.message, image: status.image, video: status.video,
        report: processReport(run, status), awaitingRecord: status.awaitingRecord });
    }
    // New runners share the Runtime PID. A live Runtime or an idle resident Editor says
    // nothing about whether this particular request is still being executed.
    const managed = !this.startProcess && (run.routeRevision !== undefined || owner?.hostRunId === run.id || owner?.pid === process.pid);
    if (this.background.activeRunId === run.id || !managed && (pidAlive(owner?.pid) || pidAlive(status?.editorPid))) return;
    if (!run.canceled && Date.now() - (run.started ?? 0) < 12_000) return;
    if (!this.canAdvance(run)) return;
    if (managed && this.background.status.runId === run.id) await this.background.release(run.canceled ? "canceled" : "failure");
    if (!existsSync(ownerFile) && !status && !run.canceled && (run.launches ?? 0) < 2 && this.current(run)) {
      if (!this.startProcess) {
        // Rebuild the trusted launch spec from the frozen record after a Host restart.
        this.save({ ...run, state: "queued", queuedAt: Date.now(), started: undefined, preparingAt: undefined, launches: 1, message: "重新核对中断的启动申请。" });
        return;
      }
      // The detached supervisor takes an exclusive on-disk claim before it opens Unity.
      let issued = run.recipe;
      // An earlier Host may have persisted the launch before it started a supervisor.
      if (!issued) {
        const recipe = await this.recipe(run);
        if (!this.canAdvance(run) || !this.current(run) || existsSync(ownerFile)) return;
        const { cwd } = this.runTree(run);
        await this.launchSpec(run, cwd, recipe);
        issued = { kind: recipe.kind, waitForCompletion: recipe.waitForCompletion };
        if (!this.canAdvance(run) || !this.current(run) || existsSync(ownerFile)) return;
      }
      this.save({ ...run, recipe: issued, started: Date.now(), launches: (run.launches ?? 0) + 1 });
      if (this.canAdvance(run)) this.startProcess(dir);
    } else {
      const followup = !managed && !run.canceled && owner && run.automated && !run.executionSessionId && !run.recoveredFrom && run.base && sequenceTestName(run.method) && this.current(run)
        ? this.crashRecovery(run) : undefined;
      const message = followup ? "运行进程已中断，Host 已按同一冻结提交自动重排一次。" : "运行进程已中断。请确认共享验收 Editor 已退出，再重试。";
      await this.finishRun({ ...run, state: "failed", failureStage: "environment", message, interrupted: owner && !this.startProcess && run.routeRevision !== undefined ? true : undefined,
        image: status?.image, video: status?.video, awaitingRecord: undefined }, followup);
    }
  }

  private searchRecovery(run: Run): Run | undefined {
    if (run.state !== "failed" || run.failureStage !== "environment" || !run.automated || !run.base || !run.method ||
        run.recoveredFrom || run.canceled || run.cleanup || run.invalidatedAt || run.reusedFrom || run.mode === "compile" ||
        !run.report?.released || run.report.nunit !== "unverified" || run.timings?.testReadyMs !== undefined || run.timings?.testMs !== undefined ||
        (run.report.execution !== "resident" && run.report.execution !== "reused")) return;
    const now = Date.now();
    return { ...this.crashRecovery(run), mode: run.mode, noGraphics: run.noGraphics, executionSessionId: run.executionSessionId,
      snapshot: run.snapshot, explicitRerun: run.explicitRerun, requestedAt: now, queuedAt: undefined, screeningAt: now,
      message: "Unity Search 启动异常，正在重新预检同一冻结版本。原运行号 " + run.id + "。" };
  }

  private crashRecovery(run: Run): Run {
    const { jobId, taskId, resultId, item, path, base, commit, submittedAt, tree, unityDirectory, key, editor, method, buildTarget, seconds, automated, expectedChecks } = run;
    return { jobId, taskId, resultId, item, path, base, commit, submittedAt, tree, unityDirectory, key, editor, method, buildTarget, seconds, automated, expectedChecks,
      ...(run.orderTestAssembly && { mode: run.mode, orderTestAssembly: run.orderTestAssembly, logicOnly: run.logicOnly }),
      workspaceId: run.workspaceId, additionalTests: run.additionalTests, sharing: run.sharing, criteriaHash: run.criteriaHash, framework: run.framework, unityTestSource: run.unityTestSource,
      refs: run.refs, requested: run.requested, requestSource: run.requestSource, routeRevision: run.routeRevision, backgroundAt: run.backgroundAt,
      id: randomUUID(), state: "queued", queuedAt: Date.now(), recoveredFrom: run.id, timings: { freezeMs: run.timings?.freezeMs } };
  }

  private runTree(run: Run) {
    const layout = resolveUnityLayout(run.path, run.base ?? run.commit, run.commit);
    if (!layout || run.unityDirectory !== undefined && run.unityDirectory !== layout.directory ||
        unityProjectKey(join(layout.root, layout.directory), this.root(), run.refs) !== run.key) {
      throw conflict("验收记录的 Unity 工程目录已变化，请从最新交付重新排队。");
    }
    const source = layout.root, directory = reviewProjectDirectory(this.root(), run.key, run.refs), checkout = join(directory, "worktree");
    if (run.refs) checkUnityVolume(directory, run.refs, layout.directory, run.id);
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

  // Standby may only recover recognized Editor outputs at the same detached commit.
  // Never switch HEAD, run a blanket clean, or reissue a historical test here.
  private async warmStandby(run: Run, signal: AbortSignal, validatingMove?: WarmProgress) {
    const authorized = () => {
      signal.throwIfAborted();
      this.requireTree(run);
      const workspace = run.workspaceId && this.store.getWorkspace(run.workspaceId);
      if (!workspace || workspace.archivedAt || !isAbsolute(run.path) || relative(workspace.path, run.path))
        throw conflict("常驻工程的工作区已移除或路径已变化，请重新选择。");
      if (this.restartFence || (!validatingMove && unityPaused(this.store)) || run.interrupted || !run.project ||
          !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(run.commit) || !run.tree ||
          run.buildTarget !== undefined && !Object.hasOwn(PLANE_UNITY_BUILD_TARGETS, run.buildTarget) ||
          run.noGraphics !== undefined && run.noGraphics !== true)
        throw conflict("无法确认上轮隔离工程的状态，请先完成一次后台验收。");
    };
    authorized();
    const { source, checkout, directory, cwd } = this.runTree(run);
    if (run.refs) {
      await prepareUnityVolume(directory, run.refs, false);
      await checkHydration({ directory, cwd });
      authorized();
    }
    if (relative(cwd, run.project!) || !withinReviewPath(source, run.path) || withinReviewPath(source, directory) || withinReviewPath(directory, source))
      throw conflict("常驻只允许打开已登记的隔离验收工程。");
    this.assertSharedCheckout(source, checkout);
    const version = /^m_EditorVersion:\s*([\w.]+)\s*$/m.exec(reviewGit(checkout, ["show", run.commit + ":" +
      [run.unityDirectory, projectVersionFile].filter(Boolean).join("/")]))?.[1];
    if (!version || !isAbsolute(run.editor) || !unityEditorCandidates(version).some(path => !relative(path, run.editor)) ||
        commitTree(checkout, run.commit) !== run.tree) throw conflict("无法核对隔离版本或本机安装的 Unity，请检查工程与 Editor 安装位置。");
    lockEditor(cwd);
    const legacy = await legacyFolderMeta(checkout, cwd, run.commit, run, this.directory(run));
    const inspect = () => legacy ? inspectEditorOutput(checkout, cwd, run.commit, false, legacy) : checkLiveTree(checkout, cwd, run.commit);
    try { await inspect(); }
    catch (error) {
      const verify = () => {
        authorized();
        this.assertSharedCheckout(source, checkout);
        lockEditor(cwd);
        if (reviewBranch(checkout) || reviewRef(checkout) !== run.commit) throw conflict("预热前隔离版本已变化。");
      };
      verify();
      const recovery = join(directory, "environment-recovery", "standby-" + randomUUID());
      if (teamTest(run)) {
        if (!(error instanceof UnknownEditorOutput)) throw error;
        await archiveTeamOutput(checkout, cwd, run.commit, recovery, verify, legacy, true);
      } else {
        const restored = await restoreTrackedEditorModifications(cwd, run.commit, join(recovery, "editor-modified"), { verify });
        if (!restored.length) throw error;
      }
      await inspect();
    }
    authorized();
    lockEditor(cwd);
    const target = { cwd, editor: run.editor, commit: run.commit, buildTarget: run.buildTarget, noGraphics: run.noGraphics };
    await this.background.warm(directory, target, signal, validatingMove);
    authorized();
    this.assertSharedCheckout(source, checkout);
    await inspect();
    authorized();
    if (!this.background.resident.canReuse(target)) throw conflict("预热完成时隔离工程或进程身份已变化。");
  }

  private async cleanCheckout(run: Run, checkout: string, cwd: string, recovery: string, before?: string): Promise<void> {
    this.requireTree(run);
    if (run.refs) await checkHydration({ directory: dirname(checkout), cwd });
    const { commit } = run;
    lockEditor(cwd);
    try {
      const previous = reviewRef(checkout);
      if (!previous) throw new Error("验收树没有有效的 Git 提交。");
      await clearUnityCheckoutIndexFlags(checkout);
      this.requireRun(run);
      const sparse = () => reviewGit(checkout, ["config", "--type=bool", "--get", "--default=false", "core.sparseCheckout"]).trim() === "true";
      // A subsequent personal request shares this same physical tree. Protect the last
      // team checkout across cancellation, process loss, and restart as well.
      const owner = this.runs().findLast(row => row.key === run.key && row.project && !row.reusedFrom && (row.started || row.importing || row.timings?.checkoutMs !== undefined));
      if (teamTest(run) || (owner && teamTest(owner) && !run.cleanup?.liveSync) || existsSync(join(dirname(checkout), "pending-editor-output.json"))) {
        if (sparse() || reviewBranch(checkout) || previous !== commit && previous !== owner?.commit && previous !== owner?.snapshot?.head && previous !== run.cleanup?.from)
          throw new UnknownEditorOutput("无法确认上轮验收树版本或归属，已保留现场。");
        const source = reviewRoot(run.path);
        this.assertSharedCheckout(source, checkout);
        const verify = () => {
          this.requireTree(run);
          lockEditor(cwd);
          if (reviewRef(checkout) !== previous || reviewBranch(checkout)) throw new UnknownEditorOutput("恢复期间验收树已换版。");
        };
        const library = relative(checkout, join(cwd, "Library")).replaceAll("\\", "/");
        const legacy = owner && owner.id !== run.id && owner.commit === previous
          ? await legacyFolderMeta(checkout, cwd, previous, owner, this.directory(owner)) : undefined;
        await archiveTeamOutput(checkout, cwd, previous, recovery, verify, legacy);
        verifyTree(checkout, library, previous);
        verify();
        if (previous !== commit) {
          await git(checkout, ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "checkout", "--detach", "--no-overwrite-ignore", "--no-recurse-submodules", commit], undefined, 180_000);
        }
        this.requireTree(run);
        lockEditor(cwd);
        const from = previous === commit ? before : previous;
        if (from && commitTree(checkout, from)) await restoreCheckoutLineEndings(checkout, from, commit, join(recovery, "checkout-line-endings"));
        verifyTree(checkout, library, commit);
        return;
      }
      const clean = async () => {
        this.requireTree(run);
        lockEditor(cwd);
        // Keep the import cache. Local settings, logs and all other residue are recreated by the next run.
        const library = relative(checkout, join(cwd, "Library")).replaceAll("\\", "/");
        const exclude = `/${library.replace(/[\\*?\[\]]/g, "\\$&")}/`;
        await git(checkout, ["-c", "core.fsmonitor=false", "clean", "-qffdx", "-e", exclude], undefined, 180_000);
        return library;
      };
      // Worktree add already detached HEAD. On reuse, preserve stat data only if the full
      // post-clean check passes. A changed attributes file still needs restart recovery.
      if (previous === commit && !sparse() && (!before || !commitTree(checkout, before) ||
          !reviewGit(checkout, ["diff", "--name-only", "--no-renames", "-z", before, commit, "--", ":(glob)**/.gitattributes"]))) {
        const library = await clean();
        try {
          verifyTree(checkout, library, commit);
          return;
        } catch (error) {
          if (!(error instanceof UnityReviewFailure || error instanceof HostError)) throw error;
          this.requireRun(run);
          lockEditor(cwd);
        }
      }
      this.requireTree(run);
      await git(checkout, ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "checkout", "--force", "--detach", "--no-recurse-submodules", commit], undefined, 180_000);
      this.requireRun(run);
      if (sparse()) {
        await git(checkout, ["-c", "core.hooksPath=/dev/null", "sparse-checkout", "disable"], undefined, 180_000);
        this.requireRun(run);
      }
      const from = previous === commit ? before : previous;
      if (from && commitTree(checkout, from)) await restoreCheckoutLineEndings(checkout, from, commit, join(recovery, "checkout-line-endings"));
      verifyTree(checkout, await clean(), commit);
    } catch (error) {
      if (error instanceof UnknownEditorOutput) throw new UnityReviewFailure("environment", error.message + "。该验收树已保留，核对改动后重试。");
      if (error instanceof UnityReviewFailure) throw error;
      throw new UnityReviewFailure("environment", `共享验收树清理失败：${error instanceof Error ? error.message : "无法恢复冻结提交"}`);
    }
  }

  private async prepare(run: Run, timings: NonNullable<PlaneUnityRun["timings"]>): Promise<string> {
    this.requireRun(run);
    const tree = this.runTree(run);
    const { source, directory, checkout, cwd, unityDirectory } = tree;
    if (!withinReviewPath(source, run.path) || withinReviewPath(source, directory) || withinReviewPath(directory, source)) {
      throw conflict("共享验收数据目录须在原 Git 仓库之外。");
    }
    if (run.refs) {
      await prepareUnityVolume(directory, run.refs, true);
      checkUnityVolume(directory, run.refs, unityDirectory, run.id);
      await checkHydration(tree);
      this.requireRun(run);
      if (!this.current(run) || this.runs().find(row => row.id === run.id)?.canceled) throw conflict("准备 ReFS 验收工程时申请已失效。");
      if (existsSync(checkout)) {
        this.assertSharedCheckout(source, checkout);
        if (reviewBranch(checkout)) throw conflict("ReFS 验收工程不在分离状态，可能存在未完成的快照克隆。已保留现场。");
      }
    }
    const previousPid = this.background.status.pid;
    run.preparedPid = undefined;
    if (previousPid) {
      const prepared = (reuseReason: string) => {
        run.preparedPid = previousPid;
        run.report = { reuseReason };
        return cwd;
      };
      const target = { ...run, cwd };
      const prior = this.background.owns(cwd) && reviewRef(checkout);
      const resident = this.background.resident;
      let reason = prior ? resident.reuseProblem({ ...target, commit: prior }) : "其他隔离工程或无法核实原版本。";
      const projection = projectedTest(run, false);
      if (run.snapshot?.testSource && (!projection || prior !== run.snapshot.head))
        reason = "独立测试基线或冻结入口与常驻版本不一致。";
      const compile = scriptCompile(run);
      if (prior && !reason && !compile && !resident.supports(target)) reason = resident.status.reason ?? "本轮需要单次批处理。";
      if (compile && prior === run.commit) reason = "本轮需要新的编译结果，未发生脚本换版。";
      if (prior && !reason) {
        let transitionStart: number | undefined;
        try {
          reason = "无法核对常驻工作树。";
          this.assertSharedCheckout(source, checkout);
          await checkLiveTree(checkout, cwd, prior);
          if (prior === run.commit) return prepared("常驻 Editor 已加载本轮版本。");
          const priorTree = commitTree(checkout, prior);
          reason = "无法核对两次冻结的文件树。";
          if (!compile && priorTree && priorTree === commitTree(checkout, run.commit) && await resident.repin(target, prior, async () => {
            this.requireRun(run);
            this.assertSharedCheckout(source, checkout);
            if (!this.current(run) || this.runs().find(row => row.id === run.id)?.canceled) throw conflict("快照已失效。");
            await repinLiveTree(checkout, cwd, prior, run.commit);
          })) return prepared("两次快照的文件内容相同，已更新常驻工程的版本记录。");
          const testSource = run.screenedCommit === run.commit && run.method?.startsWith("UnityTests.PlayMode.") ? run.unityTestSource : undefined;
          reason = "变更超出可换版范围，或无法核实脚本和资源。";
          const files = await liveChanges(checkout, cwd, prior, run.commit, testSource, projection);
          if (files) {
            transitionStart = Date.now();
            reason = "未能确认常驻 Editor 已加载新版本。";
          }
          if (files && await resident.transition(target, prior, files, async () => {
            this.requireRun(run);
            this.assertSharedCheckout(source, checkout);
            if (!this.current(run) || this.runs().find(row => row.id === run.id)?.canceled) throw conflict("换版申请已失效。");
            if (projection) this.armCleanup(run, cwd, prior, true);
            await syncLiveTree(checkout, cwd, prior, run.commit, files, testSource, projection);
            if ((projection || compile) && run.base) verifyScriptGuids(checkout, unityDirectory, run.base, run.commit);
          }, projection)) {
            reason = "换版后未通过工作树核验。";
            await checkLiveTree(checkout, cwd, run.commit);
            if (projection) return prepared("已在常驻 Editor 中加载并核对独立 EditMode 测试程序集。");
            if (compile) return prepared(`已在常驻 Editor 完成增量编译，核对了 ${files.length} 个变更脚本和本轮程序集。`);
            return prepared(files[0]!.startsWith("Packages/") ? "已在常驻 Editor 中更新并核对登记的嵌入包测试脚本。" :
              `已在常驻 Editor 中更新并核对 ${files.length} 个脚本或资源。`);
          }
        } catch { /* Report the failing stage, never raw Git output or Pipeline commands. */ }
        finally { if (transitionStart !== undefined) timings.transitionMs = Date.now() - transitionStart; }
      }
      run.report = { reuseReason: `未复用进程 ${previousPid}。${reason}` };
      await resident.release("incompatible");
      this.requireRun(run);
      if (!this.current(run) || this.runs().find(row => row.id === run.id)?.canceled) throw conflict("换版申请已失效。");
    } else if (!this.startProcess) run.report = { reuseReason: "准备工程时没有可用的常驻 Editor。" };
    const fresh = !lstatSync(checkout, { throwIfNoEntry: false });
    if (run.snapshot?.testSource) {
      if (!fresh) {
        this.assertSharedCheckout(source, checkout);
        if (reviewBranch(checkout)) throw conflict("独立测试不能覆盖已切换到分支的隔离工程。");
        lockEditor(cwd);
      }
      const from = fresh ? null : reviewRef(checkout);
      if (!fresh && !from) throw conflict("无法确认独立测试检出前的提交。");
      this.armCleanup(run, cwd, from ?? null);
    }
    if (fresh) {
      if (!run.refs) await mkdir(directory, { recursive: true });
      this.requireRun(run);
      if (relative(directory, realpathSync(directory))) throw conflict("共享验收路径不能指向其他目录。");
      const managed = this.useBaseline(run) ? await this.baselines.cache(run, tree) : undefined;
      this.requireTree(run);
      await createUnityCheckout(source, directory, unityDirectory, run.commit, run.refs, this.useBaseline(run) ? managed?.path : undefined);
      if (run.refs) checkUnityVolume(directory, run.refs, unityDirectory, run.id);
      this.requireRun(run);
    }
    this.assertSharedCheckout(source, checkout);
    if (!this.current(run)) throw conflict("候选已换版，已停止准备共享验收树。");
    const last = !fresh && this.runs().findLast(row => row.key === run.key && row.started && row.id !== run.id);
    if (last && last.interrupted) {
      try {
        await isolateInterruptedLibrary(checkout, cwd, () => {
          this.requireRun(run);
          this.assertSharedCheckout(source, checkout);
          lockEditor(cwd);
        });
      } catch (error) {
        throw new UnityReviewFailure("environment", error instanceof Error ? error.message : "上轮验收中断，无法安全隔离 Library。");
      }
    }
    // A restarted Host can find the new HEAD before checkout normalization was completed.
    const before = fresh ? undefined : this.runs().findLast((row) => row.key === run.key && row.started && row.commit !== run.commit)?.commit;
    await this.cleanCheckout(run, checkout, cwd, join(directory, "environment-recovery", run.id), before);
    // A script GUID rejection can occur after checkout and before the Editor is launched.
    // Record the actual owner only after the verified switch, never on a blocked attempt.
    run.project = cwd;
    this.requireRun(run);
    unityCwd(checkout, unityDirectory);
    if (!existsSync(join(cwd, projectVersionFile))) throw conflict("待验收版本没有 Unity 项目设置。");
    if (run.base && (run.mode === "compile" || batchTestName(run.method, run.mode))) verifyScriptGuids(checkout, unityDirectory, run.base, run.commit);
    if (!fresh && run.refs && this.useBaseline(run) && !lstatSync(join(cwd, "Library"), { throwIfNoEntry: false })) {
      const cache = await this.baselines.cache(run, tree);
      if (cache && this.useBaseline(run)) await hydrateBaseline(tree, cache, () => {
        this.requireTree(run);
        checkUnityVolume(directory, run.refs!, unityDirectory, run.id);
        this.assertSharedCheckout(source, checkout);
        lockEditor(cwd);
        verifyTree(checkout, relative(checkout, join(cwd, "Library")).replaceAll("\\", "/"), run.commit);
      });
    }
    return cwd;
  }

  private useBaseline(run: Run) {
    const settings = unitySettings(this.store);
    return !!run.refs && settings.refs?.id === run.refs.id && settings.autoBaseline;
  }
}
