import { useState } from "react";
import { BOT_FOLLOW_WHEN, botCanSeeProject, type StudioBot, type Task, type Workspace } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { BotAvatar } from "./BotAvatar.js";
import { useBotWork } from "./BotWork.js";
import { useBotActivity } from "./BotActivity.js";

// A reminder never creates work. Existing permissions for a follow-up remain visible and cannot be overwritten here.
export function TaskReminder({ link, task, workspace, bots, disabled }: {
  link: HostLink; task?: Task; workspace?: Workspace; bots: readonly StudioBot[]; disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [selected, select] = useState("");
  const { detail } = useBotActivity();
  if (!task || task.botId || task.remote || task.archivedAt || !workspace) return null;
  const choices = bots.filter(b => botCanSeeProject(b, workspace) && detail.work?.[b.id]?.some(c => c.taskId === task.id && c.hasReminder));
  if (!choices.length) return null;
  const bot = choices.find(b => b.id === selected) ?? choices[0];
  return <details className="task-reminder" onToggle={event => setOpen(event.currentTarget.open)} data-testid="task-reminder">
    <summary>已有提醒 · {choices.length}</summary>
    {open && <>
      <div className="employee-actions" role="group" aria-label="选择提醒机器人">
        {choices.map(b => <button type="button" className="btn-ghost small" key={b.id} aria-pressed={bot?.id === b.id} disabled={disabled}
          onClick={() => select(b.id)}><BotAvatar botId={b.id} name={b.name} avatar={b.avatar} size={18}/>{b.name}{!b.enabled && "（已暂停）"}</button>)}
      </div>
      {bot && <ReminderChoice key={bot.id + task.id} link={link} bot={bot} task={task} disabled={!!disabled}/>}
    </>}
  </details>;
}

function ReminderChoice({ link, bot, task, disabled }: { link: HostLink; bot: StudioBot; task: Task; disabled: boolean }) {
  const work = useBotWork(link, bot.id, true, task.id, task.workspaceId);
  const card = work.board?.cards.find(c => c.taskId === task.id && c.workspaceId === task.workspaceId);
  const follow = card?.follow;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!card) return <span className="employee-note">{work.error || (work.board ? "当前机器人无法查看这项任务。" : "正在检查提醒…")}</span>;
  if (!follow || follow.delivery || follow.state !== "watching") return null;
  const label = follow.when === "review" && card.formalReview ? "提交交付时" : BOT_FOLLOW_WHEN[follow.when];
  async function stop(followId: string) {
    if (busy || disabled) return;
    setBusy(true); setError("");
    try {
      await call(link, "POST /api/bots/:id/work/:followId/action", { id: bot.id, followId }, { action: "stop" });
      work.reload();
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }
  return <>
    <span>{label}通知你{follow.afterAcceptance && <strong> · 已授权续办「{follow.afterAcceptance}」</strong>}</span>
    <button type="button" className="btn-ghost small" disabled={disabled || busy} onClick={() => void stop(follow.id)}>
      {follow.afterAcceptance ? "取消续办和提醒" : "取消提醒"}
    </button>
    {error && <span className="form-error" role="alert">{error}</span>}
  </>;
}
