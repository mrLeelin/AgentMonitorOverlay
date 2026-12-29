import { useRef, useState } from "react";
import type { GroupWorkCard, GroupWorkStep, StudioBot } from "@amo-studio/protocol";
import { ChevronRight, Pause, Play } from "lucide-react";
import { call, type HostLink } from "../host/client.js";
import { BotAvatar } from "./BotAvatar.js";
import "./groupProgress.css";

export function GroupProgress({ steps, bots, onOpen, hint }: {
  steps: GroupWorkStep[]; bots: readonly StudioBot[]; onOpen(id: string): void; hint?: string;
}) {
  const running = steps.filter(s => s.activity === "running").length;
  const attention = steps.filter(s => s.activity === "returned" || s.activity === "error").length;
  const checked = steps.filter(s => s.activity === "accepted").length;
  return <details className="gw-progress">
    <summary><ChevronRight size={14}/>协作进度
      <span>已验收 {checked}/{steps.length}</span>
      {!!running && <span>{running} 项执行中</span>}
      {!!attention && <span className="gw-progress-alert">{attention} 项退回或异常</span>}
    </summary>
    {steps.map(step => {
      const bot = bots.find(b => b.id === step.ownerId);
      const name = step.owner ?? bot?.name ?? "原成员";
      return <button type="button" className="gw-step" key={step.taskId} data-activity={step.activity} onClick={() => onOpen(step.taskId)}>
        <span className="gw-step-info">
          {step.ownerId && <span className="gw-step-person"><BotAvatar botId={null} name={name} avatar={bot?.avatar} size={18}/>{name}</span>}
          <span>{step.title}</span>
        </span>
        <span className="gw-step-state">{step.status}</span><ChevronRight size={13}/>
        {step.recheck && <small>{step.recheck}</small>}
      </button>;
    })}
    {hint && <small>{hint}</small>}
  </details>;
}

export function GroupLeadControl({ taskId, link, control, onReload, disabled }: {
  taskId: string; link: HostLink; control: NonNullable<GroupWorkCard["leadControl"]>; onReload(): void; disabled: boolean;
}) {
  const [confirm, ask] = useState(false);
  const [busy, block] = useState(false);
  const [error, fail] = useState("");
  const operation = useRef<string | undefined>(undefined);
  const { termId, generation, paused } = control;
  const label = paused ? "恢复主控" : "暂停主控";
  async function submit() {
    if (busy || disabled) return;
    block(true); fail("");
    try {
      await call(link, "POST /api/tasks/:id/bot-lead/control", { id: taskId }, {
        operationId: operation.current ??= crypto.randomUUID(), expectedTerm: { termId, generation }, action: paused ? "resume" : "pause",
      });
      ask(false);
    } catch (e) { fail(e instanceof Error ? e.message : String(e)); }
    finally { block(false); onReload(); }
  }
  if (!confirm) return <button type="button" className="btn-ghost small" disabled={disabled} onClick={() => ask(true)}>
    {paused ? <Play size={13}/> : <Pause size={13}/>}{label}
  </button>;
  return <div className="gw-control">
    <small>{paused ? "恢复后，主控可以继续接收排队的消息。" : "仅暂停主控，已派出的子任务会继续运行。"}</small>
    {error && <span role="alert" className="form-error">{error}</span>}
    <button type="button" className="btn-ghost small" disabled={busy} onClick={() => { ask(false); fail(""); }}>取消</button>
    <button type="button" className="btn-primary small" disabled={busy || disabled} onClick={() => void submit()}>确认{label}</button>
  </div>;
}
