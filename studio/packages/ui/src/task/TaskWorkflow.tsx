import { useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { checkingDelivery, reopenedCompletion } from "@amo-studio/protocol";
import type { Id, PlaneBotJob, PlaneOriginalReview as OriginalReviewState, PlaneUnityRun, SharedContextView, Task, TaskResult } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { useWorkbenchEntry } from "../lib/features.js";
import { useWorktreeLocations } from "../worktrees/locations.js";
import { DecisionDetail } from "../collab/DecisionPanel.js";
import { planeIntegrateAction, usePlaneRemotePush } from "../teamtasks/PlaneRemotePush.js";
import { needsUnityEvidence, unityStage } from "../teamtasks/unityEvidence.js";
import { OrderReportDecision } from "../teamtasks/OrderReportDecision.js";
import { AssignmentHistory, DispatchEvents, type DispatchDirectory } from "./AssignmentHistory.js";
import { AcceptanceChecks } from "./AcceptanceChecks.js";
import { DeliveryArtifacts, DeliveryEvidence, DeliveryWorktrees } from "./DeliveryEvidence.js";
import { useDeliveryWorkflow, type DeliveryResource } from "./useDeliveryWorkflow.js";
import { OrderDeliveryDocument, OrderSummary } from "../teamtasks/OrderDeliveryDocument.js";
import "./workflow.css";
import "./context.css";

const RESULT_LABEL = { submitted: "待主控验收", accepted: "已验收", returned: "已退回", manual: "用户手动完成", delivered: "已交付" } as const;
function resultLabel(result: TaskResult) {
  if (result.reportOnly && result.state === "manual") return "本地已结束";
  if (result.state === "manual" && result.botDelivery?.status === "discarded") return "已放弃";
  if (result.state === "accepted" && result.botDelivery?.status === "adopted") return "已采用";
  if (result.state === "delivered" && result.recognizedAt) return "已认可";
  if (result.state === "returned" && result.chatRevision) return "已提出修改";
  return RESULT_LABEL[result.state];
}

/** The board remains inspectable while the manager handles routine decisions and verifies deliveries. */
export function TaskWorkflow({ link, task, tasks, directory, onOpenTask, onReview, planeBot = false, separatePlaneReview = false, waitingForBot = false, reviewTarget, unityRun: recordedUnityRun, splitDelivery = false, originalReview, deliveryTarget, reportJob, onJobChange, onOpenDiagnostics, orderResource, onOpenSource }: {
  orderResource?: DeliveryResource;
  onOpenSource?(): void;
  directory?: DispatchDirectory;
  reportJob?: PlaneBotJob;
  onReview?(): void;
  link: HostLink; task: Task; tasks: readonly Task[]; onOpenTask(id: Id): void; planeBot?: boolean | "manual"; separatePlaneReview?: boolean; waitingForBot?: boolean; reviewTarget?: HTMLElement | null; unityRun?: PlaneUnityRun; splitDelivery?: boolean;
  originalReview?: OriginalReviewState; deliveryTarget?: PlaneBotJob["deliveryTarget"]; onJobChange?(job: PlaneBotJob): void; onOpenDiagnostics?(): void;
}) {
  const unityRun = useWorkbenchEntry("unity") ? recordedUnityRun : undefined;
  const own = useDeliveryWorkflow(link, orderResource ? undefined : task.id);
  const { workflow, error } = orderResource ?? own;
  const [retrying, setRetrying] = useState<string | null>(null);
  const [retryError, setRetryError] = useState("");
  const visibleResults = planeBot ? workflow.results.filter((result) => result.taskId === task.id).reverse() : workflow.results;
  const resultTasks = [...new Set(visibleResults.map((r) => r.taskId))];
  const [contexts] = useLiveResource<Record<string, SharedContextView>>({
    load: async () => { const views: Record<string, SharedContextView> = {}; for (const id of resultTasks) { try { views[id] = await call(link, "GET /api/tasks/:id/context", { id }); } catch { /* Missing data is shown as unavailable, never inferred. */ } } return views; },
    initial: {}, reset: true, reloadOn: (e) => e.type === "task.upserted", reloadDelay: 80,
  }, [link, task.id, JSON.stringify(resultTasks)]);
  const title = (id: Id) => tasks.find((t) => t.id === id)?.title || "未命名任务";
  const pendingBot = (result: TaskResult) => result.state === "submitted" && !!result.planeBotVerification && (waitingForBot || !result.planeBotVerification.documentId);
  const canUserReview = (result: TaskResult) => (!orderResource || reportJob?.delivery?.resultId === result.id) && (result.reportOnly && reportJob
    ? reportJob.delivery?.resultId === result.id && reportJob.delivery.state === result.state && !reportJob.archiveReason && (reportJob.state === "review" || reportJob.state === "reported")
    : result.state === "submitted") && !result.managerTaskId && !(separatePlaneReview && pendingBot(result))
    && tasks.some((t) => t.id === result.taskId && (t.lead || planeBot && t.id === task.id) && !t.managerTaskId && !t.archivedAt && !t.remote)
    && workflow.results.filter((r) => r.taskId === result.taskId).at(-1)?.id === result.id;
  const reviewInSidebar = !!(planeBot && reviewTarget && visibleResults[0] && canUserReview(visibleResults[0]));
  const reviewHint = visibleResults[0]?.reportOnly ? "核对报告保留了未测项。送审不会推送代码或标记验收通过。" : visibleResults[0] && pendingBot(visibleResults[0]) ? "" : deliveryTarget
    ? visibleResults[0]?.state === "submitted" ? `通过后，有代码改动将推送至 origin/${deliveryTarget.branch}，再提交猩球审核。` : ""
    : separatePlaneReview ? "单独验收只更新工单状态。要交付代码，请使用「接入并推送后通过」。" : planeBot === "manual"
    ? visibleResults[0]?.state === "submitted" ? "请在工程中验收。通过后将提交猩球审核。" : ""
    : planeBot ? "验收通过后，Studio 会将交付摘要和验证记录写回 猩球原单。"
    : visibleResults[0]?.botDelivery ? visibleResults[0].state === "submitted" ? "查看交付后，可选择采用、继续修改或放弃。" : ""
    : task.managerTaskId ? "这项交付由直属主控验收或退回。" : task.finalDelivery?.mode === "auto" ? "下级交付由直属主控验收。总交付通过核对后自动完成，不记为本人验收。" : "请核对交付后验收或退回，验收通过后任务完成。";
  const noticeHistory = !!workflow.deliveryNotices?.length && <details className="workflow-notice-history" data-testid="workflow-delivery-history"><summary>管理通知 · {workflow.deliveryNotices.filter((n) => n.state === "waiting").length} 条等待发送 · 查看历史</summary>{workflow.deliveryNotices.map((notice) => <div key={notice.id} className="workflow-text" data-testid="workflow-notice" data-state={notice.state}><strong>{{ waiting: "等待发送", delivered: "已送入会话", expired: "已过期", failed: "发送失败" }[notice.state]}</strong><p>{notice.detail}</p>{notice.replacesNoticeId && <span className="dim">已按当前要求重新生成，原通知保留在历史中。</span>}</div>)}</details>;
  const current = !orderResource || visibleResults[0]?.id === reportJob?.delivery?.resultId ? visibleResults[0] : undefined;
  const locations = useWorktreeLocations(link, task.workspaceId, splitDelivery ? current?.worktrees : undefined);
  const historicalResults = splitDelivery ? visibleResults.slice(1) : [];
  const runtimeResults = splitDelivery ? visibleResults.slice(0, 1).filter(r => !orderResource || r.id === reportJob?.delivery?.resultId) : visibleResults;
  const sourceIds = new Set([...(current?.includedResultIds ?? []), ...(current?.planeWorkerResultIds ?? []), ...(current?.worktrees?.map((tree) => tree.resultId) ?? [])]);
  const sources = splitDelivery ? workflow.results.filter((result) => sourceIds.has(result.id)) : [];
  const botReport = originalReview?.unity?.botReport;
  const progress = unityStage(originalReview?.unity?.current ?? unityRun);
  const currentView = current ? contexts[current.taskId] : undefined;
  const currentBinding = currentView?.binding;
  const currentMismatch = current ? (current.contextMismatch || (currentBinding && (!currentView?.validBinding ? "原共同需求归属已失效。" : current.contextBasis?.contextId !== currentBinding.contextId || current.contextBasis?.version !== currentBinding.version ? "实际交付依据与当前任务要求不同。" : ""))) : "";
  const hasCurrentContext = !!(current && (currentBinding || current.contextBasis || current.contextResolution || currentMismatch || !!current.prerequisiteResultIds?.length));

  const renderContextBlock = (result: TaskResult, view: SharedContextView | undefined, binding: SharedContextView["binding"] | undefined, mismatch: string | null | undefined) => (
    <div className="workflow-context" data-mismatch={!!mismatch}>
      <strong>交付依据</strong><p data-testid="workflow-context-basis">{result.contextBasis ? `实际依据：第 ${result.contextBasis.version} 版共同需求` : "未记录共同需求版本（旧任务不推测版本）"}</p>
      <p className="dim">{view ? binding ? `当前任务要求：第 ${binding.version} 版${!view.validBinding ? "（归属待核对）" : ""}` : "当前任务未绑定共同需求" : "当前任务要求暂不可读"}</p>
      {result.contextBasis && <details><summary>版本标识</summary><p className="workflow-text">{result.contextBasis.contextId}</p></details>}
      {mismatch && <div data-testid="workflow-context-mismatch" role="status"><strong>{result.state === "submitted" ? "依据差异待主控处理" : "依据差异记录"}</strong>{result.state === "submitted" ? <p className="side-note">产出已保留。主控需对照当前要求及有效前置结果，退回更新、明确调整要求，或在允许的差异范围说明不影响接受的原因。</p> : <p className="side-note">历史交付保留实际依据，当前任务的要求变化不改写这份记录。</p>}<details><summary>查看差异记录</summary><p className="workflow-text">{mismatch}</p></details></div>}
      {result.contextResolution && <p className="workflow-text">差异处理说明：{result.contextResolution.explanation}{result.contextResolution.requiredBasis ? `（对照要求第 ${result.contextResolution.requiredBasis.version} 版）` : ""}</p>}
      <details data-testid="workflow-prerequisites"><summary>前置交付依据 · {result.prerequisiteResultIds?.length ?? 0} 项</summary>{result.prerequisiteResultIds?.length ? result.prerequisiteResultIds.map((id) => { const source = workflow.results.find((r) => r.id === id); return <p className="workflow-text" key={id}>{source ? `${title(source.taskId)} · ${source.recheck?.targetResultId ? "依据已更新" : resultLabel(source)}` : "前置结果"}<br />{id}</p>; }) : <p className="side-note">未记录具体前置结果，不推测历史依据。</p>}</details>
    </div>
  );

  return <><section className="task-workflow" data-testid="task-workflow" aria-label="交付与验收" data-review-pane={splitDelivery ? "runtime" : undefined}>
    {!planeBot && <div className="workflow-heading"><strong>交付与验收</strong><span className="dim">{workflow.results.filter((r) => r.state === "submitted" && r.managerTaskId).length} 项待直属主控验收 · {workflow.decisions.length} 个问题待主控处理</span>
      {onReview && !task.managerTaskId && <button type="button" className="link-btn" onClick={onReview}>{task.finalDelivery?.pendingId ? "验收交付" : "查看交付"}</button>}
    </div>}
    {!reviewInSidebar && !splitDelivery && reviewHint && <span className="side-note">{reviewHint}</span>}
    {error && <span className="error" role="alert">交付状态读取失败：{error}</span>}
    {retryError && <span className="error" role="alert">通知重试失败：{retryError}</span>}
    {workflow.deliveryIssues?.map((issue) => <div key={issue.id} className="workflow-delivery-issue" data-testid="workflow-delivery-issue" role="status"><strong>主控通知发送失败</strong><p className="workflow-text">{issue.detail}</p><button type="button" className="link-btn" disabled={retrying === issue.id} onClick={() => { setRetryError(""); setRetrying(issue.id); void call(link, "POST /api/tasks/:id/workflow/retry-notice", { id: task.id, noticeId: issue.id }).catch((err: unknown) => setRetryError(err instanceof Error ? err.message : String(err))).finally(() => setRetrying(null)); }}>{retrying === issue.id ? "正在重试…" : "重试通知"}</button><button type="button" className="link-btn" onClick={() => onOpenTask(issue.taskId)}>进入相关任务</button></div>)}
    {!reviewInSidebar && !splitDelivery && noticeHistory}
    {!error && !orderResource && visibleResults.length === 0 && <span className="side-note" data-testid="workflow-empty">{planeBot ? task.lead ? "主控还未提交最终交付。" : "执行任务还未提交交付。" : "还没有提交结果。主控会在这里收齐各负责人的交付。"}</span>}
    {orderResource && reportJob && !runtimeResults.length && <OrderSummary job={reportJob}/>}
    {!planeBot && Object.entries(workflow.dispatchHistory ?? {}).map(([id, history]) => !!history.pending.length &&
      <details key={id} className="workflow-evidence-record dispatch-round"><summary>{title(id)} · 本轮尚未交付</summary>
        {workflow.assignments?.[id] && <p className="workflow-text">{workflow.assignments[id]}</p>}
        <DispatchEvents events={history.pending} />
      </details>)}
    {runtimeResults.map((result, index) => { const view = contexts[result.taskId]; const binding = view?.binding; const mismatch = result.contextMismatch || (binding && (!view.validBinding ? "原共同需求归属已失效。" : result.contextBasis?.contextId !== binding.contextId || result.contextBasis?.version !== binding.version ? "实际交付依据与当前任务要求不同。" : ""));
      const inSidebar = index === 0 && reviewInSidebar && reviewTarget;
      const review = planeBot && canUserReview(result) && <UserReview key={result.id} link={link} result={result} mismatch={!!mismatch} planeBot={planeBot} waitingForBot={pendingBot(result)} hint={inSidebar ? reviewHint : undefined} unified={splitDelivery} submissionDisabled={!!orderResource && !!error} deliveryTarget={deliveryTarget} originalReview={splitDelivery ? originalReview : undefined} onJobChange={onJobChange} />;
      const failedUnityRun = unityRun?.resultId === result.id && unityRun.state === "failed";
      const checks = (failedUnityRun ? undefined : result.planeBotVerification?.acceptanceChecks) ?? result.acceptanceChecks;
      const splitEvidence = !!(result.verification.trim() || (!splitDelivery && result.worktrees?.length) || (unityRun?.resultId === result.id && (unityRun.image || unityRun.video || unityRun.evidenceFiles?.length)));
      const pairedEvidence = !!(planeBot && (checks?.length || splitEvidence));
      const summaryBadge = failedUnityRun ? { tone: "error", text: "Unity 验收未通过" }
        : pendingBot(result) ? { tone: "pending", text: progress }
        : botReport?.passed ? { tone: "ok", text: "主控复核通过" }
        : botReport && !botReport.passed ? { tone: "error", text: "Unity 验收未通过" }
        : undefined;
      return <details key={result.id} open={planeBot && index === 0 ? true : undefined} className="workflow-result" data-testid="workflow-result" data-state={result.state} data-plane-bot={planeBot ? "true" : undefined} data-paired-card={pairedEvidence && index === 0 ? "true" : undefined}>
      <summary><span>{planeBot ? index === 0 ? "交付摘要" : "历史交付" : title(result.taskId)}</span>{!inSidebar && <span className="workflow-state">{pendingBot(result) ? progress : reopenedCompletion(result) ? "重开前的交付" : checkingDelivery(result) ? "核对交付中" : !result.managerTaskId && result.state === "submitted" ? "待用户审核" : !result.managerTaskId && result.state === "accepted" && result.reviewedBy === "user" ? result.botDelivery?.status === "adopted" ? "已采用" : "用户已验收" : result.state === "accepted" && result.reviewedBy === "automation" ? "自动核验通过" : !result.managerTaskId && result.state === "accepted" && !result.reviewedBy ? "历史交付" : result.recheck?.targetResultId ? "依据已更新，待复验" : resultLabel(result)}</span>}</summary>
      {!orderResource && <AssignmentHistory workflow={workflow} result={result} directory={directory} />}
      {orderResource && reportJob ? <OrderDeliveryDocument link={link} job={reportJob} workflow={workflow} result={result}
        checks={checks} run={unityRun} sources={sources} tasks={tasks} onOpenTask={onOpenTask} onOpenSource={onOpenSource} onOpenDiagnostics={onOpenDiagnostics}
        badge={summaryBadge} locations={locations} /> : pairedEvidence ? <div className="workflow-evidence-layout">
        <div className="workflow-evidence-grid" data-paired={!!checks?.length && splitEvidence}>
          {splitEvidence && <DeliveryEvidence link={link} result={result} run={unityRun} showWorktrees={!splitDelivery} compact={splitDelivery} />}
          <div className="workflow-evidence-main">
            <div className="workflow-summary-card">
              <div className="workflow-summary-head">
                <strong>{index === 0 ? "交付摘要" : "历史交付摘要"}</strong>
                {summaryBadge && <span className="workflow-summary-badge" data-tone={summaryBadge.tone}>{summaryBadge.text}</span>}
              </div>
              <p className="workflow-text workflow-summary-text">{result.summary}</p>
            </div>
            <AcceptanceChecks checks={checks} collapsible />
          </div>
        </div>
      </div> : <><p className="workflow-text workflow-summary-text">{result.summary}</p><AcceptanceChecks checks={checks} /><strong>验证记录</strong><p className="workflow-text">{result.verification}</p></>}
      {!planeBot && <DeliveryWorktrees result={result} tasks={tasks} />}
      {!splitDelivery && (!planeBot || binding || result.contextBasis || result.contextResolution || mismatch || !!result.prerequisiteResultIds?.length) && renderContextBlock(result, view, binding, mismatch)}
      {splitDelivery && mismatch && <div className="workflow-mismatch-banner" role="status">
        <span>当前交付依据与任务要求存在差异。</span>
        {onOpenDiagnostics && <button type="button" className="link-btn" onClick={onOpenDiagnostics}>到「诊断与日志」查看</button>}
      </div>}
      {result.userReview && result.userReview.review !== result.review && <p className="workflow-text">上次验收意见 · {result.userReview.review}</p>}
      {result.review && <><strong>{reopenedCompletion(result) ? "重开记录" : result.chatRevision ? "聊天中提出的修改要求" : "验收意见"}</strong><p className="workflow-text">{result.review}</p></>}
      {inSidebar ? createPortal(review, inSidebar) : review}
      {!planeBot && <button type="button" className="link-btn" onClick={() => onOpenTask(result.taskId)}>进入任务</button>}
    </details>; })}
    {reviewInSidebar && !splitDelivery && noticeHistory}
    {workflow.decisions.map((decision) => <div key={decision.id} className="workflow-decision" data-testid="workflow-decision">
      <span className="dim">{decision.taskId ? title(decision.taskId) : "下级任务"} · 待主控处理</span>
      <p className="workflow-text">{decision.question}</p>
      <DecisionDetail detail={decision.detail} />
      {decision.options.length > 0 && <span className="dim">{decision.options.join(" / ")}</span>}
      {decision.taskId && <button type="button" className="link-btn" onClick={() => onOpenTask(decision.taskId!)}>查看来源任务</button>}
    </div>)}
  </section>
    {splitDelivery && !!sources.length && <section className="workflow-evidence-panel plane-bot-source-records" data-review-pane="source" aria-label="源码交付记录">
      <strong>源码交付记录</strong>
      {sources.map((result) => <details className="workflow-evidence-record" key={result.id} open={sources.length === 1 ? true : undefined}>
        <summary>{title(result.taskId)} · {resultLabel(result)}</summary>
        <AssignmentHistory workflow={workflow} result={result} directory={directory} />
        <p className="workflow-text">{result.summary}</p>
        {result.verification.trim() && <details className="workflow-evidence-record"><summary>核对记录</summary><p className="workflow-text">{result.verification}</p></details>}
        {result.review && <details className="workflow-evidence-record"><summary>主控验收意见</summary><p className="workflow-text">{result.review}</p></details>}
      </details>)}
    </section>}
    {splitDelivery && current && <div className="workflow-diag-group" data-review-pane="diagnostics">
      <DeliveryArtifacts link={link} result={current} run={unityRun} locations={locations} />
      {hasCurrentContext && renderContextBlock(current, currentView, currentBinding, currentMismatch)}
      {noticeHistory}
      {!!historicalResults.length && <details className="workflow-diag-card">
        <summary>历史交付记录 · {historicalResults.length} 项</summary>
        <div className="workflow-diag-history">{historicalResults.map((item) => <div key={item.id} className="workflow-diag-history-item">
          <div className="workflow-heading"><strong>{resultLabel(item)}</strong>{item.review && <span className="dim">意见：{item.review}</span>}</div>
          <AssignmentHistory workflow={workflow} result={item} directory={directory} />
          <p className="workflow-text">{item.summary}</p>
        </div>)}</div>
      </details>}
    </div>}
  </>;
}

export function UserReview({ link, result, mismatch, planeBot = false, waitingForBot = !!result.planeBotVerification && !result.planeBotVerification.documentId, hint, unified = false, originalReview, deliveryTarget, onJobChange, onRefresh, submissionDisabled = false }: {
  link: HostLink; result: TaskResult; mismatch: boolean; planeBot?: boolean | "manual"; waitingForBot?: boolean; hint?: string; unified?: boolean; originalReview?: OriginalReviewState; deliveryTarget?: PlaneBotJob["deliveryTarget"]; onJobChange?(job: PlaneBotJob): void; onRefresh?(): void; submissionDisabled?: boolean;
}) {
  const reviewId = useId();
  const [review, setReview] = useState("");
  const [explanation, setExplanation] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [mode, setMode] = useState<"integrate" | "only">("integrate");
  const [savedUnity, setSavedUnity] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const inFlight = useRef(false);
  const cannotSubmit = pending || submissionDisabled;

  const matchingOriginal = originalReview?.resultId === result.id ? originalReview : undefined;
  const missingUnity = needsUnityEvidence(matchingOriginal);
  const canIntegrate = !deliveryTarget && !waitingForBot && !!matchingOriginal?.evidence
    && (matchingOriginal.state === "ready" || matchingOriginal.state === "testing" || matchingOriginal.state === "integrating")
    && !!matchingOriginal.commit
    && !missingUnity;
  const confirmGit = !!matchingOriginal && (matchingOriginal.state !== "integrating" || matchingOriginal.needsCheckoutConfirmation !== false);
  const canOriginalReturn = !!matchingOriginal && matchingOriginal.state !== "integrating" && matchingOriginal.state !== "integrated";
  const preserveLocal = !!matchingOriginal?.preserveLocal;
  const effectiveMode: "integrate" | "only" = !canIntegrate ? "only" : preserveLocal && matchingOriginal.state === "integrating" ? "integrate" : mode;
  const remote = usePlaneRemotePush(matchingOriginal, effectiveMode === "integrate" && !rejecting, pending);

  const submitUserReview = async (accept: boolean) => {
    if (inFlight.current || submissionDisabled) return;
    inFlight.current = true;
    setPending(true); setError("");
    try {
      await call(link, "POST /api/tasks/:id/workflow/user-review", { id: result.taskId }, { resultId: result.id, accept, review: review.trim() || "用户验收通过", ...(explanation.trim() ? { contextExplanation: explanation.trim() } : {}) });
      setRejecting(false);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { inFlight.current = false; setPending(false); onRefresh?.(); }
  };

  if (result.reportOnly) return <OrderReportDecision link={link} result={result} onJobChange={onJobChange} onRefresh={onRefresh} disabled={submissionDisabled} />;

  const submitOriginal = async (action: "integrate" | "return") => {
    if (inFlight.current || submissionDisabled || !matchingOriginal) return;
    if (action === "integrate" && preserveLocal && !remote.confirmed) return;
    remote.reset();
    inFlight.current = true;
    setPending(true); setError("");
    try {
      const payload = action === "integrate"
        ? planeIntegrateAction(matchingOriginal)
        : { action: "return" as const, resultId: result.id, commit: matchingOriginal.commit, text: review.trim() };
      const updated = await call(link, "POST /api/team-board/local/:id/bot/original-review", { id: result.taskId }, payload);
      onJobChange?.(updated);
      setSavedUnity(false);
      setRejecting(false);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { inFlight.current = false; setPending(false); onRefresh?.(); }
  };

  if (unified) {
    const needsUnityForReject = !!(canOriginalReturn && matchingOriginal?.canReturn);
    const acceptLabel = pending ? "正在处理…" : effectiveMode === "integrate"
      ? (preserveLocal ? remote.label : matchingOriginal?.state === "integrating" ? "核对推送并继续" : "确认推送并通过")
      : "验收通过";
    const acceptDisabled = cannotSubmit || missingUnity || (effectiveMode === "integrate" && (preserveLocal ? !remote.confirmed : confirmGit && !savedUnity));
    return <div className="workflow-user-review workflow-user-review-unified" data-testid="workflow-user-review">
      {error && <p className="error" role="alert">审核未完成：{error}</p>}
      {mismatch && !waitingForBot && <label className="workflow-review-field">依据差异处理说明<textarea className="field" value={explanation} maxLength={20_000} disabled={pending} onChange={(e) => setExplanation(e.target.value)} placeholder="如接受版本差异，说明为什么不影响此次交付；无效前置结果仍需重新交付" /></label>}
      {rejecting && <div className="workflow-reject-bar">
        <label htmlFor={reviewId} className="sr-only">验收意见或退回原因</label>
        <input id={reviewId} className="field workflow-reject-input" type="text" value={review} maxLength={6000} disabled={pending}
          onChange={(e) => setReview(e.target.value)}
          placeholder="写明需要机器人修改的问题，改好后它会再次提醒你验收" />
        <button type="button" className="btn-danger small" disabled={cannotSubmit || !review.trim() || (needsUnityForReject && !savedUnity)}
          onClick={() => void (canOriginalReturn && onJobChange ? submitOriginal("return") : submitUserReview(false))}>{pending ? "正在退回…" : "确认退回"}</button>
        <button type="button" className="btn-ghost small" disabled={pending} onClick={() => setRejecting(false)}>取消</button>
      </div>}
      <div className="workflow-unified-bar">
        <div className="workflow-unified-left">
          {canIntegrate && <div className="workflow-mode-switch" role="group" aria-label="通过方式">
            <button type="button" aria-pressed={effectiveMode === "integrate"} disabled={pending} onClick={() => setMode("integrate")}>{preserveLocal ? "仅推送远端" : "接入并推送"}{!preserveLocal && matchingOriginal?.branch ? ` origin/${matchingOriginal.branch}` : ""}</button>
            <button type="button" aria-pressed={effectiveMode === "only"} disabled={pending || matchingOriginal?.state === "integrating"} onClick={() => setMode("only")}>仅标记通过</button>
          </div>}
          {effectiveMode === "integrate" && preserveLocal && remote.confirmation}
          {((effectiveMode === "integrate" && !preserveLocal && confirmGit) || needsUnityForReject) && <label className="workflow-unity-confirm">
            <input type="checkbox" checked={savedUnity} disabled={pending} onChange={(e) => setSavedUnity(e.target.checked)} />
            <span>Unity 已退出运行模式</span>
          </label>}
          {!canIntegrate && waitingForBot && <span className="side-note">需要修改时可直接点右侧「退回修改」。</span>}
          {!canIntegrate && !waitingForBot && !result.reportOnly && <span className="side-note">{missingUnity ? "请在「诊断与日志」完成本版 Unity 验收后再通过。" : deliveryTarget ? `验收通过后，有代码改动将推送至 origin/${deliveryTarget.branch}，再提交猩球审核。` : preserveLocal ? "仅更新工单状态。推送前请在「诊断与日志」核对远端版本及复测记录。" : matchingOriginal ? "仅更新工单状态。如需接入并推送，请在「诊断与日志」准备验收版本。" : hint}</span>}
        </div>
        <div className="workflow-review-actions">
          <button type="button" className="btn-ghost small workflow-return-btn" disabled={pending} aria-expanded={rejecting} onClick={() => setRejecting((open) => !open)}>退回修改</button>
          {!waitingForBot && !result.reportOnly && <button type="button" className="btn-primary small workflow-accept-btn" disabled={acceptDisabled}
            onClick={() => void (effectiveMode === "integrate" ? submitOriginal("integrate") : submitUserReview(true))}>
            <svg className="workflow-accept-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5 6.5 11.5 12.5 4.5" /></svg>
            {acceptLabel}
          </button>}
        </div>
      </div>
    </div>;
  }

  return <div className="workflow-user-review" data-testid="workflow-user-review" data-has-hint={!!hint}>
    {waitingForBot ? <p className="side-note">需要修改时，可填写原因并退回。</p> : !planeBot && <><strong>等待你审核最终交付</strong>
    <p className="side-note">核对产出与验证记录后可点击验收。需要继续修改时，也可以在这里填写意见并退回。AI 不能代你验收。</p></>}
    <div className="workflow-review-field">
      <div className="workflow-review-label-row">
        <label htmlFor={reviewId}>验收意见或退回原因</label>
        {hint && <span className="side-note workflow-review-hint">{hint}</span>}
      </div>
      <textarea id={reviewId} className={planeBot ? "field" : undefined} value={review} maxLength={20_000} disabled={pending} onChange={(e) => setReview(e.target.value)} placeholder={planeBot === "manual" ? "告诉机器人哪里需要修改，改好后它会再次提醒你验收" : "验收时可补充意见；退回时必须填写修改要求"} />
    </div>
    {mismatch && !waitingForBot && <label>依据差异处理说明<textarea value={explanation} maxLength={20_000} disabled={pending} onChange={(e) => setExplanation(e.target.value)} placeholder="如接受版本差异，说明为什么不影响此次交付；无效前置结果仍需重新交付" /></label>}
    {error && <p className="error" role="alert">审核未完成：{error}</p>}
    {missingUnity && !waitingForBot && <span className="side-note">请先完成本版 Unity 验收。</span>}
    <div className="workflow-review-actions">{!waitingForBot && !result.reportOnly && <button type="button" className="btn-primary small workflow-accept-btn" disabled={cannotSubmit || missingUnity} onClick={() => void submitUserReview(true)}><svg className="workflow-accept-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5 6.5 11.5 12.5 4.5" /></svg>{pending ? "正在处理…" : "验收通过"}</button>}<button type="button" className="btn-ghost small workflow-return-btn" disabled={cannotSubmit || !review.trim()} onClick={() => void submitUserReview(false)}>退回修改</button></div>
  </div>;
}
