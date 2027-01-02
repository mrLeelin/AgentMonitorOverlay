import { reopenedCompletion, type DispatchEvent, type ModelProfile, type StudioBot, type TaskResult, type TaskWorkflow } from "@amo-studio/protocol";
import { BotAvatar } from "../bots/BotAvatar.js";
import { Mark } from "../chat/pickers.js";
import { effortLabel } from "../lib/choices.js";

export interface DispatchDirectory { profiles: readonly ModelProfile[]; bots: readonly StudioBot[] }

const eventLabels = { work: "补充派工", reopen: "重开要求", retry: "执行重试", resend: "重新发送派工", notice: "重试管理通知" };

export function DispatchEvents({ events }: { events: DispatchEvent[] }) {
  return events.map(event => <div className="dispatch-event" key={event.id}>
    <strong>{eventLabels[event.kind]}{event.attempt ? " · 第 " + event.attempt + " 次" : ""}</strong>
    <time className="dim" dateTime={event.at}>{new Date(event.at).toLocaleString("zh-CN")}</time>
    {event.text && <p className="workflow-text">{event.text}</p>}
  </div>);
}

export function AssignmentHistory({ workflow, result, directory }: { workflow: TaskWorkflow; result: TaskResult; directory?: DispatchDirectory }) {
  const original = workflow.assignments?.[result.taskId];
  const round = workflow.dispatchHistory?.[result.taskId]?.rounds[result.id];
  const versions = workflow.results.filter(item => item.taskId === result.taskId);
  const index = versions.findIndex(item => item.id === result.id);
  const previous = versions[index - 1];
  const revision = previous?.state === "returned" && !previous.withdrawn && !previous.reopened && !reopenedCompletion(previous) ? previous.review : undefined;
  const revisionLabel = previous?.chatRevision ? "上次聊天中的修改要求" : "上次退回意见";
  const botId = result.submittedByBotId ?? result.submittedByLead?.botId;
  const member = botId && result.participatingBots?.find(b => b.id === botId);
  const bot = directory?.bots.find(b => b.id === botId);
  const name = round?.bot?.name ?? result.submittedByLead?.name ?? (member && member.name) ?? bot?.name;
  const profile = directory?.profiles.find(p => p.id === result.profileId);
  if (!original && !revision && !round?.events.length && !botId && result.model === undefined) return null;
  return <details className="workflow-evidence-record dispatch-round" data-testid="assignment-history">
    <summary>第 {index + 1} 轮 · 派工要求{revision ? "与" + revisionLabel : ""}</summary>
    <div className="dispatch-identity">
      {botId && <span><BotAvatar botId={botId} size={18} name={name || "历史机器人"} avatar={round?.bot ? round.bot.avatar : bot?.avatar} />{name || "历史机器人"}</span>}
      {result.model !== undefined && <span>
        {profile ? <Mark profile={profile} small /> : <span className="dispatch-model-icon" aria-hidden="true">◇</span>}
        {result.model ?? "默认型号"} · 思考 {result.effort === undefined ? "未记录" : result.effort === null ? "默认" : effortLabel(result.effort)}
      </span>}
    </div>
    {original && <><strong>派工原文</strong><p className="workflow-text">{original}</p></>}
    {revision && <><strong>{revisionLabel}</strong><p className="workflow-text">{revision}</p></>}
    {round && <DispatchEvents events={round.events} />}
  </details>;
}
