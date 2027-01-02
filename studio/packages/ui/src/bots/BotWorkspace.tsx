import { PracticeArchive } from "./PracticeArchive.js";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { inTurn, isCommon, ownsBotWork, type BotRequest, type BotSidebarData, type Session, type StudioBot } from "@amo-studio/protocol";
import { ProfileSkills } from "./BotSkills.js";
import { IconAgent, IconChevronDown, IconClock, IconCopy, IconPause, IconPlan, IconPlus, IconSearch, IconSparkle } from "../chat/icons.js";
import { useDuty } from "../duty/duty.js";
import { call, copyText } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { HISTORY_PAGE_SIZE, useReviewItems, useSessionItems } from "../host/useSessionItems.js";
import { openReview } from "../gitreview/open.js";
import { ActionMenu } from "../lib/ActionMenu.js";
import { needsPerson, relativeTime } from "../lib/status.js";
import { showToast } from "../lib/toast.js";
import { scheduleText } from "../settings/DutyPage.js";
import { useSettings } from "../settings/useSettings.js";
import { useAutomationAccess } from "./automationAccess.js";
import { useStationRequests } from "./stationData.js";
import { openStation, openWorkAccess } from "./botSurface.js";
import { Activity, Orbit, BookOpen, Users, ArrowUpRight, History, Files, Pin, PinOff, ArchiveRestore } from "lucide-react";
import type { View, ViewContext } from "../shell/views.js";
import { ArchiveIcon } from "../task/Archived.js";
import { BotJobSummary, usePlaneJobs } from "../teamtasks/PlaneBotJobs.js";
import { BotAvatar } from "./BotAvatar.js";
import { BotChatActions } from "./BotChatHeader.js";
import { ChatTimingButton, chatTiming } from "./ChatRetention.js";
import { BotShare } from "./BotShare.js";
import { BotChangesView, useBotReviewSeen, useGitWorkspaces } from "./BotChangesView.js";
import { buildBotReviewSummary, markBotReviewSeen } from "./botReviewChanges.js";
import { CollaborationHistory } from "./CollaborationHistory.js";
import { BotWorkList, BotWorkReport, useBotWork, workStatus } from "./BotWork.js";
import { BotWorkspaceFiles } from "./BotWorkspaceFiles.js";
import { BotItemList, useBotItems } from "./BotItems.js";
import { BotLessonSection } from "./BotLessons.js";
import { BotSuggestionSection } from "./BotSuggestions.js";
import { botChatKind, botChatName, useBots } from "./roster.js";
import { leadCanvasView } from "./lead-navigation.js";
import { WorkThread } from "./WorkThread.js";
import "./BotWorkspace.css";

type Panel = "home" | "chats" | "memory" | "changes";
const TABS: readonly { id: Panel; label: string }[] = [
  { id: "chats", label: "聊天" }, { id: "home", label: "工作" }, { id: "memory", label: "档案" },
];


function PanelIcon({ name }: { name: Panel | "settings" | "panel" | "share" | "git" }) {
  const paths = {
    memory: "M8 4Q5 2 1.5 3v10Q5 12 8 14Q11 12 14.5 13V3Q11 2 8 4v10",
    home: "M2.5 7 8 2.5 13.5 7v6.5H9.8V9H6.2v4.5H2.5z",
    chats: "M2.5 3.5h9v6h-6l-3 2zm10.5 2v5.8h-2v2l-3-2",
    changes: "M4 2.5h5.5L13 6v7.5H4zM9.5 2.5V6H13M6.5 9.5h3M8 8v3",
    git: "M4.5 5.5v5M11.5 5.5c0 3-7 2-7 5M3 4a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0 -3 0M10 4a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0 -3 0M3 12a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0 -3 0",
    settings: "M6.5 2.3h3l.4 1.6 1 .6 1.6-.5 1.5 2.6-1.2 1.1v1.1l1.2 1.1-1.5 2.6-1.6-.5-1 .6-.4 1.6h-3l-.4-1.6-1-.6-1.6.5L2 9.9l1.2-1.1V7.7L2 6.6 3.5 4l1.6.5 1-.6zM8 6.4A1.85 1.85 0 1 1 8 10.1 1.85 1.85 0 0 1 8 6.4z",
    panel: "M2 3h12v10H2zm8 0v10m0-6H2",
    share: "M5.2 7.3 10 4.7M5.2 8.7l4.8 2.6M5.2 8a1.7 1.7 0 1 1-3.4 0 1.7 1.7 0 0 1 3.4 0zm8-4.2a1.7 1.7 0 1 1-3.4 0 1.7 1.7 0 0 1 3.4 0zm0 8.4a1.7 1.7 0 1 1-3.4 0 1.7 1.7 0 0 1 3.4 0z",
  };
  return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}

export function botConversationView(bot: StudioBot, session: Session, deliveryId?: string): View {
  return session.taskId ? { kind: "task", taskId: session.taskId, sessionId: session.id, botWorkspace: bot.id, back: { kind: "bots", botId: bot.id }, nav: Date.now(), ...(deliveryId ? { deliveryId } : {}) }
    : { kind: "bots", botId: bot.id, chat: "empty-home" };
}

export function BotWorkspace({ bot, context, selectedSession, children }: {
  bot: StudioBot; context: ViewContext; selectedSession?: string; children: ReactNode;
}) {
  const { link, state, online, teamTasksEnabled, setView } = context;
  const [tab, setTab] = useState<Panel>("chats");
  const [expanded, expand] = useState(true);
  const [sharing, setSharing] = useState(false);
  const [workFocus, setWorkFocus] = useState<{ taskId: string } | { mode: "find" }>();
  const bots = useBots(link);
  const [workspaceEl, setWorkspaceEl] = useState<HTMLDivElement | null>(null);
  const [conversationEl, setConversationEl] = useState<HTMLDivElement | null>(null);
  const heading = useRef<HTMLButtonElement>(null);
  const collapsed = useRef<HTMLButtonElement>(null);
  const id = useId();
  const duty = useDuty();
  const access = useAutomationAccess(link);
  const { tasks, workspaces, profiles, sessions } = state;
  const chats = sessions.filter((session) => session.taskId === bot.taskId && !!bot.taskId && session.kind === "main" && !session.parentId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const home = chats.find((session) => bot.homeSessionId === session.id);
  const activeSession = (selectedSession ? chats.find((session) => session.id === selectedSession) : null) ?? home ?? null;
  // The rail only needs file changes. Fetch the full turn numbering on explicit review.
  const { items: recent, earlier, ready } = useSessionItems(link, activeSession?.id ?? null, tab === "changes" ? undefined : HISTORY_PAGE_SIZE, true);
  const settings = useSettings(link);
  const activeSessionItems = useReviewItems(link, earlier ? activeSession?.id ?? null : null, recent);
  const lastSeenTurn = useBotReviewSeen(activeSession?.id);
  const reviewSummary = useMemo(
    () =>
      buildBotReviewSummary(activeSessionItems, workspaces, {
        sessionWorkspaceId: activeSession?.workspaceId,
        botWorkspaceId: bot.workspaceId,
        lastReviewedTurnId: lastSeenTurn,
      }),
    [activeSessionItems, workspaces, activeSession?.workspaceId, bot.workspaceId, lastSeenTurn],
  );
  const gitWorkspaces = useGitWorkspaces(link, reviewSummary.candidateWorkspaces);
  const canQuickGit = !!activeSession && (!!activeSession.cwd || gitWorkspaces.length > 0);
  function openChangesPanel() {
    setTab("changes");
    expand(true);
  }
  function handleRailGit() {
    if (!activeSession) return;
    if (activeSession.cwd && activeSession.workspaceId) {
      if (reviewSummary.latestTurn) markBotReviewSeen(activeSession.id, reviewSummary.latestTurn.turnItemId);
      openReview({ workspaceId: activeSession.workspaceId, sessionId: activeSession.id, worktreeSessionId: activeSession.id });
      return;
    }
    if (gitWorkspaces.length === 1) {
      if (reviewSummary.latestTurn) markBotReviewSeen(activeSession.id, reviewSummary.latestTurn.turnItemId);
      openReview({ workspaceId: gitWorkspaces[0]!.id, sessionId: activeSession.id });
      return;
    }
    openChangesPanel();
  }
  const workspace = bot.workspaceId ? workspaces.find((item) => item.id === bot.workspaceId) : workspaces.find(isCommon);
  const schedules = duty?.items.filter((item) => item.action.kind === "bot" && item.action.botId === bot.id) ?? [];
  const patrols = schedules.filter(entry => entry.action.kind === "bot" && entry.action.job !== "memory" && entry.enabled);
  const inspection = patrols[0];
  const memory = schedules.find((entry) => entry.action.kind === "bot" && entry.action.job === "memory");
  const pending = chats.filter((chat) => !chat.archivedAt && needsPerson(chat.status));
  const [requests] = useStationRequests(link, bot);
  const jobs = usePlaneJobs(link, bot.id, teamTasksEnabled && expanded && tab === "home");
  const [items, reloadItems] = useBotItems(link, bot.id);
  const work = useBotWork(link, bot.id, online !== false);
  // At this width the sidebar floats over the chat. Collapse it once on arrival or
  // when entering the narrow layout, while still allowing the person to reopen it.
  const receipt=work.board?.cards.find(c=>c.checkout && c.sourceSessionId===activeSession?.id)?.taskId;
  useEffect(()=>{
    if (!workspaceEl || !receipt) return;
    let narrow=false;
    const observer=new ResizeObserver(([entry])=>{
      if (!entry || !entry.contentRect.width) return;
      const overlay=entry.contentRect.width<=500;
      if (overlay && !narrow && !workspaceEl.querySelector(".bot-workspace-panel:focus-within")) expand(false);
      narrow=overlay;
    });
    observer.observe(workspaceEl);
    return ()=>observer.disconnect();
  },[workspaceEl,receipt]);
  const activity = workStatus(work.board);
  const listOpen = tab === "chats" || tab === "home" || !!activeSession && activeSession !== home;
  const [sidebar, setSidebar] = useLiveResource<BotSidebarData>({
    initial: { previews: {}, workers: [] },
    load: listOpen ? () => call(link, "GET /api/bots/sidebar", {}, undefined, { botId: bot.id }) : null,
    reloadOn: (event) => event.type === "bots.changed" || event.type === "task.upserted" || event.type === "data.purged" ||
      (event.type === "session.upserted" && !!bot.taskId && event.session.taskId === bot.taskId),
    reloadDelay: 180,
  }, [link.url, link.token, bot.id, listOpen]);
  const [, setMinute] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setMinute(minute => minute + 1), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const now = Date.now();
  const [savingKeep, setSavingKeep] = useState(false);
  const [changingArchive, setChangingArchive] = useState(false);
  const actionsDisabled = savingKeep || changingArchive || online === false || tasks.some(task => task.id === bot.taskId && !!task.archivedAt);
  async function changeArchive(chat: Session) {
    if (actionsDisabled || chat.id === bot.homeSessionId) return;
    setChangingArchive(true);
    const route = chat.archivedAt ? "POST /api/sessions/:id/unarchive" : "POST /api/sessions/:id/archive";
    try { await call(link, route, { id: chat.id }); }
    catch (error) { toastError(error); }
    finally { setChangingArchive(false); }
  }
  const archiveChat = activeSession && !activeSession.archivedAt && botChatKind(activeSession, bot.homeSessionId) === "临时聊天" ? {
    sessionId: activeSession.id, disabled: actionsDisabled, run: () => void changeArchive(activeSession),
  } : undefined;
  async function changeKeep(chat: Session, keep: boolean) {
    if (actionsDisabled) return;
    setSavingKeep(true);
    try {
      const policy = await call(link, "PUT /api/bots/:id/chats/:sessionId/keep", { id: bot.id, sessionId: chat.id }, { keep });
      setSidebar(previous => ({ ...previous, chatRetention: { ...previous.chatRetention, [chat.id]: policy } }));
      showToast({ key: "chat-retention-" + chat.id, text: keep ? "已设为长期保留，不会自动归档或删除" : "已取消长期保留，从现在起重新计时" });
    } catch (error) { toastError(error); }
    finally { setSavingKeep(false); }
  }
  const timing = activeSession && activeSession !== home && chatTiming(sidebar.chatRetention?.[activeSession.id], !!activeSession.archivedAt, now);
  const retention = activeSession && timing ? {
    sessionId: activeSession.id,
    control: <ChatTimingButton key={activeSession.id} type="button" className="bar-btn bot-chat-deadline" data-retention={timing.tone}
      chat={activeSession} timing={timing} disabled={actionsDisabled} aria-pressed={timing.kept}
      aria-label={`${timing.detail}，${timing.kept ? "取消" : "设为"}长期保留`} onClick={() => void changeKeep(activeSession, !timing.kept)}>
      {timing.kept && <Pin size={13} aria-hidden="true" />}
      {timing.detail}
    </ChatTimingButton>,
  } : undefined;
  const openSession = (session: Session) => setView(botConversationView(bot, session));
  function openDelivery(resultId: string, sessionId?: string) {
    const chat = sessionId ? chats.find(s => s.id === sessionId) : home;
    if (!chat || !tasks.some(t => t.id === chat.taskId && !t.archivedAt)) return false;
    setView(botConversationView(bot, chat, resultId));
    return true;
  }
  const openTask = (taskId: string, sessionId?: string) => {
    const chat = chats.find((session) => session.id === sessionId && session.taskId === taskId);
    if (chat) { openSession(chat); return; }
    setView({ kind: "task", taskId, sessionId, back: { kind: "bots", botId: bot.id }, nav: Date.now() });
  };
  function newChat(initialText?: string) {
    setView({ kind: "bots", botId: bot.id, chat: "new", initialText, nav: Date.now() });
  }
  function openList() {
    setWorkFocus(undefined);
    setTab("chats");
    expand(true);
    requestAnimationFrame(() => workspaceEl?.querySelector<HTMLInputElement>(".bot-workspace-chat-tools input")?.focus());
  }
  async function adoptSuggestion(text: string) {
    try {
      const session = await call(link, "POST /api/bots/:id/chat", { id: bot.id }, { id: crypto.randomUUID(), text });
      openSession(session);
    } catch (error) {
      toastError(error);
      newChat(text);
    }
  }
  function openHome() {
    if (home) { openSession(home); return; }
    setView({ kind: "bots", botId: bot.id, chat: "empty-home" });
  }
  const clearHome = home && activeSession === home && bot.enabled && online !== false && !home.archivedAt && !tasks.some(t => t.id === bot.taskId && t.archivedAt) ? {
    confirm: settings?.confirmBotHomeReset !== false,
    blocked: inTurn(home.status) || home.goal?.status === "active" || recent.some(i => i.type === "user" && (i.delivery === "held" || i.delivery === "waiting"))
      ? "主聊天还有待处理的消息或目标，完成后再清理"
      : !ready ? "正在读取主聊天" : !earlier && !recent.length ? "主聊天已经是空的" : "",
    async run() {
      const fresh = await call(link, "POST /api/bots/:id/home", { id: bot.id }, { reset: true, expectedHomeSessionId: home.id });
      openSession(fresh);
    },
  } : undefined;

  function showWork(taskId: string) { setWorkFocus({ taskId }); setTab("home"); expand(true); }
  return <WorkThread.Provider value={{ cards: work.board?.cards ?? [], sessionId: activeSession?.id, botId: bot.id,
    report: () => <BotWorkReport bot={bot} link={link} sessionId={activeSession?.id} work={work} onOpen={openTask} onList={showWork} />,
    tasks, sessions, link, enabled: bot.enabled && online !== false, open: openTask, show: showWork,
    projects: work.board?.projects, topics: state.topics, workspaces, defaultProject: bot.workspaceId, reload: work.reload, start: mode => { setWorkFocus({ mode }); setTab("home"); expand(true); } }}>
  <div ref={setWorkspaceEl} className="bot-workspace" data-expanded={expanded} data-testid="bot-workspace">
    <div ref={setConversationEl} className="bot-workspace-conversation">
      <BotChatActions.Provider value={{ openList, openDelivery, clearHome, archiveChat, retention, newChat: bot.enabled && online !== false ? () => newChat() : undefined }}>{children}</BotChatActions.Provider>
    </div>
    {!expanded && <div className="bot-workspace-rail">
      <button type="button" ref={collapsed} className="bot-workspace-icon" aria-label="展开 Bot 侧栏" aria-expanded={false} title="展开 Bot 侧栏" onClick={() => { expand(true); requestAnimationFrame(() => heading.current?.focus()); }}><PanelIcon name="panel" /></button>
      {(reviewSummary.all.fileCount > 0 || canQuickGit) && (
        <button
          type="button"
          className="bot-workspace-icon bot-workspace-rail-btn"
          aria-label="机器人改动"
          title={reviewSummary.latest.fileCount > 0 ? `机器人改动（最近一轮 ${reviewSummary.latest.fileCount} 个文件）` : "查看机器人改动"}
          onClick={openChangesPanel}
          data-testid="bot-rail-changes"
        >
          <PanelIcon name="changes" />
          {reviewSummary.latest.fileCount > 0 && <span className="bot-workspace-rail-badge">{reviewSummary.latest.fileCount > 99 ? "99+" : reviewSummary.latest.fileCount}</span>}
        </button>
      )}
      {canQuickGit && (
        <button
          type="button"
          className="bot-workspace-icon"
          aria-label="Git Review"
          title={gitWorkspaces.length === 1 ? `Git Review（${gitWorkspaces[0]!.name}）` : "Git Review"}
          onClick={handleRailGit}
          data-testid="bot-rail-git"
        >
          <PanelIcon name="git" />
        </button>
      )}
    </div>}
    {expanded && <aside className="bot-workspace-panel" id={id} aria-label={`${bot.name} 的 Bot 侧栏`}>
      <nav className="bot-workspace-tabs" aria-label="Bot 页面">
        {TABS.map(({ id, label }) => <button type="button" key={id} aria-current={tab === id ? "page" : undefined}
          data-testid={`bot-tab-${id}`}
          onClick={() => { setWorkFocus(undefined); setTab(id); }}><PanelIcon name={id} /><span>{label}</span></button>)}
        {(reviewSummary.all.fileCount > 0 || tab === "changes") && <button type="button" className="bot-workspace-icon"
          aria-label="机器人改动" title={`当前聊天改动 · ${reviewSummary.all.fileCount} 个文件`} data-testid="bot-tab-changes"
          aria-current={tab === "changes" ? "page" : undefined} onClick={openChangesPanel}>
          <PanelIcon name="changes"/>{reviewSummary.hasUnreviewed && <span className="bot-workspace-tab-dot" aria-hidden="true"/>}
        </button>}
        <button className="bot-workspace-icon" ref={heading} type="button" aria-label="收起 Bot 侧栏" aria-controls={id} aria-expanded onClick={() => { expand(false); requestAnimationFrame(() => collapsed.current?.focus()); }}><PanelIcon name="panel" /></button>
      </nav>
      <div className="bot-workspace-page" data-page={tab}>
        <div className="bot-bento-tile bot-person">
          <BotWorkspaceIdentity bot={bot} online={online} activity={activity || (chats.some(c => !c.archivedAt && c.status === "running") ? "正在回复" : "")} onSettings={() => openStation(bot.id, "设置")} onShare={() => setSharing(true)} link={link} />
          <div className="bot-permissions">
            <button type="button" onClick={() => openWorkAccess(bot.id)} title="工作范围与自主工作">{workspace?.name ?? "工作范围"} · {work.board?.projects.length ?? "—"} 个可见项目</button>
            {bot.preferences?.autonomousWork !== false && <button type="button" onClick={() => openWorkAccess(bot.id)}>自主工作已开</button>}
            {inspection && <button type="button" onClick={() => openStation(bot.id, "自动化")}>巡视{!access.patrol || bot.preferences?.autonomousWork === false ? "已暂停" : "已开"} · {patrols.length} 项</button>}
            {memory?.enabled && <button type="button" onClick={() => openStation(bot.id, "自动化")}>记忆整理{access.memory ? "已开" : "已暂停"}</button>}
            {teamTasksEnabled && bot.preferences?.allowPlaneIntake !== false && <button type="button" onClick={() => openStation(bot.id, "接收与接单")}>允许接单</button>}
          </div>
        </div>
        {tab === "home" && <div className="bot-workspace-home bot-bento-grid">
            <BotWorkList bot={bot} link={link} work={work} online={online} items={items ?? []} sessionId={activeSession?.id} onOpen={openTask} focus={workFocus}
              directory={{ link, bots, tasks, topics: state.topics, profiles, workspaces, decisions: context.data.openDecisions, onTask: openTask,
                onCanvas: (topicId, taskId, attention) => setView(leadCanvasView(topicId, taskId, attention, { kind: "bots", botId: bot.id })) }} />
            {teamTasksEnabled && <BotJobSummary source={jobs} workspaces={workspaces}
              onOpen={jobKey => openStation(bot.id, "团队工单", jobKey)} onSetup={() => openStation(bot.id, "接收与接单")} />}

            {!!(items?.length || pending.length) && (
              <section className="bot-bento-tile span-2 bot-workspace-activity" aria-label="Bot 事项">
                <BotItemList link={link} bot={bot} items={items ?? []} reload={reloadItems} work={work.board?.cards} onOpenTask={openTask} onOpenChat={(sessionId) => {
                  const chat = chats.find((session) => session.id === sessionId);
                  if (chat) openSession(chat);
                  else showToast({ text: "这个聊天已经不在了。", error: true });
                }} />
                {pending.map((chat) => <button key={chat.id} type="button" className="bot-workspace-line" onClick={() => openSession(chat)}>
                  <IconPlan /><span>{botChatName(chat, bot.homeSessionId)}</span><small>待你处理</small>
                </button>)}
              </section>
            )}

            <div className="bot-bento-tile station-shortcuts span-2">
              <button type="button" onClick={() => openStation(bot.id, "工作状态")}><Activity />执行记录</button>
              <button type="button" onClick={() => openStation(bot.id, "请求记录")}><History />请求记录</button>
            </div>
          </div>}
          {tab === "chats" && <div className="bot-workspace-home bot-bento-grid">
            <BotWorkspaceChats bot={bot} work={work} patrols={sidebar.patrols} retention={sidebar.chatRetention} chats={chats} previews={sidebar.chatPreviews} requests={requests} selected={selectedSession}
              changeArchive={changeArchive} actionsDisabled={actionsDisabled} changeKeep={changeKeep} now={now}
              newDisabled={!bot.enabled || online === false} onHome={openHome} onOpen={openSession} onNew={() => newChat()} />
            <div className="bot-bento-tile station-shortcuts span-2">
              <button type="button" onClick={() => openStation(bot.id, "组队")}><Users />群聊</button>
              <button type="button" onClick={() => openStation(bot.id, "协作交接")}><ArrowUpRight />分别发消息</button>
            </div>

            <div className="bot-bento-tile span-2">
              <BotSuggestionSection link={link} bot={bot} online={online} anchorContainer={conversationEl} fallbackContainer={workspaceEl} onAdopt={adoptSuggestion}>
                <button type="button" className="bot-workspace-line" disabled={!bot.enabled} onClick={() => newChat("介绍你能帮我做哪些事，以及开始前需要我提供什么。")}><IconSparkle /><span>了解它能帮你做什么</span></button>
                {workspace && !isCommon(workspace) && <button type="button" className="bot-workspace-line" disabled={!bot.enabled}
                  onClick={() => newChat(`请检查「${workspace.name}」最近的改动，列出需要我关注的问题。`)}><IconSearch /><span>检查「{workspace.name}」最近的改动</span></button>}
              </BotSuggestionSection>
            </div>
          </div>}
        {tab === "memory" && <div className="bot-workspace-memory">
          <section className="bot-bento-tile bot-dossier">
            <h3>职责</h3><p>{bot.purpose || "暂无职责说明"}</p>
            <button type="button" className="link-btn" onClick={() => openStation(bot.id, "职责与记忆")}>编辑职责与记忆</button>
          </section>
          <section className="bot-bento-tile bot-dossier">
            <h3>经验与技能</h3>
            <ProfileSkills key={bot.id} link={link} bot={bot}/>
            <div className="station-shortcuts">
              <button type="button" onClick={() => openStation(bot.id, "成长")}><Orbit />成长与技能</button>
              <button type="button" onClick={() => openStation(bot.id, "资料收集")}><BookOpen />资料收集</button>
            </div>
          </section>
          <BotLessonSection link={link} bot={bot} workspaces={workspaces} />
          <PracticeArchive key={bot.id} link={link} bot={bot} workspaces={workspaces}/>
          <CollaborationHistory bot={bot} work={work} tasks={tasks} open={openTask}/>
          <details className="bot-workspace-section"><summary><Files size={15}/>资料文件</summary>
            <BotWorkspaceFiles link={link} bot={bot} />
          </details>
          <button type="button" className="bot-workspace-line" onClick={() => openStation(bot.id, "自动化")}><IconClock/>自动化
            <small>{bot.preferences?.autonomousWork !== false && inspection?.enabled ? access.patrol ? "巡视 " + scheduleText(inspection.schedule) : "巡视已暂停" : "巡视未开启"}{memory?.enabled && (access.memory ? " · 记忆整理 " + scheduleText(memory.schedule) : " · 记忆整理已暂停")}</small></button>
        </div>}
        {tab === "changes" && <BotChangesView link={link} session={activeSession} summary={reviewSummary} workspaces={workspaces} variant="panel" />}
      </div>
    </aside>}
    {sharing && <BotShare key={bot.id} bot={bot} runtime={profiles.find(profile => profile.id === bot.profileId)?.runtime} jobs={schedules} onClose={() => setSharing(false)} />}
  </div>
  </WorkThread.Provider>;
}

function toastError(error: unknown) {
  showToast({ text: error instanceof Error ? error.message : String(error), error: true });
}

function BotWorkspaceIdentity({ bot, online, activity, onSettings, onShare, link }: {
  activity: string;
  bot: StudioBot; online?: boolean; onSettings(): void; onShare(): void; link: ViewContext["link"];
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [at, setAt] = useState<{ x: number; y: number }>();
  const [saving, setSaving] = useState(false);
  function close() {
    if (document.activeElement?.closest(".action-menu")) trigger.current?.focus({ preventScroll: true });
    setAt(undefined);
  }
  async function toggleBot() {
    setSaving(true);
    try { await call(link, "PATCH /api/bots/:id", { id: bot.id }, { enabled: !bot.enabled }); }
    catch (error) { toastError(error); }
    finally { setSaving(false); }
  }
  return <header className="bot-workspace-identity">
    <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={36} />
    <div>
      <h2>{bot.name}{!bot.enabled && <small>已暂停</small>}</h2>
      <p title={bot.purpose}>{bot.purpose}</p>
      <div className="bot-workspace-identity-status">
        <span className={`bot-bento-pill${bot.enabled && online !== false ? " is-online" : ""}`}>
          {bot.enabled && online !== false && <span className="bot-bento-pulse" aria-hidden="true" />}
          {!bot.enabled ? "已暂停" : online === false ? "离线" : activity || "空闲"}
        </span>
      </div>
    </div>

    <button type="button" className="bot-workspace-icon" title="机器人设置" aria-label="机器人设置" onClick={onSettings}><PanelIcon name="settings" /></button>
    <button type="button" className="bot-workspace-icon bot-workspace-more" ref={trigger} aria-label="Bot 更多操作" aria-haspopup="menu" aria-expanded={!!at} onClick={(event) => {
      const bounds = event.currentTarget.getBoundingClientRect();
      setAt(at ? undefined : { x: Math.max(4, bounds.right - 160), y: bounds.bottom + 4 });
    }}>⋯</button>
    {at && createPortal(<ActionMenu label="Bot 更多操作" at={at} onClose={close} focus groups={[
      [{ label: "打开工位", icon: <ArrowUpRight size={14}/>, run: () => openStation(bot.id) },
       { label: bot.enabled ? "暂停机器人" : "继续机器人", icon: bot.enabled ? <IconPause /> : <IconAgent />, disabled: saving || online === false, run: () => void toggleBot() },
        { label: "分享 Bot…", icon: <PanelIcon name="share" />, run: onShare }],
      [{ label: "复制资料目录", icon: <IconCopy />, disabled: online === false, title: "复制 Bot 的资料目录", run: () => {
        void call(link, "GET /api/bots/:id/files", { id: bot.id }).then(({ folder }) => copyText(folder))
          .then(() => showToast({ text: "已复制 Bot 资料目录路径" }), toastError);
      } }],
    ]} />, document.body)}
  </header>;
}

function BotWorkspaceChats({ bot, work, patrols, retention, chats, previews, requests, selected, changeArchive, actionsDisabled, newDisabled, onHome, onOpen, onNew, changeKeep, now }: {
  now: number; changeKeep(chat: Session, keep: boolean): Promise<void>;
  retention?: BotSidebarData["chatRetention"];
  work: ReturnType<typeof useBotWork>; patrols?: BotSidebarData["patrols"];
  bot: StudioBot; chats: readonly Session[]; previews?: Record<string, string>; requests: readonly BotRequest[];
  selected?: string; changeArchive(chat: Session): Promise<void>; actionsDisabled: boolean; newDisabled: boolean;
  onHome(): void; onOpen(session: Session): void; onNew(): void;
}) {
  const [query, setQuery] = useState("");
  const [menu, setMenu] = useState<{ id: string; trigger: HTMLButtonElement; x: number; y: number }>();
  const term = query.normalize("NFKC").trim().toLowerCase();
  const matches = (...words: string[]) => words.join(" ").normalize("NFKC").toLowerCase().includes(term);
  const home = chats.find((chat) => chat.id === bot.homeSessionId);
  const requestPreviews = new Map<string, string>();
  for (const request of requests) if (request.sessionId && !requestPreviews.has(request.sessionId)) requestPreviews.set(request.sessionId, request.result || request.text);
  const preview = (id: string) => previews?.[id] || requestPreviews.get(id) || "";
  function row(title: string, icon: ReactNode, click: () => void, active = false, stamp?: string, chatId?: string) {
    const chat = chatId ? chats.find(c => c.id === chatId) : title === "主聊天" ? home : undefined;
    const related = chat && work.board?.cards.filter(c => ownsBotWork(c) && c.sourceSessionId === chat.id);
    const reports = related?.filter(c => c.follow?.delivery && c.follow.state === "notified" && !c.follow.seen).length ?? 0;
    const running = related?.filter(c => c.activity === "running").length ?? 0;
    const policy = chatId ? retention?.[chatId] : undefined;
    const timing = chatTiming(policy, !!chat?.archivedAt, now);
    const reminder = timing?.showInList ? timing.label : "";
    const status = !chat ? "" : chat.archivedAt && chatId ? reminder || "已归档" : needsPerson(chat.status) ? "等你处理" :
      chat.status === "running" ? (patrols?.[chat.id] ? "自主巡视" : "正在回复") :
      reports ? `${reports} 条新汇报` : running ? `${running} 项工作中` : related?.length ? `${related.length} 项关联工作` :
      reminder || (chat.status === "error" || chat.status === "interrupted" ? "已中断" : "");
    return <ChatTimingButton key={chatId} chat={chat} timing={timing} heading={title} type="button" className="bot-workspace-chat-row" aria-current={active || undefined} onClick={() => { setMenu(undefined); click(); }}
      aria-haspopup={chatId ? "menu" : undefined} aria-expanded={chatId ? menu?.id === chatId : undefined}
      onContextMenu={chatId ? (event) => {
        event.preventDefault();
        const trigger = event.currentTarget;
        const bounds = trigger.getBoundingClientRect();
        setMenu({ id: chatId, trigger, x: event.clientX || bounds.left, y: event.clientY || bounds.bottom });
      } : undefined}
      onKeyDown={chatId ? (event) => {
        if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
        event.preventDefault();
        const trigger = event.currentTarget;
        const bounds = trigger.getBoundingClientRect();
        setMenu({ id: chatId, trigger, x: bounds.left, y: bounds.bottom });
      } : undefined}>
      {icon}<strong title={timing ? undefined : title}>{title}</strong>
      {status && <span className="employee-activity" data-live={chat?.status === "running"} data-retention={status === reminder ? timing?.tone : undefined}>{status}</span>}
      {stamp && !reminder && <time dateTime={stamp}>{relativeTime(stamp)}</time>}
    </ChatTimingButton>;
  }
  function closeMenu() {
    if (document.activeElement?.closest(".action-menu")) menu?.trigger.focus({ preventScroll: true });
    setMenu(undefined);
  }
  function chatRow(chat: Session) {
    const title = botChatName(chat, bot.homeSessionId);
    const action = chat.archivedAt ? "恢复" : "归档";
    return <div className="bot-chat-entry" key={chat.id}>
      {row(title, retention?.[chat.id]?.kept ? <Pin size={14} /> : <PanelIcon name="chats" />, () => onOpen(chat), selected === chat.id, chat.updatedAt, chat.id)}
      <button type="button" className="bot-chat-archive" disabled={actionsDisabled}
        aria-label={action + "聊天 · " + title} title={action + "聊天"} onClick={() => void changeArchive(chat)}>
        {chat.archivedAt ? <ArchiveRestore size={13} /> : <ArchiveIcon />}{action}
      </button>
    </div>;
  }
  const showHome = matches("主聊天", bot.name, bot.purpose, home ? preview(home.id) : "");
  const chatRows = chats.filter((chat) => chat.id !== bot.homeSessionId && matches(botChatName(chat, bot.homeSessionId), preview(chat.id)));
  const archived = chatRows.filter((chat) => chat.archivedAt);
  const menuChat = menu && chatRows.find((chat) => chat.id === menu.id);
  const menuPolicy = menuChat && retention?.[menuChat.id];
  return <section className="bot-workspace-chats bot-bento-grid" aria-label="Bot 聊天列表">
    <div className="bot-bento-tile span-2">
      <div className="bot-workspace-chat-tools">
        <label className="bot-search-box"><IconSearch /><input type="search" aria-label="搜索聊天" placeholder="搜索聊天" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
        <button className="btn-primary small" type="button" disabled={newDisabled} onClick={onNew} title="闲置 7 天自动归档，右键聊天可设为长期保留"><IconPlus />新建临时聊天</button>
      </div>
      {showHome && row("主聊天", <PanelIcon name="home" />, onHome, !!home && selected === home.id, home?.updatedAt)}
    </div>
    {(chatRows.length > 0 || !showHome) && <div className="bot-bento-tile span-2">
      <div className="bot-workspace-chat-rows">
        {chatRows.filter((chat) => !chat.archivedAt).map(chatRow)}
        {!showHome && !chatRows.length && <p className="settings-hint">没有匹配的聊天。</p>}
      </div>
      {!!archived.length && <details className="bot-workspace-section" open={term ? true : undefined}>
        <summary><IconChevronDown />已归档 <span>{archived.length}</span></summary>
        <div className="bot-workspace-chat-rows">{archived.map(chatRow)}</div>
      </details>}
    </div>}
    {menu && menuChat && createPortal(<ActionMenu label="聊天操作" at={menu} trigger={menu.trigger} onClose={closeMenu} focus groups={[[{
      label: menuChat.archivedAt ? "恢复" : "归档", icon: <ArchiveIcon />, disabled: actionsDisabled,
      run: () => void changeArchive(menuChat),
    }, menuPolicy && {
      label: menuPolicy.kept ? "取消长期保留" : "长期保留", icon: menuPolicy.kept ? <PinOff size={14} /> : <Pin size={14} />,
      disabled: actionsDisabled, run: () => void changeKeep(menuChat, !menuPolicy.kept),
    }]]} />, document.body)}
  </section>;
}
