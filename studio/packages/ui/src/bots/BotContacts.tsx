import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { BotGroup, StudioBot } from "@amo-studio/protocol";
import { IconChevronRight, IconPlus, IconSearch, IconX } from "../chat/icons.js";
import { ActionMenu, type MenuAction } from "../lib/ActionMenu.js";
import { readStoredJson, writeStoredJson } from "../lib/stored.js";
import type { SkinBotOrbitStyle } from "../lib/skin.js";
import { BellGlyph } from "../shell/WorkbenchShortcuts.js";
import { BotAvatar, BotGroupAvatar } from "./BotAvatar.js";
import { MemberOrbit, type RailBotEntry } from "./BotRailOrbit.js";
import type { BotEntity } from "./BotEntityDialog.js";
import { botSource } from "./botDrag.js";
import type { BotFolder } from "./botFolders.js";
import { contactDrag } from "./contactDrag.js";
import "./botContacts.css";

type Entry = { entity: BotEntity; members?: StudioBot[]; active: boolean; unread: boolean; stamp: string; detail: string };
type Tab = "全部" | "机器人" | "团队" | "文件夹" | "未读";
type Menu = { x: number; y: number; trigger: HTMLElement; entry?: Entry };
const key = (team: boolean) => team ? "amo.contacts.groups" : "amo.contacts.bots";
const normalize = (s: string) => s.normalize("NFKC").trim().toLowerCase();
const idOf = (e: Entry) => e.entity.item.id;
const isTeam = (e: Entry) => e.entity.kind === "group";
function readPins(team: boolean) {
  const raw = readStoredJson(key(team));
  return Array.isArray(raw) ? [...new Set(raw.filter((id): id is string => typeof id === "string"))] : undefined;
}

export function BotContacts({ entries, folders, live, overlay, orbit, actions, create, openBot, openGroup, onFolderMenu, moveFolder, children }: {
  entries: Entry[]; folders: readonly BotFolder[]; live: boolean; overlay: boolean;
  orbit: { style: SkinBotOrbitStyle; vars: CSSProperties; item(id: string): RailBotEntry; context(event: MouseEvent<HTMLElement>, bot: StudioBot): void };
  actions(entity: BotEntity): MenuAction[][];
  create: MenuAction[];
  openBot(id: string): void;
  openGroup(group: BotGroup): void;
  onFolderMenu(event: MouseEvent<HTMLElement>, folder: BotFolder): void;
  moveFolder(id: string, folder: string | null): void;
  children(ids: string[], open: boolean, context: (event: MouseEvent<HTMLElement>, bot: StudioBot) => void): ReactNode;
}) {
  const [tab, setTab] = useState<Tab>();
  const [folderId, setFolderId] = useState<string>();
  const [query, setQuery] = useState("");
  const [menu, setMenu] = useState<Menu>();
  const [opened, setOpened] = useState<Record<string, string>>({});
  const [pins, setPins] = useState(() => ({ bot: readPins(false), group: readPins(true) }));
  const trigger = useRef<HTMLButtonElement>(null);
  const rail = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const currentFolder = folders.find(f => f.id === folderId);
  const visibleTab = tab === "文件夹" && !folders.length ? "全部" : tab;
  const count = entries.filter(e => e.unread).length;
  const all = new Map(entries.map(e => [idOf(e), e]));
  function favorites(team: boolean) {
    const saved = team ? pins.group : pins.bot;
    // 只在首次使用时预选，主动清空后不再自动补位。
    if (!saved) return entries.filter(e => isTeam(e) === team).slice(0, team ? 1 : 4).map(idOf);
    return saved.filter(id => all.has(id) && isTeam(all.get(id)!) === team);
  }
  const botIds = favorites(false), groupIds = favorites(true);
  const pinnedGroups = new Set(groupIds);
  const orbitShell = useRef<HTMLDivElement>(null);
  const orbitTimer = useRef<number>(undefined);
  const [anchor, setAnchor] = useState<{ id: string; left: number; y: number }>();
  const blocked = !!(tab || menu || overlay);
  const orbitTeam = !blocked && anchor && pinnedGroups.has(anchor.id) ? all.get(anchor.id) : undefined;
  function stopOrbitTimer() {
    window.clearTimeout(orbitTimer.current);
  }
  function closeOrbit() {
    stopOrbitTimer();
    setAnchor(undefined);
  }
  function leaveOrbit() {
    stopOrbitTimer();
    if (orbitShell.current?.querySelector("input:focus")) return;
    // 给鼠标留出从团队按钮横移到星盘的时间。
    orbitTimer.current = window.setTimeout(closeOrbit, 160);
  }
  function hoverTeam(id: string, button: HTMLElement) {
    stopOrbitTimer();
    if (blocked || anchor?.id === id || document.documentElement.hasAttribute("data-drag-bot")) return;
    orbitTimer.current = window.setTimeout(() => {
      if (!button.isConnected || !rail.current || document.documentElement.hasAttribute("data-drag-bot")) return;
      const rect = button.getBoundingClientRect();
      setAnchor({ id, left: Math.round(rail.current.getBoundingClientRect().right), y: Math.round(rect.top + rect.height / 2) });
    }, anchor ? 40 : 120);
  }
  useEffect(() => {
    if (blocked || (anchor && !orbitTeam)) closeOrbit();
  }, [blocked, anchor, !!orbitTeam]);
  useEffect(() => {
    window.addEventListener("blur", closeOrbit);
    window.addEventListener("resize", closeOrbit);
    return () => {
      stopOrbitTimer();
      window.removeEventListener("blur", closeOrbit);
      window.removeEventListener("resize", closeOrbit);
    };
  }, []);
  const ids = (team: boolean) => team ? groupIds : botIds;
  const pinnedBots = new Set(botIds);
  const pinned = (entry: Entry) => (isTeam(entry) ? pinnedGroups : pinnedBots).has(idOf(entry));
  function save(team: boolean, next: string[]) {
    writeStoredJson(key(team), next);
    setPins(prev => ({ ...prev, [team ? "group" : "bot"]: next }));
  }
  function remove(id: string, team: boolean) {
    save(team, ids(team).filter(k => k !== id));
  }
  function place(id: string, team: boolean, anchor?: string, after = false) {
    if (!all.has(id) || id === anchor) return;
    const next = ids(team).filter(k => k !== id);
    next.splice(anchor ? next.indexOf(anchor) + Number(after) : next.length, 0, id);
    save(team, next);
  }
  function toggle(e: Entry) {
    if (pinned(e)) remove(idOf(e), isTeam(e));
    else place(idOf(e), isTeam(e));
  }
  function open(next: Tab = "全部", folder?: string) {
    setQuery(""); setTab(next); setFolderId(folder); setMenu(undefined);
    if (list.current) list.current.scrollTop = 0;
  }
  function close() { setTab(undefined); setMenu(undefined); }
  function choose(e: Entry) {
    close();
    setOpened(prev => ({ ...prev, [idOf(e)]: new Date().toISOString() }));
    if (e.entity.kind === "group") openGroup(e.entity.item);
    else openBot(idOf(e));
  }
  function more(event: MouseEvent<HTMLElement>, entry?: Entry) {
    event.preventDefault();
    const trigger = entry && !panel.current?.contains(event.currentTarget)
      ? rail.current?.querySelector<HTMLElement>(`[data-bot-id="${CSS.escape(idOf(entry))}"]`) ?? event.currentTarget
      : event.currentTarget;
    const rect = trigger.getBoundingClientRect();
    setMenu({ trigger, entry, x: event.clientX || rect.right, y: event.clientY || rect.bottom });
  }
  function commands(e: Entry) {
    const team = isTeam(e), id = idOf(e), order = ids(team), i = order.indexOf(id);
    const section: MenuAction[] = [{ label: i < 0 ? "设为常用" : "取消常用", run: () => toggle(e) }];
    if (i > 0) section.push({ label: "常用上移", run: () => place(id, team, order[i - 1]) });
    if (i >= 0 && i < order.length - 1) section.push({ label: "常用下移", run: () => place(id, team, order[i + 1], true) });
    return [section, ...actions(e.entity)];
  }

  useEffect(() => {
    function sync(event: StorageEvent) {
      if (!event.key || event.key === key(true) || event.key === key(false)) setPins({ bot: readPins(false), group: readPins(true) });
    }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  useLayoutEffect(() => {
    if (!rail.current) return;
    return contactDrag(rail.current, () => panel.current, () => open(folders.length ? "文件夹" : "全部"), moveFolder, place, remove, closeOrbit);
  });
  useLayoutEffect(() => {
    if (!tab) return;
    const position = () => {
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect || !panel.current) return;
      panel.current.style.left = Math.round(rect.right + 12) + "px";
      panel.current.style.top = Math.max(10, Math.min(rect.top, innerHeight - panel.current.offsetHeight - 12)) + "px";
    };
    position();
    if (!document.documentElement.hasAttribute("data-drag-bot")) search.current?.focus();
    window.addEventListener("resize", position);
    return () => window.removeEventListener("resize", position);
  }, [tab, folderId]);
  useEffect(() => {
    function outside(event: PointerEvent) {
      const el = event.target;
      if (el instanceof Node && orbitShell.current?.contains(el)) return;
      closeOrbit();
      if (!(el instanceof Element) || panel.current?.contains(el) || rail.current?.contains(el) || el.closest(".ctx-menu,.action-menu,[role=dialog],dialog")) return;
      close();
    }
    function keys(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || menu || overlay || document.documentElement.hasAttribute("data-drag-bot")) return;
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === "k") {
        if ((event.target as Element)?.closest?.('[role="dialog"]:not(.bot-contacts),dialog,.ctx-menu')) return;
        event.preventDefault();
        open();
        search.current?.focus();
      } else if (event.key === "Escape" && anchor) {
        event.preventDefault();
        closeOrbit();
      } else if (event.key === "Escape" && tab) {
        event.preventDefault();
        close();
        trigger.current?.focus({ preventScroll: true });
      }
    }
    window.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", keys);
    return () => { window.removeEventListener("pointerdown", outside); window.removeEventListener("keydown", keys); };
  }, [tab, menu, overlay, anchor]);
  const term = normalize(query);
  const tabs: Tab[] = ["全部", "机器人", "团队"];
  if (folders.length) tabs.push("文件夹");
  const matches = tab ? entries.filter(e => {
    if (visibleTab === "团队" && !isTeam(e) || visibleTab === "机器人" && isTeam(e) || visibleTab === "未读" && !e.unread) return false;
    if (visibleTab === "文件夹" && (isTeam(e) || !currentFolder?.botIds.includes(idOf(e)))) return false;
    return !term || normalize([e.entity.item.name, e.detail, ...(e.members?.map(b => b.name) ?? [])].join(" ")).includes(term);
  }) : [];
  function stamp(e: Entry) {
    const lastOpen = opened[idOf(e)] ?? "";
    return lastOpen > e.stamp ? lastOpen : e.stamp;
  }
  const recent = visibleTab === "全部" && !term ? matches.filter(stamp).sort((a, b) => stamp(b).localeCompare(stamp(a))).slice(0, 8) : [];
  const rest = matches.filter(e => !recent.includes(e));
  const directory = visibleTab === "文件夹" && !currentFolder;
  const folderMatches = directory || (term && visibleTab === "全部") ? folders.filter(f => normalize(f.name).includes(term)) : [];
  function face(e: Entry, size: number) {
    const { entity } = e;
    if (entity.kind === "bot") return <BotAvatar botId={null} name={entity.item.name} avatar={entity.item.avatar} size={size} />;
    return <BotGroupAvatar members={e.members ?? []} size={Math.round(size * .67)} passive />;
  }
  function source(e: Entry) {
    return { ...botSource(e.entity.item), "data-bot-team": isTeam(e) ? JSON.stringify(e.members?.map(m => m.id)) : undefined };
  }
  function section(label: string, items: Entry[]) {
    if (!items.length) return null;
    return <><div className="contact-section">{label} · {items.length}</div>
      {items.map(e => {
        const name = e.entity.item.name;
        const action = pinned(e) ? "取消常用" : "设为常用";
        return <div key={idOf(e)} className="contact-row" data-active={e.active || undefined} onContextMenu={event => more(event, e)}>
          <button className="contact-open" type="button" aria-label={name} aria-current={e.active || undefined} {...source(e)} onClick={() => choose(e)}>
            {face(e, 32)}
            <span className="contact-name"><strong>{name}</strong><small>{e.detail}</small></span>
            {e.unread && <i className="bot-unread-dot" aria-label="未读" />}
          </button>
          <button type="button" className="contact-icon" aria-pressed={pinned(e)} title={action} aria-label={action + " · " + name} onClick={() => toggle(e)}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 15 9 22 10 17 15 18 22 12 18.5 6 22 7 15 2 10 9 9Z" /></svg>
          </button>
          <button type="button" className="contact-icon" aria-label={"更多操作 · " + name} onClick={event => more(event, e)}>
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 10h.2m6.7 0h.2m6.7 0h.2" strokeWidth="3" /></svg>
          </button>
        </div>;
      })}</>;
  }
  function folderButton(f: BotFolder) {
    return <button key={f.id} type="button" className="contact-folder" data-contact-folder={f.id} onClick={() => open("文件夹", f.id)} onContextMenu={event => onFolderMenu(event, f)}>
      <svg viewBox="0 0 24 20" width="18" height="16" aria-hidden="true"><path fill={f.color} d="M1 4Q1 2 3 2H9L12 5H21Q23 5 23 7V16Q23 18 21 18H3Q1 18 1 16Z" /></svg>
      <span>{f.name}</span><small>{f.botIds.length}</small>
    </button>;
  }
  return <>
    <div ref={rail} className="bot-contact-rail" onClickCapture={event => {
      const id = (event.target as Element).closest<HTMLElement>("[data-bot-id]")?.dataset.botId;
      if (id) {
        setOpened(prev => ({ ...prev, [id]: new Date().toISOString() }));
        close();
      }
    }}>
      <button className="nav-rail-btn" type="button" data-contacts-trigger="" data-testid="nav-rail-contacts" ref={trigger} title="通讯录 · Ctrl+Shift+K" aria-label="通讯录" aria-expanded={!!tab && tab !== "未读"} aria-haspopup="dialog"
        onClick={() => tab && tab !== "未读" ? close() : open()}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 3H20V21H5ZM3 7H7M3 12H7M3 17H7M16 9a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M9.5 17q4-7 8 0" /></svg>
      </button>
      {!!groupIds.length && <div className="contact-teams" role="group" aria-label="常用团队" onScroll={closeOrbit}>
        {groupIds.map(id => {
          const e = all.get(id)!;
          return <button key={id} type="button" className="nav-rail-btn" aria-current={e.active || undefined} data-group-id={id} aria-label={e.entity.item.name}
            aria-expanded={orbitTeam === e} onPointerEnter={event => { if (!event.buttons && event.pointerType !== "touch") hoverTeam(id, event.currentTarget); }} onPointerLeave={leaveOrbit}
            {...source(e)} onClick={() => choose(e)} onContextMenu={event => more(event, e)}>
            {face(e, 27)}{e.unread && <i className="nav-rail-dot attention" aria-label="未读" />}
          </button>;
        })}
      </div>}
      {!!groupIds.length && !!botIds.length && <div className="nav-rail-sep" />}
      {children(botIds, !!tab || !!menu || !!orbitTeam, (event, bot) => more(event, all.get(bot.id)!))}
      <button className="nav-rail-btn" type="button" data-contact-inbox="" aria-label={"未读会话 · " + count} aria-expanded={tab === "未读"} title="未读会话" onClick={() => tab === "未读" ? close() : open("未读")}>
        <BellGlyph />{!!count && <span className="contact-count">{count}</span>}
      </button>
      <div hidden data-contact-remove="">移出常用</div>
    </div>
    {anchor && orbitTeam && <MemberOrbit key={anchor.id} team name={orbitTeam.entity.item.name} members={(orbitTeam.members ?? []).map(m => orbit.item(m.id))}
      orbitAnchor={anchor} orbitStyle={orbit.style} botStyleVars={orbit.vars} orbitShellRef={orbitShell}
      onEnter={stopOrbitTimer} onLeave={leaveOrbit} onClose={closeOrbit} onOpenBot={openBot}
      onBotContextMenu={(event, bot) => {
        const entry = all.get(bot.id);
        if (entry) more(event, entry);
        else orbit.context(event, bot);
      }} />}
    {tab && createPortal(<div ref={panel} className="bot-contacts" role="dialog" aria-label="通讯录">
      <header><strong>{tab === "未读" ? "未读会话" : "通讯录"}</strong>
        <button type="button" className="contact-icon" disabled={!live} title="新建" aria-label="新建" onClick={event => more(event)}><IconPlus /></button>
        <button type="button" className="contact-icon" aria-label="关闭通讯录" onClick={close}><IconX /></button>
      </header>
      <label className="contact-search"><IconSearch /><input ref={search} aria-label="搜索通讯录" placeholder={directory ? "搜索文件夹" : "搜索名称、职责或成员"} value={query}
        onChange={event => { setQuery(event.target.value); if (list.current) list.current.scrollTop = 0; }}
        onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) list.current?.querySelector<HTMLButtonElement>(".contact-open,.contact-folder")?.click(); }} />
        {query ? <button className="contact-icon" type="button" aria-label="清空搜索" onClick={() => { setQuery(""); search.current?.focus(); }}><IconX /></button> : <kbd>Ctrl Shift K</kbd>}
      </label>
      <div className="contact-tabs">{tabs.map(t => <button key={t} type="button" aria-pressed={t === visibleTab} onClick={() => open(t)}>{t}</button>)}</div>
      <div className="contact-list" ref={list}>
        {currentFolder && <button type="button" className="contact-back" onClick={() => open("文件夹")} onContextMenu={event => onFolderMenu(event, currentFolder)}><IconChevronRight />{currentFolder.name}</button>}
        {!!folderMatches.length && <div className="contact-folders">{folderMatches.map(folderButton)}</div>}
        {section("最近使用", recent)}
        {visibleTab === "全部" ? term
          ? <>{section("机器人", rest.filter(e => !isTeam(e)))}{section("团队", rest.filter(isTeam))}</>
          : <>{section(recent.length ? "其他团队" : "团队", rest.filter(isTeam))}{section(recent.length ? "其他机器人" : "机器人", rest.filter(e => !isTeam(e)))}</>
          : section(currentFolder ? "机器人" : visibleTab!, rest)}
        {!matches.length && !folderMatches.length && <p>{term ? "没有匹配的结果" : tab === "未读" ? "暂无未读会话" : "这里还没有成员"}</p>}
      </div>
      {!!folders.length && !directory && <div className="contact-targets">{currentFolder && <button type="button" data-contact-folder="">移出文件夹</button>}{folders.filter(f => f !== currentFolder).slice(0,3).map(folderButton)}</div>}
    </div>, document.body)}
    {menu && createPortal(<ActionMenu focus label={menu.entry ? isTeam(menu.entry) ? "团队操作" : "Bot 操作" : "新建"} at={menu} trigger={menu.trigger}
      groups={menu.entry ? commands(menu.entry) : [create]} onClose={() => {
        if (document.activeElement?.closest(".action-menu")) menu.trigger.focus({ preventScroll: true });
        setMenu(undefined);
      }} />, document.body)}
  </>;
}
