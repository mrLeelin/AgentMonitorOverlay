import { useContext, useState } from "react";
import type { LeadOperation, SessionItem } from "@amo-studio/protocol";
import { AttachLink } from "../attach/MessageAttachments.js";
import { call } from "../host/client.js";
import { LeadPatchSession } from "./LeadPatchCard.js";

const actions = { stage: "暂存", commit: "本地提交", merge: "快进合并", push: "推送到远端", browser: "Chrome 验收" };
const states = { pending: "待你确认", running: "正在执行", completed: "已完成", rejected: "已拒绝", failed: "未确认成功", expired: "已过期", withdrawn: "已撤回" };

export function LeadOperationCard({ item, operation, onDecide }: { item: SessionItem; operation: LeadOperation; onDecide?(accept: boolean): Promise<void> }) {
  const link = useContext(AttachLink);
  const active = useContext(LeadPatchSession);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (decision: "approve" | "reject") => {
    if (busy || !onDecide && (!link || active !== item.sessionId)) return;
    setBusy(true);
    setError("");
    try {
      if (onDecide) await onDecide(decision === "approve");
      else await call(link!, "POST /api/sessions/:id/lead-operations/:itemId", { id: item.sessionId, itemId: item.id }, { decision, version: operation.version });
    } catch (e) { setError(e instanceof Error ? e.message : "未收到回执，请刷新核对结果。"); }
    finally { setBusy(false); }
  };
  const op = operation;
  return <section className="lead-patch" data-state={op.state} aria-label="主控操作申请">
    <header><strong>{actions[op.action]}</strong><span role="status">{states[op.state]}</span></header>
    <div className="lead-patch-path"><bdi>{op.cwd}</bdi></div>
    {op.url ? <><div><bdi>{op.url}</bdi></div><p>在独立浏览器中打开，仅读取同源页面。{op.clicks?.length ? "依次点击 " + op.clicks.join(" → ") : ""} 页面文字和截图会保留在会话里。</p></>
      : <><div>当前分支 <bdi>{op.branch}</bdi> · <code>{op.head}</code></div>
      {op.target && <p>{op.action === "push" ? "推送至同名分支 " : "快进至 "}<bdi>{op.target}</bdi></p>}
      {op.paths?.map(p => <div key={p}><code><bdi>{p}</bdi></code></div>)}
      {op.message && <p style={{ whiteSpace: "pre-wrap" }}>{op.message}</p>}</>}
    {op.result && <details open={op.state === "failed"}><summary>查看回执</summary><p style={{ whiteSpace: "pre-wrap" }}>{op.result}</p>
      {op.screenshot && <img style={{ maxWidth: "100%" }} alt="Chrome 验收截图" src={"data:image/jpeg;base64," + op.screenshot} />}</details>}
    {error && <div role="alert" className="lead-patch-error">{error}</div>}
    {op.state === "pending" && (onDecide || link && active === item.sessionId) && <footer>
      <span>{op.action === "push" ? "推送会更新远端分支。仅授权这一次推送。" : op.action === "browser" ? "仅打开本次验收页面。" : "仅授权本次 Git 操作，不含推送。"}</span>
      <div className="approval-actions">
        <button className="btn-ghost" disabled={busy} onClick={() => void submit("reject")}>拒绝</button>
        <button className="btn-primary" disabled={busy} onClick={() => void submit("approve")}>确认{actions[op.action]}</button>
      </div>
    </footer>}
  </section>;
}
