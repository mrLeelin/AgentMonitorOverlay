import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowUpRight, Check, ChevronLeft, ChevronRight, CodeXml, Expand, ExternalLink, FileText, FolderOpen, Image, Link2,
  Monitor, MousePointer2, NotebookPen, Package, PanelsTopLeft, Plus, Shrink, Smartphone, AppWindow, X } from "lucide-react";
import type { OutcomeDraftTarget, OutcomeLibraryKind, OutcomeLibraryPreview, OutcomeLibrarySelection, OutcomeWindowTarget } from "@amo-studio/protocol";
import { FileContent, isImage, useTextFile } from "../files/FilePreview.js";
import { typingIn } from "../gitreview/selectAll.js";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { useHostState } from "../host/useHostState.js";
import { attachmentUrl } from "../lib/attachments.js";
import { Discuss } from "./GroupDiscussion.js";
import { KeepExperience } from "./Experiences.js";
import { Markdown, MarkdownFileLinks } from "../lib/markdown.js";
import { showToast } from "../lib/toast.js";
import { TitleBar, WindowPlaceholder } from "../shell/WindowControls.js";
import { ImageZoom } from "../viewer/ImageZoom.js";
import { openViewer } from "../viewer/open.js";
import { appendOutcomeDraft } from "./outcomeDraft.js";
import { OutcomeReview } from "./OutcomeReview.js";
import "./outcomeLibrary.css";

const icons = { 图片: Image, 原型: PanelsTopLeft, 文档: FileText, 代码记录: CodeXml, 链接: Link2, 结论: NotebookPen, 交付: Package };
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);
const targetKey = (target: OutcomeDraftTarget) => target.sessionId ?? target.taskId;
const scopeChanged = (type: string) => /^(?:task|topic|workspace|session)\.|^(?:bots|bot-lead)\.changed$/u.test(type);

export function KindIcon({ kind }: { kind: OutcomeLibraryKind }) {
  const Icon = icons[kind];
  return <span className="outcome-kind" data-kind={kind} aria-hidden="true"><Icon size={20} strokeWidth={1.7}/></span>;
}

export function useOutcomeTarget(enabled: boolean) {
  const [target, setTarget] = useState<OutcomeWindowTarget | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let initial = true;
    const stop = window.amo?.onOutcome?.(value => { initial = false; setTarget(value); });
    void window.amo?.currentOutcome?.().then(value => { if (initial) setTarget(value); });
    return () => { initial = false; stop?.(); };
  }, [enabled]);
  return target;
}

export function OutcomeWindow() {
  const host = useHostState();
  const target = useOutcomeTarget(true);
  if (host.kind !== "ready" || !target) return <WindowPlaceholder title="产出预览">{host.kind === "offline" ? host.reason : "正在打开产出…"}</WindowPlaceholder>;
  const { workspaceId, taskId, entryId, orderedIds } = target;
  const at = orderedIds.indexOf(entryId);
  const go = (id: string) => void window.amo?.openOutcome?.({ ...target, entryId: id }).catch(e => showToast({ text: errorText(e), error: true }));
  return <div className="outcome-window studio-workbench">
    <TitleBar title="产出预览"/>
    <OutcomeDetail key={taskId + "/" + entryId} detached link={host.link} selection={{ workspaceId, taskId, entryId }}
      allowReference={host.state.workspaces.some(w => w.id === workspaceId && w.builtin !== "common")}
      previous={at > 0 ? () => go(orderedIds[at - 1]!) : undefined}
      next={at >= 0 && at < orderedIds.length - 1 ? () => go(orderedIds[at + 1]!) : undefined}
      onOpenTask={(taskId, sessionId) => void window.amo?.openInWorkbench?.({ taskId, sessionId })}/>
  </div>;
}

type DetailProps = {
  link: HostLink;
  selection: OutcomeLibrarySelection;
  allowReference: boolean;
  onOpenTask?(taskId: string, sessionId?: string): void;
  detached?: boolean;
  detach?(): void;
  picked?: boolean;
  back?(): void;
  previous?(): void;
  next?(): void;
  setParentBusy?(busy: boolean): void;
};

export function OutcomeDetail({ link, selection, allowReference, onOpenTask, detached, detach, picked, back, previous, next, setParentBusy }: DetailProps) {
  const region = useRef<HTMLElement>(null);
  const [error, setError] = useState("");
  const [targets, setTargets] = useState<OutcomeDraftTarget[]>();
  const targetLabels = useMemo(() => {
    if (!targets) return [];
    const counts = new Map<string, number>();
    const labels = targets.map(t => t.taskTitle + " · " + (t.sessionTitle || "待开始"));
    for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
    return labels.map((label, i) => counts.get(label)! > 1 ? label + " · " + targetKey(targets[i]!).slice(-8) : label);
  }, [targets]);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<{ taskId: string; sessionId?: string }>();
  const [expanded, setExpanded] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const [interactive, setInteractive] = useState(false);
  const [rendered, setRendered] = useState(true);
  const [current, setCurrent] = useState(false);
  const [loaded,, reload] = useLiveResource<OutcomeLibraryPreview | { error: string } | null>({
    initial: null,
    load: async () => {
      try { return await call(link, "POST /api/outcomes/library/preview", {}, selection); }
      catch (e) { return { error: errorText(e) }; }
    },
    reloadOn: event => scopeChanged(event.type),
    reloadDelay: 120,
  }, [link.url, link.token, selection.workspaceId, selection.taskId, selection.entryId]);
  const preview = loaded && "entry" in loaded ? loaded : null;
  const loadError = loaded && "error" in loaded ? loaded.error : "";
  const entry = preview?.entry;
  const file = preview?.file || (current && preview?.currentFile) || "";
  const ref = { workspaceId: selection.workspaceId, path: file };
  const live = useTextFile(link, ref, !!file && !isImage(file), preview?.revision ?? "", /\.html?$/i.test(file));
  const html = preview?.html ?? (file && /\.html?$/i.test(file) && live.state === "ok" && !live.file.tooLarge ? live.file.text : undefined);
  const markdown = /\.(?:md|markdown)$/i.test(file || entry?.path || "");
  const review = !!preview?.edit && !file;
  const modeSwitch = preview?.edit && <div className="gr-seg" role="group" aria-label="查看内容">
    <button type="button" aria-pressed={review} onClick={() => { setCurrent(false); setInteractive(false); }}>改动对比</button>
    <button type="button" aria-pressed={!review} disabled={!preview.currentFile}
      title={!preview.currentFile ? "无法读取当前文件，仍可查看记录的改动" : undefined} onClick={() => setCurrent(true)}>当前文件</button>
  </div>;
  const markdownSwitch = markdown && <div className="gr-seg outcome-markdown" role="group" aria-label="Markdown">
    <button type="button" aria-pressed={rendered} onClick={() => setRendered(true)}>阅读</button>
    <button type="button" aria-pressed={!rendered} onClick={() => setRendered(false)}>源码</button>
  </div>;
  useEffect(() => {
    if (detached) document.title = entry ? entry.title + " · 产出预览" : "产出预览";
  }, [entry?.title, detached]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (busy || !region.current?.offsetWidth || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      if (e.target instanceof Element && e.target.closest(".gr-draft")) return;
      if (e.key === "Escape" && (targets || error || expanded)) {
        e.preventDefault(); e.stopPropagation();
        if (targets || error) { setTargets(undefined); setSelected(""); setError(""); } else setExpanded(false);
        return;
      }
      if (typingIn(e.target) || targets) return;
      if (detached && e.key === "Escape") window.amo?.windowControls?.close();
      if (e.key === "ArrowLeft") previous?.();
      if (e.key === "ArrowRight") next?.();
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [busy, detached, expanded, targets, error, previous, next]);

  async function chooseTarget() {
    setBusy(true); setParentBusy?.(true); setError("");
    try { setTargets(await call(link, "POST /api/outcomes/library/targets", {}, selection)); }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(false); setParentBusy?.(false); }
  }
  async function reference() {
    const target = targets?.find(t => targetKey(t) === selected);
    if (!preview || !target || busy) return;
    setBusy(true); setParentBusy?.(true); setError("");
    try {
      const request = { ...selection, targetTaskId: target.taskId, targetSessionId: target.sessionId, revision: preview.revision };
      if (detached) {
        if (!window.amo?.referenceOutcome) throw new Error("工作台未连接，无法写入草稿。");
        await window.amo.referenceOutcome(request);
      } else appendOutcomeDraft(await call(link, "POST /api/outcomes/library/reference", {}, request));
      setTargets(undefined);
      setDraft(target);
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); setParentBusy?.(false); }
  }
  return <section ref={region} aria-label="产出预览" className="outcome-detail" data-picked={picked} data-expanded={expanded}>
    <header className="outcome-heading">
      {back && <button type="button" className="outcome-back btn-ghost small" onClick={back} disabled={busy} title="返回列表" aria-label="返回列表"><ArrowLeft size={16}/></button>}
      {entry && <KindIcon kind={entry.kind}/>}
      <div><strong title={entry?.title}>{entry?.title ?? "产出预览"}</strong>
        {entry && <small title={entry.version + " · " + entry.taskTitle}>{entry.kind} · {file && preview?.edit ? "当前文件" : entry.version.split(" · ")[0]} · {new Date(entry.at).toLocaleString()}{entry.path && " · " + entry.taskTitle}</small>}
      </div>
      <button type="button" className="outcome-close" title="上一项" aria-label="上一项" disabled={busy || !previous} onClick={previous}><ChevronLeft size={17}/></button>
      <button type="button" className="outcome-close" title="下一项" aria-label="下一项" disabled={busy || !next} onClick={next}><ChevronRight size={17}/></button>
    </header>
    {loadError && <p role="alert">{loadError} <button type="button" className="link-btn primary" onClick={reload}>重新读取</button></p>}
    {!loaded && <p role="status">正在打开产出…</p>}
    {preview && entry && <>
      <div className="outcome-tools">
        {entry.path && <FolderOpen size={15} aria-hidden="true"/>}
        <span title={entry.path || entry.taskTitle}>{entry.path || "来源任务 · " + entry.taskTitle}</span>
        {html !== undefined && <button type="button" className="btn-ghost small" aria-pressed={interactive}
          title="仅在隔离的预览区运行页面脚本" onClick={() => setInteractive(!interactive)}><MousePointer2 size={14} aria-hidden="true"/>{interactive ? "退出交互" : "交互预览"}</button>}
        {html !== undefined && <div className="gr-seg" role="group" aria-label="预览宽度">
          <button type="button" aria-pressed={!narrow} onClick={() => setNarrow(false)}><Monitor size={14} aria-hidden="true"/>宽屏</button>
          <button type="button" aria-pressed={narrow} onClick={() => setNarrow(true)}><Smartphone size={14} aria-hidden="true"/>手机</button>
        </div>}
        {!preview.edit && markdownSwitch}
        {file && <button type="button" className="outcome-close" aria-label="用查看器打开当前文件" title="用查看器打开当前文件"
          onClick={() => openViewer({ path: file, workspaceId: selection.workspaceId, sessionId: entry.sessionId })}><ExternalLink size={16}/></button>}
        {detach && <button type="button" className="outcome-close" aria-label="在独立窗口预览产出" title="在独立窗口预览产出" disabled={busy}
          onClick={detach}><AppWindow size={17}/></button>}
        <button type="button" className="outcome-close" aria-label={expanded ? "退出展开" : "展开预览"} title={expanded ? "退出展开" : "展开预览"}
          onClick={() => setExpanded(!expanded)}>{expanded ? <Shrink size={16}/> : <Expand size={16}/>}</button>
      </div>
      {!review && preview.edit && <div className="outcome-review-controls">{modeSwitch}{markdownSwitch}</div>}
      {review && preview.edit ? <OutcomeReview file={{ ...preview.edit, diff: preview.text }}
        scope={"outcome/" + selection.taskId + "/" + entry.id + "/" + preview.revision} workspaceId={selection.workspaceId}
        taskTitle={entry.taskTitle} sessionId={entry.sessionId} modeSwitch={modeSwitch}/> :
        <div className="outcome-body">
          {preview.image ? <ImageZoom image={{ name: entry.title, url: attachmentUrl(link, preview.image) }}/> :
            html !== undefined ? <OutcomeHtml key={preview.revision} link={link} file={file} title={entry.title} html={html} narrow={narrow} interactive={interactive}/> :
            file ? <FileContent link={link} file={ref} loaded={live} rendered={rendered} reload={preview.revision}/> :
            preview.url ? <div className="outcome-destination"><KindIcon kind="链接"/><span>{preview.url}</span>
              <button type="button" className="btn-ghost" onClick={() => void window.amo?.openExternal?.(preview.url!)}>在浏览器打开<ExternalLink size={14} aria-hidden="true"/></button>
            </div> :
            markdown && rendered ? <div className="fp-md"><MarkdownFileLinks.Provider value={null}><Markdown source={preview.text ?? ""}/></MarkdownFileLinks.Provider></div> :
            <div className={markdown ? "outcome-raw" : "outcome-reading"}>{preview.text || "文件内容为空"}</div>}
        </div>}
      <footer>
        {allowReference && <KeepExperience link={link} source={{...selection,revision:preview.revision}}/>}
        {allowReference && <Discuss link={link} source={{kind:"outcome",...selection,revision:preview.revision}}
          image={preview.image} text={entry.kind === "结论" ? preview.text ?? "" : ""}/>}
        {onOpenTask && <button type="button" className="btn-ghost" disabled={busy} onClick={() => onOpenTask(entry.taskId, entry.sessionId)}>回到来源任务<ArrowUpRight size={15} aria-hidden="true"/></button>}
        {draft ? <><span role="status"><Check size={15} aria-hidden="true"/>已放入草稿</span>
          <button type="button" className="link-btn primary" onClick={() => { setDraft(undefined); setSelected(""); }}>继续引用</button>
          {onOpenTask && <button type="button" className="btn-primary" onClick={() => onOpenTask(draft.taskId, draft.sessionId)}>打开草稿</button>}</> :
          allowReference && <button type="button" className="btn-primary" aria-expanded={!!targets} disabled={busy}
            onClick={() => targets ? setTargets(undefined) : void chooseTarget()}><Plus size={15} aria-hidden="true"/>引用到任务草稿</button>}
        {(targets || error) && <div className="outcome-target outcome-form">
          <div><strong>引用到同项目任务</strong><button type="button" className="outcome-close" aria-label="取消引用" disabled={busy}
            onClick={() => { setTargets(undefined); setSelected(""); setError(""); }}><X size={15}/></button></div>
          {error && <p role="alert">{error}</p>}
          {targets && (targets.length ? <>
            <label>目标任务<select autoFocus className="field" value={selected} onChange={e => setSelected(e.target.value)} disabled={busy}>
              <option value="">选择任务和会话</option>
              {targets.map((t, i) => <option key={targetKey(t)} value={targetKey(t)}>{targetLabels[i]}</option>)}
            </select></label>
            <div><small>仅写入草稿，不会发送</small><button type="button" className="btn-primary" disabled={busy || !selected} onClick={() => void reference()}>放入草稿</button></div>
          </> : <p>本项目暂无其他可以引用产出的任务。</p>)}
        </div>}
      </footer>
    </>}
  </section>;
}

function OutcomeHtml({ link, file, title, html, narrow, interactive }: {
  link: HostLink; file: string; title: string; html: string; narrow: boolean; interactive: boolean;
}) {
  // A frozen delivery must never pull a stylesheet or script from a newer checkout.
  const [page, setPage] = useState<{ root: string; base: string } | null | undefined>(file ? undefined : null);
  useEffect(() => {
    if (!file) return;
    let live = true;
    void call(link, "POST /api/fs/page", {}, { path: file }).then(
      b => {
        const root = link.url + "/api/fs/page/" + encodeURIComponent(b.key) + "/";
        if (live) setPage({ root, base: root + b.dir.split("/").map(encodeURIComponent).join("/") });
      },
      () => live && setPage(null),
    );
    return () => { live = false; };
  }, [link, file]);
  if (page === undefined) return <p role="status">正在加载页面…</p>;
  const local = page?.root ?? "";
  const policy = "default-src 'none'; form-action 'none'; style-src 'unsafe-inline' " + local + "; img-src data: blob: " + local +
    "; font-src data: " + local + (interactive ? "; script-src 'unsafe-inline' " + local : "");
  const head = '<meta http-equiv="Content-Security-Policy" content="' + policy + '">' + (page ? '<base href="' + page.base + '">' : "");
  return <div className="outcome-html" data-narrow={narrow}>
    <iframe key={String(interactive)} title={title} sandbox={interactive ? "allow-scripts" : ""} referrerPolicy="no-referrer"
      srcDoc={"<!doctype html>" + head + html}/>
  </div>;
}
