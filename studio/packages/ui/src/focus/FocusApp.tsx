import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { type DecisionRequest, type Session } from "@amo-studio/protocol";
import { BotAvatar, BotGroupAvatar } from "../bots/BotAvatar.js";
import { botChatName, groupMembers } from "../bots/roster.js";
import { openGroupFromFocus, useGroupInbox } from "../bots/groupInbox.js";
import { useHostState } from "../host/useHostState.js";
import { useBotReminders } from "./botReminders.js";
import { useFocusInbox } from "./useFocusInbox.js";
import { focusOwners, type Owner } from "./owners.js";
import { OwnerRow, type OwnerRowData, type FocusItem } from "./OwnerRow.js";
import { jumpToGorilla } from "../platforms/gorilla/navigation.js";
import { needsPerson } from "../lib/status.js";
import { noteFocusJump } from "../lib/focusJump.js";
import { endedOf, hangsUnderOf, interruptedSince, noteSeen, runningSubs, subsByParent } from "../lib/sessionSeen.js";
import { decisionAudienceLabel } from "../collab/DecisionPanel.js";
import { planeBotStatus } from "../teamtasks/PlaneBot.js";
import { planeBotArchiveReason, useWorkOrderAttention } from "../teamtasks/planeBotAttention.js";
import { RelayCard } from "../relays/Relays.js";
import { useSettings } from "../settings/useSettings.js";
import { ANGRY_AFTER_MS, longestWait, PASSTHROUGH_INTERACTIVE, pruneSeen, trackFirstSeen, readFocusLocked, readFocusPassthrough, shouldAlert, writeFocusLocked, writeFocusPassthrough } from "./attention.js";
import { PixelBot, type BotMood } from "./PixelBot.js";
import { usePetSkin } from "./petSkin.js";
import { FocusEntry, isToReview, summary, FocusDetail } from "./FocusEntry.js";
import { PinButton } from "./FocusWorking.js";
import { StatusAnchor, StatusWord, type Tone } from "./StatusWord.js";
import { PINNED_KEY, pinnedSession } from "./pins.js";
import { useStoredIds } from "../lib/storedIds.js";
import { historyRows, readHistory, updateHistory, writeHistory, type Attention, type FocusRecord } from "./history.js";
import { relativeTime, SESSION_LOOK } from "../lib/status.js";
import { FocusSettings, ICON, type SettingItem } from "./FocusSettings.js";
import { useWindowShape } from "./windowShape.js";
import { QueueChip } from "../resources/ResourceQueue.js";
import { focusTicketTarget, focusTicketWord } from "./managedAttention.js";
import { focusCanvasTarget } from "../bots/lead-navigation.js";
import { useLeadAttention } from "./leadAttention.js";
import { CheckInfo, checkCategory, waitLabel } from "./checkAttention.js";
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
  const live = host.kind === "ready" ? host.state : null;
  const source = host.kind === "ready" ? host.link : NO_LINK;
  const settings = useSettings(source);
  const planeJobs = useWorkOrderAttention(host.kind === "ready" ? host.link : null, settings);
  const reviews = useLeadAttention(source, live);
  const inbox = useFocusInbox(host, planeJobs, reviews);
  const { bots, botsEnabled, waiting, asks, finished, list, chatReplies, seenData, planeNeeds, leadReviews, keys, needs, reviewKeys } = inbox;
  const chats = useGroupInbox(botsEnabled ? source : NO_LINK);
  const reminders = useBotReminders(host.kind === "ready" && botsEnabled ? host.link : null, live, bots);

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

  const pins = useStoredIds(PINNED_KEY);
  const liveTasksId = live ? live.tasks.filter((t) => !t.archivedAt).map((t) => t.id).join("|") : null;
  useEffect(() => { if (liveTasksId !== null) pins.keepOnly(new Set(liveTasksId.split("|"))); }, [liveTasksId]);
  const subs = subsByParent(live?.sessions ?? []);
  const planeReviews = planeNeeds.filter(job => job.state === "review" || !!planeBotArchiveReason(job));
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
      ...inbox.requests.map(r => ({ key: "item:" + r.itemId, sessionId: r.sessionId, taskId: r.taskId, label: r.kind === "question" ? "待回答" : "待批准" })),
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
  const calm = alerting && keys.every(k => seen.has(k) || reviewKeys.has(k));
  const reviewCount = reviewKeys.size;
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
  const { index, team, requests, deliveries, checks, queues, plans, relays, canvasAsks, proposals, gorilla } = inbox;
  const tasks = new Map(state.tasks.map(t => [t.id, t]));
  const sessions = new Map(state.sessions.filter(s => !s.archivedAt).map(s => [s.id, s]));
  const botsById = new Map(bots.map(bot => [bot.id, bot]));
  const groupById = new Map(chats.groups.map(g => [g.id, g]));
  const ownerOf = focusOwners(state.tasks, index, planeJobs);
  const rows = new Map<string, OwnerRowData>();
  const getRow = (owner: Owner): OwnerRowData => {
    const existing = rows.get(owner.key);
    if (existing) return existing;
    const { root, kind, id, job } = owner;
    const task = kind === "task" ? tasks.get(id) ?? root : root;
    const bot = kind === "bot" ? botsById.get(id) : undefined;
    const group = kind === "group" ? groupById.get(id) : undefined;
    const term = root?.botLead?.kind === "appointed" ? root.botLead.term : undefined;
    const title = kind === "group" ? group?.name ?? "团队" :
      kind === "bot" ? bot?.name ?? term?.name ?? "机器人" :
      kind === "order" ? job ? job.botName + " · " + job.item.number : "团队工单" :
      task?.title || sessions.get(id)?.title || "未命名任务";
    const avatar = group ? <BotGroupAvatar members={groupMembers(group, bots)} size={21}/> :
      kind === "bot" ? <BotAvatar botId={id} name={title} avatar={bot?.avatar ?? term?.avatar} size={28}/> :
      job ? <BotAvatar botId={tasks.get(job.botTaskId)?.botId} name={job.botName} avatar={job.botAvatar} size={28}/> : undefined;
    const row: OwnerRowData = { owner, title, avatar, pin: kind === "task" ? task?.id : bot?.taskId ?? undefined,
      pinned: [], actions: [], running: new Map(), messages: [], info: [] };
    rows.set(owner.key, row);
    return row;
  };
  const groupOwner = (id: string): Owner => ({ key: "group:" + id, kind: "group", id, work: "" });
  const goTo = (sessionId: string, taskId?: string | null) => void window.amo?.openInWorkbench?.({ taskId: taskId ?? "", sessionId });
  const goToDeal = (sessionId: string, taskId?: string | null) => {
    reminders.seen(taskId ?? sessionId);
    noteFocusJump(sessionId);
    goTo(sessionId, taskId);
  };
  const chain = (taskId: string, requestId?: string) => {
    reminders.seen(taskId);
    void window.amo?.openInWorkbench?.({ taskId, responsibility: true, requestId });
  };
  const openOwner = (owner: Owner, session?: Session) => {
    if (owner.kind === "group" && !owner.root) return openGroupFromFocus(link.url, owner.id);
    if (owner.job) return void window.amo?.openInWorkbench?.(focusTicketTarget(owner.job));
    if (owner.root && (owner.contact || owner.root.responsibilityLinked)) return chain(owner.root.id);
    if (owner.kind === "group") return openGroupFromFocus(link.url, owner.id);
    if (owner.kind === "bot" && owner.root && !owner.root.botId) {
      const topic = state.topics.find(t => t.id === owner.root?.topicId && !t.archivedAt);
      return topic ? void window.amo?.openInWorkbench?.(focusCanvasTarget(topic.id,owner.root.id)) : chain(owner.root.id);
    }
    if (owner.root && owner.root.id !== session?.taskId) return chain(owner.root.id);
    if (session) return goTo(session.id, session.taskId);
    void window.amo?.openInWorkbench?.({ taskId: owner.root?.id });
  };
  const openTeam = (id: string) => {
    openGroupFromFocus(link.url, id);
    const group = chats.unread.find(g => g.id === id);
    if (group) chats.clear(group);
  };
  const title = (s: Session) => {
    const o = sessionOwner(s);
    return rows.get(o.key)?.title ?? (o.kind === "bot" ? botsById.get(o.id)?.name : o.kind === "group" ? groupById.get(o.id)?.name : tasks.get(o.id)?.title) ?? "历史工作";
  };
  const botReplies = chatReplies.map(session => ({ session, at: endedOf(session), delivery: false }));
  const unreadVersions = new Set<string>();
  for (const receipt of chats.botDeliveries) {
    const bot = botsById.get(receipt.id);
    if (!bot?.taskId || tasks.get(bot.taskId)?.archivedAt) continue;
    const session = sessions.get(receipt.sessionId ?? bot.homeSessionId ?? "");
    if (!session || session.taskId !== bot.taskId || session.writer !== "workbench") continue;
    unreadVersions.add(receipt.resultId);
    const existing = botReplies.find(r => r.session.id === session.id);
    if (!existing) botReplies.push({ session, at: receipt.createdAt, delivery: true });
    else if (existing.at < receipt.createdAt) { existing.at = receipt.createdAt; existing.delivery = true; }
  }
  botReplies.sort((a,b) => b.at.localeCompare(a.at));
  for (const group of chats.unread) {
    getRow(groupOwner(group.id)).messages.push({ id: group.id, word: group.deliveryAt ? "有新交付" : "有新回复", tone: "reply", open: () => openTeam(group.id) });
  }
  for (const { session, delivery } of botReplies) {
    getRow(ownerOf(session.taskId,session)).messages.push({ id: session.id, word: delivery ? "有新交付" : "有新回复", tone: "reply",
      test: "focus-bot-reply", open: () => goTo(session.id,session.taskId) });
  }
  for (const receipt of chats.deliveries) if (receipt.kind === "group" && groupById.has(receipt.id)) unreadVersions.add(receipt.resultId);
  const replyCount = unreadVersions.size + chats.unread.filter(g => g.unreadChat).length + chatReplies.length;
  const openLatestReply = () => {
    const group = chats.unread[0], bot = botReplies[0];
    if (group && (!bot || group.activityAt > bot.at)) openTeam(group.id);
    else if (bot) goTo(bot.session.id, bot.session.taskId);
  };

  const active = new Map<string, FocusItem>();
  const bySession = new Map(queues.entries.filter(q => !q.failure).map(q => [q.sessionId,q]));
  const under = hangsUnderOf(state.sessions);
  const conversations = new Map(index?.conversations?.map(c => [c.sessionId,c]));
  const topSession = (s: Session) => {
    const path = new Set<string>();
    while (!path.has(s.id)) {
      path.add(s.id);
      const redirect = conversations.get(s.id);
      if (redirect?.groupId) break;
      const parent = sessions.get(redirect?.source ?? under(s) ?? "");
      if (!parent) break;
      s = parent;
    }
    return s;
  };
  const sessionOwner = (s: Session) => {
    const route = conversations.get(s.id);
    return route?.groupId && groupById.has(route.groupId) ? { ...groupOwner(route.groupId), work: "discussion:" + route.groupId + ":" + route.postId } : ownerOf(s.taskId,s);
  };
  const rowForSession = (s: Session) => getRow(sessionOwner(topSession(s)));
  const run = (owner: Owner, item: FocusItem) => {
    const row = getRow(owner);
    if (!row.running.has(owner.work) || item.meta) row.running.set(owner.work, item);
    active.set(owner.work, row.running.get(owner.work)!);
  };
  for (const s of [...sessions.values()].sort((a,b) => b.updatedAt.localeCompare(a.updatedAt))) {
    const queue = bySession.get(s.id);
    if (s.status !== "running" && !queue || needsPerson(s.status)) continue;
    const top = topSession(s);
    const task = tasks.get(top.taskId ?? "");
    if (task?.archivedAt || task?.botId && !botsEnabled) continue;
    const owner = sessionOwner(top);
    const waitingForSub = top !== s && !conversations.has(s.id) && top.status !== "running";
    const botTopic = owner.kind === "bot" && !owner.root?.botId;
    let detail = owner.job?.item.title;
    if (waitingForSub) detail = "等子 agent";
    else if (botTopic) detail = state.topics.find(t => t.id === owner.root?.topicId)?.title ?? owner.root?.title;
    else if (owner.kind === "task" && owner.id === top.taskId && !task?.lead) detail = task?.description?.split("\n")[0] || undefined;
    run(owner, { id: top.id, session: top, word: waitingForSub ? "等待" : "进行中", tone: "run", open: () => openOwner(owner, top),
      test: botTopic ? "focus-bot-topic" : undefined, detail,
      meta: queue && <QueueChip entry={queue}/> });
  }
  for (const job of planeJobs) {
    const owner = ownerOf(job.rootTaskId ?? job.taskId, undefined, job);
    const show = () => void window.amo?.openInWorkbench?.(focusTicketTarget(job));
    if (["planning","starting","executing","sending"].includes(job.state)) run(owner, {
      id: job.id, word: "进行中", tone: "run", detail: job.item.title, open: show });
    if (job.state === "awaiting-user" && job.awaitingRequester) getRow(owner).info.push({
      id: job.id, word: "等发起人回复", tone: "wait", detail: planeBotStatus(job) + " · " + job.item.title, open: show });
    if (planeNeeds.includes(job)) getRow(owner).actions.push({ id: job.id, word: focusTicketWord(job)!, tone: job.state === "failed" ? "bad" : "att",
      detail: (job.pendingOperation ? "等待你批准操作" : planeBotStatus(job)) + " · " + job.item.title, open: show });
  }
  const running = active.size;
  const detail = (row: OwnerRowData, taskId?: string | null, session?: Session) => {
    const name = taskId && tasks.get(taskId)?.title;
    if (session && tasks.get(taskId ?? "")?.botId) return botChatName(session, botsById.get(row.owner.id)?.homeSessionId ?? null);
    return name && name !== row.title ? name : session?.title;
  };
  const addSession = (s: Session, request?: (typeof requests)[number]) => {
    const row = rowForSession(s);
    const owner = ownerOf(s.taskId,s);
    const review = !request && isToReview(s,waiting);
    const tone = review ? "done" : s.status === "error" || s.status === "interrupted" ? "bad" : "att";
    const word = request ? request.kind === "question" ? "待回答" : "待批准" : review ? "完成待审核" : SESSION_LOOK[s.status].label;
    const viaChain = !!s.taskId && !owner.root?.botId && (owner.contact || owner.job || owner.root?.id !== s.taskId || request?.kind === "operation" || owner.root?.lead && request);
    row.actions.push({ id: request?.itemId ?? s.id, session: s, word, tone, test: "focus-entry", detail: detail(row,s.taskId,s),
      open: () => viaChain || request && row.actions.length > 1 && !owner.root?.botId ? chain(s.taskId!,request?.itemId) : goToDeal(s.id,s.taskId) });
  };
  for (const s of list) addSession(s);
  for (const request of requests) addSession(sessions.get(request.sessionId)!,request);
  for (const d of asks) {
    const s = sessions.get(d.sessionId)!;
    const taskId = d.taskId ?? s.taskId;
    const owner = sessionOwner(topSession(s));
    const row = getRow(owner);
    const { sub } = focusDecisionSummary(d);
    row.actions.push({ id: d.id, word: "待决定", tone: "att", test: "focus-decision", detail: sub,
      open: () => taskId && !owner.root?.botId && (owner.contact || owner.job || owner.root?.id !== taskId || owner.root?.lead) ? chain(taskId,d.id) : goToDeal(s.id,taskId) });
  }
  for (const prompt of team) getRow(groupOwner(prompt.groupId)).actions.push({
    id: prompt.version, word: prompt.kind === "start" ? "确认开工" : "待批准", tone: "att",
    detail: prompt.device ? "需在原发送设备处理" : "在团队聊天中确认", open: () => openTeam(prompt.groupId) });
  for (const d of deliveries) getRow(ownerOf(d.task.id)).actions.push({
    id: d.key, word: d.supplement ? "待补验" : "待验收", tone: "done", detail: d.task.title, open: () => chain(d.task.id) });
  for (const item of leadReviews) {
    const owner = ownerOf(item.task.id);
    const records = checks.groups.get("result:" + item.resultId);
    getRow(owner).actions.push({ id: item.resultId, word: records ? checkCategory(records) : "待验收", tone: "done", test: "focus-lead-review",
      detail: item.task.title, meta: records && <CheckInfo rows={records} now={now}/>,
      open: () => {
        reminders.seen(item.task.id);
        if (owner.contact) return chain(item.task.id);
        if (item.task.commissionedReview || !item.task.topicId) return goTo(item.sessionId, item.task.id);
        void window.amo?.openInWorkbench?.(focusCanvasTarget(item.task.topicId,item.task.id,{ resultId: item.resultId }));
      } });
  }
  for (const e of queues.failures) getRow(ownerOf(e.taskId)).actions.push({
    id: e.failure!.id, word: "排队异常", tone: "bad", test: "focus-queue-failure", detail: e.projectName + " · " + e.failure!.reason, open: () => goTo(e.sessionId,e.taskId) });
  for (const records of checks.extra) {
    const e = records[0]!, word = checkCategory(records);
    getRow(ownerOf(e.taskId)).actions.push({ id: e.key, word, tone: word === "异常" ? "bad" : word === "待验收" ? "done" : "att",
      test: "focus-check", detail: e.title, meta: <CheckInfo rows={records} now={now}/>, open: () => { reminders.seen(e.taskId); void window.amo?.openInWorkbench?.({ taskId: e.taskId }); } });
  }
  for (const p of plans) getRow(ownerOf(p.fromTaskId, sessions.get(p.fromSessionId))).actions.push({
    id: p.id, word: "拆分", tone: "att", test: "focus-plan", detail: "拆任务提案 · " + p.tasks.length + " 个任务 · " + p.summary.split("\n")[0],
    open: () => goTo(p.fromSessionId,p.fromTaskId) });
  for (const r of relays) getRow(ownerOf(r.fromTaskId, sessions.get(r.fromSessionId))).actions.push({
    id: r.id, word: "传话", tone: "att", test: "focus-relay", detail: r.text, open: () => goTo(r.fromSessionId,r.fromTaskId),
    inline: <RelayCard link={link} relay={r} tasks={state.tasks} className="focus-detail focus-relay"/> });
  for (const reminder of reminders.rows) {
    const row = getRow(ownerOf(reminder.taskId, sessions.get(reminder.sessionId ?? "")));
    row.info.push({ id: reminder.key, word: "提醒我", tone: "reply", detail: reminder.label, reminder: true, test: "focus-bot-reminder", open: () => reminders.open(reminder) });
  }
  for (const id of pins.ids) {
    const task = tasks.get(id);
    if (!task || task.archivedAt) continue;
    const s = pinnedSession(task,state.sessions);
    const owner = ownerOf(id);
    if ((!s && !rows.has(owner.key)) || (task.botId && !botsEnabled)) continue;
    const row = getRow(owner);
    row.pinned.push(id);
    row.pin ??= id;
    if (s && !row.running.size && !row.actions.length && !row.messages.length && !row.info.length)
      row.info.push({ id, word: SESSION_LOOK[s.status].label, tone: "wait", session: s, open: () => openOwner(owner,s) });
  }
  const recent = historyRows(history, undefined, record => {
    const session = sessions.get(record.sessionId);
    return (session ? sessionOwner(topSession(session)) : ownerOf(record.taskId)).key;
  });
  const all = [...rows.values()];
  const firstSingle = all.find(r => r.actions.length === 1 && r.actions[0]?.session && !r.pinned.length)?.actions[0]?.session?.id;
  const openId = open && all.some(r => r.actions.some(a => a.session?.id === open)) ? open : firstSingle !== folded ? firstSingle : null;
  const buckets: Record<string, ReactNode[]> = { 置顶: [], 异常: [], 待决定: [], 待验收: [], 团队: [], 机器人: [], 工单: [], 进行中: [] };
  const testIds: Record<string,string> = { 置顶: "focus-pinned-group", 团队: "focus-teams", 机器人: "focus-bots", 工单: "focus-orders", 进行中: "focus-working" };
  for (const row of all) {
    const { owner, actions, pinned, pin } = row;
    const first = actions[0];
    const s = first?.session;
    const label = pinned.length ? "置顶" : owner.kind === "group" ? "团队" : owner.kind === "bot" ? "机器人" : owner.kind === "order" ? "工单" :
      !first ? "进行中" : first.tone === "bad" ? "异常" : first.tone === "done" ? "待验收" : "待决定";
    const toggle = () => pinned.length ? pinned.forEach(id => pins.toggle(id)) : pin && pins.toggle(pin);
    // Keep inline responses on the original conversation. A managed request belongs in its authorized workbench view.
    const direct = s && owner.kind === "task" && !owner.contact && !owner.job && s.taskId === owner.root?.id && !under(s) && !s.botConversation &&
      !inbox.requests.some(r => r.sessionId === s.id && r.kind === "operation");
    const single = actions.length === 1 && !row.running.size && !row.messages.length;
    if (single && direct && s && !pinned.length) {
      const review = finished.includes(s);
      buckets[label]!.push(<FocusEntry key={owner.key} link={link} session={s} title={row.title} avatar={row.avatar}
        leadRole={owner.root?.lead ? "总主控" : undefined}
        meta={[state.workspaces.find(w => w.id === owner.root?.workspaceId)?.name, waitLabel(s.endedAt ?? undefined, now), reminders.byKey.get(s.taskId ?? s.id)?.label].filter(Boolean).join(" · ")}
        open={s.id === openId} finished={review} toReview={review && isToReview(s,waiting) || s.status === "awaiting-review"}
        onOpen={() => goToDeal(s.id,s.taskId)} onToggle={() => { setOpen(s.id === openId ? null : s.id); setFolded(s.id === openId ? s.id : null); }}
        onDone={() => { reminders.seen(s.taskId ?? s.id); noteSeen([s.id]); setOpen(null); }}
        pin={pin ? <PinButton pinned={false} onToggle={toggle}/> : undefined}
        cut={interruptedSince(s,state.sessions,seenData).length}/>);
    } else {
      if (single && direct && s && !finished.includes(s)) first!.inline = <FocusDetail link={link} session={s} onOpen={first!.open}/>;
      buckets[label]!.push(<OwnerRow key={owner.key} row={row} toggle={toggle}/>);
    }
  }
  const sections = Object.entries(buckets).map(([label, entries]) => entries.length > 0 && <div className="focus-group" key={label} data-testid={testIds[label] ?? "focus-check-group"}>
    <div className="focus-group-head"><span>{label}</span> <span className="focus-group-count">{entries.length}</span></div>
    {entries}
  </div>);

  const openGorilla = ({ target }: (typeof gorilla)[number]) => jumpToGorilla(link.url, target);
  const openFirst = () => {
    acknowledge();
    const action = all.find(r => r.actions.length)?.actions[0];
    if (action) action.open();
    else if (gorilla[0]) openGorilla(gorilla[0]);
    else if (canvasAsks[0]) void window.amo?.openInWorkbench?.({ topicId: canvasAsks[0].topicId, calloutId: canvasAsks[0].first.id });
    else void window.amo?.openInWorkbench?.({ taskId: "" });
  };
  const openNextRunning = () => {
    const targets = new Map([...active].map(([id, item]) => [id, item.open]));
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

  const hasListContent = needs > 0 || all.length > 0;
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
            {sections}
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
          </div>
        )}
        {!compact && history.length > 0 && (
          <div className="focus-history" data-testid="focus-history" data-open={showHistory || undefined}>
            <button type="button" className="focus-history-toggle" aria-expanded={showHistory} onClick={() => setShowHistory(!showHistory)} data-testid="focus-history-toggle">
              <span className="focus-history-label">
                {ICON.history}
                <span>历史</span>
                <span className="focus-history-count">{recent.length}</span>
              </span>
              <span className="focus-history-chevron" aria-hidden="true">{ICON.collapse}</span>
            </button>
            {showHistory &&
              recent.map(({ record: r, count, handled, at }) => {
                const s = state.sessions.find((x) => x.id === r.sessionId);
                const owner = s && sessionOwner(topSession(s));
                const name = s ? title(topSession(s)) : "（会话已不在）";
                const current = owner && rows.get(owner.key);
                const openRecord = () => {
                  if (s && owner && (owner.contact || owner.job || owner.root?.id !== s.taskId)) openOwner(owner, topSession(s));
                  else goToDeal(r.sessionId,r.taskId);
                };
                // 置顶 from here too (10-22), while the task is there.
                const task = s?.taskId ? state.tasks.find((t) => t.id === s.taskId && !t.archivedAt) : undefined;
                return (
                  <div key={`${r.key}@${r.at}`} className="focus-entry" data-tone={handled ? "wait" : "att"} data-testid="focus-history-entry" data-handled={handled ? "" : undefined}>
                    <div className="focus-row-line">
                      <button type="button" className="focus-row" disabled={!s} onClick={openRecord} title={s ? "在工作台打开" : undefined}>
                        {current?.avatar ?? <StatusAnchor tone={handled ? "wait" : "att"} />}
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
                            {s?.title && !owner?.contact && owner?.id === s.taskId ? ` · ${s.title}` : ""}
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

