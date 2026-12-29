import { useLayoutEffect, useRef, useState } from "react";
import { Archive, ChevronDown, ChevronRight, Columns3, MessageCirclePlus, MessagesSquare, MonitorCog, Pencil, Plus, RefreshCw, Search, Settings, Star, X } from "lucide-react";
import { PendingButton } from "./DeviceSwitch.js";
import { boardColumn, threadFor, type Place } from "./desktopModel.js";
import { useDesk } from "./useDeviceDesk.js";
import { has, kindIcons, type Hub } from "./hub.js";
import { belongs, boardLabels, label, when, type Card, type Connection } from "./model.js";

export type Editor = "topic" | "editTopic" | "bot" | "group";
export function DesktopNav({ pc, hub, settings, edit }: { pc: Connection; hub: Hub; settings(): void; edit(value: Editor): void }) {
  const desk = useDesk();
  const { place, inbox } = desk;
  const [closed, fold] = useState<string[]>([]);
  const personal = !!pc.data?.directory?.personal;
  const showBots = personal && pc.data?.directory?.botsEnabled;
  const createBots = showBots && has(pc, "configureBots");
  const all = hub.cards.filter(t => t.kind === "task" && !t.task?.archived);
  const section = (kind: "project" | "topic" | "bot" | "group", title: string, action?: () => void) => {
    const list = hub.cards.filter(t => t.kind === kind);
    if (kind === "project") {
      const common = pc.data?.catalog?.projects.find(p => p.common)?.id;
      list.sort((a,b) => Number(a.entityId === common) - Number(b.entityId === common));
    }
    const expanded = !closed.includes(kind);
    if (!list.length && !action && kind !== "project") return null;
    return <section className="nav-section-box" data-kind={kind}>
      <div className="nav-head">
        <button className="nav-fold" aria-expanded={expanded} onClick={() => fold(expanded ? [...closed,kind] : closed.filter(x => x !== kind))}>
          {expanded ? <ChevronDown size={13}/> : <ChevronRight size={13}/>}{title}
        </button>
        {action && <button type="button" className="pc-plus" title={(kind === "group" ? "创建" : "新建") + title} onClick={action}><Plus size={15}/></button>}
      </div>
      {expanded && list.map(row => {
        const Icon = kindIcons[kind];
        const active = (kind === "project" || kind === "topic" ? place.folder : place.card) === row.taskId;
        const count = kind === "group" ? row.group?.memberIds.length : all.filter(t => belongs(t, row)).length;
        const pending = row.pending.length + (row.bot?.waiting ?? 0);
        return <button type="button" className="nav-row" key={row.key} aria-current={active && !inbox ? "true" : undefined}
          title={row.title} onClick={() => hub.open(row)}>
          <Icon size={15}/><span className="name">{row.title}</span>
          {pending ? <span className="pc-badge">{pending}</span> : !!count && <span className="nav-count">{count}</span>}
        </button>;
      })}
      {expanded && !list.length && <small className="pc-nav-empty">暂无{title}</small>}
    </section>;
  };
  const board = !place.folder && !place.card && !inbox;
  return <nav className="scope-nav pc-nav" aria-label="远程范围">
    <div className="nav-top">
      <button type="button" className="nav-row" aria-current={board && !place.filter ? "true" : undefined} onClick={() => desk.visit({})}>
        <Columns3 size={16}/><span className="name">全部任务</span><span className="nav-count">{all.length}</span>
      </button>
      <PendingButton mode="sidebar"/>
      <button type="button" className="nav-row" aria-current={board && place.filter === "favorites" ? "true" : undefined}
        onClick={() => desk.visit({ filter: "favorites" })}><Star size={15}/><span className="name">收藏</span></button>
      {hub.cards.some(t => t.task?.archived) && <button type="button" className="nav-row" aria-current={board && place.filter === "archive" ? "true" : undefined}
        onClick={() => desk.visit({ filter: "archive" })}><Archive size={15}/><span className="name">已归档</span></button>}
    </div>
    <div className="nav-scroll">
      {section("project","项目")}
      {section("topic","专题", personal && has(pc,"organize") ? () => edit("topic") : undefined)}
      {showBots && section("bot","机器人", createBots ? () => edit("bot") : undefined)}
      {showBots && section("group","机器人团队", createBots ? () => edit("group") : undefined)}
    </div>
    <div className="pc-nav-bottom">
      <button type="button" className="nav-row" onClick={desk.manage}><MonitorCog size={16}/><span className="name">设备与授权</span></button>
      <button type="button" className="nav-row" onClick={settings}><Settings size={16}/><span className="name">本机设置</span>{desk.countUpdate && <i className="pc-dot" data-state="online"/>}</button>
    </div>
  </nav>;
}

export function DesktopBoard({ hub, folder, pc, edit, create }: {
  hub: Hub; folder?: Card; pc: Connection; edit(value: Editor): void; create?: () => void;
}) {
  const desk = useDesk();
  const { place, prefs, change, visit } = desk;
  const query = place.query?.trim().toLocaleLowerCase();
  const project = folder?.kind === "project", topic = folder?.kind === "topic";
  const list = hub.cards.filter(t => t.kind === "task" && (!folder || belongs(t, folder)) &&
    !!t.task?.archived === (place.filter === "archive") &&
    (place.filter !== "favorites" || prefs.favorites.includes(t.key)) &&
    (!query || [t.title,t.summary,t.topic,t.project,t.snippet,t.task?.holder?.name,...t.sessions.map(s => s.name)].join(" ").toLocaleLowerCase().includes(query)));
  const title = folder?.title || (place.filter === "favorites" ? "收藏" : place.filter === "archive" ? "已归档" : "全部任务");
  const related = folder ? hub.cards.filter(t => project ? (t.kind === "topic" || t.kind === "bot") && belongs(t,folder) :
    t.kind === "project" && belongs(folder,t)) : [];
  function search(value: string) { visit({ ...place, query: value }, true); }
  const star = (key: string) => change({ favorites: prefs.favorites.includes(key) ? prefs.favorites.filter(k => k !== key) : [...prefs.favorites,key] });
  return <section className="pc-board" aria-label="远程看板">
    <header className="pc-heading">
      <h2 title={title}>{title}</h2><span className="pc-total">{list.length} 个任务</span>
      <span className="pc-tag" title={pc.peer.name}>远程 · {pc.peer.name}</span>
      {topic && pc.data?.directory?.personal && has(pc, "organize") && <button title="编辑专题" onClick={() => edit("editTopic")}><Pencil size={14}/></button>}
      <span className="pc-spacer"/>
      <label className="pc-search"><Search size={15}/>
        <input type="search" aria-label="搜索任务" value={place.query ?? ""} placeholder="搜索任务、项目或会话" onChange={e => search(e.target.value)}
          onKeyDown={e => { if (e.key === "Escape") search(""); }}/>
        {place.query && <button type="button" aria-label="清除搜索" onClick={() => search("")}><X size={14}/></button>}
      </label>
      <button type="button" title="刷新看板" onClick={desk.refreshPeer}><RefreshCw size={15}/></button>
    </header>
    {folder && (folder.summary || !!related.length) && <div className="pc-links">
      {folder.summary && <span title={folder.summary}>{folder.summary}</span>}
      {related.map(t => {
        const Icon = kindIcons[t.kind];
        return <button key={t.key} onClick={() => hub.open(t)}><Icon size={14}/>{t.title}</button>;
      })}
    </div>}
    {topic && pc.data?.directory?.personal && <div className="pc-links pc-topic">
      <strong>专题会话</strong>
      {has(pc, "create") && <button type="button" onClick={() => hub.start({card:folder})}><MessageCirclePlus size={15}/>新建专题会话</button>}
      {folder.sessions.filter(s => !s.parentId).map(s => <button key={s.id} onClick={() => hub.open(folder,s)}>
        <MessagesSquare size={14}/>{s.name || folder.title}<small>{label(s)}</small>
      </button>)}
    </div>}
    {query && !list.length ? <div className="pc-empty"><Search size={28}/><strong>没有匹配的任务</strong><button onClick={() => search("")}>清除搜索</button></div> :
    <div className="pc-columns">
      {(Object.keys(boardLabels) as (keyof typeof boardLabels)[]).map(column => {
        const rows = list.filter(t => boardColumn(t) === column);
        return <Column key={column} column={column} place={place} rows={rows} favorite={key => prefs.favorites.includes(key)} star={star}
          open={row => hub.open(row)} create={column === "todo" && !place.filter ? create : undefined}/>;
      })}
    </div>}
  </section>;
}

function Column({ column, rows, place, favorite, star, open, create }: {
  column: keyof typeof boardLabels; rows: Card[]; place: Place; favorite(key: string): boolean;
  star(key: string): void; open(card: Card): void; create?: () => void;
}) {
  const { bridge, selected } = useDesk();
  const list = useRef<HTMLDivElement>(null);
  const key = "pc/" + selected + "/board/" + (place.folder || place.filter || "all") + "/" + column;
  useLayoutEffect(() => {
    const el = list.current!;
    let live = true;
    void bridge.vault?.read<number>(key).then(y => { if (live) el.scrollTop = y ?? 0; });
    return () => { live = false; void bridge.vault?.save(key, el.scrollTop); };
  }, [key, bridge]);
  return <section className="pc-column" data-column={column}>
    <h3><i/>{boardLabels[column]}<span>{rows.length}</span></h3>
    <div className="pc-stack" ref={list}>
      {rows.map(t => {
        const s = threadFor(t);
        const model = t.task?.holder?.name || t.connection.data?.catalog?.profiles.find(p => p.id === s?.profileId)?.name || (s ? t.connection.data?.model : "");
        const snippet = (t.snippet || t.summary || "").replace(/[\x60#>*_~\n]+/g," ").replace(/\s+/g," ").trim();
        const saved = favorite(t.key);
        return <article key={t.key} className="pc-card">
          <button type="button" onClick={() => open(t)}>
            <small>{[t.project,t.topic].filter(Boolean).join(" / ")}</small>
            <strong>{t.title}</strong>
            {snippet && snippet !== t.title && <p>{snippet}</p>}
            <footer><MessagesSquare size={13}/><span>{model || "暂无会话"}{t.sessions.length > 1 && " · " + t.sessions.length + " 个会话"}</span>
              {s ? <em data-waiting={!!t.pending.length}>{label(s)}</em> : <time>{when(t.time)}</time>}
            </footer>
          </button>
          <button className="pc-star" title={saved ? "取消收藏" : "收藏任务"} aria-pressed={saved} onClick={() => star(t.key)}><Star size={14}/></button>
        </article>;
      })}
      {create && <button type="button" className="pc-add" onClick={create}><Plus size={15}/>添加任务</button>}
      {!rows.length && !create && <span className="pc-none">暂无任务</span>}
    </div>
  </section>;
}
