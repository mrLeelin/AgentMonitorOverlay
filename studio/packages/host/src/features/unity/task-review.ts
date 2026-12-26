import { realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { isCommon, type TaskUnityMode } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { isOrderWorker, isolatedOrderOwner } from "../../store/work-order-identity.js";
import { workOrder } from "../../store/work-order.js";
import type { Store } from "../../store/store.js";
import { reviewGit, reviewRef, reviewRoot, withinReviewPath } from "../repository/review-repository.js";

import { sequenceTestName } from "./shared-sequence.js";
import { currentMessagePurpose } from "../../runtime/message-purpose.js";
import { SharedUnityReviews } from "./shared-review.js";
import type { OrderReview, OrderReviews, OrderVerification, TaskVerificationInput, UnityCandidate } from "../verification/order-contract.js";
import { hasUnityEditorProject } from "./project.js";
import { resolveUnityLayout } from "../unityproject/unity-layout.js";

const conflict = (message: string) => new HostError("conflict", message);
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

export function taskUnityCandidate(store: Store, sessionId: string) {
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
    changes = reviewGit(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal", "--ignore-submodules=none"]).split("\0").filter(Boolean);
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw conflict("无法核对本任务执行目录的 Git 版本，请检查项目与工作树后再试。");
  }
  if (!resolveUnityLayout(path, commit)) throw conflict("本任务登记项目在当前提交中没有 Unity 工程。");
  // A project introduced by the current commit has no earlier Unity layout to compare against.
  if (!resolveUnityLayout(path, base)) base = commit;
  const candidate = { jobId: `local-task:${task.id}:${workspace.id}`, taskId: task.id, path, base, item: task.title, resultId: "commit:" + commit, commit,
    executionSessionId: session.id, workspaceId: workspace.id } satisfies UnityCandidate;
  return { candidate, changes, mayStart: session.options.permission !== "plan" && session.options.permission !== "read-only" };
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
          const { candidate, changes, mayStart } = taskUnityCandidate(store, run.executionSessionId);
          return mayStart && !changes.length && candidate.jobId === run.jobId && candidate.taskId === run.taskId && candidate.path === run.path &&
            candidate.workspaceId === run.workspaceId && candidate.resultId === run.resultId && candidate.commit === run.commit;
        } catch { return false; }
      }
      return this.orders?.current(run) ?? false;
    }, id => this.orders?.changed(id), run => !!run.executionSessionId || !!this.orders?.enabled(),
      undefined, run => !!run.executionSessionId || !!this.orders, id => this.orders?.progress?.(id),
      run => {
        if (!run.workspaceId || store.getTask(run.taskId)?.workspaceId !== run.workspaceId) return false;
        if (!run.executionSessionId) return !!this.orders?.enabled() && !!this.orders.shareable?.(run);
        const source = store.getSession(run.executionSessionId);
        return source?.taskId === run.taskId && source.workspaceId === run.workspaceId &&
          run.jobId === `local-task:${run.taskId}:${run.workspaceId}` && !isOrderWorker(store, run.taskId) && !workOrder(store, run.taskId);
      });
  }

  forOrders(): OrderVerification {
    const r = this.reviews;
    const reviews = Object.freeze<OrderReviews>({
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
      media: (...args) => r.media(...args),
    });
    return Object.freeze<OrderVerification>({
      reviews,
      connect: callbacks => {
        if (this.orders) throw new HostError("conflict", "工单验收已接入。");
        this.orderCallbacks = callbacks;
      },
    });
  }

  canVerifyTaskUnity(sessionId: string): boolean {
    return process.platform === "win32" && canVerifyTaskUnity(this.store, sessionId);
  }

  async verifyUnityForTask(sessionId: string, input: TaskVerificationInput & { commit?: string; mode?: TaskUnityMode; runId?: string }) {
    if (input.action === "status" && input.runId) {
      await this.reviews.waitForRun(taskUnityCandidate(this.store, sessionId).candidate, input.runId);
    }
    // Recheck the session, working tree and commit after any wait.
    const { candidate, changes, mayStart } = taskUnityCandidate(this.store, sessionId);
    if (input.action === "log") return this.reviews.readRunLog(candidate, input);
    if (input.action === "start") {
      if (!mayStart || currentMessagePurpose(this.store, sessionId) === "inquiry") throw new HostError("read_only", "只读会话或只读询问不能启动 Unity 验收。");
      if (input.commit !== candidate.commit) throw new HostError("conflict", "候选提交与本会话的当前 Git 提交不一致。请先用 status 核对完整提交号。");
      const mode = input.mode ?? "visual";
      if (mode === "compile") {
        if (input.method || input.seconds || input.playModeFile) throw new HostError("bad_request", "仅编译不接受测试方法、测试源码和旧版时长参数。");
      } else {
        if (mode === "test" && input.seconds) throw new HostError("bad_request", "自动化测试不接受旧版时长参数。");
        try {
          if (!sequenceTestName(input.method)) throw new Error();
        } catch {
          throw new HostError("bad_request", "测试和画面验收请填写 UnityTests.PlayMode.命名空间.类.方法。只检查编译请改用 mode=compile 并省略 method。缺少测试不影响继续开发。");
        }
      }
      if (changes.length) throw new HostError("conflict", "任务执行目录有未提交改动，请保留现场并请用户确认候选版本。");
      const editor = this.reviews.botEditor(candidate);
      const runId = this.reviews.enqueue({ ...candidate, unityTestSource: input.playModeFile }, { ...candidate, editor, method: input.method || undefined, buildTarget: input.buildTarget, seconds: input.seconds,
        requireFramework: input.requireFramework, additionalTests: input.additionalTests, reuse: input.reuse, criteria: input.criteria }, true, input.criteria?.length, mode);
      return { runId, mode, resultId: candidate.resultId, commit: candidate.commit };
    }
    const review = this.reviews.view(candidate), outcome = await this.reviews.botOutcome(candidate);
    if (input.runId && outcome?.id !== input.runId) throw conflict("候选或运行已变化，请重新查询 status。");
    let blocked: string | undefined, imagePath: string | undefined, videoPath: string | undefined;
    try { this.reviews.assertTaskWorktree(candidate); }
    catch (error) {
      blocked = error instanceof Error ? error.message : "共享验收树不可用。";
      if (!this.orders) blocked += " 普通任务只复用已登记的共享验收树。请确认工作台的验收目录，或使用已配置的完整工作台。";
    }
    if (outcome?.image) {
      try { imagePath = this.reviews.media(candidate.taskId, outcome.id, "image").path; } catch { /* A failed capture may only have logs. */ }
    } else if (outcome?.video) {
      try { videoPath = this.reviews.media(candidate.taskId, outcome.id, "video").path; } catch { /* The run may have no saved recording to open. */ }
    }
    return { resultId: candidate.resultId, commit: candidate.commit, modes: ["compile", "test", "visual"], outcome, imagePath, videoPath,
      screenshotPaths: (imagePath || videoPath) && outcome ? this.reviews.screenshots(candidate.taskId, outcome.id) : undefined, blocked, position: review?.position,
      history: review?.history.slice(0, 20), dirtyPaths: changes.slice(0, 12).map((row) => row.slice(3)),
      ...(changes.length ? { message: "任务执行目录有未提交改动，当前提交不包含这些改动。请保留现场并请用户确认候选版本。" } : {}) };
  }
}
