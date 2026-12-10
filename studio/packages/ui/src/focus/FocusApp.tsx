import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { remoteHeldTasks, type Session, type StateSnapshot, type Task } from "@amo-studio/protocol";
import { BotAvatar } from "../bots/BotAvatar.js";
import { botChatName, unreadBotHomes, useBots } from "../bots/roster.js";
import { useHostState } from "../host/useHostState.js";
import { needsPerson } from "../lib/status.js";
import { noteFocusJump } from "../lib/focusJump.js";
import { toggleTheme } from "../lib/theme.js";
import { hangsUnderOf, interruptedSince, noteSeen, runningSubs, subsByParent, unseenSessions, useSessionSeen, withGrants } from "../lib/sessionSeen.js";
import { DecisionCard, decisionAudienceLabel, useOpenDecisions } from "../collab/DecisionPanel.js";
import { planeBotStatus } from "../teamtasks/PlaneBot.js";
import { planeBotArchiveReason, planeBotNeedsAttention, planeBotTaskIds, usePlaneBotAttention } from "../teamtasks/planeBotAttention.js";
import { usePendingProposals } from "../planning/ProposalsPanel.js";
import { useTaskPlans } from "../taskplans/TaskPlans.js";
import { RelayCard, useRelays } from "../relays/Relays.js";
import { TeamSendCard, useTeamSends } from "../teamrelay/TeamRelay.js";
import { useWaitingQuestionList } from "../canvas/useCallouts.js";
import { workflowRoots } from "../canvas/useTaskFlow.js";
import { useSettings } from "../settings/useSettings.js";
import { ANGRY_AFTER_MS, attentionKeys, longestWait, PASSTHROUGH_INTERACTIVE, pruneSeen, trackFirstSeen, readFocusLocked, readFocusPassthrough, shouldAlert, writeFocusLocked, writeFocusPassthrough } from "./attention.js";
import { PixelBot, type BotMood } from "./PixelBot.js";
import { usePetSkin } from "./petSkin.js";
import { FocusEntry, isToReview, summary, TO_REVIEW } from "./FocusEntry.js";
import { LeadCard, PinButton, PinnedEntry, WAITING_SUBS, WorkingEntry } from "./FocusWorking.js";
import { groupWorkingTasks, type WorkingItem, type WorkingLead } from "./workingTasks.js";
import { sessionWord, StatusWord, type Tone } from "./StatusWord.js";
import { ALSO_MINE_KEY, PINNED_KEY, pinnedSession, SUBS_OPEN_KEY } from "./pins.js";
import { useStoredIds } from "../lib/storedIds.js";
import { historyRows, readHistory, updateHistory, writeHistory, type Attention, type FocusRecord } from "./history.js";
import { relativeTime, SESSION_LOOK } from "../lib/status.js";
import { FocusSettings, ICON, type SettingItem } from "./FocusSettings.js";
import { useWindowShape } from "./windowShape.js";
import { useRemote } from "../remote/remote.js";
import { FocusPairRequest } from "./FocusPairRequest.js";
import { FocusTaskRequest } from "./FocusTaskRequest.js";
import { decisionNeedsPerson, replyNeedsPerson } from "./managedAttention.js";
import { focusCanvasTarget } from "../bots/lead-navigation.js";
import { useLeadAttention } from "./leadAttention.js";
import "./focus.css";

export { isToReview, latestSnippet, summary } from "./FocusEntry.js";

// The Focus window: "what needs me right now". Lists sessions waiting for approval or review, newest first; one entry
// opens to show its latest content, approvals can be granted in place, everything else goes back to the workbench.
// S14-J: while something new needs the person the panel glows and a pixel robot dances above it until they look.
// 2026-10-15: the window takes clicks wherever Focus draws (it tells the main process its shape); 「Focus 设置」 is a
// small box with × — 移动位置 / 锁定位置 / 点击穿透 / 收起 / 打开 Studio / 隐藏.
// 2026-11-06: the user chose the sun as a light/dark theme switch; Focus settings stay on right-click.
// 2026-10-15 evening: also sessions whose reply ended (「回复完了」) or that failed since the person last looked at them
// in the main window (lib/sessionSeen.ts); clicking one here counts as looking too.
// Later that evening: two kinds only — 事 (approvals, questions, decisions, proposals, failures) and 完成待审核 (a reply
// that ended unseen, or a session waiting for review). The robot says how many of each; it is green when all that is
// new is finished work. Left unacknowledged for 5 minutes it gets angry and flies about the screen in a window of its
// own (app/src/bot-window.ts) until clicked or dealt with; 「Focus 设置」→「机器人动作测试」 plays every mood once.

export function needsMe(state: StateSnapshot): Session[] {
  return state.sessions
    .filter((s) => !s.archivedAt && needsPerson(s.status))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

const NO_LINK = { url: "", token: "" };
const BOT_REPLY = { label: "有新回复", dot: "var(--primary)", text: "var(--primary)" };

export function FocusApp() {
  const host = useHostState();
  const [compact, setCompact] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  // The entry folded by a click on its title: it stays folded (the newest otherwise opens by itself, 2026-10-26).
  const [folded, setFolded] = useState<string | null>(null);
  const [locked, setLocked] = useState(readFocusLocked);
  const [moving, setMoving] = useState(false);
  const [pop, setPop] = useState(false);
  const [passthrough, setPassthrough] = useState(readFocusPassthrough);
  const dragPointer = useRef<number | null>(null);
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set());
  const decisions = useOpenDecisions(host.kind === "ready" ? host.link : NO_LINK);
  const pending = usePendingProposals(host.kind === "ready" ? host.link : NO_LINK);
  const settings = useSettings(host.kind === "ready" ? host.link : NO_LINK);
  const botsEnabled = settings?.botsEnabled !== false;
  const bots = useBots(host.kind === "ready" ? host.link : NO_LINK);
  const planeJobs = usePlaneBotAttention(host.kind === "ready" && settings?.teamTasksEnabled === true && botsEnabled ? host.link : null);
  const planeNeeds = planeJobs.filter(planeBotNeedsAttention);
  const planeWorkers = planeBotTaskIds(planeJobs);
  // Scheduler proposals belong to the planning feature (设置 → 功能).
  const proposals = settings?.disabledFeatures.includes("planning") ? [] : pending;
  // 拆任务提案 (stage 16): a 主控 waits for the person to accept or dismiss them.
  const plans = useTaskPlans(host.kind === "ready" ? host.link : NO_LINK).filter((p) => p.state === "open");
  // 传话 (stage 16): answered here in place, like an approval.
  const relays = useRelays(host.kind === "ready" ? host.link : NO_LINK).filter((r) => r.state === "pending");
  // 会话里用中转 (2026-10-30): a session wants to ask someone on the team; it waits for the person.
  const teamSends = useTeamSends(host.kind === "ready" ? host.link : null).filter((s) => s.state === "pending");
  // 画布审阅 (2026-10-27): topics whose canvas has questions waiting for the person, oldest question first.
  const questionsByTopic = useWaitingQuestionList(host.kind === "ready" ? host.link : null);
  // 远程 (2026-10-29): someone asks to pair with this computer — answered here, like an approval.
  const remote = useRemote(host.kind === "ready" ? host.link : null);
  const pairAsks = remote?.incoming ?? [];
  // 远程 step 4: another computer asks this one to run a task.
  const taskAsks = remote?.taskRequests ?? [];
  // 远程 step 2 (用户 10-28: 提醒只给 B): a task granted to a device that is online (or went less than 5 minutes ago)
  // reminds there, not here. Re-read by the clock too, so 刚失联 turns back into this computer's after 5 minutes.
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    if (!remote?.grants.length) return;
    const t = setInterval(() => setClock(Date.now()), 30_000);
    return () => clearInterval(t);
  }, [remote?.grants.length]);
  const held = remoteHeldTasks(remote, clock);
  // 2026-11-02 (问题 #8): 进行中 and the 运行中 count follow this too — the device that sent the work is the one watching
  // it; 「我也关心」 on the task page (ALSO_MINE_KEY) keeps a task listed here as usual.
  const alsoMine = useStoredIds(ALSO_MINE_KEY);
  const mine = (s: Pick<Session, "taskId">) => !s.taskId || !held.has(s.taskId) || alsoMine.has(s.taskId);
  const canvasAsks = Object.entries(questionsByTopic)
    .filter(([topicId]) => host.kind !== "ready" || host.state.topics.some((t) => t.id === topicId && !t.archivedAt))
    .map(([topicId, w]) => ({ topicId, ...w }))
    .sort((a, b) => a.first.createdAt.localeCompare(b.first.createdAt));

  useWindowShape();
  const skin = usePetSkin();
  // Each press the page sees, so the main process knows no click was dropped (app/src/focus-clicks.ts).
  useEffect(() => {
    const pressed = () => window.amo?.focus?.pressed?.();
    document.addEventListener("pointerdown", pressed, true);
    return () => document.removeEventListener("pointerdown", pressed, true);
  }, []);
  // 点击穿透: the window lets clicks through, and takes them back while the pointer is over a button (the pointer's
  // moves still reach the page). Moving and the settings box always take clicks.
  const through = passthrough && !moving && !pop;
  useEffect(() => {
    // Only changes go out: pointerover fires on every element the pointer crosses.
    let last: boolean | null = null;
    const set = (ignore: boolean) => {
      if (ignore === last) return;
      last = ignore;
      window.amo?.focus?.setIgnoreMouse(ignore);
    };
    if (!through) {
      set(false);
      return;
    }
    set(true);
    const onOver = (e: PointerEvent) => set(!(e.target as Element | null)?.closest?.(PASSTHROUGH_INTERACTIVE));
    document.addEventListener("pointerover", onOver);
    return () => {
      document.removeEventListener("pointerover", onOver);
      set(false);
    };
  }, [through]);
  const finishDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerId !== dragPointer.current) return;
    dragPointer.current = null;
    window.amo?.focus?.drag?.("end");
  };
  // Capture keeps the press and release together even if the pointer goes outside the visible window shape.
  const dragHandle = {
    "data-focus-drag": true,
    onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
      const send = window.amo?.focus?.drag;
      if (!send || event.button !== 0 || !event.isPrimary || (event.target as Element).closest("button")) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      dragPointer.current = event.pointerId;
      send("start", { x: event.clientX, y: event.clientY });
    },
    onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
      if (event.pointerId !== dragPointer.current) return;
      if (event.buttons & 1) window.amo?.focus?.drag?.("move");
      else finishDrag(event);
    },
    onPointerUp: finishDrag,
    onPointerCancel: finishDrag,
    onLostPointerCapture: finishDrag,
  };
  const headDrag = locked || passthrough || moving ? {} : dragHandle;

  const seenHere = useSessionSeen();
  const live = host.kind === "ready" ? host.state : null;
  const leadReviews = useLeadAttention(host.kind === "ready" ? host.link : NO_LINK, live).filter((item) => !planeWorkers.has(item.task.id) && mine({ taskId: item.task.id }));
  // A granted task's sessions: what they had before the grant is not to review here (lib/sessionSeen.ts withGrants).
  const seenData = live ? withGrants(seenHere, live.tasks, live.sessions) : seenHere;
  // 置顶 and which sessions show their subagents (2026-10-21); forgotten once their task or session is gone.
  const pins = useStoredIds(PINNED_KEY);
  const subsOpen = useStoredIds(SUBS_OPEN_KEY);
  const liveTasksId = live ? live.tasks.filter((t) => !t.archivedAt).map((t) => t.id).join("|") : null;
  const liveSessionsId = live ? live.sessions.filter((s) => !s.archivedAt).map((s) => s.id).join("|") : null;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- follows the ids by content
  useEffect(() => void (liveTasksId !== null && pins.keepOnly(new Set(liveTasksId.split("|")))), [liveTasksId]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- follows the ids by content
  useEffect(() => void (liveTasksId !== null && alsoMine.keepOnly(new Set(liveTasksId.split("|")))), [liveTasksId]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- follows the ids by content
  useEffect(() => void (liveSessionsId !== null && subsOpen.keepOnly(new Set(liveSessionsId.split("|")))), [liveSessionsId]);
  const subs = live ? subsByParent(live.sessions) : new Map<string, Session[]>();
  const waiting = live ? needsMe(live).filter((s) => mine(s) && !planeWorkers.has(s.taskId ?? "")) : [];
  const unseen = live ? unseenSessions(live.sessions, seenData).filter((s) => mine(s) && !planeWorkers.has(s.taskId ?? "")) : [];
  const finished = live ? unseen.filter((s) => !waiting.includes(s) && replyNeedsPerson(s, live.tasks, live.sessions)) : [];
  // Seen means reviewed (我知道了, 在工作台打开, or looked at in the workbench) and it leaves at once, open or not
  // (2026-10-26: an entry kept while open looked unreviewed for half an hour after 在工作台打开, then vanished when its
  // title folded it). Opening it here no longer counts as seeing it.
  const list = [...waiting, ...finished];
  const asks = live ? decisions.filter((d) => !planeWorkers.has(d.taskId ?? "") && decisionNeedsPerson(d, live.tasks) && live.sessions.some((s) => s.id === d.sessionId && !s.archivedAt)) : [];
  const leadKeys = leadReviews.map((item) => `result:${item.resultId}`);
  const planeReviews = planeNeeds.filter((job) => job.state === "review" || !!planeBotArchiveReason(job));
  const keys = attentionKeys([...waiting, ...finished], asks.map((d) => d.id), [...proposals.map((p) => p.id), ...plans.map((p) => p.id), ...relays.map((r) => r.id), ...teamSends.map((s) => s.id), ...canvasAsks.map((q) => q.first.id), ...pairAsks.map((r) => r.id), ...taskAsks.map((r) => r.id), ...planeNeeds.map((job) => `plane:${job.id}:${job.state}`), ...leadKeys]);
  const keysId = keys.join("|");
  // Forget what was handled, so it alerts again if it comes back.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- follows the keys by content
  useEffect(() => setSeen((s) => pruneSeen(s, keys)), [keysId]);
  // 历史 (2026-10-20): what needed the person lately, dealt with or not. Only with the Host's state (while it connects
  // nothing is listed, which would mark everything handled).
  const [history, setHistory] = useState<FocusRecord[]>(readHistory);
  const [showHistory, setShowHistory] = useState(false);
  useEffect(() => {
    if (!live) return;
    const now: Attention[] = [
      ...[...waiting, ...finished].map((s) => ({
        key: `s:${s.id}`,
        sessionId: s.id,
        taskId: s.taskId ?? null,
        label: isToReview(s, waiting) ? "完成待审核" : SESSION_LOOK[s.status].label,
      })),
      ...asks.map((d) => ({ key: `d:${d.id}`, sessionId: d.sessionId, taskId: d.taskId ?? null, label: "等你决定" })),
      ...leadReviews.map((item) => ({ key: `result:${item.resultId}`, sessionId: item.sessionId, taskId: item.task.id, label: "待你验收" })),
      ...planeReviews.flatMap((job) => job.botSessionId ? [{ key: `plane:${job.id}:${job.state}`, sessionId: job.botSessionId, taskId: job.botTaskId, label: planeBotStatus(job) }] : []),
    ];
    setHistory((h) => {
      const next = updateHistory(h, now, undefined, (r) => live.sessions.some((s) => s.id === r.sessionId && (s.status === "running" || runningSubs(s.id, subs).length > 0)));
      writeHistory(next);
      return next;
    });
  }, [keysId, !!live]); // eslint-disable-line react-hooks/exhaustive-deps -- follows the keys by content
  const alerting = shouldAlert(keys, seen);
  const toReview = [...waiting, ...finished].filter((s) => isToReview(s, waiting));
  const reviewKeys = new Set(attentionKeys(toReview, [], [...leadKeys, ...planeReviews.map((job) => `plane:${job.id}:${job.state}`)]));
  // Green when everything new is finished work to look at.
  const calm = alerting && keys.every((k) => seen.has(k) || reviewKeys.has(k));
  const needs = waiting.length + finished.length + asks.length + proposals.length + plans.length + relays.length + teamSends.length + canvasAsks.length + pairAsks.length + taskAsks.length + planeNeeds.length + leadReviews.length;
  const reviewCount = toReview.length + leadReviews.length + planeReviews.length;
  const things = needs - reviewCount;

  // How long the oldest unacknowledged thing has waited; the clock ticks while something does.
  const firstSeen = useRef<Map<string, number>>(new Map());
  firstSeen.current = trackFirstSeen(firstSeen.current, keys, Date.now());
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!alerting) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(t);
  }, [alerting]);
  const waited = longestWait(keys, seen, firstSeen.current, now);
  // 「机器人动作测试」: alert, calm, then angry and flying, a few seconds each.
  const [demo, setDemo] = useState<BotMood | null>(null);
  useEffect(() => {
    if (!demo) return;
    const t = setTimeout(() => setDemo(demo === "alert" ? "calm" : demo === "calm" ? "angry" : null), demo === "angry" ? 10_000 : 2500);
    return () => clearTimeout(t);
  }, [demo]);
  const flyMessage = moving
    ? ""
    : demo
      ? demo === "angry"
        ? "生气了！（测试，点我停下）"
        : ""
      : alerting && waited >= ANGRY_AFTER_MS
        ? `${summary(things, reviewCount)}，等你 ${Math.floor(waited / 60_000)} 分钟了！`
        : "";
  useEffect(() => {
    if (flyMessage) window.amo?.focus?.fly?.(flyMessage);
    else window.amo?.focus?.land?.();
  }, [flyMessage]);
  useEffect(() => () => window.amo?.focus?.land?.(), []);
  // The flying robot was clicked: it landed; open what needs the person (or end the test).
  const caught = useRef(() => {});
  useEffect(() => window.amo?.focus?.onBotCaught?.(() => caught.current()), []);
  const acknowledge = () => setSeen(new Set(keys));

  const togglePassthrough = () => {
    writeFocusPassthrough(!passthrough);
    setPassthrough(!passthrough);
  };
  const toggleLock = () => {
    writeFocusLocked(!locked);
    setLocked(!locked);
    if (!locked) setMoving(false);
  };

  if (host.kind !== "ready") {
    return (
      <div className="focus-root">
        <div className="focus-panel">
          <div className="focus-head" {...headDrag}>
            <span className="focus-name">Focus</span>
            <span className="focus-dim">{host.kind === "connecting" ? "正在连接 Host…" : "未连接 Host"}</span>
          </div>
        </div>
      </div>
    );
  }

  const { state, link } = host;
  const tasks = new Map(state.tasks.map((task) => [task.id, task]));
  const taskOf = (s: Session) => s.taskId ? tasks.get(s.taskId) : undefined;
  const roots = workflowRoots(state.tasks);
  const planeByRoot = new Map(planeJobs.flatMap((job) => job.rootTaskId ? [[job.rootTaskId, job] as const] : []));
  const botsById = new Map(bots.map((bot) => [bot.id, bot]));
  const botIdsByTask = new Map(bots.map((bot) => [bot.taskId, bot.id]));
  const planeBotId = (job: (typeof planeJobs)[number]) => tasks.get(job.botTaskId)?.botId ?? botIdsByTask.get(job.botTaskId) ?? job.botTaskId;
  const leadTerm = (task: Task | undefined) => task?.botLead?.kind === "appointed" ? task.botLead.term : undefined;
  const botRoot = (taskId: string | null | undefined) => {
    const rootId = taskId ? roots.get(taskId) : null;
    const root = rootId ? tasks.get(rootId) : undefined;
    return botsEnabled && root && (root.botLead?.kind === "appointed" || planeByRoot.has(root.id)) ? root : undefined;
  };
  const botIdForTask = (taskId: string | null | undefined) => {
    if (!taskId) return;
    const task = tasks.get(taskId);
    const root = botRoot(taskId);
    const job = root && planeByRoot.get(root.id);
    return task?.botId ?? task?.executorBot?.id ?? leadTerm(root)?.botId ?? (job && planeBotId(job));
  };
  const localSessions = state.sessions.filter((s) => {
    if (s.archivedAt || !mine(s)) return false;
    const task = taskOf(s);
    // The originating task can be running while it handles a Bot reply. replyNeedsPerson still skips the completed relay.
    return !task?.botId || (botsEnabled && !task.archivedAt);
  });
  const workingRoots = new Map<string, Task>();
  for (const session of localSessions) {
    const root = botRoot(session.taskId);
    if (root && mine({ taskId: root.id }) && session.status === "running") workingRoots.set(root.id, root);
  }
  for (const [rootId, job] of planeByRoot) {
    const root = botRoot(rootId);
    if (root && mine({ taskId: rootId }) && (job.state === "planning" || job.state === "starting" || job.state === "executing" || job.state === "sending")) workingRoots.set(rootId, root);
  }
  const progressSessions = localSessions.filter((s) => !botRoot(s.taskId));
  const workingSubs = subsByParent(state.sessions.filter((s) => !botRoot(s.taskId)));
  const running = progressSessions.filter((s) => s.status === "running").length + workingRoots.size;
  // 置顶 (2026-10-21): one session of each pinned task, on top; listed nowhere else. Its task's other sessions do not
  // show under 进行中 either (10-22).
  const pinned = pins.ids.flatMap((id) => {
    const task = state.tasks.find((t) => t.id === id && !t.archivedAt);
    const session = task && !botRoot(task.id) && pinnedSession(task, state.sessions);
    return session ? [session] : [];
  });
  const isPinned = (s: Session) => pinned.includes(s);
  const pinnedTask = (s: Session) => !!s.taskId && pinned.some((p) => p.taskId === s.taskId);
  const botReplies = botsEnabled ? unreadBotHomes(bots, tasks, unseen) : [];
  const unreadBotSessions = new Set(botReplies.map(({ session }) => session.id));
  const latestBotReply = botReplies[0]?.session;
  // 进行中 (2026-10-20): what is working now, so the open panel tells what goes on, not only what waits. Also a session
  // waiting for subagents of its own (2026-10-21).
  const under = hangsUnderOf(state.sessions);
  const working = progressSessions
    .filter((s) => s.kind !== "sub" && !under(s) && (s.status === "running" || runningSubs(s.id, workingSubs).length > 0) && !needsPerson(s.status) && !pinnedTask(s))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const shown = list.filter((s) => !isPinned(s));
  const openId = open && shown.some((s) => s.id === open) ? open : shown[0] && shown[0].id !== folded ? shown[0].id : null;
  const pinOf = (s: Session) => (s.taskId ? () => pins.toggle(s.taskId!) : undefined);
  const toggleSubs = (s: Session) => () => subsOpen.toggle(s.id);
  const title = (s: Session) => taskOf(s)?.title || "未命名任务";
  /** A line on what the task is about: its 说明, else the session's name. */
  const brief = (s: Session) => taskOf(s)?.description?.split("\n").find((l) => l.trim())?.trim() || s.title || "会话";
  const botChat = (s: Session) => {
    const botId = taskOf(s)?.botId;
    if (!botId) return;
    const bot = botsById.get(botId);
    const name = bot?.name || title(s);
    const chat = bot ? botChatName(s, bot.homeSessionId) : s.title || "未命名聊天";
    return { title: `${name} · ${chat}`, avatar: <BotAvatar name={name} avatar={bot?.avatar} /> };
  };
  const goTo = (sessionId: string, taskId: string | null | undefined) => void window.amo?.openInWorkbench?.({ ...(taskId ? { taskId } : {}), sessionId });
  /** To deal with it there: the workbench offers 「按 ↑ 回到本轮回复开始」 (lib/focusJump.ts). */
  const goToDeal = (sessionId: string, taskId: string | null | undefined) => {
    noteFocusJump(sessionId);
    goTo(sessionId, taskId);
  };
  const goToBot = (job: (typeof planeNeeds)[number]) => void window.amo?.openInWorkbench?.({ taskId: job.botTaskId, ...(job.botSessionId ? { sessionId: job.botSessionId } : {}) });
  const goToLead = (item: (typeof leadReviews)[number]) => void window.amo?.openInWorkbench?.(focusCanvasTarget(item.task.topicId!, item.task.id, { resultId: item.resultId }));
  const goToDecision = (decision: (typeof asks)[number]) => {
    const task = state.tasks.find((item) => item.id === decision.taskId);
    if (task?.botLead?.kind === "appointed" && task.topicId) void window.amo?.openInWorkbench?.(focusCanvasTarget(task.topicId, task.id, { decisionId: decision.id }));
    else goToDeal(decision.sessionId, decision.taskId);
  };

  // These rows have different actions and status labels, but share the same Bot identity across sources.
  const botRows = new Map<string, ReactNode[]>();
  const addBotRow = (botId: string, row: ReactNode) => {
    const rows = botRows.get(botId);
    if (rows) rows.push(row);
    else botRows.set(botId, [row]);
  };
  for (const { bot, session } of botReplies) {
    if (isPinned(session)) continue;
    addBotRow(bot.id, <div key={session.id} className="focus-entry" data-tone="reply" data-testid="focus-bot-reply">
      <button type="button" className="focus-row" title="在工作台打开机器人主聊天" onClick={() => goTo(session.id, session.taskId)}>
        <BotAvatar name={bot.name} avatar={bot.avatar} size={32} />
        <span className="focus-row-text"><span className="focus-title">{bot.name} · 主聊天</span></span>
        <span className="focus-reply-label">{ICON.reply}{BOT_REPLY.label}</span>
      </button>
    </div>);
  }
  for (const root of workingRoots.values()) {
    const term = leadTerm(root);
    const job = planeByRoot.get(root.id);
    const botId = term?.botId ?? (job && planeBotId(job)) ?? root.id;
    const bot = botsById.get(botId);
    const name = bot?.name ?? job?.botName ?? term?.name ?? "机器人";
    const topic = state.topics.find((item) => item.id === root.topicId && !item.archivedAt);
    const open = () => {
      if (topic) void window.amo?.openInWorkbench?.(focusCanvasTarget(topic.id, root.id));
      else if (job) goToBot(job);
      else void window.amo?.openInWorkbench?.({ taskId: root.id, ...(term?.sessionId ? { sessionId: term.sessionId } : {}) });
    };
    addBotRow(botId, <div key={root.id} className="focus-entry" data-tone="run" data-testid="focus-bot-topic">
      <button type="button" className="focus-row" title={topic ? "在工作台打开专题" : "在工作台打开主控"} onClick={open}>
        <BotAvatar name={name} avatar={bot?.avatar ?? job?.botAvatar ?? term?.avatar} size={32} />
        <span className="focus-row-text"><span className="focus-title">{name}</span><span className="focus-sub">{topic?.title ?? root.title}</span></span>
        <StatusWord tone="run" word="工作中" />
      </button>
    </div>);
  }
  const workingRow = (s: Session, managed = false, leadRole?: string, managedToggle?: ReactNode) => {
    const chat = botChat(s);
    return <WorkingEntry
      key={s.id}
      session={s}
      title={chat?.title ?? title(s)}
      leadRole={leadRole}
      managed={managed}
      managedToggle={managedToggle}
      avatar={chat?.avatar}
      brief={chat ? undefined : brief(s)}
      subs={runningSubs(s.id, workingSubs)}
      subsOpen={subsOpen.has(s.id)}
      onToggleSubs={toggleSubs(s)}
      onPin={pinOf(s)}
      goTo={goTo}
    />;
  };
  const localWorking: Session[] = [];
  for (const s of working) {
    const botId = botIdForTask(s.taskId);
    if (botId) addBotRow(botId, workingRow(s));
    else localWorking.push(s);
  }
  const pinnedTaskIds = new Set(pinned.flatMap((s) => s.taskId ? [s.taskId] : []));
  const workingTasks = groupWorkingTasks(localWorking, tasks, pinnedTaskIds, (task) => {
    // Explicit management only, and no lead card for a task another device or the Bot section is watching.
    const manager = task.managerTaskId && roots.get(task.id) ? tasks.get(task.managerTaskId) : undefined;
    if (manager && mine({ taskId: manager.id }) && !botIdForTask(manager.id)) return manager;
  });
  const leadRole = (task: Task) => task.managerTaskId ? "主控" : "总主控";
  const renderLead = (task: Task, branch?: WorkingLead, header?: (toggle: ReactNode) => ReactNode, tone: Tone = "run") => {
    const managed = branch?.managed ?? [];
    const managedCount = new Set(managed.map((item) => "task" in item ? item.task.id : item.taskId)).size;
    const [main, ...otherSessions] = branch?.sessions ?? [];
    return (
      <LeadCard key={task.id} task={task} managedCount={managedCount} tone={tone} header={header ?? (main && ((toggle) => <>
        {workingRow(main, false, leadRole(task), toggle)}
        {otherSessions.map((s) => workingRow(s, true))}
      </>))}>
        {managed.map((item) => renderWorking(item, true))}
      </LeadCard>
    );
  };
  const renderWorking = (item: WorkingItem, managed = false) => "task" in item ? renderLead(item.task, item) : workingRow(item, managed);
  const regularWorking = workingTasks.items.map((item) => renderWorking(item));
  for (const item of leadReviews) {
    const term = leadTerm(item.task);
    const bot = term && botsById.get(term.botId);
    addBotRow(term?.botId ?? item.task.id, <div key={item.resultId} className="focus-entry" data-tone="ok" data-testid="focus-lead-review">
      <button type="button" className="focus-row" onClick={() => goToLead(item)}>
        <BotAvatar name={term?.name ?? "Bot"} avatar={bot?.avatar ?? term?.avatar} size={32} />
        <span className="focus-row-text"><span className="focus-title">{item.task.title || "未命名目标"}</span><span className="focus-sub">在专题画布查看交付证据</span></span>
      </button>
    </div>);
  }
  for (const job of planeNeeds) {
    const questions = job.state === "awaiting-user" ? decisions.filter((d) => d.taskId === (job.rootTaskId ?? job.taskId) && !d.routedToTaskId
      && state.sessions.some((s) => s.id === d.sessionId && !s.archivedAt)) : [];
    const question = questions.find((d) => d.audience !== "plane-requester") ?? questions.find((d) => d.planeDelivery?.state === "failed") ?? questions[0];
    addBotRow(planeBotId(job), <div key={job.id} className="focus-entry" data-tone="att" data-testid="focus-plane-bot">
      <button type="button" className="focus-row" onClick={() => goToBot(job)}>
        <BotAvatar name={job.botName} avatar={job.botAvatar} size={32} />
        <span className="focus-row-text"><span className="focus-title">{job.botName} · {job.item.number}</span><span className="focus-sub">{question ? decisionAudienceLabel(question) : planeBotStatus(job)} · {job.item.title}</span></span>
      </button>
    </div>);
  }
  const regularAsks: ReactNode[] = [];
  for (const d of asks) {
    const s = state.sessions.find((x) => x.id === d.sessionId)!;
    const row = <div key={d.id} className="focus-entry open" data-tone="att" data-testid="focus-decision">
      <DecisionCard
        link={link}
        decision={d}
        sessionTitle={`${title(s)} · ${s.title || "会话"}`}
        className="focus-detail focus-decision"
        onWriteElsewhere={() => goToDecision(d)}
      />
    </div>;
    const botId = botIdForTask(d.taskId ?? s.taskId);
    if (botId) addBotRow(botId, row);
    else regularAsks.push(row);
  }
  const regularAttention: ReactNode[] = [];
  for (const s of shown) {
    const task = taskOf(s);
    const row = <FocusEntry
      key={s.id}
      link={link}
      session={s}
      title={title(s)}
      leadRole={task?.lead ? leadRole(task) : undefined}
      open={s.id === openId}
      finished={!waiting.includes(s)}
      toReview={isToReview(s, waiting)}
      // Only 我知道了 and 在工作台打开 count as reviewed (2026-10-26).
      onToggle={() => {
        setOpen(s.id === openId ? null : s.id);
        setFolded(s.id === openId ? s.id : null);
      }}
      onDone={() => {
        noteSeen([s.id]);
        setOpen(null);
      }}
      pin={s.taskId ? <PinButton pinned={false} onToggle={() => pins.toggle(s.taskId!)} /> : undefined}
      cut={interruptedSince(s, state.sessions, seenData).length}
    />;
    const botId = botIdForTask(s.taskId);
    if (botId) addBotRow(botId, row);
    else regularAttention.push(row);
  }

  /** The robot and header count open the first thing that needs the person in the workbench. */
  const openFirst = () => {
    acknowledge();
    const s = list[0];
    const d = asks[0];
    if (s) goToDeal(s.id, s.taskId);
    else if (d) goToDecision(d);
    else if (leadReviews[0]) goToLead(leadReviews[0]);
    else if (planeNeeds[0]) goToBot(planeNeeds[0]);
    else if (pairAsks.length || taskAsks.length) void window.amo?.openInWorkbench?.({ settings: "remote" });
    else void window.amo?.openInWorkbench?.({ taskId: "" });
  };
  caught.current = () => (demo ? setDemo(null) : openFirst());
  const slotMood: BotMood = demo && demo !== "angry" ? demo : calm ? "calm" : "alert";
  const slotSay = demo === "alert" ? "1 件事（测试）" : demo === "calm" ? "1 个完成待审核（测试）" : summary(things, reviewCount);
  const rootCalm = demo ? demo === "calm" : calm;

  const panelClass = ["focus-panel", locked ? "locked" : "", moving ? "moving" : "", alerting ? "alerting" : "", passthrough ? "passthrough" : ""].filter(Boolean).join(" ");
  return (
    <div className={rootCalm ? "focus-root calm" : "focus-root"}>
      {(alerting || demo) && !moving && !flyMessage && (
        <div className="focus-bot-slot">
          <PixelBot mood={slotMood} skin={skin} message={slotSay} onClick={demo ? () => setDemo(null) : openFirst} />
        </div>
      )}
      {pop && (
        <FocusSettings
          onClose={() => setPop(false)}
          items={[
            { label: moving ? "完成移动" : "移动位置", icon: ICON.move, disabled: locked, hint: locked ? "先取消锁定位置" : "拖动 Focus 到别处", close: true, onPick: () => setMoving(!moving), testId: "focus-menu-move" },
            { label: "锁定位置", icon: ICON.lock, checked: locked, hint: "锁定后标题栏不能拖动", onPick: toggleLock, testId: "focus-menu-lock" },
            { label: "点击穿透", icon: ICON.through, checked: passthrough, hint: "点在 Focus 上会落到下面的窗口，只有按钮能点", onPick: togglePassthrough, testId: "focus-menu-through" },
            { label: compact ? "展开会话列表" : "收起成一行", icon: compact ? ICON.expand : ICON.collapse, close: true, onPick: () => setCompact(!compact), testId: "focus-menu-compact" },
            { label: "机器人动作测试", icon: ICON.bot, hint: "跳舞、变绿、生气乱飞各演一遍", close: true, onPick: () => setDemo("alert"), testId: "focus-menu-bot" },
            { label: "打开 Studio 主窗口", icon: ICON.window, close: true, onPick: () => void window.amo?.openInWorkbench?.({ show: true }), testId: "focus-menu-open" },
            { label: "主窗口回到屏幕中央", icon: ICON.center, hint: "主窗口拖到屏幕外找不到时：放回 Focus 所在屏幕的正中", close: true, onPick: () => void window.amo?.focus?.centerMain?.(), testId: "focus-menu-center" },
            { label: "隐藏 Focus", icon: ICON.hide, hint: "主窗口顶栏的 Focus 按钮可以再打开", close: true, onPick: () => void window.amo?.focus?.set(false), testId: "focus-menu-hide" },
          ]}
        />
      )}
      <div
        className={panelClass}
        data-testid="focus-panel"
        data-locked={locked}
        data-passthrough={passthrough}
        onContextMenu={(e) => {
          e.preventDefault();
          setPop(true);
        }}
      >
        <div className="focus-head" data-bot-replies={latestBotReply ? "" : undefined} {...headDrag}>
          {/* Always takes clicks (a button, even under 点击穿透): brings the main window forward, where it is. The icon
              and the name are one button (2026-10-19). */}
          <button type="button" className="focus-home" aria-label="打开 AMO 主窗口" title="打开 AMO 主窗口" onClick={() => void window.amo?.openInWorkbench?.({ show: true })} data-testid="focus-home">
            <img src="./icon.svg" alt="" aria-hidden="true" />
            <span className="focus-name">Focus</span>
          </button>
          {needs ? (
            <button type="button" className="focus-needs" title="在工作台打开第一个待处理项" onClick={openFirst} data-testid="focus-needs">需要你 {needs}</button>
          ) : (
            <span className="focus-dim" data-testid="focus-needs">没有待处理</span>
          )}
          <span className="focus-dim">· 运行中 {running}</span>
          {latestBotReply && (
            <button type="button" className="focus-reply-count focus-reply-label" title={`有新回复 ${botReplies.length}，打开最近收到回复的机器人主聊天`} aria-label={`有新回复 ${botReplies.length}`} data-testid="focus-bot-replies" onClick={() => goTo(latestBotReply.id, latestBotReply.taskId)}>
              {ICON.reply}{botReplies.length > 99 ? "99+" : botReplies.length}
            </button>
          )}
          <span className="spacer" />
          {passthrough && (
            <span className="focus-lock" title="点击穿透：只有按钮能点（在 Focus 设置里关掉）" aria-label="点击穿透已开" data-testid="focus-passthrough">
              {ICON.through}
            </span>
          )}
          {locked && (
            <span className="focus-lock" title="位置已锁定（在 Focus 设置里解锁）" aria-label="位置已锁定" data-testid="focus-locked">
              {ICON.lock}
            </span>
          )}
          <button type="button" className="focus-icon" aria-label="切换浅色／深色主题" title="切换浅色／深色主题（右键打开 Focus 设置）" onClick={toggleTheme} data-testid="focus-theme-toggle">
            {ICON.sun}
          </button>
          <button
            type="button"
            className="focus-icon"
            aria-label={compact ? "展开会话列表" : "收起成一行"}
            title={compact ? "展开会话列表" : "收起成一行"}
            onClick={() => setCompact(!compact)}
            data-testid="focus-compact"
          >
            {compact ? ICON.expand : ICON.collapse}
          </button>
        </div>
        {!compact && (needs > 0 || botRows.size > 0 || regularWorking.length > 0 || pinned.length > 0) && (
          <div className="focus-list" onClickCapture={acknowledge}>
            {/* A click here acknowledges the alert, on click rather than on press: the robot going away lets the panel
                grow, which moved the buttons between press and release and lost the click (2026-10-20). */}
            {/* On top: Focus grows upwards from the bottom of the screen, so what starts and stops working here does not
                move the buttons below it (2026-10-20: a decision's buttons jumped as a session finished). */}
            {pinned.length > 0 && (
              <div className="focus-group" data-testid="focus-pinned-group">
                <div className="focus-group-head">置顶 {pinned.length}</div>
                {pinned.map((s) => {
                  const chat = botChat(s);
                  const running = runningSubs(s.id, workingSubs);
                  const review = !waiting.includes(s) && finished.includes(s);
                  const waitsSubs = s.status !== "running" && running.length > 0 && !needsPerson(s.status);
                  const look = unreadBotSessions.has(s.id) ? BOT_REPLY : review && isToReview(s, waiting) ? TO_REVIEW : waitsSubs ? WAITING_SUBS : SESSION_LOOK[s.status];
                  const task = taskOf(s);
                  const row = (managedToggle?: ReactNode) => (
                    <PinnedEntry
                      key={s.id}
                      link={link}
                      session={s}
                      title={chat?.title ?? title(s)}
                      leadRole={task?.lead ? leadRole(task) : undefined}
                      managedToggle={managedToggle}
                      avatar={chat?.avatar}
                      brief={chat ? undefined : brief(s)}
                      look={look}
                      ring={waitsSubs}
                      subs={running}
                      subsOpen={subsOpen.has(s.id)}
                      onToggleSubs={toggleSubs(s)}
                      onUnpin={() => s.taskId && pins.toggle(s.taskId)}
                      detail={waiting.includes(s)}
                      goTo={review || waiting.includes(s) ? goToDeal : goTo}
                    />
                  );
                  const leadBranch = task?.lead ? workingTasks.leads.get(task.id) : undefined;
                  const ownTone = sessionWord(s.status, { toReview: look === TO_REVIEW, waitsSubs }).tone;
                  const pinTone: Tone = ownTone === "wait" && (leadBranch?.managed.length ?? 0) > 0 ? "run" : ownTone;
                  return task?.lead ? renderLead(task, leadBranch, row, pinTone) : row();
                })}
              </div>
            )}
            {botRows.size > 0 && (
              <div className="focus-group" data-testid="focus-bots">
                <div className="focus-group-head">机器人</div>
                {[...botRows.values()].flat()}
              </div>
            )}
            {regularWorking.length > 0 && (
              <div className="focus-group" data-testid="focus-working">
                <div className="focus-group-head">进行中 {regularWorking.length}</div>
                {regularWorking}
              </div>
            )}
            {proposals.length > 0 && (
              // A proposal needs its prompt read (and maybe edited): only the count here, handled on the board.
              <div className="focus-entry" data-tone="att" data-testid="focus-proposals">
                <button type="button" className="focus-row" onClick={() => void window.amo?.openInWorkbench?.({ taskId: "" })}>
                  <StatusWord tone="att" word="提案" />
                  <span className="focus-row-text">
                    <span className="focus-title">{proposals.length} 条调度提案</span>
                    <span className="focus-sub">在工作台处理</span>
                  </span>
                </button>
              </div>
            )}
            {canvasAsks.map((q) => (
              // A question an agent pinned on a canvas card: the workbench opens that canvas with the oldest one open.
              <div key={q.topicId} className="focus-entry" data-tone="att" data-testid="focus-canvas-ask">
                <button type="button" className="focus-row" onClick={() => void window.amo?.openInWorkbench?.({ topicId: q.topicId, calloutId: q.first.id })} title="在工作台打开这个专题的画布，并打开最早的那个问题">
                  <StatusWord tone="att" word="提问" />
                  <span className="focus-row-text">
                    <span className="focus-title">
                      画布问题 · {state.topics.find((t) => t.id === q.topicId)?.title ?? "专题"}
                      {q.count > 1 ? ` · ${q.count} 个` : ""}
                    </span>
                    <span className="focus-sub">{q.first.text}</span>
                  </span>
                </button>
              </div>
            ))}
            {pairAsks.map((r) => (
              <FocusPairRequest key={r.id} link={link} request={r} />
            ))}
            {taskAsks.map((r) => (
              <FocusTaskRequest key={r.id} link={link} request={r} />
            ))}
            {relays.map((r) => (
              <div key={r.id} className="focus-entry open" data-tone="att" data-testid="focus-relay">
                <RelayCard link={link} relay={r} tasks={state.tasks} className="focus-detail focus-relay" />
              </div>
            ))}
            {teamSends.map((s) => {
              const taskId = state.sessions.find((x) => x.id === s.sessionId)?.taskId;
              return (
                <div key={s.id} className="focus-entry open" data-tone="att" data-testid="focus-teamsend">
                  <TeamSendCard link={link} send={s} from={state.tasks.find((t) => t.id === taskId)?.title || undefined} className="focus-detail focus-teamsend teamsend-card" />
                </div>
              );
            })}
            {plans.map((p) => (
              // Read and changed on the 主控's task page (or its topic's canvas): here only that it waits.
              <div key={p.id} className="focus-entry" data-tone="att" data-testid="focus-plan">
                <button type="button" className="focus-row" onClick={() => void window.amo?.openInWorkbench?.({ ...(p.fromTaskId ? { taskId: p.fromTaskId } : {}), sessionId: p.fromSessionId })}>
                  <StatusWord tone="att" word="拆分" />
                  <span className="focus-row-text">
                    <span className="focus-title">拆任务提案 · {p.tasks.length} 个任务</span>
                    <span className="focus-sub">{state.tasks.find((t) => t.id === p.fromTaskId)?.title || "主控"} · {p.summary.split("\n")[0]}</span>
                  </span>
                </button>
              </div>
            ))}
            {regularAsks}
            {regularAttention}
          </div>
        )}
        {!compact && history.length > 0 && (
          <div className="focus-history" data-testid="focus-history">
            <button type="button" className="focus-history-toggle" aria-expanded={showHistory} onClick={() => setShowHistory(!showHistory)} data-testid="focus-history-toggle">
              历史 {historyRows(history).length} {showHistory ? "▴" : "▾"}
            </button>
            {showHistory &&
              historyRows(history).map(({ record: r, count, handled, at }) => {
                const s = state.sessions.find((x) => x.id === r.sessionId);
                const name = s ? title(s) : "（会话已不在）";
                // 置顶 from here too (10-22), while the task is there.
                const task = s?.taskId ? state.tasks.find((t) => t.id === s.taskId && !t.archivedAt) : undefined;
                return (
                  <div key={`${r.key}@${r.at}`} className="focus-entry" data-tone={handled ? "wait" : "att"} data-testid="focus-history-entry" data-handled={handled ? "" : undefined}>
                    <div className="focus-row-line">
                      <button type="button" className="focus-row" disabled={!s} onClick={() => goToDeal(r.sessionId, r.taskId)} title={s ? "在工作台打开" : undefined}>
                        <StatusWord tone={handled ? "done" : "att"} word={handled ? "已办" : "未办"} />
                        <span className="focus-row-text">
                          <span className="focus-title">{name}</span>
                          <span className="focus-sub">
                            {r.label} · {handled ? "已处理" : "未处理"}
                            {count > 1 ? ` · ${count} 次` : ""}
                            {s?.title ? ` · ${s.title}` : ""}
                          </span>
                        </span>
                        <span className="focus-time">{relativeTime(at)}</span>
                      </button>
                      {task && <PinButton pinned={pins.has(task.id)} onToggle={() => pins.toggle(task.id)} />}
                    </div>
                  </div>
                );
              })}
          </div>
        )}
        {moving && (
          // The whole panel is the window's drag area while moving; 完成 is the one thing that is not.
          <div className="focus-move" data-testid="focus-move" {...dragHandle}>
            <span className="focus-move-badge">
              {ICON.move}
              拖动这里移动 Focus
            </span>
            <button type="button" className="focus-move-done" onClick={() => setMoving(false)} data-testid="focus-move-done">
              完成
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

