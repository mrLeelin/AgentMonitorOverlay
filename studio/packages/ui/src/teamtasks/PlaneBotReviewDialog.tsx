import { useRef, useState, type ReactNode } from "react";
import { Modal } from "../lib/Modal.js";

export function PlaneBotReviewDialog({ label, title, subtitle, status, hasDelivery, splitDelivery, awaitingReview, footer, onClose, children }: {
  label: string;
  title: string;
  subtitle?: string;
  status?: string;
  hasDelivery?: boolean;
  splitDelivery?: boolean;
  awaitingReview: boolean;
  footer?: ReactNode;
  onClose(): void;
  children(reviewTarget: HTMLDivElement | null): ReactNode;
}) {
  const [reviewTarget, setReviewTarget] = useState<HTMLDivElement | null>(null);
  const [view, setView] = useState<"runtime" | "source">("runtime");
  const body = useRef<HTMLDivElement>(null);
  const select = (next: typeof view) => {
    if (next === view) return;
    if (body.current) {
      body.current.querySelectorAll("video").forEach((video) => video.pause());
      body.current.scrollTop = 0;
    }
    setView(next);
  };
  return <Modal portal label={label} className={`plane-bot-review${hasDelivery ? " plane-bot-review-wide" : ""}`} backdropClassName="plane-bot-review-backdrop" onClose={onClose}>
    <header className="plane-bot-review-heading">
      <div>
        <h2 className="modal-title">{title}</h2>
        {subtitle && <p className="dim">{subtitle}</p>}
      </div>
      {(!splitDelivery || view === "runtime") && (awaitingReview || status) && <span className="plane-bot-review-status" role="status" data-pending={awaitingReview}>{awaitingReview ? "待用户审核" : status}</span>}
    </header>
    {splitDelivery && <div className="plane-bot-review-nav" role="group" aria-label="交付视图">
      <button type="button" className="btn-ghost small" aria-pressed={view === "runtime"} onClick={() => select("runtime")}>运行验收</button>
      <button type="button" className="btn-ghost small" aria-pressed={view === "source"} onClick={() => select("source")}>源码交付</button>
    </div>}
    <div className="plane-bot-review-layout" data-review-view={splitDelivery ? view : undefined}>
      <div className="plane-bot-review-body" ref={body}>{children(reviewTarget)}</div>
      <div className="plane-bot-review-actions">
        <div className="plane-bot-review-decision" ref={setReviewTarget} />
        <footer className="plane-bot-review-footer">
          {footer}
          <button type="button" className="btn-ghost small" onClick={onClose}>关闭</button>
        </footer>
      </div>
    </div>
  </Modal>;
}
