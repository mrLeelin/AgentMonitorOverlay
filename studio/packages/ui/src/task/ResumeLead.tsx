import { useState } from "react";
import type { BotLeadTermSummary, Task } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { showToast } from "../lib/toast.js";

export function pausedLead(task?: Task) {
  if (!task?.lead || task.remote || task.archivedAt || task.column === "done" || task.botLead?.kind !== "appointed") return;
  const { term } = task.botLead;
  return term.state === "active" && term.runState === "paused" ? term : undefined;
}

export function ResumeLeadButton({ link, taskId, term, onRefresh, draftPending }: {
  link: HostLink; taskId: string; term: BotLeadTermSummary; onRefresh?(): void; draftPending?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  async function resume() {
    if (busy) return;
    setBusy(true);
    try {
      const result = await call(link, "POST /api/tasks/:id/bot-lead/control", { id: taskId }, {
        action: "resume", operationId: crypto.randomUUID(), expectedTerm: { termId: term.termId, generation: term.generation }, ...(draftPending && { draftPending: true as const }),
      });
      showToast({ text: result.resumeAction === "continue" ? "已提交续办要求，主控会在原会话继续处理。"
        : result.resumeAction === "queued" ? "主控已恢复，正在处理排队消息。"
        : draftPending ? "主控已恢复，请发送写好的草稿。" : "已恢复接收消息。可在主控会话中发送要求。" });
    } catch (error) {
      showToast({ text: error instanceof Error ? error.message : String(error), error: true });
    } finally {
      setBusy(false);
      onRefresh?.();
    }
  }
  return <button type="button" className="btn-primary small" disabled={busy} title="恢复主控并处理排队消息" onClick={() => void resume()}>
    {busy ? "正在恢复…" : "恢复主控"}
  </button>;
}
