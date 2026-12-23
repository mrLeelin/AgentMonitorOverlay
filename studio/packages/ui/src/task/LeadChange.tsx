import type { Task } from "@amo-studio/protocol";
import { Undo2 } from "lucide-react";
import "./lead-change.css";

type Actions = { busy: boolean; onAction: (action: "confirm" | "cancel" | "undo") => void };

export function UndoLeadChange({ busy, onAction }: Actions) {
  return <button type="button" role="menuitem" disabled={busy} onClick={() => onAction("undo")} data-testid="undo-lead">
    <Undo2 size={15} aria-hidden /> 撤销主控升级…
  </button>;
}

export function LeadChangeBanner({ change, busy, onAction }: Actions & { change: NonNullable<Task["leadChange"]> }) {
  if (change.state === "done") return null;
  const confirm = change.state === "confirming";
  return <div className="wake-bar lead-change" data-kind="limit" role="group" aria-label="主控升级" data-testid="lead-change">
    <span className="wake-bar-dot" aria-hidden="true" />
    <div className="lead-change-copy">
      <strong>{confirm ? "将当前任务转为只读主控？" : "等待当前工作结束后转为主控"}</strong>
      {confirm && <span>主控负责派工和验收。可在任务菜单中撤销升级。</span>}
      {confirm && change.evidence && <q title={change.evidence}>{change.evidence}</q>}
    </div>
    <div className="lead-change-actions">
      <button type="button" className="btn-ghost small" disabled={busy} onClick={() => onAction("cancel")}>{confirm ? "保持执行" : "取消升级"}</button>
      {confirm && <button type="button" className="btn-primary small" disabled={busy} onClick={() => onAction("confirm")}>转为主控</button>}
    </div>
  </div>;
}
