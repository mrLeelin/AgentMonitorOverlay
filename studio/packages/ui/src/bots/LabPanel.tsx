import { useWorkbenchEntry } from "../lib/features.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { botItemClosed, type StudioBot } from "@amo-studio/protocol";
import type { StationSurface } from "./BotSettingsSections.js";
import { call } from "../host/client.js";
import { showError } from "../lib/toast.js";
import type { BotActionProps } from "./BotActions.js";
import { useLab } from "./labFlags.js";
import { LabRelay } from "./LabRelay.js";
import { MemoryAppend } from "./LabTools.js";
import { LabStatus } from "./LabStatus.js";
import { materialCount, StationMaterials } from "./StationMaterials.js";
import { Activity, MessagesSquare, Settings2, BookOpen, ListChecks, Pencil, History, Inbox } from "lucide-react";
import { OPEN_SETTINGS_EVENT } from "../settings/navigation.js";
import { useDuty } from "../duty/duty.js";
import { openGorillaSettings } from "../platforms/gorilla/navigation.js";
import { PlaneBotJobs } from "../teamtasks/PlaneBotJobs.js";
import { BotDuo } from "./BotDuo.js";
import { BotGrowth } from "./BotGrowth.js";
import { WorkThread } from "./WorkThread.js";
import { CollaborationHistory } from "./CollaborationHistory.js";
import { ProfileSkills } from "./BotSkills.js";
import { BotLessonSection } from "./BotLessons.js";
import { PracticeArchive } from "./PracticeArchive.js";
import { BotItemList, useBotItems } from "./BotItems.js";
import { BotRequestList } from "./BotRequests.js";
import { BotShare } from "./BotShare.js";
import { BotWorkspaceFiles } from "./BotWorkspaceFiles.js";
import { BotWorkspaceSettings } from "./BotsPage.js";
import type { StationPage, StationTarget } from "./botSurface.js";
import { useBotGroups } from "./roster.js";
import { useStationRequests } from "./stationData.js";
import { StationOverview, StationChatButton, TeamStationHeader } from "./StationOverview.js";
import { BotWorkList, useBotWork } from "./BotWork.js";
import "./labPanel.css";
import "./station.css";

type Props = BotActionProps & {bot:StudioBot; onClose():void; onBusy(b:boolean):void; busy:boolean; seed?:string; members?:string[]; target?:StationTarget;
  stationHeader?(navigation: ReactNode): ReactNode;
  embedded?: { model: string; status: string; report?: { taskId: string }; page: StationPage; setPage(page: StationPage): void };
};

const tabs = [
  { name: "聊天", icon: MessagesSquare, pages: ["概览","组队","协作交接","请求记录"] },
  { name: "工作", icon: Activity, pages: ["待办与任务","工作状态","团队工单"] },
  { name: "档案", icon: BookOpen, pages: ["个人档案","职责与记忆","资料目录","资料收集","成长"] },
  { name: "设置", icon: Settings2, pages: ["设置","自动化","接收与接单","协作概览"] },
] as const;

// 保留既有路由兼容旧入口，记忆追加和编辑共用一个导航项。
const pageLabels: Partial<Record<StationPage, string>> = {
  "概览": "最近聊天",
  "个人档案": "职责、经验与技能",
  "工作状态": "执行记录",
  "待办与任务": "工作清单",
  "职责与记忆": "编辑职责与记忆",
  "协作概览": "消息权限",
  "协作交接": "分别发消息",
  "组队": "群聊",
  "设置": "机器人配置",
};

function Requests({ link, bot, context, bots, onCanvas, open }: Props & { open(id:string, session?:string):void }) {
  const [rows,,reload] = useStationRequests(link,bot);
  const { tasks, topics, profiles, workspaces } = context.state;
  const filters = {
    "全部": rows,
    "待处理": rows.filter(row => row.status !== "completed" && row.status !== "stopped"),
    "已完成": rows.filter(row => row.status === "completed"),
  };
  const [filter, setFilter] = useState<keyof typeof filters>("全部");
  const shown = filters[filter];
  return <section className="orbit-pane"><h3><History/>请求记录 <small>{shown.length} 条</small></h3>
    <div className="bot-brief-picks" role="group" aria-label="筛选请求记录">
      {(["全部", "待处理", "已完成"] as const).map(name => <button key={name} className="btn-ghost small" type="button" aria-pressed={filter === name} onClick={() => setFilter(name)}>{name} ({filters[name].length})</button>)}
    </div>
    {!!rows.length && !shown.length && <p className="settings-hint">当前筛选下没有请求记录。</p>}
    <BotRequestList timeline rows={shown} bots={bots} onOpen={open} onChanged={reload}
    leadDirectory={{ link, bots, tasks, topics, profiles, workspaces, decisions: context.data.openDecisions, onCanvas, onTask: open }} />
    {!rows.length && <p className="settings-hint">暂无请求记录</p>}
  </section>;
}

function Profile({ props, edit }: { props: Props; edit(key: "purpose" | "skills"): void }) {
  const { bot, link, tasks, workspaces, onTask } = props;
  const work = useBotWork(link, bot.id, props.live);
  return <div className="station-tasks">
    <div className="station-task-list">
      <section><h3>职责</h3><p className="station-purpose">{bot.purpose || "暂无职责说明"}</p>
        <button type="button" className="link-btn" onClick={() => edit("purpose")}>编辑职责</button></section>
      <section><h3>技能</h3><ProfileSkills key={bot.id} link={link} bot={bot}/>
        <button type="button" className="link-btn" onClick={() => edit("skills")}>管理共有和专用技能</button></section>
    </div>
    <div className="station-task-list">
      <section><h3>经验</h3><BotLessonSection link={link} bot={bot} workspaces={workspaces}/>
        <PracticeArchive link={link} bot={bot} workspaces={props.context.state.workspaces}/></section>
      <CollaborationHistory bot={bot} work={work} tasks={tasks} open={onTask}/>
    </div>
  </div>;
}

function Tasks(props: Props & { side: ReactNode; go(page: StationPage): void }) {
  const { bot, link, onChat, sessions, tasks, workspaces, onTask } = props;
  const [items,reload] = useBotItems(link,bot.id);
  const work = useBotWork(link, bot.id);
  const [title, setTitle] = useState("");
  const [adding, setAdding] = useState(false);
  const [filter, setFilter] = useState("全部");
  const [error, setError] = useState("");
  const filtered = items?.filter(item => filter === "全部" || (filter === "已完成" ? item.status === "done" : !botItemClosed(item.status)));
  async function add() {
    if (!title.trim() || adding) return;
    setAdding(true);
    setError("");
    try {
      await call(link, "POST /api/bots/:id/items", { id: bot.id }, { title: title.trim() });
      setTitle("");
      setFilter("全部");
      reload();
    } catch (err) { setError(err instanceof Error ? err.message : "添加失败，请重试。"); }
    finally { setAdding(false); }
  }
  return <div className="station-tasks">
    <div className="station-task-list">
      <WorkThread.Provider value={{ link, botId: bot.id, tasks, sessions, workspaces, topics: props.context.state.topics, cards: work.board?.cards ?? [],
        enabled: props.live && bot.enabled, reload: work.reload, open: onTask, show: onTask, start: () => props.go("待办与任务") }}>
      <BotWorkList station focus={props.embedded?.report} work={work} link={link} bot={bot} items={items ?? []} online={props.context.online} onOpen={onTask}
        directory={{ link, bots: props.bots, tasks, topics: props.context.state.topics, profiles: props.context.state.profiles, workspaces, decisions: props.context.data.openDecisions, onCanvas: props.onCanvas, onTask }} />
      </WorkThread.Provider>
      <section><details open={items?.some(item => item.status === "needs_you") || undefined}>
        <summary><ListChecks size={18}/> 备忘和问题 · {items?.filter(i => !botItemClosed(i.status)).length ?? 0}</summary>
        <form className="station-add" onSubmit={event => { event.preventDefault(); void add(); }}>
          <input className="field" aria-label="新待办" placeholder="输入待办，按回车添加" disabled={adding} maxLength={80} value={title} onChange={e => setTitle(e.target.value)} />
          <button type="submit" className="btn-primary small" disabled={!title.trim() || adding || !props.live}><Pencil size={15}/>添加待办</button>
        </form>
        {error && <p role="alert" className="form-error">{error}</p>}
        <div className="bot-brief-picks" role="group" aria-label="筛选待办">{["全部","待处理","已完成"].map(name =>
          <button key={name} type="button" className="btn-ghost small" aria-pressed={filter === name} onClick={() => setFilter(name)}>{name}</button>)}</div>
        <BotItemList link={link} bot={bot} items={filtered ?? []} showClosed={filter === "已完成" || undefined} reload={reload} work={work.board?.cards} onOpenTask={onTask} onOpenChat={id => {
          const chat = sessions.find(s => s.id === id && s.taskId === bot.taskId);
          if (chat) onChat(bot,chat); else showError("这个聊天已经不在了。");
        }}/>
        {filtered && !filtered.length && <p className="settings-hint">此列表暂无待办</p>}
      </details></section>
    </div>
    <div className="station-task-list">{props.side}</div>
  </div>;
}

function StationTeam(props: Props & { invite(ids: string[]): void }) {
  const groups = useBotGroups(props.link);
  return <BotDuo {...props} onInvite={props.invite} groups={groups} initialIds={props.members ?? [props.bot.id]} />;
}

function StationSettings({ props, surface, access }: { props: Props; surface: StationSurface; access?: boolean }) {
  const { page, go } = surface;
  const { bot, link, context, onChat, onClose } = props;
  const [sharing,share] = useState(false);
  const duty = useDuty();
  const initialSection = access ? "access" : page === "自动化" ? "automation" : page === "职责与记忆" ? "memory" : "overview";
  return <>
    <BotWorkspaceSettings surface={surface} bot={bot} link={link} state={context.state} initialSection={initialSection} onGrowth={() => go("成长")}
      onBack={() => go(page === "设置" && !access ? "概览" : "设置")} onDeleted={() => { onClose(); context.setView({kind:"bots"}); }} onOpenChat={s=>onChat(bot,s)}
      onOpenConnectors={() => { onClose(); openGorillaSettings({ section: "chat", botId: bot.id }); }} onShare={() => share(true)} />
    {sharing && <BotShare bot={bot} runtime={props.profiles.find(p=>p.id===bot.profileId)?.runtime}
      jobs={duty?.items.filter(d=>d.action.kind==="bot" && d.action.botId===bot.id) ?? []} onClose={()=>share(false)} />}
  </>;
}

// 内联计划和笔记需要手动保存，切换分区和关闭工位都必须保留取消的机会。
export function useStationLeave() {
  const body = useRef<HTMLDivElement>(null);
  const [pending, setPending] = useState<() => void>();
  function leave(next: () => void) {
    if (body.current?.querySelector(".station-inline [data-unsaved]")) setPending(() => next);
    else next();
  }
  const confirmation = pending && <ConfirmDialog title="放弃未保存的更改？" action="放弃更改" danger onCancel={() => setPending(undefined)}
    onConfirm={() => { setPending(undefined); pending(); }}>
    <p>当前笔记或计划还没有保存，离开后会丢失本次编辑的内容。</p>
  </ConfirmDialog>;
  return { body, leave, confirmation };
}

export function LabPanel(props: Props) {
  const orders = useWorkbenchEntry("orders");
  const { body, leave, confirmation } = useStationLeave();
  const { bot, busy, context, target, embedded, onChat, onTask, onClose } = props;
  useEffect(() => {
    if (embedded) return;
    window.addEventListener(OPEN_SETTINGS_EVENT, onClose);
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, onClose);
  }, [onClose, embedded]);
  const enabled = useLab();
  const [choice,choose] = useState<StationTarget>(target ?? {page:props.seed ? "记忆与工具" : "概览"});
  const groups = tabs;
  const route = embedded?.page ?? choice.page;
  const selected = route === "团队工单" && !orders ? "概览" : route === "记忆与工具" ? "职责与记忆" : route;
  const active = groups.find(group => group.pages.some(p => p === selected)) ?? groups[0];
  const page: StationPage = selected;
  const [seed, setSeed] = useState(props.seed);
  const [documentPath, setDocumentPath] = useState<string>();
  const [recipients, setRecipients] = useState(props.members);
  function go(page: StationPage, jobKey?: string) {
    leave(() => {
      setSeed(undefined);
      setDocumentPath(undefined);
      embedded?.setPage(page);
      choose({page,jobKey});
    });
  }
  function open(taskId:string, sessionId?:string) {
    const chat = props.sessions.find(s=>s.id===sessionId && s.taskId===taskId && taskId===bot.taskId);
    if (chat) onChat(bot,chat); else onTask(taskId,sessionId);
  }
  function newChat() {
    onClose();
    context.setView({ kind: "bots", botId: bot.id, chat: "new", nav: Date.now() });
  }
  const content: StationSurface["content"] = (edit, side, shared) => {
    switch (page) {
      case "概览": return <StationOverview {...props} embedded={!!embedded} go={go} edit={edit} shared={shared} newChat={newChat} />;
      case "个人档案": return <Profile props={props} edit={edit}/>;
      case "工作状态": return <LabStatus {...props} open={s => s.taskId ? open(s.taskId, s.id) : onChat(bot, s)} newChat={newChat} requests={() => go("请求记录")}/>;
      case "团队工单": return <div className="station-orders"><section className="orbit-pane">{context.teamTasksEnabled ? <PlaneBotJobs link={props.link} botId={bot.id} initialJob={choice.jobKey} onOpen={open} onLeave={onClose} station showEmpty /> :
        <><h3><Inbox/>团队工单</h3><p className="settings-hint">未开启团队任务。可以先查看机器人的接单配置。</p>
          <button className="btn-ghost small" type="button" onClick={() => go("接收与接单")}>接收与接单</button></>}</section>{side}</div>;
      case "请求记录": return <Requests {...props} open={open} />;
      case "待办与任务": return <Tasks {...props} side={side} go={go} />;
      case "资料目录": return <BotWorkspaceFiles link={props.link} bot={bot} collected={materialCount(bot.id)} onCollect={() => go("资料收集")} onEdit={path => { go("职责与记忆"); setDocumentPath(path); }} />;
      case "资料收集": return <StationMaterials {...props} onRemember={enabled(70) ? text => { go("职责与记忆"); setSeed(text); } : undefined} />;
      case "协作交接": return <LabRelay {...props} members={recipients} onManage={() => go("组队")} />;
      case "组队": return <StationTeam {...props} invite={ids => { setRecipients(ids); go("协作交接"); }} />;
      default: return null;
    }
  };
  const navigation = <nav aria-label="工位分区" className="station-tabs">{groups.map(({ name, icon: Icon, pages }) =>
    <button type="button" key={name} title={name} aria-label={name} disabled={busy} aria-current={active.name===name?"page":undefined} onClick={()=>go(pages[0]!)}><Icon/>{name}</button>
  )}</nav>;
  const subnav = active.pages.length > 1 && <div className="bot-brief-picks lab-tabs">{active.pages.filter(name => name !== "团队工单" || context.teamTasksEnabled || (orders && page === name)).map(name =>
    <button className="btn-ghost small" type="button" key={name} disabled={busy} aria-pressed={name===page} onClick={() => go(name)}>{!orders && name === "接收与接单" ? "消息与运行" : pageLabels[name] ?? name}</button>
  )}</div>;
  const surface: StationSurface = { page, tabs: subnav, go, content, file: documentPath, online: props.live, access: choice.access, collected: materialCount(bot.id),
    team: embedded && { status: embedded.status, chat: <StationChatButton {...props} primary /> } };
  return <div className="lab-panel" data-page={page}>
    {embedded && page === "成长" && <TeamStationHeader {...props} model={embedded.model} status={embedded.status} />}
    {props.stationHeader ? props.stationHeader(navigation) : navigation}
    {confirmation}
    <div key={page} ref={body} className="lab-content">
      {page === "成长" ? <>{subnav}<BotGrowth {...props} partner={props.bots.find(b => b.id === props.members?.[1])}/></> :
        page === "职责与记忆" && seed !== undefined ? <>{subnav}<MemoryAppend {...props} seed={seed} /></> :
        <StationSettings key={choice.access ? "access" : page} props={props} surface={surface} access={choice.access}/>}
    </div>
  </div>;
}
