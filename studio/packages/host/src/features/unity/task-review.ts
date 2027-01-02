import { realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { isCommon, type PlaneUnityBuildTarget, type TaskUnityMode } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { isOrderWorker, isolatedOrderOwner } from "../../store/work-order-identity.js";
import { workOrder } from "../../store/work-order.js";
import type { Store } from "../../store/store.js";
import { taskExecutionPermission } from "../../store/task-execution-permission.js";
import { reviewGit, reviewRef, reviewRoot, withinReviewPath } from "../repository/review-repository.js";

import { batchTestName } from "./shared-sequence.js";
import { compatibleSnapshotHead, isWorkingSnapshotValid, matchesWorkingSnapshot, type WorkingSnapshot } from "./working-snapshot.js";
import { unityRoute } from "./acceptance-settings.js";
import { pluginAccepting, withPluginWork } from "../../plugins/ports.js";
import { currentMessagePurpose } from "../../runtime/message-purpose.js";
import { SharedUnityReviews } from "./shared-review.js";
import type { OrderReview, OrderReviews, OrderVerification, TaskVerificationInput, UnityCandidate } from "../verification/order-contract.js";
import { hasUnityEditorProject } from "./project.js";
import { resolveUnityLayout } from "../unityproject/unity-layout.js";
import { validatePersonalInputs, type ExternalTestSource } from "../verification/editmode-source.js";

const conflict = (message: string) => new HostError("conflict", message);
type LocalRequest = (TaskVerificationInput | { action: "precheck"; buildTarget?: PlaneUnityBuildTarget; method?: string; playModeFile?: string; additionalTests?: string[] }) & {
  commit?: string; mode?: TaskUnityMode; runId?: string; snapshotPaths?: string[]; noGraphics?: true; editModeFile?: string; rerun?: true;
  businessSource?: "head"; testSource?: ExternalTestSource;
};
function taskSession(store: Store, sessionId: string) {
  const session = store.getSession(sessionId);
  const task = session?.taskId ? store.getTask(session.taskId) : undefined;
  const workspace = task && store.getWorkspace(task.workspaceId);
  if (!session || !task || !workspace || session.workspaceId !== workspace.id || isCommon(workspace) ||
      task.lead || task.archivedAt || task.remote || session.botLeadTerm || session.archivedAt || session.kind === "sub" ||
      session.runtime === "remote" || session.writer !== "workbench" || workspace.archivedAt ||
      task.topicId && store.getTopic(task.topicId)?.archivedAt !== null || isolatedOrderOwner(store, task.id) ||
      isOrderWorker(store, task.id) || workOrder(store, task.id)) return;
  return { task, session, workspace };
}

export function canVerifyTaskUnity(store: Store, sessionId: string): boolean {
  const target = taskSession(store, sessionId);
  return !!target && hasUnityEditorProject(target.workspace.path);
}

export function taskUnityCandidate(store: Store, sessionId: string, scope: "workspace" | "snapshot" = "workspace") {
  const context = taskSession(store, sessionId);
  if (!context) throw new HostError("read_only", "请从要验证的任务自己的本地执行会话发起。");
  const { task, session, workspace } = context;
  const path = workspace.path, cwd = session.cwd ?? path;
  let root: string, commit: string, base: string, changes: string[];
  try {
    root = reviewRoot(cwd);
    const registered = reviewRoot(path);
    const common = (dir: string) => realpathSync(reviewGit(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim());
    const mapped = join(registered, relative(root, realpathSync(cwd)));
    if (relative(common(registered), common(root)) || !withinReviewPath(realpathSync(path), mapped)) {
      throw conflict("会话工作目录与本任务登记的 Git 项目不匹配。请回到该任务的执行目录。");
    }
    const head = reviewRef(root);
    if (!head) throw conflict("此任务的执行目录还没有可以验证的 Git 提交。");
    commit = head;
    const registeredHead = reviewRef(registered);
    const forkBase = registeredHead && registeredHead !== commit ? reviewGit(root, ["merge-base", commit, registeredHead]).trim() : null;
    base = forkBase && forkBase !== commit ? forkBase : reviewRef(root, "HEAD^") ?? commit;
    // The snapshot reader independently verifies the selected inputs. Avoid inspecting other tasks'
    // files and their checkout filters on every queue tick.
    changes = scope === "snapshot" ? [] : reviewGit(root, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal", "--ignore-submodules=none"]).split("\0").filter(Boolean);
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw conflict("无法核对本任务执行目录的 Git 版本，请检查项目与工作树后再试。");
  }
  const layout = resolveUnityLayout(path, commit);
  if (!layout) throw conflict("本任务登记项目在当前提交中没有 Unity 工程。");
  // A project introduced by the current commit has no earlier Unity layout to compare against.
  if (!resolveUnityLayout(path, base)) base = commit;
  const candidate = { jobId: `local-task:${task.id}:${workspace.id}`, taskId: task.id, path, base, item: task.title, resultId: "commit:" + commit, commit,
    executionSessionId: session.id, workspaceId: workspace.id } satisfies UnityCandidate;
  const mayStart = task.column !== "done" && !task.holderSwitch && !session.holderRetired && taskExecutionPermission(store, task.id) !== "read-only" &&
    session.options.permission !== "plan" && session.options.permission !== "read-only";
  return { candidate, changes, root, mayStart, directory: layout.directory };
}

function snapshotCandidate(candidate: UnityCandidate, snapshot: WorkingSnapshot) {
  return { ...candidate, base: snapshot.head, commit: snapshot.commit, resultId: "snapshot:" + snapshot.snapshotId, snapshot };
}

function snapshotScope(snapshot: WorkingSnapshot) {
  return { ephemeral: true as const, source: snapshot.source, head: snapshot.head,
    ...(snapshot.headOnly ? { businessSource: "head" as const } : { snapshotPaths: snapshot.changedPaths }),
    ...(snapshot.testSource && { testSource: snapshot.testSource }),
    scopeNote: (snapshot.headOnly ? "业务文件全部沿用 HEAD。" : "只验证列出的改动及必要的配套 .meta，其余文件沿用 HEAD。") +
      (snapshot.testSource ? "独立测试仅加入隔离快照。" : "") + "不能用于正式交付。" };
}

/** Local sessions and approved orders share one queue. Only an installed order provider may advance an order run. */
export class UnityVerification {
  readonly reviews: SharedUnityReviews;
  private orderCallbacks?: OrderReview;
  get orders() { return this.orderCallbacks; }

  constructor(private readonly store: Store) {
    this.reviews = new SharedUnityReviews(() => store, run => {
      if (run.executionSessionId) {
        try {
          const { candidate, changes, mayStart, root, directory } = taskUnityCandidate(store, run.executionSessionId, run.snapshot ? "snapshot" : "workspace");
          if (run.snapshot) {
            const s = run.snapshot;
            return mayStart && candidate.jobId === run.jobId && candidate.path === run.path && candidate.workspaceId === run.workspaceId &&
              candidate.taskId === s.taskId && s.taskId === run.taskId && s.sessionId === run.executionSessionId && run.commit === s.commit &&
              run.resultId === "snapshot:" + s.snapshotId && directory === s.directory && !relative(root, s.worktree) &&
              isWorkingSnapshotValid(run.path, s) && compatibleSnapshotHead(s, candidate.commit);
          }
          return mayStart && !changes.length && candidate.jobId === run.jobId && candidate.taskId === run.taskId && candidate.path === run.path &&
            candidate.workspaceId === run.workspaceId && candidate.resultId === run.resultId && candidate.commit === run.commit;
        } catch { return false; }
      }
      return this.orders?.current(run) ?? false;
    }, id => this.orders?.changed(id), run => !!run.executionSessionId || !!this.orders?.enabled(),
      undefined, run => !!run.executionSessionId || !!this.orders, id => this.orders?.progress?.(id),
      run => {
        if (run.snapshot || !run.workspaceId || store.getTask(run.taskId)?.workspaceId !== run.workspaceId) return false;
        if (!run.executionSessionId) return !!this.orders?.enabled() && !!this.orders.shareable?.(run);
        const source = store.getSession(run.executionSessionId);
        return source?.taskId === run.taskId && source.workspaceId === run.workspaceId &&
          run.jobId === `local-task:${run.taskId}:${run.workspaceId}` && !isOrderWorker(store, run.taskId) && !workOrder(store, run.taskId);
      });
  }

  forOrders(): OrderVerification {
    const r = this.reviews;
    const reviews = Object.freeze<OrderReviews>({
      prepareWorker: (...args) => r.prepareWorker(...args),
      bindCandidate: (...args) => r.bindCandidate(...args),
      proof: (...args) => r.proof(...args),
      view: (...args) => r.view(...args),
      enqueue: (...args) => r.enqueue(...args),
      latestRun: (...args) => r.latestRun(...args),
      failedBotRun: (...args) => r.failedBotRun(...args),
      failedBotRuns: (...args) => r.failedBotRuns(...args),
      validateRepairFiles: (...args) => r.validateRepairFiles(...args),
      hasRepairChange: (...args) => r.hasRepairChange(...args),
      sameTreeFailedRun: (...args) => r.sameTreeFailedRun(...args),
      botEditor: (...args) => r.botEditor(...args),
      botOutcome: (...args) => r.botOutcome(...args),
      readRunLog: (...args) => r.readRunLog(...args),
      record: (...args) => r.record(...args),
      deliveryScreenshots: (...args) => r.deliveryScreenshots(...args),
      matchesDeliveryMedia: (...args) => r.matchesDeliveryMedia(...args),
      media: (...args) => r.media(...args),
    });
    return Object.freeze<OrderVerification>({
      reviews,
      pendingOrders: () => r.hasPendingOrders(),
      resumeOrders: () => r.resume(),
      connect: callbacks => {
        if (this.orders) throw new HostError("conflict", "工单验收已接入。");
        this.orderCallbacks = callbacks;
      },
    });
  }

  canVerifyTaskUnity(sessionId: string): boolean {
    return process.platform === "win32" && canVerifyTaskUnity(this.store, sessionId);
  }

  async verifyUnityForTask(sessionId: string, input: LocalRequest) {
    let snapshotStatus = false;
    if (input.action === "status" && input.runId) {
      const { candidate } = taskUnityCandidate(this.store, sessionId, "snapshot");
      const snapshot = this.reviews.snapshotFor(candidate, input.runId);
      snapshotStatus = !!snapshot;
      await this.reviews.waitForRun(snapshot ? snapshotCandidate(candidate, snapshot) : candidate, input.runId);
    }
    // Recheck the session, working tree and commit after any wait.
    const useSnapshot = !!(input.snapshotPaths?.length || input.businessSource || input.testSource);
    const explicit = input.action === "log" || snapshotStatus ||
      (input.action === "start" || input.action === "precheck") && useSnapshot;
    const { candidate: current, changes, root, mayStart } = taskUnityCandidate(this.store, sessionId, explicit ? "snapshot" : "workspace");
    if (input.action === "log") return this.reviews.readRunLog(current, input);
    if (input.action === "start" || input.action === "precheck") {
      if (!pluginAccepting(this.store, "unity")) throw conflict("Unity 验收已停止接单。");
      if (!mayStart || currentMessagePurpose(this.store, sessionId) === "inquiry") throw new HostError("read_only", "只读会话或只读询问不能启动 Unity 验收。");
      if ((input.action === "start" || input.commit) && input.commit !== current.commit)
        throw conflict("候选提交与本会话的当前 Git 提交不一致。请用 status 核对完整提交号，不能把预检的临时快照提交号当成当前 HEAD。");
      if (changes.length && !useSnapshot) throw conflict("任务执行目录有未提交改动。请用 snapshotPaths 只列出这次要验证的改动，或用 businessSource=head 仅验收提交。");
      validatePersonalInputs(input, input.mode === "editmode");
      if (input.editModeFile && (input.mode !== "editmode" || !input.method || input.playModeFile) || input.playModeFile && input.mode === "editmode")
        throw new HostError("bad_request", "请为指定方法提供匹配的 editModeFile 或 playModeFile。");
      return withPluginWork(this.store, "unity", async () => {
        let snapshot: WorkingSnapshot | undefined, accepted = false;
        const freezeStart = Date.now();
        try {
          if (useSnapshot) {
            snapshot = await this.reviews.snapshots.freeze(current.workspaceId, { cwd: root, projectPath: current.path, head: current.commit,
              paths: input.snapshotPaths ?? [], headOnly: input.snapshotPaths ? undefined : true, testSource: input.testSource, taskId: current.taskId, sessionId });
            const after = taskUnityCandidate(this.store, sessionId, "snapshot");
            if (!after.mayStart || after.candidate.jobId !== current.jobId || after.candidate.commit !== current.commit ||
                relative(root, after.root) || currentMessagePurpose(this.store, sessionId) === "inquiry") throw conflict("快照期间任务或版本已变化。");
          }
          const candidate = snapshot ? { ...snapshotCandidate(current, snapshot), freezeMs: Math.max(0, Date.now() - freezeStart) } : current;
          if (input.action === "precheck") return { ...await this.reviews.precheck({ ...candidate, unityTestSource: snapshot?.testSource?.projectedFile ?? input.editModeFile ?? input.playModeFile },
            input), commit: candidate.commit,
            ...(snapshot ? snapshotScope(snapshot) : { ephemeral: false, source: "commit" }) };
          const result = this.start(candidate, input);
          const original = snapshot && this.reviews.snapshotFor(current, result.runId);
          accepted = !snapshot || snapshot.snapshotId === original?.snapshotId;
          return { ...result, ...(original && { ...snapshotScope(original), currentHead: current.commit,
            resultId: "snapshot:" + original.snapshotId, commit: original.commit }),
            ...(!accepted && { existingRun: true }) };
        } finally {
          if (snapshot && !accepted) await this.reviews.snapshots.release(snapshot);
        }
      });
    }
    const snapshot = input.runId ? this.reviews.snapshotFor(current, input.runId) : undefined;
    const candidate = snapshot ? snapshotCandidate(current, snapshot) : current;
    const review = this.reviews.view(candidate), outcome = await this.reviews.botOutcome(candidate);
    if (input.runId && outcome?.id !== input.runId && outcome?.recoveredFrom !== input.runId) throw conflict("候选或运行已变化，请重新查询 status。");
    let blocked: string | undefined, imagePath: string | undefined, videoPath: string | undefined;
    try { this.reviews.assertTaskWorktree(current); }
    catch (error) { blocked = error instanceof Error ? error.message : "共享验收树不可用。"; }
    if (outcome?.visualAudit?.screenshots) {
      imagePath = outcome.screenshotPaths?.[0];
    } else if (outcome?.image) {
      try { imagePath = this.reviews.media(candidate.taskId, outcome.id, "image").path; } catch { /* A failed capture may only have logs. */ }
    } else if (outcome?.video) {
      try { videoPath = this.reviews.media(candidate.taskId, outcome.id, "video").path; } catch { /* The run may have no saved recording to open. */ }
    }
    const matches = snapshot && await matchesWorkingSnapshot(root, snapshot, current.commit);
    return { resultId: candidate.resultId, commit: candidate.commit, modes: ["compile", "editmode", "test", "visual"], outcome, imagePath, videoPath,
      acceptance: unityRoute(this.store, current.taskId), ...(snapshot && { ...snapshotScope(snapshot), currentHead: current.commit, matchesWorkingTree: matches }),
      screenshotPaths: outcome?.screenshotPaths ?? ((imagePath || videoPath) && outcome ? this.reviews.screenshots(candidate.taskId, outcome.id) : undefined),
      ...(outcome?.screenshotPaths && (outcome.mode === "editmode" || outcome.mode === "test") && {
        screenshotNote: (outcome.state === "failed" ? "本轮测试失败，截图可能只覆盖部分步骤。" : "") +
          "仅供本轮测试排查，未做正式画面验收。用 view_image 打开 screenshotPaths 中的本地 PNG，禁止通过日志传输图片。",
      }),
      blocked, position: review?.position,
      history: review?.history.slice(0, 20), ...(!snapshot && { dirtyPaths: changes.slice(0, 12).map((row) => row.slice(3)) }),
      ...(snapshot ? { message: matches ? snapshot.head === current.commit ? "申报范围与快照一致，未比较其他工作区改动。" :
        "基线已前进，核对后未发现影响本次验收的输入变化。结果仍属于原快照。" : "申报文件或基线已变化，本轮仅保留为旧快照记录。" } :
        changes.length ? { message: "可用 businessSource=head 仅验收提交，或用 snapshotPaths 只冻结这次要验证的改动。独立 EditMode 用例请用 testSource 单独声明。" } : {}) };
  }

  private start(candidate: UnityCandidate & { snapshot?: WorkingSnapshot }, input: Extract<LocalRequest, { action: "start" }>) {
    const mode = input.mode ?? "visual";
    if (input.noGraphics && mode !== "editmode" && mode !== "test") throw conflict("只有无需图形设备的 EditMode 或 PlayMode 纯测试可以指定 noGraphics。");
    if (mode === "compile") {
      if (input.method || input.seconds || input.playModeFile) throw new HostError("bad_request", "仅编译不接受测试方法、测试源码和旧版时长参数。");
    } else {
      if ((mode === "test" || mode === "editmode") && input.seconds) throw new HostError("bad_request", "自动化测试不接受旧版时长参数。");
      try {
        if (!batchTestName(input.method, mode)) throw new Error();
      } catch {
        if (mode === "editmode") throw new HostError("bad_request", "请填写 UnityTests.EditMode.命名空间.类.方法。");
        throw new HostError("bad_request", "测试和画面验收请填写 UnityTests.PlayMode.命名空间.类.方法。只检查编译请改用 mode=compile 并省略 method。缺少测试不影响继续开发。");
      }
    }
    const editor = this.reviews.botEditor(candidate);
    const runId = this.reviews.enqueue({ ...candidate, unityTestSource: candidate.snapshot?.testSource?.projectedFile ?? input.editModeFile ?? input.playModeFile, noGraphics: input.noGraphics }, { ...candidate, editor, method: input.method || undefined, buildTarget: input.buildTarget, seconds: input.seconds,
      requireFramework: input.requireFramework, additionalTests: input.additionalTests, reuse: input.reuse, criteria: input.criteria }, true, input.criteria?.length, mode, input.rerun);
    return { runId, mode, resultId: candidate.resultId, commit: candidate.commit };
  }
}
