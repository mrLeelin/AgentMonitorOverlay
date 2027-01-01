import { useId, useLayoutEffect, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { supportsLeadRuntime, type HostEvent, type ModelProfile, type PlaneBotExecutionChoice, type PlaneBotJob, type SessionForkOptions, type StudioBot, type Task, type Workspace, type WorktreeCheckoutMode } from "@amo-studio/protocol";
import { Check, Send, X } from "lucide-react";
import { BotAvatar } from "../bots/BotAvatar.js";
import { useModelSummary } from "../bots/BotSettingsSections.js";
import { gorillaProjectFromSource, intakeDeliveryForProject, type IntakeDelivery } from "@amo-studio/protocol";
import { CheckoutModePicker, checkoutHint, checkoutLabel } from "../worktrees/CheckoutModePicker.js";
import { useWorktreeLocations, worktreeKey, worktreeTitle } from "../worktrees/locations.js";
import { focusCanvasTarget } from "../bots/lead-navigation.js";
import { openReview } from "../gitreview/open.js";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { Modal } from "../lib/Modal.js";
import { Markdown } from "../lib/markdown.js";
import { revealInExplorer } from "../lib/openin.js";
import { useSettings } from "../settings/useSettings.js";
import { WorktreeSettingsPending } from "../settings/worktreeSettings.js";
import { TaskWorkflow } from "../task/TaskWorkflow.js";
import { earlyStage, unityProgressText, unityStage } from "./unityEvidence.js";
import { AcceptanceChecks } from "../task/AcceptanceChecks.js";
import { teamBoardMessage } from "./SharedTeamBoard.js";
import { PlaneBotPlan, PlaneBotReplanControl } from "./PlaneBotPlan.js";
import { PlaneOriginalReview } from "./PlaneOriginalReview.js";
import { PlaneBotReviewDialog, type ReviewTab, type ReviewTabMeta } from "./PlaneBotReviewDialog.js";
import { planeBotArchiveReason, planeBotNeedsReplan } from "./planeBotAttention.js";
import { planeDeliveryFiles } from "./planeDeliveryFiles.js";
import { OrderGitReview } from "./OrderGitReview.js";
import type { TaskWorkflow as Workflow } from "@amo-studio/protocol";
import "./plane-bot.css";

const status: Record<PlaneBotJob["state"], string> = {
  queued: "已接单，排队中", planning: "Bot 正在分析", "awaiting-approval": "计划待确认", starting: "正在启动执行任务", declined: "已放弃",
  executing: "Bot 已进入独立工作树", "awaiting-user": "需要你答复或授权", paused: "执行已暂停", review: "等待人工验收",
  reported: "本地已结束 · 未提交猩球", sending: "已验收，正在回写猩球", sent: "已提交猩球验收", failed: "Bot 执行失败", archived: "工单已归档",
};

function writebackFailed(job: Pick<PlaneBotJob, "state" | "error" | "failureStage">, taskDone = false): boolean {
  return job.state === "failed" && (job.failureStage === "writeback" || !job.failureStage && (taskDone || job.error === "不支持的工作项操作"));
}

export function planeBotRetryLabel(job: PlaneBotJob) {
  if (job.failureStage === "rework") return "重试返工";
  if (job.failureStage === "writeback") return job.rootTaskId ? "核对并重试回写" : "重试回写";
  return job.taskId ? "重试执行" : job.rootTaskId ? "重试分析" : "重试接单";
}

export function planeBotStatus(job: Pick<PlaneBotJob, "state" | "systemPauseReason" | "error" | "failureStage" | "mode" | "baseDrift" | "requesterReview" | "awaitingRequester" | "unityFailure" | "unityEnvironment" | "archiveReason" | "manualIntake" | "rootTaskId" | "delivery" | "activity" | "originalReview"> & { reportOnly?: true }, taskDone = false): string {
  const archiveReason = planeBotArchiveReason(job);
  if (archiveReason === "requester-confirmed") return "发起人已验收通过，可以归档";
  if (archiveReason === "done") return "猩球原单已完成，可以归档";
  if (archiveReason === "cancelled") return "猩球原单已取消，可以归档";
  if (archiveReason === "original-archived") return "猩球原单已归档，可以归档本地专题";
  if (archiveReason === "original-missing") return "在 猩球原项目中已找不到原单，可以归档本地专题";
  if (job.state === "failed" && job.failureStage === "rework") return "返工已暂停";
  if (job.delivery?.reportOnly || job.reportOnly) {
    if (job.state === "review") return "交付有未完成项 · 待处理";
    if (job.state === "sending") return "正在提交核对报告";
    if (job.state === "sent") return "报告已提交猩球 · 待发起人审核";
    if (job.state === "failed") return "报告送审未完成";
  }
  if (job.state === "sent" && job.requesterReview === "waiting") return "已通知发起人，等待验收";
  if (job.state === "awaiting-user" && job.awaitingRequester) return "已发猩球，等发起人回复";
  if (job.state === "paused" && job.systemPauseReason) return `执行已暂停 · ${job.systemPauseReason}`;
  if (planeBotNeedsReplan(job)) return "项目基准已变化，需要重新分析";
  if (job.unityEnvironment) return "Unity 验收环境异常，待处理";
  if (job.unityFailure && job.state === "awaiting-user") return "验收未通过，等待答复";
  if (job.state === "executing") {
    const progress = earlyStage(job.activity?.earlyUnity);
    if (progress) return progress;
    const unity = job.originalReview?.unity;
    if (job.delivery?.state === "submitted" && unity?.botVerification && !unity.botReport) return unityStage(unity.current);
    if (job.unityFailure) return "Unity 测试未通过";
  }
  if (job.unityFailure && job.state === "failed") return "Unity 验收未通过";
  if (job.manualIntake && job.state === "review") return "请到工程中验收";
  if (job.manualIntake && job.state === "executing") return "机器人正在处理";
  if (writebackFailed(job, taskDone)) return job.mode === "managed" ? "已验收，回写待处理" : "交付已验收，猩球回写失败";
  if (job.mode === "managed" && job.state === "executing") return job.baseDrift ? "基准已变化，等待重新批准" : "机器人带队";
  return status[job.state];
}

export function PlaneBotCanvasLink({ job, onOpen }: { job: PlaneBotJob; onOpen?(): void }) {
  const { rootTaskId, topicId } = job;
  if (!rootTaskId || !topicId || !window.amo?.openInWorkbench) return null;
  return <button type="button" className="btn-ghost small plane-bot-canvas-link" onClick={() => { onOpen?.(); void window.amo?.openInWorkbench?.(focusCanvasTarget(topicId, rootTaskId,
    !job.manualIntake && job.state === "review" && job.delivery ? { resultId: job.delivery.resultId } : undefined)); }}>
    <svg className="plane-bot-btn-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="7" height="7" /><rect x="14" y="3" width="7" height="7" /><rect x="14" y="14" width="7" height="7" /><rect x="3" y="14" width="7" height="7" /></svg>
    {job.manualIntake ? "查看执行画布" : "打开专题画布"}
  </button>;
}

export function PlaneBotExecutionLocation({ job, layout = "inline" }: { job: PlaneBotJob; layout?: "inline" | "grid" }) {
  if (!job.manualIntake) return null;
  const location = job.useWorktree === false ? "项目原目录" : job.checkoutMode ? "独立工作树 · " + checkoutLabel(job.checkoutMode) : "独立工作树";
  if (layout === "grid") {
    return <dl className="plane-bot-meta-grid" data-columns={job.startBranch ? "3" : "2"}>
      <div className="plane-bot-meta-cell">
        <dt className="plane-bot-meta-label">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" /></svg>
          执行位置
        </dt>
        <dd className="plane-bot-meta-value">{location}</dd>
      </div>
      {job.startBranch && <div className="plane-bot-meta-cell">
        <dt className="plane-bot-meta-label">
          <svg viewBox="0 0 24 24" aria-hidden="true"><line x1="6" y1="3" x2="6" y2="15" /><circle cx="18" cy="6" r="3" /><circle cx="6" cy="18" r="3" /><path d="M18 9a9 9 0 0 1-9 9" /></svg>
          {job.deliveryTarget ? "验收分支" : "起始分支"}
        </dt>
        <dd className="plane-bot-meta-value plane-bot-meta-branch" title={job.startBranch}>{job.deliveryTarget ? `origin/${job.deliveryTarget.branch}` : job.startBranch}</dd>
      </div>}
      <div className="plane-bot-meta-cell">
        <dt className="plane-bot-meta-label">
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" /></svg>
          分支状态
        </dt>
        <dd className="plane-bot-meta-value">{job.deliveryTarget ? `已锁定 · ${job.deliveryTarget.mode === "auto" ? "自动核验" : "人工验收"}` : "接单后已锁定"}</dd>
      </div>
    </dl>;
  }
  return <p className="side-note">执行位置：{location}{job.deliveryTarget ? ` · 验收分支 origin/${job.deliveryTarget.branch}` : job.startBranch ? ` · 起始分支 ${job.startBranch}` : ""} · 接单后已锁定</p>;
}

export function PlaneBotWritebackHistory({ job }: { job: PlaneBotJob }) {
  return !!job.writebackHistory?.length && <details className="plane-bot-writeback">
    <summary>猩球回写记录 · {job.writebackHistory.length} 项</summary>
    <ul>{job.writebackHistory.map((receipt) => <li key={receipt.resultId}>
      <code>{receipt.resultId}</code> · {receipt.state === "sent" ? <>评论 <code>{receipt.commentId}</code></> : "回执待核对"}
      {receipt.state === "sent" && receipt.sentAt && <> · <time dateTime={receipt.sentAt}>{new Date(receipt.sentAt).toLocaleString()}</time></>}
    </li>)}</ul>
  </details>;
}

function checkActive(check: PlaneBotJob["check"]): boolean {
  return check?.status === "queued" || check?.status === "running" || check?.status === "waiting";
}

export function planeBotCheckChanged(job: PlaneBotJob | null, event: HostEvent): boolean {
  const check = job?.check;
  return event.type === "session.upserted" && check?.sessionId === event.session.id && checkActive(check);
}

const longReplyHint = "内容较长，这里只显示前 4000 字，完整内容在 Bot 聊天里";

function fuzzyMatch(value: string, query: string): boolean {
  const needle = Array.from(query.trim().toLocaleLowerCase()).filter((char) => !/\s/.test(char));
  const haystack = Array.from(value.toLocaleLowerCase());
  let index = 0;
  for (const char of haystack) if (char === needle[index]) index++;
  return index === needle.length;
}

export function planeReviewTabMeta(job: PlaneBotJob): ReviewTabMeta {
  const checks = job.delivery?.acceptanceChecks;
  const botPassed = !!job.originalReview?.unity?.botReport?.passed;
  const verified = botPassed && checks?.length ? checks.length : (checks?.filter((c) => c.status === "verified").length ?? 0);
  const checksBadge = checks?.length ? `${verified}/${checks.length}` : undefined;
  const { paths, split } = planeDeliveryFiles(job);
  const filesBadge = job.useWorktree === false ? "编辑记录" : split ? `正式 ${split.formal.length} · 验收专用 ${split.fixtures.length}` : paths.size ? `${paths.size} 文件` : undefined;
  const review = job.originalReview;
  const diagnosticsAlert = !!(job.unityFailure || job.unityEnvironment
    || review?.unity?.current?.waitReason === "foreground" || review?.unity?.current?.waitReason === "paused"
    || review?.state === "blocked" || review?.state === "stale"
    || review?.selfTest?.state === "failed" || review?.selfTest?.state === "blocked"
    || review?.unity?.blocked);
  const unityState = review?.unity?.current?.state;
  const diagnosticsRunning = !diagnosticsAlert && (
    review?.selfTest?.state === "running"
    || (!!unityState && unityState !== "ready" && unityState !== "failed")
    || (!!review?.unity?.botVerification && !review.unity.botReport?.passed && job.state === "executing")
  );
  const remoteReview = review?.preserveLocal && review.resultId === job.delivery?.resultId ? review : undefined;
  return { checksBadge, filesBadge, diagnosticsAlert, diagnosticsRunning, remoteReview, reportOnly: job.delivery?.reportOnly };
}

export function PlaneBotDeliveryCard({ link, job, onJobChange, onReload, onOpen, compact = false, pageActions, splitDelivery = false, onOpenTab, reviewActive = false, tasks = [], workflow }: {
  reviewActive?: boolean; tasks?: readonly Task[]; workflow?: Workflow;
  link: HostLink; job: PlaneBotJob; onJobChange(job: PlaneBotJob): void; onReload?(): void; onOpen(id: string, sessionId?: string): void; compact?: boolean; pageActions?: ReactNode; splitDelivery?: boolean; onOpenTab?(tab: ReviewTab): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { delivery } = job;
  const taskId = job.rootTaskId ?? job.taskId;
  const managed = job.mode === "managed" ? job.delivery : undefined;
  const original = job.useWorktree === false;
  const trees = managed?.integratedWorktree ? [managed.integratedWorktree, ...managed.worktrees] : managed?.worktrees;
  const locations = useWorktreeLocations(link, job.workspaceId, original ? undefined : trees);
  const directory = (entry: string) => locations.get(worktreeKey(entry)) ?? entry;
  if (!delivery) return null;
  const check = job.check?.resultId === delivery.resultId ? job.check : undefined;
  const active = checkActive(check);
  const canCheck = !!taskId && job.state === "review" && delivery.state === "submitted" && !active && !check?.opinion;
  const verificationLong = delivery.verification.length > 240 || delivery.verification.split("\n").length > 3;
  const reviewableTrees = managed?.worktrees.filter((tree) => tree.changedPaths?.length !== 0) ?? [];
  const primaryTree = managed?.integratedWorktree ?? (reviewableTrees.length === 1 ? reviewableTrees[0] : undefined);
  const reviewEntry = original ? job.project?.path : primaryTree?.cwd ?? (managed?.worktrees.length === 1 ? managed.worktrees[0]?.cwd : undefined);
  const reviewDir = reviewEntry && directory(reviewEntry);
  const { paths: changedPaths, split } = planeDeliveryFiles(job);
  const reviewTree = (tree: NonNullable<typeof managed>["worktrees"][number]) => openReview({
    workspaceId: job.workspaceId, worktreeSessionId: tree.sessionId, base: tree.baseCommit, baseLabel: "批准的基准",
  });
  const start = async () => {
    if (!taskId) return;
    setBusy(true); setError("");
    try {
      onJobChange(await call(link, "POST /api/team-board/local/:id/bot/check", { id: taskId }, { resultId: delivery.resultId }));
    } catch (cause) {
      setError(teamBoardMessage(cause));
    } finally {
      // The completion event can arrive before the POST response, so reconcile after applying that response too.
      if (onReload) onReload();
      else {
        try {
          const latest = await call(link, "GET /api/team-board/local/:id/bot", { id: taskId });
          if (latest) onJobChange(latest);
        } catch { /* Keep the check error visible if the job cannot be reloaded. */ }
      }
      setBusy(false);
    }
  };
  const evidence = !compact && <>
    <div><strong>交付摘要</strong><p className="plane-bot-evidence">{delivery.summary}</p></div>
    <AcceptanceChecks checks={delivery.acceptanceChecks} />
    {verificationLong ? <details><summary>验证记录</summary><p className="plane-bot-evidence">{delivery.verification}</p></details>
      : <div><strong>验证记录</strong><p className="plane-bot-evidence">{delivery.verification}</p></div>}
  </>;
  const checkFeedback = <>
    {active && <p className="side-note" aria-live="polite">{check?.status === "waiting" ? "Bot 在等你回复" : "Bot 正在对照检查…"}</p>}
    {check?.opinion && <section className="plane-bot-opinion" aria-label="Bot 检查意见">
      <strong>Bot 检查意见</strong><div className="plane-bot-plan plane-bot-opinion-text"><Markdown source={check.opinion} /></div>
      {check.opinion.length >= 4000 && <p className="side-note">{longReplyHint}</p>}
    </section>}
    {(check?.status === "failed" || check?.status === "stopped") && <p className="form-error">{check.error || (check.status === "stopped" ? "Bot 检查已中止。" : "Bot 检查失败。")}</p>}
    {check?.status === "completed" && !check.opinion && <p className="side-note">Bot 没有给出意见</p>}
    {canCheck && !check && <p className="side-note">Bot 只读对照计划里的完成标准给意见，不会改变验收状态。</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </>;
  const engineering = managed && <section className="plane-bot-worktrees" aria-label="验收工程">
      {split ? <div className="plane-bot-delivery-files">
        <div className="plane-bot-section-head">
          <strong>正式改动 · {split.formal.length} 个文件</strong>
          {!!split.formal.length && <button type="button" className="btn-primary small" onClick={() => openReview({ workspaceId: job.workspaceId, planeDelivery: { taskId: managed.rootTaskId, resultId: delivery.resultId } })}>查看正式改动</button>}
        </div>
        {split.formal.length ? <ul>{split.formal.map(path => <li key={path}><code>{path}</code></li>)}</ul> : <p className="side-note">本次交付没有正式文件改动。</p>}
        <div className="plane-bot-section-head">
          <p className="side-note">另有 {split.fixtures.length} 个验收专用文件，不接入开发分支。</p>
          <button type="button" className="btn-ghost small" onClick={() => openReview({ workspaceId: job.workspaceId, base: split.base, commit: split.commit })}>查看完整验收版 · {split.formal.length + split.fixtures.length} 个文件</button>
        </div>
      </div> : <div className="plane-bot-files-review">
        <div>
          <strong>专题文件 Review</strong>
          <p className="side-note">{original ? "按本工单执行会话的文件编辑记录查看。" :
            !reviewableTrees.length ? "这份交付没有工作树文件改动。" :
              `${changedPaths.size ? `${changedPaths.size} 个改动文件。` : ""}${managed.integratedWorktree ? "查看集成工作树。" : reviewableTrees.length > 1 ? "按执行工作树查看。" : "查看执行工作树。"}`}</p>
        </div>
        {original && taskId && <button type="button" className="btn-ghost small" onClick={() => openReview({ workspaceId: job.workspaceId, planeDelivery: { taskId, resultId: delivery.resultId } })}>打开专题 Review</button>}
        {!original && primaryTree && <button type="button" className="btn-ghost small" onClick={() => reviewTree(primaryTree)}>打开专题 Review</button>}
      </div>}
      {reviewDir && <div className="plane-bot-review-location">
        <div className="plane-bot-section-head">
          <strong>验收工程</strong>
          <div className="plane-bot-card-actions">
            <button type="button" className="btn-ghost small" onClick={() => void revealInExplorer(link, { path: reviewDir }).catch((cause: unknown) => setError(teamBoardMessage(cause)))}>打开工程目录</button>
            {original && job.baseCommit && <button type="button" className="btn-ghost small" onClick={() => openReview({ workspaceId: job.workspaceId, base: job.baseCommit, baseLabel: "接单基准" })}>查看项目差异</button>}
          </div>
        </div>
        <code className="plane-bot-path-box" title={worktreeTitle(reviewEntry!, reviewDir)}>{reviewDir}</code>
      </div>}
      {!!managed.worktrees.length && <details className="plane-bot-worktrees-group" open={!split && (!primaryTree && reviewableTrees.length > 1 || !job.manualIntake)}>
        <summary className="plane-bot-worktrees-summary">
          <span>执行工作树 · {managed.worktrees.length} 项</span>
          <svg className="plane-bot-disclosure-chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.25 8 9.75l3.5-3.5" /></svg>
        </summary>
        <ul className="plane-bot-worktree-list">{managed.worktrees.map((tree) => <li className="plane-bot-worktree-item" key={tree.taskId}>
          <div className="plane-bot-worktree-head">
            <div className="plane-bot-worktree-title">
              <strong>{tree.title || "执行工作树"}</strong>
              <span className="plane-bot-worktree-meta">{tree.changedPaths?.length ?? 0} 个改动路径 · {tree.integrations?.length ?? 0} 项前置接入</span>
            </div>
            {!split && <button type="button" className="btn-ghost small" onClick={() => reviewTree(tree)}>查看改动</button>}
          </div>
          {tree.cwd && (tree.cwd !== reviewEntry || managed.worktrees.length > 1) && <code className="plane-bot-path-box" title={worktreeTitle(tree.cwd, directory(tree.cwd))}>{directory(tree.cwd)}</code>}
          <details className="plane-bot-evidence-disclosure"><summary>
            <span>核对执行证据</span>
            <svg className="plane-bot-disclosure-chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.25 8 9.75l3.5-3.5" /></svg>
          </summary>
            <dl className="plane-bot-evidence-kv">
              {tree.resultId && <div><dt>交付</dt><dd><code>{tree.resultId}</code></dd></div>}
              {tree.headCommit && <div><dt>实际提交</dt><dd><code>{tree.headCommit}</code>{tree.workingTreeDirty ? <span className="plane-bot-dirty-tag">含未提交改动</span> : ""}</dd></div>}
              {tree.changeDigest && <div><dt>改动校验值</dt><dd><code>{tree.changeDigest}</code></dd></div>}
              {tree.integrations?.map((receipt) => <div key={receipt.operationId}>
                <dt>接入前置</dt><dd><code>{receipt.prerequisiteResultId}</code> · {receipt.verification === "git" ? "Git 已核对" : "已人工核对"}</dd>
              </div>)}
            </dl>
          </details>
        </li>)}</ul>
      </details>}
    </section>;
  const controls = (delivery.sessionId || canCheck || check?.taskId && check.sessionId) && <div className="plane-bot-card-actions">
      {delivery.sessionId && <button className="btn-ghost small" type="button" onClick={() => openReview({
        workspaceId: job.workspaceId, worktreeSessionId: delivery.sessionId!,
        ...(delivery.baseCommit ? { base: delivery.baseCommit, baseLabel: "接单时的基准" } : {}),
      })}>查看改动</button>}
      {canCheck && <button className="btn-ghost small" type="button" disabled={busy} onClick={() => void start()}>{busy ? "正在发送…" : check ? "再让 Bot 检查" : "让 Bot 对照检查"}</button>}
      {check?.taskId && check.sessionId && <button className="btn-ghost small" type="button" onClick={() => onOpen(check.taskId!, check.sessionId!)}>打开 Bot 聊天</button>}
    </div>;
  const originalReview = job.originalReview && <PlaneOriginalReview key={job.originalReview.commit ?? job.originalReview.resultId} link={link} job={job} onJobChange={onJobChange} onReload={onReload} onOpen={onOpen} hidePrimaryDecision={splitDelivery} showReplay={!!pageActions} />;
  const review = job.originalReview;
  const runtimeNotice = splitDelivery && review && (
    job.unityEnvironment ? { tone: "error" as const, text: job.unityEnvironment.message, action: "查看诊断与日志" }
    : job.unityFailure ? { tone: "error" as const, text: `Unity 运行未通过：${job.unityFailure.message}`, action: "查看诊断与日志" }
      : review.unity?.blocked ? { tone: "error" as const, text: review.unity.blocked, action: "查看诊断与日志" }
      : review.unity?.current?.waitReason === "foreground" ? { tone: "pending" as const, text: "当前验收需要隔离工程，请确认本次是否改用后台。", action: "选择验收方式" }
      : review.unity?.current?.waitReason === "paused" ? { tone: "pending" as const, text: "后台 Unity 已暂停接单，请在插件中恢复。", action: "查看详情" }
      : review.unity?.botVerification && !review.unity.botReport && review.state === "ready" ? { tone: "pending" as const, text: unityProgressText(review.unity.current), action: "查看运行进度" }
      : review.state === "blocked" || review.state === "stale" ? { tone: "error" as const, text: review.message || "验收版本需要重新准备。", action: "前往处理" }
      : review.selfTest?.state === "running" ? { tone: "pending" as const, text: "Bot 正在隔离目录自动验证这版提交…", action: "查看详情" }
      : (review.selfTest?.state === "failed" || review.selfTest?.state === "blocked") ? { tone: "error" as const, text: review.selfTest.message || "Bot 自测未通过。", action: "查看详情" }
      : null
  );
  if (splitDelivery) return <>
    {(evidence || runtimeNotice) && <div data-review-pane="runtime" className="plane-bot-runtime-tools">
      {evidence}
      {runtimeNotice && <div className="plane-bot-runtime-notice" data-tone={runtimeNotice.tone} role="status">
        <span>{runtimeNotice.text}</span>
        {onOpenTab && <button type="button" className="btn-ghost small" onClick={() => onOpenTab("diagnostics")}>{runtimeNotice.action}</button>}
      </div>}
    </div>}
    <section data-review-pane="source" className="plane-bot-delivery-card plane-bot-source-tools" aria-label="文件与工作树">
      <OrderGitReview job={job} link={link} tasks={tasks} active={reviewActive} workflow={workflow}/>
      <PlaneBotExecutionLocation job={job} />{engineering}
      {(controls || checkFeedback) && <div className="plane-bot-source-check">{controls}{checkFeedback}</div>}
    </section>
    {originalReview && <div data-review-pane="diagnostics" className="plane-bot-diag-pane">{originalReview}</div>}
  </>;
  return <section className="plane-bot-delivery-card" data-layout={pageActions ? "page" : undefined} aria-label="交付">
    {originalReview}
    {pageActions ? <>
      <div className="plane-bot-page-evidence">{evidence}{checkFeedback}</div>
      <div className="plane-bot-page-tools">{engineering}{controls}{pageActions}</div>
    </> : <>{evidence}{checkFeedback}{engineering}{controls}</>}
  </section>;
}

function IntakeBotChoice({ link, bot, profile, selected, disabled, onSelect }: {
  link: HostLink; bot: StudioBot; profile?: ModelProfile; selected: boolean; disabled: boolean; onSelect(advance: boolean): void;
}) {
  const model = useModelSummary(link, bot, profile);
  return <button type="button" className="plane-bot-choice" aria-pressed={selected} disabled={disabled}
    title={[bot.name, bot.purpose, model.description].filter(Boolean).join(" · ")} onClick={() => onSelect(false)} onDoubleClick={() => onSelect(true)}>
    <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={34} />
    <span className="plane-bot-choice-copy">
      <strong className="plane-bot-choice-name">{bot.name}</strong>
      {bot.purpose && <small className="plane-bot-choice-meta">{bot.purpose}</small>}
    </span>
    {model.content}
    <span className="plane-bot-choice-check" aria-hidden="true">{selected && <Check size={13} />}</span>
  </button>;
}

export function PlaneBotIntakeDialog({ link, item, source, viewerId, projects, profiles, projectId, beforeStart, onOpen, onClose }: {
  link: HostLink; item: { id: string; number: string; title: string }; source: string; viewerId: string;
  projects: readonly Workspace[]; profiles?: readonly ModelProfile[]; projectId?: string | null; topicId?: string;
  beforeStart?(choice: { botId: string; workspaceId: string; useWorktree: boolean; startBranch?: string; checkoutMode?: WorktreeCheckoutMode; expectedDelivery: IntakeDelivery | null }): Promise<void>;
  onOpen(id: string, sessionId?: string): void; onClose(): void;
}) {
  const [selectedBotId, setSelectedBotId] = useState<string>();
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>();
  const [botSearch, setBotSearch] = useState("");
  const [projectSearch, setProjectSearch] = useState("");
  const [worktreeChoice, setUseWorktree] = useState(true);
  const [modeChoice, setModeChoice] = useState<{ workspaceId: string; mode: WorktreeCheckoutMode }>();
  const [branchChoice, setBranchChoice] = useState<{ workspaceId: string; branch: string }>();
  const settings = useSettings(link);
  const executionHintId = useId();
  const [step, setStep] = useState<"bot" | "project">("bot");
  const stepContent = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (stepContent.current) stepContent.current.scrollTop = 0; }, [step]);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [job, setJob, reloadJob] = useLiveResource<PlaneBotJob | null>({
    load: () => call(link, "GET /api/team-board/gorilla/cards/:id/bot", { id: item.id }, undefined, { source }),
    initial: null, reset: true, reloadDelay: 80,
    reloadOn: (event): boolean => event.type === "plane.bot.changed" && event.itemId === item.id
      || (event.type === "data.purged" && !!(job?.taskId ?? job?.rootTaskId) && event.taskIds.includes((job?.taskId ?? job?.rootTaskId)!)) || planeBotCheckChanged(job, event),
    onError: (cause) => setError(teamBoardMessage(cause)),
  }, [link, item.id, source, viewerId]);
  const [bots] = useLiveResource<StudioBot[] | null>({
    load: () => call(link, "GET /api/bots"), initial: null, reloadOn: (event) => event.type === "bots.changed",
    onError: (cause) => setError(teamBoardMessage(cause)),
  }, [link]);
  const declined = job?.state === "declined" && !job.rootTaskId ? job : null;
  const available = bots?.filter((bot) => {
    if (!bot.enabled || bot.preferences?.allowPlaneIntake === false) return false;
    if (profiles) {
      const profile = profiles.find((entry) => entry.id === bot.profileId);
      if (!profile || profile.unavailable || !supportsLeadRuntime(profile.runtime)) return false;
    }
    return !declined || bot.permission == null || bot.permission === "plan" || bot.permission === "read-only";
  }) ?? [];
  const matchingBots = available.filter((bot) => fuzzyMatch(bot.name, botSearch) || !!bot.purpose && fuzzyMatch(bot.purpose, botSearch));
  const matchingProjects = projects.filter((project) => fuzzyMatch(project.name, projectSearch));
  const choosing = !job || !!declined;
  const boardId = gorillaProjectFromSource(source);
  const [binding, , reloadBinding] = useLiveResource<{ target?: ReturnType<typeof intakeDeliveryForProject>; error?: string } | null>({
    load: boardId && !job ? async () => {
      try {
        const { settings } = await call(link, "GET /api/team-board/intake-center");
        return { target: intakeDeliveryForProject(settings, boardId) };
      } catch (cause) {
        return { error: teamBoardMessage(cause) };
      }
    } : null,
    initial: null, reset: true, reloadOn: event => event.type === "gorilla.intake.changed",
  }, [link, boardId, !!job]);
  const target = !job ? binding?.target : undefined;
  const bindingPending = !!boardId && !job && (!binding || !!binding.error);
  const useWorktree = !!target || worktreeChoice;
  const botId = available.find((bot) => bot.id === (selectedBotId ?? declined?.botId))?.id ?? "";
  const defaultWorkspaceId = declined ? declined.workspaceId : projectId ?? (projects.length === 1 ? projects[0]!.id : undefined);
  const workspaceId = projects.find((project) => project.id === (target?.workspaceId ?? selectedWorkspaceId ?? defaultWorkspaceId))?.id ?? "";
  const globalMode = settings?.worktrees?.checkoutMode;
  const projectMode = settings?.worktrees?.projects[workspaceId]?.checkoutMode;
  const mode = modeChoice?.workspaceId === workspaceId ? modeChoice.mode : undefined;
  const checkoutPending = !job && !settings;
  const branchWorkspace = (target || settings?.planeIntakeBranches) && !job && step === "project" ? workspaceId : "";
  const [branchOptions, , reloadBranches] = useLiveResource<{ workspaceId: string; git?: SessionForkOptions["git"]; error?: string } | null>({
    load: branchWorkspace ? async () => {
      try {
        const { git } = await call(link, "GET /api/workspaces/:id/git-options", { id: branchWorkspace });
        return { workspaceId: branchWorkspace, git };
      } catch (cause) {
        return { workspaceId: branchWorkspace, error: teamBoardMessage(cause) };
      }
    } : null,
    initial: null, reset: true,
  }, [link, branchWorkspace, target?.branch]);
  const branchState = branchOptions?.workspaceId === branchWorkspace ? branchOptions : null;
  const git = branchState?.git;
  const branches = git?.branches.filter((name) => !name.startsWith("amo/review/")) ?? [];
  const currentBranch = git?.branch ?? "";
  const selection = target?.branch ?? (branchChoice?.workspaceId === workspaceId ? branchChoice.branch : undefined);
  const branchUnavailable = !!selection && !!git && !branches.includes(selection);
  const startBranch = git ? selection ?? (branches.includes(currentBranch) ? currentBranch : "") : "";
  const branchReady = !bindingPending && !checkoutPending && (!branchWorkspace || !branchState?.error && !branchUnavailable && (!!git?.head || !!startBranch));
  const pending = job?.state === "awaiting-approval" ? job : null;
  const planHash = pending?.plan && pending.baseCommit ? pending.planHash : undefined;
  const update = async (action: () => Promise<PlaneBotJob>, openConversation = false) => {
    setError(""); setBusy(true);
    try {
      const updated = await action();
      setJob(updated);
      if (openConversation && updated.manualIntake && !updated.error && updated.botTaskId && updated.botSessionId) {
        onOpen(updated.botTaskId, updated.botSessionId);
      }
    }
    catch (cause) { setError(teamBoardMessage(cause)); }
    finally { setBusy(false); reloadJob(); }
  };
  const start = () => update(async () => {
    // Keep the validated selection through remote assignment, even if settings change while we wait.
    const execution = { useWorktree, expectedDelivery: target ? { branch: target.branch, mode: target.mode } : null, ...(startBranch ? { startBranch } : {}),
      ...(useWorktree && globalMode ? { checkoutMode: mode ?? projectMode ?? globalMode } : {}) };
    if (!job && beforeStart) await beforeStart({ botId, workspaceId, ...execution });
    if (!mounted.current) throw new Error("团队任务入口已关闭。");
    return call(link, "POST /api/team-board/gorilla/cards/:id/bot", { id: item.id }, {
      source, viewerId, botId, workspaceId, ...(!job ? execution : {}),
    });
  }, true);
  const approve = (planHash: string, execution?: PlaneBotExecutionChoice) => update(() => call(link, "POST /api/team-board/gorilla/cards/:id/bot/approve", { id: item.id }, { source, viewerId, planHash, ...(execution ? { execution } : {}) }));
  const decline = (planHash: string) => update(() => call(link, "POST /api/team-board/gorilla/cards/:id/bot/decline", { id: item.id }, { source, viewerId, planHash }));
  const selectedBot = available.find((bot) => bot.id === botId);
  const selectedProject = projects.find((project) => project.id === workspaceId);
  return <Modal portal placementKey="plane-bot-intake" label="交给 Bot" className={`team-return-modal plane-bot-intake${choosing ? " plane-bot-intake-choosing plane-intake-wizard" : ""}${pending || job?.delivery ? " plane-bot-intake-plan" : ""}`} onClose={onClose}>
    {!choosing && <><h2 className="modal-title">交给 Bot</h2><p>{item.number} · {item.title}</p></>}
    {choosing && <>
      <header data-dialog-grip="" className="plane-intake-heading">
        <Send size={18} aria-hidden="true" /><h2 className="modal-title">交给机器人</h2>
        <span>{item.number}</span>
        <button type="button" className="plane-bot-review-close" aria-label="关闭向导" onClick={onClose}><X size={16} /></button>
      </header>
      <div className="plane-intake-content" ref={stepContent}>
        <div className="plane-intake-steps" role="tablist" aria-label="接单步骤">
          <button type="button" role="tab" aria-selected={step === "bot"} className="plane-intake-step" data-active={step === "bot"} data-done={!!selectedBot && step !== "bot"} disabled={busy} onClick={() => setStep("bot")}>
            <span className="plane-intake-step-num" aria-hidden="true">{selectedBot && step !== "bot" ? <Check size={14} /> : "1"}</span>
            <strong>选择机器人</strong>
          </button>
          <button type="button" role="tab" aria-selected={step === "project"} className="plane-intake-step" data-active={step === "project"} disabled={busy || !botId} onClick={() => setStep("project")}>
            <span className="plane-intake-step-num" aria-hidden="true">2</span>
            <strong>{target ? "确认交付" : "选择项目"}</strong>
          </button>
        </div>
        <p className="plane-intake-subject" title={item.title}>{item.title}</p>
        {step === "project" && selectedBot && <div className="plane-intake-assignee">
          <BotAvatar botId={selectedBot.id} name={selectedBot.name} avatar={selectedBot.avatar} size={24} />
          <strong>{selectedBot.name}</strong>
          <button type="button" className="link-btn" disabled={busy} onClick={() => setStep("bot")}>更换</button>
        </div>}
      <div className="plane-intake-main">
      {step === "bot" && <>
        <div className="plane-intake-head">
          <div>
            <h3>谁来接单？</h3>
            <p className="side-note">{target ? "下一步将显示项目的交付设置。" : "下一步选择本地项目。"}双击卡片可直接进入下一步。</p>
          </div>
          {bots && <span className="plane-intake-count">{matchingBots.length} / {available.length}</span>}
        </div>
        <div className="stack-field">
          <div className="plane-intake-search">
            <svg className="plane-intake-search-icon" viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
              <circle cx="7.2" cy="7.2" r="4.8" /><path d="m11 11 3 3" />
            </svg>
            <input className="field" type="search" aria-label="搜索机器人" placeholder="搜索机器人名称或职责…" value={botSearch} disabled={busy} onChange={(event) => setBotSearch(event.target.value)} />
          </div>
          <div className="plane-bot-picker" role="group" aria-label="接单机器人">
            {!bots && <span className="side-note plane-intake-empty">正在加载机器人…</span>}
            {bots && available.length > 0 && !matchingBots.length && <span className="side-note plane-intake-empty">没有找到匹配的机器人</span>}
            {matchingBots.map((bot) => <IntakeBotChoice key={bot.id} link={link} bot={bot}
              profile={profiles?.find(profile => profile.id === bot.profileId)} selected={botId === bot.id} disabled={busy}
              onSelect={advance => { setSelectedBotId(bot.id); if (advance) setStep("project"); }} />)}
          </div>
          {selectedBot && !matchingBots.some((bot) => bot.id === botId) && <span className="side-note">已选择：<BotAvatar botId={null} name={selectedBot.name} avatar={selectedBot.avatar} size={16} /> {selectedBot.name}</span>}
        </div>
        {bots && !available.length && <p className="side-note">{declined
          ? "请为一个已启用的只读机器人开启「接收与接单 → 接收 猩球工单」。"
          : "请为一个已启用的机器人开启「接收与接单 → 接收 猩球工单」。"}</p>}
      </>}
      {step === "project" && <>
        {bindingPending ? <p className="side-note" role="status">{binding?.error ? <>读取验收分支失败。{binding.error} <button type="button" className="btn-ghost small" onClick={reloadBinding}>重试</button></> : "正在读取项目交付设置…"}</p>
        : target ? <section className="plane-intake-target" aria-label="项目交付设置">
          <div className="plane-intake-head"><h3>确认交付</h3><span className="plane-intake-count">沿用猩球项目设置</span></div>
          <dl>
            <dt>本地项目</dt><dd>{selectedProject?.name ?? "项目不可用"}{selectedProject && <small>{selectedProject.path}</small>}</dd>
            <dt>验收分支</dt><dd><code>origin/{target.branch}</code></dd>
            <dt>Studio 验收</dt><dd>{target.mode === "auto" ? "自动核验" : "人工验收"}</dd>
          </dl>
          <p>{target.mode === "auto" ? "验证齐全后自动交付，未通过核验时转人工验收。" : "你在 Studio 验收通过后才会交付。"}有代码改动时，推送成功后才会提交猩球审核。</p>
          {(!selectedProject || branchUnavailable || branchState && !branchState.error && !git) && <p role="alert" className="team-return-error">请检查绑定的本地项目和验收分支是否可用。</p>}
        </section> : <>
        <div className="plane-intake-head">
          <div>
            <h3>在哪个项目工作？</h3>
            <p className="side-note">选择机器人要操作的本地 Git 项目。</p>
          </div>
          <span className="plane-intake-count">{matchingProjects.length} / {projects.length}</span>
        </div>
        <div className="stack-field">
          <div className="plane-intake-search">
            <svg className="plane-intake-search-icon" viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
              <circle cx="7.2" cy="7.2" r="4.8" /><path d="m11 11 3 3" />
            </svg>
            <input aria-label="搜索项目" className="field" type="search" placeholder="搜索项目名称…" value={projectSearch} disabled={busy} onChange={(event) => setProjectSearch(event.target.value)} />
          </div>
          <div className="plane-project-picker" role="group" aria-label="本地 Git 项目">
            {matchingProjects.map((project) => {
              const pressed = workspaceId === project.id;
              return <button key={project.id} type="button" className="plane-project-choice" aria-pressed={pressed} disabled={busy} title={project.path} onClick={() => {
                if (!pressed) { setBranchChoice(undefined); setModeChoice(undefined); }
                setSelectedWorkspaceId(project.id);
              }}>
                <span className="plane-project-icon" aria-hidden="true">
                  <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M2.2 4.3a1.3 1.3 0 0 1 1.3-1.3h2.9l1.3 1.5h4.8a1.3 1.3 0 0 1 1.3 1.3v5.9a1.3 1.3 0 0 1-1.3 1.3H3.5a1.3 1.3 0 0 1-1.3-1.3z" />
                  </svg>
                </span>
                <span className="plane-project-choice-copy"><strong>{project.name}</strong><small>{project.path}</small></span>
                <span className="plane-bot-choice-check" aria-hidden="true">
                  {pressed && <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M3.5 8.5 6.5 11.5 12.5 5" /></svg>}
                </span>
              </button>;
            })}
            {!projects.length && <span className="side-note plane-project-empty">没有可用的本地项目</span>}
            {projects.length > 0 && !matchingProjects.length && <span className="side-note plane-project-empty">没有找到匹配的项目</span>}
          </div>
          {workspaceId && !matchingProjects.some((project) => project.id === workspaceId) && <span className="side-note">保留已选项目：{selectedProject?.name}</span>}
        </div>
        </>}
        {!declined && !bindingPending && <div className="plane-intake-execution">
          {checkoutPending && <WorktreeSettingsPending link={link} />}
          {!!branchWorkspace && !target && <label className="plane-intake-branch">
            <span>起始分支</span>
            <select className="field" value={startBranch} disabled={busy || !branches.length && !branchUnavailable}
              onChange={(event) => setBranchChoice({ workspaceId, branch: event.target.value })}>
              {branchUnavailable && <option value={startBranch} disabled>{startBranch}（已不存在）</option>}
              {!branches.includes(currentBranch) && <option value="">
                {!branchState ? "正在读取分支…" : branchState.error ? "读取失败" : git?.head ? currentBranch ? "当前开发分支" : `当前提交 · ${git.head.slice(0, 7)}` : "项目没有 Git 提交"}
              </option>}
              {branches.map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>}
          {branchState?.error && <p className="team-return-error" role="alert">{branchState.error} <button type="button" className="btn-ghost small" onClick={reloadBranches}>重试</button></p>}
          <label className="plane-intake-worktree">
            <input className="worktree-switch" type="checkbox" checked={useWorktree} disabled={busy || !!target} aria-describedby={executionHintId} onChange={(event) => setUseWorktree(event.target.checked)} />
            <span>创建独立工作树（worktree）</span>
          </label>
          {useWorktree && globalMode && <div className="plane-intake-mode">
            <span>检出方式</span>
            <CheckoutModePicker label="本单检出方式" inherit="跟随设置" value={mode} disabled={!workspaceId || busy}
              onChange={value => setModeChoice(value ? { workspaceId, mode: value } : undefined)} />
          </div>}
          <p id={executionHintId} className="side-note" aria-live="polite">
            {useWorktree ? (globalMode && workspaceId ? checkoutHint(mode, projectMode, globalMode, true) + "，执行卡共用。" : "从所选分支创建工单的共享工作树。") : startBranch && startBranch !== currentBranch
              ? `开工时把项目原目录切换到「${startBranch}」。` : "执行任务直接使用项目原目录，改动会留在该目录。"}接单后无法更改。
          </p>
        </div>}
        <p className="side-note">机器人可以接多张工单。执行名额已满时，新单会排队，有空位后自动开工。</p>
      </>}
      </div>
      </div>
    </>}
    {job && <p role="status">{planeBotStatus(job)}</p>}
    {job && !choosing && <PlaneBotExecutionLocation job={job} />}
    {job?.state === "awaiting-user" && <p className="side-note">打开机器人对话答复这张工单。</p>}
    {pending && <PlaneBotPlan key={planHash} link={link} job={pending} busy={busy}
      approve={(execution) => { if (planHash) void approve(planHash, execution); }}
      decline={() => { if (planHash) void decline(planHash); }} />}
    {job && <PlaneBotReplanControl link={link} job={job} busy={busy} replan={(workspaceId) => void update(() => call(link, "POST /api/team-board/bots/:id/jobs/:jobId/replan", { id: job.botId, jobId: job.jobId! }, { planHash: job.planHash!, workspaceId }))} />}
    {job?.delivery && <PlaneBotDeliveryCard key={job.delivery.resultId} link={link} job={job} onJobChange={setJob} onReload={reloadJob} onOpen={onOpen} />}
    {job?.originalReview?.canReturn && !job.delivery && <PlaneOriginalReview link={link} job={job} onJobChange={setJob} onReload={reloadJob} />}
    {job && <PlaneBotWritebackHistory job={job} />}
    {(error || job?.error) && <p className="team-return-error" role="alert">{error || job?.error}</p>}
    <div className={`settings-row end${choosing ? " plane-intake-footer" : ""}`}>
      <button type="button" className="btn-ghost small" onClick={onClose}>{job ? "关闭" : "取消"}</button>
      {job?.taskId && <button type="button" className="btn-primary small" onClick={() => onOpen(job.taskId!)}>打开执行任务</button>}
      {job && <PlaneBotCanvasLink job={job} />}
      {job?.botTaskId && job.botSessionId && <button type="button" className="btn-ghost small" onClick={() => onOpen(job.botTaskId!, job.botSessionId!)}>{job.manualIntake ? "打开工单聊天" : "查看 Bot 分析"}</button>}
      {choosing && step === "project" && <button type="button" className="btn-ghost small" disabled={busy} onClick={() => setStep("bot")}>上一步</button>}
      {choosing && step === "bot" && <button type="button" className="btn-primary small" disabled={busy || !botId} onClick={() => setStep("project")}>下一步</button>}
      {choosing && step === "project" && <button type="button" className="btn-primary small" disabled={busy || !botId || !workspaceId || !branchReady} onClick={() => void start()}>{busy ? "正在接单…" : job?.state === "declined" ? "重新交给 Bot" : "开始接单"}</button>}
      {job?.canRetry && !job.taskId && !job.rootTaskId && <button type="button" className="btn-primary small" disabled={busy} onClick={() => void (job.manualIntake && job.jobId ? update(() => call(link, "POST /api/team-board/bots/:id/jobs/:jobId/retry", { id: job.botId, jobId: job.jobId! }), true) : start())}>重试接单</button>}
      {job?.canRetry && job.rootTaskId && <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void update(() => call(link, "POST /api/team-board/bots/:id/jobs/:jobId/retry", { id: job.botId, jobId: job.jobId! }))}>{planeBotRetryLabel(job)}</button>}
      {job?.canRetry && job.taskId && job.failureStage === "execution" && <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void update(() => call(link, "POST /api/team-board/local/:id/bot/retry", { id: job.taskId! }))}>重试执行</button>}
    </div>
  </Modal>;
}

export function usePlaneBotJob(link: HostLink, taskId: string | null) {
  const resource = useLiveResource<PlaneBotJob | null>({
    load: taskId ? () => call(link, "GET /api/team-board/local/:id/bot", { id: taskId }) : null,
    initial: null, reset: true, reloadDelay: 80,
    reloadOn: (event): boolean => event.type === "plane.bot.changed" && (event.taskId === taskId || event.rootTaskId === taskId) || event.type === "task.upserted" && event.task.id === taskId || planeBotCheckChanged(resource[0], event),
  }, [link, taskId]);
  return resource;
}

export function PlaneReworkRetry({ link, job, onUpdate }: { link: HostLink; job: PlaneBotJob; onUpdate(job: PlaneBotJob): void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const id = job.jobId;
  if (!id || !job.canRetry || job.failureStage !== "rework") return null;
  const retry = async () => {
    setBusy(true); setError("");
    try { onUpdate(await call(link, "POST /api/team-board/bots/:id/jobs/:jobId/retry", { id: job.botId, jobId: id })); }
    catch (cause) { setError(teamBoardMessage(cause)); }
    finally { setBusy(false); }
  };
  return <>
    <button type="button" className="btn-primary small" disabled={busy} onClick={() => void retry()}>{busy ? "正在核对原单…" : planeBotRetryLabel(job)}</button>
    {error && <span role="alert" className="form-error">{error}</span>}
  </>;
}

export function PlaneBotTaskAction({ link, task, tasks, job, setJob, openOriginal, onOpen }: {
  link: HostLink; task: Task; tasks: readonly Task[]; job: PlaneBotJob; setJob: Dispatch<SetStateAction<PlaneBotJob | null>>; openOriginal?: ReactNode; onOpen(id: string, sessionId?: string): void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const failedWriteback = writebackFailed(job, task.column === "done");
  const issue = error || (failedWriteback && job.error === "不支持的工作项操作" ? "猩球拒绝了本次提交。" : job.error);
  const action = job.delivery?.reportOnly ? "查看报告" : job.state === "review" ? "验收交付" : "查看交付";
  const message = planeBotStatus(job, task.column === "done");
  const retry = async () => {
    setError(""); setBusy(true);
    try { setJob(await call(link, "POST /api/team-board/local/:id/bot/retry", { id: task.id })); }
    catch (cause) { setError(teamBoardMessage(cause)); }
    finally { setBusy(false); }
  };
  if (job.manualIntake && job.botTaskId && job.botSessionId) return <div className="plane-bot-delivery" aria-label="猩球工单交付">
    <div className="plane-bot-delivery-copy">
      <strong className="plane-bot-delivery-status" role="status">{message}</strong>
      {job.failureStage === "rework" && issue && <span className="plane-bot-delivery-detail">{issue}</span>}
    </div>
    <div className="plane-bot-delivery-actions">{openOriginal}
      <button type="button" className={job.failureStage === "rework" ? "btn-ghost small" : "btn-primary small"} onClick={() => onOpen(job.botTaskId!, job.botSessionId!)}>打开工单聊天</button>
      {job.failureStage === "rework" && <PlaneReworkRetry link={link} job={job} onUpdate={setJob} />}
    </div>
  </div>;
  const splitDelivery = !!job.delivery && !task.managerTaskId;
  return <div className="plane-bot-delivery" aria-label="猩球工单交付">
    <div className="plane-bot-delivery-copy">
      <strong className="plane-bot-delivery-status" data-state={job.state} role="status">{message}</strong>
      {issue && <span className="plane-bot-delivery-detail">{issue}</span>}
      {job.state === "review" && !job.delivery?.reportOnly && <span className="plane-bot-delivery-detail">通过后，摘要和验证记录将写回原单</span>}
    </div>
    <div className="plane-bot-delivery-actions">
      {openOriginal}
      <button type="button" className={`btn-${job.state === "review" ? "primary" : "ghost"} small`} aria-haspopup="dialog" onClick={() => setOpen(true)}>{action}</button>
      {failedWriteback && job.canRetry && <button type="button" className="btn-primary small" disabled={busy} onClick={() => void retry()}>{busy ? "正在回写…" : "重试回写"}</button>}
    </div>
    {open && <PlaneBotReviewDialog label="交付与验收" title={task.title} subtitle={splitDelivery ? job.project?.name : job.item.number} status={message}
      hasDelivery={!!job.delivery} splitDelivery={splitDelivery} awaitingReview={!task.archivedAt && job.state === "review"}
      tabMeta={splitDelivery ? { ...planeReviewTabMeta(job), order: { job, link, tasks, open: id => { setOpen(false); onOpen(id); } } } : undefined} onClose={() => setOpen(false)}
      footer={job.canRetry && <button type="button" className="btn-primary small" disabled={busy} onClick={() => void retry()}>{busy ? "正在处理…" : planeBotRetryLabel(job)}</button>}>
      {(reviewTarget, openTab, view, orderResource) => <>
        {!task.managerTaskId && <TaskWorkflow link={link} task={task} tasks={tasks} onOpenTask={id => { setOpen(false); onOpen(id); }} planeBot separatePlaneReview={!!job.originalReview}
          orderResource={orderResource} onOpenSource={() => openTab("source")}
          waitingForBot={!!job.originalReview?.unity?.botVerification && job.state === "executing"} reviewTarget={reviewTarget} unityRun={job.originalReview?.unity?.current} splitDelivery={splitDelivery}
          deliveryTarget={job.deliveryTarget} reportJob={job} originalReview={job.originalReview} onJobChange={setJob} onOpenDiagnostics={() => openTab("diagnostics")} />}
        {job.delivery && <PlaneBotDeliveryCard key={job.delivery.resultId} link={link} job={job} onJobChange={setJob} onOpen={onOpen} compact={!task.managerTaskId} splitDelivery={splitDelivery} onOpenTab={openTab}
          reviewActive={view === "source"} tasks={tasks} workflow={orderResource?.workflow}/>}
        {issue && <p className="form-error" role="alert">{issue}</p>}
        <div className="plane-bot-diag-aside-item" data-review-pane={splitDelivery ? "diagnostics" : undefined}><PlaneBotWritebackHistory job={job} /></div>
      </>}
    </PlaneBotReviewDialog>}
  </div>;
}
