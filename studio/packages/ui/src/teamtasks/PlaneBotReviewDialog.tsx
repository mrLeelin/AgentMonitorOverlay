import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Activity, CodeXml, FileText, GitCompareArrows, History, Maximize2, Minimize2, Ticket } from "lucide-react";
import type { PlaneBotJob, PlaneOriginalReview, Task } from "@amo-studio/protocol";
import type { HostLink } from "../host/client.js";
import { DeliveryComparison } from "../task/DeliveryReading.js";
import { DeliveryContributors } from "../task/DeliveryContributors.js";
import { useDeliveryWorkflow, type DeliveryResource } from "../task/useDeliveryWorkflow.js";
import { useBots } from "../bots/roster.js";
import { OrderHistory } from "./OrderDeliveryDocument.js";
import { Modal } from "../lib/Modal.js";
import { PlaneRemoteNotice } from "./PlaneRemotePush.js";
import "./plane-bot.css";
import "./order-delivery.css";

export type ReviewTab = "runtime" | "source" | "diagnostics" | "compare";

export interface ReviewTabMeta {
  initialCompare?: boolean;
  order?: { job: PlaneBotJob; link: HostLink; tasks: readonly Task[]; open(id: string): void };
  deliveryId?: string;
  canCompare?: boolean;
  reportOnly?: boolean;
  history?: ReactNode;
  checksBadge?: string;
  filesBadge?: string;
  remoteReview?: PlaneOriginalReview;
  diagnosticsAlert?: boolean;
  diagnosticsRunning?: boolean;
}

export type ReviewStatusTone = "neutral" | "pending" | "running" | "success" | "error";

export function PlaneBotReviewDialog({ label, title, badge, subtitle, status, statusTone, hasDelivery, splitDelivery, awaitingReview, tabMeta, footerLeft, footer, className = "", backdropClassName = "", testId, busy = false, onClose, children }: {
  label: string;
  title: ReactNode;
  badge?: string;
  subtitle?: ReactNode;
  status?: string;
  statusTone?: ReviewStatusTone;
  hasDelivery?: boolean;
  splitDelivery?: boolean;
  awaitingReview: boolean;
  tabMeta?: ReviewTabMeta;
  footerLeft?: ReactNode;
  footer?: ReactNode;
  className?: string;
  backdropClassName?: string;
  testId?: string;
  busy?: boolean;
  onClose(): void;
  children(reviewTarget: HTMLDivElement | null, openTab: (tab: ReviewTab) => void, view: ReviewTab, resource?: DeliveryResource): ReactNode;
}) {
  const [reviewTarget, setReviewTarget] = useState<HTMLDivElement | null>(null);
  const [selected, setView] = useState<ReviewTab>(tabMeta?.initialCompare ? "compare" : "runtime");
  const [expanded, setExpanded] = useState(false);
  const order = tabMeta?.order;
  const deliveryId = order?.job.delivery?.resultId ?? tabMeta?.deliveryId;
  const taskId = order?.job.rootTaskId ?? order?.job.taskId;
  const resource = useDeliveryWorkflow(order?.link, taskId ?? undefined, deliveryId);
  const versions = order ? resource.workflow.results.filter(r => r.taskId === taskId && !r.managerTaskId) : [];
  const current = versions.at(-1)?.id === deliveryId ? versions.at(-1) : undefined;
  const canCompare = order ? !!current && versions.length > 1 : tabMeta?.canCompare;
  const view = selected === "compare" && !canCompare ? "runtime" : selected;
  const [past, setPast] = useState<string>();
  const reader = !!deliveryId;
  const positions = useRef(new Map<ReviewTab, number>());
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    positions.current.clear();
    setPast(undefined);
    if (body.current && reader) body.current.scrollTop = 0;
  }, [reader, deliveryId]);
  useLayoutEffect(() => {
    if (body.current && reader) body.current.scrollTop = positions.current.get(view) ?? 0;
  }, [view, reader]);
  const resolvedTone: ReviewStatusTone = statusTone ?? (awaitingReview ? "pending" : "neutral");
  const select = (next: ReviewTab) => {
    if (next === view) return;
    if (body.current) {
      body.current.querySelectorAll("video").forEach((video) => video.pause());
      if (reader) positions.current.set(view, body.current.scrollTop);
      else body.current.scrollTop = 0;
    }
    setView(next);
  };
  const placementKey = order ? "order-review" : className === "root-review-modal" ? "root-review" : splitDelivery ? "plane-review-split" : hasDelivery ? "plane-review-wide" : "plane-review";
  return <Modal movable={!expanded} placementKey={placementKey} portal label={label} className={`plane-bot-review${hasDelivery ? " plane-bot-review-wide" : ""}${splitDelivery ? " plane-bot-review-split" : ""}${expanded ? " review-expanded" : ""}${order ? " root-review-modal order-review-modal" : ""} ${className}`} backdropClassName={`plane-bot-review-backdrop ${backdropClassName}`} testId={testId} busy={busy} onClose={onClose}>
    <header className="plane-bot-review-heading" data-split={splitDelivery ? "true" : undefined}>
      <div className="plane-bot-review-head-top">
        <div className="plane-bot-review-title-block">
          <div className="plane-bot-review-title-row">
            {order?.job.item.number && <span className="order-ticket" title="猩球原单编号"><Ticket size={15} aria-hidden="true"/>{order.job.item.number}</span>}
            <h2 className="modal-title">{title}</h2>
            {current && <span className="plane-bot-review-badge">第 {versions.length} 版</span>}
            {badge && <span className="plane-bot-review-badge">{badge}</span>}
            {(awaitingReview || status) && <span className="plane-bot-review-status" role="status" data-pending={awaitingReview} data-tone={resolvedTone}>{awaitingReview && !tabMeta?.reportOnly ? "待用户审核" : status}</span>}
          </div>
          {subtitle && <p className="plane-bot-review-subtitle dim">{subtitle}</p>}
        </div>
        {reader && <button type="button" className="plane-bot-review-close" aria-label={expanded ? "还原窗口" : "放大窗口"} onClick={() => setExpanded(v => !v)}>
          {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
        </button>}
        <button type="button" className="plane-bot-review-close" aria-label="关闭" disabled={busy} onClick={onClose}>
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" /></svg>
        </button>
      </div>
      {tabMeta?.remoteReview && <PlaneRemoteNotice review={tabMeta.remoteReview} />}
      {splitDelivery && <div className="plane-bot-review-tabs" role="tablist" aria-label="交付视图" onKeyDown={e => {
        const tabs = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]:enabled')];
        const i = tabs.indexOf(e.target as HTMLButtonElement);
        if (i < 0) return;
        const next = ({ ArrowRight: (i + 1) % tabs.length, ArrowLeft: (i + tabs.length - 1) % tabs.length, Home: 0, End: tabs.length - 1 } as Record<string, number>)[e.key];
        if (next === undefined) return;
        e.preventDefault();
        tabs[next]?.focus();
        tabs[next]?.click();
      }}>
        <button type="button" className="plane-bot-review-tab" role="tab" aria-selected={view === "runtime"} onClick={() => select("runtime")}>
          {reader && <FileText size={16} aria-hidden="true" />}<span>{tabMeta?.reportOnly ? "核对报告" : "看效果"}</span>
          {tabMeta?.checksBadge && <span className="plane-bot-tab-badge">{tabMeta.checksBadge}</span>}
        </button>
        <button type="button" className="plane-bot-review-tab" role="tab" aria-selected={view === "source"} onClick={() => select("source")}>
          <CodeXml size={16} aria-hidden="true" /><span>查代码 Review</span>
          {tabMeta?.filesBadge && <span className="plane-bot-tab-badge">{tabMeta.filesBadge}</span>}
        </button>
        {reader && <button type="button" className="plane-bot-review-tab" role="tab" aria-selected={view === "compare"} onClick={() => select("compare")}
          disabled={!canCompare} title={canCompare ? undefined : "收到第 2 版交付后可对照两版正文"}>
          <GitCompareArrows size={16} aria-hidden="true" /><span>版本对照</span>
          {!canCompare && <span className="delivery-compare-hint">{order && !current ? "暂无对照" : "仅 1 版"}</span>}
        </button>}
        <button type="button" className="plane-bot-review-tab" role="tab" aria-selected={view === "diagnostics"} onClick={() => select("diagnostics")}>
          <Activity size={16} aria-hidden="true" /><span>诊断与日志</span>
          <span className="plane-bot-tab-badge" data-alert={tabMeta?.diagnosticsAlert ? "true" : undefined} data-running={!tabMeta?.diagnosticsAlert && tabMeta?.diagnosticsRunning ? "true" : undefined}>
            {tabMeta?.diagnosticsAlert ? "需处理" : tabMeta?.diagnosticsRunning ? "运行中" : "按需"}
          </span>
        </button>
      </div>}
      {tabMeta?.history}
      {order && current && <button type="button" className="btn-ghost small delivery-history-toggle" onClick={() => setPast(current.id)}><History size={15}/>历史交付 · {versions.length}</button>}
    </header>
    <div className="plane-bot-review-layout" data-review-view={splitDelivery ? view : undefined}>
      <div className="plane-bot-review-body" ref={body}>
        {children(reviewTarget, select, view, order ? resource : undefined)}
        {order && view === "compare" && current && <DeliveryComparison key={current.id} results={versions} shown={current} workflow={resource.workflow} onOpen={setPast} busy={busy}/>}
      </div>
      <div className="plane-bot-review-actions">
        <div className="plane-bot-review-decision" ref={setReviewTarget} />
        {(!splitDelivery || footer || footerLeft || order) && <footer className="plane-bot-review-footer" data-split-footer={footerLeft ? "true" : undefined}>
          {order && current && <OrderWorkflowLink key={current.id} order={order} resource={resource}/>}
          {footerLeft ? <>
            <div className="plane-bot-review-footer-left">{footerLeft}</div>
            <div className="plane-bot-review-footer-right">
              {!splitDelivery && <button type="button" className="btn-ghost small plane-bot-btn-subtle" onClick={onClose}>关闭</button>}
              {footer}
            </div>
          </> : <>
            {footer}
            {!splitDelivery && <button type="button" className="btn-ghost small" onClick={onClose}>关闭</button>}
          </>}
        </footer>}
      </div>
    </div>
    {order && past && current && <OrderHistory results={versions} workflow={resource.workflow} link={order.link} workspaceId={order.job.workspaceId}
      start={past} onClose={() => setPast(undefined)} onCompare={() => { setPast(undefined); select("compare"); }}/>}
  </Modal>;
}

function OrderWorkflowLink({ order, resource }: { order: NonNullable<ReviewTabMeta["order"]>; resource: DeliveryResource }) {
  const bots = useBots(order.link, true);
  const parent = resource.workflow.results.find(r => r.id === order.job.delivery?.resultId);
  return parent && <DeliveryContributors link={order.link} tasks={order.tasks} parent={parent} workflow={resource.workflow} onOpen={order.open}
    identity={{ bots, profiles: [] }}/>;
}
