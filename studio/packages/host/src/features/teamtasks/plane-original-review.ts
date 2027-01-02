import { createHash, randomUUID } from "node:crypto";
import { relative } from "node:path";
import { inTurn, isObjectId, taskManagement, type PlaneOriginalReview, type PlaneOriginalReviewAction, type PlaneReviewEvidence, type Session, type TaskResult } from "@amo-studio/protocol";
import type { PlatformHost } from "../../platform-host.js";
import { HostError, PENDING_DELIVERY_DECISION } from "../../core/shared.js";
import { git } from "../repository/git.js";
import { taskExecutionPermission } from "../../store/task-execution-permission.js";
import { unchangedOrderTrees } from "../../store/work-order.js";
import { reviewBranch, reviewGit, reviewRef, reviewRoot } from "../repository/review-repository.js";
import { fixturePaths, integrateReview, integrateReviewAsync, isFixtureFile, prepareReviewCommit, pushReview, reviewOrigin, ReviewBaseChanged, ReviewMergeConflict, type ReviewResolution, scanReview, switchReviewAsync, unchangedConflictPaths } from "./plane-original-review-git.js";
import { freezePlaneSelfTest, type PlaneOriginalSelfTest, type PlaneSelfTestSpec } from "./plane-original-self-test.js";
import { independentChanges, resolveUnityLayout } from "../unityproject/unity-layout.js";
import { literalDirectory } from "../unityproject/unity-project.js";
import type { FixtureHistory } from "./unity-fixtures.js";

const REVIEW_KEY = "plane-bot.original-review:";
const conflict = (message: string) => new HostError("conflict", message);
type Scope = { id: string; taskId: string; path: string; planHash: string; base: string; botId?: string; workspaceId?: string; plan?: string };
type Early = NonNullable<TaskResult["earlyUnity"]>;
export type ReviewedFile = ReviewResolution & { reason?: string };
type ConflictReview = {
  target: string; files: ReviewResolution[]; original: ReviewResolution[]; confirmedBy?: string; evidence?: ReviewedFile[];
  rechecked?: string[]; sameRounds?: number; recoveredAfterDecision?: true;
};
type ConflictAction = { sessionId: string; check: () => void } & ({ target: string; files: ReviewedFile[] } | { refresh: true });
type SavedReview = PlaneOriginalReview & { freezeMs?: number; scope: Scope; fixtures?: string[]; checkout?: string; integration?: string; pushedCommit?: string; deliveryPaths?: string[]; testAttempt?: string; testSpec?: PlaneSelfTestSpec; requiresCheckout?: boolean; localTip?: string; conflicts?: ConflictReview };
const branchRef = (name: string) => `refs/heads/${name}`;
const candidateRef = (scope: Scope, resultId: string, target: string) =>
  `refs/amo/plane-review/${scope.id}/${createHash("sha256").update(JSON.stringify([resultId, target])).digest("hex")}`;
const expectedLocal = (review: SavedReview) => review.localTip ?? review.target;
const retryablePreparation = (message?: string) => message === PENDING_DELIVERY_DECISION || message?.includes("执行任务仍在工作") ||
  message?.startsWith("请先验收直属任务并处理下辖未就绪工作") || message?.includes("fatal: pathspec");
const onBranch = (path: string, name?: string) => !!name && reviewBranch(path) === branchRef(name);
function failure(error: unknown): string {
  if (error instanceof HostError) return error.message;
  const detail = (error as { stderr?: string } | undefined)?.stderr?.trim() || (error instanceof Error ? error.message : "");
  return `无法操作本地 Git 仓库。请检查工作树和磁盘后重试。${detail ? `\n${detail.slice(0, 600)}` : ""}`;
}
const changedPaths = (result: TaskResult) => [...new Set(result.worktrees?.flatMap((tree) => tree.changedPaths ?? []))];

// A lead can answer a human review by clarifying scope without replacing any worker
// delivery. Do not infer this from the review text or merely from a new lead result id.
function sameWorkerSnapshot(previous: TaskResult, current: TaskResult) {
  const ids = previous.planeWorkerResultIds, next = current.planeWorkerResultIds;
  if (!ids?.length || next?.length !== ids.length || new Set(next).size !== ids.length || !next.every(id => ids.includes(id))) return false;
  const before = previous.worktrees?.[0], after = current.worktrees?.[0];
  return previous.worktrees?.length === 1 && current.worktrees?.length === 1 && !!before?.changeDigest &&
    after?.changeDigest === before.changeDigest && before.baseCommit === after.baseCommit && before.cwd === after.cwd;
}

async function nextConflict(path: string, target: string, files: ReviewResolution[], resultId: string,
  prior: ConflictReview | undefined, priorId: string | undefined, checked: Set<string>): Promise<ConflictReview> {
  if (!prior) return { target, files, original: files };
  const stable = await unchangedConflictPaths(path, prior.target, target, files);
  const original = files.map(file => stable.has(file.path) ? prior.original.find(old => old.path === file.path) ?? file : file);
  const same = files.length === prior.files.length && files.every(file => stable.has(file.path) &&
    prior.files.some(old => old.path === file.path && old.blob === file.blob));
  const sameRounds = same ? (prior.sameRounds ?? 1) + Number(resultId !== priorId) : 1;
  const rechecked = files.filter(file => stable.has(file.path) && prior.files.some(old => old.path === file.path &&
    old.blob === file.blob && (checked.has(file.path) || (resultId === priorId && prior.rechecked?.includes(file.path)))));
  return { target, files, original, sameRounds, rechecked: rechecked.map(file => file.path),
    ...(resultId === priorId && prior.target === target && prior.recoveredAfterDecision && { recoveredAfterDecision: true }) };
}

// Older Hosts could overwrite the review record while waiting for an answer. Only a
// private candidate pinned for this job and result can establish a prior comparison.
// Never carry over approval, a run or a report. Require the lead to review every file.
async function recoveredComparison(scope: Scope, resultId: string, target: string, files: ReviewResolution[]) {
  const refs = await git(scope.path, ["for-each-ref", "--count=64", "--sort=-creatordate",
    "--format=%(refname)%09%(objectname)%09%(parent)", "refs/amo/plane-review/" + scope.id + "/"]).catch(() => "");
  for (const row of refs.split(/\r?\n/)) {
    const [ref, commit, parent] = row.split("\t");
    if (!parent || !commit || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(parent) || ref !== candidateRef(scope, resultId, parent)) continue;
    const stable = await unchangedConflictPaths(scope.path, parent, target, files);
    if (!files.every(file => stable.has(file.path))) continue;
    const entries = await git(scope.path, ["ls-tree", "--full-tree", "-z", commit, "--", ...files.map(file => file.path)]).catch(() => "");
    const blobs = new Set(entries.split("\0"));
    if (files.every(file => blobs.has("100644 blob " + file.blob + "\t" + file.path))) return files.map(file => file.path);
  }
  return [];
}

function ordinaryVerification(scope: Scope, target: string, result: TaskResult) {
  return (target === scope.base && unchangedOrderTrees(scope.base, result.worktrees ?? [])) ||
    independentChanges(scope.path, scope.base, changedPaths(result), target);
}

export function orderTestInput(result: TaskResult) {
  if (!result.unityEditModeTest) return;
  if (!result.unityTestSource) throw conflict("缺少本版独立测试文件。");
  return { file: result.unityTestSource, assemblyReferences: result.unityEditModeTest.assemblyReferences, uiKit: result.unityEditModeTest.uiKit };
}

export function deliveryPolicy(scope: Scope, target: string, result: TaskResult) {
  const layout = resolveUnityLayout(scope.path, scope.base, target);
  const files = changedPaths(result);
  const ordinary = !!result.independentVerification && ordinaryVerification(scope, target, result);
  if (result.independentVerification && !ordinary) throw conflict("工程范围或外部依赖已变化，请重新提交并验证。");
  const required = !!layout && !ordinary && (!!result.planeBotVerification || !!result.unityEditModeTest || !!result.unityPlayModeTest || files.some(file =>
    file.startsWith(layout.directory ? layout.directory + "/" : "") && /^(Assets|Packages|ProjectSettings)\//.test(file.slice(layout.directory ? layout.directory.length + 1 : 0))));
  return fixturePaths(scope.path, target, required ? layout?.directory : undefined, files);
}

function needsCandidate(scope: Scope, result: TaskResult, commit: string) {
  if (result.independentVerification) {
    if (!ordinaryVerification(scope, commit, result)) throw conflict("交付已超出普通项目验证范围。");
    return false;
  }
  return !!resolveUnityLayout(scope.path, scope.base, commit);
}

const acceptanceFailure = (error: unknown) => `本地分支已指向验收提交，尚未完成正式验收。请核对并继续接入。${error instanceof Error ? `\n${error.message.slice(0, 600)}` : ""}`;
const needsEvidence = "这版没有可用于接入的验证记录。请重跑功能检查，或登记同版人工实测。";
// Older Host builds only attached commandLog to automatic evidence. Keep human records and require new receipts for automatic ones.
const manualEvidence = (review: SavedReview) => review.evidence?.commandLog === undefined ? review.evidence : undefined;
function automaticEvidence(review: SavedReview): PlaneReviewEvidence | undefined {
  const test = review.selfTest;
  const spec = review.testSpec;
  return spec?.checks.length && spec.commit === review.commit && spec.resultId === review.resultId && spec.planHash === review.scope.planHash &&
    test?.state === "passed" && test.verification?.specId === spec.id && test.verification.commit === spec.commit ? test.evidence : undefined;
}
const eligibleEvidence = (review: SavedReview) => manualEvidence(review) ?? automaticEvidence(review);
const integrationText = (commit: string, evidence: PlaneReviewEvidence, preserveLocal?: boolean) =>
  `${preserveLocal ? "仅推送远端业务提交" : "通过并接入本地提交"} ${commit}\n环境：${evidence.environment}\n已测：${evidence.tested}\n未测：${evidence.untested || "无记录"}`;

export class PlaneOriginalReviews {
  private readonly pushing = new Set<string>();
  private readonly acting = new Map<string, Promise<void>>();
  private readonly launchingTests = new Set<Promise<void>>();

  get busy(): boolean { return !!(this.acting.size || this.pushing.size || this.preparing.size || this.launchingTests.size); }

  async drain(): Promise<void> {
    await Promise.allSettled(this.acting.values());
    await Promise.allSettled([...this.preparing.values()].map(row => row.operation));
    await Promise.allSettled(this.launchingTests);
  }

  assertPushComplete(taskId: string, resultId: string): void {
    const saved = this.read(taskId);
    if (saved?.resultId === resultId && saved.integration && !saved.pushedCommit) throw conflict("尚未确认远端推送，请先继续接入。");
  }

  pushedCommit(taskId: string, resultId: string): string | undefined {
    const saved = this.read(taskId);
    return saved?.resultId === resultId ? saved.pushedCommit : undefined;
  }
  private readonly preparing = new Map<string, { key?: string; operation: Promise<void> }>();

  constructor(private readonly host: PlatformHost<"orchestration">, private readonly changed: (id: string) => void, private readonly selfTests?: PlaneOriginalSelfTest,
    private readonly unityProof?: (scope: Scope, resultId: string, commit: string) => PlaneReviewEvidence | undefined,
    private readonly reportedCandidate?: (scope: Scope, result: TaskResult, files: ReviewResolution[]) => string | undefined,
    private readonly earlyReview?: {
      match(result: TaskResult): Early | undefined;
      bind(result: TaskResult, early: Early): void;
    }) {}

  /** The worker may only freeze under a private ref. Do not replace a previous integration or conflict review. */
  async prepareEarly(scope: Scope, result: TaskResult, early: Early, check: () => void) {
    const saved = this.read(scope.taskId);
    if (!saved?.branch || saved.scope.id !== scope.id || saved.scope.planHash !== scope.planHash ||
        saved.checkout || saved.integration || saved.conflicts || saved.requiresCheckout)
      throw conflict("须由总主控汇总后核对目标分支或冲突。");
    const branch = saved.branch, local = reviewRef(scope.path, branchRef(branch));
    if (!local) throw conflict("读不到开发分支。");
    const remote = await reviewOrigin(scope.path, branch), target = remote ?? local;
    const projected = result.unityEditModeTest ? result : { ...result, unityPlayModeTest: early.method };
    const fixtures = deliveryPolicy(scope, target, projected);
    if (remote && target !== scope.base && JSON.stringify(fixtures) !== JSON.stringify(deliveryPolicy(scope, scope.base, projected)))
      throw conflict("远端的验收专用目录已变化。");
    const verify = () => {
      check();
      const current = this.read(scope.taskId);
      if (current?.branch !== branch || current.integration || current.checkout || current.conflicts ||
          reviewRef(scope.path, branchRef(branch)) !== local) throw conflict("目标开发分支或接入状态已变化。");
    };
    verify();
    const commit = await prepareReviewCommit(scope.path, result.worktrees ?? [], target, candidateRef(scope, early.candidateId, target), verify, fixtures, !!remote, undefined, orderTestInput(result));
    verify();
    return { commit, target, local, branch, remote: !!remote };
  }

  earlyPinned(scope: Scope, early: Early) {
    const pin = early.pin, saved = this.read(scope.taskId);
    return !!pin && saved?.scope.id === scope.id && saved.scope.planHash === scope.planHash && saved.branch === pin.branch &&
      !saved.integration && !saved.checkout && !saved.conflicts && reviewRef(scope.path, branchRef(pin.branch)) === pin.local &&
      reviewRef(scope.path, candidateRef(scope, early.candidateId, pin.target)) === pin.commit;
  }

  private evidence(review: SavedReview) {
    return eligibleEvidence(review) ?? (review.commit ? this.unityProof?.(review.scope, review.resultId, review.commit) : undefined);
  }

  /** callerSessionId: the root lead's management session starting or reporting its bot verification from its own turn. */
  assertUnityCandidate(scope: Scope, resultId: string, commit: string, callerSessionId?: string): void {
    this.latest(scope, resultId);
    const review = this.read(scope.taskId);
    if (!review?.commit || !review.target || review.resultId !== resultId || review.commit !== commit || review.scope.planHash !== scope.planHash ||
        review.integration || reviewRef(scope.path, branchRef(review.branch)) !== expectedLocal(review)) {
      throw conflict("工单或目标分支已换版，请先准备最新验收提交。");
    }
    this.host.orchestration.assertUserAcceptance(scope.taskId, resultId, callerSessionId);
  }

  freezeDuration(taskId: string, resultId: string, commit: string) {
    const row = this.read(taskId);
    return row?.resultId === resultId && row.commit === commit ? row.freezeMs : undefined;
  }

  private read(id: string): SavedReview | undefined {
    const row = this.host.store.getKv(REVIEW_KEY + id);
    return row ? JSON.parse(row.value) as SavedReview : undefined;
  }

  fixtureHistory(scope: Scope, viewer: string, branch?: string, delivered?: (id: string, sent: TaskResult, commit: string) => boolean) {
    if (!scope.workspaceId || !branch) return [];
    // Filter out deliveries without fixtures before limiting the metadata lookup.
    const orders = this.host.store.db.prepare(`SELECT id, root_task_id, approved_plan_hash, sent_result_id,
      CASE WHEN json_valid(item_data) THEN json_extract(item_data, '$.title') END AS title FROM plane_bot_jobs
      WHERE viewer_id = ? AND workspace_id = ? AND planned_project_path = ? AND start_branch = ?
      AND id <> ? AND sent_result_id IS NOT NULL AND root_task_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM kv WHERE key = '${REVIEW_KEY}' || plane_bot_jobs.root_task_id
        AND json_valid(value) AND json_array_length(value, '$.fixtures') > 0
        AND (json_extract(value, '$.state') = 'integrated' OR (json_extract(value, '$.state') = 'ready'
          AND EXISTS (SELECT 1 FROM json_each(kv.value, '$.fixtures') AS dir, json_each(kv.value, '$.deliveryPaths') AS file
            WHERE instr(file.value, dir.value || '/') = 1))))
      ORDER BY rowid DESC LIMIT 12`)
      .all(viewer, scope.workspaceId, scope.path, branch, scope.id) as Array<{ id: string; root_task_id: string; approved_plan_hash: string; sent_result_id: string; title?: string }>;
    const commits: FixtureHistory[] = [];
    for (const job of orders) {
      const record = this.read(job.root_task_id);
      if ((record?.state === "integrated" || record?.state === "ready") && isObjectId(record.commit) && record.fixtures?.length && record.branch === branch &&
          record.scope.id === job.id && record.scope.taskId === job.root_task_id && record.scope.workspaceId === scope.workspaceId &&
          record.scope.path === scope.path && record.scope.planHash === job.approved_plan_hash && record.resultId === job.sent_result_id &&
          !commits.some(row => row.commit === record.commit)) {
        // A newer delivery on the same card may name a different fixture.
        const sent = this.host.orchestration.results(job.root_task_id).find(row =>
          row.id === job.sent_result_id && row.taskId === job.root_task_id && row.planePlanHash === job.approved_plan_hash);
        // Automatic Git delivery keeps the frozen review ready. Only the exact accepted, published
        // result can supply a reference. Never use it as a receipt for the new order.
        const file = sent?.unityTestSource?.replaceAll("\\", "/");
        const method = sent?.unityEditModeTest?.method ?? sent?.unityPlayModeTest;
        let frozenRef: string | undefined;
        if (record.state === "ready") {
          if (!sent || sent.state !== "accepted" || sent.managerTaskId || sent.withdrawn || sent.reopened || sent.manuallyCompletedAt ||
              record.integration || !record.scope.base || !file || !isFixtureFile(file, record.fixtures) || !record.deliveryPaths?.includes(file)) continue;
          const pushed = this.host.store.getKv(`plane-delivery-push:${job.id}:${sent.id}`);
          const tree = sent.worktrees?.find(t => t.changeDigest && t.baseCommit === record.scope.base && (!t.workspaceId || t.workspaceId === scope.workspaceId) &&
            t.changedPaths?.includes(file) && !!t.cwd && (!pushed || pushed.value === t.cwd));
          if (!tree) continue;
          // A fixture-only delivery leaves the branch unchanged and has no push marker.
          // Check its private ref asynchronously with the other bounded Git reads.
          if (!pushed) {
            const paths = new Set(record.deliveryPaths);
            if (sent.worktrees?.length !== 1 || !method || !sent.planeBotVerification?.documentId ||
                !isObjectId(record.target) || record.target === record.commit ||
                paths.size !== new Set(tree.changedPaths).size || !tree.changedPaths?.every(p => literalDirectory(p) && paths.has(p) && isFixtureFile(p, record.fixtures!)) ||
                (sent.unityEditModeTest && (sent.unityPlayModeTest || paths.size !== 1 || !("/" + file).endsWith("/" + sent.unityEditModeTest.file)))) continue;
            frozenRef = candidateRef(record.scope, sent.id, record.target);
          }
          if (!delivered?.(job.id, sent, record.commit)) continue;
        }
        commits.push({ commit: record.commit, file, method, ...(frozenRef && { frozenRef }),
          ...(sent?.unityEditModeTest && { editMode: true }), ...(typeof job.title === "string" && { title: job.title.slice(0, 180) }) });
      }
      if (commits.length === 3) break;
    }
    return commits;
  }

  private save(review: SavedReview, notify = true): void {
    this.host.store.setKv(REVIEW_KEY + review.scope.taskId, JSON.stringify(review));
    if (notify) this.changed(review.scope.id);
  }

  active(taskId: string): boolean {
    const saved = this.read(taskId);
    return !!saved && onBranch(saved.scope.path, saved.checkout);
  }

  /** The saved integration is scoped to the latest accepted delivery and its original repository. */
  integratedDelivery(scope: { id: string; taskId: string; planHash: string; path: string }, resultId: string) {
    const saved = this.read(scope.taskId);
    if (saved?.state !== "integrated" || saved.integration || saved.resultId !== resultId || saved.scope.id !== scope.id ||
        saved.scope.planHash !== scope.planHash || saved.scope.path !== scope.path || !saved.branch || !saved.commit) return;
    return { branch: saved.branch, commit: saved.integrationCommit ?? saved.commit };
  }

  /** Preview the same path filter as integrate, bound to the frozen review rather than the live index. */
  private fixtureFiles(saved: SavedReview) {
    if (!saved.fixtures?.length || !saved.commit) return [];
    // Older integrations replaced deliveryPaths with the filtered paths. Use the matching
    // frozen delivery for those entries, never the current checkout or a newer submission.
    const result = saved.integrationCommit && this.host.orchestration.results(saved.scope.taskId)
      .find(r => r.id === saved.resultId && r.planePlanHash === saved.scope.planHash);
    const paths = result ? changedPaths(result) : saved.deliveryPaths ?? [];
    return paths.filter(file => isFixtureFile(file, saved.fixtures!));
  }

  fixtureScope(scope: Scope, resultId: string, commit: string) {
    const saved = this.read(scope.taskId);
    if (!saved?.fixtures?.length || !saved.deliveryPaths || saved.scope.id !== scope.id || saved.scope.planHash !== scope.planHash ||
        saved.resultId !== resultId || saved.commit !== commit || saved.state !== "ready") return;
    const fixtures = this.fixtureFiles(saved).length;
    if (!fixtures) return;
    const business = saved.deliveryPaths.filter(file => !isFixtureFile(file, saved.fixtures!)).length;
    return `本次交付有 ${fixtures} 个验收专用文件，另有 ${business} 个文件。Studio 正式接入时会排除验收专用文件的改动，保留完整验收版本供复查。接入前仍会检查生产引用和目标分支。`;
  }

  containsIntegratedDelivery(scope: { id: string; taskId: string; planHash: string; path: string }, resultId: string): boolean {
    const saved = this.integratedDelivery(scope, resultId);
    const head = saved && reviewRef(scope.path, branchRef(saved.branch));
    if (!head) return false;
    try { reviewGit(scope.path, ["merge-base", "--is-ancestor", saved.commit, head]); return true; }
    catch { return false; }
  }

  developmentBranch(path: string, useWorktree: boolean): string | null {
    const current = reviewBranch(path);
    if (!current?.startsWith("refs/heads/amo/review/")) return current ?? "HEAD";
    if (!useWorktree) return null;
    const jobId = current.split("/")[4];
    if (!jobId) return null;
    const owner = this.host.store.db.prepare("SELECT root_task_id FROM plane_bot_jobs WHERE id = ?").get(jobId) as { root_task_id: string | null } | undefined;
    const saved = owner?.root_task_id ? this.read(owner.root_task_id) : undefined;
    return saved?.checkout && current === branchRef(saved.checkout) ? branchRef(saved.branch) : null;
  }

  remember(scope: Scope, startBranch?: string): void {
    const saved = this.read(scope.taskId);
    if (saved?.scope.planHash === scope.planHash) return;
    const ref = this.developmentBranch(scope.path, true);
    const branch = startBranch ?? (ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : "");
    this.save({ scope, resultId: "", branch, target: null, state: "pending" }, false);
  }

  view(scope: Scope, latest?: string): PlaneOriginalReview | undefined {
    const saved = this.read(scope.taskId);
    if (!saved || saved.scope.planHash !== scope.planHash) {
      if (latest) return { resultId: latest, branch: "", target: null, state: "pending", message: "请选择开发分支，准备验收版本。" };
      return;
    }
    const { scope: _, fixtures: _fixtures, localTip: _tip, conflicts: _conflicts, checkout, integration, requiresCheckout, deliveryPaths: _paths, testAttempt: _attempt, testSpec: _spec, ...view } = saved;
    if (latest === saved.resultId && saved.scope.id === scope.id) {
      const fixtures = this.fixtureFiles(saved);
      if (fixtures.length) view.fixtureFiles = fixtures;
    }
    view.evidence = this.evidence(saved);
    view.evidenceSource = view.evidence ? manualEvidence(saved) ? "manual" : automaticEvidence(saved) ? "automatic" : "unity" : undefined;
    if (view.selfTest?.state === "passed" && !automaticEvidence(saved)) {
      view.selfTest = { ...view.selfTest, state: "unverified", message: "旧版自测没有预先固定功能检查，请重跑这版自测或登记同版人工实测。",
        ...(view.selfTest.evidence ? { evidence: { ...view.selfTest.evidence, tested: "本轮未确认功能检查通过。" } } : {}) };
    }
    const canReturn = onBranch(scope.path, checkout);
    if (latest !== view.resultId && !canReturn && !integration) return latest ? { resultId: latest, branch: view.branch, target: null, state: "pending" } : undefined;
    if (integration) return { ...view, canReturn, state: "integrating", needsCheckoutConfirmation: view.integrationCommit && !requiresCheckout ? reviewRef(scope.path, branchRef(view.branch)) !== view.integrationCommit : !onBranch(scope.path, view.branch) || reviewRef(scope.path) !== (view.integrationCommit ?? view.commit) };
    if (view.target && view.state !== "integrated" && reviewRef(scope.path, branchRef(view.branch)) !== expectedLocal(saved)) {
      return { ...view, canReturn, state: "stale", message: "开发分支已前进。旧证据仍可查看，请准备最新版本并复测。" };
    }
    return { ...view, canReturn, state: canReturn ? "testing" : view.state === "testing" ? "ready" : view.state };
  }

  private latest(scope: Scope, resultId: string): TaskResult {
    const result = this.host.orchestration.results(scope.taskId).at(-1);
    if (result?.id !== resultId || result.planePlanHash !== scope.planHash || result.state !== "submitted") throw conflict("交付已换版或已处理，请刷新工单。");
    return result;
  }

  private async checkAcceptance(scope: Scope, resultId: string, callerSessionId?: string) {
    const service = this.host.orchestration;
    if (service.assertUserAcceptanceAsync) await service.assertUserAcceptanceAsync(scope.taskId, resultId, callerSessionId);
    else service.assertUserAcceptance(scope.taskId, resultId, callerSessionId);
  }

  /** A background scan can outlive the selected review, the permission or the Host itself. */
  private checkSaved(review: SavedReview): void {
    const { taskId } = review.scope;
    if (this.host.stopping || this.host.store.db.isOpen === false) throw conflict("工作台正在关闭，请稍后重试。");
    this.host.assertPlatformAvailable?.(taskId);
    this.host.requireTeamTasks?.();
    const current = this.read(taskId);
    // A running self-test can link its task/session or finish while Git is scanning.
    // Preserve that progress only for the same attempt and unchanged acceptance evidence.
    const before = review.selfTest, after = current?.selfTest;
    if (review.testAttempt && current?.testAttempt === review.testAttempt && before?.state === "running" && after &&
        (!before.taskId || before.taskId === after.taskId) && (!before.sessionId || before.sessionId === after.sessionId) &&
        JSON.stringify(eligibleEvidence(current)) === JSON.stringify(eligibleEvidence(review)) &&
        JSON.stringify(current) === JSON.stringify({ ...review, selfTest: after })) {
      review.selfTest = after;
      return;
    }
    if (JSON.stringify(current) !== JSON.stringify(review)) throw conflict("核对期间验收版本或证据已变化，请刷新后重试。");
  }

  // The shared checkout may be attributed to a read-only reviewer. Require a fresh
  // accepted delivery from a writing card on this exact tree, not just a new lead id.
  private recheckedPaths(result: TaskResult, priorId: string | undefined): Set<string> {
    const checked = new Set<string>();
    if (!priorId || priorId === result.id || result.worktrees?.length !== 1) return checked;
    const previous = this.host.orchestration.results(result.taskId).at(-2);
    if (previous?.id !== priorId || previous.state !== "returned" || previous.reviewedBy || previous.userReview ||
        previous.planePlanHash !== result.planePlanHash || !previous.planeBotVerification || previous.planeBotVerification.documentId ||
        !previous.planeWorkerResultIds?.length) return checked;
    const tree = result.worktrees[0]!;
    const fresh = new Set(result.planeWorkerResultIds?.filter(id => !previous.planeWorkerResultIds!.includes(id)));
    if (!fresh.size) return checked;
    for (const worker of taskManagement(this.host.store.listTasks(), result.taskId).descendants) {
      if (worker.lead || taskExecutionPermission(this.host.store, worker.id) !== "workspace-write") continue;
      const delivery = this.host.orchestration.results(worker.id).at(-1);
      if (delivery?.state !== "accepted" || !fresh.has(delivery.id) || delivery.planePlanHash !== result.planePlanHash) continue;
      for (const evidence of delivery.worktrees ?? []) {
        if (evidence.baseCommit === tree.baseCommit && evidence.cwd === tree.cwd && evidence.changeDigest === tree.changeDigest)
          for (const file of evidence.changedPaths ?? []) checked.add(file);
      }
    }
    return checked;
  }

  conflictReview(scope: Scope, resultId: string) {
    const row = this.read(scope.taskId);
    if (!row?.conflicts || row.scope.taskId !== scope.taskId || row.scope.planHash !== scope.planHash || row.scope.id !== scope.id || row.resultId !== resultId ||
        row.scope.base !== scope.base || row.scope.path !== scope.path || row.integration || row.state !== "blocked" || row.target !== row.conflicts.target) return;
    const { files, target, original, recoveredAfterDecision } = row.conflicts;
    const unchanged = files.filter(file => !original.some(prev => prev.path === file.path && prev.blob !== file.blob)).map(file => file.path);
    const revised = !unchanged.length;
    const sameRounds = row.conflicts.sameRounds ?? 1;
    // Never skip a human return to pick an older failed run. If origin moved while a
    // reported submission was awaiting final review, its own run takes precedence.
    if (!revised && files.length) {
      const results = this.host.orchestration.results(scope.taskId);
      const latest = results.at(-1);
      if (latest?.id !== resultId || latest.state !== "submitted" || latest.planePlanHash !== scope.planHash) return;
      const source = latest.planeBotVerification?.documentId ? latest : results.at(-2);
      if (source?.planeBotVerification?.documentId && source.planePlanHash === scope.planHash && !source.withdrawn && !source.reopened &&
          (source === latest || source.state === "returned") &&
          files.every(f => source.worktrees?.some(t => t.baseCommit === scope.base && t.changedPaths?.includes(f.path)))) {
        const automaticReturn = source !== latest && !source.reviewedBy && !source.userReview;
        if (automaticReturn) {
          // Legacy test-only repairs on the exact same target predate stored run receipts.
          const frozen = reviewRef(scope.path, candidateRef(scope, source.id, target));
          if (frozen && this.cachedParent(scope.path, frozen) === target) {
            const entries = this.cachedLsTree(reviewRoot(scope.path), frozen, files.map(f => f.path));
            if (files.every(f => entries.includes("100644 blob " + f.blob + "\t" + f.path))) return { files, target, revised, recoveredAfterDecision, priorCandidate: frozen, sameRounds, canResolve: true, needsReason: [] };
          }
        }
        const comparable = source === latest || automaticReturn || sameWorkerSnapshot(source, latest);
        const tested = comparable && this.reportedCandidate?.(scope, source, files);
        if (tested && this.matchesReportedCandidate(scope, source.id, tested, target, files))
          return { files, target, revised, recoveredAfterDecision, priorCandidate: tested, sameRounds, canResolve: true,
            needsReason: files.map(file => file.path) };
      }
    }
    const canResolve = unchanged.every(path => row.conflicts!.rechecked?.includes(path));
    return { files, target, revised, recoveredAfterDecision, sameRounds, canResolve, needsReason: canResolve ? unchanged : [] };
  }

  private readonly parentCache = new Map<string, string>();
  private readonly lsTreeCache = new Map<string, readonly string[]>();

  private cachedParent(cwd: string, sha: string): string | null {
    const key = `${cwd}\0${sha}`;
    const hit = this.parentCache.get(key);
    if (hit) return hit;
    const parent = reviewRef(cwd, sha + "^");
    if (parent) {
      if (this.parentCache.size >= 256) this.parentCache.delete(this.parentCache.keys().next().value!);
      this.parentCache.set(key, parent);
    }
    return parent;
  }

  private cachedLsTree(root: string, sha: string, paths: readonly string[]): readonly string[] {
    if (!paths.length) return [];
    const key = `${root}\0${sha}\0${paths.join("\0")}`;
    const hit = this.lsTreeCache.get(key);
    if (hit) return hit;
    const entries = reviewGit(root, ["--literal-pathspecs", "ls-tree", "-z", sha, "--", ...paths]).split("\0");
    if (this.lsTreeCache.size >= 256) this.lsTreeCache.delete(this.lsTreeCache.keys().next().value!);
    this.lsTreeCache.set(key, entries);
    return entries;
  }

  private matchesReportedCandidate(scope: Scope, resultId: string, tested: string, target: string, files: ReviewResolution[]) {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tested)) return false;
    const parent = this.cachedParent(scope.path, tested);
    if (!parent || reviewRef(scope.path, candidateRef(scope, resultId, parent)) !== tested) return false;
    try {
      const root = reviewRoot(scope.path), paths = files.map(file => file.path);
      const entries = (ref: string) => new Set(this.cachedLsTree(root, ref, paths));
      const frozen = entries(tested), before = entries(parent), now = parent === target ? before : entries(target);
      const identical = new Set([...before].filter(row => row.startsWith("100644 blob ") && now.has(row)).map(row => row.slice(row.indexOf("\t") + 1)));
      return files.every(file => identical.has(file.path) && frozen.has("100644 blob " + file.blob + "\t" + file.path));
    } catch { return false; }
  }

  prepare(scope: Scope, resultId: string, branch?: string, automatic = false, action?: ConflictAction): Promise<void> {
    const applying = this.acting.get(scope.taskId);
    if (applying) {
      if (!automatic) return Promise.reject(conflict("正在处理这版验收操作，请稍候。"));
      return applying.catch(() => {}).then(() => this.host.stopping ? undefined : this.prepare(scope, resultId, branch, automatic, action));
    }
    const running = this.preparing.get(scope.id);
    const key = automatic && !action ? JSON.stringify([scope.taskId, scope.planHash, scope.path, scope.base, resultId, branch]) : undefined;
    if (running && key && running.key === key) return running.operation;
    // Coalesce identical automatic requests only. A later delivery still gets its own
    // version checks, including when preparation of a superseded candidate rejected.
    const prepare = () => this.prepareVersion(scope, resultId, branch, automatic, action);
    const operation = (running ? running.operation.then(prepare, prepare) : prepare()).finally(() => {
      if (this.preparing.get(scope.id)?.operation === operation) this.preparing.delete(scope.id);
    });
    this.preparing.set(scope.id, { key, operation });
    return operation;
  }

  private async prepareVersion(scope: Scope, resultId: string, branch?: string, automatic = false, action?: ConflictAction): Promise<void> {
    const start = performance.now();
    const result = this.latest(scope, resultId);
    let saved = this.read(scope.taskId);
    if (saved?.scope.planHash !== scope.planHash) {
      if (automatic) return;
      saved = undefined;
    }
    // Older Hosts landed locally before discovering a divergent origin. Rebuild only on a
    // definite pre-push rejection, never on an ambiguous transport error or confirmed push.
    const recover = !!saved?.integration && !saved.pushedCommit && saved.resultId === resultId &&
      !saved.checkout && !saved.requiresCheckout && saved.message?.includes("缺少本地基线提交") &&
      reviewRef(scope.path, branchRef(saved.branch)) === (saved.integrationCommit ?? saved.commit);
    if (saved?.integration && (!recover || this.pushing.has(scope.taskId) || branch && branch !== saved.branch)) throw conflict("请先恢复上一次接入操作。");
    if (saved && onBranch(scope.path, saved.checkout)) return;
    const confirmation = action && "files" in action ? action : undefined;
    if (confirmation) {
      const pending = this.conflictReview(scope, resultId);
      if (!pending || !pending.canResolve || pending.target !== confirmation.target || pending.files.length !== confirmation.files.length ||
          !pending.files.every(file => confirmation.files.some(row => row.path === file.path && row.blob === file.blob))) {
        throw conflict("请先让原执行卡按远端版本修复并重新交付，再逐项核对最新冲突文件和内容标识。");
      }
      if (pending.needsReason.some(path => !confirmation.files.find(file => file.path === path)?.reason?.trim())) {
        throw conflict("请在每个未改写文件的 reason 中说明保留了哪些远端逻辑、工单改动和核对依据。");
      }
    }
    action?.check();
    const assertEvidence = async () => {
      action?.check();
      await this.checkAcceptance(scope, resultId, action?.sessionId);
      // The current lead can be replaced while the worker checks the tree. Recheck before touching a candidate ref.
      action?.check();
    };
    const selected = branch || saved?.branch || "";
    if (automatic && !selected) return;
    if (selected.startsWith("-") || selected.startsWith("amo/review/") || selected.length > 255 || /[\x00-\x20~^:?*\[\\]/.test(selected)) {
      throw new HostError("bad_request", "请输入此仓库中已存在的本地开发分支名。");
    }
    const local = selected ? reviewRef(scope.path, branchRef(selected)) : null;
    // Ready checks can be blocked either by the lead itself or a descendant still settling.
    // Re-evaluate only transient states on settlement. A conflict or failed assertion still needs review.
    if (automatic && saved?.resultId === resultId && saved.branch === selected && expectedLocal(saved) === local &&
        !recover && saved.state !== "stale" && (saved.commit || !retryablePreparation(saved.message))) {
      if (saved.commit && !eligibleEvidence(saved) && !saved.selfTest) this.launchSelfTest(scope, saved, result);
      return;
    }
    const oldEvidence = saved && (this.evidence(saved) ?? saved.selfTest?.evidence);
    const previous = saved?.commit && oldEvidence ? [...saved.previous ?? [], { resultId: saved.resultId, commit: saved.commit, evidence: oldEvidence, selfTest: saved.selfTest }] : saved?.previous;
    const next: SavedReview = { scope, resultId, target: local, branch: selected, state: "blocked", previous };
    let reusable: Early | undefined;
    try {
      if (!local) throw conflict("读不到目标开发分支，请确认分支并重试。");
      const remote = await reviewOrigin(scope.path, selected);
      if (action && !remote) throw conflict("冲突复核期间找不到原远端，请先核对 origin。");
      if (confirmation && remote !== confirmation.target) throw new ReviewBaseChanged(selected);
      if (recover && !remote) throw conflict("无法恢复接入，请先核对原有的 origin。");
      const target = remote ?? local;
      if (saved?.resultId === resultId && saved.branch === selected && saved.target === target &&
          expectedLocal(saved) === local && saved.commit && !recover && saved.state !== "stale") return;
      next.target = target;
      if (local !== target) {
        next.localTip = local;
        next.preserveLocal = true;
      }
      await assertEvidence();
      const changed = result.worktrees?.filter((tree) => tree.changedPaths?.length) ?? [];
      const trees = changed.length ? changed : result.worktrees ?? [];
      const primary = trees.length === 1 ? trees[0] : trees.find((tree) => trees.every((other) => tree === other ||
        tree.integrations?.some((receipt) => receipt.prerequisiteTaskId === other.taskId && receipt.prerequisiteResultId === other.resultId)));
      const inputs = primary ? [primary] : trees;
      if (!inputs.length || inputs.some((tree) => !tree.changeDigest || tree.baseCommit !== scope.base)) throw conflict("缺少使用批准基准的工作树交付，请退回补交。");
      const ref = candidateRef(scope, resultId, target);
      next.fixtures = deliveryPolicy(scope, target, result);
      if (remote && target !== scope.base && JSON.stringify(next.fixtures) !== JSON.stringify(deliveryPolicy(scope, scope.base, result))) {
        throw conflict("远端的验收专用目录已变化，已保留交付，请先核对测试文件范围。");
      }
      // Retrying a failed PlayMode fixture often leaves the reviewed production fix untouched.
      // The merger checks the complete conflict set, regular file modes and exact blob ids again.
      // A prior resolution can never stand in for fresh runtime evidence on the new candidate.
      const sameScope = saved && saved.scope.id === scope.id && saved.scope.taskId === scope.taskId &&
        saved.scope.path === scope.path && saved.scope.base === scope.base && saved.branch === selected;
      const prior = remote && result.planeBotVerification && inputs.length === 1 && sameScope ? saved?.conflicts : undefined;
      // Preserve comparisons across unrelated origin commits, never a decision or a test receipt.
      const exact = prior?.target === target ? prior : undefined;
      const returnedByUser = exact?.confirmedBy && saved?.resultId !== resultId && this.host.orchestration.results(scope.taskId).at(-2)?.userReview;
      const confirmed = confirmation && exact ? { ...exact, confirmedBy: confirmation.sessionId, evidence: confirmation.files } : exact?.confirmedBy && !returnedByUser ? exact : undefined;
      try {
        next.commit = await prepareReviewCommit(scope.path, inputs, target, ref, assertEvidence, next.fixtures, !!remote, confirmed?.files, orderTestInput(result));
      } catch (error) {
        if (remote && result.planeBotVerification && inputs.length === 1 && error instanceof ReviewMergeConflict &&
            error.files.length && error.files.every(file => inputs[0]!.changedPaths?.includes(file.path))) {
          next.conflicts = await nextConflict(scope.path, target, error.files, result.id, prior, saved?.resultId,
            this.recheckedPaths(result, prior && saved?.resultId));
          if (sameScope && !prior && saved?.resultId === result.id && saved.state === "blocked" && saved.message === PENDING_DELIVERY_DECISION) {
            next.conflicts.rechecked = await recoveredComparison(scope, result.id, target, error.files);
            next.conflicts.recoveredAfterDecision = true;
          }
        }
        throw error;
      }
      if (result.independentVerification) needsCandidate(scope, result, next.commit);
      await assertEvidence();
      // Rebuild using the ordinary final merge rules first. Commit timestamps can differ even for identical trees.
      const early = !action && !confirmed && this.earlyReview?.match(result);
      if (early && early.pin && early.pin.branch === selected && early.pin.target === target && early.pin.remote === !!remote &&
          early.pin.local === local && this.earlyPinned(scope, early)) {
        const trees = reviewGit(scope.path, ["rev-parse", next.commit + "^{tree}", early.pin.commit + "^{tree}"]).trim().split(/\s+/);
        if (trees.length === 2 && trees[0] === trees[1]) {
          reviewGit(scope.path, ["update-ref", "--no-deref", ref, early.pin.commit, next.commit]);
          next.commit = early.pin.commit;
          reusable = early;
        }
      }
      if (confirmed) next.conflicts = confirmed;
      next.deliveryPaths = changedPaths(result);
      next.freezeMs = Math.round(performance.now() - start);
      next.state = "ready";
      next.message = next.preserveLocal ? `已按 origin/${selected} 准备验收。本地分支与远端不同，推送只包含本单业务改动，保留当前本地分支和文件。`
        : next.commit === target ? "当前开发分支已包含交付改动。" : "验收版本已准备。";
      if (saved?.resultId === resultId && saved.commit === next.commit && automaticEvidence(saved)) {
        next.testSpec = saved.testSpec;
        next.selfTest = saved.selfTest;
        next.previousSelfTests = saved.previousSelfTests;
      }
    } catch (error) {
      if (confirmation || (action && !next.conflicts)) throw error;
      delete next.commit;
      next.message = failure(error);
      const rounds = next.conflicts?.sameRounds ?? 1;
      if (next.conflicts && rounds > 1) {
        next.message = `连续 ${rounds} 轮冲突文件的远端内容和交付内容均未变化，已暂停重复返工。尚未生成验收候选，等待主控逐项复核。涉及文件 ${next.conflicts.files.map(file => file.path).join("、")}`;
      }
      // A decision can arrive after the initial check. Keep the previous candidate
      // and its file comparisons intact until the entire management tree settles.
      if (saved && (saved.commit || saved.conflicts || saved.message === PENDING_DELIVERY_DECISION) && retryablePreparation(next.message)) {
        if (automatic) return;
        throw error;
      }
    }
    if (!this.host.store.db.isOpen) return;
    const current = this.read(scope.taskId);
    if (current?.scope.planHash && current.scope.planHash !== scope.planHash && current.scope.planHash !== saved?.scope.planHash) return;
    if (current?.integration !== saved?.integration || current?.pushedCommit !== saved?.pushedCommit) return;
    const latest = this.host.orchestration.results(scope.taskId).at(-1);
    if (latest?.id === resultId && latest.state === "submitted") {
      if (next.commit && reusable) {
        const early = reusable;
        this.host.transaction(() => {
          this.earlyReview?.bind(latest, early);
          this.save(next);
        });
      } else this.save(next);
      if (next.commit && !next.selfTest) this.launchSelfTest(scope, next, result);
    }
  }

  private launchSelfTest(scope: Scope, review: SavedReview, result: TaskResult): void {
    if (this.host.stopping) return;
    const pending = this.runSelfTest(scope, review, result).catch((error: unknown) => {
      if (this.host.store.db.isOpen) this.host.log(`工单自测启动失败：${String(error)}`);
    }).finally(() => { this.launchingTests.delete(pending); });
    this.launchingTests.add(pending);
  }

  private async runSelfTest(scope: Scope, review: SavedReview, result: TaskResult): Promise<void> {
    const { botId, workspaceId, plan, path, taskId } = scope, commit = review.commit;
    // A full clone per delivery would duplicate the same Unity assets and miss the shared Editor lease.
    if (!this.selfTests || !botId || !workspaceId || !commit || review.selfTest?.state === "running") return;
    // Ambiguous or unreadable layouts are explained on the Unity card. Starting the legacy clone would bypass that decision.
    try { if (needsCandidate(scope, result, commit)) return; } catch { return; }
    const attempt = randomUUID();
    const previousSelfTests = review.selfTest ? [...review.previousSelfTests ?? [], review.selfTest] : review.previousSelfTests;
    let testSpec: PlaneSelfTestSpec;
    try {
      // Freeze before starting the session so a later model reply or Host restart cannot pick the passing command.
      testSpec = review.testSpec ?? freezePlaneSelfTest(path, commit, scope.planHash, plan ?? "", result);
    } catch (error) {
      this.save({ ...review, evidence: manualEvidence(review), previousSelfTests, selfTest: { state: "blocked", message: failure(error) } });
      return;
    }
    this.save({ ...review, scope, testAttempt: attempt, testSpec, evidence: manualEvidence(review), previousSelfTests, selfTest: { state: "running" } });
    const live = () => {
      if (!this.host.store.db.isOpen) return;
      const row = this.read(taskId);
      if (row?.testAttempt === attempt && row.commit === commit) return row;
    };
    const current = () => {
      if (this.host.stopping) throw conflict("工作台正在关闭，已停止启动自测。");
      this.latest(scope, result.id);
      const head = reviewRef(path, branchRef(review.branch));
      if (!live() || head !== expectedLocal(review) && !(review.integration && head === commit)) throw conflict("开发分支或交付已更新，请准备新版后自测。");
    };
    try {
      const session = await this.selfTests.start({ taskId, botId, workspaceId, path, commit, result, plan: plan ?? "" }, (testTaskId) => {
        const row = live();
        if (row) this.save({ ...row, selfTest: { state: "running", taskId: testTaskId } }, false);
      }, current, testSpec);
      const row = live();
      if (row?.selfTest?.state === "running") {
        this.save({ ...row, selfTest: { state: "running", taskId: session.taskId ?? undefined, sessionId: session.id } });
        this.selfTestChanged(scope, session);
      }
    } catch (error) {
      const row = live();
      // No task was linked, so the next Host can prepare this candidate once.
      // Never retry an already linked session as a new test on restart.
      if (row && this.host.stopping && !row.selfTest?.taskId) {
        this.save({ ...row, selfTest: undefined, testAttempt: undefined }, false);
        return;
      }
      if (row) this.save({ ...row, selfTest: { ...row.selfTest, state: "blocked", message: `自测启动受阻。 ${error instanceof Error ? error.message : "请检查隔离目录和模型渠道。"}` } });
    }
  }

  selfTestChanged(scope: Scope, session: Session, startup = false): void {
    const review = this.read(scope.taskId);
    if (!review?.commit || review.scope.planHash !== scope.planHash || review.selfTest?.state !== "running" ||
        review.selfTest.taskId !== session.taskId || review.selfTest.sessionId && review.selfTest.sessionId !== session.id) return;
    const outcome = this.selfTests?.outcome(session, review.commit, startup, review.testSpec);
    if (outcome) this.save({ ...review, selfTest: outcome, evidence: manualEvidence(review) });
  }

  restoreSelfTest(scope: Scope): void {
    const review = this.read(scope.taskId);
    if (review?.scope.planHash !== scope.planHash || review.selfTest?.state !== "running") return;
    const session = review.selfTest.sessionId ? this.host.store.getSession(review.selfTest.sessionId) :
      review.selfTest.taskId ? this.host.store.listSessions({ taskId: review.selfTest.taskId })[0] : undefined;
    if (session) this.selfTestChanged(scope, session, true);
    else this.save({ ...review, selfTest: { ...review.selfTest, state: "blocked", message: "上次自测启动中断。请重跑这版自测。" } });
  }

  private protectOtherCheckouts(saved: SavedReview): void {
    const { path, id } = saved.scope, root = reviewRoot(path);
    const rows = this.host.store.db.prepare("SELECT root_task_id, planned_project_path, use_worktree FROM plane_bot_jobs WHERE id <> ? AND approved_at IS NOT NULL AND archived_at IS NULL AND root_task_id IS NOT NULL").all(id) as { root_task_id: string; planned_project_path: string | null; use_worktree: number }[];
    // Nested Unity folders cannot share the repository's long-lived root cache. Resolve each
    // once per synchronous preflight, never across a background scan or branch change.
    const projects = new Map([[path, true]]);
    let current: string | null | undefined;
    for (const row of rows) {
      if (!row.planned_project_path) continue;
      if (!projects.has(row.planned_project_path)) {
        try { projects.set(row.planned_project_path, relative(root, reviewRoot(row.planned_project_path)) === ""); } catch { continue; }
      }
      if (!projects.get(row.planned_project_path)) continue;
      const other = this.read(row.root_task_id);
      if (other?.checkout && current === undefined) current = reviewBranch(path);
      if (other?.checkout && current === branchRef(other.checkout)) throw conflict("此工程正在验证另一张工单，请先切回开发。");
      if (!row.use_worktree && taskManagement(this.host.store.listTasks(), row.root_task_id).descendants.some((task) =>
        this.host.store.listSessions({ taskId: task.id }).some((session) => inTurn(session.status) || session.goal?.status === "active"))) {
        throw conflict("另一张工单正在原工程执行。请等它结束再切换或接入。");
      }
    }
  }

  private async back(review: SavedReview, integrating = false): Promise<void> {
    const { scope: { path }, checkout, branch, commit } = review;
    if (onBranch(path, branch)) return;
    const target = reviewRef(path, branchRef(branch));
    if (!onBranch(path, checkout) || !target || !commit || reviewRef(path) !== commit) throw conflict("当前分支或试跑提交已被手动更改，请核对原工程后切回。");
    await switchReviewAsync(path, branch, commit, target, [], () => {
      this.checkSaved(review);
      if (!onBranch(path, checkout)) throw conflict("核对期间当前分支已变化，请刷新后重试。");
      this.protectOtherCheckouts(review);
    });
    if (!integrating) this.save({ ...review, state: "ready", message: "已切回开发，保留这版验证记录。" });
  }

  recover(scope: Scope): void {
    const saved = this.read(scope.taskId);
    if (!saved?.integration || saved.scope.planHash !== scope.planHash) return;
    // Older pending integrations never authorized a push. Only resume a verified receipt on startup.
    if (!saved.pushedCommit) return;
    try { this.acceptPushed(saved); }
    catch (error) {
      const head = reviewRef(scope.path, branchRef(saved.branch));
      const latest = this.host.orchestration.results(scope.taskId).at(-1);
      const landing = saved.integrationCommit ?? saved.commit;
      const stale = latest?.id !== saved.resultId || (head !== landing && head !== saved.pushedCommit && head !== expectedLocal(saved));
      this.save({ ...saved, ...(stale ? { integration: undefined, state: "stale" } : {}), message: head === landing ? acceptanceFailure(error) : failure(error) });
    }
  }

  private acceptPushed(review: SavedReview, background = false): void | Promise<void> {
    const { scope: { taskId, path }, resultId, branch, pushedCommit } = review;
    if (!pushedCommit) throw conflict("尚未核实远端提交。");
    const landing = review.integrationCommit ?? review.commit;
    const result = this.host.orchestration.results(taskId).at(-1);
    if (!landing || result?.id !== resultId || result.planePlanHash !== review.scope.planHash ||
        (result.state !== "submitted" && result.state !== "accepted")) throw conflict("交付已变化，请刷新后核对。");
    const head = reviewRef(path, branchRef(branch));
    if (review.preserveLocal) {
      if (!review.localTip || head !== review.localTip || pushedCommit !== landing) throw conflict("本地或已推送版本已变化，请核对后继续。");
    } else {
      if (head !== pushedCommit && head !== landing) throw conflict("开发分支已变化，请核对已推送版本。");
      if (head !== pushedCommit) integrateReview(path, branch, landing, pushedCommit, undefined, [], true);
    }
    const message = `已推送到 origin/${branch}，提交 ${pushedCommit}。` + (review.preserveLocal ? "本地分支与工作区保持原样。" : "");
    const done = () => this.save({ ...review, integration: undefined, state: "integrated", message });
    if (result.state === "submitted") {
      const evidence = this.evidence(review);
      if (!evidence) throw conflict(needsEvidence);
      const text = message + "\n" + integrationText(landing, evidence, review.preserveLocal);
      // Startup recovery is synchronous. Interactive acceptance can prepare the diffs off-thread,
      // then must verify the local tip and the receipt again before committing the decision.
      if (background && this.host.orchestration.reviewByUserAsync) {
        return this.host.orchestration.reviewByUserAsync(taskId, resultId, true, text, undefined, undefined, undefined, () => {
          this.checkSaved(review);
          if (reviewRef(path, branchRef(branch)) !== (review.preserveLocal ? review.localTip : pushedCommit) ||
              JSON.stringify(this.evidence(review)) !== JSON.stringify(evidence)) throw conflict("验收期间本地分支或验证记录已变化，请刷新后核对。");
        }).then(done);
      }
      this.host.orchestration.reviewByUser(taskId, resultId, true, text);
    }
    done();
  }

  private async finish(review: SavedReview): Promise<void> {
    const id = review.scope.taskId;
    if (this.pushing.has(id)) throw conflict("正在推送这版交付，请稍候。");
    this.pushing.add(id);
    try {
      if (review.pushedCommit) return await this.acceptPushed(review, true);
      await this.pushAndAccept(review);
    } catch (error) {
      const current = this.read(id);
      if (current?.integration && current.resultId === review.resultId) {
        const landed = reviewRef(review.scope.path, branchRef(review.branch)) === (review.integrationCommit ?? review.commit);
        if (error instanceof ReviewBaseChanged && !current.pushedCommit && !onBranch(review.scope.path, current.checkout)) {
          this.save({ ...current, integration: undefined, state: "stale", message: error.message });
        } else {
          this.save({ ...current, ...(!landed && !current.pushedCommit && !current.preserveLocal ? { integration: undefined } : {}),
            message: current.pushedCommit ? `已推送 ${current.pushedCommit}，请继续完成验收。` : landed ? acceptanceFailure(error) : failure(error) });
        }
      }
      throw error;
    } finally { this.pushing.delete(id); }
  }

  private async pushAndAccept(review: SavedReview): Promise<void> {
    const { scope: { taskId, path, planHash }, target, commit, branch, resultId, integration } = review;
    if (!commit || !target || !integration) return;
    const result = this.host.orchestration.results(taskId).at(-1);
    if (result?.id !== resultId || result.planePlanHash !== planHash || (result.state !== "submitted" && result.state !== "accepted")) {
      throw conflict("待接入的交付已换版。请核对本地开发分支和工单。");
    }
    const evidence = this.evidence(review);
    if (result.state === "submitted" && !evidence) throw conflict(needsEvidence);
    const landing = review.integrationCommit ?? commit;
    const independent = !!review.integrationCommit && !review.checkout && !review.requiresCheckout;
    const delivery = review.deliveryPaths ?? changedPaths(result);
    const local = reviewRef(path, branchRef(branch));
    const manualHead = !review.preserveLocal && local && local !== target && local !== landing ? local : undefined;
    if (review.preserveLocal && (!review.localTip || review.checkout || local !== review.localTip)) throw conflict("本地分支已变化，请重新准备验收。");
    const expected = review.preserveLocal ? review.localTip : manualHead ?? landing;
    if (manualHead) {
      // A person may have resolved the conflict and pushed it outside Studio. Only reconcile, never push their other commits.
      try { reviewGit(path, ["merge-base", "--is-ancestor", landing, manualHead]); }
      catch { throw conflict("开发分支已变化且不包含验收提交，请重新准备并复测。"); }
    }
    const verifyLocal = (tip: string | null | undefined) => {
      this.checkSaved(review);
      this.latest(review.scope, resultId);
      if (reviewRef(path, branchRef(branch)) !== tip || JSON.stringify(this.evidence(review)) !== JSON.stringify(evidence))
        throw conflict("核对远端期间，开发分支或交付已变化。");
    };
    const beforeLanding = async () => {
      await this.checkAcceptance(review.scope, resultId);
      verifyLocal(local);
      if (review.preserveLocal) return;
      const guard = () => {
        verifyLocal(local);
        this.protectOtherCheckouts(review);
      };
      if (local === landing && (target !== landing || result.state === "accepted")) {
        if (!independent || onBranch(path, branch)) await scanReview({ kind: "edits", cwd: path, from: target, to: landing, delivery });
        guard();
        if (!independent && !onBranch(path, branch)) await this.back(review, true);
      } else {
        await integrateReviewAsync(path, branch, target, landing, review.checkout, delivery, independent, commit, guard);
      }
      if (!independent && (!onBranch(path, branch) || reviewRef(path) !== expected)) throw conflict("本地开发分支与业务版本不匹配，请核对后重试。");
    };
    const check = async () => {
      await this.checkAcceptance(review.scope, resultId);
      verifyLocal(expected);
    };
    const pushedCommit = await pushReview(path, branch, target, landing, check, manualHead, beforeLanding);
    await check();
    const confirmed = { ...review, pushedCommit };
    this.save(confirmed, false);
    await this.acceptPushed(confirmed, true);
  }

  async act(scope: Scope, input: PlaneOriginalReviewAction, sharedUnity = false): Promise<void> {
    if (!input || typeof input.resultId !== "string") throw new HostError("bad_request", "请选择工单交付版本。");
    if (input.action === "prepare") return this.prepare(scope, input.resultId, input.branch);
    if (this.acting.has(scope.taskId)) throw conflict("正在处理这版验收操作，请稍候。");
    // Keep different tickets independent, but never start two pushes while this ticket is still scanning.
    const operation = this.apply(scope, input, sharedUnity);
    this.acting.set(scope.taskId, operation);
    try { await operation; }
    finally { this.acting.delete(scope.taskId); }
  }

  private async apply(scope: Scope, input: Exclude<PlaneOriginalReviewAction, { action: "prepare" }>, sharedUnity: boolean): Promise<void> {
    const review = this.read(scope.taskId);
    if (input.action === "return") {
      if (typeof input.text !== "string" || !input.text.trim() || input.text.length > 6000) throw new HostError("bad_request", "请填写实际表现和退回原因，最多 6000 字。");
      const result = this.host.orchestration.results(scope.taskId).at(-1);
      const matching = review?.resultId === input.resultId && review.scope.planHash === scope.planHash ? review : undefined;
      // Background preparation may finish after the review dialog opens. A plain return still targets that same delivery.
      const testing = matching && onBranch(scope.path, matching.checkout);
      const wrongCommit = input.commit === undefined ? testing : matching?.commit !== input.commit;
      if (result?.id !== input.resultId || result.planePlanHash !== scope.planHash || wrongCommit || review?.integration) {
        throw conflict("交付或验收版本已变化，请刷新后再退回。");
      }
      this.host.orchestration.reviewByUser(scope.taskId, result.id, false, input.text.trim());
      if (matching && testing) {
        try { await this.back(matching); }
        catch (error) { this.save({ ...matching, message: `工单已退回，原工程待切回。 ${failure(error)}` }); }
      }
      return;
    }
    if (this.preparing.has(scope.id)) throw conflict("正在准备验收版本，请等卡片更新后再试。");
    if (!review || review.resultId !== input.resultId || review.scope.planHash !== scope.planHash || review.scope.id !== scope.id || review.scope.taskId !== scope.taskId ||
        review.scope.path !== scope.path || review.scope.base !== scope.base || !review.commit || !review.target || input.commit !== review.commit) {
      throw conflict("验收版本已变化，请刷新后再操作。");
    }
    const { path } = scope, { branch, checkout, commit, target, resultId } = review;
    if (input.action === "integrate" && review.state === "integrated") return;
    if (input.action === "integrate" && (!!review.preserveLocal !== (input.preserveLocal === true) || review.state === "stale")) {
      throw conflict("接入方式或远端版本已变化，请刷新并核对本次推送范围。");
    }
    if (input.action === "integrate" && review.integration) return this.finish(review);
    const needsRecoveryEvidence = !!review.integration && !this.evidence(review) && (input.action === "evidence" || input.action === "self-test");
    if (review.integration && !needsRecoveryEvidence) throw conflict("请先恢复上一次接入操作。");
    if (input.action === "back") return this.back(review);
    const result = this.latest(scope, resultId);
    const deliveryPaths = review.deliveryPaths ?? changedPaths(result);
    const head = reviewRef(path, branchRef(branch));
    if (head !== expectedLocal(review) && !(needsRecoveryEvidence && head === (review.integrationCommit ?? commit))) throw conflict("开发分支已前进，请准备最新版本并复测。");
    if (input.action === "self-test") {
      if (needsCandidate(scope, result, commit)) throw conflict("请用工单卡片中的「共享 Unity 验收」运行这版交付。");
      this.launchSelfTest(scope, review, result);
      return;
    }
    const recheck = () => {
      this.checkSaved(review);
      this.latest(scope, resultId);
      if (reviewRef(path, branchRef(branch)) !== head) throw conflict("核对期间开发分支已变化，请刷新后重试。");
      this.protectOtherCheckouts(review);
    };
    if (input.action === "evidence") {
      const evidence = input.evidence;
      if (!evidence || ![evidence.environment, evidence.tested, evidence.untested, evidence.artifacts].every((text) => typeof text === "string" && text.length <= 4000) ||
          !evidence.environment.trim() || !evidence.tested.trim()) throw new HostError("bad_request", "请填写实际验证环境和已测结果，每项最多 4000 字。");
      const localEdits = await scanReview({ kind: "edits", cwd: path, from: target, to: commit, delivery: deliveryPaths });
      recheck();
      if (onBranch(path, checkout)) {
        if (reviewRef(path) !== commit) throw conflict("现场已不是这版验收提交，请核对后再登记。");
      }
      this.save({ ...review, localEdits, evidence: { environment: evidence.environment, tested: evidence.tested, untested: evidence.untested, artifacts: evidence.artifacts } });
    } else if (input.action === "switch") {
      if (review.preserveLocal) throw conflict("这版基于远端分支，请使用隔离验收，保留当前工程。");
      await this.checkAcceptance(scope, resultId);
      const next = `amo/review/${scope.id}/${commit}`;
      if (onBranch(path, next) && reviewRef(path) === commit) {
        await scanReview({ kind: "edits", cwd: path, from: target, to: commit, delivery: deliveryPaths });
        recheck();
        if (!onBranch(path, next) || reviewRef(path) !== commit) throw conflict("核对期间当前分支已变化，请刷新后重试。");
        return;
      }
      const localEdits = await switchReviewAsync(path, next, target, commit, deliveryPaths, () => {
        recheck();
        if (!onBranch(path, branch) || reviewRef(path) !== target) throw conflict("请先在原工程打开工单的目标开发分支。");
        if (!reviewRef(path, branchRef(next))) reviewGit(path, ["update-ref", branchRef(next), commit, ""]);
        this.save({ ...review, checkout: next });
      });
      this.save({ ...review, checkout: next, localEdits, state: "testing", message: "已切换，请检查构建并验证功能。" });
    } else if (input.action === "integrate") {
      const evidence = this.evidence(review);
      if (!evidence) throw conflict(needsEvidence);
      await this.checkAcceptance(scope, resultId);
      if (result.independentVerification) needsCandidate(scope, result, commit);
      const dirs = deliveryPolicy(scope, target, result);
      if (review.fixtures && JSON.stringify(review.fixtures) !== JSON.stringify(dirs)) throw conflict("验收目录规则已变化，请重新准备验收版本。");
      const landing = await scanReview({ kind: "integration", cwd: path, from: target, to: commit, dirs });
      recheck();
      if (JSON.stringify(this.evidence(review)) !== JSON.stringify(evidence)) throw conflict("核对期间验证记录已变化，请刷新后重试。");
      const pending = { ...review, integration: integrationText(landing, evidence, review.preserveLocal),
        ...(sharedUnity || landing !== commit ? { integrationCommit: landing, requiresCheckout: !sharedUnity, deliveryPaths: deliveryPaths.filter((file) => !isFixtureFile(file, dirs)) } : {}) };
      this.save(pending);
      await this.finish(pending);
    } else throw new HostError("bad_request", "无法识别此验收操作。");
  }
}
