import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowUpRight, Inbox, Layers, LibraryBig, Plus, Search, Star, X } from "lucide-react";
import { OUTCOME_LIBRARY_KINDS, type HostEvent, type OutcomeLibraryCounts, type OutcomeLibraryEntry, type OutcomeLibraryKind, type OutcomeLibraryQuery, type OutcomeWindowTarget, type Session, type Task, type Workspace } from "@amo-studio/protocol";
import { OutcomeDetail, KindIcon, useOutcomeTarget } from "./OutcomeDetail.js";
import { ExperienceLibrary, ExperienceUses } from "./Experiences.js";
import { useDraftAnchor } from "../gitreview/drafts.js";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { attachmentUrl } from "../lib/attachments.js";
import { rawFileUrl } from "../lib/openin.js";
import { Modal } from "../lib/Modal.js";
import { showToast } from "../lib/toast.js";
import "./outcomes.css";
import "./outcomeLibrary.css";

type Props = {
  link: HostLink;
  workspaceId: string;
  workspaces: readonly Workspace[];
  onOpenTask?(taskId: string, sessionId?: string): void;
};
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);
const scopeChanged = (type: string) => /^(?:task|topic|workspace|session)\.|^(?:bots|bot-lead)\.changed$/u.test(type);
const timestamp = (iso: string) => new Date(iso).toLocaleString();

const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
function dayLabel(iso: string) {
  const date = new Date(iso), today = new Date();
  if (date.toDateString() === today.toDateString()) return "今天";
  today.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return "昨天";
  return date.toLocaleDateString("zh-CN");
}

function changedOutput(event: HostEvent) {
  return (event.type === "item.appended" || event.type === "item.updated") && (
    event.item.type === "agent" && !event.item.streaming || event.item.type === "tool" && event.item.status !== "running" && !!event.item.files?.length);
}

function ProjectCount({ link, workspaceId, sessions }: Pick<Props, "link" | "workspaceId"> & { sessions: readonly Session[] }) {
  // The Host filters by project and current permissions. Avoid scanning it for streaming deltas or other projects' turns.
  const [total] = useLiveResource<number | null>({
    initial: null, reset: true,
    load: async () => {
      try { return (await call(link, "POST /api/outcomes/library", {}, { workspaceId })).total; }
      catch { return null; } // The library itself reports errors. Never label an unavailable project as empty.
    },
    reloadOn: event => {
      if (event.type === "task.upserted") return event.task.workspaceId === workspaceId;
      if (event.type === "item.appended" || event.type === "item.updated") {
        return changedOutput(event) && sessions.some(s => s.id === event.item.sessionId && s.workspaceId === workspaceId);
      }
      return event.type === "bots.changed" || event.type === "topic.upserted";
    },
    reloadDelay: 1200,
  }, [link.url, link.token, workspaceId]);
  return total === null ? null : <span className="project-outcome-count" aria-hidden="true">{total}</span>;
}

export function ProjectOutcomes({ boardSessions, ...props }: Props & { boardSessions?: readonly Session[] }) {
  const [open, setOpen] = useState(false);
  const projects = props.workspaces.filter(w => !w.archivedAt && w.builtin !== "common");
  if (!projects.some(w => w.id === props.workspaceId)) return null;
  return <>
    <button type="button" className="project-outcomes-open" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      <LibraryBig size={16} aria-hidden="true"/>项目产出库
      {boardSessions && <ProjectCount link={props.link} workspaceId={props.workspaceId} sessions={boardSessions}/>}
      <ArrowUpRight size={14} aria-hidden="true"/>
    </button>
    {open && <ProjectDialog {...props} workspaces={projects} close={() => setOpen(false)}/>}
  </>;
}

function ProjectDialog({ link, workspaceId, workspaces, onOpenTask, close }: Props & { close(): void }) {
  const [chosen, choose] = useState(workspaceId);
  const current = workspaces.some(w => w.id === chosen) ? chosen : workspaceId;
  const [busy, setBusy] = useState(false);
  // A separate preview can navigate back to the very same task, leaving this dialog mounted.
  useEffect(() => window.amo?.onNavigate?.(({ taskId }) => { if (taskId && !busy) close(); }), [busy, close]);
  return <Modal portal label="项目产出库" className="outcome-library-modal" backdropClassName="outcomes-layer" onClose={close} busy={busy}>
    <header><LibraryBig size={19} aria-hidden="true"/><strong>项目产出库</strong>
      <select aria-label="项目" className="field" value={current} disabled={busy} onChange={e => choose(e.target.value)}>
        {workspaces.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
      </select>
      <ExperienceLibrary key={current} link={link} workspaceId={current}/>
      <button type="button" className="outcome-close" aria-label="关闭" title="关闭" disabled={busy} onClick={close}><X size={18}/></button>
    </header>
    <Library key={current} link={link} workspaceId={current} busy={busy} setBusy={setBusy}
      onOpenTask={onOpenTask && ((taskId, sessionId) => { close(); onOpenTask(taskId, sessionId); })}/>
  </Modal>;
}

type CategoryGroupId = "group:decision" | "group:visual" | "group:process";
type CategoryScope = "" | "selected" | CategoryGroupId | OutcomeLibraryKind;
const CATEGORY_GROUPS: ReadonlyArray<{ id: CategoryGroupId; label: string; kinds: readonly OutcomeLibraryKind[] }> = [
  { id: "group:decision", label: "决策与交付", kinds: ["交付", "结论"] },
  { id: "group:visual", label: "文档与视觉", kinds: ["文档", "原型", "图片"] },
  { id: "group:process", label: "过程与参考", kinds: ["代码记录", "链接"] },
];
const ORDERED_KINDS: readonly OutcomeLibraryKind[] = CATEGORY_GROUPS.flatMap(g => g.kinds);

type Filters = { text: string; scope: CategoryScope; hideCode?: boolean };
type LegacyFilters = Filters | { text?: string; kind?: OutcomeLibraryKind | "" };
const noFilters: Filters = { text: "", scope: "" };
function normalizeFilters(value: LegacyFilters | null | undefined): Filters {
  if (!value) return noFilters;
  const text = typeof value.text === "string" ? value.text : "";
  if ("scope" in value) return { text, scope: value.scope ?? "", hideCode: !!value.hideCode };
  return { text, scope: value.kind ?? "" };
}
function scopeTitle(scope: CategoryScope, hideCode?: boolean) {
  if (!scope) return hideCode ? "全部产出（已隐藏代码记录）" : "全部产出";
  if (scope === "selected") return "已选用";
  const group = CATEGORY_GROUPS.find(g => g.id === scope);
  return group ? group.label + "（" + group.kinds.join(" / ") + "）" : scope;
}

export function TaskOutcomes({ task, ...props }: Props & { task: Task }) {
  const [save, setSave] = useState(false);
  // Returning from the preview recreates TaskPage. Keep this search in the window, scoped to the original task.
  const [filters, remember] = useDraftAnchor<LegacyFilters>("outcome/filters/" + task.workspaceId + "/" + task.id);
  const current = normalizeFilters(filters);
  return <section aria-label="任务产出" className="task-outcomes">
    <header><strong>任务产出</strong><ProjectOutcomes {...props}/></header>
    <ExperienceUses key={task.id} link={props.link} workspaceId={task.workspaceId} taskId={task.id}/>
    {save && <SaveConclusion link={props.link} taskId={task.id} workspaceId={props.workspaceId} close={() => setSave(false)}/>}
    <Library key={task.id} link={props.link} workspaceId={task.workspaceId} taskId={task.id} onOpenTask={props.onOpenTask}
      taskFilters={current} remember={value => remember(value.text || value.scope || value.hideCode ? value : null)}
      allowReference={props.workspaces.some(w => w.id === task.workspaceId && w.builtin !== "common")}
      saveAction={<button type="button" className="btn-ghost small" aria-expanded={save} onClick={() => setSave(!save)}><Plus size={15} aria-hidden="true"/>保存结论</button>}/>
  </section>;
}

function OutcomeIcon({ item, link, workspaceId }: { item: OutcomeLibraryEntry; link: HostLink; workspaceId: string }) {
  const [broken, setBroken] = useState("");
  const src = item.thumbnail ? attachmentUrl(link, item.thumbnail) :
    item.imageFile ? rawFileUrl(link, { path: item.imageFile, workspaceId }) : "";
  return src && broken !== src ? <img loading="lazy" decoding="async" alt="" className="outcome-thumb" src={src} onError={() => setBroken(src)}/> : <KindIcon kind={item.kind}/>;
}

function SaveConclusion({ link, taskId, workspaceId, close }: Pick<Props, "link" | "workspaceId"> & { taskId: string; close(): void }) {
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError("");
    try {
      await call(link, "POST /api/outcomes/library/conclusion", {}, { workspaceId, taskId, title, text });
      showToast({ text: "已保存到任务产出" });
      close();
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }
  return <form className="outcome-form outcome-save" onSubmit={e => void save(e)}>
    <label>标题<input autoFocus className="field" value={title} maxLength={100} onChange={e => setTitle(e.target.value)} required/></label>
    <label>结论<textarea className="field" rows={4} value={text} maxLength={6000} onChange={e => setText(e.target.value)} required/></label>
    {error && <small role="alert">{error}</small>}
    <div className="outcome-library-actions">
      <button type="button" className="btn-ghost small" onClick={close} disabled={busy}>取消</button>
      <button type="submit" className="btn-primary small" disabled={busy || !title.trim() || !text.trim()}>保存到产出</button>
    </div>
  </form>;
}

function Library({ link, workspaceId, taskId, onOpenTask, allowReference = true, busy, setBusy, saveAction, taskFilters, remember }: Pick<Props, "link" | "workspaceId" | "onOpenTask"> &
    { taskId?: string; allowReference?: boolean; busy?: boolean; setBusy?(value: boolean): void; saveAction?: React.ReactNode; taskFilters?: Filters; remember?(value: Filters): void }) {
  const [localFilters, setLocalFilters] = useState(noFilters);
  const { text, scope, hideCode } = taskFilters ?? localFilters;
  const setFilters = remember ?? setLocalFilters;
  const [offset, setOffset] = useState(0);
  const [entry, setEntry] = useState<Pick<OutcomeLibraryEntry, "taskId" | "id">>();
  const [compact, setCompact] = useState(() => window.matchMedia("(max-width: 860px)").matches);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 860px)");
    const changed = () => setCompact(query.matches);
    query.addEventListener("change", changed);
    return () => query.removeEventListener("change", changed);
  }, []);
  const showSideNav = !taskId && !compact;
  const group = CATEGORY_GROUPS.find(g => g.id === scope);
  const singleKind = OUTCOME_LIBRARY_KINDS.includes(scope as OutcomeLibraryKind) ? (scope as OutcomeLibraryKind) : undefined;
  const query: OutcomeLibraryQuery = {
    workspaceId, taskId, text, offset,
    ...(singleKind ? { kind: singleKind } : {}),
    ...(group ? { kinds: [...group.kinds] } : {}),
    ...(scope === "selected" ? { selectedOnly: true } : {}),
    ...(!scope && hideCode && !taskId ? { excludeKinds: ["代码记录"] } : {}),
  };
  const [loaded] = useLiveResource<{ entries: OutcomeLibraryEntry[]; total: number; counts?: OutcomeLibraryCounts } | { error: string } | null>({
    initial: null, reset: true,
    load: async () => {
      try { return await call(link, "POST /api/outcomes/library", {}, query); }
      catch (e) { return { error: errorText(e) }; }
    },
    reloadOn: event => scopeChanged(event.type) || changedOutput(event),
    reloadDelay: 350,
  }, [link.url, link.token, workspaceId, taskId, text, scope, hideCode, offset]);
  const page = loaded && "entries" in loaded ? loaded : null;
  const counts = page?.counts;
  const error = loaded && "error" in loaded ? loaded.error : "";
  const list = useRef<HTMLDivElement>(null);
  const target = useOutcomeTarget(!!taskId);
  const active = entry ?? (!taskId && !compact ? page?.entries[0] : undefined);
  const index = page?.entries.findIndex(x => x.taskId === active?.taskId && x.id === active.id) ?? -1;
  function changePage(n: number) {
    setOffset(n);
    setEntry(undefined);
    list.current?.scrollTo(0, 0);
  }
  function pickScope(next: CategoryScope) {
    setFilters({ text, scope: next, hideCode });
    changePage(0);
  }
  useEffect(() => {
    if (entry && !taskId) list.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
  }, [entry, taskId]);
  useEffect(() => {
    if (page && !page.entries.length && offset > 0) setOffset(Math.max(0, Math.ceil(page.total / 40) - 1) * 40);
  }, [page, offset]);
  function open(row: OutcomeLibraryEntry, separate = !!taskId) {
    if (separate && window.amo?.openOutcome && page) {
      const selection: OutcomeWindowTarget = { workspaceId, taskId: row.taskId, entryId: row.id,
        orderedIds: page.entries.filter(x => x.taskId === row.taskId).map(x => x.id) };
      void window.amo.openOutcome(selection).catch(e => showToast({ text: errorText(e), error: true }));
    } else setEntry({ taskId: row.taskId, id: row.id });
  }
  const filtered = !!(text || scope || (hideCode && !taskId));
  const days = page?.entries.map(item => dayLabel(item.at)) ?? [];
  const dayCounts = new Map<string, number>();
  for (const day of days) dayCounts.set(day, (dayCounts.get(day) ?? 0) + 1);
  const allCount = counts ? (hideCode && !taskId ? Math.max(0, counts.all - counts.byKind["代码记录"]) : counts.all) : undefined;
  const visibleChipKinds = counts ? ORDERED_KINDS.filter(k => counts.byKind[k] > 0 || scope === k) : ORDERED_KINDS;
  const detail = active && <OutcomeDetail key={active.taskId + "/" + active.id} link={link}
    selection={{ workspaceId, taskId: active.taskId, entryId: active.id }} allowReference={allowReference} onOpenTask={onOpenTask}
    detach={!taskId && window.amo?.openOutcome && index >= 0 ? () => open(page!.entries[index]!, true) : undefined}
    back={() => setEntry(undefined)} picked={!!entry} setParentBusy={value => { if (value) setEntry({ taskId: active.taskId, id: active.id }); setBusy?.(value); }}
    previous={index > 0 ? () => open(page!.entries[index - 1]!) : undefined}
    next={page && index >= 0 && index + 1 < page.entries.length ? () => open(page.entries[index + 1]!) : undefined}/>;
  return <>
    {showSideNav && <nav className="outcome-cat-nav" aria-label="产出类型导航" inert={busy}>
      <button type="button" className="outcome-cat-item" aria-pressed={scope === ""} onClick={() => pickScope("")}>
        <span className="outcome-cat-dot" aria-hidden="true"><Layers size={14}/></span>
        <span className="outcome-cat-name">全部产出</span>
        {allCount !== undefined && <span className="outcome-cat-cnt">{allCount}</span>}
      </button>
      <button type="button" className={"outcome-cat-item" + (counts && !counts.selected ? " zero" : "")} aria-pressed={scope === "selected"} onClick={() => pickScope("selected")}>
        <span className="outcome-cat-dot selected" aria-hidden="true"><Star size={14}/></span>
        <span className="outcome-cat-name">已选用</span>
        {counts !== undefined && <span className="outcome-cat-cnt">{counts.selected}</span>}
      </button>
      {CATEGORY_GROUPS.map(g => {
        const gCount = counts ? g.kinds.reduce((sum, k) => sum + counts.byKind[k], 0) : undefined;
        return <div key={g.id} className="outcome-cat-section">
          <button type="button" className={"outcome-cat-group" + (gCount === 0 ? " zero" : "")} aria-pressed={scope === g.id}
            title={"查看「" + g.label + "」分组全部产出"} onClick={() => pickScope(g.id)}>
            <span>{g.label}</span>
            {gCount !== undefined && <span className="outcome-cat-cnt">{gCount}</span>}
          </button>
          {g.kinds.map(k => {
            const c = counts?.byKind[k];
            return <button key={k} type="button" className={"outcome-cat-item" + (c === 0 ? " zero" : "")} aria-pressed={scope === k} onClick={() => pickScope(k)}>
              <KindIcon kind={k}/>
              <span className="outcome-cat-name">{k}</span>
              {c !== undefined && <span className="outcome-cat-cnt">{c}</span>}
            </button>;
          })}
        </div>;
      })}
      <div className="outcome-cat-footer">
        <label className="outcome-noise-toggle" title="仅在「全部产出」下生效，避免高频代码记录刷屏">
          <input type="checkbox" checked={!!hideCode} onChange={e => { setFilters({ text, scope, hideCode: e.target.checked }); changePage(0); }}/>
          <span>全部中隐藏代码记录</span>
        </label>
      </div>
    </nav>}
    <div className="outcome-index" inert={busy}>
      <div className="outcome-library-filters">
        <label><Search size={15} aria-hidden="true"/><input type="search" aria-label="搜索产出" className="field" placeholder={taskId ? "搜索产出" : "搜索产出或来源任务"} maxLength={200} value={text}
          onChange={e => { setFilters({ text: e.target.value, scope, hideCode }); changePage(0); }}/></label>
      </div>
      {!showSideNav && <div className="outcome-kind-chips" role="group" aria-label="产出类型">
        <button type="button" className="outcome-kind-chip" aria-pressed={scope === ""} onClick={() => pickScope("")}>
          全部{counts !== undefined && <span>{counts.all}</span>}
        </button>
        {(scope === "selected" || (counts?.selected ?? 0) > 0) && <button type="button" className="outcome-kind-chip" aria-pressed={scope === "selected"} onClick={() => pickScope("selected")}>
          已选用{counts !== undefined && <span>{counts.selected}</span>}
        </button>}
        {visibleChipKinds.map(k => <button key={k} type="button" className={"outcome-kind-chip" + (counts && !counts.byKind[k] ? " zero" : "")}
          aria-pressed={scope === k} onClick={() => pickScope(k)}>
          {k}{counts !== undefined && <span>{counts.byKind[k]}</span>}
        </button>)}
      </div>}
      {showSideNav && (scope !== "" || hideCode) && <div className="outcome-active-scope">
        <span>{scopeTitle(scope, hideCode)}{page ? " · " + page.total + " 项" : ""}</span>
        <button type="button" onClick={() => { setFilters({ text, scope: "", hideCode: false }); changePage(0); }}>清除</button>
      </div>}
      <div ref={list} className="outcome-library-list" aria-label={taskId ? "本任务产出列表" : "项目产出列表"}>
        {error ? <p role="alert">{error}</p> : !page ? <p role="status">正在加载产出…</p> :
          page.entries.length ? page.entries.map((item, i) => {
            const day = days[i]!, version = item.version.split(" · ")[0];
            const decision = version === "已选用" || version === "已否决";
            const selected = taskId ? target?.taskId === taskId && target.entryId === item.id : i === index;
            return <article key={item.taskId + "/" + item.id}>
              {(!i || days[i - 1] !== day) && <div className="outcome-day">{day}{page.total === days.length && <span>· {dayCounts.get(day)}</span>}</div>}
              <button type="button" className="outcome-library-row" aria-current={selected || undefined} onClick={() => open(item)}
                title={[item.title, item.path, item.version, timestamp(item.at), taskId && window.amo?.openOutcome && "在独立窗口预览产出"].filter(Boolean).join("\n")}>
                <OutcomeIcon item={item} link={link} workspaceId={workspaceId}/>
                <span className="outcome-summary"><b>{item.title}</b>
                  <span>{!taskId && decision && <span data-version={version}>{version} </span>}{item.kind}
                    {taskId ? version !== item.title && <> · <span data-version={version}>{version}</span></> : " · " + item.taskTitle}</span>
                </span>
                <time dateTime={item.at} title={timestamp(item.at)}>{clock.format(new Date(item.at))}</time>
                {taskId && <ArrowUpRight size={15} aria-hidden="true"/>}
              </button>
            </article>;
          }) : <div className="outcome-empty">
            <Inbox size={28} strokeWidth={1.5} aria-hidden="true"/><b>{filtered ? "未找到匹配的产出" : "还没有产出"}</b>
            {filtered ? <button className="link-btn primary" onClick={() => { setFilters(noFilters); changePage(0); }}>清除筛选</button>
              : <span>{taskId ? "可以先保存一条结论，或在这里查看会话产出的文件。" : "项目中的任务有了产出，就会显示在这里。"}</span>}
          </div>}
      </div>
      <div className="outcome-library-actions">
        {page && (offset > 0 || page.total > page.entries.length) ? <nav aria-label="产出分页">
          <button type="button" className="btn-ghost small" disabled={!offset} onClick={() => changePage(Math.max(0, offset - 40))}>上一页</button>
          <small>{Math.floor(offset / 40) + 1} / {Math.max(1, Math.ceil(page.total / 40))}</small>
          <button type="button" className="btn-ghost small" disabled={offset + page.entries.length >= page.total} onClick={() => changePage(offset + 40)}>下一页</button>
        </nav> : <small>{page && "共 " + page.total + " 项"}</small>}
        {saveAction}
      </div>
    </div>
    {taskId ? detail && <Modal portal label="产出预览" className="outcome-fallback" backdropClassName="outcomes-layer" onClose={() => setEntry(undefined)}>{detail}</Modal> :
      detail ?? (!compact && <div className="outcome-empty"><LibraryBig size={30} strokeWidth={1.5} aria-hidden="true"/>{page ? "暂无可预览的产出" : error ? "无法加载预览" : "正在加载预览…"}</div>)}
  </>;
}
