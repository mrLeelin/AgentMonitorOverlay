import { useWorkbenchEntry } from "../lib/features.js";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { inTurn, isCommon, type ModelProfile, type PlaneBotAttention, type Session, type StudioBot, type Task, type Workspace } from "@amo-studio/protocol";
import { call, copyText, type HostLink } from "../host/client.js";
import { statusLabels, useBotActivity } from "./BotActivity.js";
import { useWatches } from "./localWatches.js";
import { IconAgent, IconChevronDown, IconChevronRight, IconCopy, IconEdit, IconPause, IconPeople, IconPlan, IconPlus, IconSearch, IconSparkle, IconTrash, IconWorktree, IconX } from "../chat/icons.js";
import { moveNav, navOrder, useNavOrder } from "../board/navOrder.js";
import { BellGlyph } from "../shell/WorkbenchShortcuts.js";
import { ActionMenu, type MenuAction } from "../lib/ActionMenu.js";
import { readStored, readStoredJson, writeStored, writeStoredJson } from "../lib/stored.js";
import { useStoredIds } from "../lib/storedIds.js";
import { noteSeen } from "../lib/sessionSeen.js";
import { useActiveSkin } from "../lib/skin.js";
import { needsPerson, relativeTime } from "../lib/status.js";
import { showToast } from "../lib/toast.js";
import { SidebarPlaneJob } from "../teamtasks/PlaneBotConversation.js";
import { BotAvatar, BotGroupAvatar } from "./BotAvatar.js";
import { botSurface, openStation } from "./botSurface.js";
import { botSource } from "./botDrag.js";
import { BotCreation, type BotCreationEntry } from "./BotCreation.js";
import { BotEntityDialog, type BotEntity, type BotEntityEdit } from "./BotEntityDialog.js";
import { BOT_SORTS, BotNavMenu, type BotFilters, type BotMenuAnchor, type BotSort } from "./BotNavMenu.js";
import { groupMembers, useBotGroups, useBots } from "./roster.js";
import { botTicketSummary, type BotNavStatusDetail } from "./botNavStatus.js";
import { currentWork, directoryStatus, finished, progressOf, watching } from "./workDisplay.js";
import { RunClock } from "./WorkThread.js";
import { BOT_SHORT_LABELS, botStatusCssVars, botStatusGlowFilter, botStatusRingBackground, botStatusRingBloom } from "./botStatusVisual.js";

const FOLD_KEY = "amo.bots.folded";
const FILTER_KEY = "amo.bots.filters";
const SORT_KEY = "amo.bots.sort";
const UNREAD_KEY = "amo.bots.unread";
const byName = new Intl.Collator("zh-CN", { numeric: true });
const isActive = (session: Session) => inTurn(session.status) || needsPerson(session.status);
const compareRecent = (a: string, b: string) => b.localeCompare(a);
const normalizeSearch = (value: string) => value.normalize("NFKC").trim().toLowerCase();

const EMPTY_STATUS_DETAIL: BotNavStatusDetail = { primary: "idle", entries: [], segments: [], total: 0 };
type SidebarStatus = keyof typeof statusLabels;
const statusPaths: Record<SidebarStatus, string> = {
  idle: "M12.5 8a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0Z",
  unread: "M2.5 3.5h11v7H6l-3.5 2v-9Z M5.5 7h5",
  working: "M2 11h2.5V8H8V5h3.5V3H14",
  help: "M8 2l6 6-6 6-6-6z M8 5.3v3m0 2.1h.01",
  review: "M9.5 2.5H4a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V6Z M9.5 2.5V6H13M5.5 8.5h5m-5 2.5H9",
  archivable: "M2.5 3h11v3h-11z M3.5 6v7h9V6 M6.5 8.5h3",
  waiting: "M13.5 8a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0Z M8 4.5V8l2 1.5",
  queued: "M5 4h8M5 8h8M5 12h8M2 4h.1M2 8h.1M2 12h.1",
  paused: "M5 3.5v9M11 3.5v9",
};

export interface BotsNavActions {
  current: boolean;
  botId?: string;
  groupId?: string;
  taskId?: string;
  sessionId?: string;
  open(pick?: { botId: string; chat?: "empty-home" } | { groupId: string }): void;
  openChat(taskId: string, sessionId?: string, botId?: string, workspace?: boolean): void;
  openSettings(botId?: string): void;
  openLeadTopics(botId: string): void;
}

export function BotsNav({ link, live, profiles, workspaces, tasks, sessions, nav, rail }: {
  link: HostLink; live: boolean; profiles: readonly ModelProfile[]; workspaces: readonly Workspace[];
  tasks: readonly Task[]; sessions: readonly Session[]; nav: BotsNavActions; rail?: boolean;
}) {
  const bots = useBots(link);
  const groups = useBotGroups(link);
  const partner = (bot: StudioBot) => botSurface(() => ({
    kind: "partner", key: bot.id, title: bot.name, text: "", hint: "松手与「" + bot.name + "」组队", memberIds: [bot.id],
    reorder: (id, after) => move(id, bot.id, after), disabled: !bot.enabled,
  }));
  const skin = useActiveSkin();
  const bs = skin.botStatus;
  const botStyleVars = useMemo(() => botStatusCssVars(bs), [bs]);
  const [folded, setFolded] = useState(() => readStored(FOLD_KEY) === "1");
  const [search, setSearch] = useState(false);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<BotSort>(() => {
    const saved = readStored(SORT_KEY);
    return saved && Object.hasOwn(BOT_SORTS, saved) ? saved as BotSort : "manual";
  });
  const [filters, setFilters] = useState<BotFilters>(() => {
    const saved = readStoredJson(FILTER_KEY) as Partial<BotFilters> | undefined;
    return { hidePaused: saved?.hidePaused === true, hideIdleWorkers: saved?.hideIdleWorkers === true };
  });
  const order = useNavOrder("bots");
  const unread = useStoredIds(UNREAD_KEY);
  const { detail, tasksById, unseenReplies, ticketsByTask, statusDetails } = useBotActivity();
  const watches = useWatches();
  const localCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const w of watches) counts.set(w.botId, (counts.get(w.botId) ?? 0) + 1);
    return counts;
  }, [watches]);
  const [menu, setMenu] = useState<BotMenuAnchor>();
  const [context, setContext] = useState<{ entity: BotEntity; x: number; y: number; trigger: HTMLElement }>();
  const [edit, setEdit] = useState<BotEntityEdit>();
  const [creation, setCreation] = useState<BotCreationEntry>();
  const [expandedTickets, setExpandedTickets] = useState<ReadonlySet<string>>(() => new Set());
  const orderAttention = useWorkbenchEntry("orderAttention");
  const [selectedTicket, setSelectedTicket] = useState<{ botId: string; job: PlaneBotAttention }>();
  const searchBox = useRef<HTMLInputElement>(null);
  const railListRef = useRef<HTMLDivElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);
  const drawerTimer = useRef<number | null>(null);
  const [dockHover, setDockHover] = useState<{ id: string; left: number; top: number } | null>(null);
  const [dockPeek, setDockPeek] = useState<Array<{ id: string; left: number; top: number }>>([]);
  const [drawerBox, setDrawerBox] = useState<{ left: number; top: number; height: number; scrollTop: number } | null>(null);
  const railMode = bs.railName;
  useEffect(() => { if (!orderAttention) setSelectedTicket(undefined); }, [orderAttention]);
  useEffect(() => { if (search && !folded) searchBox.current?.focus(); }, [search, folded]);
  useEffect(() => () => { if (drawerTimer.current !== null) window.clearTimeout(drawerTimer.current); }, []);
  useEffect(() => {
    if (!rail || railMode !== "dock") { setDockHover(null); setDockPeek([]); }
    if (!rail || railMode !== "drawer") setDrawerBox(null);
  }, [rail, railMode]);
  useEffect(() => {
    if (!rail || railMode !== "dock") return;
    const collectVisible = () => {
      const box = railListRef.current;
      if (!box) return [];
      const host = box.getBoundingClientRect();
      const out: Array<{ id: string; left: number; top: number }> = [];
      for (const el of box.querySelectorAll<HTMLButtonElement>("button[data-bot-id]")) {
        const rect = el.getBoundingClientRect();
        const mid = rect.top + rect.height / 2;
        if (mid < host.top - 4 || mid > host.bottom + 4) continue;
        const id = el.dataset.botId;
        if (id) out.push({ id, left: Math.round(rect.right + 4), top: Math.round(mid) });
      }
      return out;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Alt" || event.ctrlKey || event.metaKey || event.shiftKey || event.repeat) return;
      setDockPeek(collectVisible());
    };
    const clear = () => setDockPeek([]);
    const onKeyUp = (event: KeyboardEvent) => { if (event.key === "Alt") clear(); };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", clear);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", clear);
    };
  }, [rail, railMode]);
  useEffect(() => {
    if (drawerBox && drawerRef.current) drawerRef.current.scrollTop = drawerBox.scrollTop;
  }, [drawerBox]);

  const byTask = useMemo(() => {
    const map = new Map<string, Session[]>();
    for (const session of sessions) {
      if (!session.taskId || session.archivedAt) continue;
      const rows = map.get(session.taskId) ?? [];
      rows.push(session);
      map.set(session.taskId, rows);
    }
    for (const rows of map.values()) rows.sort((a, b) => compareRecent(a.updatedAt, b.updatedAt));
    return map;
  }, [sessions]);
  const unreadHome = (bot: StudioBot) => bot.homeSessionId && unseenReplies.has(bot.homeSessionId) ? bot.homeSessionId : null;
  const term = normalizeSearch(query);
  const rows = bots.map((bot) => {
    const chats = bot.taskId ? byTask.get(bot.taskId) ?? [] : [];
    const home = chats.find((session) => session.id === bot.homeSessionId);
    const updates = detail.workUpdates?.[bot.id] ?? 0;
    const follows = (detail.following?.[bot.id] ?? 0) + (localCounts.get(bot.id) ?? 0);
    const hasNewReply = !!unreadHome(bot);
    const unreadLabel = hasNewReply ? "有新回复" : updates ? "有未读通知" : "";
    const statusDetail = statusDetails.get(bot.id) ?? EMPTY_STATUS_DETAIL;
    const work = live ? currentWork(detail.work?.[bot.id]) : undefined;
    const status = directoryStatus(statusDetail.primary !== "idle" ? statusDetail.primary : hasNewReply ? "unread" : "idle", work);
    const rawSuggestion = detail.suggestions?.[bot.id];
    const suggestion = rawSuggestion && rawSuggestion.count > 0 ? rawSuggestion : undefined;
    const patrol = chats.find(c => c.status === "running" && detail.patrols?.[c.id]);
    const preview = updates ? `${updates} 条未读通知` : patrol ? `自主巡视 · ${patrol.title}` : follows && !hasNewReply ? `已设 ${follows} 项提醒` : detail.previews[bot.id] || bot.purpose;
    return { bot, home, stamp: chats[0]?.updatedAt ?? "", status, statusDetail, unreadLabel, suggestion, active: bot.enabled && status !== "idle", preview, work };
  });
  const sorted = sort === "manual" ? navOrder(rows, order.ids, [], ({ bot }) => bot.id) : rows.sort((a, b) => {
    const names = byName.compare(a.bot.name, b.bot.name);
    if (sort === "name") return names;
    const recent = compareRecent(a.stamp, b.stamp) || names;
    return sort === "activity" ? Number(b.active) - Number(a.active) || recent : recent;
  });
  const shown = sorted.filter(({ bot, preview, work }) => (!filters.hidePaused || bot.enabled) && normalizeSearch(`${bot.name} ${bot.purpose} ${preview} ${work?.title ?? ""}`).includes(term));
  const shownGroups = groups.map((group) => ({ group, members: groupMembers(group, bots) }))
    .filter(({ group, members }) => normalizeSearch(`${group.name} ${members.map((bot) => bot.name).join(" ")}`).includes(term));
  const avatars = sorted.filter(({ bot }) => !filters.hidePaused || bot.enabled);
  const manual = sort === "manual";

  function fold() {
    setMenu(undefined);
    setContext(undefined);
    setFolded(!folded);
    writeStored(FOLD_KEY, folded ? "0" : "1");
  }

  function toggleMenu(type: BotMenuAnchor["type"], event: MouseEvent<HTMLButtonElement>) {
    const trigger = event.currentTarget;
    const rect = trigger.getBoundingClientRect();
    setContext(undefined);
    setMenu(menu?.type === type ? undefined : { type, trigger, x: rect.left, y: rect.bottom + 5 });
  }

  function openHome(bot: StudioBot, home?: Session) {
    if (home?.taskId) {
      nav.openChat(home.taskId, home.id, bot.id, true);
      return;
    }
    nav.open({ botId: bot.id, chat: "empty-home" });
  }

  function rightClick(event: MouseEvent<HTMLElement>, entity: BotEntity) {
    event.preventDefault();
    // 名牌和抽屉会随菜单打开而消失，关闭菜单时让焦点回到对应的头像。
    const trigger = railListRef.current?.querySelector<HTMLButtonElement>(`[data-bot-id="${CSS.escape(entity.item.id)}"]`) ?? event.currentTarget;
    const bounds = trigger.getBoundingClientRect();
    if (rail) {
      setDockHover(null);
      setDockPeek([]);
      setDrawerBox(null);
    }
    setMenu(undefined);
    setContext({ entity, trigger, x: event.clientX || bounds.right, y: event.clientY || bounds.top });
  }

  function markRead(key: string) {
    if (unread.has(key)) unread.toggle(key);
  }

  function closeContext() {
    if (document.activeElement?.closest(".action-menu")) context?.trigger.focus({ preventScroll: true });
    setContext(undefined);
  }

  function entityActions(entity: BotEntity): MenuAction[][] {
    const key = `${entity.kind}:${entity.item.id}`;
    const unseen = entity.kind === "bot" ? unreadHome(entity.item) : null;
    const rename = { label: "重命名", icon: <IconEdit />, disabled: !live, run: () => setEdit({ action: "rename", entity }) };
    const mark = { label: unread.has(key) || unseen ? "标记为已读" : "标记为未读", icon: <BellGlyph />, run: () => {
      if (unseen) { noteSeen([unseen]); markRead(key); }
      else unread.toggle(key);
    } };
    const remove = { label: entity.kind === "group" ? "删除群组…" : "删除 Bot…", icon: <IconTrash />, disabled: !live, danger: true, run: () => setEdit({ action: "delete", entity }) };
    if (entity.kind === "group") {
      return [[rename, { label: "管理成员…", icon: <IconPeople />, disabled: !live, run: () => setEdit({ action: "members", entity }) }, mark], [remove]];
    }
    const bot = entity.item;
    const path = (bot.workspaceId ? workspaces.find((workspace) => workspace.id === bot.workspaceId) : workspaces.find(isCommon))?.path;
    return [[{ label: "机器人工位…", icon: <IconSparkle />, run: () => openStation(bot.id) },
      { label: "带队专题…", icon: <IconPeople />, run: () => nav.openLeadTopics(bot.id) }], [rename,
      { label: "机器人设置…", icon: <IconPlan />, run: () => nav.openSettings(bot.id) },
      { label: bot.enabled ? "暂停 Bot" : "继续 Bot", icon: bot.enabled ? <IconPause /> : <IconAgent />, disabled: !live, run: () => {
        void call(link, "PATCH /api/bots/:id", { id: bot.id }, { enabled: !bot.enabled }).catch((err) => showToast({ text: String(err.message ?? err), error: true }));
      } }],
    [{ label: "复制工作目录", title: "复制机器人的默认工作目录", icon: <IconCopy />, disabled: !path, run: () => {
      if (path) void copyText(path).then(() => showToast({ text: "已复制工作目录路径" })).catch((err) => showToast({ text: String(err.message ?? err), error: true }));
    } }, mark], [remove]];
  }

  function move(from: string, to: string, after: boolean) {
    order.save(moveNav(sorted.map(({ bot }) => bot.id), from, to, after));
  }

  const entityOverlays = <>
    {context && createPortal(<ActionMenu label={context.entity.kind === "group" ? "群组操作" : "Bot 操作"} at={context} groups={entityActions(context.entity)} focus onClose={closeContext} />, document.body)}
    {edit && <BotEntityDialog link={link} bots={bots} edit={edit} onClose={() => setEdit(undefined)} onDeleted={(entity) => {
      markRead(`${entity.kind}:${entity.item.id}`);
      const current = entity.kind === "group" ? nav.groupId === entity.item.id : nav.botId === entity.item.id || (!!entity.item.taskId && nav.taskId === entity.item.taskId);
      if (current) nav.open();
    }} />}
  </>;

  if (rail) {
    if (!avatars.length) return null;
    const clearDrawerTimer = () => {
      if (drawerTimer.current !== null) { window.clearTimeout(drawerTimer.current); drawerTimer.current = null; }
    };
    const openDrawer = () => {
      if (railMode !== "drawer" || context || edit) return;
      clearDrawerTimer();
      const box = railListRef.current;
      if (!box) return;
      const rect = box.getBoundingClientRect();
      setDrawerBox({ left: Math.round(rect.left), top: Math.round(rect.top), height: Math.max(120, Math.round(rect.height)), scrollTop: box.scrollTop });
    };
    const scheduleCloseDrawer = () => {
      clearDrawerTimer();
      drawerTimer.current = window.setTimeout(() => { drawerTimer.current = null; setDrawerBox(null); }, 90);
    };
    const railItems = avatars.map((row) => {
      const { bot, home, status, statusDetail, unreadLabel, suggestion } = row;
      const state: SidebarStatus = bot.enabled ? status : "paused";
      const ringBg = botStatusRingBackground(statusDetail.segments, bs, bot.enabled, !!unreadLabel);
      const multiTip = bot.enabled && statusDetail.total > 1
        ? statusDetail.entries.map(({ status: st, count }) => `${count} ${statusLabels[st]}`).join(" · ")
        : state === "unread" && unreadLabel ? unreadLabel : statusLabels[state];
      const hasWorking = bot.enabled && statusDetail.segments.includes("working");
      const primaryCol = !bot.enabled || state === "idle" || state === "paused" ? "var(--text-faint)" : state === "unread" ? bs.colors.unread : bs.colors[state];
      const glowFilter = bot.enabled && state !== "idle" && state !== "paused" ? botStatusGlowFilter(bs.glow, primaryCol) : undefined;
      const ringBloom = bot.enabled && state !== "idle" && state !== "paused" ? botStatusRingBloom(bs.glow) : {};
      const tall = bs.style === "pill" || bs.style === "dots";
      const ringSize = 24 + (bs.gap + bs.thickness) * 2;
      const ringMask = `radial-gradient(farthest-side, transparent calc(100% - ${bs.thickness + 0.3}px), #000 calc(100% - ${bs.thickness}px))`;
      const humanCount = statusDetail.entries.filter(({ status: st }) => st === "help" || st === "review" || st === "archivable").reduce((n, e) => n + e.count, 0);
      const autoCount = statusDetail.total - humanCount;
      const animAttr = hasWorking ? (bs.workingAnim !== "none" ? bs.workingAnim : undefined) : (state === "help" && bs.helpPulse ? "pulse" : undefined);
      const active = nav.botId === bot.id || (!!bot.taskId && nav.taskId === bot.taskId);
      const badgeVisual = (standalone: boolean) => <>
        {bs.style === "ring" && ringBg && <span className="bot-status-ring-glow" aria-hidden="true">
          {ringBg !== "paused" && ringBloom.bloom && <span className="bot-status-ring-bloom"
            data-anim={animAttr}
            style={{ width: ringSize, height: ringSize, background: ringBg, WebkitMask: ringMask, mask: ringMask, ...ringBloom.bloom }} />}
          <span className="bot-status-ring"
            data-anim={animAttr}
            data-paused={!bot.enabled || undefined}
            style={ringBg === "paused" ? { width: ringSize, height: ringSize } : { width: ringSize, height: ringSize, background: ringBg, WebkitMask: ringMask, mask: ringMask, filter: ringBloom.coreFilter }} />
        </span>}
        {bs.style === "badge" && bot.enabled && state !== "idle" && <>
          <span className="bot-rail-badge" aria-hidden="true" data-anim={hasWorking && bs.workingAnim === "pulse" ? "pulse" : state === "help" && bs.helpPulse ? "pulse" : undefined} style={{ background: primaryCol, filter: glowFilter }} />
          {statusDetail.entries.length > 1 && <span className="bot-rail-sats" aria-hidden="true">{statusDetail.entries.slice(1, 3).map((e) => <i key={e.status} style={{ background: bs.colors[e.status] }} />)}</span>}
        </>}
        {bs.style === "split" && state !== "idle" && <>
          {bot.enabled && humanCount > 0 && <span className="bot-rail-split-h" aria-hidden="true" data-anim={state === "help" && bs.helpPulse ? "pulse" : undefined} style={{ background: primaryCol, filter: glowFilter }}>{humanCount}</span>}
          {bot.enabled && autoCount > 0 && <span className="bot-rail-split-a" aria-hidden="true" data-anim={hasWorking && bs.workingAnim === "spin" ? "spin" : undefined} style={{ borderColor: hasWorking ? bs.colors.working : bs.colors.queued }} />}
        </>}
        {bs.style === "bar" && state !== "idle" && <span className="bot-rail-bars" aria-hidden="true" style={{ filter: glowFilter }}>
          {(!bot.enabled ? [{ c: "var(--text-faint)", h: 6 }] : statusDetail.entries.length ? statusDetail.entries.slice(0, 4).map((e, i) => ({ c: bs.colors[e.status], h: i === 0 ? 10 : 5 })) : [{ c: primaryCol, h: 8 }]).map((g, i) => (
            <i key={i} style={{ width: Math.max(2, Math.round(bs.thickness)), height: g.h, background: g.c }} />
          ))}
        </span>}
        {bs.style === "dock" && state !== "idle" && <span className="bot-rail-dock" aria-hidden="true" data-anim={animAttr} style={{ height: Math.max(2, bs.thickness), filter: glowFilter }}>
          {(!bot.enabled ? ["var(--text-faint)"] : statusDetail.segments.length ? statusDetail.segments.slice(0, 4).map((st) => bs.colors[st]) : [primaryCol]).map((c, i) => <i key={i} style={{ background: c }} />)}
        </span>}
        <span className="bot-avatar-frame" data-frame={bs.frame} data-active={bot.enabled && state !== "idle" ? "true" : undefined}
          style={bot.enabled && state !== "idle" ? ({ "--bot-frame-accent": primaryCol } as CSSProperties) : undefined}>
          <BotAvatar botId={standalone ? null : bot.id} name={bot.name} avatar={bot.avatar} size={tall || bs.style === "dock" ? 20 : 22} />
        </span>
        {bs.style === "dots" && state !== "idle" && <span className="bot-rail-dots" aria-hidden="true">
          {(!bot.enabled ? ["var(--text-faint)"] : statusDetail.segments.length ? statusDetail.segments.slice(0, 4).map((st) => bs.colors[st]) : [primaryCol]).map((c, i) => <i key={i} style={{ background: c }} />)}
        </span>}
        {bs.style === "pill" && state !== "idle" && <span className="bot-rail-pill" aria-hidden="true" style={{ color: primaryCol, background: `color-mix(in srgb, ${primaryCol} 18%, transparent)` }}>
          {!bot.enabled ? "暂停" : (statusDetail.total > 1 ? `${BOT_SHORT_LABELS[state]}+${statusDetail.total - 1}` : BOT_SHORT_LABELS[state])}
        </span>}
        {unreadLabel && !(bs.style === "split" && humanCount > 0) && <span className="nav-rail-dot attention" aria-label={unreadLabel} style={{ background: bs.colors.unread }} />}
        {suggestion && <span className="bot-suggestion-ring" aria-label={`${suggestion.count} 条建议`}><IconSparkle /></span>}
      </>;
      return { bot, home, state, multiTip, unreadLabel, suggestion, primaryCol, tall, active, badgeVisual };
    });
    const byId = new Map(railItems.map((item) => [item.bot.id, item]));
    const activeDockPills = railMode === "dock" && !context && !edit
      ? (dockPeek.length ? dockPeek : (dockHover ? [dockHover] : []))
      : [];
    return <>
      <div
        ref={railListRef}
        className="nav-rail-bots"
        role="group"
        aria-label="机器人聊天"
        data-rail-name={railMode}
        style={botStyleVars}
        onMouseEnter={openDrawer}
        onMouseLeave={railMode === "drawer" ? scheduleCloseDrawer : undefined}
        onScroll={railMode === "dock" ? () => { setDockHover(null); if (dockPeek.length) setDockPeek([]); } : undefined}
      >
        {railItems.map(({ bot, state, multiTip, unreadLabel, suggestion, tall, active, badgeVisual }) => (
          <button
            type="button"
            key={bot.id}
            data-bot-id={bot.id}
            {...partner(bot)} {...(bot.enabled ? botSource(bot) : {})}
            className={`nav-rail-btn${tall ? " is-bot-tall" : ""}`}
            aria-label={bot.name}
            onContextMenu={(event) => rightClick(event, { kind: "bot", item: bot })}
            data-state={state}
            data-paused={!bot.enabled || undefined}
            title={railMode === "none" ? [bot.name, multiTip, state !== "unread" && unreadLabel, suggestion ? `${suggestion.count} 条建议：${suggestion.latestTitle}` : ""].filter(Boolean).join(" · ") : undefined}
            aria-current={active || undefined}
            onMouseEnter={railMode === "dock" ? (e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              setDockHover({ id: bot.id, left: Math.round(rect.right + 4), top: Math.round(rect.top + rect.height / 2) });
            } : undefined}
            onMouseLeave={railMode === "dock" ? () => setDockHover((cur) => (cur?.id === bot.id ? null : cur)) : undefined}
            onFocus={railMode === "dock" ? (e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              setDockHover({ id: bot.id, left: Math.round(rect.right + 4), top: Math.round(rect.top + rect.height / 2) });
            } : undefined}
            onBlur={railMode === "dock" ? () => setDockHover((cur) => (cur?.id === bot.id ? null : cur)) : undefined}
            onClick={() => { setDockHover(null); setDockPeek([]); openStation(bot.id); }}
          >
            {badgeVisual(true)}
          </button>
        ))}
      </div>
      {railMode === "dock" && activeDockPills.length > 0 && createPortal(
        <div className="nav-rail-dock-layer" aria-hidden="true">
          {activeDockPills.map((pill) => {
            const item = byId.get(pill.id);
            if (!item) return null;
            const showState = !item.bot.enabled || item.state !== "idle" || !!item.unreadLabel;
            const isRich = dockPeek.length === 0 && !!item.suggestion;
            return (
              <div
                key={pill.id}
                onContextMenu={(event) => rightClick(event, { kind: "bot", item: item.bot })}
                className={`nav-rail-dock-pill${isRich ? " is-rich" : ""}${item.active ? " is-active" : ""}${dockPeek.length > 0 ? " is-peek" : ""}`}
                style={{ left: pill.left, top: pill.top }}
              >
                <div className="nav-rail-dock-row">
                  <span className="nav-rail-dock-name">{item.bot.name}</span>
                  {showState && (
                    <span className="nav-rail-dock-state" style={{ color: item.primaryCol }}>
                      {!item.bot.enabled ? "已暂停" : item.multiTip}
                    </span>
                  )}
                  {item.suggestion && (
                    <span className="nav-rail-dock-sug">
                      <IconSparkle />{isRich ? `${item.suggestion.count} 建议` : item.suggestion.count}
                    </span>
                  )}
                </div>
                {isRich && item.suggestion && (
                  <div className="nav-rail-dock-sug-preview">
                    <span className="nav-rail-dock-sug-title">{item.suggestion.latestTitle}</span>
                    <span className="nav-rail-dock-sug-more">
                      {item.suggestion.count > 1 ? `还有 ${item.suggestion.count - 1} 条建议 · 点击查看` : "点击打开 Bot 主页查看"}
                    </span>
                  </div>
                )}
              </div>
            );
          })}
        </div>,
        document.body,
      )}
      {railMode === "drawer" && drawerBox && createPortal(
        <div
          ref={drawerRef}
          className="nav-rail-bots nav-rail-bots-drawer"
          role="group"
          aria-label="机器人快捷抽屉"
          style={{ ...botStyleVars, left: drawerBox.left, top: drawerBox.top, maxHeight: drawerBox.height }}
          onMouseEnter={clearDrawerTimer}
          onMouseLeave={scheduleCloseDrawer}
          onKeyDown={(e) => { if (e.key === "Escape") setDrawerBox(null); }}
        >
          {railItems.map(({ bot, home, state, multiTip, unreadLabel, suggestion, primaryCol, tall, active, badgeVisual }) => (
            <button
              type="button"
              key={bot.id}
              className={`nav-rail-drawer-row${tall ? " is-bot-tall" : ""}`}
              {...partner(bot)} {...(bot.enabled ? botSource(bot) : {})}
              data-state={state}
              data-paused={!bot.enabled || undefined}
              aria-current={active || undefined}
              onContextMenu={(event) => rightClick(event, { kind: "bot", item: bot })}
              onClick={() => { markRead(`bot:${bot.id}`); setDrawerBox(null); openHome(bot, home); }}
            >
              <span className={`nav-rail-drawer-av${tall ? " is-bot-tall" : ""}`}>{badgeVisual(false)}</span>
              <span className="nav-rail-drawer-copy">
                <span className="nav-rail-drawer-top">
                  <strong className="nav-rail-drawer-name">{bot.name}</strong>
                  {suggestion && <span className="bot-suggestion-meta"><IconSparkle />{suggestion.count}</span>}
                  {suggestion && (state !== "idle" || !bot.enabled) && (
                    <span className="nav-rail-drawer-state" style={{ color: primaryCol }}>{!bot.enabled ? "已暂停" : multiTip}</span>
                  )}
                </span>
                {suggestion
                  ? <span className="nav-rail-drawer-sug"><IconSparkle /><span>{suggestion.latestTitle}</span></span>
                  : <span className="nav-rail-drawer-meta" style={state !== "idle" || !bot.enabled ? { color: primaryCol } : undefined}>
                      {multiTip}{unreadLabel && state !== "unread" ? " · " + unreadLabel : ""}
                    </span>}
              </span>
            </button>
          ))}
        </div>,
        document.body,
      )}
      {entityOverlays}
    </>;
  }

  const totalSuggestions = avatars.reduce((sum, { suggestion }) => sum + (suggestion?.count ?? 0), 0);

  return <section className="nav-section-box bot-nav" aria-label="Bots 区域" data-testid="bots-nav" data-folded={folded || undefined} style={botStyleVars}>
    <header className="nav-head">
      <button type="button" className="nav-fold" aria-label="Bots" aria-expanded={!folded} aria-controls="bots-nav-content" onClick={fold}>
        {folded ? <IconChevronRight /> : <IconChevronDown />}<span>机器人</span>
        {folded && (unread.ids.length > 0 || rows.some(({ unreadLabel }) => unreadLabel)) && <span className="bot-unread-dot" title="有未读 Bot 或群组" />}
        {folded && totalSuggestions > 0 && <span className="bot-suggestion-meta" title={`共有 ${totalSuggestions} 条建议`}><IconSparkle />{totalSuggestions}</span>}
      </button>
      <span className="nav-rule" aria-hidden="true" />
      {folded ? <div className="bot-nav-avatars" title={avatars.map(({ bot }) => bot.name).join("、")}>
        {avatars.slice(0, 3).map(({ bot, suggestion }) => <span className="bot-nav-folded-av" key={bot.id}>
          <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={17} />
          {suggestion && <span className="bot-suggestion-ring is-folded" aria-hidden="true"><IconSparkle /></span>}
        </span>)}
        {avatars.length > 3 && <small>+{avatars.length - 3}</small>}
      </div> : <div className="bot-nav-tools">
        <button type="button" className="nav-action" aria-label="查看团队总览" title="机器人团队总览" onClick={() => nav.open()}><IconPeople /></button>
        <button type="button" className="nav-action" aria-label="搜索 Bots" title="搜索 Bots" aria-pressed={search} onClick={() => { setSearch(!search); if (search) setQuery(""); }}><IconSearch /></button>
        <button type="button" className="nav-action" aria-label="Bot 选项" title="Bot 选项" aria-haspopup="menu" aria-expanded={menu?.type === "options"} onClick={(event) => toggleMenu("options", event)}><IconPlan /></button>
        <button type="button" className="nav-action" aria-label="新建机器人或群组" title="新建机器人或群组" aria-haspopup="menu" aria-expanded={menu?.type === "create"} disabled={!live} onClick={(event) => toggleMenu("create", event)}><IconPlus /></button>
      </div>}
    </header>
    {!folded && <div className="bot-nav-content" id="bots-nav-content">
      {search && <div className="bot-search-box">
        <IconSearch /><input ref={searchBox} aria-label="搜索 Bots" placeholder="搜索名称或消息" value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => {
          if (event.key === "Escape") { event.stopPropagation(); setSearch(false); setQuery(""); }
        }} />
        {query && <button type="button" className="bot-icon-button" aria-label="清空 Bot 搜索" onClick={() => { setQuery(""); searchBox.current?.focus(); }}><IconX /></button>}
      </div>}
      <div className="bot-nav-list" role="group" aria-label="Bots">
        {shownGroups.map(({ group, members }) => <button key={group.id} type="button" className="nav-row bot-nav-group" aria-label={group.name}
          {...botSurface(() => ({ kind: "group", key: group.id, title: group.name, text: "", hint: "松手与小队协作", memberIds: group.memberIds }))}
          {...(members.length && { ...botSource({ id: group.id, name: group.name }), "data-bot-team": JSON.stringify(group.memberIds) })}
          aria-current={nav.groupId === group.id || undefined} onContextMenu={(event) => rightClick(event, { kind: "group", item: group })}
          onClick={() => { markRead(`group:${group.id}`); nav.open({ groupId: group.id }); }}>
          <BotGroupAvatar members={members} size={19} />
          <span className="bot-nav-copy"><span className="bot-nav-title"><strong>{group.name}</strong></span>
            <span className="bot-nav-preview" title={members.map((bot) => bot.name).join("、")}>{members.map((bot) => bot.name).join("、") || "群组暂无成员"}</span></span>
          {unread.has(`group:${group.id}`) && <span className="bot-unread-dot" role="img" aria-label="未读" />}
        </button>)}
        {shown.map(({ bot, home, preview, stamp, status, statusDetail, unreadLabel, suggestion, work }) => {
          const card = bot.enabled && work && tasksById.has(work.taskId) && !tasksById.get(work.taskId)?.archivedAt ? work : undefined;
          const meter = card && progressOf(card);
          const tickets = bot.taskId ? ticketsByTask.get(bot.taskId) ?? [] : [];
          const summary = botTicketSummary(tickets);
          const listId = `bot-nav-tickets-${bot.id}`;
          const expanded = expandedTickets.has(bot.id);
          const workers = detail.workers.filter((item) => item.botId === bot.id).flatMap(({ taskId }) => {
            const task = tasksById.get(taskId);
            const workerChats = byTask.get(taskId) ?? [];
            if (!task || task.archivedAt || (filters.hideIdleWorkers && !workerChats.some(isActive))) return [];
            return [{ task, session: workerChats.find((session) => session.kind === "main" && !session.parentId) }];
          });
          const selected = nav.botId === bot.id || (!!bot.taskId && nav.taskId === bot.taskId);
          const statusId = `bot-nav-status-${bot.id}`;
          const label = !bot.enabled ? statusLabels.paused : status === "unread" && unreadLabel ? unreadLabel : statusLabels[status];
          const timestamp = stamp ? relativeTime(stamp) : "";
          const multiTip = bot.enabled && statusDetail.total > 1
            ? statusDetail.entries.map(({ status: st, count }) => `${count} ${statusLabels[st]}`).join(" · ")
            : label;
          const ringBg = botStatusRingBackground(statusDetail.segments, bs, bot.enabled, !!unreadLabel);
          const expBloom = bot.enabled && status !== "idle" && status !== "paused" ? botStatusRingBloom(bs.glow) : {};
          const tooltip = [bot.name, multiTip, suggestion && `${suggestion.count} 条建议：${suggestion.latestTitle}`, bot.enabled && status === "archivable" && "可以归档工单专题", timestamp, manual && "拖动或 Alt + ↑ / ↓ 调整顺序"].filter(Boolean).join(" · ");
          return <div className="bot-nav-item" key={bot.id} data-bot-id={bot.id} data-paused={!bot.enabled || undefined} data-tickets={!!summary || undefined} data-work={!!card || undefined}
            >
            <button type="button" className="nav-row bot-nav-profile" aria-label={bot.name} aria-describedby={statusId} aria-current={selected || undefined}
              {...(manual || bot.enabled ? botSource(bot, manual) : {})}
              {...partner(bot)}
              data-bot-sort={manual ? "" : undefined}
              title={tooltip}
              onContextMenu={(event) => rightClick(event, { kind: "bot", item: bot })}
              onClick={() => { markRead(`bot:${bot.id}`); openHome(bot, home); }}
              onKeyDown={(event) => {
                if (!manual || !event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
                event.preventDefault();
                const after = event.key === "ArrowDown";
                const next = shown[shown.findIndex((entry) => entry.bot.id === bot.id) + (after ? 1 : -1)]?.bot.id;
                if (next) move(bot.id, next, after);
              }}>
              <span className="bot-avatar-ring-wrap">
                {bs.expandedRing && ringBg && ringBg !== "paused" && (
                  <span className="bot-avatar-ring-glow" aria-hidden="true" style={{ inset: -Math.max(1.5, bs.gap + 0.8) }}>
                    {expBloom.bloom && <span className="bot-avatar-ring bot-avatar-ring-bloom" style={{ padding: Math.min(3.2, bs.thickness + 0.8), background: ringBg, ...expBloom.bloom }} />}
                    <span className="bot-avatar-ring" style={{ padding: Math.min(2.4, bs.thickness), background: ringBg, filter: expBloom.coreFilter }} />
                  </span>
                )}
                <span className="bot-avatar-frame is-expanded" data-frame={bs.frame} data-active={bot.enabled && status !== "idle" ? "true" : undefined}
                  style={bot.enabled && status !== "idle" ? ({ "--bot-frame-accent": status === "unread" ? bs.colors.unread : status === "paused" ? "var(--text-faint)" : bs.colors[status] } as CSSProperties) : undefined}>
                  <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={26} />
                </span>
                {suggestion && <span className="bot-suggestion-ring is-expanded" aria-hidden="true"><IconSparkle /></span>}
              </span>
              <span className="bot-nav-copy">
                <span className="bot-nav-title"><strong>{bot.name}</strong>
                  {(unread.has(`bot:${bot.id}`) || (unreadLabel && (!bot.enabled || status !== "unread"))) && <span className="bot-unread-dot" role="img" aria-label="未读" />}
                  {suggestion && <span className="bot-suggestion-meta" title={`${suggestion.count} 条建议：${suggestion.latestTitle}`} aria-label={`${suggestion.count} 条建议`}><IconSparkle />{suggestion.count}</span>}
                  <span className="bot-nav-status" id={statusId} data-state={bot.enabled ? status : "paused"}>
                    {bot.enabled && <svg viewBox="0 0 16 16" aria-hidden="true"><path d={statusPaths[status]} /></svg>}{label}
                  </span>
                </span>
                {bot.enabled && !summary && !card && (statusDetail.total > 1 && bs.expandedMulti !== "preview"
                  ? <span className="bot-nav-multi-status" aria-label={multiTip}>
                      {statusDetail.entries.map(({ status: st, count }) => <span key={st} className="bot-nav-chip" data-state={st}
                        style={bs.expandedMulti === "chips" ? { color: bs.colors[st], background: `color-mix(in srgb, ${bs.colors[st]} 16%, transparent)` } : undefined}>
                        <i aria-hidden="true" style={{ background: bs.colors[st] }} />{bs.expandedMulti === "chips" ? `${count} ${statusLabels[st]}` : count}
                      </span>)}
                    </span>
                  : <span className="bot-nav-secondary"><span className="bot-nav-preview" title={preview}>{preview}</span>
                      {stamp && <time dateTime={stamp}>{timestamp}</time>}
                    </span>)}
              </span>
            </button>
            {card && <button type="button" className="bot-nav-work" data-activity={watching(card) ? "follow" : card.activity} title={`${card.project} · ${card.title} · ${card.status}`}
              aria-label={`打开任务 · ${card.title}`} onClick={() => nav.openChat(card.taskId, undefined, bot.id)}>
              <span>{card.title}</span>
              <small>{finished(card) ? card.status : watching(card) ? "跟进" : card.roles.includes("lead") ? "带队" : card.status}
                {meter && ` · ${meter.label}${meter.done}/${meter.total}`}<RunClock card={card} />
                {finished(card) && <time>{relativeTime(card.acceptedAt ?? card.updatedAt)}</time>}
              </small>
            </button>}
            {summary && <button type="button" className="bot-nav-ticket-summary" aria-label={`${bot.name} · ${summary}`} aria-controls={listId} aria-expanded={expanded}
              title={summary} onClick={() => setExpandedTickets((current) => {
                const next = new Set(current);
                if (next.has(bot.id)) next.delete(bot.id); else next.add(bot.id);
                return next;
              })}><span className="bot-nav-ticket-full">{summary}</span><span className="bot-nav-ticket-short">{botTicketSummary(tickets, true)}</span>{expanded ? <IconChevronDown /> : <IconChevronRight />}</button>}
            {/* 2026-11-30 用户定：机器人下面不再单列「主聊天」行，点机器人本身就进主聊天；这里只在工单展开或有执行任务时出现，免得空着一段竖线 */}
            {(expanded && !!tickets.length || !!workers.length) && <div className="bot-nav-chats">
              {!!tickets.length && <div id={listId} className="bot-nav-tickets" role="group" aria-label={`${bot.name} 的工单`} hidden={!expanded}>
                {tickets.map(({ job, status: ticketStatus, label: ticketLabel }) => <button key={job.id} type="button" className="nav-row bot-nav-ticket" aria-haspopup="dialog"
                  title={`${job.item.number} · ${job.item.title} · ${ticketLabel}`} onClick={() => setSelectedTicket({ botId: bot.id, job })}>
                  <span className="bot-nav-ticket-meta"><span>{job.item.number}</span><span className="bot-nav-status" data-state={ticketStatus}>
                    <svg viewBox="0 0 16 16" aria-hidden="true"><path d={statusPaths[ticketStatus]} /></svg>{ticketLabel}</span></span>
                  <span className="bot-nav-ticket-title">{job.item.title}</span>
                </button>)}
              </div>}
              {workers.filter(({ task }) => task.id !== card?.taskId).map(({ task, session }) => <button key={task.id} type="button" className="nav-row bot-nav-chat" title={task.title}
                aria-current={nav.taskId === task.id || undefined} onClick={() => nav.openChat(task.id, session?.id, bot.id)}><IconWorktree /><span>{task.title}</span></button>)}
            </div>}
          </div>;
        })}
        {!shown.length && !shownGroups.length && <p className="bot-nav-empty">{term ? "没有匹配的 Bot 或群组" : bots.length ? "当前没有显示的 Bot" : "还没有 Bot"}</p>}
      </div>
    </div>}
    {orderAttention && selectedTicket && <SidebarPlaneJob key={selectedTicket.job.id} link={link} ticket={selectedTicket.job} botId={selectedTicket.botId} tasks={tasks}
      onClose={() => setSelectedTicket(undefined)} onOpen={(taskId, sessionId) => { setSelectedTicket(undefined); nav.openChat(taskId, sessionId, selectedTicket.botId); }} />}
    {menu && <BotNavMenu anchor={menu} key={menu.type} sort={sort} filters={filters} onClose={() => setMenu(undefined)}
      onSort={(value) => { setSort(value); writeStored(SORT_KEY, value); }}
      onFilter={(key) => { const next = { ...filters, [key]: !filters[key] }; setFilters(next); writeStoredJson(FILTER_KEY, next); }}
      onCreate={setCreation} onWorkbench={() => nav.open()} onSettings={nav.openSettings} />}
    {entityOverlays}
    {creation && <BotCreation entry={creation} link={link} bots={bots} profiles={profiles} workspaces={workspaces}
      onClose={() => setCreation(undefined)}
      onBot={(bot) => { setCreation(undefined); setQuery(""); nav.open({ botId: bot.id }); }}
      onGroup={(group) => { setQuery(""); nav.open({ groupId: group.id }); }} />}
  </section>;
}
