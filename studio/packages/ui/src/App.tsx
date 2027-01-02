import { workbenchEntries } from "./shell/entries.js";
import { Activity, useEffect, useState, useRef } from "react";
import { MentionNavigation, MentionTopics } from "./attach/MentionNavigation.js";
import { DeviceContext, useDeviceDesk, type DeviceDesk } from "./devices/useDeviceDesk.js";
import { ComputerSwitch, DeviceInbox, PendingButton } from "./devices/DeviceSwitch.js";
import { DesktopWorkspace } from "./devices/DesktopWorkspace.js";
import { transitionOut } from "./shell/motion.js";
import { useSessionNotifications } from "./lib/sessionNotify.js";
import { openResponsibility } from "./task/responsibilityNavigation.js";
import { useSettingsWindow } from "./settings/useSettingsWindow.js";
import { useRefsNotice } from "./settings/useRefsNotice.js";
import type { Scope } from "./board/Board.js";
import { ScopeNav } from "./board/ScopeNav.js";
import { usePluginNotifications } from "./external/PluginSidebar.js";
import { canvasTopicFor } from "./canvas/topic.js";
import { canvasBridgeView, leadCanvasView } from "./bots/lead-navigation.js";
import { BotActivityProvider } from "./bots/BotActivity.js";
import { openStation } from "./bots/botSurface.js";
import { BotActions } from "./bots/BotActions.js";
import { WatchLayer } from "./bots/BotWatch.js";
import { BotWorkspace, botConversationView } from "./bots/BotWorkspace.js";
import { BotLeadTopicsDialog } from "./bots/LeadConversation.js";
import { useBots } from "./bots/roster.js";
import { listenForGroupJump } from "./bots/groupInbox.js";
import { useHostState } from "./host/useHostState.js";
import { QuickStart } from "./newtask/QuickStart.js";
import { RecentGlyph, ShortcutMenu, pendingItems, recentSessions } from "./shell/WorkbenchShortcuts.js";
import { useWorkOrderAttention } from "./teamtasks/planeBotAttention.js";
import { useGorillaWorkbench } from "./platforms/gorilla/useGorillaWorkbench.js";
import { useTeamBoardBadge } from "./platforms/gorilla/useTeamBoardBadge.js";
import { useBotNotifications } from "./bots/notifications.js";
import { useUnreadMail } from "./collab/useInbox.js";
import { useOpenDecisions } from "./collab/DecisionPanel.js";
import { decisionNeedsPerson } from "./focus/managedAttention.js";
import { useChecklist } from "./collab/ChecklistPanel.js";
import { usePendingProposals } from "./planning/ProposalsPanel.js";
import { useTodos } from "./planning/useTodos.js";
import { SettingsDialog } from "./settings/SettingsDialog.js";
import { closeModalsForNavigation } from "./lib/Modal.js";
import { ToolVersionContext, TopBarUpdate, UpdateNotice, useToolVersions } from "./settings/ToolVersions.js";
import { useSettings } from "./settings/useSettings.js";
import { DevUiBar } from "./settings/DevUi.js";
import { setModelPickerSettings } from "./lib/recents.js";
import { TopBar, useFocusToggle, type TaskBarMeta } from "./shell/TopBar.js";
import { TopBarActivity } from "./shell/TopBarActivity.js";
import { TaskBarSourceContext, type TaskBarSource } from "./shell/taskSource.js";
import { TopicProjects } from "./shell/TopicProjects.js";
import { backTo, taskBoardScope, taskCanvasOrigin, visibleViews, viewAvailable, withOrigin, type View, type ViewContext, type ViewDef } from "./shell/views.js";
import { isCommon } from "@amo-studio/protocol";
import { useGitBranch } from "./task/TaskHead.js";
import { readPlace, savePlace } from "./shell/lastPlace.js";
import { SearchBox } from "./shell/SearchBox.js";
import type { SearchHit } from "./shell/search.js";
import { VIEWS } from "./features.js";
import { featureOn, FeaturesProvider } from "./lib/features.js";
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
import { useTaskbarBadge } from "./focus/useTaskbarBadge.js";
import { useLeadWorkStatus } from "./focus/leadAttention.js";
import { connectOutcomeDrafts } from "./bots/outcomeDraftPins.js";
import { receiveOutcomeReferences } from "./bots/outcomeDraft.js";
import { showToast } from "./lib/toast.js";

// The shell: the Host connection, the scope and the view in front, the top bar and the left column. Pages come from
// the features (features.ts); the data several of them share is loaded here once.

/** Placeholder until the Host is connected (hooks run before the early return). */
const NO_LINK = { url: "", token: "" };

export function App() {
  const host = useHostState();
  // Only a mounted workbench with a snapshot and a live event stream can confirm a restart.
  const draftHost = host.kind === "ready" && host.live ? host.link : null;
  const liveUrl = draftHost?.url;
  useEffect(() => draftHost ? connectOutcomeDrafts(draftHost) : undefined, [draftHost]);
  useEffect(() => draftHost ? receiveOutcomeReferences(draftHost) : undefined, [draftHost]);
  useEffect(() => {
    if (!liveUrl) return;
    window.amo?.workbenchReady?.(liveUrl);
    return window.amo?.onHostRestarted?.(() => window.amo?.workbenchReady?.(liveUrl));
  }, [liveUrl]);
  const computers = useDeviceDesk(host.kind === "ready" ? host.link : null);
  const remote = !!computers.selected;
  const paired = computers.peers.length > 0;
  const settings = useSettings(host.kind === "ready" ? host.link : NO_LINK);
  const assistant = settings?.internalPlugins?.find(plugin => plugin.id === "desktop");
  useEffect(() => {
    if (draftHost && assistant?.revision !== undefined)
      window.amo?.desktopAccess?.(draftHost.url, assistant.revision, assistant.installed && assistant.enabled);
  }, [draftHost, assistant?.revision, assistant?.installed, assistant?.enabled]);
  usePluginNotifications(!remote ? draftHost : null);
  const views = visibleViews(VIEWS, settings);
  const teamTasksEnabled = viewAvailable(views, "team");
  const botsEnabled = viewAvailable(views, "bots");
  useEffect(() => {
    const open = (e:Event) => {
      const groupId = (e as CustomEvent<string>).detail;
      if (botsEnabled && typeof groupId === "string") setView({kind:"bots",groupId});
    };
    window.addEventListener("amo:open-discussion-group",open);
    return () => window.removeEventListener("amo:open-discussion-group",open);
  });
  const availableBots = useBots(host.kind === "ready" ? host.link : NO_LINK, botsEnabled);
  const [leadTopicsBotId, setLeadTopicsBotId] = useState<string>();
  const planeJobs = useWorkOrderAttention(host.kind === "ready" ? host.link : null, settings);
  const leadWork = useLeadWorkStatus(host.kind === "ready" ? host.link : NO_LINK, host.kind === "ready" ? host.state : null);
  useTaskbarBadge(host, planeJobs, leadWork.reviews);
  useGorillaWorkbench(host.kind === "ready" ? host.link.url : null, workbenchEntries(settings));
  useBotNotifications(availableBots, paired ? computers.localName : undefined);
  // Where the workbench was left, again after a restart or reload (2026-10-15; shell/lastPlace).
  const [scope, setScope] = useState<Scope>(() => readPlace().scope);
  const [view, setShownView] = useState<View>(() => readPlace().view);
  const lastLocalView = useRef<View>({ kind: "board" });
  useEffect(() => {
    if (view.kind !== "team") lastLocalView.current = view;
  }, [view]);
  const currentAvailable = viewAvailable(views, view.kind);
  const previous = lastLocalView.current;
  const fallback = view.kind === "team" && viewAvailable(views, previous.kind) ? previous : undefined;
  useEffect(() => {
    // Preserve a restored page until its switches arrive, but never return to a disabled feature.
    if (settings && !currentAvailable) setShownView(fallback ?? { kind: "board" });
  }, [settings, currentAvailable, fallback]);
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
    const place = navHistory.step(dir, ({ view }) => viewAvailable(views, view.kind) && (view.kind !== "task" || tasks.some((t) => t.id === view.taskId)));
    if (!place) return;
    transitionOut("wb-page", () => {
      restoring.current = true;
      setScope(place.scope);
      // A task page opens again (nav), on that session, read to where it was.
      setShownView(place.view.kind === "task" ? { ...place.view, nav: Date.now(), ...(place.scroll !== undefined ? { scroll: place.scroll } : {}) } : { ...place.view });
    });
  };
  const goRef = useRef(go);
  goRef.current = go;
  useEffect(() => {
    if (!remote && view.kind === "team" && currentAvailable) return window.amo?.teamGorilla?.onHistory?.(dir => goRef.current(dir));
  }, [remote, view.kind, currentAvailable]);
  // Alt+← / Alt+→, and the mouse's back and forward buttons, as in VS Code and a browser.
  useEffect(() => {
    if (remote) return;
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
  }, [remote]);
  // A task or new-task page remembers where it was opened from (stage 14), whoever opens it: its "←" goes back there.
  const setView = (next: View, nextScope?: Scope) => {
    if (!viewAvailable(views, next.kind)) return;
    computers.choose("");
    // Scope and page must land in one commit, including in navigation history.
    transitionOut("wb-page", () => {
      if (nextScope) setScope(nextScope);
      setShownView((current) => withOrigin(next, current));
    });
  };
  const focus = useFocusToggle();
  const unreadMail = useUnreadMail(host.kind === "ready" ? host.link : NO_LINK);
  const allDecisions = useOpenDecisions(host.kind === "ready" ? host.link : NO_LINK);
  const openDecisions = allDecisions.filter((d) => host.kind !== "ready" || decisionNeedsPerson(d, host.state.tasks));
  const checklist = useChecklist(host.kind === "ready" ? host.link : NO_LINK);
  const proposals = usePendingProposals(host.kind === "ready" ? host.link : NO_LINK);
  const { todos } = useTodos(host.kind === "ready" ? host.link : NO_LINK);
  const teamBadge = useTeamBoardBadge(host.kind === "ready" ? host.link : NO_LINK, {
    enabled: !remote && teamTasksEnabled && host.kind === "ready",
    settings: settings?.teamBoardBadge,
    teamOpen: view.kind === "team",
  });
  // 值守 (2026-10-31): kept live for the top bar, its dialog and the marks on tasks and sessions.
  useDutyWatch(host.kind === "ready" ? host.link : null);
  const duty = useDuty();
  const [dutyOpen, setDutyOpen] = useState(false);
  useEffect(() => {
    setDutyOpener(() => setDutyOpen(true));
    return () => setDutyOpener(null);
  }, []);
  const { current: settingsOpen, dialog: settingsDialog, open: openSettings, dismiss: dismissSettings } = useSettingsWindow(settings);
  const refs = settings?.internalPlugins?.find(p => p.id === "refs-drive");
  useRefsNotice(!remote && refs?.installed && refs.enabled && !refs.stopping && refs.permissions.includes("refs.plan") ? draftHost : null,
    !!settingsOpen, openSettings);
  const versions = useToolVersions(!!settingsOpen);
  const [quickOpen, setQuickOpen] = useState(false);
  const groupHost = botsEnabled && host.kind === "ready" ? host.link.url : null;
  useEffect(() => {
    if (!groupHost) return;
    return listenForGroupJump(groupHost, groupId => {
      closeModalsForNavigation();
      dismissSettings();
      setQuickOpen(false);
      setView({ kind: "bots", groupId });
    });
  }, [groupHost]);
  const [taskBarSource, setTaskBarSource] = useState<TaskBarSource | null>(null);

  // Ctrl N: the quick bar from anywhere; Ctrl Shift N: the draft task page.
  useEffect(() => {
    if (remote) return;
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
  }, [remote]);

  // 书签 (2026-10-19; 文件标记 before): the topic in front — the task's, or the one the board is scoped to — and its project.
  const marksTarget = (): MarksTarget => {
    if (view.kind === "task" && host.kind === "ready") {
      const task = host.state.tasks.find((t) => t.id === view.taskId);
      return task ? { topicId: task.topicId ?? "none", workspaceId: task.workspaceId, taskId: task.id } : {};
    }
    if (scope.kind === "topic") return { topicId: scope.id };
    return scope.kind === "workspace" ? { workspaceId: scope.id } : {};
  };
  useMarksShortcut(marksTarget, !remote);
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
  const [stationRequest, setStationRequest] = useState<string>();
  const [responsibilityRequest, setResponsibilityRequest] = useState<{ taskId: string; requestId?: string }>();
  useEffect(() => {
    // 从独立窗口回来时，本机工位可能还在远程桌面或待处理列表后面，等 BotActions 挂载后再打开。
    if (!stationRequest || remote || computers.inbox || host.kind !== "ready") return;
    setStationRequest(undefined);
    if (botsEnabled) openStation(stationRequest);
    else showToast({ text: "当前工作台未启用机器人。", error: true });
  }, [stationRequest, remote, computers.inbox, host.kind, botsEnabled]);
  useEffect(
    () =>
      // From Focus: a task (and session), or the board when no task is named (scheduler proposals).
      // From the bookmarks window too: a passage to scroll to and flash.
      window.amo?.onNavigate?.(({ taskId, sessionId, passage, topicId, calloutId, botId, responsibility, requestId }) => {
        closeModalsForNavigation();
        // 设置和快速新任务使用独立的遮罩，不在 Modal 栈里。
        dismissSettings();
        setQuickOpen(false);
        if (taskId && responsibility) {
          computers.choose("");
          setResponsibilityRequest({ taskId, requestId });
          return;
        }
        if (botId) {
          computers.choose("");
          setStationRequest(botId);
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
          setView(canvasBridgeView(topicId, calloutId), { kind: "topic", id: topicId });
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
    if (view.kind === "canvas" && view.topicId && !ready.topics.some(t => t.id === view.topicId && !t.archivedAt)) setShownView({ kind: "board" });
    const gone =
      (scope.kind === "topic" && !ready.topics.some((t) => t.id === scope.id && !t.archivedAt)) ||
      (scope.kind === "workspace" && !ready.workspaces.some((w) => w.id === scope.id && !w.archivedAt));
    if (gone) setScope({ kind: "all" });
  }, [ready, view, scope]);

  const readyTask = ready && view.kind === "task" ? ready.tasks.find((t) => t.id === view.taskId) : undefined;
  const goToResponsibility = (taskId: string, requestId?: string) => {
    if (host.kind !== "ready") return;
    void openResponsibility(host.link, taskId, host.state, availableBots, setView, requestId).catch(() => {
      setView({ kind: "task", taskId, nav: Date.now() });
      showToast({ text: "原交办入口暂不可用，已打开任务。", error: true });
    });
  };
  useEffect(() => {
    if (!responsibilityRequest || remote || computers.inbox || host.kind !== "ready") return;
    setResponsibilityRequest(undefined);
    goToResponsibility(responsibilityRequest.taskId, responsibilityRequest.requestId);
  }, [responsibilityRequest, remote, computers.inbox, host.kind]);
  const activeTaskBranch = useGitBranch(host.kind === "ready" ? host.link : NO_LINK, readyTask && !readyTask.remote ? readyTask.workspaceId : null);
  useSessionNotifications(
    ready?.sessions,
    ready?.tasks,
    !remote && !computers.inbox && view.kind === "task" ? view.sessionId : undefined,
    !remote && !computers.inbox && view.kind === "task" ? view.taskId : undefined,
    (session) => {
      const task = ready?.tasks.find(t => t.id === session.taskId);
      if (task && !task.remote && (task.managerTaskId || task.responsibilityLinked || task.lead)) return goToResponsibility(task.id);
      if (session.taskId) setView({ kind: "task", taskId: session.taskId, sessionId: session.id, nav: Date.now() });
      else if (session.topicId) {
        setView({ kind: "canvas" }, { kind: "topic", id: session.topicId });
      }
    },
    paired ? computers.localName : undefined,
  );

  if (host.kind !== "ready") {
    return (
      <div className="app">
        <TopBar onView={() => undefined} needs={0} scopeName="" focus={focus}
          bar={{ views, view, scope, onView: () => undefined, onNew: () => undefined,
            search: <SearchBox state={null} onOpen={() => undefined} disabled />, disabled: true }} />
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
  const planning = featureOn(disabled, "planning");
  const decisionsByTask = new Map<string, number>();
  for (const d of openDecisions) if (d.taskId) decisionsByTask.set(d.taskId, (decisionsByTask.get(d.taskId) ?? 0) + 1);
  // A page of a feature that was just turned off falls back to the board.
  const visibleView: View = currentAvailable ? view : fallback ?? { kind: "board" };
  // Requests, search and other links can open a Bot's task without going through the Bots sidebar.
  const chatOwner = botsEnabled && visibleView.kind === "task"
    ? availableBots.find((bot) => bot.taskId === visibleView.taskId) : undefined;
  const botWorkspaceId = visibleView.kind === "task" ? chatOwner?.id ?? visibleView.botWorkspace : visibleView.kind === "bots" && visibleView.chat ? visibleView.botId : undefined;
  const workspaceBot = botsEnabled ? availableBots.find((bot) => bot.id === botWorkspaceId) : undefined;
  // 显示范围跟随当前任务或明确打开的画布。保留原范围供历史后退和「返回原对话」使用。
  const activeTask = visibleView.kind === "task" && !workspaceBot ? state.tasks.find(t => t.id === visibleView.taskId) : undefined;
  const activeTaskWs = activeTask ? state.workspaces.find((w) => w.id === activeTask.workspaceId) : undefined;
  const activeTaskTopic = activeTask?.topicId ? state.topics.find((t) => t.id === activeTask.topicId && !t.archivedAt) : undefined;
  const projectId = activeTaskWs && !activeTaskWs.archivedAt && !isCommon(activeTaskWs) ? activeTaskWs.id : undefined;
  const pageScope: Scope = activeTask ? taskBoardScope(scope, projectId, activeTaskTopic?.id)
    : visibleView.kind === "canvas" && visibleView.topicId ? { kind: "topic", id: visibleView.topicId } : scope;
  const scopeTopic = pageScope.kind === "topic" ? state.topics.find((t) => t.id === pageScope.id && !t.archivedAt) : undefined;
  const scopeName = scopeTopic?.title ?? (pageScope.kind === "workspace" ? (state.workspaces.find((w) => w.id === pageScope.id)?.name ?? "") : "");
  const openView = (next: View) => setView(next, next.kind === "board" || (next.kind === "canvas" && !next.topicId) ? pageScope : undefined);
  const ctx: ViewContext = {
    views,
    link,
    state,
    scope: pageScope,
    data: { unreadMail, openDecisions, decisionsByTask, checklist, proposals, todos },
    disabled,
    experimental,
    teamTasksEnabled,
    botsEnabled,
    online: host.live,
    setView: activeTask ? openView : setView,
  };
  const shown: View = chatOwner && visibleView.kind === "task" ? {
    ...visibleView, botWorkspace: chatOwner.id,
    back: visibleView.back?.kind === "bots" ? visibleView.back : { kind: "bots", botId: chatOwner.id },
  } : visibleView.kind === "task" && activeTask ? taskCanvasOrigin(visibleView, activeTaskTopic?.id, state.topics) : visibleView;
  // Keep the board in place when the target is already visible. Else visit its task or owning topic.
  const locateTask = (taskId: string, sessionId?: string) => {
    const card = !remote && !computers.inbox && shown.kind === "board" && document.querySelector<HTMLButtonElement>(`.board .card[data-task-id="${CSS.escape(taskId)}"]`);
    if (card) {
      card.focus({ preventScroll: true });
      card.scrollIntoView({ block: "nearest", inline: "nearest" });
    } else setView({ kind: "task", taskId, ...(sessionId ? { sessionId } : {}), nav: Date.now() });
  };
  const navState = botsEnabled ? state : { ...state, tasks: state.tasks.filter((task) => !task.botId) };
  const waiting = pendingItems(navState, openDecisions, planning ? proposals : [], (taskId, sessionId) => {
    const task = navState.tasks.find(t => t.id === taskId);
    if (task && !task.remote && (task.managerTaskId || task.responsibilityLinked || task.lead)) goToResponsibility(taskId);
    else locateTask(taskId, sessionId);
  }, id => transitionOut("wb-page", () => {
    setShownView({ kind: "board" });
    requestAnimationFrame(() => document.getElementById(`proposal-${id}`)?.focus());
  }), planeJobs);
  if (paired) {
    const listed = new Set(waiting.map(item => item.id));
    for (const t of navState.tasks) {
      if (t.column === "review" && !t.managerTaskId && !t.finalDelivery?.checking && !t.archivedAt && !t.remote && !listed.has(t.id)) {
        waiting.push({ id: t.id, title: t.title || "未命名任务", detail: "待审阅", pick: () => locateTask(t.id) });
      }
    }
    for (const s of navState.sessions) {
      if (s.taskId || s.archivedAt || !s.topicId || !s.status.startsWith("awaiting")) continue;
      const topic = navState.topics.find(t => t.id === s.topicId && !t.archivedAt);
      if (topic) waiting.push({ id: "topic/" + s.id, title: s.title || topic.title, detail: "专题 · " + topic.title,
        pick: () => setView({ kind: "canvas" }, { kind: "topic", id: topic.id }) });
    }
  }
  // Keep the existing toolbar and expanded navigation counts unchanged.
  const railPending = [...waiting];
  const listedTasks = new Set(waiting.map(item => item.id));
  if (!paired) {
    for (const t of navState.tasks) {
      if (t.column !== "review" || t.managerTaskId || t.finalDelivery?.checking || t.archivedAt || t.remote || t.botId || listedTasks.has(t.id)) continue;
      railPending.push({ id: t.id, title: t.title || "未命名任务", detail: "待审阅", pick: () => setView({ kind: "task", taskId: t.id, nav: Date.now() }) });
    }
  }
  const desk: DeviceDesk = {
    ...computers,
    count: waiting.length + computers.notices.length,
    localItems: waiting,
    countUpdate: !!versions.status?.pending.length,
    managePeers: !!settingsOpen && settingsOpen.page === "devices",
    manage: () => openSettings({ page: "devices" }),
    open: (id, place) => {
      dismissSettings();
      setQuickOpen(false);
      computers.choose(id, place);
    },
  };
  const recent = () => recentSessions(navState, session => {
    if (session.taskId) locateTask(session.taskId, session.id);
    else if (session.topicId) {
      setView({ kind: "canvas" }, { kind: "topic", id: session.topicId });
    }
  });
  const def = views.find((d) => d.kind === shown.kind) as ViewDef<typeof shown.kind> | undefined;
  const leadTopicsBot = botsEnabled ? availableBots.find((bot) => bot.id === leadTopicsBotId) : undefined;
  const content = def?.render(shown as never, ctx);
  // "+ 新任务" over a canvas works as the canvas's own: the task goes into that topic and "←" returns to the canvas.
  const canvasTopic = shown.kind === "canvas" ? shown.topicId ? state.topics.find((item) => item.id === shown.topicId) : canvasTopicFor(scope, state) : undefined;
  // 搜索: a task, a task's session, or a topic's own session (on that topic's canvas).
  const openHit = (hit: SearchHit) => {
    if (hit.kind === "task") setView({ kind: "task", taskId: hit.id, nav: Date.now() });
    else if (hit.kind === "bot") setView({ kind: "bots", botId: hit.id });
    else if (hit.kind === "workspace" || hit.kind === "topic") setView({ kind: "board" }, { kind: hit.kind, id: hit.id });
    else if (hit.kind === "session" && hit.taskId) setView({ kind: "task", taskId: hit.taskId, sessionId: hit.id, nav: Date.now() });
    else if (hit.kind === "session" && hit.topicId) {
      setView({ kind: "canvas" }, { kind: "topic", id: hit.topicId });
    }
  };

  const taskBar: TaskBarMeta | undefined = activeTask && shown.kind === "task" ? (() => {
    const back = backTo(shown.back, views);
    return {
      id: activeTask.id,
      title: activeTask.title,
      backLabel: back.label,
      backKind: back.view.kind,
      onBack: () => openView(back.view),
      ...(activeTask.remote
        ? { remoteLabel: `远程 · ${activeTask.remote.name}` }
        : { projectName: activeTaskWs && !isCommon(activeTaskWs) ? activeTaskWs.name : "未指定项目" }),
      branch: activeTaskBranch,
      topicId: activeTask.topicId,
      ...(activeTaskTopic ? { onOpenTopicCanvas: () => setView(leadCanvasView(activeTaskTopic.id, activeTask.id, undefined, shown)) } : {}),
      source: taskBarSource?.taskId === activeTask.id ? taskBarSource : null,
    };
  })() : undefined;

  const team = shown.kind === "team" ? shown : null;
  const openWorktreesForProject = (workspaceId: string) => openSettings({ page: "worktrees", worktreeProject: workspaceId });

  return (
    <FeaturesProvider settings={settings} disabled={disabled}>
    <MentionTopics.Provider value={state.topics}>
    <MentionNavigation.Provider value={(kind, id) => {
      if (kind === "派工组") openSettings({ page: "routing", routingId: id });
      else if (kind === "机器人" && botsEnabled) openStation(id);
      else if (kind === "项目") setView({ kind: "board" }, { kind: "workspace", id });
      else if (kind === "专题") setView({ kind: "canvas" }, { kind: "topic", id });
      else if (kind === "任务") setView({ kind: "task", taskId: id, nav: Date.now() });
      else if (kind === "会话") {
        const session = state.sessions.find(s => s.id === id);
        if (session?.taskId) setView({ kind: "task", taskId: session.taskId, sessionId: id, nav: Date.now() });
        else if (session?.topicId) setView({ kind: "canvas" }, { kind: "topic", id: session.topicId });
        else showToast({ text: "找不到来源会话，可能已归档或删除。", error: true });
      }
    }}>
    <DeviceContext.Provider value={desk}>
    <TaskBarSourceContext.Provider value={setTaskBarSource}>
    <div className="app">
      {/* Activity preserves local editors and scroll positions while suspending their shortcuts and subscriptions. */}
      <Activity mode={remote ? "hidden" : "visible"}>
      <TopBar
        computer={<ComputerSwitch/>}
        mark={mascot?.src}
        bar={team ? undefined : {
          views, view: shown, scope: pageScope, onView: openView, taskBar,
          onNew: () => setView(canvasTopic ? { kind: "new", topicId: canvasTopic.id, back: { kind: "canvas", topicId: canvasTopic.id } } : { kind: "new" }),
          search: <>
            <TopBarUpdate versions={versions} />
            <div className="wb-search-tools">
              <SearchBox state={navState} onOpen={openHit} deep={live ? { link, bots: availableBots, jump: h => h.topicId ? setView({ kind: "canvas" }, { kind: "topic", id: h.topicId }) : locateTask(h.taskId!,h.sessionId) } : undefined} />
              {paired && <PendingButton mode="toolbar"/>}
            </div>
          </>,
        }}
        onView={setView}
        needs={0}
        activity={<TopBarActivity
          link={link}
          tasks={navState.tasks}
          sessions={navState.sessions}
          workspaces={state.workspaces}
          topics={state.topics}
          decisions={openDecisions}
          proposals={planning ? proposals : []}
          planeJobs={planeJobs}
          bots={availableBots}
          profiles={state.profiles}
          paired={paired}
          peerNotices={paired ? desk.notices.map((n) => ({
            id: n.id,
            peer: n.peer,
            peerName: desk.peers.find((p) => p.peer.id === n.peer)?.peer.name ?? "远程电脑",
            title: n.title,
            detail: n.detail,
            place: n.place,
          })) : undefined}
          focus={focus}
          onOpenDeviceInbox={paired ? () => computers.setInbox(true) : undefined}
          onNavigate={(target) => {
            computers.setInbox(false);
            if (target.kind === "responsibility") {
              goToResponsibility(target.taskId);
            } else if (target.kind === "task") {
              setView({ kind: "task", taskId: target.taskId, ...(target.sessionId ? { sessionId: target.sessionId } : {}), nav: Date.now() });
            } else if (target.kind === "topic") {
              setView({ kind: "canvas" }, { kind: "topic", id: target.topicId });
            } else if (target.kind === "proposal") {
              transitionOut("wb-page", () => {
                setShownView({ kind: "board" });
                requestAnimationFrame(() => document.getElementById(`proposal-${target.proposalId}`)?.focus());
              });
            } else if (target.kind === "peer") {
              desk.open(target.peerId, target.place as never);
            }
          }}
        />}
        scopeName={scopeName}
        scopeExtra={scopeTopic && <TopicProjects key={scopeTopic.id} topic={scopeTopic} tasks={state.tasks} workspaces={state.workspaces} />}
        focus={focus}
        onMarks={() => openMarks(marksTarget())}
        nav={{ ...nav, go }}
        duty={{ on: duty?.items.filter((i) => i.enabled).length ?? 0, total: duty?.items.length ?? 0, running: (duty?.running.length ?? 0) > 0, open: () => setDutyOpen(true) }}
      />
      <DevUiBar link={link} dir={settings?.devUiDir ?? null} />
      <BotActivityProvider enabled={botsEnabled} link={link} live={live} tasks={state.tasks} sessions={state.sessions} planeJobs={planeJobs} leadWork={leadWork} decisions={openDecisions}
        activeBot={workspaceBot?.id} activeTask={shown.kind === "task" ? shown.taskId : undefined}
        openWork={taskId => {
          const task = state.tasks.find(t => t.id === taskId);
          if (task?.managerTaskId || task?.responsibilityLinked) goToResponsibility(taskId);
          else setView({ kind: "task", taskId, nav: Date.now() });
        }}>
      <div className="body">
        <Activity mode={shown.kind === "bots" && !shown.chat && !shown.groupId && !computers.inbox ? "hidden" : "visible"}>
        <ScopeNav
          link={link}
          workspaces={state.workspaces}
          topics={state.topics}
          tasks={state.tasks}
          sessions={state.sessions}
          profiles={state.profiles}
          scope={pageScope}
          live={live}
          teamBoard={teamTasksEnabled ? { open: !!team, toggle: () => setView(team ? fallback ?? { kind: "board" } : { kind: "team" }), badge: teamBadge ?? undefined } : undefined}
          bots={botsEnabled ? {
            current: shown.kind === "bots" || (shown.kind === "task" && (shown.back?.kind === "bots" || state.tasks.some((task) => task.id === shown.taskId && task.botId))),
            ...(shown.kind === "bots" ? { botId: shown.botId, groupId: shown.groupId } : {}),
            ...(shown.kind === "task" ? { taskId: shown.taskId, sessionId: shown.sessionId, botId: shown.botWorkspace } : {}),
            open: (pick) => setView({ kind: "bots", ...pick }),
            openChat: (taskId, sessionId, botId, workspace) => setView({ kind: "task", taskId, sessionId, back: { kind: "bots", botId }, nav: Date.now(), ...(workspace ? { botWorkspace: botId } : {}) }),
            openSettings: (botId) => openSettings({ page: "bots", botId }),
            openLeadTopics: setLeadTopicsBotId,
          } : undefined}
          shortcuts={<>
            <ShortcutMenu label="最近会话" icon={<RecentGlyph />} items={recent} empty="还没有最近会话" />
            {paired && <PendingButton mode="sidebar"/>}
          </>}
          onScope={(s) => transitionOut("wb-page", () => {
            computers.setInbox(false);
            setScope(s);
            // Apply a fast second click to the view already queued by the first one.
            setShownView(current => ({ kind: s.kind === "topic" && current.kind === "canvas" ? "canvas" : "board" }));
          })}
          decisions={openDecisions}
          activeSession={{
            onTask: taskId => setView({ kind: "task", taskId, nav: Date.now() }),
            pending: paired ? [...railPending, ...desk.notices.map(n => ({
              id: "peer/" + n.id, title: n.title, detail: [desk.peers.find(p => p.peer.id === n.peer)?.peer.name, n.detail].filter(Boolean).join(" · "),
              pick: () => desk.open(n.peer, n.place),
            }))] : railPending,
            taskId: shown.kind === "task" ? shown.taskId : undefined,
            sessionId: shown.kind === "task" ? shown.sessionId : undefined,
            onOpen: (session) => {
              if (session.taskId) setView({ kind: "task", taskId: session.taskId, sessionId: session.id, nav: Date.now() });
              else if (session.topicId) {
                setView({ kind: "canvas" }, { kind: "topic", id: session.topicId });
              }
            },
          }}
          onSettings={() => openSettings()}
          hasUpdate={!!versions.status?.pending.length}
          onOpenWorktrees={openWorktreesForProject}
          // 全景 (11-04): from the left column, not a tab; a task opened from it counts as in it.
          panorama={views.some((d) => d.kind === "panorama") ? { current: shown.kind === "panorama" || ("back" in shown && shown.back?.kind === "panorama"), open: () => setView({ kind: "panorama" }) } : undefined}
        />
        </Activity>
        <div className="main-col">
          {/* A page that fails to render says so; the title bar, the left column and the sessions carry on. */}
          {computers.inbox && <DeviceInbox/>}
          <Activity mode={computers.inbox ? "hidden" : "visible"}>
          {botsEnabled && !remote && !computers.inbox && <>
            <BotActions context={ctx} onCanvas={(topicId, taskId, attention) => setView(leadCanvasView(topicId, taskId, attention, shown))} link={link} live={live} bots={availableBots} tasks={state.tasks} sessions={state.sessions} workspaces={state.workspaces} profiles={state.profiles}
              onTask={(taskId, sessionId) => setView({ kind: "task", taskId, sessionId, nav: Date.now() })} onChat={(bot, session) => setView(botConversationView(bot, session))} onGroup={groupId => setView({ kind: "bots", groupId })} />
            <WatchLayer link={link} bots={availableBots} tasks={state.tasks} sessions={state.sessions} topicId={canvasTopic?.id}
              taskId={shown.kind === "task" ? shown.taskId : undefined} sessionId={shown.kind === "task" ? shown.sessionId : undefined}
              onTask={(taskId, sessionId) => setView({ kind: "task", taskId, sessionId, nav: Date.now() })} />
          </>}
          <main className="main">
            <PaneBoundary resetKey={team ? "team" : JSON.stringify(shown)}>
              {workspaceBot ? <BotWorkspace key={workspaceBot.id} bot={workspaceBot} context={ctx}
                selectedSession={shown.kind === "task" ? shown.sessionId : undefined}>{content}</BotWorkspace> : content}
            </PaneBoundary>
          </main>
          </Activity>
        </div>
      </div>
      </BotActivityProvider>
      </Activity>
      {remote && <DesktopWorkspace key={desk.selected} focus={focus} mark={mascot?.src} views={views.filter(v => v.kind === "board")}
        settingsOpen={!!settingsOpen} settings={() => openSettings()}/>}
      <HostErrorToast />
      {!settingsOpen && !team && <UpdateNotice versions={versions} open={() => openSettings({ page: "maintenance" })} />}
      {leadTopicsBot && <BotLeadTopicsDialog bot={leadTopicsBot} sessions={state.sessions} canAppoint={live} onClose={() => setLeadTopicsBotId(undefined)} directory={{
        link, tasks: state.tasks, topics: state.topics, profiles: state.profiles, workspaces: state.workspaces, bots: availableBots, decisions: openDecisions,
        onTask: (taskId, sessionId) => { setLeadTopicsBotId(undefined); setView({ kind: "task", taskId, sessionId, back: shown, nav: Date.now() }); },
        onCanvas: (topicId, taskId, attention) => { setLeadTopicsBotId(undefined); setView(leadCanvasView(topicId, taskId, attention, shown)); },
      }} />}
      {settingsOpen && settingsDialog && (
        <ToolVersionContext.Provider value={versions}>
        <SettingsDialog
          key={settingsOpen.key}
          link={link}
          state={state}
          settings={settings}
          {...settingsDialog}
          currentSessionId={shown.kind === "task" ? shown.sessionId : undefined}
          onOpenTask={(taskId, sessionId) => {
            dismissSettings();
            setView({ kind: "task", taskId, ...(sessionId ? { sessionId } : {}), nav: Date.now() });
          }}
          onOpenBotChat={(session) => {
            if (!session.taskId) return;
            dismissSettings();
            const owner = state.tasks.find((task) => task.id === session.taskId)?.botId;
            setView({ kind: "task", taskId: session.taskId, sessionId: session.id, back: botsEnabled ? { kind: "bots", botId: owner } : { kind: "board" },
              ...(botsEnabled && owner ? { botWorkspace: owner } : {}), nav: Date.now() });
          }}
        />
        </ToolVersionContext.Provider>
      )}
      {dutyOpen && (
        <DutyDialog
          link={link}
          state={state}
          onClose={() => setDutyOpen(false)}
          onOpenBot={botsEnabled ? (id) => { setDutyOpen(false); openStation(id); } : undefined}
          onOpenTask={(taskId, sessionId) => {
            setDutyOpen(false);
            setView({ kind: "task", taskId, ...(sessionId ? { sessionId } : {}), nav: Date.now() });
          }}
          onSettings={() => {
            setDutyOpen(false);
            openSettings({ page: "duty" });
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
          onClose={() => transitionOut("wb-quick", () => setQuickOpen(false))}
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
    </TaskBarSourceContext.Provider>
    </DeviceContext.Provider>
    </MentionNavigation.Provider>
    </MentionTopics.Provider>
    </FeaturesProvider>
  );
}
