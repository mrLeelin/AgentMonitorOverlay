import { useState } from "react";
import type { TaskAcceptanceCheck } from "@amo-studio/protocol";
import { Markdown } from "../lib/markdown.js";

const labels = {
  verified: { status: "已验证", detail: "验证证据" },
  failed: { status: "未通过", detail: "实测结果" },
  unverified: { status: "未验证", detail: "未验证原因" },
  "needs-human": { status: "待人工验证", detail: "请验证" },
} satisfies Record<TaskAcceptanceCheck["status"], { status: string; detail: string }>;

function StatusIcon({ status }: { status: TaskAcceptanceCheck["status"] }) {
  if (status === "verified") {
    return <svg className="acceptance-check-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5 6.5 11.5 12.5 4.5" /></svg>;
  }
  if (status === "failed") {
    return <svg className="acceptance-check-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5" /></svg>;
  }
  if (status === "needs-human") {
    return <svg className="acceptance-check-icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5" /><path d="M8 5v3.5M8 10.8v.2" /></svg>;
  }
  return <svg className="acceptance-check-icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5" /></svg>;
}

const LEADING_INDEX = /^\s*(?:\d+[.、)）]|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳])\s*/;

export function AcceptanceChecks({ checks, collapsible = false }: { checks?: readonly TaskAcceptanceCheck[]; collapsible?: boolean }) {
  const [filter, setFilter] = useState<"all" | "issues">("all");
  if (!checks?.length) return null;
  if (collapsible) {
    const verified = checks.filter((check) => check.status === "verified").length;
    const issueCount = checks.length - verified;
    const ratio = Math.round((verified / checks.length) * 100);
    const indexed = checks.map((check, index) => ({ check, index }));
    const visible = filter === "issues" ? indexed.filter(({ check }) => check.status !== "verified") : indexed;
    const allNumbered = checks.every((check) => LEADING_INDEX.test(check.criterion));
    return <section className="acceptance-checks acceptance-checks-folded" aria-label="完成条件">
      <div className="acceptance-checks-heading">
        <div className="acceptance-checks-summary">
          <strong>核验结果</strong>
          <span className="acceptance-checks-bar" aria-hidden="true" data-complete={issueCount === 0}>
            <span style={{ width: `${ratio}%` }} />
          </span>
          <span className="acceptance-checks-count dim">已验证 {verified} / {checks.length} 项</span>
        </div>
        {checks.length > 1 && <div className="acceptance-checks-filter" role="group" aria-label="筛选核验项">
          <button type="button" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>全部</button>
          <button type="button" aria-pressed={filter === "issues"} onClick={() => setFilter("issues")}>{issueCount > 0 ? `仅看异常 ${issueCount}` : "仅看异常"}</button>
        </div>}
      </div>
      {visible.length === 0
        ? <p className="acceptance-checks-empty dim" role="status">全部 {checks.length} 项均已验证，当前无异常核验项。</p>
        : <div className="acceptance-checks-list" data-numbered={!allNumbered}>{visible.map(({ check, index }) => <details className="acceptance-check" key={index} data-status={check.status}>
          <summary>
            {!allNumbered && <span className="acceptance-check-index" aria-hidden="true">{String(index + 1).padStart(2, "0")}</span>}
            <span className="acceptance-check-status"><StatusIcon status={check.status} /><span>{labels[check.status]?.status ?? "待核对"}</span></span>
            <span className="acceptance-check-title">{check.criterion}</span>
            <svg className="acceptance-check-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.25 8 9.75l3.5-3.5" /></svg>
          </summary>
          <div className="acceptance-check-evidence"><span className="acceptance-check-detail-label">{labels[check.status]?.detail ?? "说明"}</span><Markdown source={check.detail} /></div>
        </details>)}</div>}
    </section>;
  }
  return <section className="acceptance-checks" aria-label="完成条件">
    <strong>完成条件</strong>
    <dl>{checks.map((check, index) => <div className="acceptance-check" key={index} data-status={check.status}>
      <dt><span className="acceptance-check-status"><StatusIcon status={check.status} /><span>{labels[check.status]?.status ?? "待核对"}</span></span><span>{check.criterion}</span></dt>
      <dd><span className="acceptance-check-detail-label">{labels[check.status]?.detail ?? "说明"}</span><Markdown source={check.detail} /></dd>
    </div>)}</dl>
  </section>;
}
