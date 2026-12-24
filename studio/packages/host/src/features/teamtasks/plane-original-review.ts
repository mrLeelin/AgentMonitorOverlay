import { createHash, randomUUID } from "node:crypto";
import { relative } from "node:path";
import { inTurn, taskManagement, type PlaneOriginalReview, type PlaneOriginalReviewAction, type PlaneReviewEvidence, type Session, type TaskResult } from "@amo-studio/protocol";
import type { PlatformHost } from "../../platform-host.js";
import { HostError } from "../../core/shared.js";
import { reviewBranch, reviewGit, reviewRef, reviewRoot } from "../repository/review-repository.js";
import { fixturePaths, integrateReview, isFixtureFile, localReviewEdits, prepareReviewCommit, pushReview, switchReview, integrationCommit } from "./plane-original-review-git.js";
import { freezePlaneSelfTest, type PlaneOriginalSelfTest, type PlaneSelfTestSpec } from "./plane-original-self-test.js";
import { independentChanges, resolveUnityLayout } from "../unityproject/unity-layout.js";

const REVIEW_KEY = "plane-bot.original-review:";
const conflict = (message: string) => new HostError("conflict", message);
type Scope = { id: string; taskId: string; path: string; planHash: string; base: string; botId?: string; workspaceId?: string; plan?: string };
type SavedReview = PlaneOriginalReview & { scope: Scope; fixtures?: string[]; checkout?: string; integration?: string; pushedCommit?: string; deliveryPaths?: string[]; testAttempt?: string; testSpec?: PlaneSelfTestSpec; requiresCheckout?: boolean };
const branchRef = (name: string) => `refs/heads/${name}`;
const onBranch = (path: string, name?: string) => !!name && reviewBranch(path) === branchRef(name);
function failure(error: unknown): string {
  if (error instanceof HostError) return error.message;
  const detail = (error as { stderr?: string } | undefined)?.stderr?.trim() || (error instanceof Error ? error.message : "");
  return `无法操作本地 Git 仓库。请检查工作树和磁盘后重试。${detail ? `\n${detail.slice(0, 600)}` : ""}`;
}
const changedPaths = (result: TaskResult) => [...new Set(result.worktrees?.flatMap((tree) => tree.changedPaths ?? []))];
function deliveryPolicy(scope: Scope, target: string, result: TaskResult) {
  const layout = resolveUnityLayout(scope.path, scope.base, target);
  const files = changedPaths(result);
  const ordinary = !!result.independentVerification && independentChanges(scope.path, scope.base, files, target);
  if (result.independentVerification && !ordinary) throw conflict("工程范围或外部依赖已变化，请重新提交并验证。");
  const required = !!layout && !ordinary && (!!result.planeBotVerification || !!result.unityPlayModeTest || files.some(file =>
    file.startsWith(layout.directory ? layout.directory + "/" : "") && /^(Assets|Packages|ProjectSettings)\//.test(file.slice(layout.directory ? layout.directory.length + 1 : 0))));
  return fixturePaths(scope.path, target, required ? layout?.directory : undefined, files);
}

function needsCandidate(scope: Scope, result: TaskResult, commit: string) {
  if (result.independentVerification) {
    if (!independentChanges(scope.path, scope.base, changedPaths(result), commit)) throw conflict("交付已超出普通项目验证范围。");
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
const integrationText = (commit: string, evidence: PlaneReviewEvidence) =>
  `通过并接入本地提交 ${commit}\n环境：${evidence.environment}\n已测：${evidence.tested}\n未测：${evidence.untested || "无记录"}`;

export class PlaneOriginalReviews {
  private readonly pushing = new Set<string>();
  private readonly launchingTests = new Set<Promise<void>>();

  get busy(): boolean { return !!(this.pushing.size || this.preparing.size || this.launchingTests.size); }

  async drain(): Promise<void> {
    await Promise.allSettled(this.preparing.values());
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
  private readonly preparing = new Map<string, Promise<void>>();

  constructor(private readonly host: PlatformHost<"orchestration">, private readonly changed: (id: string) => void, private readonly selfTests?: PlaneOriginalSelfTest,
    private readonly unityProof?: (scope: Scope, resultId: string, commit: string) => PlaneReviewEvidence | undefined) {}

  private evidence(review: SavedReview) {
    return eligibleEvidence(review) ?? (review.commit ? this.unityProof?.(review.scope, review.resultId, review.commit) : undefined);
  }

  /** callerSessionId: the root lead's management session starting or reporting its bot verification from its own turn. */
  assertUnityCandidate(scope: Scope, resultId: string, commit: string, callerSessionId?: string): void {
    this.latest(scope, resultId);
    const review = this.read(scope.taskId);
    if (!review?.commit || !review.target || review.resultId !== resultId || review.commit !== commit || review.scope.planHash !== scope.planHash ||
        review.integration || reviewRef(scope.path, branchRef(review.branch)) !== review.target) {
      throw conflict("工单或目标分支已换版，请先准备最新验收提交。");
    }
    this.host.orchestration.assertUserAcceptance(scope.taskId, resultId, callerSessionId);
  }

  private read(id: string): SavedReview | undefined {
    const row = this.host.store.getKv(REVIEW_KEY + id);
    return row ? JSON.parse(row.value) as SavedReview : undefined;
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
    const { scope: _, fixtures: _fixtures, checkout, integration, requiresCheckout, deliveryPaths: _paths, testAttempt: _attempt, testSpec: _spec, ...view } = saved;
    view.evidence = this.evidence(saved);
    view.evidenceSource = view.evidence ? manualEvidence(saved) ? "manual" : automaticEvidence(saved) ? "automatic" : "unity" : undefined;
    if (view.selfTest?.state === "passed" && !automaticEvidence(saved)) {
      view.selfTest = { ...view.selfTest, state: "unverified", message: "旧版自测没有预先固定功能检查，请重跑这版自测或登记同版人工实测。",
        ...(view.selfTest.evidence ? { evidence: { ...view.selfTest.evidence, tested: "本轮未确认功能检查通过。" } } : {}) };
    }
    const canReturn = onBranch(scope.path, checkout);
    if (latest !== view.resultId && !canReturn && !integration) return latest ? { resultId: latest, branch: view.branch, target: null, state: "pending" } : undefined;
    if (integration) return { ...view, canReturn, state: "integrating", needsCheckoutConfirmation: view.integrationCommit && !requiresCheckout ? reviewRef(scope.path, branchRef(view.branch)) !== view.integrationCommit : !onBranch(scope.path, view.branch) || reviewRef(scope.path) !== (view.integrationCommit ?? view.commit) };
    if (view.target && view.state !== "integrated" && reviewRef(scope.path, branchRef(view.branch)) !== view.target) {
      return { ...view, canReturn, state: "stale", message: "开发分支已前进。旧证据仍可查看，请准备最新版本并复测。" };
    }
    return { ...view, canReturn, state: canReturn ? "testing" : view.state === "testing" ? "ready" : view.state };
  }

  private latest(scope: Scope, resultId: string): TaskResult {
    const result = this.host.orchestration.results(scope.taskId).at(-1);
    if (result?.id !== resultId || result.planePlanHash !== scope.planHash || result.state !== "submitted") throw conflict("交付已换版或已处理，请刷新工单。");
    return result;
  }

  prepare(scope: Scope, resultId: string, branch?: string, automatic = false): Promise<void> {
    const running = this.preparing.get(scope.id);
    if (running) return automatic ? running : running.then(() => this.prepare(scope, resultId, branch));
    const operation = this.prepareVersion(scope, resultId, branch, automatic).finally(() => this.preparing.delete(scope.id));
    this.preparing.set(scope.id, operation);
    return operation;
  }

  private async prepareVersion(scope: Scope, resultId: string, branch?: string, automatic = false): Promise<void> {
    const result = this.latest(scope, resultId);
    let saved = this.read(scope.taskId);
    if (saved?.scope.planHash !== scope.planHash) {
      if (automatic) return;
      saved = undefined;
    }
    if (saved?.integration) throw conflict("请先恢复上一次接入操作。");
    if (saved && onBranch(scope.path, saved.checkout)) return;
    const selected = branch || saved?.branch || "";
    if (automatic && !selected) return;
    if (selected.startsWith("-") || selected.startsWith("amo/review/") || selected.length > 255 || /[\x00-\x20~^:?*\[\\]/.test(selected)) {
      throw new HostError("bad_request", "请输入此仓库中已存在的本地开发分支名。");
    }
    const target = selected ? reviewRef(scope.path, branchRef(selected)) : null;
    if (saved?.resultId === resultId && saved.target === target && (saved.commit || automatic && !saved.message?.includes("执行任务仍在工作"))) {
      if (saved.commit && !eligibleEvidence(saved) && !saved.selfTest) this.launchSelfTest(scope, saved, result);
      return;
    }
    const oldEvidence = saved?.evidence ?? saved?.selfTest?.evidence;
    const previous = saved?.commit && oldEvidence ? [...saved.previous ?? [], { resultId: saved.resultId, commit: saved.commit, evidence: oldEvidence, selfTest: saved.selfTest }] : saved?.previous;
    const next: SavedReview = { scope, resultId, target, branch: selected, state: "blocked", previous };
    try {
      if (!target) throw conflict("读不到目标开发分支，请确认分支并重试。");
      this.host.orchestration.assertUserAcceptance(scope.taskId, resultId);
      const changed = result.worktrees?.filter((tree) => tree.changedPaths?.length) ?? [];
      const trees = changed.length ? changed : result.worktrees ?? [];
      const primary = trees.length === 1 ? trees[0] : trees.find((tree) => trees.every((other) => tree === other ||
        tree.integrations?.some((receipt) => receipt.prerequisiteTaskId === other.taskId && receipt.prerequisiteResultId === other.resultId)));
      const inputs = primary ? [primary] : trees;
      if (!inputs.length || inputs.some((tree) => !tree.changeDigest || tree.baseCommit !== scope.base)) throw conflict("缺少使用批准基准的工作树交付，请退回补交。");
      const ref = `refs/amo/plane-review/${scope.id}/${createHash("sha256").update(JSON.stringify([resultId, target])).digest("hex")}`;
      next.fixtures = deliveryPolicy(scope, target, result);
      next.commit = await prepareReviewCommit(scope.path, inputs, target, ref, () => this.host.orchestration.assertUserAcceptance(scope.taskId, resultId), next.fixtures);
      if (result.independentVerification) needsCandidate(scope, result, next.commit);
      this.host.orchestration.assertUserAcceptance(scope.taskId, resultId);
      next.deliveryPaths = changedPaths(result);
      next.state = "ready";
      next.message = next.commit === target ? "当前开发分支已包含交付改动。" : "验收版本已准备。";
      if (saved?.resultId === resultId && saved.commit === next.commit && automaticEvidence(saved)) {
        next.testSpec = saved.testSpec;
        next.selfTest = saved.selfTest;
        next.previousSelfTests = saved.previousSelfTests;
      }
    } catch (error) {
      delete next.commit;
      next.message = failure(error);
    }
    if (!this.host.store.db.isOpen) return;
    const current = this.read(scope.taskId);
    if (current?.scope.planHash && current.scope.planHash !== scope.planHash && current.scope.planHash !== saved?.scope.planHash) return;
    const latest = this.host.orchestration.results(scope.taskId).at(-1);
    if (latest?.id === resultId && latest.state === "submitted") {
      this.save(next);
      if (next.commit && !next.selfTest) this.launchSelfTest(scope, next, result);
    }
  }

  private launchSelfTest(scope: Scope, review: SavedReview, result: TaskResult): void {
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
      this.latest(scope, result.id);
      const head = reviewRef(path, branchRef(review.branch));
      if (!live() || head !== review.target && !(review.integration && head === commit)) throw conflict("开发分支或交付已更新，请准备新版后自测。");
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
    for (const row of rows) {
      if (!row.planned_project_path) continue;
      let matching: boolean;
      try { matching = relative(root, reviewRoot(row.planned_project_path)) === ""; } catch { continue; }
      if (!matching) continue;
      const other = this.read(row.root_task_id);
      if (onBranch(path, other?.checkout)) throw conflict("此工程正在验证另一张工单，请先切回开发。");
      if (!row.use_worktree && taskManagement(this.host.store.listTasks(), row.root_task_id).descendants.some((task) =>
        this.host.store.listSessions({ taskId: task.id }).some((session) => inTurn(session.status) || session.goal?.status === "active"))) {
        throw conflict("另一张工单正在原工程执行。请等它结束再切换或接入。");
      }
    }
  }

  private back(review: SavedReview): void {
    const { scope: { path }, checkout, branch, commit } = review;
    if (onBranch(path, branch)) return;
    const target = reviewRef(path, branchRef(branch));
    if (!onBranch(path, checkout) || !target || !commit || reviewRef(path) !== commit) throw conflict("当前分支或试跑提交已被手动更改，请核对原工程后切回。");
    this.protectOtherCheckouts(review);
    switchReview(path, branch, commit, target);
    this.save({ ...review, state: "ready", message: "已切回开发，保留这版验证记录。" });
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
      const stale = latest?.id !== saved.resultId || (head !== landing && head !== saved.pushedCommit && head !== saved.target);
      this.save({ ...saved, ...(stale ? { integration: undefined, state: "stale" } : {}), message: head === landing ? acceptanceFailure(error) : failure(error) });
    }
  }

  private acceptPushed(review: SavedReview): void {
    const { scope: { taskId, path }, resultId, branch, pushedCommit } = review;
    if (!pushedCommit) throw conflict("尚未核实远端提交。");
    const landing = review.integrationCommit ?? review.commit;
    const result = this.host.orchestration.results(taskId).at(-1);
    if (!landing || result?.id !== resultId || result.planePlanHash !== review.scope.planHash ||
        (result.state !== "submitted" && result.state !== "accepted")) throw conflict("交付已变化，请刷新后核对。");
    const head = reviewRef(path, branchRef(branch));
    if (head !== pushedCommit && head !== landing) throw conflict("开发分支已变化，请核对已推送版本。");
    if (head !== pushedCommit) integrateReview(path, branch, landing, pushedCommit, undefined, [], true);
    const message = `已推送到 origin/${branch}，提交 ${pushedCommit}。`;
    if (result.state === "submitted") {
      const evidence = this.evidence(review);
      if (!evidence) throw conflict(needsEvidence);
      this.host.orchestration.reviewByUser(taskId, resultId, true, message + "\n" + integrationText(landing, evidence));
    }
    this.save({ ...review, integration: undefined, state: "integrated", message });
  }

  private async finish(review: SavedReview): Promise<void> {
    const id = review.scope.taskId;
    if (this.pushing.has(id)) throw conflict("正在推送这版交付，请稍候。");
    this.pushing.add(id);
    try {
      if (review.pushedCommit) return this.acceptPushed(review);
      await this.pushAndAccept(review);
    } catch (error) {
      const current = this.read(id);
      if (current?.integration && current.resultId === review.resultId) {
        const landed = reviewRef(review.scope.path, branchRef(review.branch)) === (review.integrationCommit ?? review.commit);
        this.save({ ...current, ...(!landed && !current.pushedCommit ? { integration: undefined } : {}),
          message: current.pushedCommit ? `已推送 ${current.pushedCommit}，请继续完成验收。` : landed ? acceptanceFailure(error) : failure(error) });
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
    const manualHead = local && local !== target && local !== landing ? local : undefined;
    if (manualHead) {
      // A person may have resolved the conflict and pushed it outside Studio. Only reconcile, never push their other commits.
      try { reviewGit(path, ["merge-base", "--is-ancestor", landing, manualHead]); }
      catch { throw conflict("开发分支已变化且不包含验收提交，请重新准备并复测。"); }
    } else if (local === landing && (target !== landing || result.state === "accepted")) {
      if (!independent || onBranch(path, branch)) localReviewEdits(path, target, landing, delivery);
      if (!independent && !onBranch(path, branch)) this.back(review);
    } else {
      this.host.orchestration.assertUserAcceptance(taskId, resultId);
      integrateReview(path, branch, target, landing, review.checkout, delivery, independent, commit);
    }
    const expected = manualHead ?? landing;
    if (!independent && (!onBranch(path, branch) || reviewRef(path) !== expected)) throw conflict("本地开发分支与业务版本不匹配，请核对后重试。");
    const check = () => {
      this.host.orchestration.assertUserAcceptance(taskId, resultId);
      if (this.read(taskId)?.integration !== integration || reviewRef(path, branchRef(branch)) !== expected) throw conflict("开发分支或交付已变化，请核对后重试。");
    };
    check();
    const pushedCommit = await pushReview(path, branch, target, landing, check, manualHead);
    check();
    const confirmed = { ...review, pushedCommit };
    this.save(confirmed, false);
    this.acceptPushed(confirmed);
  }

  async act(scope: Scope, input: PlaneOriginalReviewAction, sharedUnity = false): Promise<void> {
    if (!input || typeof input.resultId !== "string") throw new HostError("bad_request", "请选择工单交付版本。");
    if (input.action === "prepare") return this.prepare(scope, input.resultId, input.branch);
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
        try { this.back(matching); }
        catch (error) { this.save({ ...matching, message: `工单已退回，原工程待切回。 ${failure(error)}` }); }
      }
      return;
    }
    if (this.preparing.has(scope.id)) throw conflict("正在准备验收版本，请等卡片更新后再试。");
    if (!review || review.resultId !== input.resultId || review.scope.planHash !== scope.planHash || !review.commit || !review.target || input.commit !== review.commit) {
      throw conflict("验收版本已变化，请刷新后再操作。");
    }
    const { path } = scope, { branch, checkout, commit, target, resultId } = review;
    if (input.action === "integrate" && review.state === "integrated") return;
    if (input.action === "integrate" && review.integration) return this.finish(review);
    const needsRecoveryEvidence = !!review.integration && !this.evidence(review) && (input.action === "evidence" || input.action === "self-test");
    if (review.integration && !needsRecoveryEvidence) throw conflict("请先恢复上一次接入操作。");
    if (input.action === "back") return this.back(review);
    const result = this.latest(scope, resultId);
    const deliveryPaths = review.deliveryPaths ?? changedPaths(result);
    const head = reviewRef(path, branchRef(branch));
    if (head !== target && !(needsRecoveryEvidence && head === (review.integrationCommit ?? commit))) throw conflict("开发分支已前进，请准备最新版本并复测。");
    if (input.action === "self-test") {
      if (needsCandidate(scope, result, commit)) throw conflict("请用工单卡片中的「共享 Unity 验收」运行这版交付。");
      this.launchSelfTest(scope, review, result);
      return;
    }
    this.protectOtherCheckouts(review);
    if (input.action === "evidence") {
      const evidence = input.evidence;
      if (!evidence || ![evidence.environment, evidence.tested, evidence.untested, evidence.artifacts].every((text) => typeof text === "string" && text.length <= 4000) ||
          !evidence.environment.trim() || !evidence.tested.trim()) throw new HostError("bad_request", "请填写实际验证环境和已测结果，每项最多 4000 字。");
      if (onBranch(path, checkout)) {
        if (reviewRef(path) !== commit) throw conflict("现场已不是这版验收提交，请核对后再登记。");
      }
      const localEdits = localReviewEdits(path, target, commit, deliveryPaths);
      this.save({ ...review, localEdits, evidence: { environment: evidence.environment, tested: evidence.tested, untested: evidence.untested, artifacts: evidence.artifacts } });
    } else if (input.action === "switch") {
      this.host.orchestration.assertUserAcceptance(scope.taskId, resultId);
      const next = `amo/review/${scope.id}/${commit}`;
      localReviewEdits(path, target, commit, deliveryPaths);
      if (onBranch(path, next) && reviewRef(path) === commit) return;
      if (!onBranch(path, branch) || reviewRef(path) !== target) throw conflict("请先在原工程打开工单的目标开发分支。");
      if (!reviewRef(path, branchRef(next))) reviewGit(path, ["update-ref", branchRef(next), commit, ""]);
      this.save({ ...review, checkout: next });
      const localEdits = switchReview(path, next, target, commit, deliveryPaths);
      this.save({ ...review, checkout: next, localEdits, state: "testing", message: "已切换，请检查构建并验证功能。" });
    } else if (input.action === "integrate") {
      const evidence = this.evidence(review);
      if (!evidence) throw conflict(needsEvidence);
      this.host.orchestration.assertUserAcceptance(scope.taskId, resultId);
      if (result.independentVerification) needsCandidate(scope, result, commit);
      const dirs = deliveryPolicy(scope, target, result);
      if (review.fixtures && JSON.stringify(review.fixtures) !== JSON.stringify(dirs)) throw conflict("验收目录规则已变化，请重新准备验收版本。");
      const landing = integrationCommit(path, target, commit, dirs);
      const pending = { ...review, integration: integrationText(landing, evidence),
        ...(sharedUnity || landing !== commit ? { integrationCommit: landing, requiresCheckout: !sharedUnity, deliveryPaths: deliveryPaths.filter((file) => !isFixtureFile(file, dirs)) } : {}) };
      this.save(pending);
      await this.finish(pending);
    } else throw new HostError("bad_request", "无法识别此验收操作。");
  }
}
