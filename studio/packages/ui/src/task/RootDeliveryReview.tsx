import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { checkingDelivery, independentBotReview, managementRoot, reopenedCompletion, taskManagement, type Id, type ModelProfile, type Session, type SharedContextView, type Task, type TaskResult, type TaskWorkflow } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { dismissToast, showToast } from "../lib/toast.js";
import { AcceptanceChecks } from "./AcceptanceChecks.js";
import { DeliveryGaps } from "./DeliveryGaps.js";
import { DeliveryReturn } from "./DeliveryReturn.js";
import { TaskReviewHistory } from "../bots/TaskReviewHistory.js";
import { useBots } from "../bots/roster.js";
import { PlaneBotReviewDialog, type ReviewStatusTone } from "../teamtasks/PlaneBotReviewDialog.js";
import { DeliveryAuthor, DeliveryMain, DeliveryMarkdown, DeliverySource, type DeliveryIdentity } from "./RootDeliveryEvidence.js";
import { resultChecks, rootAcceptanceBlockers, rootReviewGate, reviewableDelivery } from "./rootDeliveryReviewState.js";
import "./root-delivery-review.css";

const EMPTY_WORKFLOW: TaskWorkflow = { rootTaskId: null, results: [], decisions: [], deliveryIssues: [] };
const JUMP_REVIEW_KEY = "amo.rootDeliveryJumpTaskId";

/** One-shot marker set when jumping from a worker card to its root lead to review or return. */
export function markJumpToRootDelivery(rootTaskId: Id): void {
  try { sessionStorage.setItem(JUMP_REVIEW_KEY, rootTaskId); } catch { /* ignore storage errors */ }
}

export function consumeJumpToRootDelivery(taskId: Id): boolean {
  try {
    if (sessionStorage.getItem(JUMP_REVIEW_KEY) !== taskId) return false;
    sessionStorage.removeItem(JUMP_REVIEW_KEY);
    return true;
  } catch {
    return false;
  }
}

export function describeContextMismatch(result: TaskResult, view: SharedContextView | undefined): string {
  const binding = view?.binding;
  return result.contextMismatch || (binding
    ? (!view.validBinding
      ? "原共同需求归属已失效。"
      : result.contextBasis?.contextId !== binding.contextId || result.contextBasis?.version !== binding.version
        ? "实际交付依据与当前任务要求不同。"
        : "")
    : "");
}

export interface RootDeliverySummary {
  root: Task | null;
  isRoot: boolean;
  rootResults: readonly TaskResult[];
  latestRootResult: TaskResult | null;
  version: number;
  pendingReview: TaskResult | null;
  childLatest: ReadonlyArray<{ task: Task; result: TaskResult | null }>;
}

function deliveryRoot(task: Task, tasks: readonly Task[]) {
  if (!task.archivedAt && (task.personalReview || independentBotReview(task))) return task;
  return managementRoot(tasks, task.id);
}

/** Pure derivation of the root lead's final delivery state for both the root task and its managed children. */
export function deriveRootDelivery(task: Task, tasks: readonly Task[], workflow: TaskWorkflow): RootDeliverySummary {
  const root = deliveryRoot(task, tasks);
  if (!root) {
    return { root: null, isRoot: false, rootResults: [], latestRootResult: null, version: 0, pendingReview: null, childLatest: [] };
  }
  const isRoot = root.id === task.id;
  const rootResults = workflow.results.filter((result) => result.taskId === root.id && !result.managerTaskId);
  const latestRootResult = rootResults.at(-1) ?? null;
  const pendingReview = latestRootResult && root.column === "review" && latestRootResult.state === "submitted" && !checkingDelivery(latestRootResult) && !latestRootResult.withdrawn && !root.archivedAt && !root.remote ? latestRootResult : null;
  const tree = isRoot ? taskManagement(tasks, root.id, { includeCompletedArchives: true }) : null;
  const byOwner = new Map(workflow.results.map(r => [r.taskId, r]));
  const childLatest = tree
    ? tree.descendants.map((child) => ({
      task: child,
      result: byOwner.get(child.id) ?? null,
    }))
    : [];
  return { root, isRoot, rootResults, latestRootResult, version: workflow.rootResultCount ?? rootResults.length, pendingReview, childLatest };
}

export interface RootDeliveryHook extends RootDeliverySummary {
  workflow: TaskWorkflow;
  contextView: SharedContextView | undefined;
  mismatch: string;
  error: string;
  refreshing: boolean;
  reload(): void;
}

export function useRootDelivery(link: HostLink, task: Task, tasks: readonly Task[], enabled: boolean, full: boolean, progressSessions?: readonly Session[]): RootDeliveryHook {
  const root = enabled ? deliveryRoot(task, tasks) : null;
  const rootId = root?.id ?? null;
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const members = useMemo(() => new Set(rootId ? [rootId, ...taskManagement(tasks, rootId, { includeCompletedArchives: true }).descendants.map(row => row.id)] : []), [tasks, rootId]);
  const sources = useMemo(() => new Set(progressSessions?.filter(s => s.taskId && s.taskId !== rootId && members.has(s.taskId) &&
    s.kind === "main" && !s.parentId && !s.startedBy && !s.archivedAt && !s.holderRetired).map(s => s.id)), [progressSessions, members, rootId]);
  // A badge may still show the previous version when a new result arrives. Pin only the dialog's own response.
  const request = useMemo(() => ({ link, rootId, full }), [link, rootId, full]);
  const [snapshot, , reload] = useLiveResource<{ request: typeof request; value: TaskWorkflow } | null>({
    load: rootId ? async () => ({ request,
      value: await call(link, "GET /api/tasks/:id/workflow", { id: rootId }, undefined, full ? undefined : { view: "current" }) }) : null,
    initial: null,
    reloadOn: event => {
      if (!rootId) return false;
      if (event.type === "canvas.updated") return full && event.canvas.id === root?.topicId;
      if (event.type === "task.upserted") return members.has(event.task.id) || !!event.task.managerTaskId && members.has(event.task.managerTaskId) ||
        !!(full && root?.topicId && root.topicId === event.task.topicId);
      if (event.type === "bot-lead.changed") return members.has(event.taskId);
      if (event.type === "decision.upserted") return !!event.decision.taskId && members.has(event.decision.taskId);
      if (event.type === "session.upserted") return !!event.session.taskId && members.has(event.session.taskId);
      if (!full && (event.type === "item.appended" || event.type === "item.updated") && event.item.type === "agent" && !event.item.streaming)
        return sources.has(event.item.sessionId);
      return full && (event.type === "bots.changed" || event.type === "task.note.added" || event.type === "item.updated" && event.item.type === "user");
    },
    reloadDelay: 60,
    onLoading: active => { setLoading(active); if (active) setError(""); },
    onError: (err) => setError(err instanceof Error ? err.message : String(err)),
  }, [link, rootId, full]);

  const current = snapshot?.request === request ? snapshot : null;
  const workflow = current?.value ?? EMPTY_WORKFLOW;
  const refreshing = !!rootId && !error && (loading || !current);
  const summary = deriveRootDelivery(task, tasks, workflow);
  const needContext = !!rootId && (full || !!summary.pendingReview);
  const [contextView] = useLiveResource<SharedContextView | undefined>({
    load: () => needContext && rootId
      ? call(link, "GET /api/tasks/:id/context", { id: rootId }).catch(() => undefined)
      : Promise.resolve(undefined),
    initial: undefined,
    reset: true,
    reloadOn: (event) => needContext && event.type === "task.upserted" && members.has(event.task.id),
    reloadDelay: 80,
  }, [link, rootId, needContext]);

  const mismatch = summary.latestRootResult ? describeContextMismatch(summary.latestRootResult, contextView) : "";
  return { ...summary, workflow, contextView, mismatch, error, refreshing, reload };
}

export function rootResultStatusBadge(result: TaskResult | null): { tone: "pending" | "accepted" | "returned" | "idle"; text: string } {
  if (!result) return { tone: "idle", text: "尚未提交" };
  if (result.withdrawn) return { tone: "idle", text: "已撤回" };
  if (checkingDelivery(result)) return { tone: "idle", text: "核对交付中" };
  if (result.state === "manual") return { tone: "idle", text: "用户手动完成" };
  if (result.state === "delivered") return { tone: "idle", text: "已交付 · 无需本人验收" };
  if (reopenedCompletion(result)) return { tone: "idle", text: "重开前的交付" };
  if (result.state === "submitted") return { tone: "pending", text: "待你审核" };
  if (result.state === "accepted" && result.reviewedBy === "user") return { tone: "accepted", text: "用户已验收" };
  if (result.state === "accepted") return { tone: "idle", text: "历史交付" };
  return { tone: "returned", text: "已退回修改" };
}

/** Inline actions only for the report in the conversation. The header remains available while scrolling. */
export function RootDeliveryNotice({ link, resultId, taskId, onOpenModal, onChanged, hidden, profiles, version }: {
  profiles: readonly ModelProfile[]; version: number;
  link: HostLink; resultId: Id; taskId: Id; onOpenModal(): void; onChanged(): void; hidden?: boolean;
}) {
  const returnButton = useRef<HTMLButtonElement>(null);
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);
  if (hidden) return null;
  return <section className="delivery-card-actions" data-testid="root-delivery-notice">
    <div className="delivery-buttons">
      <button type="button" className="btn-ghost small" ref={returnButton} disabled={pending} aria-expanded={editing}
        data-testid="root-delivery-quick-return" onClick={() => setEditing(!editing)}>退回修改</button>
      <button type="button" className="btn-primary small" data-testid="root-delivery-open-modal" disabled={pending} onClick={onOpenModal}>查看交付</button>
    </div>
    {editing && <DeliveryReturn key={resultId} quick link={link} resultId={resultId} taskId={taskId} version={version} profiles={profiles}
      pending={pending} setPending={setPending} onCancel={() => { setEditing(false); returnButton.current?.focus(); }}
      onReturned={() => { setEditing(false); onChanged(); }}/>}
  </section>;
}

export function RootDeliveryReviewDialog({
  link, task, tasks, delivery: original, onOpenTask, onOpenManagement, showTaskHistory, onClose, workspaceName, profiles = [], initialResultId,
}: {
  initialResultId?: Id;
  link: HostLink;
  task: Task;
  tasks: readonly Task[];
  delivery: RootDeliveryHook;
  workspaceName?: string;
  profiles?: readonly ModelProfile[];
  onOpenTask(id: Id): void;
  onOpenManagement?(): void;
  showTaskHistory?: boolean;
  onClose(): void;
}) {
  const latest = original.latestRootResult;
  // A delivered version can be confirmed for newly attached dependents only in this explicit dialog.
  // The original state remains visible in history, with no implicit review or new return action.
  const supplement = latest?.state === "delivered" && task.column === "done" && !!rootReviewGate(original, latest.id)?.supplement;
  const delivery = supplement ? { ...original, pendingReview: latest } : original;
  const [selectedId, setSelectedId] = useState<Id | null>(initialResultId ?? latest?.id ?? null);
  const [history, setHistory] = useState(false);
  const [pending, setPending] = useState(false);
  const bots = useBots(link, delivery.isRoot);
  useEffect(() => { dismissToast("delivery-review:" + task.id); }, [task.id]);
  useEffect(() => {
    if (!selectedId && latest) setSelectedId(latest.id);
  }, [latest, selectedId]);

  if (!delivery.isRoot || delivery.root?.id !== task.id) return null;
  const shown = selectedId ? delivery.rootResults.find(result => result.id === selectedId) : latest;
  const index = shown ? delivery.rootResults.findIndex(result => result.id === shown.id) : -1;
  const version = index + 1;
  const current = !!shown && shown.id === latest?.id;
  const report = reviewableDelivery(delivery, shown?.id ?? null);
  const blockers = report ? rootAcceptanceBlockers(delivery) : [];
  const checks = resultChecks(shown);
  const risks = checks?.some(check => check.status !== "verified");
  const badge = rootResultStatusBadge(shown ?? null);
  const status = !shown && delivery.refreshing ? "正在读取交付" : blockers.length ? "暂不能确认" : selectedId && !current ? "历史交付 · 只读" : supplement ? "已交付 · 等待补验" : badge.text;
  const tone: ReviewStatusTone = blockers.length ? "error" : badge.tone === "accepted" ? "success" : (supplement || badge.tone === "pending") && current ? "pending" : "neutral";
  const identity = { bots, profiles };
  const gate = rootReviewGate(delivery, report?.id);
  const openTask = (id: Id) => { onClose(); onOpenTask(id); };
  const selectVersion = (id: Id) => { setSelectedId(id); setHistory(false); };

  return <PlaneBotReviewDialog label="交付与验收" title={task.title || "未命名任务"}
    className="root-review-modal" backdropClassName="root-review-modal-backdrop"
    testId="root-delivery-review-dialog" busy={pending}
    badge={version > 0 ? `${task.lead ? "总主控交付" : "任务交付"} · 第 ${version} 版` : undefined}
    subtitle={<span className="root-review-author">
      <span>{workspaceName || "项目 " + task.workspaceId}</span>
      {shown && <><span>提交者 <DeliveryAuthor result={shown} identity={identity} /></span><time dateTime={shown.createdAt}>{new Date(shown.createdAt).toLocaleString("zh-CN")} 提交</time></>}
    </span>}
    awaitingReview={!!report && !blockers.length && !supplement} status={status} statusTone={tone}
    hasDelivery={!!shown} splitDelivery={!!shown}
    tabMeta={{
      checksBadge: checks?.length ? `${checks.filter(check => check.status === "verified").length} / ${checks.length}` : undefined,
      filesBadge: shown?.worktrees?.length ? `${shown.worktrees.length} 处工作树` : undefined,
      diagnosticsAlert: !!risks || !!blockers.length || !!delivery.workflow.deliveryIssues.length,
    }}
    footerLeft={(showTaskHistory || delivery.rootResults.length > 0) && <>
      {showTaskHistory && <TaskReviewHistory key={task.id} taskId={task.id} link={link} openTask={openTask} disabled={pending} />}
      {delivery.rootResults.length > 0 && <button type="button" className="btn-ghost small" disabled={pending || delivery.refreshing}
      aria-expanded={history} onClick={() => setHistory(open => !open)} data-testid="root-delivery-history">历史交付 · {delivery.version}</button>}
    </>}
    footer={onOpenManagement && <button type="button" className="link-btn" disabled={pending} onClick={() => { onClose(); onOpenManagement(); }}>管理范围与归属设置</button>}
    onClose={onClose}>
    {(target, selectTab) => <>
      {delivery.error && <p className="root-review-alert" role="alert">交付状态读取失败 · {delivery.error} <button type="button" className="link-btn" onClick={delivery.reload}>重新读取</button></p>}
      {selectedId && !current && latest && <div className="root-review-version-change" role="status">
        <span>当前最新交付是第 {delivery.version} 版。</span>
        <button type="button" className="link-btn" disabled={pending} onClick={() => { selectVersion(latest.id); selectTab("runtime"); }}>查看最新版本</button>
      </div>}
      {history && <section className="root-review-card root-review-history" aria-label="历史交付">
        <h3>历史交付</h3>
        {[...delivery.rootResults].reverse().map((result, position) => <button type="button" className="root-review-jump" key={result.id}
          disabled={pending || result.id === shown?.id} onClick={() => { selectVersion(result.id); selectTab("runtime"); }}>
          <span>第 {delivery.version - position} 版 · {rootResultStatusBadge(result).text}</span>
          <time dateTime={result.createdAt}>{new Date(result.createdAt).toLocaleString("zh-CN")}</time>
        </button>)}
      </section>}
      {shown ? <>
        <DeliveryMain key={shown.id} result={shown} delivery={delivery} current={!!report} blockers={blockers} link={link} identity={identity} tasks={tasks}
          onSource={() => selectTab("source")} onDiagnostics={() => selectTab("diagnostics")} onOpenTask={openTask} />
        <DeliverySource result={shown} delivery={delivery} current={!!report} tasks={tasks} />
        <section data-review-pane="diagnostics" className="root-review-pane">
          <div className="root-review-card"><h3>验证记录</h3>{shown.verification ? <DeliveryMarkdown link={link} result={shown} source={shown.verification} workspace={task.workspaceId} /> : <p className="side-note">本版未填写验证记录。</p>}</div>
          {!!checks?.length && <details className="root-review-card"><summary>全部检查明细 · {checks.length} 项</summary><AcceptanceChecks key={shown.id} checks={checks} collapsible /></details>}
          {report && <>
            <DeliveryGaps delivery={delivery} open={openTask} />
            <DeliveryNotices link={link} taskId={task.id} delivery={delivery} onOpenTask={openTask} />
          </>}
        </section>
      </> : <div className="root-review-card">
        <h3>{delivery.refreshing ? "正在读取交付…" : selectedId || delivery.error ? "当前无法读取这版交付" : "尚未提交交付"}</h3>
        {!selectedId && !delivery.refreshing && !delivery.error && <p className="side-note">负责人提交后，可以在这里查看交付与验收记录。</p>}
      </div>}
      {target && report && createPortal(<RootReviewDecision key={report.id} link={link} profiles={profiles} report={report} delivery={delivery} version={version}
        blockers={blockers} gate={gate} tasks={tasks} pending={pending} setPending={setPending} onClose={onClose} />, target)}
      {target && shown && !report && createPortal(<p className="root-review-readonly side-note">
        {reopenedCompletion(shown) ? "任务已重开。原确认和证据保留在本版，修订后请提交新版本。" : "本版交付记录只读。"}
      </p>, target)}
    </>}
  </PlaneBotReviewDialog>;
}

function RootReviewDecision({ link, profiles, report, delivery, version, blockers, gate, tasks, pending, setPending, onClose }: {
  profiles: readonly ModelProfile[];
  link: HostLink;
  report: TaskResult;
  delivery: RootDeliveryHook;
  version: number;
  blockers: readonly string[];
  gate?: TaskWorkflow["rootReviewGate"];
  tasks: readonly Task[];
  pending: boolean;
  setPending(pending: boolean): void;
  onClose(): void;
}) {
  const returnRef = useRef<HTMLButtonElement>(null);
  const inFlight = useRef(false);
  const [returning, setReturning] = useState(false);
  const [review, setReview] = useState("");
  const [explanation, setExplanation] = useState("");
  const [error, setError] = useState("");
  const nextTasks = gate?.nextTasks;
  const dependents = gate?.dependentTasks;
  const supplement = report.state === "delivered" && !!gate?.supplement;
  const canAccept = !blockers.length && (!delivery.mismatch || !!explanation.trim());
  async function acceptDelivery() {
    if (inFlight.current || delivery.refreshing || delivery.error || !reviewableDelivery(delivery, report.id) || !canAccept) return;
    inFlight.current = true;
    setPending(true);
    setError("");
    try {
      const contextExplanation = explanation.trim() || undefined;
      if (supplement) {
        if (!dependents?.length) return;
        await call(link, "POST /api/tasks/:id/workflow/confirm-delivered", { id: report.taskId }, {
          resultId: report.id, review: review.trim() || "用户补验通过", contextExplanation,
          dependentIds: dependents.map(t => t.taskId), continuationIds: gate?.continuationIds ?? [],
        });
      } else {
        await call(link, "POST /api/tasks/:id/workflow/user-review", { id: report.taskId }, {
          resultId: report.id, accept: true, review: review.trim() || "用户验收通过", contextExplanation,
          ...(gate ? { continuationIds: gate.continuationIds ?? [], dependentIds: dependents?.map(t => t.taskId) ?? [] } : {}),
        });
      }
      delivery.reload();
      showToast({ key: "delivery-review:" + report.taskId, text: supplement ? "已补验本版，等待中的任务会重新核对依赖。" : "验收通过，任务已完成。" });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      delivery.reload();
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }
  if (returning && !supplement) return <div className="root-review-decision">
    <DeliveryReturn key={report.id} link={link} taskId={report.taskId} resultId={report.id} version={version} profiles={profiles}
      pending={pending} setPending={setPending} disabled={delivery.refreshing || !!delivery.error}
      onCancel={() => { setReturning(false); requestAnimationFrame(() => returnRef.current?.focus()); }}
      onReturned={() => { delivery.reload(); onClose(); }}/>
  </div>;
  return <div className="root-review-decision">
    {delivery.refreshing && !pending && <span className="side-note" role="status">正在更新交付状态…</span>}
    {report.autoFinish?.issue && <p className="root-review-alert" role="status">{report.autoFinish.issue}</p>}
    {delivery.mismatch && !blockers.length && <label className="root-review-field">
      <strong>共同需求版本存在差异 · {delivery.mismatch}</strong>
      <textarea className="field" rows={2} maxLength={10_000} disabled={pending} value={explanation} onChange={e => setExplanation(e.target.value)} placeholder="如仍可确认，请填写差异处理说明" />
    </label>}
    <details className="root-review-opinion">
      <summary>填写验收意见（可选）</summary>
      <textarea className="field" rows={2} maxLength={20_000} disabled={pending} aria-label="验收意见"
        value={review} onChange={e => setReview(e.target.value)} data-testid="root-delivery-modal-reason" />
    </details>
    {!!nextTasks?.length && <div className="root-review-followups">确认后按已有授权启动
      <ul>{nextTasks.map((item, index) => <li key={gate?.continuationIds?.[index] ?? `${item.taskId}/${index}`}>{item.title || tasks.find(task => task.id === item.taskId)?.title || item.taskId}</li>)}</ul>
    </div>}
    {!!dependents?.length && <div className="root-review-followups">下列任务依赖本版验收结果，满足其他条件后可按原派工启动
      <ul>{dependents.map(item => <li key={item.taskId}>{item.title}</li>)}</ul>
    </div>}
    {error && <p className="root-delivery-field-error" role="alert">{error}</p>}
    <div className="root-review-action-row">
      <span className="side-note">{blockers.length ? "处理验收障碍后方可确认。" : `仅确认第 ${version} 版${gate && !nextTasks?.length && !dependents?.length ? " · 无后续自动开工" : ""}`}</span>
      {!supplement && <button type="button" className="btn-ghost small" ref={returnRef} disabled={pending || !!delivery.error}
        onClick={() => { setReturning(true); setError(""); }}>继续修改</button>}
      <button type="button" className="btn-primary small" disabled={pending || delivery.refreshing || !canAccept} data-testid="root-delivery-modal-accept" onClick={() => void acceptDelivery()}>{supplement ? "确认补验" : "确认完成"}</button>
    </div>
  </div>;
}

function DeliveryNotices({ link, taskId, delivery, onOpenTask }: { link: HostLink; taskId: Id; delivery: RootDeliveryHook; onOpenTask(id: Id): void }) {
  const [retrying, setRetrying] = useState<Id | null>(null);
  const [error, setError] = useState("");
  return <>
    {error && <p className="root-review-alert" role="alert">通知重试失败 · {error}</p>}
    {delivery.workflow.deliveryIssues.map(issue => <div key={issue.id} className="workflow-delivery-issue" data-testid="workflow-delivery-issue">
      <strong>交付通知发送失败</strong>
      <p className="workflow-text">{issue.detail}</p>
      <button type="button" className="link-btn" disabled={!!retrying} onClick={() => {
        setError("");
        setRetrying(issue.id);
        void call(link, "POST /api/tasks/:id/workflow/retry-notice", { id: taskId, noticeId: issue.id })
          .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
          .finally(() => { setRetrying(null); delivery.reload(); });
      }}>{retrying === issue.id ? "正在重试…" : "重试通知"}</button>
      <button type="button" className="link-btn" onClick={() => onOpenTask(issue.taskId)}>进入相关任务</button>
    </div>)}
  </>;
}
