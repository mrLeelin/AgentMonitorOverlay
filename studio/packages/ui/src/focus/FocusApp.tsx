import { useEffect, useId, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { type DecisionRequest, type ResourceQueueEntry, type Session, type Task } from "@amo-studio/protocol";
import { BotAvatar, BotGroupAvatar } from "../bots/BotAvatar.js";
import { botChatName, groupMembers, unreadBotHomes, useBots } from "../bots/roster.js";
import { openGroupFromFocus, useGroupInbox } from "../bots/groupInbox.js";
import { useHostState } from "../host/useHostState.js";
import { useBotReminders } from "./botReminders.js";
import { useGorillaAttention } from "./gorillaAttention.js";
import { jumpToGorilla } from "../platforms/gorilla/navigation.js";
import { needsPerson } from "../lib/status.js";
import { noteFocusJump } from "../lib/focusJump.js";
import { endedOf, hangsUnderOf, interruptedSince, noteSeen, runningSubs, subsByParent, unseenSessions, useSessionSeen, withGrants } from "../lib/sessionSeen.js";
import { decisionAudienceLabel, useOpenDecisions } from "../collab/DecisionPanel.js";
import { planeBotStatus } from "../teamtasks/PlaneBot.js";
import { planeBotArchiveReason, useWorkOrderAttention } from "../teamtasks/planeBotAttention.js";
import { usePendingProposals } from "../planning/ProposalsPanel.js";
import { useTaskPlans } from "../taskplans/TaskPlans.js";
import { RelayCard, useRelays } from "../relays/Relays.js";
import { useWaitingQuestionList } from "../canvas/useCallouts.js";
import { workflowRoots } from "../canvas/useTaskFlow.js";
import { useSettings } from "../settings/useSettings.js";
import { automationAccess } from "../bots/automationAccess.js";
import { workbenchEntries } from "../shell/entries.js";
import { ANGRY_AFTER_MS, attentionKeys, longestWait, PASSTHROUGH_INTERACTIVE, pruneSeen, trackFirstSeen, readFocusLocked, readFocusPassthrough, shouldAlert, writeFocusLocked, writeFocusPassthrough } from "./attention.js";
import { PixelBot, type BotMood } from "./PixelBot.js";
import { usePetSkin } from "./petSkin.js";
import { FocusEntry, isToReview, summary, TO_REVIEW } from "./FocusEntry.js";
import { LeadCard, PinButton, PinnedEntry, WAITING_SUBS, WorkingEntry } from "./FocusWorking.js";
import { groupWorkingTasks, type WorkingItem, type WorkingLead } from "./workingTasks.js";
import { sessionWord, StatusAnchor, StatusWord, type Tone } from "./StatusWord.js";
import { ALSO_MINE_KEY, PINNED_KEY, pinnedSession, SUBS_OPEN_KEY } from "./pins.js";
import { useStoredIds } from "../lib/storedIds.js";
import { historyRows, readHistory, updateHistory, writeHistory, type Attention, type FocusRecord } from "./history.js";
import { relativeTime, SESSION_LOOK } from "../lib/status.js";
import { FocusSettings, ICON, type SettingItem } from "./FocusSettings.js";
import { useWindowShape } from "./windowShape.js";
import { QueueChip, useResourceQueues } from "../resources/ResourceQueue.js";
import { focusTicketTarget, focusTicketWord, pendingPrompts, replyNeedsPerson } from "./managedAttention.js";
import { focusCanvasTarget } from "../bots/lead-navigation.js";
import { useLeadAttention } from "./leadAttention.js";
import { CheckInfo, checkCategory, useCheckAttention, waitLabel } from "./checkAttention.js";
import "./focus.css";

export { isToReview, latestSnippet, summary } from "./FocusEntry.js";

// The Focus window: "what needs me right now". Lists sessions waiting for approval or review, newest first; one entry
// opens to show its latest content, approvals can be granted in place, everything else goes back to the workbench.
// S14-J: while something new needs the person the panel glows and a pixel robot dances above it until they look.
// 2026-10-15: the window takes clicks wherever Focus draws (it tells the main process its shape); 「Focus 设置」 is a
// small box with × — 移动位置 / 锁定位置 / 点击穿透 / 收起 / 打开 Studio / 隐藏.
// Focus follows the active Studio skin. Its own settings stay on right-click.
// 2026-10-15 evening: also sessions whose reply ended (「回复完了」) or that failed since the person last looked at them
// in the main window (lib/sessionSeen.ts); clicking one here counts as looking too.
// Later that evening: two kinds only — 事 (approvals, questions, decisions, proposals, failures) and 完成待审核 (a reply
// that ended unseen, or a session waiting for review). The robot says how many of each; it is green when all that is
// new is finished work. Left unacknowledged for 5 minutes it gets angry and flies about the screen in a window of its
// own (app/src/bot-window.ts) until clicked or dealt with; 「Focus 设置」→「机器人动作测试」 plays every mood once.

export { needsMe } from "./managedAttention.js";

const NO_LINK = { url: "", token: "" };
const BOT_REPLY = { label: "有新回复", dot: "var(--primary)", text: "var(--primary)" };

type ChatRow = { tone: Tone; render: (nested: boolean) => ReactNode };
type BotRows = { items: ReactNode[]; chats: ChatRow[]; chatIndex: number; name: string };

function BotChatGroup({ name, avatar, chats }: { name: string; avatar: ReactNode; chats: ChatRow[] }) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const tone = (["bad", "att", "done", "reply"] as const).find(t => chats.some(chat => chat.tone === t)) ?? "run";
  const label = { bad: "异常", att: "待决定", done: "待验收", reply: BOT_REPLY.label, run: "" }[tone];
  return (
    <div className="focus-entry focus-chat-group" data-testid="focus-chat-group">
      <div className="focus-row focus-chat-head">
        <span className="focus-avatar-wrap">
          {avatar}
          <span className={`focus-avatar-badge ${tone}`} aria-hidden="true" />
        </span>
        <button type="button" className="focus-chat-toggle" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(!expanded)}>
          <span className="focus-title">{name}</span>
          {label && <StatusWord tone={tone} word={label} />}
          <span className="focus-chat-count">{chats.length} 个对话</span>
          <svg width="14" height="14" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m4.5 3 3 3-3 3" />
          </svg>
        </button>
      </div>
      <div id={id} className="focus-chat-rows" hidden={!expanded}>
        {expanded && chats.map(chat => chat.render(true))}
      </div>
    </div>
  );
}

/** Compact summary for a pending decision row in Focus (2026-12-25: no expanded decision form in Focus). */
export function focusDecisionSummary(decision: Pick<DecisionRequest, "question" | "audience" | "planeDelivery">): {
  sub: string;
  tooltip: string;
} {
  const question = decision.question.replace(/\s+/g, " ").trim();
  const sub = decision.audience === "plane-requester" ? [decisionAudienceLabel(decision), question].filter(Boolean).join(" · ") : question || "等你决定";
  return { sub, tooltip: question ? `${question}（在工作台回答）` : "在工作台回答" };
}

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
  const runningClick = useRef<{ key: string; at: number } | null>(null);
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set());
  const decisions = useOpenDecisions(host.kind === "ready" ? host.link : NO_LINK);
  const pending = usePendingProposals(host.kind === "ready" ? host.link : NO_LINK);
  const settings = useSettings(host.kind === "ready" ? host.link : NO_LINK);
  const queues = useResourceQueues(host.kind === "ready" ? host.link : null, workbenchEntries(settings).unity);
  const botsEnabled = settings?.botsEnabled !== false;
  const { unread: teamReplies, clear: clearTeam, botDeliveries } = useGroupInbox(host.kind === "ready" && botsEnabled ? host.link : NO_LINK);
  const bots = useBots(host.kind === "ready" ? host.link : NO_LINK);
  const planeJobs = useWorkOrderAttention(host.kind === "ready" ? host.link : null, settings);
  const gorilla = useGorillaAttention(host.kind === "ready" ? host.link : null, settings);
  // Scheduler proposals belong to the planning feature (设置 → 功能).
  const proposals = settings?.disabledFeatures.includes("planning") ? [] : pending;
  // 拆任务提案 (stage 16): a 主控 waits for the person to accept or dismiss them.
  const plans = useTaskPlans(host.kind === "ready" ? host.link : NO_LINK).filter((p) => p.state === "open");
  // 传话 (stage 16): answered here in place, like an approval.
  const relays = useRelays(host.kind === "ready" ? host.link : NO_LINK).filter((r) => r.state === "pending");
  // 画布审阅 (2026-10-27): topics whose canvas has questions waiting for the person, oldest question first.
  const questionsByTopic = useWaitingQuestionList(host.kind === "ready" ? host.link : null);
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
  const reviews = useLeadAttention(host.kind === "ready" ? host.link : NO_LINK, live);
  const { waiting, asks, planeNeeds, planeWorkers } = pendingPrompts(live, decisions, planeJobs);
  const leadReviews = reviews.filter((item) => !planeWorkers.has(item.task.id));
  const reminders = useBotReminders(host.kind === "ready" && botsEnabled ? host.link : null, live, bots);
  const checks = useCheckAttention(host.kind === "ready" && botsEnabled && automationAccess(settings).checks ? host.link : null, live, leadReviews, planeWorkers);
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
  // eslint-disable-next-line react-hooks/exhaustive-deps -- follows the ids by content
  useEffect(() => void (liveSessionsId !== null && subsOpen.keepOnly(new Set(liveSessionsId.split("|")))), [liveSessionsId]);
  const subs = live ? subsByParent(live.sessions) : new Map<string, Session[]>();
  const unseen = live ? unseenSessions(live.sessions, seenData).filter((s) => !planeWorkers.has(s.taskId ?? "")) : [];
  const finished = live ? unseen.filter((s) => !queues.sessions.has(s.id) && !waiting.includes(s) && !checks.duplicates(s) && replyNeedsPerson(s, live.tasks, live.sessions, botsEnabled ? bots : undefined)) : [];
  // Seen means reviewed (我知道了, 在工作台打开, or looked at in the workbench) and it leaves at once, open or not
  // (2026-10-26: an entry kept while open looked unreviewed for half an hour after 在工作台打开, then vanished when its
  // title folded it). Opening it here no longer counts as seeing it.
  const list = [...waiting, ...finished];
  const leadKeys = leadReviews.map((item) => `result:${item.resultId}`);
  const planeReviews = planeNeeds.filter((job) => job.state === "review" || !!planeBotArchiveReason(job));
  const gorillaKeys = gorilla.map(({ target }) => `gorilla:${target.kind}:${target.id}`);
  const checkKeys = checks.extra.filter(rows => rows.some(e => !e.seen)).map(rows => rows[0]!.key);
  // 本人待答复和等发起人回复共用 awaiting-user，切换时要重新提醒。
  const planeKeys = planeNeeds.map((job) => `plane:${job.id}:${job.pendingOperation ? "operation" : job.awaitingRequester ? "awaiting-requester" : job.state}`);
  const keys = attentionKeys([...waiting, ...finished], asks.map((d) => d.id), [...proposals.map((p) => p.id), ...plans.map((p) => p.id), ...relays.map((r) => r.id), ...canvasAsks.map((q) => q.first.id), ...planeKeys, ...leadKeys, ...gorillaKeys, ...checkKeys]);
  keys.push(...queues.failures.map((e) => "resource:" + e.failure!.id));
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
  const needs = checks.extra.length + waiting.length + finished.length + asks.length + proposals.length + plans.length + relays.length + canvasAsks.length + planeNeeds.length + leadReviews.length + gorilla.length + queues.failures.length;
  const reviewCount = checks.extra.filter(rows => checkCategory(rows) === "待验收").length + toReview.length + leadReviews.length + planeReviews.length;
  const things = needs - reviewCount;

  // How long the oldest unacknowledged thing has waited; the clock ticks while something does.
  const firstSeen = useRef<Map<string, number>>(new Map());
  firstSeen.current = trackFirstSeen(firstSeen.current, keys, Date.now());
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!needs) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(t);
  }, [needs]);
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
    const connecting = host.kind === "connecting";
    return (
      <div className="focus-root">
        <div className="focus-panel no-body">
          <div className="focus-head" {...headDrag}>
            <span className="focus-home static">
              <img src="./icon.svg" alt="" aria-hidden="true" />
              <span className="focus-name">Focus</span>
            </span>
            <span className={connecting ? "focus-dim focus-conn-status" : "focus-dim focus-conn-status disconnected"}>
              {connecting ? <span className="focus-spinner" aria-hidden="true" /> : <StatusAnchor tone="bad" size="sm" />}
              {connecting ? "正在连接 Host…" : "未连接 Host"}
            </span>
            <span className="spacer" />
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
    return task?.botId ?? task?.holderBot?.id ?? leadTerm(root)?.botId ?? (job && planeBotId(job));
  };
  const localSessions = state.sessions.filter((s) => {
    if (s.archivedAt) return false;
    const task = taskOf(s);
    // The originating task can be running while it handles a Bot reply. replyNeedsPerson still skips the completed relay.
    return !task?.botId || (botsEnabled && !task.archivedAt);
  });
  // Resource queue entries stay as subtle inline chips on their existing cards; only failures surface as attention.
  const queueRank = { acquired: 0, offered: 1, queued: 2, failed: 3 } as const;
  const activeQueues = [...queues.entries]
    .filter((e) => e.state !== "failed")
    .sort((a, b) => queueRank[a.state] - queueRank[b.state] || (a.position ?? 0) - (b.position ?? 0));
  const queueBySession = new Map<string, ResourceQueueEntry>();
  const queueByRoot = new Map<string, ResourceQueueEntry>();
  for (const entry of activeQueues) {
    if (!queueBySession.has(entry.sessionId)) queueBySession.set(entry.sessionId, entry);
    const root = botRoot(entry.taskId);
    if (root && !queueByRoot.has(root.id)) queueByRoot.set(root.id, entry);
  }
  const workingRoots = new Map<string, Task>();
  for (const session of localSessions) {
    const root = botRoot(session.taskId);
    if (root && (session.status === "running" || queueBySession.has(session.id))) workingRoots.set(root.id, root);
  }
  for (const [rootId, job] of planeByRoot) {
    const root = botRoot(rootId);
    if (root && (job.state === "planning" || job.state === "starting" || job.state === "executing" || job.state === "sending")) workingRoots.set(rootId, root);
  }
  // A child can still be running while its lead is asking the person. Show the action on the topic.
  for (const prompt of [...waiting, ...asks]) {
    const root = botRoot(prompt.taskId);
    if (root) workingRoots.delete(root.id);
  }
  const under = hangsUnderOf(state.sessions);
  const progressSessions = localSessions.filter((s) => !botRoot(s.taskId) && s.kind !== "sub" && !under(s));
  const workingSubs = subsByParent(state.sessions.filter((s) => !botRoot(s.taskId)));
  const runningSessions = progressSessions.filter((s) => !needsPerson(s.status) && (s.status === "running" || runningSubs(s.id, workingSubs).length > 0 || queueBySession.has(s.id)));
  const running = runningSessions.length + workingRoots.size;
  // 置顶 (2026-10-21): one session of each pinned task, on top; listed nowhere else. Its task's other sessions do not
  // show under 进行中 either (10-22).
  const pinned = pins.ids.flatMap((id) => {
    const task = state.tasks.find((t) => t.id === id && !t.archivedAt);
    const session = task && !botRoot(task.id) && pinnedSession(task, state.sessions);
    return session ? [session] : [];
  });
  const isPinned = (s: Session) => pinned.includes(s);
  const pinnedTask = (s: Session) => !!s.taskId && pinned.some((p) => p.taskId === s.taskId);
  const botReplies = botsEnabled ? unreadBotHomes(bots, tasks, unseen).map(row => ({ ...row, at: endedOf(row.session), delivery:false })) : [];
  for (const receipt of botDeliveries) {
    const bot = botsById.get(receipt.id);
    if (!bot?.taskId || tasks.get(bot.taskId)?.archivedAt) continue;
    const session = state.sessions.find(s => s.id === (receipt.sessionId ?? bot.homeSessionId) && s.taskId === bot.taskId && !s.archivedAt && s.writer === "workbench");
    if (!session) continue;
    const existing = botReplies.find(r => r.session.id === session.id);
    if (!existing) botReplies.push({ bot, session, at:receipt.createdAt, delivery:true });
    else if (existing.at < receipt.createdAt) { existing.at = receipt.createdAt; existing.delivery = true; }
  }
  botReplies.sort((a,b) => b.at.localeCompare(a.at));
  const unreadBotSessions = new Set(botReplies.map(({ session }) => session.id));
  const latestBotReply = botReplies[0];
  const latestTeam = teamReplies[0];
  const replyCount = teamReplies.length + botReplies.length;
  const openTeam = (team: (typeof teamReplies)[number]) => {
    openGroupFromFocus(link.url, team.id);
    clearTeam(team);
  };
  const openLatestReply = () => {
    if (latestTeam && (!latestBotReply || latestTeam.activityAt > latestBotReply.at)) openTeam(latestTeam);
    else if (latestBotReply) goTo(latestBotReply.session.id, latestBotReply.session.taskId);
  };
  // 进行中 (2026-10-20): what is working now, so the open panel tells what goes on, not only what waits. Also a session
  // waiting for subagents of its own (2026-10-21).
  const working = runningSessions
    .filter((s) => !pinnedTask(s))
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
    return { title: `${name} · ${chat}`, shortTitle: chat, avatar: <BotAvatar botId={botId} name={name} avatar={bot?.avatar} size={28} /> };
  };
  const goTo = (sessionId: string, taskId: string | null | undefined) => void window.amo?.openInWorkbench?.({ ...(taskId ? { taskId } : {}), sessionId });
  /** To deal with it there: the workbench offers 「按 ↑ 回到本轮回复开始」 (lib/focusJump.ts). */
  const goToDeal = (sessionId: string, taskId: string | null | undefined) => {
    reminders.seen(taskId ?? sessionId);
    noteFocusJump(sessionId);
    goTo(sessionId, taskId);
  };
  const goToBot = (job: (typeof planeNeeds)[number]) => void window.amo?.openInWorkbench?.(focusTicketTarget(job));
  const goToLead = (item: (typeof leadReviews)[number]) => {
    reminders.seen(item.task.id);
    if (item.task.commissionedReview || !item.task.topicId) goTo(item.sessionId, item.task.id);
    else void window.amo?.openInWorkbench?.(focusCanvasTarget(item.task.topicId, item.task.id, { resultId: item.resultId }));
  };
  const goToDecision = (decision: (typeof asks)[number]) => {
    const taskId = decision.taskId ?? state.sessions.find((item) => item.id === decision.sessionId)?.taskId;
    const task = taskId ? state.tasks.find((item) => item.id === taskId) : undefined;
    if (task?.botLead?.kind === "appointed" && task.topicId) {
      reminders.seen(task.id);
      void window.amo?.openInWorkbench?.(focusCanvasTarget(task.topicId, task.id, { decisionId: decision.id }));
    }
    else goToDeal(decision.sessionId, taskId);
  };

  // These rows have different actions and status labels, but share the same Bot identity across sources.
  const botRows = new Map<string, BotRows>();
  const rowsFor = (botId: string) => {
    let rows = botRows.get(botId);
    if (!rows) {
      rows = { items: [], chats: [], chatIndex: 0, name: "" };
      botRows.set(botId, rows);
    }
    return rows;
  };
  const addBotRow = (botId: string, row: ReactNode) => rowsFor(botId).items.push(row);
  // Only direct conversations share a disclosure. Keep topics, tickets and decisions independently actionable.
  const addChat = (botId: string, session: Session, tone: Tone, render: ChatRow["render"]) => {
    const rows = rowsFor(botId);
    if (!rows.chats.length) {
      rows.chatIndex = rows.items.length;
      rows.name = botsById.get(botId)?.name || title(session);
    }
    rows.chats.push({ tone, render });
  };
  for (const { bot, session, delivery } of botReplies) {
    if (isPinned(session)) continue;
    const chat = botChatName(session, bot.homeSessionId);
    addChat(bot.id, session, "reply", nested => <div key={session.id} className="focus-entry" data-tone="reply" data-testid="focus-bot-reply">
      <button type="button" className="focus-row" title={"在工作台打开机器人" + chat} onClick={() => goTo(session.id, session.taskId)}>
        {nested ? <StatusAnchor tone="reply" /> : <span className="focus-avatar-wrap">
          <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={28} />
          <span className="focus-avatar-badge reply" aria-hidden="true" />
        </span>}
        <span className="focus-row-text">
          <span className="focus-row-head">
            <span className="focus-title">{nested ? chat : `${bot.name} · ${chat}`}</span>
            <span className="focus-row-right">
              <span className="focus-reply-label">{ICON.reply}{delivery ? "有新交付" : BOT_REPLY.label}</span>
            </span>
          </span>
        </span>
      </button>
    </div>);
  }
  // A reminder is informational. Don't increase the approval/decision count or repeat an existing row.
  const coveredTasks = new Set([...list.map(s => s.taskId), ...leadReviews.map(r => r.task.id), ...asks.map(d => d.taskId),
    ...planeWorkers, ...checks.extra.flatMap(rows => rows.map(e => e.taskId))]);
  for (const row of reminders.rows) {
    if (row.taskId && coveredTasks.has(row.taskId) || row.sessionId && list.some(s => s.id === row.sessionId)) continue;
    addBotRow("reminder:" + row.key, <div key={row.key} className="focus-entry" data-tone="reply" data-testid="focus-bot-reminder">
      <button type="button" className="focus-row" title="查看原任务或会话并标记提醒已读" onClick={() => reminders.open(row)}>
        <StatusAnchor tone="reply" />
        <span className="focus-row-text">
          <span className="focus-row-head">
            <span className="focus-title">{row.title}</span>
            <span className="focus-row-right"><span className="focus-st reply">查看</span></span>
          </span>
          <span className="focus-sub">提醒我 · {row.label}</span>
        </span>
      </button>
    </div>);
  }
  const openWorkingRoot = (root: Task) => {
    const term = leadTerm(root);
    const job = planeByRoot.get(root.id);
    const topic = state.topics.find((item) => item.id === root.topicId && !item.archivedAt);
    if (topic) void window.amo?.openInWorkbench?.(focusCanvasTarget(topic.id, root.id));
    else if (job) goToBot(job);
    else void window.amo?.openInWorkbench?.({ taskId: root.id, ...(term?.sessionId ? { sessionId: term.sessionId } : {}) });
  };
  for (const root of workingRoots.values()) {
    const term = leadTerm(root);
    const job = planeByRoot.get(root.id);
    const botId = term?.botId ?? (job && planeBotId(job)) ?? root.id;
    const bot = botsById.get(botId);
    const name = bot?.name ?? job?.botName ?? term?.name ?? "机器人";
    const topic = state.topics.find((item) => item.id === root.topicId && !item.archivedAt);
    const queue = queueByRoot.get(root.id);
    addBotRow(botId, <div key={root.id} className="focus-entry" data-tone="run" data-testid="focus-bot-topic">
      <div className="focus-row-line">
        <button type="button" className="focus-row" title={topic ? "在工作台打开专题" : "在工作台打开主控"} onClick={() => openWorkingRoot(root)}>
          <span className="focus-avatar-wrap">
            <BotAvatar botId={bot?.id} name={name} avatar={bot?.avatar ?? job?.botAvatar ?? term?.avatar} size={28} />
            <span className="focus-avatar-badge run" aria-hidden="true" />
          </span>
          <span className="focus-row-text">
            <span className="focus-row-head">
              <span className="focus-title">{name}</span>
              {!queue && <span className="focus-row-right"><StatusWord tone="run" word="工作中" /></span>}
            </span>
            <span className="focus-sub">{topic?.title ?? root.title}</span>
          </span>
        </button>
        {queue && <span className="focus-row-controls"><QueueChip entry={queue} /></span>}
      </div>
    </div>);
  }
  const workingRow = (s: Session, { managed, leadRole, managedToggle, nested }: { managed?: boolean; leadRole?: string; managedToggle?: ReactNode; nested?: boolean } = {}) => {
    const chat = botChat(s);
    const holder = managed ? taskOf(s)?.holderBot : undefined;
    const queue = queueBySession.get(s.id);
    return <WorkingEntry
      key={s.id}
      session={s}
      title={(nested ? chat?.shortTitle : chat?.title) ?? title(s)}
      leadRole={leadRole}
      managed={managed}
      managedToggle={managedToggle}
      avatar={nested ? undefined : chat?.avatar ?? (holder && <BotAvatar botId={holder.id} name={holder.name} avatar={holder.avatar} size={24} />)}
      brief={chat ? undefined : holder?.name ?? brief(s)}
      subs={runningSubs(s.id, workingSubs)}
      subsOpen={subsOpen.has(s.id)}
      onToggleSubs={toggleSubs(s)}
      onPin={pinOf(s)}
      badge={queue && <QueueChip entry={queue} />}
      goTo={goTo}
    />;
  };
  // Fold first so a Bot holding a step cannot pull it out of an idle lead's tree.
  const pinnedTaskIds = new Set(pinned.flatMap((s) => s.taskId ? [s.taskId] : []));
  const workingTasks = groupWorkingTasks(working, tasks, pinnedTaskIds, (task) =>
    task.managerTaskId && roots.get(task.id) ? tasks.get(task.managerTaskId) : undefined);
  const leadOrigin = (task: Task) => {
    const origin = task.originBrief;
    if (!origin || origin.workspaceId !== task.workspaceId || origin.taskId === task.id) return;
    const source = tasks.get(origin.taskId);
    if (!source || source.archivedAt || source.remote) return;
    const session = state.sessions.find(s => s.id === origin.sessionId && s.taskId === source.id && !s.archivedAt);
    if (!session || session.workspaceId !== origin.workspaceId) return;
    const chat = botChat(session);
    const label = chat?.title ?? title(session);
    return (
      <button type="button" className="focus-row focus-origin" title={`打开发起会话 · ${label}`} onClick={() => goTo(session.id, source.id)}>
        <span>发起任务</span>{chat?.avatar}<span className="focus-sub">{label}</span>
      </button>
    );
  };
  const leadRole = (task: Task) => task.managerTaskId ? "主控" : "总主控";
  const renderLead = (task: Task, branch?: WorkingLead, header?: (toggle: ReactNode) => ReactNode, tone: Tone = "run") => {
    const managed = branch?.managed ?? [];
    const managedCount = new Set(managed.map((item) => "task" in item ? item.task.id : item.taskId)).size;
    const [main, ...otherSessions] = branch?.sessions ?? [];
    return (
      <LeadCard key={task.id} task={task} origin={leadOrigin(task)} managedCount={managedCount} tone={tone} header={header ?? (main && ((toggle) => <>
        {workingRow(main, { leadRole: leadRole(task), managedToggle: toggle })}
        {otherSessions.map((s) => workingRow(s, { managed: true }))}
      </>))}>
        {managed.map((item) => renderWorking(item, true))}
      </LeadCard>
    );
  };
  const renderWorking = (item: WorkingItem, managed = false) => "task" in item ? renderLead(item.task, item) : workingRow(item, { managed });
  const regularWorking: ReactNode[] = [];
  for (const item of workingTasks.items) {
    const botId = botIdForTask("task" in item ? item.task.id : item.taskId);
    if (botId && !("task" in item) && taskOf(item)?.botId) addChat(botId, item, "run", nested => workingRow(item, { nested }));
    else if (botId) addBotRow(botId, renderWorking(item));
    else regularWorking.push(renderWorking(item));
  }
  const groups: Record<"异常" | "待决定" | "待验收", ReactNode[]> = { 异常: [], 待决定: [], 待验收: [] };
  const GROUP_TONE: Record<keyof typeof groups, Tone> = { 异常: "bad", 待决定: "att", 待验收: "done" };
  const metaOf = (key: string, task: Task | undefined, at?: string, nested = false) => {
    const botId = task && botIdForTask(task.id);
    const project = state.workspaces.find(w => w.id === task?.workspaceId);
    const owner = nested ? undefined : task?.holderBot?.name ?? (botId && botsById.get(botId)?.name);
    return [project?.name, owner, waitLabel(at, now), reminders.byKey.get(task?.id ?? key)?.label].filter(Boolean).join(" · ");
  };
  const grouped = (key: string, task: Task | undefined, category: keyof typeof groups, row: ReactNode) => {
    const botId = task && botIdForTask(task.id);
    if (botId) addBotRow(botId, row);
    else groups[category].push(row);
  };
  const openCheck = (taskId: string) => {
    reminders.seen(taskId);
    void window.amo?.openInWorkbench?.({ taskId });
  };
  const reminderLabel = (taskId: string) => {
    const row = reminders.byKey.get(taskId);
    return row && <span className="focus-reminder-chip" data-testid="focus-merged-reminder">提醒我 · {row.label}</span>;
  };
  for (const e of queues.failures) {
    const task = tasks.get(e.taskId);
    const botId = botIdForTask(e.taskId);
    const bot = botId ? botsById.get(botId) : undefined;
    const row = <div key={"resource:" + e.failure!.id} className="focus-entry" data-tone="bad" data-testid="focus-queue-failure">
      <button type="button" className="focus-row" onClick={() => goTo(e.sessionId, e.taskId)} title={`${e.projectName} · ${e.failure!.reason}，在工作台打开任务`}>
        {bot ? (
          <span className="focus-avatar-wrap">
            <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={28} />
            <span className="focus-avatar-badge bad" aria-hidden="true" />
          </span>
        ) : (
          <StatusAnchor tone="bad" />
        )}
        <span className="focus-row-text">
          <span className="focus-row-head">
            <span className="focus-title">{e.taskTitle}</span>
            <span className="focus-row-right"><StatusWord tone="bad" word="排队异常" /></span>
          </span>
          <span className="focus-sub">{[e.projectName, e.failure!.reason].filter(Boolean).join(" · ")}</span>
        </span>
      </button>
    </div>;
    grouped("resource:" + e.failure!.id, task, "异常", row);
  }
  for (const rows of checks.extra) {
    const e = rows[0]!;
    const category = checkCategory(rows);
    const tone: Tone = category === "异常" ? "bad" : category === "待验收" ? "done" : "att";
    groups[category].push(<div key={e.key} className="focus-entry" data-tone={tone} data-testid="focus-check">
      <button type="button" className="focus-row" onClick={() => openCheck(e.taskId)}>
        <StatusAnchor tone={tone} />
        <span className="focus-row-text">
          <span className="focus-row-head">
            <span className="focus-title">{e.title}</span>
            <span className="focus-row-right"><StatusWord tone={tone} word={category} /></span>
          </span>
          <CheckInfo rows={rows} now={now} />
          {reminderLabel(e.taskId)}
        </span>
      </button>
    </div>);
  }
  for (const item of leadReviews) {
    const term = leadTerm(item.task);
    const ownerId = term?.botId ?? item.task.holderBot?.id;
    const bot = ownerId ? botsById.get(ownerId) : undefined;
    const records = checks.groups.get("result:" + item.resultId);
    const category = records ? checkCategory(records) : "待验收";
    const tone: Tone = category === "异常" ? "bad" : category === "待验收" ? "done" : "att";
    groups[category].push(<div key={item.resultId} className="focus-entry" data-tone={tone} data-testid="focus-lead-review">
      <button type="button" className="focus-row" onClick={() => goToLead(item)}>
        <span className="focus-avatar-wrap">
          <BotAvatar botId={ownerId} name={term?.name ?? item.task.holderBot?.name ?? "Bot"} avatar={bot?.avatar ?? term?.avatar ?? item.task.holderBot?.avatar} size={28} />
          <span className={`focus-avatar-badge ${tone}`} aria-hidden="true" />
        </span>
        <span className="focus-row-text">
          <span className="focus-row-head">
            <span className="focus-title">{item.task.title || "未命名目标"}</span>
            <span className="focus-row-right"><StatusWord tone={tone} word={category} /></span>
          </span>
          {records ? <CheckInfo rows={records} now={now} /> : <>
            <span className="focus-sub">{item.task.commissionedReview ? "在原任务查看交付证据" : "在专题画布查看交付证据"}</span>
            <span className="focus-meta">{[state.workspaces.find(w => w.id === item.task.workspaceId)?.name, bot?.name ?? item.task.holderBot?.name, waitLabel(item.task.reviewEnteredAt ?? undefined, now)].filter(Boolean).join(" · ")}</span>
          </>}
          {reminderLabel(item.task.id)}
        </span>
      </button>
    </div>);
  }
  for (const job of planeNeeds) {
    const questions = job.state === "awaiting-user" ? decisions.filter((d) => d.taskId === (job.rootTaskId ?? job.taskId) && !d.routedToTaskId
      && state.sessions.some((s) => s.id === d.sessionId && !s.archivedAt)) : [];
    const question = questions.find((d) => d.audience !== "plane-requester") ?? questions.find((d) => d.planeDelivery?.state === "failed") ?? questions[0];
    const word = focusTicketWord(job);
    const tone: Tone = job.state === "failed" && !planeBotArchiveReason(job) ? "bad" : "att";
    addBotRow(planeBotId(job), <div key={job.id} className="focus-entry" data-tone={tone} data-testid="focus-plane-bot">
      <button type="button" className="focus-row" onClick={() => goToBot(job)}>
        <span className="focus-avatar-wrap">
          <BotAvatar botId={tasks.get(job.botTaskId)?.botId ?? botIdsByTask.get(job.botTaskId)} name={job.botName} avatar={job.botAvatar} size={28} />
          <span className={`focus-avatar-badge ${tone}`} aria-hidden="true" />
        </span>
        <span className="focus-row-text">
          <span className="focus-row-head">
            <span className="focus-title">{job.botName} · {job.item.number}</span>
            <span className="focus-row-right"><StatusWord tone={tone} word={word} /></span>
          </span>
          <span className="focus-sub">{job.pendingOperation ? "等待你批准操作" : question ? decisionAudienceLabel(question) : planeBotStatus(job)} · {job.item.title}</span>
        </span>
      </button>
    </div>);
  }
  for (const d of asks) {
    const s = state.sessions.find((x) => x.id === d.sessionId)!;
    const task = tasks.get(d.taskId ?? s.taskId ?? "");
    const chat = botChat(s);
    const botId = task && botIdForTask(task.id);
    const bot = botId ? botsById.get(botId) : undefined;
    const botName = bot?.name ?? leadTerm(botRoot(task?.id))?.name ?? task?.holderBot?.name;
    const botAvatar = bot?.avatar ?? leadTerm(botRoot(task?.id))?.avatar ?? task?.holderBot?.avatar;
    const avatar = chat?.avatar ?? (botId ? <BotAvatar botId={botId} name={botName ?? "Bot"} avatar={botAvatar} size={28} /> : undefined);
    const rowTitle = chat?.title ?? title(s);
    const { sub, tooltip } = focusDecisionSummary(d);
    const meta = metaOf(d.id, task, undefined);
    // 2026-12-25: Focus keeps pending decisions compact like other rows and opens the workbench to answer.
    const row = (
      <div key={d.id} className="focus-entry" data-tone="att" data-testid="focus-decision">
        <button type="button" className="focus-row" title={tooltip} onClick={() => goToDecision(d)}>
          {avatar ? (
            <span className="focus-avatar-wrap">
              {avatar}
              <span className="focus-avatar-badge att" aria-hidden="true" />
            </span>
          ) : (
            <StatusAnchor tone="att" />
          )}
          <span className="focus-row-text">
            <span className="focus-row-head">
              <span className="focus-title">{rowTitle}</span>
              <span className="focus-row-right">
                <StatusWord tone="att" word="决定" />
                <span className="focus-time">{relativeTime(d.createdAt)}</span>
              </span>
            </span>
            <span className="focus-sub">{sub}</span>
            {meta && <span className="focus-meta" title={meta}>{meta}</span>}
          </span>
        </button>
      </div>
    );
    grouped(d.id, task, "待决定", row);
  }
  for (const s of shown) {
    const task = taskOf(s);
    const chat = botChat(s);
    const row = (nested: boolean) => <FocusEntry
      key={s.id}
      link={link}
      session={s}
      title={(nested ? chat?.shortTitle : chat?.title) ?? title(s)}
      avatar={nested ? undefined : chat?.avatar}
      leadRole={task?.lead ? leadRole(task) : undefined}
      meta={metaOf(s.id, task, waiting.includes(s) ? undefined : s.endedAt ?? undefined, nested) || undefined}
      open={s.id === openId}
      finished={!waiting.includes(s)}
      toReview={isToReview(s, waiting)}
      onOpen={() => goToDeal(s.id, s.taskId)}
      // Only 我知道了 and 在工作台打开 count as reviewed (2026-10-26).
      onToggle={() => {
        setOpen(s.id === openId ? null : s.id);
        setFolded(s.id === openId ? s.id : null);
      }}
      onDone={() => {
        reminders.seen(s.taskId ?? s.id);
        noteSeen([s.id]);
        setOpen(null);
      }}
      pin={s.taskId ? <PinButton pinned={false} onToggle={() => pins.toggle(s.taskId!)} /> : undefined}
      cut={interruptedSince(s, state.sessions, seenData).length}
    />;
    const category = s.status === "error" || s.status === "interrupted" ? "异常" : isToReview(s, waiting) ? "待验收" : "待决定";
    if (task?.botId) addChat(task.botId, s, GROUP_TONE[category], row);
    else grouped(s.id, task, category, row(false));
  }

  const botEntries = [...botRows].flatMap(([botId, { items, chats, chatIndex, name }]) => {
    if (!chats.length) return items;
    const entry = chats.length === 1 ? chats[0]!.render(false) : (
      <BotChatGroup key={botId} name={name} avatar={<BotAvatar botId={botId} name={name} avatar={botsById.get(botId)?.avatar} size={28} />} chats={chats} />
    );
    return [...items.slice(0, chatIndex), entry, ...items.slice(chatIndex)];
  });

  /** The robot and header count open the first thing that needs the person in the workbench. */
  const openGorilla = ({ target }: (typeof gorilla)[number]) => jumpToGorilla(link.url, target);
  const openFirst = () => {
    acknowledge();
    const s = list[0];
    const d = asks[0];
    if (s) goToDeal(s.id, s.taskId);
    else if (queues.failures.length) goTo(queues.failures[0]!.sessionId, queues.failures[0]!.taskId);
    else if (d) goToDecision(d);
    else if (leadReviews[0]) goToLead(leadReviews[0]);
    else if (checks.extra[0]) openCheck(checks.extra[0][0]!.taskId);
    else if (planeNeeds[0]) goToBot(planeNeeds[0]);
    else if (gorilla[0]) openGorilla(gorilla[0]);
    else void window.amo?.openInWorkbench?.({ taskId: "" });
  };
  const openNextRunning = () => {
    const targets = new Map<string, () => void>();
    for (const root of workingRoots.values()) targets.set("root:" + root.id, () => openWorkingRoot(root));
    for (const s of [...pinned, ...working, ...runningSessions]) {
      if (!runningSessions.includes(s)) continue;
      targets.set(s.id, () => goTo(s.id, s.taskId));
    }
    if (!targets.size) return;
    // 会话更新可能改变排序，用上一次打开的 ID 定位下一项。
    const keys = [...targets.keys()];
    const last = runningClick.current;
    const at = performance.now();
    const previous = last && at - last.at <= 3000 ? keys.indexOf(last.key) : -1;
    const key = keys[(previous + 1) % keys.length]!;
    runningClick.current = { key, at };
    targets.get(key)!();
  };
  caught.current = () => (demo ? setDemo(null) : openFirst());
  const slotMood: BotMood = demo && demo !== "angry" ? demo : calm ? "calm" : "alert";
  const slotSay = demo === "alert" ? "1 件事（测试）" : demo === "calm" ? "1 个完成待审核（测试）" : summary(things, reviewCount);
  const rootCalm = demo ? demo === "calm" : calm;

  const hasListContent = needs > 0 || teamReplies.length > 0 || botRows.size > 0 || regularWorking.length > 0 || pinned.length > 0;
  const hasBody = !compact && (hasListContent || history.length > 0);
  const denseHead = replyCount > 0 && (locked || passthrough);
  const panelClass = ["focus-panel", compact ? "compact" : "", !hasBody ? "no-body" : "", locked ? "locked" : "", moving ? "moving" : "", alerting ? "alerting" : "", passthrough ? "passthrough" : ""].filter(Boolean).join(" ");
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
        <div className="focus-head" data-bot-replies={replyCount ? "" : undefined} data-dense={denseHead ? "" : undefined} {...headDrag}>
          {/* Always takes clicks (a button, even under 点击穿透): brings the main window forward, where it is. The icon
              and the name are one button (2026-10-19). */}
          <button type="button" className="focus-home" aria-label="打开 AMO 主窗口" title="打开 AMO 主窗口" onClick={() => void window.amo?.openInWorkbench?.({ show: true })} data-testid="focus-home">
            <img src="./icon.svg" alt="" aria-hidden="true" />
            <span className="focus-name">Focus</span>
          </button>
          {needs ? (
            <button type="button" className={rootCalm ? "focus-needs calm" : "focus-needs"} title="在工作台打开第一个待处理项" onClick={openFirst} data-testid="focus-needs">
              <span className="focus-needs-dot" aria-hidden="true" />
              需要你 {needs}
            </button>
          ) : (
            <span className="focus-dim" data-testid="focus-needs">没有待处理</span>
          )}
          {running > 0 ? (
            <button type="button" className="focus-running-pill" title="在工作台打开运行中的会话，3 秒内再次点击切换到下一项" onClick={openNextRunning} data-testid="focus-running">
              <span className="focus-running-dot" aria-hidden="true" />
              运行中 {running}
            </button>
          ) : (
            <span className="focus-dim" data-testid="focus-running">· 运行中 0</span>
          )}
          {replyCount > 0 && (
            <button type="button" className="focus-reply-count focus-reply-label" title={`有新回复 ${replyCount}，打开最近收到回复的聊天`} aria-label={`有新回复 ${replyCount}`} data-testid="focus-bot-replies" onClick={openLatestReply}>
              {ICON.reply}{replyCount > 99 ? "99+" : replyCount}
            </button>
          )}
          <span className="spacer" />
          {passthrough && (
            <span className="focus-lock through" title="点击穿透：只有按钮能点（在 Focus 设置里关掉）" aria-label="点击穿透已开" data-testid="focus-passthrough">
              {ICON.through}
            </span>
          )}
          {locked && (
            <span className="focus-lock" title="位置已锁定（在 Focus 设置里解锁）" aria-label="位置已锁定" data-testid="focus-locked">
              {ICON.lock}
            </span>
          )}
          <button
            type="button"
            className="focus-icon"
            aria-label={compact ? "展开会话列表" : "收起成一行"}
            title={compact ? "展开会话列表（右键打开 Focus 设置）" : "收起成一行（右键打开 Focus 设置）"}
            onClick={() => setCompact(!compact)}
            data-testid="focus-compact"
          >
            {compact ? ICON.expand : ICON.collapse}
          </button>
        </div>
        {!compact && hasListContent && (
          <div className="focus-list" onClickCapture={acknowledge}>
            {/* A click here acknowledges the alert, on click rather than on press: the robot going away lets the panel
                grow, which moved the buttons between press and release and lost the click (2026-10-20). */}
            {/* On top: Focus grows upwards from the bottom of the screen, so what starts and stops working here does not
                move the buttons below it (2026-10-20: a decision's buttons jumped as a session finished). */}
            {pinned.length > 0 && (
              <div className="focus-group" data-testid="focus-pinned-group">
                <div className="focus-group-head"><span>置顶</span> <span className="focus-group-count">{pinned.length}</span></div>
                {pinned.map((s) => {
                  const chat = botChat(s);
                  const running = runningSubs(s.id, workingSubs);
                  const review = !waiting.includes(s) && finished.includes(s);
                  const waitsSubs = s.status !== "running" && running.length > 0 && !needsPerson(s.status);
                  const look = unreadBotSessions.has(s.id) ? BOT_REPLY : review && isToReview(s, waiting) ? TO_REVIEW : waitsSubs ? WAITING_SUBS : SESSION_LOOK[s.status];
                  const task = taskOf(s);
                  const queue = !needsPerson(s.status) ? queueBySession.get(s.id) : undefined;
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
                      badge={queue && <QueueChip entry={queue} />}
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
            {(Object.entries(groups) as Array<[keyof typeof groups, ReactNode[]]>).map(([label, rows]) => rows.length > 0 && <div className="focus-group" key={label} data-testid="focus-check-group">
              <div className={`focus-group-head tone-${GROUP_TONE[label]}`}><span>{label}</span> <span className="focus-group-count">{rows.length}</span></div>{rows}
            </div>)}
            {teamReplies.length > 0 && (
              <div className="focus-group" data-testid="focus-teams">
                <div className="focus-group-head"><span>团队</span> <span className="focus-group-count">{teamReplies.length}</span></div>
                {teamReplies.map(group => <div key={group.id} className="focus-entry" data-tone="reply" data-testid="focus-team-reply">
                  <button type="button" className="focus-row" title={`打开团队聊天 · ${group.name}`} onClick={() => openTeam(group)}>
                    <span className="focus-avatar-wrap"><BotGroupAvatar members={groupMembers(group, bots)} size={21} /></span>
                    <span className="focus-row-text"><span className="focus-row-head">
                      <span className="focus-title">{group.name}</span>
                      <span className="focus-reply-label">{ICON.reply}{group.deliveryAt ? "有新交付" : BOT_REPLY.label}</span>
                    </span></span>
                  </button>
                </div>)}
              </div>
            )}
            {botRows.size > 0 && (
              <div className="focus-group" data-testid="focus-bots">
                <div className="focus-group-head"><span>机器人</span> <span className="focus-group-count">{botEntries.length}</span></div>
                {botEntries}
              </div>
            )}
            {gorilla.length > 0 && (
              <div className="focus-group" data-testid="focus-gorilla">
                <div className="focus-group-head"><span>猩球办公</span> <span className="focus-group-count">{gorilla.length}</span></div>
                {gorilla.map((item) => {
                  const tone: Tone = item.target.kind === "error" ? "bad" : "att";
                  return (
                    <div key={`${item.target.kind}:${item.target.id}`} className="focus-entry" data-tone={tone}>
                      <button type="button" className="focus-row" onClick={() => openGorilla(item)} title={`${item.title} · ${item.detail}`}>
                        <StatusAnchor tone={tone} />
                        <span className="focus-row-text">
                          <span className="focus-row-head">
                            <span className="focus-title">{item.title}</span>
                            <span className="focus-row-right"><StatusWord tone={tone} word={item.word} /></span>
                          </span>
                          <span className="focus-sub">{item.detail}</span>
                        </span>
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
            {regularWorking.length > 0 && (
              <div className="focus-group" data-testid="focus-working">
                <div className="focus-group-head"><span>进行中</span> <span className="focus-group-count">{regularWorking.length}</span></div>
                {regularWorking}
              </div>
            )}
            {proposals.length > 0 && (
              // A proposal needs its prompt read (and maybe edited): only the count here, handled on the board.
              <div className="focus-entry" data-tone="att" data-testid="focus-proposals">
                <button type="button" className="focus-row" onClick={() => void window.amo?.openInWorkbench?.({ taskId: "" })}>
                  <StatusAnchor tone="att" />
                  <span className="focus-row-text">
                    <span className="focus-row-head">
                      <span className="focus-title">{proposals.length} 条调度提案</span>
                      <span className="focus-row-right"><StatusWord tone="att" word="提案" /></span>
                    </span>
                    <span className="focus-sub">在工作台处理</span>
                  </span>
                </button>
              </div>
            )}
            {canvasAsks.map((q) => (
              // A question an agent pinned on a canvas card: the workbench opens that canvas with the oldest one open.
              <div key={q.topicId} className="focus-entry" data-tone="att" data-testid="focus-canvas-ask">
                <button type="button" className="focus-row" onClick={() => void window.amo?.openInWorkbench?.({ topicId: q.topicId, calloutId: q.first.id })} title="在工作台打开这个专题的画布，并打开最早的那个问题">
                  <StatusAnchor tone="att" />
                  <span className="focus-row-text">
                    <span className="focus-row-head">
                      <span className="focus-title">
                        画布问题 · {state.topics.find((t) => t.id === q.topicId)?.title ?? "专题"}
                        {q.count > 1 ? ` · ${q.count} 个` : ""}
                      </span>
                      <span className="focus-row-right"><StatusWord tone="att" word="提问" /></span>
                    </span>
                    <span className="focus-sub">{q.first.text}</span>
                  </span>
                </button>
              </div>
            ))}
            {relays.map((r) => (
              <div key={r.id} className="focus-entry open" data-tone="att" data-testid="focus-relay">
                <RelayCard link={link} relay={r} tasks={state.tasks} className="focus-detail focus-relay" />
              </div>
            ))}
            {plans.map((p) => (
              // Read and changed on the 主控's task page (or its topic's canvas): here only that it waits.
              <div key={p.id} className="focus-entry" data-tone="att" data-testid="focus-plan">
                <button type="button" className="focus-row" onClick={() => void window.amo?.openInWorkbench?.({ ...(p.fromTaskId ? { taskId: p.fromTaskId } : {}), sessionId: p.fromSessionId })}>
                  <StatusAnchor tone="att" />
                  <span className="focus-row-text">
                    <span className="focus-row-head">
                      <span className="focus-title">拆任务提案 · {p.tasks.length} 个任务</span>
                      <span className="focus-row-right"><StatusWord tone="att" word="拆分" /></span>
                    </span>
                    <span className="focus-sub">{state.tasks.find((t) => t.id === p.fromTaskId)?.title || "主控"} · {p.summary.split("\n")[0]}</span>
                  </span>
                </button>
              </div>
            ))}
          </div>
        )}
        {!compact && history.length > 0 && (
          <div className="focus-history" data-testid="focus-history" data-open={showHistory || undefined}>
            <button type="button" className="focus-history-toggle" aria-expanded={showHistory} onClick={() => setShowHistory(!showHistory)} data-testid="focus-history-toggle">
              <span className="focus-history-label">
                {ICON.history}
                <span>历史</span>
                <span className="focus-history-count">{historyRows(history).length}</span>
              </span>
              <span className="focus-history-chevron" aria-hidden="true">{ICON.collapse}</span>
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
                        <StatusAnchor tone={handled ? "wait" : "att"} />
                        <span className="focus-row-text">
                          <span className="focus-row-head">
                            <span className="focus-title">{name}</span>
                            <span className="focus-row-right">
                              <StatusWord tone={handled ? "wait" : "att"} word={handled ? "已办" : "未办"} />
                              <span className="focus-time">{relativeTime(at)}</span>
                            </span>
                          </span>
                          <span className="focus-sub">
                            {r.label} · {handled ? "已处理" : "未处理"}
                            {count > 1 ? ` · ${count} 次` : ""}
                            {s?.title ? ` · ${s.title}` : ""}
                          </span>
                        </span>
                      </button>
                      {task && <span className="focus-row-controls"><PinButton pinned={pins.has(task.id)} onToggle={() => pins.toggle(task.id)} /></span>}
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

