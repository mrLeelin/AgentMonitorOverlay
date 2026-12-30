import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Boxes } from "lucide-react";
import { useSettings } from "../settings/useSettings.js";
import { type BotGroup, type Session, type StateSnapshot, type StudioBot } from "@amo-studio/protocol";
import { ArrowLeft, ListFilter, Plus, Search, Settings2, Users, LayoutGrid, X } from "lucide-react";
import type { ViewDef, ViewContext } from "../shell/views.js";
import { call, type HostLink } from "../host/client.js";
import { openSettingsPage } from "../settings/navigation.js";
import { BotAvatar, BotGroupAvatar } from "./BotAvatar.js";
import { BotGroupPage } from "./BotGroupChat.js";
import { BotGroupDialog } from "./BotGroupDialog.js";
import { BotChatEmpty, BotDraftHeader, BotWorkspaceChat } from "./BotWorkspaceChat.js";
import { botConversationView } from "./BotWorkspace.js";
import { groupMembers, useBotGroups, useBots } from "./roster.js";
import { statusLabels, useBotActivity } from "./BotActivity.js";
import { LabPanel } from "./LabPanel.js";
import { botSource } from "./botDrag.js";
import { botSurface, type StationPage } from "./botSurface.js";
import { leadCanvasView } from "./lead-navigation.js";
import { summarizePurpose } from "./purpose.js";
import { TeamDashboard } from "./TeamDashboard.js";
import { currentWork, directoryStatus } from "./workDisplay.js";
import "./BotsWorkbench.css";

const RESTORE_HOME = "恢复任务并打开主聊天";
const RobotOffice = lazy(() => import("./office/RobotOffice.js"));

export const botsView: ViewDef<"bots"> = {
  kind: "bots", enabledBy: "botsEnabled",
  render: (view, context) => {
    const { link, state, online, setView } = context;
    const openChat = (taskId: string, sessionId?: string, botId?: string) => setView({ kind: "task", taskId, ...(sessionId ? { sessionId } : {}), back: { ...view, ...(botId ? { botId } : {}) }, ...(botId ? { botWorkspace: botId } : {}), nav: Date.now() });
    if (view.chat && view.botId) return <BotConversationStart key={`${view.botId}:${view.chat}:${view.nav ?? 0}`} link={link} botId={view.botId}
      state={state} mode={view.chat} initialText={view.initialText} online={online} onOpen={(bot, session) => setView(botConversationView(bot, session))} onOpenTask={openChat} />;
    return view.groupId ? <BotGroupPage link={link} workEnabled={!context.disabled.includes("botGroupWork")} profiles={state.profiles} tasks={state.tasks} id={view.groupId} onOpen={openChat} onBack={() => setView({ kind: "bots" })} />
      : <BotTeamOverview context={context} botId={view.botId} />;
  },
};

function BotConversationStart({ link, botId, state, mode, initialText, online, onOpen, onOpenTask }: {
  link: HostLink; botId: string; state: StateSnapshot; mode: "empty-home" | "new"; initialText?: string; online?: boolean;
  onOpen(bot: StudioBot, session: Session): void;
  onOpenTask(taskId: string, sessionId?: string): void;
}) {
  const bots = useBots(link);
  const bot = bots.find((item) => item.id === botId);
  const archivedTaskId = state.tasks.find((task) => task.id === bot?.taskId && task.archivedAt)?.id;
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [restoring, setRestoring] = useState(false);
  const open = useRef({ bot, onOpen });
  open.current = { bot, onOpen };
  const canOpenHome = mode === "empty-home" && bot?.enabled === true && online !== false;
  // Task restoration publishes state before all its chats are restored. Wait for the request before opening the home chat.
  const shouldOpenHome = canOpenHome && !archivedTaskId && !restoring;
  useEffect(() => {
    if (!shouldOpenHome) return;
    let current = true;
    setError("");
    void call(link, "POST /api/bots/:id/home", { id: botId }, {}).then((session) => {
      if (current && open.current.bot) open.current.onOpen(open.current.bot, session);
    }, (error: unknown) => {
      if (current) setError(error instanceof Error ? error.message : String(error));
    });
    return () => { current = false; };
  }, [botId, link.url, link.token, shouldOpenHome, retry]);

  async function restoreTask(id: string) {
    setRestoring(true);
    setError("");
    try { await call(link, "POST /api/tasks/:id/unarchive", { id }); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setRestoring(false); }
  }

  if (!bot) return <div className="placeholder">正在读取 Bot…</div>;
  if (mode === "empty-home") return <div className="bot-chat-start">
    <BotDraftHeader home opening={restoring || (shouldOpenHome && !error)} link={link} bot={bot} state={state} onOpen={onOpenTask} />
    <div className="bot-chat-start-content"><BotChatEmpty bot={bot} />
      <div className="bot-workspace-home-status">
        {!canOpenHome ? <p className="side-note" role="status">{!bot.enabled ? "这个 Bot 已暂停" : "Host 已断开连接"}</p>
          : restoring ? <p className="side-note" role="status">正在恢复聊天任务…</p>
          : archivedTaskId ? <><p className="side-note" role="status">{bot.name}的聊天任务已归档。</p>
            {error && <p className="form-error" role="alert">{error}</p>}
            <button type="button" className="btn-primary small" onClick={() => void restoreTask(archivedTaskId)}>{RESTORE_HOME}</button></>
          : error ? <><p className="form-error" role="alert">{error}</p><button type="button" className="btn-ghost small" onClick={() => setRetry((n) => n + 1)}>重试</button></>
          : <p className="side-note" role="status">正在打开主聊天…</p>}
      </div>
    </div>
  </div>;
  return <BotWorkspaceChat link={link} bot={bot} bots={bots} online={online} initialText={initialText} state={state} onOpenTask={onOpenTask} onOpen={onOpen} />;
}

const categories = ["全部", "待处理", "进行中", "空闲", "已暂停"] as const;
type Category = typeof categories[number];
type Status = keyof typeof statusLabels;

function category(status: Status): Category {
  switch (status) {
    case "idle": return "空闲";
    case "paused": return "已暂停";
    case "queued": return "空闲";
    case "working": case "waiting": return "进行中";
    default: return "待处理";
  }
}

const normalize = (value: string) => value.normalize("NFKC").trim().toLocaleLowerCase();

function BotTeamOverview({ context, botId }: { context: ViewContext; botId?: string }) {
  const { link, state, online, setView } = context;
  const plugin = useSettings(link)?.internalPlugins?.find(p => p.id === "robot-office" && p.installed && p.enabled &&
    (p.state === "ready" || p.state === "running") && p.permissions.includes("office.layout"));
  const [office, setOffice] = useState(false);
  useEffect(() => { if (!plugin || botId) setOffice(false); }, [!!plugin, botId]);
  const onGroup = (groupId: string) => setView({ kind: "bots", groupId });
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState<StationPage>("概览");
  const [report, setReport] = useState<{ botId: string; taskId: string }>();
  const bots = useBots(link);
  const groups = useBotGroups(link);
  const { detail, statusDetails, ticketsByTask, unseenReplies } = useBotActivity();
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<Category>("全部");
  const [editing, setEditing] = useState<BotGroup | "new">();
  const term = normalize(search);
  const models = new Map(state.profiles.map(p => [p.id, p.label]));
  const teams = groups.map(group => ({ group, members: groupMembers(group, bots) }));
  const matchingTeams = teams.filter(({ group, members }) =>
    normalize([group.name, ...members.map(bot => bot.name)].join(" ")).includes(term));
  const groupHits = new Set(teams.filter(({ group }) => normalize(group.name).includes(term)).flatMap(({ group }) => group.memberIds));
  const all = bots.map(bot => {
    const primary = statusDetails.get(bot.id)?.primary ?? "idle";
    const unread = bot.homeSessionId && unseenReplies.has(bot.homeSessionId);
    const status: Status = !bot.enabled ? "paused" : directoryStatus(primary !== "idle" ? primary : unread ? "unread" : "idle",
      online === false ? undefined : currentWork(detail.work?.[bot.id]));
    const tickets = bot.taskId ? ticketsByTask.get(bot.taskId) ?? [] : [];
    const model = bot.model || models.get(bot.profileId) || "默认模型";
    return { bot, status, model, tickets, category: category(status) };
  });
  // Filtering the directory must not replace a station while someone is editing it.
  const active = all.find(row => row.bot.id === botId);
  const rail = useRef<HTMLDivElement>(null);
  const activeId = active?.bot.id;
  useEffect(() => {
    if (!activeId) return;
    rail.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest" });
  }, [activeId]);
  const roster = all.filter(({bot, model}) => !term || groupHits.has(bot.id) || normalize([bot.name, bot.purpose, model].join(" ")).includes(term));
  const shown = roster.filter(row => filter === "全部" || row.category === filter);
  const count = (key: Category) => key === "全部" ? roster.length : roster.filter(row => row.category === key).length;
  const noMatches = !roster.length && !matchingTeams.length && !!term;

  const manage = () => openSettingsPage("bots");
  if (office && plugin && !botId) return <Suspense fallback={<button className="btn-ghost" onClick={() => setOffice(false)}>正在打开办公室，点击返回</button>}>
    <RobotOffice key={plugin.revision} context={context} rows={all} groups={groups} bots={bots} exit={() => setOffice(false)} />
  </Suspense>;
  return <section className="bot-team" aria-label="机器人团队总览">
    <aside className="bot-team-rail">
      <header className="bot-team-header">
        <button type="button" className="bot-icon-button" title="返回看板" aria-label="返回看板" onClick={() => setView({ kind: "board" })}><ArrowLeft /></button>
        <h2>机器人团队</h2>
        {plugin && <button type="button" className="bot-icon-button" disabled={busy || online === false} title="打开 3D 办公室" aria-label="打开 3D 办公室"
          onClick={() => { if (botId) setView({kind:"bots"}); setOffice(true); }}><Boxes /></button>}
        <button type="button" className="bot-icon-button" title="管理机器人" aria-label="管理 Bots" onClick={manage}><Settings2 /></button>
      </header>
      <div className="bot-team-tools">
        <label className="bot-team-search"><Search aria-hidden="true" />
          <input type="search" aria-label="搜索机器人和团队" placeholder="搜索机器人或团队" title="搜索名称、职责、模型或团队" value={search} onChange={event => setSearch(event.target.value)} />
          {search && <button type="button" className="bot-icon-button" aria-label="清空搜索" onClick={() => setSearch("")}><X /></button>}
        </label>
      </div>
      <div className="bot-team-scroll" ref={rail}>
        <button type="button" className="team-home" aria-current={!active ? "page" : undefined} disabled={busy}
          onClick={() => { setReport(undefined); setPage("概览"); setView({ kind: "bots" }); }}><LayoutGrid/>团队总览</button>
        <section className="bot-team-directory" aria-label="机器人列表">
          <header><h3>成员 <span>{shown.length}</span></h3>
            <label className="bot-team-filter" data-active={filter !== "全部"}>
              <ListFilter aria-hidden="true" />{filter === "全部" ? "全部状态" : filter}
              <select aria-label="按状态筛选" value={filter} onChange={event => setFilter(event.target.value as Category)}>
                {categories.map(key => <option key={key} value={key}>{key} ({count(key)})</option>)}
              </select>
            </label>
          </header>
          {shown.map(({bot, status, tickets, model, category}) =>
            <button type="button" key={bot.id} disabled={busy} className="bot-team-member" aria-label={bot.name} aria-pressed={active?.bot.id === bot.id}
              {...(bot.enabled && !busy ? botSource(bot) : {})}
              {...botSurface(() => ({ kind: "partner", key: bot.id, title: bot.name, text: "", hint: "松手与「" + bot.name + "」组队", memberIds: [bot.id], disabled: !bot.enabled || busy }))}
              aria-describedby={`team-status-${bot.id}`} title={`${bot.name} · ${model}\n${summarizePurpose(bot.purpose,bot.name)}`}
              onClick={() => { if (active?.bot.id !== bot.id) { setReport(undefined); setView({kind:"bots", botId:bot.id}); } }}>
              <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={44} />
              <span className="bot-team-copy"><strong>{bot.name}</strong>
                <span className="bot-team-state" id={`team-status-${bot.id}`} data-category={category}>
                  <i />{statusLabels[status]}{!!detail.workUpdates?.[bot.id] && <small>· {detail.workUpdates[bot.id]} 条未读通知</small>}{!!tickets.length && <small>· {tickets.length} 张工单</small>}
                </span>
              </span>
            </button>)}
          {!shown.length && <div className="bot-team-empty">
            {noMatches ? "没有匹配的机器人或团队" : !bots.length ? "还没有机器人" : "当前筛选下没有机器人"}
            {(term || filter !== "全部") && <button type="button" className="link-btn" onClick={() => { setSearch(""); setFilter("全部"); }}>清除筛选</button>}
          </div>}
        </section>
        <section className="bot-team-groups" aria-label="协作团队">
          <header><h3>协作团队 <span>{matchingTeams.length}</span></h3>
            <button className="bot-icon-button" type="button" title="新建团队" aria-label="新建团队" disabled={online === false} onClick={() => setEditing("new")}><Plus /></button>
          </header>
          {matchingTeams.map(({group, members}) => {
            const names = members.map(bot => bot.name).join("、");
            return <div className="bot-team-group" key={group.id}>
              <button type="button" className="bot-team-profile" aria-label={`打开群聊 ${group.name}`} onClick={() => onGroup(group.id)}>
                <BotGroupAvatar members={members} size={25} />
                <span className="bot-team-copy"><strong>{group.name}</strong><small title={names}>{members.length} 人{names && " · " + names}</small></span>
              </button>
              <button type="button" className="bot-icon-button" disabled={online === false} title="管理成员" aria-label={`管理成员 ${group.name}`} onClick={() => setEditing(group)}><Users /></button>
            </div>;
          })}
          {!matchingTeams.length && <div className="bot-team-empty">{term ? "没有匹配的团队" : "暂无团队"}</div>}
        </section>
      </div>
    </aside>
    {active ? <section className="bot-team-station station-dialog" aria-label={`机器人工位 · ${active.bot.name}`} data-testid="team-station">
      <LabPanel key={active.bot.id} bot={active.bot} bots={bots} context={context} link={link} live={online !== false}
        tasks={state.tasks} sessions={state.sessions} workspaces={state.workspaces} profiles={state.profiles}
        embedded={{ model: active.model, status: statusLabels[active.status], page, report: report?.botId === active.bot.id ? report : undefined,
          setPage: next => { setReport(undefined); setPage(next); } }} busy={busy} onBusy={setBusy} onClose={() => setPage("概览")}
        onChat={(bot,session) => setView(botConversationView(bot,session))} onGroup={onGroup}
        onTask={(taskId, sessionId) => setView({ kind: "task", taskId, sessionId, nav: Date.now() })}
        onCanvas={(topicId, taskId, attention) => setView(leadCanvasView(topicId, taskId, attention, { kind:"bots", botId: active.bot.id }))} />
    </section> : <TeamDashboard all={all} shown={shown} context={context}
      onMember={(id, work, taskId) => { setReport(taskId ? { botId: id, taskId } : undefined); setPage(work ? "待办与任务" : "概览"); setView({ kind: "bots", botId: id }); }} />}
    {editing && <BotGroupDialog link={link} bots={bots} group={editing === "new" ? undefined : editing}
      onClose={() => setEditing(undefined)} onSaved={saved => { setEditing(undefined); if (editing === "new") onGroup(saved.id); }} />}
  </section>;
}
