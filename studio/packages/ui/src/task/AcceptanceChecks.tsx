import type { TaskAcceptanceCheck } from "@amo-studio/protocol";
import { Markdown } from "../lib/markdown.js";

const labels = {
  verified: { status: "已验证", detail: "验证证据" },
  failed: { status: "未通过", detail: "实测结果" },
  unverified: { status: "未验证", detail: "未验证原因" },
  "needs-human": { status: "待人工验证", detail: "请验证" },
} satisfies Record<TaskAcceptanceCheck["status"], { status: string; detail: string }>;

export function AcceptanceChecks({ checks, collapsible = false }: { checks?: readonly TaskAcceptanceCheck[]; collapsible?: boolean }) {
  if (!checks?.length) return null;
  if (collapsible) {
    const verified = checks.filter((check) => check.status === "verified").length;
    return <section className="acceptance-checks acceptance-checks-folded" aria-label="完成条件">
      <div className="acceptance-checks-heading"><strong>核验结果</strong><span className="dim">已验证 {verified} / {checks.length} 项</span></div>
      {checks.map((check, index) => <details className="acceptance-check" key={index} data-status={check.status}>
        <summary><span className="acceptance-check-status">{labels[check.status]?.status ?? "待核对"}</span><span>{index + 1}. {check.criterion}</span></summary>
        <div className="acceptance-check-evidence"><span className="acceptance-check-detail-label">{labels[check.status]?.detail ?? "说明"}</span><Markdown source={check.detail} /></div>
      </details>)}
    </section>;
  }
  return <section className="acceptance-checks" aria-label="完成条件">
    <strong>完成条件</strong>
    <dl>{checks.map((check, index) => <div className="acceptance-check" key={index} data-status={check.status}>
      <dt><span className="acceptance-check-status">{labels[check.status]?.status ?? "待核对"}</span><span>{check.criterion}</span></dt>
      <dd><span className="acceptance-check-detail-label">{labels[check.status]?.detail ?? "说明"}</span><Markdown source={check.detail} /></dd>
    </div>)}</dl>
  </section>;
}
