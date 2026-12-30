import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { checkingDelivery, independentBotReview, managementRoot, reopenedCompletion, taskManagement, type Id, type ModelProfile, type Session, type SharedContextView, type Task, type TaskResult, type TaskWorkflow } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { Markdown } from "../lib/markdown.js";
import { showToast } from "../lib/toast.js";
import { AcceptanceChecks } from "./AcceptanceChecks.js";
import { DeliveryGaps, gapSummary, deliveryGaps } from "./DeliveryGaps.js";
import { TaskReviewHistory } from "../bots/TaskReviewHistory.js";
import { useBots } from "../bots/roster.js";
import { PlaneBotReviewDialog, type ReviewStatusTone } from "../teamtasks/PlaneBotReviewDialog.js";
import { DeliveryAuthor, DeliveryMain, DeliverySource, type DeliveryIdentity } from "./RootDeliveryEvidence.js";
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

export function RootDeliveryNotice({
  link,
  delivery,
  hidden = false,
  pulseKey = 0,
  defaultQuickReject = false,
  onOpenModal,
  onJumpRoot,
}: {
  link: HostLink;
  delivery: RootDeliveryHook;
  hidden?: boolean;
  pulseKey?: number;
  defaultQuickReject?: boolean;
  onOpenModal(): void;
  onJumpRoot(rootTaskId: Id): void;
}) {
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const returnButtonRef = useRef<HTMLButtonElement>(null);
  const inFlight = useRef(false);
  const jumpedResultId = useRef<Id | null>(null);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectResultId, setRejectResultId] = useState<Id | null>(null);
  const [reason, setReason] = useState("");
  const [fieldError, setFieldError] = useState("");
  const [pending, setPending] = useState(false);
  const [pulsing, setPulsing] = useState(false);

  const pendingResult = delivery.pendingReview;
  const resultId = pendingResult?.id ?? null;
  const editing = rejectOpen && rejectResultId === resultId;

  useEffect(() => {
    // A worker jump opens the form for the current delivery only.
    if (!defaultQuickReject) jumpedResultId.current = null;
    else jumpedResultId.current ??= resultId;
    setRejectOpen(!!resultId && jumpedResultId.current === resultId);
    setRejectResultId(resultId);
    setReason("");
    setFieldError("");
  }, [resultId, defaultQuickReject]);

  useEffect(() => {
    if (editing) requestAnimationFrame(() => inputRef.current?.focus());
  }, [editing]);

  useEffect(() => {
    if (!pulseKey || !pendingResult || hidden) return;
    setPulsing(true);
    const timer = window.setTimeout(() => setPulsing(false), 900);
    return () => window.clearTimeout(timer);
  }, [pulseKey, pendingResult, hidden]);

  if (hidden || !pendingResult || !delivery.root) return null;

  // Subordinate worker / sub-lead cross-notice: make clear that chatting or relaying here will not change root review status.
  if (!delivery.isRoot) {
    return (
      <div className="worker-root-delivery-notice" data-testid="worker-root-delivery-notice">
        <div className="root-delivery-notice-copy" role="status" title={`「${delivery.root.title || "未命名任务"}」的第 ${delivery.version} 版交付待审核。聊天和传话不影响验收状态。`}>
          <span className="root-delivery-dot" aria-hidden="true" />
          <strong>总主控交付待审核</strong>
          <span className="root-delivery-notice-detail">聊天和传话不影响验收</span>
        </div>
        <button
          type="button"
          className="link-btn primary"
          data-testid="worker-jump-root-review"
          onClick={() => {
            markJumpToRootDelivery(delivery.root!.id);
            onJumpRoot(delivery.root!.id);
          }}
        >
          去总主控处理
          <svg className="root-delivery-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3.5 8h9M9 4.5 12.5 8 9 11.5" />
          </svg>
        </button>
      </div>
    );
  }

  const submitQuickReturn = async () => {
    if (inFlight.current || !editing || delivery.error || delivery.refreshing) return;
    const text = reason.trim();
    if (!text) {
      setFieldError("请先填写修改原因，任务会按这条原因重新安排返工。");
      inputRef.current?.focus();
      return;
    }
    inFlight.current = true;
    setPending(true);
    setFieldError("");
    try {
      await call(link, "POST /api/tasks/:id/workflow/user-review", { id: pendingResult.taskId }, {
        resultId: pendingResult.id,
        accept: false,
        review: text,
      });
      setRejectOpen(false);
      setReason("");
      delivery.reload();
      showToast({ text: "已退回修改，原因已发回任务。" });
    } catch (err) {
      setFieldError(err instanceof Error ? err.message : String(err));
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };

  const checksHint = delivery.error ? "未能核对交付" : rootAcceptanceBlockers(delivery).length ? "有验收障碍" : gapSummary(deliveryGaps(delivery));
  const reviewHint = [delivery.mismatch && "交付依据有变化", checksHint].filter(Boolean).join(" · ");
  const cancelQuickReturn = () => {
    setRejectOpen(false);
    setFieldError("");
    returnButtonRef.current?.focus();
  };

  return (
    <section
      className="root-delivery-notice"
      aria-label="最终交付待审核"
      data-testid="root-delivery-notice"
      data-pulse={pulsing ? "true" : undefined}
    >
      <div className="root-delivery-notice-top">
        <div className="root-delivery-notice-copy" title={`第 ${delivery.version} 版最终交付待审核。聊天和传话不影响验收状态。${reviewHint ? ` ${reviewHint}` : ""}`}>
          <span className="root-delivery-dot" aria-hidden="true" />
          <strong>{delivery.root.lead ? "主控交付" : "任务交付"} · 待审阅</strong>
          <span className="root-delivery-notice-detail">第 {delivery.version} 版 · {reviewHint || "聊天和传话不影响验收"}</span>
        </div>
        <div className="root-delivery-notice-actions">
          <button
            type="button"
            className="link-btn"
            ref={returnButtonRef}
            disabled={pending}
            aria-expanded={editing}
            onClick={() => {
              setRejectResultId(resultId);
              setRejectOpen((open) => !open);
              setFieldError("");
            }}
            data-testid="root-delivery-quick-return"
          >
            退回修改
          </button>
          <button
            type="button"
            className="link-btn primary"
            disabled={pending}
            onClick={onOpenModal}
            data-testid="root-delivery-open-modal"
          >
            <svg className="root-delivery-icon" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M3.5 8h9M9 4.5 12.5 8 9 11.5" />
            </svg>
            验收交付
          </button>
        </div>
      </div>

      {editing && (
        <div className="root-delivery-quick-reject" data-testid="root-delivery-quick-reject">
          <div className="root-delivery-quick-row">
            <label htmlFor={inputId} className="sr-only">退回原因</label>
            <input
              id={inputId}
              ref={inputRef}
              type="text"
              className="field root-delivery-quick-input"
              value={reason}
              maxLength={6000}
              disabled={pending}
              aria-invalid={fieldError ? "true" : undefined}
              aria-describedby={fieldError ? `${inputId}-error` : undefined}
              placeholder="写明需要修改的地方"
              onChange={(e) => {
                setReason(e.target.value);
                if (fieldError && e.target.value.trim()) setFieldError("");
              }}
              onKeyDown={(e) => {
                if (pending || e.nativeEvent.isComposing) return;
                if (e.key === "Escape") {
                  e.stopPropagation();
                  cancelQuickReturn();
                } else if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                  e.preventDefault();
                  void submitQuickReturn();
                }
              }}
              data-testid="root-delivery-quick-reason"
            />
            <button
              type="button"
              className="btn-danger small"
              disabled={pending || !!delivery.error || delivery.refreshing}
              title="Ctrl+Enter 提交"
              onClick={() => void submitQuickReturn()}
              data-testid="root-delivery-quick-confirm"
            >
              {pending ? "正在退回…" : "确认退回"}
            </button>
            <button
              type="button"
              className="btn-ghost small"
              disabled={pending}
              title="Esc 取消"
              onClick={cancelQuickReturn}
            >
              取消
            </button>
          </div>
          {fieldError && <p id={`${inputId}-error`} className="root-delivery-field-error" role="alert">{fieldError}</p>}
        </div>
      )}
    </section>
  );
}

export function RootDeliveryReviewDialog({
  link, task, tasks, delivery: original, onOpenTask, onOpenManagement, showTaskHistory, onClose, workspaceName, profiles = [],
}: {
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
  const [selectedId, setSelectedId] = useState<Id | null>(latest?.id ?? null);
  const [history, setHistory] = useState(false);
  const [pending, setPending] = useState(false);
  const bots = useBots(link, delivery.isRoot);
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
          <div className="root-review-card"><h3>验证记录</h3>{shown.verification ? <Markdown source={shown.verification} /> : <p className="side-note">本版未填写验证记录。</p>}</div>
          {!!checks?.length && <div className="root-review-card"><AcceptanceChecks key={shown.id} checks={checks} collapsible /></div>}
          {report && <>
            <DeliveryGaps delivery={delivery} open={openTask} />
            <DeliveryNotices link={link} taskId={task.id} delivery={delivery} onOpenTask={openTask} />
          </>}
        </section>
      </> : <div className="root-review-card">
        <h3>{delivery.refreshing ? "正在读取交付…" : selectedId || delivery.error ? "当前无法读取这版交付" : "尚未提交交付"}</h3>
        {!selectedId && !delivery.refreshing && !delivery.error && <p className="side-note">负责人提交后，可以在这里查看交付与验收记录。</p>}
      </div>}
      {target && report && createPortal(<RootReviewDecision key={report.id} link={link} report={report} delivery={delivery} version={version}
        blockers={blockers} gate={gate} tasks={tasks} pending={pending} setPending={setPending} onClose={onClose} />, target)}
      {target && shown && !report && createPortal(<p className="root-review-readonly side-note">
        {reopenedCompletion(shown) ? "任务已重开。原确认和证据保留在本版，修订后请提交新版本。" : "本版交付记录只读。"}
      </p>, target)}
    </>}
  </PlaneBotReviewDialog>;
}

function RootReviewDecision({ link, report, delivery, version, blockers, gate, tasks, pending, setPending, onClose }: {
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
  const reviewId = useId();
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
  async function submit(accept: boolean) {
    if (inFlight.current || delivery.refreshing || delivery.error || !reviewableDelivery(delivery, report.id) || (accept ? !canAccept : !review.trim())) return;
    inFlight.current = true;
    setPending(true);
    setError("");
    try {
      const contextExplanation = accept && explanation.trim() || undefined;
      if (supplement) {
        if (!accept || !dependents?.length) return;
        await call(link, "POST /api/tasks/:id/workflow/confirm-delivered", { id: report.taskId }, {
          resultId: report.id, review: review.trim() || "用户补验通过", contextExplanation,
          dependentIds: dependents.map(t => t.taskId), continuationIds: gate?.continuationIds ?? [],
        });
      } else {
        await call(link, "POST /api/tasks/:id/workflow/user-review", { id: report.taskId }, {
          resultId: report.id, accept, review: review.trim() || "用户验收通过", contextExplanation,
          ...(accept && gate ? { continuationIds: gate.continuationIds ?? [], dependentIds: dependents?.map(t => t.taskId) ?? [] } : {}),
        });
      }
      delivery.reload();
      showToast({ text: supplement ? "已补验本版，等待中的任务会重新核对依赖。" : accept ? "验收通过，任务已完成。" : "已退回修改，原因已发回任务。" });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      delivery.reload();
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }
  return <div className="root-review-decision">
    {delivery.refreshing && !pending && <span className="side-note" role="status">正在更新交付状态…</span>}
    {!returning && report.autoFinish?.issue && <p className="root-review-alert" role="status">{report.autoFinish.issue}</p>}
    {delivery.mismatch && !returning && !blockers.length && <label className="root-review-field">
      <strong>共同需求版本存在差异 · {delivery.mismatch}</strong>
      <textarea className="field" rows={2} maxLength={10_000} disabled={pending} value={explanation} onChange={e => setExplanation(e.target.value)} placeholder="如仍可确认，请填写差异处理说明" />
    </label>}
    {returning ? <label className="root-review-field" htmlFor={reviewId}>
      <span>第 {version} 版修改要求</span>
      <textarea id={reviewId} className="field" rows={2} maxLength={20_000} autoFocus disabled={pending}
        value={review} onChange={e => setReview(e.target.value)} placeholder="写明需要修改的地方" data-testid="root-delivery-modal-reason" />
    </label> : <details className="root-review-opinion">
      <summary>填写验收意见（可选）</summary>
      <textarea className="field" rows={2} maxLength={20_000} disabled={pending} aria-label="验收意见"
        value={review} onChange={e => setReview(e.target.value)} data-testid="root-delivery-modal-reason" />
    </details>}
    {!returning && !!nextTasks?.length && <div className="root-review-followups">确认后按已有授权启动
      <ul>{nextTasks.map((item, index) => <li key={gate?.continuationIds?.[index] ?? `${item.taskId}/${index}`}>{item.title || tasks.find(task => task.id === item.taskId)?.title || item.taskId}</li>)}</ul>
    </div>}
    {!returning && !!dependents?.length && <div className="root-review-followups">下列任务依赖本版验收结果，满足其他条件后可按原派工启动
      <ul>{dependents.map(item => <li key={item.taskId}>{item.title}</li>)}</ul>
    </div>}
    {error && <p className="root-delivery-field-error" role="alert">{error}</p>}
    <div className="root-review-action-row">
      <span className="side-note">{returning ? "意见会送回原任务，修改后需提交新版本。" : blockers.length ? "处理验收障碍后方可确认。" : `仅确认第 ${version} 版${gate && !nextTasks?.length && !dependents?.length ? " · 无后续自动开工" : ""}`}</span>
      {returning ? <>
        <button type="button" className="btn-ghost small" disabled={pending} onClick={() => { setReturning(false); setReview(""); setError(""); requestAnimationFrame(() => returnRef.current?.focus()); }}>取消</button>
        <button type="button" className="btn-danger small" disabled={pending || delivery.refreshing || !!delivery.error || !review.trim()} data-testid="root-delivery-modal-return" onClick={() => void submit(false)}>退回修改</button>
      </> : <>
        {!supplement && <button type="button" className="btn-ghost small" ref={returnRef} disabled={pending || !!delivery.error}
          onClick={() => { setReturning(true); setReview(""); setError(""); }}>继续修改</button>}
        <button type="button" className="btn-primary small" disabled={pending || delivery.refreshing || !canAccept} data-testid="root-delivery-modal-accept" onClick={() => void submit(true)}>{supplement ? "确认补验" : "确认完成"}</button>
      </>}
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
