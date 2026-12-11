import { useEffect, useState, useRef } from "react";
import { useSessionNotifications } from "./lib/sessionNotify.js";
import { OPEN_SETTINGS_EVENT } from "./mcp/shared.js";
import { OPEN_GORILLA_SETTINGS, type GorillaSettingsTarget } from "./platforms/gorilla/navigation.js";
import type { Scope } from "./board/Board.js";
import { ScopeNav } from "./board/ScopeNav.js";
import { canvasTopicFor } from "./canvas/topic.js";
import { canvasBridgeView, leadCanvasView } from "./bots/lead-navigation.js";
import { BotWorkspace } from "./bots/BotWorkspace.js";
import { BotLeadTopicsDialog } from "./bots/LeadConversation.js";
import { useBots } from "./bots/roster.js";
import { useHostState } from "./host/useHostState.js";
import { QuickStart } from "./newtask/QuickStart.js";
import { BellGlyph, NeedsGlyph, RecentGlyph, ShortcutMenu, ThemeShortcut, pendingItems, recentSessions } from "./shell/WorkbenchShortcuts.js";
import { usePlaneBotAttention } from "./teamtasks/planeBotAttention.js";
import { useUnreadMail } from "./collab/useInbox.js";
import { useOpenDecisions } from "./collab/DecisionPanel.js";
import { decisionNeedsPerson } from "./focus/managedAttention.js";
import { useChecklist } from "./collab/ChecklistPanel.js";
import { usePendingProposals } from "./planning/ProposalsPanel.js";
import { useTodos } from "./planning/TodoTab.js";
import { SettingsDialog, type SettingsPage } from "./settings/SettingsDialog.js";
import { useSettings } from "./settings/useSettings.js";
import { DevUiBar } from "./settings/DevUi.js";
import { setModelPickerSettings } from "./lib/recents.js";
import { BrandMark, TopBar, useFocusToggle, ViewBar, type TaskBarMeta } from "./shell/TopBar.js";
import { TopicProjects } from "./shell/TopicProjects.js";
import { backTo, withOrigin, type View, type ViewContext, type ViewDef } from "./shell/views.js";
import { isCommon } from "@amo-studio/protocol";
import { useGitBranch } from "./task/TaskHead.js";
import { readPlace, savePlace } from "./shell/lastPlace.js";
import { SearchBox } from "./shell/SearchBox.js";
import type { SearchHit } from "./shell/search.js";
import { VIEWS } from "./features.js";
import { experimentalOn, featureOn, FeaturesProvider } from "./lib/features.js";
import { openMarks, useMarksShortcut } from "./marks/open.js";
import { navHistory, useNavHistory } from "./shell/navHistory.js";
import type { MarksTarget } from "./marks/logic.js";
import { openReview } from "./gitreview/open.js";
import { openViewer } from "./viewer/open.js";
import { readIds } from "./lib/storedIds.js";
import { remoteProjectPath } from "./remote/reviewer.js";
import { ALSO_MINE_KEY } from "./focus/pins.js";
import { onHostEvent } from "./host/events.js";
import { setDutyOpener, useDuty, useDutyWatch } from "./duty/duty.js";
import { DutyDialog } from "./duty/DutyDialog.js";
import { HostErrorToast, PaneBoundary } from "./lib/ErrorBoundary.js";
import { useMascotIcon } from "./focus/mascot.js";
import { useSessionSeen, withGrants } from "./lib/sessionSeen.js";
import { remoteButton, useRemote } from "./remote/remote.js";
import { RemoteDialog } from "./remote/RemoteDialog.js";
import { useTaskbarBadge } from "./focus/useTaskbarBadge.js";
import { useLeadWorkStatus } from "./focus/leadAttention.js";
import { showToast } from "./lib/toast.js";
import { TopBarSharedTrees } from "./worktrees/ProjectSharedTrees.js";

// The shell: the Host connection, the scope and the view in front, the top bar and the left column. Pages come from
// the features (features.ts); the data several of them share is loaded here once.

/** Placeholder until the Host is connected (hooks run before the early return). */
const NO_LINK = { url: "", token: "" };

export function App() {
  const host = useHostState();
  const settings = useSettings(host.kind === "ready" ? host.link : NO_LINK);
  const teamTasksEnabled = settings?.teamTasksEnabled === true;
  const botsEnabled = settings?.botsEnabled !== false;
  const availableBots = useBots(host.kind === "ready" ? host.link : NO_LINK, botsEnabled);
  const [leadTopicsBotId, setLeadTopicsBotId] = useState<string>();
  const planeJobs = usePlaneBotAttention(host.kind === "ready" && teamTasksEnabled && botsEnabled ? host.link : null);
  const leadWork = useLeadWorkStatus(host.kind === "ready" ? host.link : NO_LINK, host.kind === "ready" ? host.state : null);
  useTaskbarBadge(host, planeJobs, leadWork.reviews);
  useEffect(() => onHostEvent((event) => {
    if (event.type !== "bot.notification") return;
    const label = { approval: "需要授权", completed: "已完成任务", failed: "未能完成任务" }[event.notice];
    showToast({ text: `${event.botName} · ${label}`, error: event.notice === "failed" });
  }), []);
  // Where the workbench was left, again after a restart or reload (2026-10-15; shell/lastPlace).
  const [scope, setScope] = useState<Scope>(() => readPlace().scope);
  const [view, setShownView] = useState<View>(() => readPlace().view);
  const lastLocalView = useRef<View>({ kind: "board" });
  useEffect(() => {
    if (view.kind !== "team") lastLocalView.current = view;
  }, [view]);
  useEffect(() => {
    if (settings?.teamTasksEnabled !== false) return;
    if (view.kind === "team") setShownView(lastLocalView.current);
  }, [settings?.teamTasksEnabled, view.kind]);
  useEffect(() => {
    if (!botsEnabled && view.kind === "bots") setShownView({ kind: "board" });
  }, [botsEnabled, view.kind]);
  useEffect(() => savePlace(view, scope), [view, scope]);
  // 后退 / 前进 (2026-10-19): every place shown is a step, except the one a step back or forward just restored.
  const restoring = useRef(false);
  useEffect(() => {
    if (restoring.current) {
      restoring.current = false;
      return;
    }
    navHistory.visit({ view, scope });
  }, [view, scope]);
  const nav = useNavHistory();
  const go = (dir: -1 | 1) => {
    const tasks = host.kind === "ready" ? host.state.tasks : [];
    const place = navHistory.step(dir, (p) => (p.view.kind !== "team" || teamTasksEnabled) && (p.view.kind !== "bots" || botsEnabled) && (p.view.kind !== "task" || tasks.some((t) => t.id === (p.view as { taskId: string }).taskId)));
    if (!place) return;
    restoring.current = true;
    setScope(place.scope);
    // A task page opens again (nav), on that session, read to where it was.
    setShownView(place.view.kind === "task" ? { ...place.view, nav: Date.now(), ...(place.scroll !== undefined ? { scroll: place.scroll } : {}) } : { ...place.view });
  };
  const goRef = useRef(go);
  goRef.current = go;
  // Alt+← / Alt+→, and the mouse's back and forward buttons, as in VS Code and a browser.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
      e.preventDefault();
      goRef.current(e.key === "ArrowLeft" ? -1 : 1);
    };
    const onMouse = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return;
      e.preventDefault();
      goRef.current(e.button === 3 ? -1 : 1);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mouseup", onMouse);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mouseup", onMouse);
    };
  }, []);
  // A task or new-task page remembers where it was opened from (stage 14), whoever opens it: its "←" goes back there.
  const setView = (next: View) => {
    if ((next.kind !== "team" || teamTasksEnabled) && (next.kind !== "bots" || botsEnabled)) setShownView((current) => withOrigin(next, current));
  };
  const focus = useFocusToggle();
  const unreadMail = useUnreadMail(host.kind === "ready" ? host.link : NO_LINK);
  const openDecisions = useOpenDecisions(host.kind === "ready" ? host.link : NO_LINK).filter((d) => host.kind !== "ready" || decisionNeedsPerson(d, host.state.tasks));
  const checklist = useChecklist(host.kind === "ready" ? host.link : NO_LINK);
  const proposals = usePendingProposals(host.kind === "ready" ? host.link : NO_LINK);
  const { todos } = useTodos(host.kind === "ready" ? host.link : NO_LINK);
  // 远程 (2026-10-29): the top bar's button — 「远程 · N 在线」, a dot while something waits.
  const remoteState = useRemote(host.kind === "ready" ? host.link : null);
  // 值守 (2026-10-31): kept live for the top bar, its dialog and the marks on tasks and sessions.
  useDutyWatch(host.kind === "ready" ? host.link : null);
  const duty = useDuty();
  const [dutyOpen, setDutyOpen] = useState(false);
  useEffect(() => {
    setDutyOpener(() => setDutyOpen(true));
    return () => setDutyOpener(null);
  }, []);
  // Open, and on which page when something asked for one; `at` remounts it there.
  const [settingsOpen, setSettingsOpen] = useState<false | { page?: SettingsPage; botId?: string; worktreeProject?: string; gorilla?: GorillaSettingsTarget; at: number }>(false);
  // 设置 on a page asked for from deep inside (the composer's MCP tray: 管理 MCP…).
  useEffect(() => {
    const open = (e: Event) => setSettingsOpen({ page: (e as CustomEvent<SettingsPage>).detail, at: Date.now() });
    const openGorilla = (e: Event) => setSettingsOpen({ page: "gorilla", gorilla: (e as CustomEvent<GorillaSettingsTarget>).detail, at: Date.now() });
    window.addEventListener(OPEN_SETTINGS_EVENT, open);
    window.addEventListener(OPEN_GORILLA_SETTINGS, openGorilla);
    return () => { window.removeEventListener(OPEN_SETTINGS_EVENT, open); window.removeEventListener(OPEN_GORILLA_SETTINGS, openGorilla); };
  }, []);
  // 远程 (2026-10-29 evening, the user): a dialog over whatever is in front, opened from the top bar or by Focus.
  const [remoteOpen, setRemoteOpen] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);

  // Ctrl N: the quick bar from anywhere; Ctrl Shift N: the draft task page.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.key.toLowerCase() !== "n") return;
      e.preventDefault();
      if (e.shiftKey) {
        setQuickOpen(false);
        setView({ kind: "new" });
      } else setQuickOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // 书签 (2026-10-19; 文件标记 before): the topic in front — the task's, or the one the board is scoped to — and its project.
  const marksTarget = (): MarksTarget => {
    if (view.kind === "task" && host.kind === "ready") {
      const task = host.state.tasks.find((t) => t.id === view.taskId);
      return task ? { topicId: task.topicId ?? "none", workspaceId: task.workspaceId, taskId: task.id } : {};
    }
    if (scope.kind === "topic") return { topicId: scope.id };
    return scope.kind === "workspace" ? { workspaceId: scope.id } : {};
  };
  useMarksShortcut(marksTarget);
  // 外部打开 Review (2026-10-18): another tool asked the Host (POST /api/review/open); this window opens the review window.
  // An event replayed after a reconnect is not a new request.
  useEffect(
    () =>
      onHostEvent((e) => {
        if (e.type !== "review.open" || Date.now() - Date.parse(e.at) > 60_000) return;
        // 远程 Reviewer (2026-11-02): a turn the device a task is granted to started shows here only with 「我也关心」 ticked.
        if (e.onlyIfAlsoMine && !readIds(ALSO_MINE_KEY).includes(e.onlyIfAlsoMine)) return;
        const remote = e.target.remote;
        if (remote && e.target.mode === "file" && e.target.file) {
          openViewer({ path: remoteProjectPath(e.target.file), remote, sessionId: e.target.sessionId, background: e.target.background, line: e.target.line, endLine: e.target.endLine });
          return;
        }
        if (e.target.mode === "file" && e.target.file) {
          openViewer({ path: e.target.file, workspaceId: e.target.workspaceId, sessionId: e.target.sessionId, background: e.target.background, line: e.target.line, endLine: e.target.endLine });
          return;
        }
        openReview({ ...e.target, nonce: `ext-${e.seq}` });
      }),
    [],
  );
  // 在 Studio 里打开 (2026-11-05, plans/done/relay-round-2026-11-05.md J1): AMO 中转 asked the Host to show the session that sent
  // one of its threads; the workbench goes there and comes forward, as Focus's 在工作台打开 does.
  useEffect(
    () =>
      onHostEvent((e) => {
        if (e.type !== "ui.open" || Date.now() - Date.parse(e.at) > 60_000) return;
        void window.amo?.openInWorkbench?.({ taskId: e.taskId, sessionId: e.sessionId });
      }),
    [],
  );
  // 查看包 (2026-10-23): an agent handed the person something to look at (view_open); the viewer window shows it.
  useEffect(
    () =>
      onHostEvent((e) => {
        if (e.type !== "viewpack.open" || Date.now() - Date.parse(e.at) > 60_000) return;
        if (e.onlyIfAlsoMine && !readIds(ALSO_MINE_KEY).includes(e.onlyIfAlsoMine)) return;
        openViewer({ path: "", pack: e.packId, item: e.itemId, remote: e.remote, sessionId: e.sessionId, background: e.background });
      }),
    [],
  );

  // Where the window was when Focus asked it to go somewhere (2026-10-26: 「在工作台打开」 that seemed to do nothing).
  const viewNow = useRef(view);
  viewNow.current = view;
  useEffect(
    () =>
      // From Focus: a task (and session), or the board when no task is named (scheduler proposals).
      // From the bookmarks window too: a passage to scroll to and flash.
      window.amo?.onNavigate?.(({ taskId, sessionId, passage, topicId, calloutId, settings: settingsPage }) => {
        // 远程 (2026-10-29): Focus's 「去处理」 on a pairing or task request → the 远程 dialog (设置 → 远程 before it was its
        // own; the shell still asks with `settings: "remote"`).
        if (settingsPage === "remote") {
          setSettingsOpen(false);
          setRemoteOpen(true);
          return;
        }
        const was = viewNow.current;
        const modal = document.querySelector<HTMLElement>("[aria-modal='true'], .modal-backdrop");
        window.amo?.trace?.({
          where: "#main navigate",
          to: { taskId, sessionId: sessionId ?? null },
          from: was.kind === "task" ? { task: was.taskId, session: was.sessionId ?? null } : was.kind,
          modal: modal ? (modal.getAttribute("aria-label") ?? modal.querySelector("[aria-label]")?.getAttribute("aria-label") ?? modal.className) : null,
          visible: document.visibilityState,
        });
        // 画布审阅 (2026-10-27): a topic's canvas, a question on it opened.
        if (!taskId && topicId) {
          setScope({ kind: "topic", id: topicId });
          setView(canvasBridgeView(topicId, calloutId));
          return;
        }
        setView(taskId ? { kind: "task", taskId, ...(sessionId ? { sessionId } : {}), ...(sessionId && passage ? { passage } : {}), nav: Date.now() } : { kind: "board" });
      }),
    [],
  );

  // A place come back to that is gone (a deleted task, an archived topic or project): the board, everything in scope.
  const ready = host.kind === "ready" ? host.state : null;
  // 「AMO 娘」 (2026-10-26): while she is the 桌宠, the top-left icon and the window's are hers (focus/mascot.ts).
  const seenHere = useSessionSeen();
  const seen = ready ? withGrants(seenHere, ready.tasks, ready.sessions) : seenHere;
  const mascot = useMascotIcon(ready?.sessions ?? null, seen);
  useEffect(() => window.amo?.setAppIcon?.(mascot?.file ?? null), [mascot?.file]);
  useEffect(() => {
    if (!ready) return;
    if (view.kind === "task" && !ready.tasks.some((t) => t.id === view.taskId)) setShownView({ kind: "board" });
    const gone =
      (scope.kind === "topic" && !ready.topics.some((t) => t.id === scope.id && !t.archivedAt)) ||
      (scope.kind === "workspace" && !ready.workspaces.some((w) => w.id === scope.id && !w.archivedAt));
    if (gone) setScope({ kind: "all" });
  }, [ready, view, scope]);

  const readyTask = ready && view.kind === "task" ? ready.tasks.find((t) => t.id === view.taskId) : undefined;
  const activeTaskBranch = useGitBranch(host.kind === "ready" ? host.link : NO_LINK, readyTask && !readyTask.remote ? readyTask.workspaceId : null);
  useSessionNotifications(
    ready?.sessions,
    ready?.tasks,
    view.kind === "task" ? view.sessionId : undefined,
    view.kind === "task" ? view.taskId : undefined,
    (session) => {
      if (session.taskId) setView({ kind: "task", taskId: session.taskId, sessionId: session.id, nav: Date.now() });
      else if (session.topicId) {
        setScope({ kind: "topic", id: session.topicId });
        setView({ kind: "canvas" });
      }
    },
  );

  if (host.kind !== "ready") {
    return (
      <div className="app">
        <TopBar onView={() => undefined} needs={0} scopeName="" focus={focus} standalone>
          <ViewBar views={VIEWS.filter((d) => !d.experimental)} view={view} scope={scope} onView={() => undefined} onNew={() => undefined} search={<SearchBox state={null} onOpen={() => undefined} disabled />} disabled />
        </TopBar>
        <div className="placeholder" data-testid="host-status">
          {host.kind === "connecting" ? "正在连接 Host…" : `未连接：${host.reason}`}
        </div>
      </div>
    );
  }

  const { state, link, live } = host;
  const disabled = settings?.disabledFeatures ?? [];
  // 设置 → 模型, for the model rows and their keyboard shortcuts.
  setModelPickerSettings(settings);
  // 测试功能 (2026-11-01): their tabs and pages are there only while turned on; until the settings arrive, none are.
  const experimental = settings?.experimentalFeatures ?? [];
  const views = VIEWS.filter((d) => (d.kind !== "team" || teamTasksEnabled) && (d.kind !== "bots" || botsEnabled) && featureOn(disabled, d.feature) && experimentalOn(experimental, d.experimental));
  const planning = featureOn(disabled, "planning");
  const decisionsByTask = new Map<string, number>();
  for (const d of openDecisions) if (d.taskId) decisionsByTask.set(d.taskId, (decisionsByTask.get(d.taskId) ?? 0) + 1);
  const scopeTopic = scope.kind === "topic" ? state.topics.find((t) => t.id === scope.id && !t.archivedAt) : undefined;
  const scopeName = scopeTopic?.title ?? (scope.kind === "workspace" ? (state.workspaces.find((w) => w.id === scope.id)?.name ?? "") : "");
  const ctx: ViewContext = {
    link,
    state,
    scope,
    data: { unreadMail, openDecisions, decisionsByTask, checklist, proposals, todos },
    disabled,
    experimental,
    teamTasksEnabled,
    botsEnabled,
    online: host.live,
    setView,
  };
  // A page of a feature that was just turned off falls back to the board.
  const visibleView: View = views.some((d) => d.kind === view.kind) ? view : { kind: "board" };
  // Requests, search and other links can open a Bot's task without going through the Bots sidebar.
  const chatOwner = botsEnabled && visibleView.kind === "task"
    ? availableBots.find((bot) => bot.taskId === visibleView.taskId) : undefined;
  const shown: View = chatOwner && visibleView.kind === "task" ? {
    ...visibleView, botWorkspace: chatOwner.id,
    back: visibleView.back?.kind === "bots" ? visibleView.back : { kind: "bots", botId: chatOwner.id },
  } : visibleView;
  // Keep the board in place when the target is already visible. Else visit its task or owning topic.
  const locateTask = (taskId: string, sessionId?: string) => {
    const card = shown.kind === "board" && document.querySelector<HTMLButtonElement>(`.board .card[data-task-id="${CSS.escape(taskId)}"]`);
    if (card) {
      card.focus({ preventScroll: true });
      card.scrollIntoView({ block: "nearest", inline: "nearest" });
    } else setView({ kind: "task", taskId, ...(sessionId ? { sessionId } : {}), nav: Date.now() });
  };
  const navState = botsEnabled ? state : { ...state, tasks: state.tasks.filter((task) => !task.botId) };
  const waiting = pendingItems(navState, openDecisions, planning ? proposals : [], locateTask, id => {
    setView({ kind: "board" });
    requestAnimationFrame(() => document.getElementById(`proposal-${id}`)?.focus());
  }, planeJobs);
  const recent = () => recentSessions(navState, session => {
    if (session.taskId) locateTask(session.taskId, session.id);
    else if (session.topicId) {
      setScope({ kind: "topic", id: session.topicId });
      setView({ kind: "canvas" });
    }
  });
  const def = views.find((d) => d.kind === shown.kind) as ViewDef<typeof shown.kind> | undefined;
  const botWorkspaceId = shown.kind === "task" ? shown.botWorkspace : shown.kind === "bots" && shown.chat ? shown.botId : undefined;
  const workspaceBot = botsEnabled ? availableBots.find((bot) => bot.id === botWorkspaceId) : undefined;
  const leadTopicsBot = botsEnabled ? availableBots.find((bot) => bot.id === leadTopicsBotId) : undefined;
  const content = def?.render(shown as never, ctx);
  // "+ 新任务" over a canvas works as the canvas's own: the task goes into that topic and "←" returns to the canvas.
  const canvasTopic = shown.kind === "canvas" ? shown.topicId ? state.topics.find((item) => item.id === shown.topicId) : canvasTopicFor(scope, state) : undefined;
  // 搜索: a task, a task's session, or a topic's own session (on that topic's canvas).
  const openHit = (hit: SearchHit) => {
    if (hit.kind === "task") setView({ kind: "task", taskId: hit.id, nav: Date.now() });
    else if (hit.taskId) setView({ kind: "task", taskId: hit.taskId, sessionId: hit.id, nav: Date.now() });
    else if (hit.topicId) {
      setScope({ kind: "topic", id: hit.topicId });
      setView({ kind: "canvas" });
    }
  };

  const activeTask = shown.kind === "task" && !workspaceBot ? state.tasks.find((t) => t.id === shown.taskId) : undefined;
  const activeTaskWs = activeTask ? state.workspaces.find((w) => w.id === activeTask.workspaceId) : undefined;
  const activeTaskTopic = activeTask?.topicId ? state.topics.find((t) => t.id === activeTask.topicId && !t.archivedAt) : undefined;
  const taskBar: TaskBarMeta | undefined = activeTask && shown.kind === "task" ? (() => {
    const back = backTo(shown.back, teamTasksEnabled, botsEnabled);
    return {
      id: activeTask.id,
      title: activeTask.title,
      backLabel: back.label,
      backKind: back.view.kind,
      onBack: () => setView(back.view),
      ...(activeTask.remote
        ? { remoteLabel: `远程 · ${activeTask.remote.name}` }
        : { projectName: activeTaskWs && !isCommon(activeTaskWs) ? activeTaskWs.name : "未指定项目" }),
      branch: activeTaskBranch,
      topicId: activeTask.topicId,
      ...(activeTaskTopic ? { onOpenTopicCanvas: () => setView(leadCanvasView(activeTaskTopic.id, activeTask.id, undefined, shown)) } : {}),
    };
  })() : undefined;

  const team = shown.kind === "team" ? shown : null;
  const activeProjectWs =
    scope.kind === "workspace"
      ? state.workspaces.find((w) => w.id === scope.id && !isCommon(w))
      : activeTaskWs && !isCommon(activeTaskWs)
        ? activeTaskWs
        : undefined;
  const openWorktreesForProject = (workspaceId: string) => setSettingsOpen({ page: "worktrees", worktreeProject: workspaceId, at: Date.now() });

  return (
    <FeaturesProvider disabled={disabled}>
    <div className="app">
      <div className="body">
        <ScopeNav
          link={link}
          brand={<BrandMark mark={mascot?.src} />}
          workspaces={state.workspaces}
          topics={state.topics}
          tasks={state.tasks}
          sessions={state.sessions}
          profiles={state.profiles}
          scope={scope}
          live={live}
          teamBoard={teamTasksEnabled ? { open: !!team, toggle: () => setView(team ? lastLocalView.current : { kind: "team" }) } : undefined}
          bots={botsEnabled ? {
            planeJobs, leadWork, decisions: openDecisions,
            current: shown.kind === "bots" || (shown.kind === "task" && (shown.back?.kind === "bots" || state.tasks.some((task) => task.id === shown.taskId && task.botId))),
            ...(shown.kind === "bots" ? { botId: shown.botId, groupId: shown.groupId } : {}),
            ...(shown.kind === "task" ? { taskId: shown.taskId, sessionId: shown.sessionId, botId: shown.botWorkspace } : {}),
            open: (pick) => setView({ kind: "bots", ...pick }),
            openChat: (taskId, sessionId, botId, workspace) => setView({ kind: "task", taskId, sessionId, back: { kind: "bots", botId }, nav: Date.now(), ...(workspace ? { botWorkspace: botId } : {}) }),
            openSettings: (botId) => setSettingsOpen({ page: "bots", botId, at: Date.now() }),
            openLeadTopics: setLeadTopicsBotId,
          } : undefined}
          shortcuts={<>
            <ShortcutMenu label="最近会话" icon={<RecentGlyph />} items={recent} empty="还没有最近会话" />
            <ShortcutMenu label="待你处理" icon={<NeedsGlyph />} items={() => waiting} count={waiting.length} empty="当前没有待处理事项" />
          </>}
          railShortcuts={<>
            <ShortcutMenu label="最近会话" icon={<RecentGlyph />} items={recent} empty="还没有最近会话" rail />
            <ShortcutMenu label="待你处理" icon={<NeedsGlyph />} items={() => waiting} count={waiting.length} empty="当前没有待处理事项" rail />
          </>}
          onScope={(s) => {
            setScope(s);
            // 切专题只换画布内容；全部任务和项目仍打开看板。
            setView({ kind: s.kind === "topic" && shown.kind === "canvas" ? "canvas" : "board" });
          }}
          activeSession={{
            taskId: shown.kind === "task" ? shown.taskId : undefined,
            sessionId: shown.kind === "task" ? shown.sessionId : undefined,
            onOpen: (session) => {
              if (session.taskId) setView({ kind: "task", taskId: session.taskId, sessionId: session.id, nav: Date.now() });
              else if (session.topicId) {
                setScope({ kind: "topic", id: session.topicId });
                setView({ kind: "canvas" });
              }
            },
          }}
          onSettings={() => setSettingsOpen({ at: Date.now() })}
          onOpenWorktrees={openWorktreesForProject}
          // 全景 (11-04): from the left column, not a tab; a task opened from it counts as in it.
          panorama={views.some((d) => d.kind === "panorama") ? { current: shown.kind === "panorama" || ("back" in shown && shown.back?.kind === "panorama"), open: () => setView({ kind: "panorama" }) } : undefined}
        />
        <div className="main-col">
          <TopBar
            mark={mascot?.src}
            onView={setView}
            needs={waiting.length}
            scopeName={scopeName}
            scopeExtra={<>
              {scopeTopic && <TopicProjects key={scopeTopic.id} topic={scopeTopic} tasks={state.tasks} workspaces={state.workspaces} />}
              <TopBarSharedTrees
                link={link}
                workspaceId={activeProjectWs?.id}
                workspaceName={activeProjectWs?.name ?? ""}
                onOpenTask={(taskId, sessionId) => setView({ kind: "task", taskId, ...(sessionId ? { sessionId } : {}), nav: Date.now() })}
                onManage={openWorktreesForProject}
              />
            </>}
            focus={focus}
            onMarks={() => openMarks(marksTarget())}
            nav={{ ...nav, go }}
            remote={{ ...remoteButton(remoteState), current: remoteOpen, open: () => setRemoteOpen(true) }}
            duty={{ on: duty?.items.filter((i) => i.enabled).length ?? 0, total: duty?.items.length ?? 0, running: (duty?.running.length ?? 0) > 0, open: () => setDutyOpen(true) }}
          >
            {!team && <ViewBar
              views={views}
              view={shown}
              scope={scope}
              onView={setView}
              onNew={() => setView(canvasTopic ? { kind: "new", topicId: canvasTopic.id, back: { kind: "canvas" } } : { kind: "new" })}
              taskBar={taskBar}
              search={<div className="wb-search-tools">
                <SearchBox state={navState} onOpen={openHit} />
                <ShortcutMenu label="待处理通知" icon={<BellGlyph />} items={() => waiting} empty="当前没有待处理事项" toolbar />
                <ThemeShortcut />
              </div>}
            />}
          </TopBar>
          <DevUiBar link={link} dir={settings?.devUiDir ?? null} />
          {/* A page that fails to render says so; the title bar, the left column and the sessions carry on. */}
          <main className="main">
            <PaneBoundary resetKey={team ? "team" : JSON.stringify(shown)}>
              {workspaceBot ? <BotWorkspace key={workspaceBot.id} bot={workspaceBot} context={ctx}
                selectedSession={shown.kind === "task" ? shown.sessionId : undefined}
                onCanvas={(topicId, taskId, attention) => setView(leadCanvasView(topicId, taskId, attention, shown))}>{content}</BotWorkspace> : content}
            </PaneBoundary>
          </main>
        </div>
      </div>
      <HostErrorToast />
      {leadTopicsBot && <BotLeadTopicsDialog bot={leadTopicsBot} sessions={state.sessions} canAppoint={live} onClose={() => setLeadTopicsBotId(undefined)} directory={{
        link, tasks: state.tasks, topics: state.topics, profiles: state.profiles, workspaces: state.workspaces, bots: availableBots, decisions: openDecisions,
        onTask: (taskId, sessionId) => { setLeadTopicsBotId(undefined); setView({ kind: "task", taskId, sessionId, back: shown, nav: Date.now() }); },
        onCanvas: (topicId, taskId, attention) => { setLeadTopicsBotId(undefined); setView(leadCanvasView(topicId, taskId, attention, shown)); },
      }} />}
      {settingsOpen && (
        <SettingsDialog
          key={settingsOpen.at}
          link={link}
          state={state}
          settings={settings}
          {...(settingsOpen.page ? { page: settingsOpen.page } : {})}
          startBotId={settingsOpen.botId}
          startWorktreeProject={settingsOpen.worktreeProject}
          gorillaTarget={settingsOpen.gorilla}
          gorillaSessionId={shown.kind === "task" ? shown.sessionId : undefined}
          onClose={() => { settingsOpen.gorilla?.onCancel?.(); setSettingsOpen(false); }}
          onGorillaConnected={(status) => {
            if (!status.robot || !settingsOpen.gorilla?.onConnected) return;
            settingsOpen.gorilla.onConnected(status);
            setSettingsOpen(false);
          }}
          onOpenTask={(taskId, sessionId) => {
            setSettingsOpen(false);
            setView({ kind: "task", taskId, ...(sessionId ? { sessionId } : {}), nav: Date.now() });
          }}
          onOpenBotChat={(session) => {
            if (!session.taskId) return;
            setSettingsOpen(false);
            const owner = state.tasks.find((task) => task.id === session.taskId)?.botId;
            setView({ kind: "task", taskId: session.taskId, sessionId: session.id, back: botsEnabled ? { kind: "bots", botId: owner } : { kind: "board" },
              ...(botsEnabled && owner ? { botWorkspace: owner } : {}), nav: Date.now() });
          }}
          onOpenRemote={() => {
            setSettingsOpen(false);
            setRemoteOpen(true);
          }}
        />
      )}
      {dutyOpen && (
        <DutyDialog
          link={link}
          state={state}
          onClose={() => setDutyOpen(false)}
          onOpenTask={(taskId, sessionId) => {
            setDutyOpen(false);
            setView({ kind: "task", taskId, ...(sessionId ? { sessionId } : {}), nav: Date.now() });
          }}
          onSettings={() => {
            setDutyOpen(false);
            setSettingsOpen({ page: "duty", at: Date.now() });
          }}
        />
      )}
      {remoteOpen && (
        <RemoteDialog
          link={link}
          tasks={state.tasks}
          profiles={state.profiles}
          workspaces={state.workspaces}
          topics={state.topics}
          onClose={() => setRemoteOpen(false)}
          onOpenTask={(taskId) => {
            setRemoteOpen(false);
            setView({ kind: "task", taskId, nav: Date.now() });
          }}
          // 远程创建 (2026-10-29): the new-task page in 「在别的设备上」.
          onNewTaskOn={(peer) => {
            setRemoteOpen(false);
            setView({ kind: "new", remote: peer });
          }}
        />
      )}
      {quickOpen && (
        <QuickStart
          link={link}
          workspaces={state.workspaces}
          topics={state.topics}
          tasks={state.tasks}
          sessions={state.sessions}
          profiles={state.profiles}
          onClose={() => setQuickOpen(false)}
          onExpand={() => {
            setQuickOpen(false);
            setView({ kind: "new" });
          }}
          onCreated={(task, session) => {
            setQuickOpen(false);
            // A task only filed leaves the person where they were.
            if (session) setView({ kind: "task", taskId: task.id, sessionId: session.id, created: true });
          }}
        />
      )}
    </div>
    </FeaturesProvider>
  );
}
