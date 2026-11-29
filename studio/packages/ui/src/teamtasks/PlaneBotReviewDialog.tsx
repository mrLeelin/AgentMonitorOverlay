import { useState, type ReactNode } from "react";
import { Modal } from "../lib/Modal.js";

export function PlaneBotReviewDialog({ label, title, subtitle, status, hasDelivery, awaitingReview, footer, onClose, children }: {
  label: string;
  title: string;
  subtitle?: string;
  status?: string;
  hasDelivery?: boolean;
  awaitingReview: boolean;
  footer?: ReactNode;
  onClose(): void;
  children(reviewTarget: HTMLDivElement | null): ReactNode;
}) {
  const [reviewTarget, setReviewTarget] = useState<HTMLDivElement | null>(null);
  return <Modal portal label={label} className={`plane-bot-review${hasDelivery ? " plane-bot-review-wide" : ""}`} backdropClassName="plane-bot-review-backdrop" onClose={onClose}>
    <header className="plane-bot-review-heading">
      <div>
        <h2 className="modal-title">{title}</h2>
        {subtitle && <p className="dim">{subtitle}</p>}
      </div>
      {(awaitingReview || status) && <span className="plane-bot-review-status" role="status" data-pending={awaitingReview}>{awaitingReview ? "待用户审核" : status}</span>}
    </header>
    <div className="plane-bot-review-layout">
      <div className="plane-bot-review-body">{children(reviewTarget)}</div>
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
