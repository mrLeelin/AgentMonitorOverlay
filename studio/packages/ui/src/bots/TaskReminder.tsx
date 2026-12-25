import { useState } from "react";
import { BOT_FOLLOW_WHEN, botCanSeeProject, type BotFollowWhen, type StudioBot, type Task, type Workspace } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { BotAvatar } from "./BotAvatar.js";
import { useBotWork } from "./BotWork.js";

// A reminder never creates work. Existing permissions for a follow-up remain visible and cannot be overwritten here.
export function TaskReminder({ link, task, workspace, bots, disabled }: {
  link: HostLink; task?: Task; workspace?: Workspace; bots: readonly StudioBot[]; disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [selected, select] = useState("");
  if (!task || task.botId || task.remote || task.archivedAt || task.column === "done" || !workspace) return null;
  // Pausing a Bot prevents new subscriptions, but existing ones can still be cancelled.
  const choices = bots.filter(b => botCanSeeProject(b, workspace));
  if (!choices.length) return null;
  const bot = choices.find(b => b.id === selected) ?? (!selected && choices.length === 1 ? choices[0] : undefined);
  return <details className="task-reminder" onToggle={event => setOpen(event.currentTarget.open)} data-testid="task-reminder">
    <summary>提醒我</summary>
    {open && <>
      <p className="employee-note">在 Focus 和所选机器人的工作页提醒。不会交办任务或启动模型。</p>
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
  const [choice, setChoice] = useState<BotFollowWhen>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!card) return <span className="employee-note">{work.error || (work.board ? "当前机器人无法查看这项任务。" : "正在检查提醒…")}</span>;
  if (follow?.delivery) return <span className="employee-note">这项交办已有自动汇报，可在工作清单查看。</span>;
  const label = (id: BotFollowWhen) => id === "review" && card.formalReview ? "提交交付时" : BOT_FOLLOW_WHEN[id];
  const when = choice && (choice !== "accepted" || card.formalReview) ? choice : card.activity === "review" ? card.formalReview ? "accepted" : "done" : "review";
  const watching = follow?.state === "watching";
  if (!bot.enabled && !watching) return <span className="employee-note">机器人已暂停，恢复后才能设置新提醒。</span>;
  async function change() {
    if (busy || disabled || (!watching && !bot.enabled)) return;
    setBusy(true); setError("");
    try {
      if (watching) await call(link, "POST /api/bots/:id/work/:followId/action", { id: bot.id, followId: follow.id }, { action: "stop" });
      else await call(link, "POST /api/bots/:id/work/follow", { id: bot.id }, { taskId: task.id, when });
      work.reload();
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }
  return <>
    {watching ? <span>{label(follow.when)}通知你{follow.afterAcceptance && <strong> · 已授权续办「{follow.afterAcceptance}」</strong>}</span> :
      <select className="field" aria-label="提醒时间" value={when} disabled={disabled || busy} onChange={e => setChoice(e.target.value as BotFollowWhen)}>
        {(Object.keys(BOT_FOLLOW_WHEN) as BotFollowWhen[]).filter(id => id !== "accepted" || card.formalReview)
          .map(id => <option key={id} value={id}>{label(id)}</option>)}
      </select>}
    <button type="button" className="btn-ghost small" disabled={disabled || busy} onClick={() => void change()}>
      {watching ? follow.afterAcceptance ? "取消续办和提醒" : "取消提醒" : "设置提醒"}
    </button>
    {error && <span className="form-error" role="alert">{error}</span>}
  </>;
}
