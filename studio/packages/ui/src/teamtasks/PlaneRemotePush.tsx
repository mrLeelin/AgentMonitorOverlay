import { useEffect, useState } from "react";
import type { PlaneOriginalReview } from "@amo-studio/protocol";

export function PlaneRemoteNotice({ review }: { review: PlaneOriginalReview }) {
  return <div className="plane-remote-notice">
    <strong>保留本地分支和文件</strong>
    <span>以 <code>origin/{review.branch}</code> {review.target && <code title={review.target}>{review.target.slice(0, 10)}</code>} 为验收基准。推送只包含本单独立验收的业务改动，不包含本地未推送的提交。</span>
  </div>;
}

/** Consent belongs to one reviewed version and destination, including when resuming a partially completed push. */
export function usePlaneRemotePush(review: PlaneOriginalReview | undefined, enabled: boolean, busy: boolean) {
  const key = enabled && review?.preserveLocal && review.branch && review.target && review.commit
    ? JSON.stringify([review.resultId, review.branch, review.target, review.commit, review.state]) : null;
  const [consent, setConsent] = useState<string | null>(null);
  useEffect(() => setConsent(null), [key]);
  const confirmed = !!key && consent === key;
  const confirmation = <label className="plane-remote-confirm">
    <input type="checkbox" checked={confirmed} disabled={busy || !key} onChange={event => setConsent(event.target.checked ? key : null)} />
    <span>确认仅推送到 <code>origin/{review?.branch}</code>，保留本地</span>
  </label>;
  return {
    confirmation, confirmed, reset: () => setConsent(null),
    label: review?.state === "integrating" ? "核对远端推送并继续" : "仅推送远端并通过",
  };
}

export function planeIntegrateAction(review: PlaneOriginalReview) {
  return { action: "integrate" as const, resultId: review.resultId, commit: review.commit!, ...(review.preserveLocal && { preserveLocal: true }) };
}
