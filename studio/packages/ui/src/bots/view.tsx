import { useEffect, useMemo, useRef, useState } from "react";
import { inTurn, type BotRequest, type BotSidebarData, type DecisionRequest, type ModelProfile, type Session, type StateSnapshot, type StudioBot } from "@amo-studio/protocol";
import type { ViewDef } from "../shell/views.js";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { BotRequestList } from "./BotRequests.js";
import { botChatName, groupMembers, useBotGroups, useBots } from "./roster.js";
import { BOT_NAV_STATUS_LABELS, botNavStatuses, botNavTickets, type BotNavStatus } from "./botNavStatus.js";
import { OPEN_SETTINGS_EVENT } from "../mcp/shared.js";
import { scheduleText } from "../settings/DutyPage.js";
import { setDuty, useDuty } from "../duty/duty.js";
import { BotAvatar, BotGroupAvatar } from "./BotAvatar.js";
import { BotGroupPage } from "./BotGroupChat.js";
import { BotGroupDialog } from "./BotGroupDialog.js";
import { useSettings } from "../settings/useSettings.js";
import { PlaneBotJobs } from "../teamtasks/PlaneBotJobs.js";
import { usePlaneBotAttention } from "../teamtasks/planeBotAttention.js";
import { useLeadWorkStatus } from "../focus/leadAttention.js";
import type { LeadCanvasOpen } from "./LeadAppointment.js";
import { leadCanvasView } from "./lead-navigation.js";
import { onHostEvent, onHostReconnect } from "../host/events.js";
import { BotChatEmpty, BotWorkspaceChat } from "./BotWorkspaceChat.js";
import { botConversationView } from "./BotWorkspace.js";
import { Markdown } from "../lib/markdown.js";
import { IconClock, IconOpenWindow, IconPeople, IconPlus, IconRead, IconSearch, IconX } from "../chat/icons.js";
import "./BotsWorkbench.css";

const RESTORE_HOME = "恢复任务并打开主聊天";
const EMPTY_SIDEBAR: BotSidebarData = { previews: {}, workers: [] };
const STATUS_PRIORITY: Record<BotNavStatus, number> = { idle: 0, paused: 1, waiting: 2, queued: 3, working: 4, archivable: 5, review: 6, help: 7 };

const EFFORT_LABELS: Record<string, string> = {
  low: "低推理",
  medium: "中推理",
  high: "高推理",
  xhigh: "极高推理",
};

function isLongPurpose(purpose: string): boolean {
  const trimmed = purpose.trim();
  return trimmed.length > 90 || /\r?\n/.test(trimmed) || /(^|\n)\s*(#{1,6}\s|[-*]\s|\|)/.test(trimmed);
}

/** 从超长或含 Markdown 语法的职责说明里提取干净的 1-2 行纯文本摘要，避免 Hero 被原始 Markdown 撑爆。 */
function summarizePurpose(purpose: string, botName: string): string {
  const cleaned = purpose
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^\|?[-:\s|]+\|?$/.test(line))
    .map((line) => line
      .replace(/^#{1,6}\s+/, "")
      .replace(/^[-*+]\s+/, "")
      .replace(/^\d+\.\s+/, "")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/\*([^*]+)\*/g, "$1")
      .replace(/\|/g, " ")
      .replace(/\s+/g, " ")
      .trim())
    .filter((line) => line && line !== botName);
  const first = cleaned[0] ?? purpose.trim();
  const body = first.startsWith(`${botName} `) ? first.slice(botName.length + 1).trim() : first;
  return body || purpose.trim();
}

function botModelLabel(bot: StudioBot, profiles: readonly ModelProfile[]): string {
  const profile = profiles.find((item) => item.id === bot.profileId);
  return bot.model || profile?.label || "默认模型";
}

function botStatusInfo(bot: StudioBot, navStatus: BotNavStatus, chats: readonly Session[], requests: readonly BotRequest[]): {
  state: BotNavStatus | "disabled";
  label: string;
  pendingCount: number;
} {
  if (!bot.enabled) return { state: "disabled", label: "已停用", pendingCount: 0 };
  const pendingChats = chats.filter((chat) => chat.status === "awaiting-answer" || chat.status === "awaiting-approval" || chat.status === "awaiting-review").length;
  const waitingReqs = requests.filter((row) => row.status === "waiting").length;
  const pendingCount = pendingChats + waitingReqs;
  let status: BotNavStatus = navStatus;
  if (pendingCount > 0 && STATUS_PRIORITY.help > STATUS_PRIORITY[status]) status = "help";
  else if (requests.some((row) => row.status === "running" || row.status === "queued") && STATUS_PRIORITY.working > STATUS_PRIORITY[status]) status = "working";
  return { state: status, label: BOT_NAV_STATUS_LABELS[status], pendingCount };
}

export const botsView: ViewDef<"bots"> = {
  kind: "bots",
  render: (view, { link, state, data, online, setView }) => {
    const openChat = (taskId: string, sessionId?: string, botId?: string) => setView({ kind: "task", taskId, ...(sessionId ? { sessionId } : {}), back: { ...view, ...(botId ? { botId } : {}) }, ...(botId ? { botWorkspace: botId } : {}), nav: Date.now() });
    if (view.chat && view.botId) return <BotConversationStart key={`${view.botId}:${view.chat}:${view.nav ?? 0}`} link={link} botId={view.botId}
      tasks={state.tasks} workspaces={state.workspaces} mode={view.chat} initialText={view.initialText} online={online} onOpen={(bot, session) => setView(botConversationView(bot, session))} onOpenTask={openChat} />;
    return view.groupId ? <BotGroupPage link={link} id={view.groupId} onOpen={openChat} onBack={() => setView({ kind: "bots" })} />
      : <BotsWorkbench link={link} state={state} decisions={data.openDecisions} botId={view.botId} online={online} onCanvas={(topicId, taskId, attention) => setView(leadCanvasView(topicId, taskId, attention, view))}
        onPick={(botId) => setView({ kind: "bots", botId })} onNewChat={(botId) => setView({ kind: "bots", botId, chat: "new", nav: Date.now() })} onGroup={(groupId) => setView({ kind: "bots", groupId })} onOpen={openChat} />;
  },
};

function BotConversationStart({ link, botId, tasks, workspaces, mode, initialText, online, onOpen, onOpenTask }: {
  link: HostLink; botId: string; tasks: StateSnapshot["tasks"]; workspaces: StateSnapshot["workspaces"]; mode: "empty-home" | "new"; initialText?: string; online?: boolean;
  onOpen(bot: StudioBot, session: Session): void;
  onOpenTask(taskId: string): void;
}) {
  const bot = useBots(link).find((item) => item.id === botId);
  const archivedTaskId = tasks.find((task) => task.id === bot?.taskId && task.archivedAt)?.id;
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
  return <BotWorkspaceChat link={link} bot={bot} online={online} initialText={initialText} workspaces={workspaces} onOpenTask={onOpenTask} onOpen={(session) => onOpen(bot, session)} />;
}

function openSettings(page: "bots" | "duty") {
  window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_EVENT, { detail: page }));
}

function BotsWorkbench({ link, state, decisions, botId, online, onPick, onNewChat, onGroup, onOpen, onCanvas }: {
  link: HostLink; state: StateSnapshot; decisions: readonly DecisionRequest[]; botId?: string; online?: boolean;
  onPick(botId: string): void; onNewChat(botId: string): void; onGroup(groupId: string): void;
  onOpen(taskId: string, sessionId?: string, botId?: string): void; onCanvas: LeadCanvasOpen;
}) {
  const { sessions, tasks, topics, workspaces, profiles } = state;
  const bots = useBots(link);
  const groups = useBotGroups(link);
  const duty = useDuty();
  const teamTasksEnabled = useSettings(link)?.teamTasksEnabled === true;
  const planeJobs = usePlaneBotAttention(teamTasksEnabled && online !== false ? link : null);
  const leadWork = useLeadWorkStatus(link, state);
  const [sidebarData] = useLiveResource({
    initial: EMPTY_SIDEBAR,
    load: online !== false ? () => call(link, "GET /api/bots/sidebar") : null,
    reloadOn: (event) => event.type === "bots.changed" || event.type === "data.purged" || event.type === "task.upserted" || event.type === "session.upserted",
    reloadDelay: 250,
  }, [link, online]);
  const ticketsByTask = useMemo(() => botNavTickets(planeJobs), [planeJobs]);
  const navStatuses = botNavStatuses(tasks, sessions, sidebarData.workers, decisions, leadWork, planeJobs, ticketsByTask);
  const [requests, setRequests] = useState<BotRequest[]>([]);
  const [error, setError] = useState("");
  const [opening, setOpening] = useState(false);
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [revision, setRevision] = useState(0);
  const [search, setSearch] = useState("");
  const [charterOpen, setCharterOpen] = useState(false);
  const [charterSheetOpen, setCharterSheetOpen] = useState(false);
  const [reqFilter, setReqFilter] = useState<"all" | "active" | "completed">("all");
  const [togglingDutyId, setTogglingDutyId] = useState<string | null>(null);

  const bot = bots.find((item) => item.id === botId) ?? bots[0];
  const archivedTaskId = tasks.find((task) => task.id === bot?.taskId && task.archivedAt)?.id;
  const chatsForBot = (item: StudioBot) => item.taskId ? sessions.filter((s) => s.taskId === item.taskId && !s.parentId && s.kind === "main") : [];
  const chats = bot ? chatsForBot(bot) : [];
  const scheduled = duty?.items.filter((item) => item.action.kind === "bot" && item.action.botId === bot?.id) ?? [];
  const rows = requests.filter((row) => row.botId === bot?.id);
  const pending = chats.filter((chat) => chat.status === "awaiting-answer" || chat.status === "awaiting-approval" || chat.status === "awaiting-review");
  const directory = { link, tasks, topics, workspaces, profiles, bots, decisions, onCanvas, onTask: onOpen };

  const query = search.trim().toLowerCase();
  const filteredBots = query ? bots.filter((item) => item.name.toLowerCase().includes(query) || item.purpose.toLowerCase().includes(query)) : bots;
  const enabledCount = bots.filter((item) => item.enabled).length;
  const activeRows = rows.filter((row) => row.status !== "completed" && row.status !== "stopped");
  const completedRows = rows.filter((row) => row.status === "completed");
  const shownRows = reqFilter === "active" ? activeRows : reqFilter === "completed" ? completedRows : rows;

  useEffect(() => {
    setCharterOpen(false);
    setCharterSheetOpen(false);
    setReqFilter("all");
  }, [bot?.id]);

  useEffect(() => {
    if (!charterSheetOpen) return;
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") setCharterSheetOpen(false); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [charterSheetOpen]);

  useEffect(() => {
    let active = true;
    const load = () => { void call(link, "GET /api/bot-requests").then((rows) => { if (active) setRequests(rows); }).catch(() => {}); };
    load();
    const interval = setInterval(load, 2500);
    const offEvents = onHostEvent((event) => { if (event.type === "bot-lead.changed" || event.type === "bots.changed") load(); });
    const offReconnect = onHostReconnect(load);
    return () => { active = false; clearInterval(interval); offEvents(); offReconnect(); };
  }, [link.url, link.token, revision]);

  async function openHome() {
    if (!bot || opening) return;
    setOpening(true);
    setError("");
    try {
      if (archivedTaskId) await call(link, "POST /api/tasks/:id/unarchive", { id: archivedTaskId });
      const home = await call(link, "POST /api/bots/:id/home", { id: bot.id }, {});
      if (home.taskId) onOpen(home.taskId, home.id, bot.id);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setOpening(false); }
  }

  async function toggleDuty(id: string, enabled: boolean) {
    if (togglingDutyId) return;
    setTogglingDutyId(id);
    setError("");
    try { setDuty(await call(link, "PATCH /api/duty/items/:id", { id }, { enabled })); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setTogglingDutyId(null); }
  }

  const currentStatus = bot ? botStatusInfo(bot, navStatuses.get(bot.id) ?? "idle", chats, rows) : null;
  const purposeTrimmed = bot?.purpose.trim() ?? "";
  const longPurpose = bot ? isLongPurpose(purposeTrimmed) : false;
  const purposeSummary = bot ? (longPurpose ? summarizePurpose(purposeTrimmed, bot.name) : purposeTrimmed) : "";

  return <section className="bots-workbench" aria-label="Bots 工作台">
    <div className="bots-wb-sidebar">
      <div className="bots-wb-sidebar-head">
        <div>
          <h2>Bots</h2>
          <div className="bots-wb-sidebar-sub">{enabledCount}/{bots.length} 启用 · {groups.length} 群组</div>
        </div>
        <button className="btn-ghost small" type="button" onClick={() => openSettings("bots")}>管理 Bots</button>
      </div>

      {bots.length > 0 && <label className="bots-wb-search">
        <IconSearch />
        <input type="search" value={search} aria-label="筛选 Bot" placeholder="筛选 Bot 或职责…" onChange={(event) => setSearch(event.target.value)} />
      </label>}

      <aside className="bots-wb-roster-block" aria-label="Bot 列表">
        <div className="bots-wb-section-head"><span>我的 Bots ({filteredBots.length})</span></div>
        <div className="bots-roster">
          {filteredBots.map((item) => {
            const itemChats = chatsForBot(item);
            const itemReqs = requests.filter((row) => row.botId === item.id);
            const info = botStatusInfo(item, navStatuses.get(item.id) ?? "idle", itemChats, itemReqs);
            return <button key={item.id} className="wb-nav-link bots-roster-item" aria-pressed={item.id === bot?.id}
              aria-label={item.enabled ? item.name : `${item.name} 已停用`} type="button"
              onClick={() => { onPick(item.id); setError(""); }}>
              <span className="bots-roster-avatar">
                <BotAvatar name={item.name} avatar={item.avatar} size={30} />
                <span className="bots-status-dot" data-state={info.state} aria-hidden="true" />
              </span>
              <span className="bots-roster-copy" aria-hidden="true">
                <span className="bots-roster-name">{item.name}</span>
                <span className="bots-roster-sub">{item.enabled ? botModelLabel(item, profiles) : "已停用"}</span>
              </span>
              {info.pendingCount > 0 && <span className="bots-roster-badge" aria-hidden="true">{info.pendingCount}</span>}
              {info.pendingCount === 0 && (info.state === "help" || info.state === "review" || info.state === "archivable") && <span className="bots-roster-status-tag" data-state={info.state} aria-hidden="true">{info.label}</span>}
              {info.pendingCount === 0 && info.state === "working" && <span className="bots-roster-pulse" aria-hidden="true" />}
            </button>;
          })}
          {!bots.length && <p className="settings-hint">还没有 Bot。可通过侧栏的加号创建。</p>}
          {bots.length > 0 && !filteredBots.length && <p className="settings-hint">没有匹配的 Bot。</p>}
        </div>
      </aside>

      <div className="bots-wb-divider" aria-hidden="true" />

      <section className="bots-wb-groups" aria-label="Bot 群组">
        <div className="bots-wb-section-head">
          <span>协作群组 ({groups.length})</span>
          <button type="button" className="btn-ghost small" onClick={() => setCreatingGroup(true)}>新建群组</button>
        </div>
        <div className="bots-roster">
          {groups.map((group) => {
            const members = groupMembers(group, bots);
            return <button type="button" className="wb-nav-link bots-wb-group-item" key={group.id} onClick={() => onGroup(group.id)}>
              <BotGroupAvatar members={members} size={22} />
              <span className="bots-roster-copy">
                <span className="bots-roster-name">{group.name}</span>
                <span className="bots-roster-sub">{members.length} 成员</span>
              </span>
            </button>;
          })}
          {!groups.length && <p className="settings-hint" style={{ paddingInline: 6 }}>暂无群组。</p>}
        </div>
      </section>
    </div>

    <div className="bots-workbench-detail">
      {bot && <>
        <header className="bots-wb-hero">
          <div className="bots-wb-hero-id">
            <BotAvatar name={bot.name} avatar={bot.avatar} size={48} />
            <div className="bots-wb-hero-copy">
              <div className="bots-wb-hero-title">
                <h3>{bot.name}</h3>
                {currentStatus && <span className="bots-wb-pill" data-state={currentStatus.state}>{currentStatus.label}</span>}
              </div>

              {purposeSummary && <div className="bots-wb-purpose-row">
                <p className={`bots-wb-purpose${longPurpose ? " clamped" : ""}`}>{purposeSummary}</p>
                {longPurpose && <div className="bots-purpose-actions">
                  <button type="button" className="bots-purpose-trigger" aria-expanded={charterOpen} onClick={() => setCharterOpen((open) => !open)}>
                    <IconRead />{charterOpen ? "收起完整职责" : `展开完整职责（${purposeTrimmed.length} 字）`}
                  </button>
                  <button type="button" className="bots-purpose-trigger" onClick={() => setCharterSheetOpen(true)}>侧栏阅读</button>
                </div>}
              </div>}

              <div className="bots-wb-meta">
                <span className="bots-wb-pill">{botModelLabel(bot, profiles)}</span>
                {bot.effort && <span className="bots-wb-pill">{EFFORT_LABELS[bot.effort] ?? bot.effort}</span>}
                {bot.fast && <span className="bots-wb-pill" data-tone="accent">Fast</span>}
              </div>
            </div>
          </div>

          <div className="bots-wb-hero-actions">
            <button type="button" className="btn-ghost" disabled={!bot.enabled || online === false} onClick={() => onNewChat(bot.id)}><IconPlus />新聊天</button>
            <button type="button" className="btn-primary" disabled={!bot.enabled || opening || online === false} onClick={() => void openHome()}>{archivedTaskId ? RESTORE_HOME : "打开主聊天"}</button>
          </div>
        </header>

        {longPurpose && charterOpen && <section className="bots-purpose-doc" aria-label="完整职责说明">
          <div className="bots-purpose-doc-head">
            <div className="bots-purpose-doc-title"><IconRead /><span>{bot.name} · 完整职责说明</span><span className="bots-bento-count">{purposeTrimmed.length} 字</span></div>
            <div className="settings-row">
              <button type="button" className="btn-ghost small" onClick={() => setCharterSheetOpen(true)}>全高侧栏阅读</button>
              <button type="button" className="btn-ghost small" onClick={() => setCharterOpen(false)}>收起</button>
            </div>
          </div>
          <div className="bots-purpose-doc-body"><Markdown source={bot.purpose} /></div>
        </section>}

        {archivedTaskId && <p className="side-note">{bot.name}的聊天任务已归档。</p>}
        {error && <p className="form-error" role="alert">{error}</p>}

        {!!pending.length && <section className="bots-wb-attention" aria-label="待你处理">
          <div className="bots-wb-attention-head"><strong>待你处理（{pending.length}）</strong></div>
          <div className="bots-wb-attention-list">
            {pending.map((chat) => <button key={chat.id} className="btn-primary small" type="button" onClick={() => onOpen(chat.taskId!, chat.id, bot.id)}>{botChatName(chat, bot.homeSessionId)} ↗</button>)}
          </div>
        </section>}

        {teamTasksEnabled && <PlaneBotJobs key={bot.id} link={link} botId={bot.id} onOpen={onOpen} />}

        <div className="bots-wb-bento-row">
          <section className="bots-bento-card" aria-label="聊天记录">
            <div className="bots-bento-head">
              <div className="bots-bento-title"><IconPeople /><span>聊天记录</span><span className="bots-bento-count">{chats.length}</span></div>
              <button type="button" className="btn-ghost small" disabled={!bot.enabled || online === false} onClick={() => onNewChat(bot.id)}>新建</button>
            </div>
            {chats.length === 0 ? <div className="bots-empty-box">还没有聊天。点右上角「打开主聊天」即可开始。</div>
              : <div className="bots-chat-list">
                {[...chats].reverse().map((chat) => {
                  const isHome = chat.id === bot.homeSessionId;
                  const running = inTurn(chat.status);
                  return <button key={chat.id} className="bots-chat-row" type="button" onClick={() => onOpen(chat.taskId!, chat.id, bot.id)}>
                    <span className="bots-chat-row-left">
                      <span className="bots-chat-kind" data-kind={isHome ? "home" : "topic"}>{isHome ? "主" : "话"}</span>
                      <span className="bots-chat-title">{botChatName(chat, bot.homeSessionId)}</span>
                    </span>
                    <span className="bots-chat-row-right">
                      {chat.archivedAt ? <span className="bots-wb-pill">已归档</span> : running ? <span className="bots-wb-pill" data-tone="running">运行中</span> : null}
                      <IconOpenWindow />
                    </span>
                  </button>;
                })}
              </div>}
          </section>

          <section className="bots-bento-card" aria-label="值守">
            <div className="bots-bento-head">
              <div className="bots-bento-title"><IconClock /><span>值守</span><span className="bots-bento-count">{scheduled.length}</span></div>
              <button className="btn-ghost small" type="button" onClick={() => openSettings("duty")}>管理值守</button>
            </div>
            {scheduled.length ? <div className="bots-duty-list">
              {scheduled.map((item) => <div key={item.id} className="bots-duty-row">
                <div className="bots-duty-copy">
                  <div className="bots-duty-title">{item.title}</div>
                  <div className="bots-duty-sub">{scheduleText(item.schedule)}{item.enabled ? "" : " · 已停用"}</div>
                </div>
                <input type="checkbox" className="bot-setting-switch" role="switch" checked={item.enabled}
                  disabled={online === false || togglingDutyId === item.id}
                  aria-label={`开启「${item.title}」`}
                  onChange={(event) => void toggleDuty(item.id, event.target.checked)} />
              </div>)}
            </div> : <div className="bots-empty-box">暂无值守。可在「管理值守」中选择「运行 Bot」。</div>}
          </section>
        </div>

        {!!rows.length && <section className="bots-bento-card" aria-label="请求记录">
          <div className="bots-bento-head">
            <div className="bots-bento-title"><span>请求记录</span><span className="bots-bento-count">{rows.length}</span></div>
            <div className="bots-req-filters" role="group" aria-label="筛选请求记录">
              <button type="button" aria-pressed={reqFilter === "all"} onClick={() => setReqFilter("all")}>全部 ({rows.length})</button>
              <button type="button" aria-pressed={reqFilter === "active"} onClick={() => setReqFilter("active")}>待处理 ({activeRows.length})</button>
              <button type="button" aria-pressed={reqFilter === "completed"} onClick={() => setReqFilter("completed")}>已完成 ({completedRows.length})</button>
            </div>
          </div>
          {shownRows.length ? <BotRequestList rows={shownRows} bots={bots} onOpen={onOpen} leadDirectory={directory} onChanged={() => setRevision((n) => n + 1)} />
            : <div className="bots-empty-box">当前筛选下没有请求记录。</div>}
        </section>}
      </>}
    </div>

    {bot && longPurpose && charterSheetOpen && <div className="bots-charter-backdrop" role="dialog" aria-modal="true" aria-label={`${bot.name} 完整职责说明`}
      onClick={(event) => { if (event.target === event.currentTarget) setCharterSheetOpen(false); }}>
      <div className="bots-charter-sheet">
        <div className="bots-charter-sheet-head">
          <div className="bot-identity">
            <BotAvatar name={bot.name} avatar={bot.avatar} size={32} />
            <div>
              <strong>{bot.name} · 完整职责说明</strong>
              <div className="settings-hint">{purposeTrimmed.length} 字</div>
            </div>
          </div>
          <button type="button" className="btn-ghost small" aria-label="关闭职责说明" onClick={() => setCharterSheetOpen(false)}><IconX /></button>
        </div>
        <div className="bots-charter-sheet-body"><Markdown source={bot.purpose} /></div>
      </div>
    </div>}

    {creatingGroup && <BotGroupDialog link={link} bots={bots} onClose={() => setCreatingGroup(false)} onSaved={(group) => { setCreatingGroup(false); onGroup(group.id); }} />}
  </section>;
}
