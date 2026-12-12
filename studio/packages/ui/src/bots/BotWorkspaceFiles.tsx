import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { BotFiles, BotProjectNote, StudioBot } from "@amo-studio/protocol";
import { IconChevronDown, IconChevronRight, IconCopy, IconOpenWindow, IconRead, IconSearch, IconX } from "../chat/icons.js";
import { call, copyText, type HostLink } from "../host/client.js";
import { onHostEvent, onHostReconnect } from "../host/events.js";
import { ActionMenu } from "../lib/ActionMenu.js";
import { revealInExplorer } from "../lib/openin.js";
import { showToast } from "../lib/toast.js";
import "./BotWorkspaceFiles.css";

type FileSnapshot = { files: BotFiles; projects: BotProjectNote[]; documents: { name: string; text: string }[] };
type NoteSearch = { snapshot: FileSnapshot; query: string; matches: Set<string>; unreadable: number };
type NotePreview = { snapshot: FileSnapshot; path: string; text?: string; error?: string };

export function BotWorkspaceFiles({ link, bot }: { link: HostLink; bot: StudioBot }) {
  return <BotFileBrowser key={bot.id} link={link} botId={bot.id} />;
}

function BotFileBrowser({ link, botId }: { link: HostLink; botId: string }) {
  const [snapshot, setSnapshot] = useState<FileSnapshot>();
  const [refreshing, setRefreshing] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [revision, setRevision] = useState(0);
  const [mode, setMode] = useState<"name" | "content">("name");
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [projectsExpanded, setProjectsExpanded] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [noteSearch, setNoteSearch] = useState<NoteSearch>();
  const [preview, setPreview] = useState<NotePreview>();
  const [menu, setMenu] = useState<{ x: number; y: number; trigger: HTMLButtonElement }>();
  const term = query.trim().toLocaleLowerCase();
  const contentTerm = mode === "content" ? term : "";
  const filePath = selected && (selected.startsWith("memory/") || selected.startsWith("projects/")) ? selected : undefined;
  const refresh = () => setRevision((n) => n + 1);
  // memory/<name> are the Bot's notes, projects/<工程 id>.md its 工程笔记 (Bot 持卡 step 5c, 2026-12-11); both read one at a time.
  const readFile = (path: string) => path.startsWith("projects/")
    ? call(link, "GET /api/bots/:id/project-notes/:workspaceId", { id: botId, workspaceId: path.slice("projects/".length, -".md".length) })
    : call(link, "GET /api/bots/:id/notes/:name", { id: botId, name: path.slice("memory/".length) });
  const filePaths = (value: FileSnapshot) => [...value.files.notes.map((name) => `memory/${name}`), ...value.projects.map((note) => `projects/${note.workspaceId}.md`)];

  useEffect(() => {
    const reload = () => setRevision((n) => n + 1);
    const offEvent = onHostEvent((event) => {
      if (event.type === "bots.changed" || (event.type === "bot-files.changed" && event.botId === botId)) reload();
    });
    const offReconnect = onHostReconnect(reload);
    return () => { offEvent(); offReconnect(); };
  }, [botId]);

  useEffect(() => {
    let current = true;
    setRefreshing(true);
    setLoadError("");
    // The Bot record reads the two root documents from disk, including changes made in an external editor.
    void Promise.all([call(link, "GET /api/bots/:id/files", { id: botId }), call(link, "GET /api/bots"), call(link, "GET /api/bots/:id/project-notes", { id: botId })]).then(([files, bots, projects]) => {
      if (!current) return;
      const record = bots.find((item) => item.id === botId);
      if (!record) throw new Error("找不到这个 Bot。");
      const next = { files, projects, documents: [{ name: "MEMORY.md", text: record.memory }, { name: "SOUL.md", text: record.purpose }] };
      setSnapshot(next);
      setSelected((path) => path && (path.startsWith("memory/") || path.startsWith("projects/")) && !filePaths(next).includes(path) ? undefined : path);
    }).catch((error: unknown) => {
      if (current) setLoadError(error instanceof Error ? error.message : String(error));
    }).finally(() => { if (current) setRefreshing(false); });
    return () => { current = false; };
  }, [link, botId, revision]);

  useEffect(() => {
    const paths = snapshot ? filePaths(snapshot) : [];
    if (!snapshot || !contentTerm || !paths.length) return;
    let current = true;
    const timer = window.setTimeout(async () => {
      const matches = new Set<string>();
      let unreadable = 0;
      // Limit concurrent reads and stop scheduling when the search changes or the file tab closes.
      for (let start = 0; current && start < paths.length; start += 3) {
        const batch = paths.slice(start, start + 3);
        const outcomes = await Promise.allSettled(batch.map(readFile));
        outcomes.forEach((outcome, index) => {
          if (outcome.status === "rejected") unreadable++;
          else if (outcome.value.text.toLocaleLowerCase().includes(contentTerm)) matches.add(batch[index]!);
        });
      }
      if (current) setNoteSearch({ snapshot, query: contentTerm, matches, unreadable });
    }, 180);
    return () => { current = false; window.clearTimeout(timer); };
  }, [link, botId, snapshot, contentTerm]);

  useEffect(() => {
    const path = filePath;
    if (!snapshot || !path || !filePaths(snapshot).includes(path)) return;
    let current = true;
    void readFile(path).then(
      ({ text }) => { if (current) setPreview({ snapshot, path, text }); },
      (error: unknown) => { if (current) setPreview({ snapshot, path, error: error instanceof Error ? error.message : String(error) }); },
    );
    return () => { current = false; };
  }, [link, botId, snapshot, filePath]);

  const matchingNotes = noteSearch?.snapshot === snapshot && noteSearch?.query === contentTerm ? noteSearch : undefined;
  const pathMatches = (path: string, label = path) => contentTerm ? !!matchingNotes?.matches.has(path) : label.toLocaleLowerCase().includes(term);
  const notes = snapshot?.files.notes.filter((name) => pathMatches(`memory/${name}`)) ?? [];
  // A project note is found by its project's name as well as by its path.
  const projects = snapshot?.projects.filter((note) => pathMatches(`projects/${note.workspaceId}.md`, `projects/${note.workspaceId}.md ${note.name ?? ""}`)) ?? [];
  const documents = snapshot?.documents.filter((file) => (mode === "content" ? file.text : file.name).toLocaleLowerCase().includes(term)) ?? [];
  const showMemory = !!snapshot && (!term || notes.length > 0 || (mode === "name" && "memory/".includes(term)));
  const showNotes = term ? notes.length > 0 : expanded;
  const showProjectFolder = !!snapshot?.projects.length && (!term || projects.length > 0 || (mode === "name" && "projects/".includes(term)));
  const showProjects = term ? projects.length > 0 : projectsExpanded;
  const searching = !!(contentTerm && snapshot && filePaths(snapshot).length && !matchingNotes);
  const selectedPreview = preview?.snapshot === snapshot && preview?.path === selected ? preview : undefined;
  const text = filePath ? selectedPreview?.text : snapshot?.documents.find((file) => file.name === selected)?.text;
  // A project note's path is the project id; its title shows the project's name instead (the path stays in the tooltip).
  const selectedProject = selected?.startsWith("projects/") ? snapshot?.projects.find((note) => `projects/${note.workspaceId}.md` === selected) : undefined;
  const previewTitle = selectedProject ? `projects/ ${selectedProject.name ?? "已移除的工程"}` : selected;

  function fileRow(path: string, name: string, inFolder = false) {
    return <button key={path} type="button" className="bot-files-row" data-child={inFolder || undefined} aria-pressed={selected === path} title={path} onClick={() => setSelected(path)}><IconRead /><span>{name}</span></button>;
  }

  function closeMenu() {
    if (document.activeElement?.closest(".action-menu")) menu?.trigger.focus({ preventScroll: true });
    setMenu(undefined);
  }

  function openFolder(folder: string) {
    void revealInExplorer(link, { path: folder }).catch((error: unknown) => showToast({ text: String(error), error: true }));
  }

  return <section className="bot-workspace-files" aria-label="Bot 文件">
    <header className="bot-files-top"><strong>Bot 资料目录</strong><div>
      <button type="button" className="bot-icon-button" aria-label="刷新文件" title="刷新文件" disabled={refreshing} onClick={refresh}>
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M13.5 6A5.8 5.8 0 0 0 3 4.2L2.5 6m0-3.4V6H6m-3.5 4A5.8 5.8 0 0 0 13 11.8l.5-1.8m0 3.4V10H10" /></svg>
      </button>
      <button type="button" className="bot-icon-button" aria-label="文件操作" title="文件操作" aria-haspopup="menu" aria-expanded={!!menu} disabled={!snapshot} onClick={(event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        setMenu(menu ? undefined : { x: rect.right - 150, y: rect.bottom + 4, trigger: event.currentTarget });
      }}><svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="8" r="1" /><circle cx="8" cy="8" r="1" /><circle cx="12.5" cy="8" r="1" /></svg></button>
    </div></header>
    <div className="bot-files-filter">
      <div className="bot-files-segments" role="group" aria-label="查找方式">
        <button type="button" aria-pressed={mode === "name"} onClick={() => setMode("name")}>名称</button>
        <button type="button" aria-pressed={mode === "content"} onClick={() => setMode("content")}>内容</button>
      </div>
      <div className="bot-search-box"><IconSearch /><input type="search" aria-label={mode === "name" ? "查找文件" : "搜索文件内容"} placeholder={mode === "name" ? "查找文件" : "搜索文件内容"} value={query} onChange={(event) => setQuery(event.target.value)} /></div>
    </div>
    {loadError && <p className="bot-files-hint form-error" role="alert">{loadError}</p>}
    <div className="bot-files-body" data-preview={!!selected || undefined}>
      <div className="bot-files-list" role="group" aria-label="资料文件" aria-busy={refreshing || searching}>
        {showMemory && <>
          <button type="button" className="bot-files-row" aria-expanded={showNotes} disabled={!!term} onClick={() => setExpanded(!expanded)}>
            {showNotes ? <IconChevronDown /> : <IconChevronRight />}
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M2 4a1 1 0 0 1 1-1h3l1.5 1.6H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1Z" /></svg><span>memory</span>
          </button>
          {showNotes && notes.map((name) => fileRow(`memory/${name}`, name, true))}
        </>}
        {showProjectFolder && <>
          <button type="button" className="bot-files-row" aria-expanded={showProjects} disabled={!!term} onClick={() => setProjectsExpanded(!projectsExpanded)}>
            {showProjects ? <IconChevronDown /> : <IconChevronRight />}
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M2 4a1 1 0 0 1 1-1h3l1.5 1.6H13a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1Z" /></svg><span>projects</span>
          </button>
          {showProjects && projects.map((note) => fileRow(`projects/${note.workspaceId}.md`, note.name ?? "已移除的工程", true))}
        </>}
        {documents.map(({ name }) => fileRow(name, name))}
        {searching && <p className="bot-files-hint" role="status">正在查找文件内容…</p>}
        {matchingNotes && matchingNotes.unreadable > 0 && <p className="bot-files-hint" role="status">有 {matchingNotes.unreadable} 个文件无法读取。</p>}
        {!searching && term && snapshot && !showMemory && !showProjectFolder && !documents.length && <p className="bot-files-hint">没有匹配的文件。</p>}
        {refreshing && !snapshot && <p className="bot-files-hint" role="status">正在读取文件…</p>}
      </div>
      {selected && <section className="bot-files-preview" aria-label="文件预览">
        <header><strong title={selected}>{previewTitle}</strong><button type="button" className="bot-icon-button" aria-label="关闭预览" onClick={() => setSelected(undefined)}><IconX /></button></header>
        {text !== undefined ? text ? <pre>{text}</pre> : <p className="bot-files-hint">文件为空。</p>
          : selectedPreview?.error ? <p className="bot-files-hint form-error" role="alert">{selectedPreview.error}</p> : <p className="bot-files-hint" role="status">正在读取文件…</p>}
      </section>}
    </div>
    {menu && snapshot && createPortal(<ActionMenu label="文件操作" at={menu} onClose={closeMenu} focus groups={[[
      { label: "打开资料目录", icon: <IconOpenWindow />, run: () => openFolder(snapshot.files.folder) },
      { label: "复制资料目录路径", icon: <IconCopy />, run: () => void copyText(snapshot.files.folder).then(() => showToast({ text: "已复制资料目录路径" }), (error: unknown) => showToast({ text: String(error), error: true })) },
    ]]} />, document.body)}
  </section>;
}
