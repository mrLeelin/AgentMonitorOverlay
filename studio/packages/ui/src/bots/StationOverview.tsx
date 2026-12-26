import { useWorkbenchEntry } from "../lib/features.js";
import { useAutomationAccess } from "./automationAccess.js";
import { botItemClosed, ownsBotWork, independentBotReview, type Task, type StudioBot } from "@amo-studio/protocol";
import { DecisionCard, useOpenDecisions } from "../collab/DecisionPanel.js";
import { RootDeliveryReviewDialog, useRootDelivery } from "../task/RootDeliveryReview.js";
import { useState } from "react";
import { Outcomes } from "./Outcomes.js";
import { Markdown } from "../lib/markdown.js";
import { isLongPurpose, summarizePurpose } from "./purpose.js";
import { call } from "../host/client.js";
import "./stationDialogOverview.css";
import { ChevronRight, CircleCheck, FolderOpen, FileText, NotebookText, BookOpen, MessageSquare, CalendarClock, ListChecks, History, MessagesSquare, Pencil } from "lucide-react";
import { useDuty } from "../duty/duty.js";
import { SESSION_LOOK } from "../lib/status.js";
import { useBotWork, workGroup } from "./BotWork.js";
import { commissionText, CommissionRetry, WorkControls } from "./WorkThread.js";
import { workSections } from "./workDisplay.js";
import { scheduleText } from "../settings/DutyPage.js";
import { BotJobSummary, usePlaneJobs } from "../teamtasks/PlaneBotJobs.js";
import type { BotActionProps } from "./BotActions.js";
import { BotAvatar } from "./BotAvatar.js";
import { BotDesktop } from "./BotDesktop.js";
import { useBotItems } from "./BotItems.js";
import type { StationPage } from "./botSurface.js";
import { botChatName } from "./roster.js";
import { readDormant } from "./BotAstrolabe.js";
import type { StationDetail } from "./BotSettingsSections.js";
import { materialCount } from "./StationMaterials.js";
import { useDeliverySummary, useStationRequests } from "./stationData.js";

function StationReview({ link, task, tasks, onTask, close, context }: Pick<BotActionProps, "link" | "tasks" | "onTask" | "context"> & { task: Task; close(): void }) {
  const delivery = useRootDelivery(link, task, tasks, true, true);
  return <RootDeliveryReviewDialog link={link} task={task} tasks={tasks} delivery={delivery} workspaceName={context.state.workspaces.find(w => w.id === task.workspaceId)?.name} profiles={context.state.profiles} onOpenTask={onTask}
    onOpenManagement={() => onTask(task.id)} onClose={close}/>;
}

const requestLabels = { queued: "排队中", running: "执行中", waiting: "等待中", completed: "已完成", stopped: "已停止", failed: "失败" };
const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short", hour12: false });

function Entry({ title, status, time, icon: Icon, done, open }: {
  title: string; status: string; time?: string; icon: typeof MessageSquare; done?: boolean; open(): void;
}) {
  return <button type="button" className="entry" aria-label={title} onClick={open}>
    <span className={done ? "disc done" : "disc"}><Icon /></span>
    <span><strong title={title}>{title}</strong><small>{status}{time && "　·　" + dateFormat.format(new Date(time))}</small></span>
    <ChevronRight />
  </button>;
}

function SkillSky({ bot, open, shared }: { bot: StudioBot; open(): void; shared: readonly { id: string }[] }) {
  const seen = new Set(shared.map(item => item.id));
  const unique = ({ id }: { id: string }) => !seen.has(id) && !!seen.add(id);
  const active = (bot.skills ?? []).filter(unique);
  const dormant = readDormant(bot.id).filter(unique);
  const rings = [{ skills: active, radius: 53, color: "#72e0d8" }, { skills: dormant, radius: 72, color: "#8c9fca" }];
  return <button type="button" className="orbit-mini" onClick={open} aria-label="技能星盘 · 进入成长工坊">
    <span className="orbit-map">
      <svg viewBox="0 0 220 190" aria-hidden="true">
        <g transform="translate(110 95)">
          {Array.from({ length: 62 }, (_, i) => <circle key={i} cx={(i*137)%213-106} cy={(i*43)%183-91} r={i%3 === 0 ? 1 : .6} fill="#b5cdfa" opacity=".38"/>)}
          {[31,53,72,84].map(r => <circle key={r} r={r} fill="none" stroke="#8ab1f6" opacity=".4" strokeDasharray={r === 53 ? "none" : "2 4"} />)}
          {rings.map(({ skills, radius, color }) => skills.map((skill, i) =>
            <g key={skill.id} data-orbit={radius === 53 ? "active" : "dormant"} transform={`rotate(${i * 360 / skills.length})`}>
              <title>{skill.name}</title>
              <path d={`M0 0V-${radius}`} stroke={color} opacity=".38"/>
              <circle cy={-radius} r={8} fill={color} opacity=".16"/>
              <circle cy={-radius} r={4} fill={color}/>
            </g>))}
          <circle r={24} fill="#344875" stroke="#779be6"/>
        </g>
      </svg>
      <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={38}/>
    </span>
    <span><b>技能星盘</b><small>{active.length} 项生效 · {dormant.length} 项休眠</small>
      <span>进入成长工坊 <ChevronRight size={16}/></span>
    </span>
  </button>;
}

type StationProps = BotActionProps & { bot: StudioBot; busy: boolean; onBusy(value: boolean): void; onClose(): void };

export function StationChatButton({ bot, tasks, context, link, busy, onChat, onBusy, primary }: StationProps & { primary?: boolean }) {
  const [error, setError] = useState("");
  const archived = tasks.find(t => t.id === bot.taskId && t.archivedAt);
  async function openHome() {
    onBusy(true);
    setError("");
    try {
      if (archived) await call(link, "POST /api/tasks/:id/unarchive", { id: archived.id });
      const session = await call(link, "POST /api/bots/:id/home", { id: bot.id }, {});
      onChat(bot, session);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { onBusy(false); }
  }
  return <div className="station-chat-action">
    <button type="button" className={primary ? "btn-primary" : "btn-ghost small"} disabled={busy || !bot.enabled || context.online === false}
      onClick={openHome}>{primary && <MessageSquare size={16} aria-hidden="true" />}{archived ? "恢复任务并打开主聊天" : "打开主聊天"}</button>
    {error && <p role="alert" className="form-error">{error}</p>}
  </div>;
}

export function TeamStationHeader(props: StationProps & { model: string; status: string }) {
  const { bot, model, status, context } = props;
  return <header className="team-station-header">
    <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={60} />
    <div>
      <h2 title={bot.name}>{bot.name}</h2>
      <span title={model}>{context.online === false ? "离线" : status} · {model}</span>
    </div>
    <StationChatButton {...props} primary />
  </header>;
}

export function StationOverview(props: StationProps & { embedded: boolean; shared: readonly { id: string }[]; newChat(): void; edit(key: StationDetail): void; go(page: StationPage, jobKey?: string): void }) {
  const { bot, context, link, tasks, sessions, workspaces, onTask, onChat, onClose, go, embedded, edit, newChat } = props;
  const { stats } = useDeliverySummary(link, bot.id);
  const [items] = useBotItems(link, bot.id);
  const [requests] = useStationRequests(link, bot);
  const orders = useWorkbenchEntry("orders");
  const jobs = usePlaneJobs(link, bot.id, context.teamTasksEnabled);
  const duties = useDuty()?.items.filter(d => d.action.kind === "bot" && d.action.botId === bot.id);
  const { memory } = useAutomationAccess(link);
  const [expanded, expand] = useState(false);
  const purpose = summarizePurpose(bot.purpose, bot.name);
  const pending = items?.filter(item => !botItemClosed(item.status));
  const work = useBotWork(link, bot.id, context.online !== false);
  const decisions = useOpenDecisions(link);
  const [answer, setAnswer] = useState<string>();
  const [review, setReview] = useState<string>();
  const reviewTask = tasks.find(t => t.id === review && !t.remote && !t.archivedAt && !t.managerTaskId &&
    (t.lead || independentBotReview(t)) && work.board?.cards.some(c => c.taskId === t.id && c.status === "等你验收"));
  const recent = (work.board?.cards ?? []).filter(t => ownsBotWork(t) && !jobs.visible.some(j => j.taskId === t.taskId || j.rootTaskId === t.taskId))
    .sort((a, b) => Number(workGroup(b) === "需要你") - Number(workGroup(a) === "需要你") || b.updatedAt.localeCompare(a.updatedAt));
  const chats = sessions.filter(s => bot.taskId && s.taskId === bot.taskId && !s.archivedAt && s.kind === "main" && !s.parentId &&
    !jobs.visible.some(j => j.botSessionId === s.id)).sort((a,b) => b.updatedAt.localeCompare(a.updatedAt));
  const jobSummary = context.teamTasksEnabled && <BotJobSummary source={jobs} workspaces={workspaces} onOpen={key => go("团队工单",key)} onSetup={() => go("接收与接单")} />;
  const details = { link, tasks, sessions, workspaces, topics: context.state.topics, botId: bot.id, cards: recent,
    enabled: bot.enabled && context.online !== false, reload: work.reload, open: onTask, show: onTask, start: () => go("待办与任务") };
  const groups = workSections.map(group => ({ group, cards: recent.filter(card => workGroup(card) === group) }));
  const tidy = duties?.find(d => d.action.kind === "bot" && d.action.job === "memory");
  const long = isLongPurpose(bot.purpose);
  return <div className="station-dialog-overview">
    {reviewTask && <StationReview context={context} link={link} task={reviewTask} tasks={tasks} onTask={onTask} close={() => { setReview(undefined); work.reload(); }}/>}
    <div className="columns">
      <div className="entries">
        <section>
          <div className="pair"><h3><MessagesSquare/>最近聊天</h3>
            {!embedded && <StationChatButton {...props}/>}
            <button type="button" disabled={!bot.enabled || !props.live} onClick={newChat}><Pencil/>新聊天</button>
          </div>
          {chats.slice(0,4).map(chat => <Entry key={chat.id} title={botChatName(chat,bot.homeSessionId)} icon={MessageSquare} status={SESSION_LOOK[chat.status].label}
            time={chat.updatedAt} open={() => onChat(bot,chat)} />)}
          {!chats.length && <div className="nil">暂无聊天</div>}
        </section>
        <section className="work-preview">
          <div className="pair"><h3><ListChecks/>工作清单</h3><button type="button" onClick={() => go("待办与任务")}>全部工作 <ChevronRight/></button></div>
          <div className="meters">
            {["待开始", "执行中", "需要你"].map(label => <button key={label} type="button" onClick={() => go("待办与任务")}>
              <b>{work.board ? groups.find(g => g.group === label)?.cards.length : "—"}</b>{label}</button>)}
          </div>
          {orders && bot.preferences?.allowPlaneIntake === false && <div className="nil">已暂停接收新团队工单，已有工作继续执行。</div>}
          {work.error && <div role="alert" className="form-error">{work.error}</div>}
          {groups.filter(g => g.cards.length).map(({ group, cards }) => <div key={group} className="station-work-group">
            <b>{group} · {cards.length}</b>
            {cards.slice(0, group === "执行中" ? undefined : 3).map(card => {
              const issue = commissionText(card);
              const status = issue ?? card.decision?.question ?? card.plan?.current ?? card.checklist?.next ?? card.evidence?.summary ?? card.latestNote?.text;
              const question = card.decision?.recipient === "person" && context.online !== false ? decisions.find(d =>
                d.id === card.decision!.id && d.taskId === card.taskId && !d.routedToTaskId && d.audience !== "plane-requester") : undefined;
              const canReview = context.online !== false && card.status === "等你验收" && tasks.some(t => t.id === card.taskId &&
                !t.remote && !t.archivedAt && !t.managerTaskId && (t.lead || independentBotReview(t)));
              const action = canReview ? "查看并验收" :
                group === "最近结束" ? "查看产出" : card.activity === "waiting" ? "查看等待原因" : "打开";
              return <div className="station-work-row" key={card.taskId}>
                <button type="button" onClick={() => onTask(card.taskId)} className="link-btn" aria-label={card.title}>{card.title}</button>
                <small>{card.project} · {card.owner && <BotAvatar botId={card.ownerId} name={card.owner} avatar={props.bots.find(b => b.id === card.ownerId)?.avatar} size={18}/>} {card.owner ?? "未指定负责人"} · {card.status}</small>
                {status && status !== card.status && <p title={status}>{status}</p>}
                <div><button type="button" onClick={() => canReview ? setReview(card.taskId) : onTask(card.taskId)} className="link-btn">{action}</button>
                  {question && <button type="button" className="link-btn" onClick={() => setAnswer(answer === question.id ? undefined : question.id)}>{answer === question.id ? "收起问题" : "回答问题"}</button>}
                  {issue ? details.enabled && <CommissionRetry card={card} details={details}/> : <WorkControls card={card} details={details}/>}
                </div>
                {question && answer === question.id && <DecisionCard key={question.id} link={link} decision={question}/>}
              </div>;
            })}
          </div>)}
          {!recent.length && !work.error && work.board && <div className="nil">暂时没有负责的任务。</div>}
          {!!pending?.length && <button type="button" className="link-btn" onClick={() => go("待办与任务")}>查看备忘和问题 · {pending.length}</button>}
        </section>
        <section aria-label="交付记录">
          <div className="pair">
            <h3><CircleCheck/>交付记录</h3>
            <Outcomes link={link} botId={bot.id}/>
          </div>
          <div className="delivery-counts">
            <span>验收通过 {stats?.accepted ?? "—"} 次</span>
            <span>退回修改 {stats?.returned ?? "—"} 次</span>
          </div>
        </section>
        {jobSummary}
        <section>
          <div className="pair"><h3><History/>请求记录</h3><button type="button" aria-label="查看所有请求记录" onClick={() => go("请求记录")}>全部请求 <ChevronRight/></button></div>
          {requests.slice(0,4).map(row => <Entry key={row.id} title={row.text} status={requestLabels[row.status]} time={row.createdAt}
            icon={row.status === "completed" ? CircleCheck : History} done={row.status === "completed"} open={() => go("请求记录")} />)}
          {!requests.length && <div className="nil">暂无请求记录</div>}
        </section>
      </div>
      <div className="entries">
        <SkillSky bot={bot} shared={props.shared} open={() => go("成长")}/>
        <section>
          <div className="pair"><h3><BookOpen/>职责与记忆</h3><button type="button" onClick={() => go("职责与记忆")}>记忆管理 <ChevronRight/></button></div>
          <Entry icon={FileText} title="角色职责" status={purpose || "SOUL.md · 尚未配置"} open={() => edit("purpose")}/>
          {long && <button type="button" className="purpose-toggle" aria-expanded={expanded} onClick={() => expand(!expanded)}>{expanded ? "收起职责" : "查看完整职责"}</button>}
          {expanded && <section className="station-card" aria-label="完整职责说明"><Markdown source={bot.purpose}/></section>}
          <Entry icon={NotebookText} title="长期记忆" status={`MEMORY.md · ${bot.memory.length} 字`} open={() => edit("memory")}/>
          <Entry icon={CalendarClock} title="自动整理" status={!memory ? "已暂停" : tidy?.enabled ? scheduleText(tidy.schedule) : tidy ? "已关闭" : "未设置"} open={() => go("自动化")}/>
        </section>
        <section>
          <h3><FolderOpen/>资料</h3>
          <Entry icon={FolderOpen} title="资料目录" status="职责、记忆和每日记录" open={() => go("资料目录")}/>
          <div className="station-tools">
            <BotDesktop compact link={link} state={context.state} bot={bot} onClose={onClose} onCollect={() => go("资料收集")}/>
            <small>{materialCount(bot.id)} 项暂存资料</small>
          </div>
        </section>
      </div>
    </div>
  </div>;
}
