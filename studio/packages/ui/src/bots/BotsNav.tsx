import { useMovableRef } from "../lib/dialogMove.js";
import { useWorkbenchEntry } from "../lib/features.js";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { inTurn, isCommon, type ModelProfile, type PlaneBotAttention, type Session, type StudioBot, type Task, type Workspace } from "@amo-studio/protocol";
import { call, copyText, type HostLink } from "../host/client.js";
import { statusLabels, useBotActivity } from "./BotActivity.js";
import { useWatches } from "./localWatches.js";
import { extractReplyLines } from "../task/replyNavModel.js";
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
import { BotFolderDialog, type BotFolderDialogState } from "./BotFolderDialog.js";
import { BotGroupDialog } from "./BotGroupDialog.js";
import { folderOfBot, useBotFolders, type BotFolder } from "./botFolders.js";
import { BOT_SORTS, BotNavMenu, type BotFilters, type BotMenuAnchor, type BotSort } from "./BotNavMenu.js";
import { BotRailOrbit, type RailBotEntry } from "./BotRailOrbit.js";
import { groupMembers, useBotGroups, useBots } from "./roster.js";
import { botTicketSummary, type BotNavStatusDetail } from "./botNavStatus.js";
import { currentWork, directoryStatus, finished, progressOf, watching } from "./workDisplay.js";
import { RunClock } from "./WorkThread.js";
import { BOT_SHORT_LABELS, botStatusCssVars, botStatusGlowFilter, botStatusRingBackground, botStatusRingBloom } from "./botStatusVisual.js";

const FOLD_KEY = "amo.bots.folded";
const GROUPS_FOLD_KEY = "amo.botGroups.folded";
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

function GroupChatIcon() {
  return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2.5 4.2A1.7 1.7 0 0 1 4.2 2.5h5.6a1.7 1.7 0 0 1 1.7 1.7v3.6a1.7 1.7 0 0 1-1.7 1.7H6.2l-2.4 2v-2H4.2a1.7 1.7 0 0 1-1.7-1.7V4.2Z" />
    <path d="M11.5 5.5h.8a1.5 1.5 0 0 1 1.5 1.5v3.2a1.5 1.5 0 0 1-1.5 1.5h-.3v1.8l-2-1.8H7.2" />
  </svg>;
}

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
  const botFolders = useBotFolders(link);
  function dropIntoFolder(draggedBotId: string, folderId: string) {
    const dragged = bots.find((b) => b.id === draggedBotId);
    const folder = botFolders.folders.find((f) => f.id === folderId);
    if (!dragged || !folder) return;
    if (folder.botIds.includes(draggedBotId)) return;
    void botFolders.moveBot(draggedBotId, folderId, `已将「${dragged.name}」加入「${folder.name}」`);
  }
  function ejectFromFolder(draggedBotId: string) {
    const dragged = bots.find((b) => b.id === draggedBotId);
    const current = folderOfBot(botFolders.folders, draggedBotId);
    if (!dragged || !current) return;
    void botFolders.moveBot(draggedBotId, null, `已将「${dragged.name}」移出「${current.name}」`);
  }
  function dropOnBot(draggedBotId: string, targetBot: StudioBot) {
    if (draggedBotId === targetBot.id) return;
    const dragged = bots.find((b) => b.id === draggedBotId);
    if (!dragged) return;
    const existing = folderOfBot(botFolders.folders, targetBot.id);
    if (existing) {
      if (existing.botIds.includes(draggedBotId)) return;
      void botFolders.moveBot(draggedBotId, existing.id, `已将「${dragged.name}」加入「${existing.name}」`);
      return;
    }
    const rawName = `${targetBot.name}·${dragged.name}`;
    const name = rawName.length > 14 ? `${targetBot.name}等` : rawName;
    void botFolders.create({ name, botIds: [targetBot.id, draggedBotId] }, `已创建文件夹「${name}」（右键可重命名）`);
  }
  const partner = (bot: StudioBot) => botSurface(() => {
    const existing = folderOfBot(botFolders.folders, bot.id);
    return {
      kind: "partner",
      key: bot.id,
      title: bot.name,
      text: "",
      hint: existing ? `松手加入「${existing.name}」` : `松手与「${bot.name}」创建文件夹`,
      memberIds: [bot.id],
      reorder: (id, after) => move(id, bot.id, after),
      onDrop: (draggedId) => dropOnBot(draggedId, bot),
      disabled: !bot.enabled,
    };
  });
  const skin = useActiveSkin();
  const bs = skin.botStatus;
  const botStyleVars = useMemo(() => botStatusCssVars(bs), [bs]);
  const [folded, setFolded] = useState(() => readStored(FOLD_KEY) === "1");
  const [groupsFolded, setGroupsFolded] = useState(() => readStored(GROUPS_FOLD_KEY) === "1");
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
  const [folderContext, setFolderContext] = useState<{ folder: BotFolder; x: number; y: number; trigger: HTMLElement }>();
  const [edit, setEdit] = useState<BotEntityEdit>();
  const [folderDialog, setFolderDialog] = useState<BotFolderDialogState>();
  const [groupDialog, setGroupDialog] = useState<{ initialName?: string; initialMemberIds?: readonly string[] }>();
  const [railGroupsAnchor, setRailGroupsAnchor] = useState<{ left: number; top: number } | null>(null);
  const [creation, setCreation] = useState<BotCreationEntry>();
  const [expandedTickets, setExpandedTickets] = useState<ReadonlySet<string>>(() => new Set());
  const orderAttention = useWorkbenchEntry("orderAttention");
  const [selectedTicket, setSelectedTicket] = useState<{ botId: string; job: PlaneBotAttention }>();
  const searchBox = useRef<HTMLInputElement>(null);
  const railListRef = useRef<HTMLDivElement>(null);
  const railGroupsBtnRef = useRef<HTMLButtonElement>(null);
  const railGroupsPopRef = useRef<HTMLDivElement>(null);
  const movableRef = useMovableRef(railGroupsPopRef);
  const drawerRef = useRef<HTMLDivElement>(null);
  const drawerTimer = useRef<number | null>(null);
  const [drawerBox, setDrawerBox] = useState<{ left: number; top: number; height: number; scrollTop: number } | null>(null);
  const railMode = bs.railName;
  useEffect(() => { if (!orderAttention) setSelectedTicket(undefined); }, [orderAttention]);
  useEffect(() => { if (search && !folded) searchBox.current?.focus(); }, [search, folded]);
  useEffect(() => () => { if (drawerTimer.current !== null) window.clearTimeout(drawerTimer.current); }, []);
  useEffect(() => {
    if (!rail || railMode !== "drawer") setDrawerBox(null);
    if (!rail) setRailGroupsAnchor(null);
  }, [rail, railMode]);
  useEffect(() => {
    if (!railGroupsAnchor) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (railGroupsPopRef.current?.contains(target) || railGroupsBtnRef.current?.contains(target)) return;
      if ((target as Element).closest?.(".action-menu, .bot-dialog, .bot-backdrop")) return;
      setRailGroupsAnchor(null);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        setRailGroupsAnchor(null);
        railGroupsBtnRef.current?.focus({ preventScroll: true });
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [railGroupsAnchor]);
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
    const preview = updates ? `${updates} 条未读通知` : patrol ? `自主巡视 · ${patrol.title}` : follows && !hasNewReply ? `已设 ${follows} 项提醒`
      : extractReplyLines(detail.previews[bot.id] ?? "").lines.join(" ") || bot.purpose;
    return { bot, home, stamp: chats[0]?.updatedAt ?? "", status, statusDetail, unreadLabel, suggestion, active: bot.enabled && status !== "idle", preview, work };
  });
  const sorted = sort === "manual" ? navOrder(rows, order.ids, [], ({ bot }) => bot.id) : rows.sort((a, b) => {
    const names = byName.compare(a.bot.name, b.bot.name);
    if (sort === "name") return names;
    const recent = compareRecent(a.stamp, b.stamp) || names;
    return sort === "activity" ? Number(b.active) - Number(a.active) || recent : recent;
  });
  const shown = sorted.filter(({ bot, preview, work }) => (!filters.hidePaused || bot.enabled) && normalizeSearch(`${bot.name} ${bot.purpose} ${preview} ${work?.title ?? ""}`).includes(term));
  const allGroups = groups.map((group) => ({ group, members: groupMembers(group, bots) }));
  const shownGroups = allGroups.filter(({ group, members }) => normalizeSearch(`${group.name} ${members.map((bot) => bot.name).join(" ")}`).includes(term));
  const unreadGroupCount = groups.filter((group) => unread.has(`group:${group.id}`)).length;
  const avatars = sorted.filter(({ bot }) => !filters.hidePaused || bot.enabled);
  const manual = sort === "manual";

  function fold() {
    setMenu(undefined);
    setContext(undefined);
    setFolded(!folded);
    writeStored(FOLD_KEY, folded ? "0" : "1");
  }

  function foldGroups() {
    setMenu(undefined);
    setContext(undefined);
    setGroupsFolded(!groupsFolded);
    writeStored(GROUPS_FOLD_KEY, groupsFolded ? "0" : "1");
  }

  function toggleRailGroups() {
    if (railGroupsAnchor) {
      setRailGroupsAnchor(null);
      return;
    }
    const rect = railGroupsBtnRef.current?.getBoundingClientRect();
    if (!rect) return;
    setDrawerBox(null);
    setContext(undefined);
    setRailGroupsAnchor({ left: Math.round(rect.right + 8), top: Math.max(12, Math.min(Math.round(rect.top), window.innerHeight - 280)) });
  }

  function toggleMenu(type: BotMenuAnchor["type"], event: MouseEvent<HTMLButtonElement>) {
    const trigger = event.currentTarget;
    const rect = trigger.getBoundingClientRect();
    setContext(undefined);
    setMenu(menu?.type === type ? undefined : { type, trigger, x: rect.left, y: rect.bottom + 5 });
  }

  function openHome(botId: string) {
    const home = rows.find(row => row.bot.id === botId)?.home;
    markRead(`bot:${botId}`);
    if (home?.taskId) {
      nav.openChat(home.taskId, home.id, botId, true);
      return;
    }
    nav.open({ botId, chat: "empty-home" });
  }

  function rightClick(event: MouseEvent<HTMLElement>, entity: BotEntity) {
    event.preventDefault();
    // 名牌和抽屉会随菜单打开而消失，关闭菜单时让焦点回到对应的头像。
    const trigger = railListRef.current?.querySelector<HTMLButtonElement>(`[data-bot-id="${CSS.escape(entity.item.id)}"]`) ?? event.currentTarget;
    const bounds = trigger.getBoundingClientRect();
    if (rail) {
      setDrawerBox(null);
    }
    setMenu(undefined);
    setFolderContext(undefined);
    setContext({ entity, trigger, x: event.clientX || bounds.right, y: event.clientY || bounds.top });
  }

  function rightClickFolder(event: MouseEvent<HTMLElement>, folder: BotFolder) {
    event.preventDefault();
    const trigger = event.currentTarget;
    const bounds = trigger.getBoundingClientRect();
    setMenu(undefined);
    setContext(undefined);
    setFolderContext({ folder, trigger, x: event.clientX || bounds.right, y: event.clientY || bounds.top });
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
    const remove = { label: entity.kind === "group" ? "删除团队…" : "删除 Bot…", icon: <IconTrash />, disabled: !live, danger: true, run: () => setEdit({ action: "delete", entity }) };
    if (entity.kind === "group") {
      return [[rename, { label: "管理成员…", icon: <IconPeople />, disabled: !live, run: () => setEdit({ action: "members", entity }) }, mark], [remove]];
    }
    const bot = entity.item;
    const path = (bot.workspaceId ? workspaces.find((workspace) => workspace.id === bot.workspaceId) : workspaces.find(isCommon))?.path;
    const currentFolder = folderOfBot(botFolders.folders, bot.id);
    const otherFolders = botFolders.folders.filter((f) => f.id !== currentFolder?.id);
    const folderActions: MenuAction[] = [
      ...(currentFolder ? [{
        label: `移出「${currentFolder.name}」`,
        icon: <IconX />,
        run: () => {
          void botFolders.moveBot(bot.id, null, `已将「${bot.name}」移回顶层`);
        },
      }] : []),
      ...otherFolders.slice(0, 4).map((folder) => ({
        label: currentFolder ? `移到「${folder.name}」` : `移入「${folder.name}」`,
        icon: <span className="bot-nav-folder-dot" style={{ background: folder.color }} />,
        run: () => {
          void botFolders.moveBot(bot.id, folder.id, `已将「${bot.name}」放入「${folder.name}」`);
        },
      })),
      {
        label: "新建文件夹并移入…",
        icon: <IconPlus />,
        run: () => setFolderDialog({ mode: "create", initialBotId: bot.id }),
      },
    ];
    return [[{ label: "机器人工位…", icon: <IconSparkle />, run: () => openStation(bot.id) },
      { label: "带队专题…", icon: <IconPeople />, run: () => nav.openLeadTopics(bot.id) }],
    folderActions,
    [rename,
      { label: "机器人设置…", icon: <IconPlan />, run: () => nav.openSettings(bot.id) },
      { label: bot.enabled ? "暂停 Bot" : "继续 Bot", icon: bot.enabled ? <IconPause /> : <IconAgent />, disabled: !live, run: () => {
        void call(link, "PATCH /api/bots/:id", { id: bot.id }, { enabled: !bot.enabled }).catch((err) => showToast({ text: String(err.message ?? err), error: true }));
      } }],
    [{ label: "复制工作目录", title: "复制机器人的默认工作目录", icon: <IconCopy />, disabled: !path, run: () => {
      if (path) void copyText(path).then(() => showToast({ text: "已复制工作目录路径" })).catch((err) => showToast({ text: String(err.message ?? err), error: true }));
    } }, mark], [remove]];
  }

  function folderMenuActions(folder: BotFolder): MenuAction[][] {
    return [[
      { label: "用成员新建团队…", icon: <IconPeople />, disabled: !live, run: () => setGroupDialog({ initialName: folder.name, initialMemberIds: folder.botIds }) },
      { label: "编辑文件夹与成员…", icon: <IconEdit />, run: () => setFolderDialog({ mode: "edit", folder }) },
    ], [
      { label: "解散文件夹", icon: <IconTrash />, danger: true, run: () => {
        void botFolders.remove(folder.id, `已解散「${folder.name}」，成员已放回顶层`);
      } },
    ]];
  }

  function move(from: string, to: string, after: boolean) {
    order.save(moveNav(sorted.map(({ bot }) => bot.id), from, to, after));
  }

  const entityOverlays = <>
    {context && createPortal(<ActionMenu label={context.entity.kind === "group" ? "团队操作" : "Bot 操作"} at={context} groups={entityActions(context.entity)} focus onClose={closeContext} />, document.body)}
    {folderContext && createPortal(<ActionMenu label="文件夹操作" at={folderContext} groups={folderMenuActions(folderContext.folder)} focus onClose={() => {
      if (document.activeElement?.closest(".action-menu")) folderContext.trigger.focus({ preventScroll: true });
      setFolderContext(undefined);
    }} />, document.body)}
    {edit && <BotEntityDialog link={link} bots={bots} edit={edit} onClose={() => setEdit(undefined)} onDeleted={(entity) => {
      markRead(`${entity.kind}:${entity.item.id}`);
      const current = entity.kind === "group" ? nav.groupId === entity.item.id : nav.botId === entity.item.id || (!!entity.item.taskId && nav.taskId === entity.item.taskId);
      if (current) nav.open();
    }} />}
    {folderDialog && <BotFolderDialog
      state={folderDialog}
      bots={bots}
      folders={botFolders.folders}
      onClose={() => setFolderDialog(undefined)}
      onSave={(data) => {
        if (folderDialog.mode === "create") {
          void botFolders.create(data, `已创建文件夹「${data.name}」`);
        } else {
          void botFolders.update(folderDialog.folder, data, `已更新文件夹「${data.name}」`);
        }
      }}
    />}
    {groupDialog && <BotGroupDialog
      link={link}
      bots={bots}
      initialName={groupDialog.initialName}
      initialMemberIds={groupDialog.initialMemberIds}
      onClose={() => setGroupDialog(undefined)}
      onSaved={(group) => {
        setGroupDialog(undefined);
        setRailGroupsAnchor(null);
        setQuery("");
        nav.open({ groupId: group.id });
      }}
    />}
  </>;

  const renderGroupRow = ({ group, members }: typeof allGroups[number], closePopover = false) => (
    <button key={group.id} type="button" className="nav-row bot-nav-group" aria-label={group.name}
      {...botSurface(() => ({ kind: "group", key: group.id, title: group.name, text: "", hint: "松手与团队协作", memberIds: group.memberIds }))}
      {...(members.length && { ...botSource({ id: group.id, name: group.name }), "data-bot-team": JSON.stringify(group.memberIds) })}
      aria-current={nav.groupId === group.id || undefined} onContextMenu={(event) => rightClick(event, { kind: "group", item: group })}
      onClick={() => { markRead(`group:${group.id}`); if (closePopover) setRailGroupsAnchor(null); nav.open({ groupId: group.id }); }}>
      <BotGroupAvatar members={members} size={19} onOpenHome={openHome} />
      <span className="bot-nav-copy">
        <span className="bot-nav-title"><strong>{group.name}</strong><span className="bot-group-count">{members.length}人</span></span>
        <span className="bot-nav-preview" title={members.map((bot) => bot.name).join("、")}>{members.map((bot) => bot.name).join("、") || "团队暂无成员"}</span>
      </span>
      {unread.has(`group:${group.id}`) && <span className="bot-unread-dot" role="img" aria-label="未读" />}
    </button>
  );

  if (rail) {
    const railGroupsTrigger = <>
      <button
        ref={railGroupsBtnRef}
        type="button"
        className="nav-rail-btn nav-rail-groups-btn"
        data-testid="nav-rail-groups"
        aria-label="机器人团队"
        aria-haspopup="dialog"
        aria-expanded={!!railGroupsAnchor}
        aria-current={!!nav.groupId || undefined}
        title={groups.length ? `机器人团队（${groups.length} 个）` : "机器人团队 · 点击新建或查看"}
        onClick={toggleRailGroups}
      >
        <GroupChatIcon />
        {unreadGroupCount > 0 && <span className="nav-rail-dot attention" aria-label={`${unreadGroupCount} 个团队有未读消息`} />}
      </button>
      {railGroupsAnchor && createPortal(
        <div
          ref={movableRef}
          className="nav-rail-groups-popover"
          role="dialog"
          aria-label="机器人团队"
          style={{ left: railGroupsAnchor.left, top: railGroupsAnchor.top }}
        >
          <header className="nav-rail-groups-head">
            <span>机器人团队{groups.length > 0 ? ` · ${groups.length}` : ""}</span>
            <button
              type="button"
              className="bot-icon-button"
              aria-label="新建团队"
              title="新建团队"
              disabled={!live}
              onClick={() => { setRailGroupsAnchor(null); setGroupDialog({}); }}
            >
              <IconPlus />
            </button>
          </header>
          <div className="nav-rail-groups-list">
            {allGroups.length ? allGroups.map((entry) => renderGroupRow(entry, true)) : (
              <div className="nav-rail-groups-empty">
                <p>还没有团队</p>
                <button type="button" className="add-ws-toggle" disabled={!live} onClick={() => { setRailGroupsAnchor(null); setGroupDialog({}); }}>
                  + 新建团队
                </button>
              </div>
            )}
          </div>
        </div>,
        document.body,
      )}
    </>;
    if (!avatars.length) {
      return <>
        {railGroupsTrigger}
        {entityOverlays}
      </>;
    }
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
      const { bot, status, statusDetail, unreadLabel, suggestion } = row;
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
      const badgeVisual = <>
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
          <BotAvatar botId={null} name={bot.name} avatar={bot.avatar} size={tall || bs.style === "dock" ? 20 : 22} />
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
      return { bot, state, multiTip, unreadLabel, suggestion, primaryCol, tall, active, badgeVisual };
    });
    if (railMode !== "drawer") {
      return <>
        {railGroupsTrigger}
        <BotRailOrbit
          railItems={railItems as RailBotEntry[]}
          folders={botFolders.folders}
          railMode={railMode}
          orbitStyle={bs.orbitStyle}
          botStyleVars={botStyleVars}
          hasOverlay={!!(context || folderContext || edit || folderDialog || groupDialog || railGroupsAnchor)}
          botDropProps={(bot) => partner(bot)}
          onOpenBot={openHome}
          onBotContextMenu={(event, bot) => rightClick(event, { kind: "bot", item: bot })}
          onFolderContextMenu={rightClickFolder}
          onDropToFolder={dropIntoFolder}
          onEjectFromFolder={ejectFromFolder}
        />
        {entityOverlays}
      </>;
    }
    return <>
      {railGroupsTrigger}
      <div
        ref={railListRef}
        className="nav-rail-bots"
        role="group"
        aria-label="机器人聊天"
        data-rail-name={railMode}
        style={botStyleVars}
        onMouseEnter={openDrawer}
        onMouseLeave={scheduleCloseDrawer}
      >
        {railItems.map(({ bot, state, tall, active, badgeVisual }) => (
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
            aria-current={active || undefined}
            onClick={() => openHome(bot.id)}
          >
            {badgeVisual}
          </button>
        ))}
      </div>
      {drawerBox && createPortal(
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
          {railItems.map(({ bot, state, multiTip, unreadLabel, suggestion, primaryCol, tall, active, badgeVisual }) => (
            <button
              type="button"
              key={bot.id}
              className={`nav-rail-drawer-row${tall ? " is-bot-tall" : ""}`}
              {...partner(bot)} {...(bot.enabled ? botSource(bot) : {})}
              data-state={state}
              data-paused={!bot.enabled || undefined}
              aria-current={active || undefined}
              onContextMenu={(event) => rightClick(event, { kind: "bot", item: bot })}
              onClick={() => { setDrawerBox(null); openHome(bot.id); }}
            >
              <span className={`nav-rail-drawer-av${tall ? " is-bot-tall" : ""}`}>{badgeVisual}</span>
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
  const botUnread = rows.some(({ bot, unreadLabel }) => unread.has(`bot:${bot.id}`) || !!unreadLabel);

  return <>
  {/* 2026-12-29 用户定：机器人团队作为独立一级区块放在「机器人」正上方，与机器人文件夹彻底分开。 */}
  <section className="nav-section-box bot-groups-nav" aria-label="机器人团队" data-testid="bot-groups-nav" data-folded={groupsFolded || undefined}>
    <header className="nav-head">
      <button type="button" className="nav-fold" aria-label="机器人团队" aria-expanded={!groupsFolded} aria-controls="bot-groups-content" onClick={foldGroups}>
        {groupsFolded ? <IconChevronRight /> : <IconChevronDown />}<span>机器人团队</span>
        {groupsFolded && unreadGroupCount > 0 && <span className="bot-unread-dot" title="有未读团队消息" />}
      </button>
      {groupsFolded && groups.length > 0 && <span className="bot-groups-folded-count">{groups.length}</span>}
      <div className="bot-nav-tools">
        <button type="button" className="nav-action" aria-label="新建团队" title="新建团队" disabled={!live} onClick={() => setGroupDialog({})}><IconPlus /></button>
      </div>
    </header>
    {!groupsFolded && <div className="bot-nav-content" id="bot-groups-content">
      <div className="bot-nav-list" role="group" aria-label="机器人团队列表">
        {shownGroups.map((entry) => renderGroupRow(entry))}
        {!shownGroups.length && (term ? <p className="bot-nav-empty">没有匹配的团队</p> : (
          <button type="button" className="add-ws-toggle" disabled={!live} onClick={() => setGroupDialog({})} data-testid="new-bot-group">
            + 新建团队
          </button>
        ))}
      </div>
    </div>}
  </section>
  <section className="nav-section-box bot-nav" aria-label="Bots 区域" data-testid="bots-nav" data-folded={folded || undefined} style={botStyleVars}>
    <header className="nav-head">
      <button type="button" className="nav-fold" aria-label="Bots" aria-expanded={!folded} aria-controls="bots-nav-content" onClick={fold}>
        {folded ? <IconChevronRight /> : <IconChevronDown />}<span>机器人</span>
        {folded && botUnread && <span className="bot-unread-dot" title="有未读 Bot" />}
        {folded && totalSuggestions > 0 && <span className="bot-suggestion-meta" title={`共有 ${totalSuggestions} 条建议`}><IconSparkle />{totalSuggestions}</span>}
      </button>
      {folded ? <div className="bot-nav-avatars" title={avatars.map(({ bot }) => bot.name).join("、")}>
        {avatars.slice(0, 3).map(({ bot, suggestion }) => <span className="bot-nav-folded-av" key={bot.id}>
          <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={17} onOpenHome={openHome} />
          {suggestion && <span className="bot-suggestion-ring is-folded" aria-hidden="true"><IconSparkle /></span>}
        </span>)}
        {avatars.length > 3 && <small>+{avatars.length - 3}</small>}
      </div> : <div className="bot-nav-tools">
        <button type="button" className="nav-action" aria-label="查看团队总览" title="机器人团队总览" onClick={() => nav.open()}><IconPeople /></button>
        <button type="button" className="nav-action" aria-label="搜索 Bots" title="搜索 Bots" aria-pressed={search} onClick={() => { setSearch(!search); if (search) setQuery(""); }}><IconSearch /></button>
        <button type="button" className="nav-action" aria-label="Bot 选项" title="Bot 选项" aria-haspopup="menu" aria-expanded={menu?.type === "options"} onClick={(event) => toggleMenu("options", event)}><IconPlan /></button>
        <button type="button" className="nav-action" aria-label="新建机器人" title="新建机器人或文件夹" aria-haspopup="menu" aria-expanded={menu?.type === "create"} disabled={!live} onClick={(event) => toggleMenu("create", event)}><IconPlus /></button>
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
        {(() => {
          const renderBotRow = ({ bot, preview, stamp, status, statusDetail, unreadLabel, suggestion, work }: typeof shown[number]) => {
            const card = bot.enabled && work && tasksById.has(work.taskId) && !tasksById.get(work.taskId)?.archivedAt ? work : undefined;
            const meter = card && !card.progress && progressOf(card);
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
            return <div className="bot-nav-item" key={bot.id} data-bot-id={bot.id} data-paused={!bot.enabled || undefined} data-tickets={!!summary || undefined} data-work={!!card || undefined}>
              <button type="button" className="nav-row bot-nav-profile" aria-label={bot.name} aria-describedby={statusId} aria-current={selected || undefined}
                {...(manual || bot.enabled ? botSource(bot, manual) : {})}
                {...partner(bot)}
                data-bot-sort={manual ? "" : undefined}
                title={tooltip}
                onContextMenu={(event) => rightClick(event, { kind: "bot", item: bot })}
                onClick={() => openHome(bot.id)}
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
                    <BotAvatar botId={null} name={bot.name} avatar={bot.avatar} size={26} />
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
                <small>{finished(card) ? card.status : watching(card) ? "跟进" : card.status}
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
          };

          if (term || !botFolders.folders.length) {
            return shown.map(renderBotRow);
          }

          const shownById = new Map(shown.map((entry) => [entry.bot.id, entry]));
          const inFolder = new Set<string>();
          const folderBlocks = botFolders.folders.map((folder) => {
            const members = folder.botIds.map((id) => shownById.get(id)).filter((entry): entry is typeof shown[number] => !!entry);
            for (const m of members) inFolder.add(m.bot.id);
            const hasUrgent = members.some((m) => m.bot.enabled && (m.status === "help" || m.status === "unread" || !!m.unreadLabel));
            return (
              <div key={folder.id} className="bot-nav-folder" style={{ "--folder-color": folder.color } as CSSProperties}>
                <button
                  type="button"
                  className="bot-nav-folder-head"
                  {...botSurface(() => ({
                    kind: "group",
                    key: `folder:${folder.id}`,
                    title: folder.name,
                    text: "",
                    hint: `松手加入「${folder.name}」`,
                    onDrop: (draggedId) => dropIntoFolder(draggedId, folder.id),
                  }))}
                  aria-expanded={!folder.collapsed}
                  onClick={() => botFolders.toggleCollapsed(folder.id)}
                  onContextMenu={(event) => rightClickFolder(event, folder)}
                >
                  {folder.collapsed ? <IconChevronRight /> : <IconChevronDown />}
                  <span className="bot-nav-folder-dot" style={{ background: folder.color }} aria-hidden="true" />
                  <span className="bot-nav-folder-name">{folder.name}</span>
                  <span className="bot-nav-folder-meta">
                    {folder.collapsed && hasUrgent && <span className="bot-unread-dot" aria-label="文件夹内有待关注" />}
                    <span>{members.length}</span>
                  </span>
                </button>
                {!folder.collapsed && !!members.length && (
                  <div className="bot-nav-folder-body">
                    {members.map(renderBotRow)}
                  </div>
                )}
              </div>
            );
          });
          const loose = shown.filter((entry) => !inFolder.has(entry.bot.id));
          return <>
            {loose.map(renderBotRow)}
            {folderBlocks}
          </>;
        })()}
        {!shown.length && <p className="bot-nav-empty">{term ? "没有匹配的 Bot" : bots.length ? "当前没有显示的 Bot" : "还没有 Bot"}</p>}
      </div>
    </div>}
    {orderAttention && selectedTicket && <SidebarPlaneJob key={selectedTicket.job.id} link={link} ticket={selectedTicket.job} botId={selectedTicket.botId} tasks={tasks}
      onClose={() => setSelectedTicket(undefined)} onOpen={(taskId, sessionId) => { setSelectedTicket(undefined); nav.openChat(taskId, sessionId, selectedTicket.botId); }} />}
    {menu && <BotNavMenu anchor={menu} key={menu.type} sort={sort} filters={filters} onClose={() => setMenu(undefined)}
      onSort={(value) => { setSort(value); writeStored(SORT_KEY, value); }}
      onFilter={(key) => { const next = { ...filters, [key]: !filters[key] }; setFilters(next); writeStoredJson(FILTER_KEY, next); }}
      onCreate={setCreation} onCreateFolder={() => setFolderDialog({ mode: "create" })} onWorkbench={() => nav.open()} onSettings={nav.openSettings} />}
    {entityOverlays}
    {creation && <BotCreation entry={creation} link={link} bots={bots} profiles={profiles} workspaces={workspaces}
      onClose={() => setCreation(undefined)}
      onBot={(bot) => { setCreation(undefined); setQuery(""); nav.open({ botId: bot.id }); }}
      onGroup={(group) => { setQuery(""); nav.open({ groupId: group.id }); }} />}
  </section>
  </>;
}
