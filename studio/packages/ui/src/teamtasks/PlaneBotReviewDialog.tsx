import { useRef, useState, type ReactNode } from "react";
import { Modal } from "../lib/Modal.js";

export type ReviewTab = "runtime" | "source" | "diagnostics";

export interface ReviewTabMeta {
  checksBadge?: string;
  filesBadge?: string;
  diagnosticsAlert?: boolean;
}

export function PlaneBotReviewDialog({ label, title, subtitle, status, hasDelivery, splitDelivery, awaitingReview, tabMeta, footer, onClose, children }: {
  label: string;
  title: string;
  subtitle?: string;
  status?: string;
  hasDelivery?: boolean;
  splitDelivery?: boolean;
  awaitingReview: boolean;
  tabMeta?: ReviewTabMeta;
  footer?: ReactNode;
  onClose(): void;
  children(reviewTarget: HTMLDivElement | null, openTab: (tab: ReviewTab) => void): ReactNode;
}) {
  const [reviewTarget, setReviewTarget] = useState<HTMLDivElement | null>(null);
  const [view, setView] = useState<ReviewTab>("runtime");
  const body = useRef<HTMLDivElement>(null);
  const select = (next: ReviewTab) => {
    if (next === view) return;
    if (body.current) {
      body.current.querySelectorAll("video").forEach((video) => video.pause());
      body.current.scrollTop = 0;
    }
    setView(next);
  };
  return <Modal portal label={label} className={`plane-bot-review${hasDelivery ? " plane-bot-review-wide" : ""}${splitDelivery ? " plane-bot-review-split" : ""}`} backdropClassName="plane-bot-review-backdrop" onClose={onClose}>
    <header className="plane-bot-review-heading" data-split={splitDelivery ? "true" : undefined}>
      <div className="plane-bot-review-head-top">
        <div className="plane-bot-review-title-block">
          <div className="plane-bot-review-title-row">
            <h2 className="modal-title">{title}</h2>
            {(awaitingReview || status) && <span className="plane-bot-review-status" role="status" data-pending={awaitingReview}>{awaitingReview ? "待用户审核" : status}</span>}
          </div>
          {subtitle && <p className="plane-bot-review-subtitle dim">{subtitle}</p>}
        </div>
        <button type="button" className="plane-bot-review-close" aria-label="关闭" onClick={onClose}>
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" /></svg>
        </button>
      </div>
      {splitDelivery && <div className="plane-bot-review-tabs" role="tablist" aria-label="交付视图">
        <button type="button" className="plane-bot-review-tab" role="tab" aria-selected={view === "runtime"} onClick={() => select("runtime")}>
          <span>1. 看效果</span>
          {tabMeta?.checksBadge && <span className="plane-bot-tab-badge">{tabMeta.checksBadge}</span>}
        </button>
        <button type="button" className="plane-bot-review-tab" role="tab" aria-selected={view === "source"} onClick={() => select("source")}>
          <span>2. 查代码</span>
          {tabMeta?.filesBadge && <span className="plane-bot-tab-badge">{tabMeta.filesBadge}</span>}
        </button>
        <button type="button" className="plane-bot-review-tab" role="tab" aria-selected={view === "diagnostics"} onClick={() => select("diagnostics")}>
          <span>3. 诊断与日志</span>
          <span className="plane-bot-tab-badge" data-alert={tabMeta?.diagnosticsAlert ? "true" : undefined}>{tabMeta?.diagnosticsAlert ? "需处理" : "按需"}</span>
        </button>
      </div>}
    </header>
    <div className="plane-bot-review-layout" data-review-view={splitDelivery ? view : undefined}>
      <div className="plane-bot-review-body" ref={body}>{children(reviewTarget, select)}</div>
      <div className="plane-bot-review-actions">
        <div className="plane-bot-review-decision" ref={setReviewTarget} />
        {(!splitDelivery || footer) && <footer className="plane-bot-review-footer">
          {footer}
          {!splitDelivery && <button type="button" className="btn-ghost small" onClick={onClose}>关闭</button>}
        </footer>}
      </div>
    </div>
  </Modal>;
}
