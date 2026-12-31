import { useId, useRef, useState } from "react";
import type { PlaneBotJob, TaskResult } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";

type Decision = "local" | "submit" | "return" | "reopen";

/** A report is never an approval of its unchecked work. Keep this path separate from Git integration. */
export function OrderReportDecision({ link, result, onJobChange, onRefresh, disabled }: {
  link: HostLink; result: TaskResult; onJobChange?(job: PlaneBotJob): void; onRefresh?(): void; disabled?: boolean;
}) {
  const id = useId();
  const inFlight = useRef(false);
  const [pending, setPending] = useState<Decision>();
  const [editing, setEditing] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const local = result.state === "manual";
  const blocked = disabled || !!pending;
  const send = async (action: Decision) => {
    if (inFlight.current || disabled || action === "return" && !reason.trim()) return;
    inFlight.current = true;
    setPending(action); setError("");
    try {
      if (action === "return") {
        await call(link, "POST /api/tasks/:id/workflow/user-review", { id: result.taskId },
          { resultId: result.id, accept: false, review: reason.trim() });
      } else {
        const job = await call(link, "POST /api/team-board/local/:id/bot/report-decision", { id: result.taskId },
          { resultId: result.id, action, ...(action === "reopen" && reason.trim() ? { text: reason.trim() } : {}) });
        onJobChange?.(job);
      }
      setEditing(false);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { inFlight.current = false; setPending(undefined); onRefresh?.(); }
  };
  return <div className="workflow-user-review workflow-user-review-unified" data-testid="workflow-user-review" aria-busy={!!pending}>
    {error && <p className="error" role="alert">操作未完成：{error}</p>}
    {editing ? <div className="workflow-reject-bar">
      <label htmlFor={id}>{local ? "补充要求（可选）" : "退回原因"}</label>
      <input id={id} autoFocus className="field workflow-reject-input" type="text" value={reason} maxLength={6000} disabled={blocked}
        placeholder="告诉主控还需要完成哪些检查" onChange={event => setReason(event.target.value)} />
      <button type="button" className="btn-primary small" disabled={blocked || !local && !reason.trim()}
        onClick={() => void send(local ? "reopen" : "return")}>{pending ? "正在处理…" : local ? "确认重开" : "确认退回"}</button>
      <button type="button" className="btn-ghost small" disabled={blocked} onClick={() => { setEditing(false); setError(""); }}>取消</button>
    </div> : <div className="workflow-unified-bar">
      <div className="workflow-unified-left">
        <span className="side-note" role="status">{local ? "本地已结束，猩球还没收到报告。可补交或让主控继续执行。" : "送审会保留未完成项，不推送代码，仍需发起人验收。"}</span>
      </div>
      <div className="workflow-review-actions">
        <button type="button" className="btn-ghost small" disabled={blocked} onClick={() => { setEditing(true); setError(""); }}>{local ? "重新开启执行" : "退回继续执行"}</button>
        {!local && <button type="button" className="btn-ghost small" disabled={blocked}
          title="仅结束本地任务，之后仍可补交或重开" onClick={() => void send("local")}>{pending === "local" ? "正在结束…" : "仅本地结束"}</button>}
        <button type="button" className="btn-primary small" disabled={blocked}
          onClick={() => void send("submit")}>{pending === "submit" ? "正在提交…" : local ? "补交猩球审核" : "提交猩球审核"}</button>
      </div>
    </div>}
  </div>;
}
