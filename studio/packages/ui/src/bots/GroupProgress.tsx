import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { GroupWorkCard, GroupWorkStep, StudioBot } from "@amo-studio/protocol";
import { ChevronRight, CircleAlert, CircleCheck, CircleDashed, CircleDot, Ellipsis, Pause, Play } from "lucide-react";
import { ActionMenu } from "../lib/ActionMenu.js";
import { ActivityLine } from "./WorkActivity.js";
import { call, type HostLink } from "../host/client.js";
import { BotAvatar } from "./BotAvatar.js";
import "./groupProgress.css";

export function GroupProgress({ steps, bots, onOpen, hint, shared, local }: {
  steps: GroupWorkStep[]; bots: readonly StudioBot[]; onOpen(id: string): void; hint?: string; shared: boolean; local: boolean;
}) {
  const running = steps.filter(s => s.activity === "running").length;
  const attention = steps.filter(s => s.activity === "returned" || s.activity === "error").length;
  const checked = steps.filter(s => s.activity === "accepted").length;
  const [expanded, setExpanded] = useState<boolean>();
  const open = expanded ?? (running > 0 || attention > 0);
  return <details className="gw-progress" open={open}>
    <summary onClick={event => { event.preventDefault(); setExpanded(!open); }}>
      <span className="gw-progress-lead"><ChevronRight size={13}/>{shared ? "协作进度" : "执行进度"}</span>
      <span className="gw-progress-stats">
        <span>已验收 {checked}/{steps.length}</span>
        {running > 1 && <span className="gw-progress-running">{running} 项执行中</span>}
        {!!attention && <span className="gw-progress-alert">{attention} 项退回或异常</span>}
      </span>
      <span className="gw-progress-bar" aria-hidden="true"><i style={{ transform: `scaleX(${checked / steps.length})` }} /></span>
    </summary>
    {steps.map(step => {
      const bot = bots.find(b => b.id === step.ownerId);
      const name = step.owner ?? bot?.name ?? "原成员";
      const Icon = step.activity === "accepted" ? CircleCheck : step.activity === "running" ? CircleDot :
        step.activity === "error" || step.activity === "returned" ? CircleAlert : CircleDashed;
      return <button type="button" className="gw-step" key={step.taskId} data-activity={step.activity} onClick={() => onOpen(step.taskId)}>
        <span className="gw-step-info">
          <Icon size={15} aria-hidden/>
          {(shared || local) && step.ownerId && <span className="gw-step-person"><BotAvatar botId={null} name={name} avatar={bot?.avatar} size={19}/>{name}</span>}
          <span>{step.title}</span>
        </span>
        <span className="gw-step-state">{step.status}</span><ChevronRight size={13}/>
        {step.live && <ActivityLine live={step.live} clock={running > 1}/>}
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
  const [menu, setMenu] = useState<{ x: number; y: number; trigger: HTMLElement }>();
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
  if (!confirm && paused) return <button type="button" className="btn-ghost small" disabled={disabled} onClick={() => ask(true)}><Play size={13}/>{label}</button>;
  if (!confirm) return <>
    <button type="button" className="btn-ghost small" aria-label="更多任务操作" aria-haspopup="menu" aria-expanded={!!menu} disabled={disabled}
      onClick={e => {
        const trigger = e.currentTarget, rect = trigger.getBoundingClientRect();
        setMenu(menu ? undefined : { trigger, x: rect.right, y: rect.bottom + 4 });
      }}><Ellipsis size={17}/></button>
    {menu && createPortal(<ActionMenu label="任务操作" at={menu} trigger={menu.trigger} focus alignEnd onClose={() => setMenu(undefined)}
      groups={[[{ label, disabled, icon: <Pause size={14}/>, run: () => ask(true) }]]}/>, document.body)}
  </>;
  return <div className="gw-control">
    <small>{paused ? "恢复后，主控可以继续接收排队的消息。" : "仅暂停主控，已派出的子任务会继续运行。"}</small>
    {error && <span role="alert" className="form-error">{error}</span>}
    <button type="button" className="btn-ghost small" disabled={busy} onClick={() => { ask(false); fail(""); }}>取消</button>
    <button type="button" className="btn-primary small" disabled={busy || disabled} onClick={() => void submit()}>确认{label}</button>
  </div>;
}
