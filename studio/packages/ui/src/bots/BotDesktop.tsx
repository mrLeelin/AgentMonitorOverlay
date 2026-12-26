import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Folder, Monitor, Paperclip } from "lucide-react";
import { type Session, type StateSnapshot, type StudioBot, withFileRefs } from "@amo-studio/protocol";
import { useAttachments, type ComposerAttachments } from "../attach/useAttachments.js";
import { resourceMessage, resourceToken } from "../attach/inlineResources.js";
import { QuickAssignment } from "./AssignmentPreview.js";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { useHostState } from "../host/useHostState.js";
import { useActiveSkin } from "../lib/skin.js";
import { useDialogSize } from "../lib/dialogSize.js";
import { Modal } from "../lib/Modal.js";
import { SESSION_LOOK } from "../lib/status.js";
import { useSettings } from "../settings/useSettings.js";
import { desktopAccess } from "../modules/desktopAccess.js";
import { WindowControls, WindowPlaceholder } from "../shell/WindowControls.js";
import { BotAvatar } from "./BotAvatar.js";
import { targetFrame } from "./botFlight.js";
import { beginBotIntent, openBotAction, readSurface } from "./botSurface.js";
import { useLab } from "./labFlags.js";
import { OutsideCard } from "./OutsideCard.js";
import { OutsideVideo, outsideLink } from "./OutsideVideo.js";
import type { OutsideDrop } from "../../../app/src/outside-view.js";
import { useBots } from "./roster.js";
import "./botDrag.css";
import "./botDesktop.css";

export async function openBotDesktop(link: HostLink, id: string) {
  if (!desktopAccess(useSettings.peek(link)).desktop) throw new Error("请先在插件管理中启用桌面助手。");
  if (!window.amo?.openBotDesktop) throw new Error("桌面助手需要新版 Studio 桌面端。");
  await window.amo.openBotDesktop(id);
}

// The sidebar's capture handler imports folders as projects. Leave directories to that path,
// and intercept only a drop on an actual registered robot, never the rest of the sidebar.
export function BotDesktopDrop({ link, bots, live, state, suspended }: { link: HostLink; bots: readonly StudioBot[]; live: boolean; state: StateSnapshot; suspended: boolean }) {
  const enabled = useLab();
  const [draft, setDraft] = useState<{ botId: string; files: File[] }>();
  useEffect(() => {
    if (draft || suspended) return;
    const frame = targetFrame();
    const hint = document.createElement("div");
    hint.className = "robot-desktop-hint";
    const clear = () => { frame.clear(); hint.remove(); };
    function move(e: DragEvent) {
      const hit = e.target instanceof Element && e.target;
      const target = hit && hit.closest("[data-bot-surface]");
      const data = e.dataTransfer;
      const files = data?.types.includes("Files");
      if (!target || !data || (!files && !(enabled(64) && data.types.includes("text/plain") && !data.types.includes("text/uri-list"))) || !target.matches(".bot-nav-profile, .nav-rail-btn, .nav-rail-drawer-row")) return clear();
      const item = readSurface(target, hit);
      if (item?.kind !== "partner" || !item.key) return clear();
      const drop = e.type === "drop";
      if (drop && files && [...data.items].some(entry => entry.webkitGetAsEntry()?.isDirectory)) return clear();
      const blocked = !!item.disabled || !live;
      e.preventDefault();
      data.dropEffect = blocked ? "none" : "copy";
      frame.show(target, blocked ? "blocked" : "message", drop);
      if (drop) {
        clear();
        if (!blocked && files && data.files.length) {
          beginBotIntent();
          setDraft({ botId: item.key, files: [...data.files] });
        }
        const text = !files && !blocked && data.getData("text/plain").trim();
        if (text) openBotAction({ number:"64", ids:[item.key], items:[{ kind:"text", title:"拖入文字", text, hint:"" }] });
        return;
      }
      hint.textContent = (!live ? "连接已中断" : item.disabled ? "机器人已暂停" : files ? "松手把文件交给「" + item.title + "」预览" : "松手把文字喂给「" + item.title + "」预览");
      if (!hint.isConnected) document.body.append(hint);
      const rect = target.getBoundingClientRect();
      hint.style.top = Math.max(4, Math.min(innerHeight - 38, rect.y + rect.height / 2 - 15)) + "px";
      hint.style.left = Math.max(4, Math.min(innerWidth - hint.offsetWidth - 4, rect.right + 8)) + "px";
    }
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    window.addEventListener("dragover", move, options);
    window.addEventListener("drop", move, options);
    window.addEventListener("dragleave", event => { if (!event.relatedTarget) clear(); }, options);
    window.addEventListener("dragend", clear, options);
    window.addEventListener("blur", clear, options);
    return () => { controller.abort(); clear(); };
  }, [draft, live, enabled, suspended]);
  const bot = bots.find(b => b.id === draft?.botId);
  const size = useDialogSize("amo.botDesktopDrop.size.v1", 380, 300, true);
  if (!draft || !bot) return null;
  return <Modal portal testId="bot-desktop-drop" className={"bot-action" + (size.customized ? " is-resized" : "")} style={size.style} backdropClassName="bot-action-layer" label="文件提问" onClose={() => setDraft(undefined)}>
    <header className="bot-action-head">
      <h2><BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={22}/> {bot.name}</h2>
      <div className="bot-action-head-tools">
        <button type="button" className="btn-ghost small" onClick={() => setDraft(undefined)}>关闭</button>
      </div>
    </header>
    <div className="bot-action-body"><DesktopDraft link={link} bot={bot} live={live} state={state} files={draft.files} /></div>
    <button type="button" className="bot-action-grip" aria-label="调整文件提问弹窗大小" title="拖动或按方向键调整大小，双击或按回车恢复默认"
      {...size.grip} onClick={e => { if (e.detail === 0) size.reset(); }} />
  </Modal>;
}

// Enter through a robot's pocket, or drop a file straight onto its question area.
export function BotDesktop({ link, bot, state, onClose, onCollect, compact }: { link: HostLink; bot: StudioBot; state: StateSnapshot; onClose: () => void; onCollect(): void; compact?: boolean }) {
  const [error, setError] = useState("");
  const [opening, setOpening] = useState(false);
  const { desktop } = desktopAccess(useSettings(link));
  return <section className="robot-desktop-entry">
    <button type="button" className="btn-ghost" onClick={onCollect}>{compact && <Folder />}资料收集</button>
    <button type="button" className="btn-ghost" aria-label={compact ? "打开桌面助手" : undefined} disabled={opening || !bot.enabled || !desktop} title={desktop ? undefined : "请先在插件管理中启用桌面助手"} onClick={() => {
      setOpening(true);
      void openBotDesktop(link, bot.id).then(onClose, reason => { setOpening(false); setError(String(reason)); });
    }}>{compact ? <><Monitor />桌面助手</> : "打开桌面助手"}</button>
    <details><summary><Paperclip /> 拖入文件或粘贴截图</summary>
      <DesktopDraft bot={bot} link={link} live state={state}/>
    </details>
    {error && <div className="form-error" role="alert">{error}</div>}
  </section>;
}

const noLink = { url: "", token: "" };
export function BotDesktopApp() {
  const host = useHostState();
  // Keep the same roster subscription and draft through a failed reconnect. A different
  // Host must never inherit the draft, attachment ids or retry key of the previous one.
  const [previous, setPrevious] = useState<HostLink>(noLink);
  const link = host.kind === "ready" ? host.link : previous;
  useLayoutEffect(() => { setPrevious(link); }, [link]);
  const settings = useSettings(link);
  // A fault can be retried. Keep an already open local draft mounted until explicit revocation.
  const plugin = settings?.internalPlugins?.find(p => p.id === "desktop");
  const available = desktopAccess(settings).desktop || (plugin?.state === "faulted" && plugin.installed && plugin.enabled && plugin.permissions.includes("desktop.assistant"));
  const bots = useBots(link, available && settings?.botsEnabled !== false);
  const id = new URLSearchParams(location.hash.split("?")[1]).get("id");
  const draftKey = useMemo(() => crypto.randomUUID(), [link.url, link.token, id]);
  const bot = bots.find(b => b.id === id);
  useEffect(() => { document.title = bot ? bot.name + " · 桌面助手" : "桌面助手"; }, [bot?.name]);
  if (!available || !bot || settings?.botsEnabled === false) return <WindowPlaceholder title="桌面助手" maximize={false}>
    {host.kind === "offline" ? host.reason : host.kind === "connecting" || !settings ? "正在连接工作台…" : !available ? "桌面助手插件不可用" : settings.botsEnabled === false ? "已关闭机器人功能" : "正在查找机器人，请确认它仍在侧栏中。"}
  </WindowPlaceholder>;
  return <DesktopDraft key={draftKey} bot={bot} link={link} live={host.kind === "ready" && host.live} desktop state={host.kind === "ready" ? host.state : undefined} />;
}

export type BeginPreparation = () => { current(): boolean; finish(): void } | undefined;

function videoFile(file: File) {
  return file.type.startsWith("video/") || /\.(mov|webm|mp4|mkv|avi|m4v|flv|wmv|mpeg|mpg|ogv|m2ts|3gp)$/i.test(file.name);
}

export function DesktopDraft({ bot, link, live, desktop, state, files, initialText }: { bot: StudioBot; link: HostLink; live: boolean; desktop?: boolean; state?: StateSnapshot; files?: File[]; initialText?: string }) {
  const attach = useAttachments(link);
  const enabled = useLab();
  const assistant = desktopAccess(useSettings(link)).desktop;
  const canPreviewVideo = assistant && enabled(98);
  const canPreviewLink = assistant && enabled(95);
  const [outside,setOutside] = useState<OutsideDrop>();
  const [screenshots,setScreenshots] = useState<File[]>([]);
  const [videos, setVideos] = useState<File[]>([]);
  const video = canPreviewVideo ? videos[0] : undefined;
  const [over,setOver] = useState("");
  const body = useRef<HTMLDivElement>(null);
  useEffect(()=>{
    if (!desktop || !assistant || !window.amo?.onOutside) return;
    let live=true;
    async function receive() {
      try {
        const clip=await window.amo?.outsideTake?.();
        if (live && clip) {
          if ("screenshot" in clip) {
            const file = new File([new Uint8Array(clip.screenshot)], "框选截图.png", { type:"image/png" });
            setScreenshots(list=>[...list,file]);
          } else setOutside(clip);
          body.current?.scrollTo(0,0);
        }
      } catch (e) { if(live) setError(String(e)); }
    }
    const off=window.amo.onOutside(()=>void receive());
    queueMicrotask(()=>{if(live) void receive();});
    return ()=>{live=false;off();};
  },[desktop,assistant]);
  function append(value:string) {
    setDraft(old=>old.trim() ? old+"\n"+value : value);
  }
  const [error, setError] = useState("");
  const queueVideos = useCallback((movies: File[]) => {
    setVideos(current => [...current, ...movies]);
    body.current?.scrollTo(0, 0);
  }, []);
  // A video is local preview material. Only an explicit "引用路径" can turn it into a file reference.
  const accept = useCallback((list: File[]) => {
    const movies = list.filter(videoFile);
    if (movies.length) {
      if (canPreviewVideo) queueVideos(movies);
      else if (!assistant) setError("请先在插件管理中启用桌面助手，再使用视频选帧。");
      else setError("视频选帧已关闭，未加入视频。可在机器人配置的「拖拽与取材」中开启。");
    }
    const rest = list.filter(f => !videoFile(f));
    if (rest.length) attach.addDropped(rest);
  }, [assistant, canPreviewVideo, queueVideos, attach.addDropped]);
  const imported = useRef<File[] | undefined>(undefined);
  useEffect(() => {
    if (!files || imported.current === files) return;
    // Don't launch a second image upload on the StrictMode setup/cleanup pass.
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      imported.current = files;
      accept(files);
    });
    return () => { active = false; };
  }, [files, accept]);
  const [draft, setDraft] = useState(initialText ?? "");
  const [sending, setSending] = useState(false);
  const [assignment, setAssignment] = useState<ReturnType<typeof resourceMessage>>();
  const [saved, setSaved] = useState<{ text: string; attachments: ComposerAttachments }>();
  // A successful send clears its own draft. Keep any new captures for the next one.
  useEffect(()=>{
    if (sending || assignment || !screenshots.length) return;
    attach.addImages(screenshots);
    setScreenshots([]);
    setDraft(old=>old.trim() ? old : "请分析截图中的内容，指出问题并给出处理建议。");
    field.current?.focus();
  },[sending,assignment,screenshots,attach.addImages]);
  const inFlight = useRef(false);
  // Encoding and local file reads precede useAttachments.uploading. Hold the same
  // draft until the file reaches that hook, including the gap before React renders.
  const preparing = useRef<symbol | null>(null);
  const [processing, setProcessing] = useState(false);
  useLayoutEffect(() => () => { preparing.current = null; }, []);
  const beginPreparation: BeginPreparation = () => {
    if (preparing.current || inFlight.current) return;
    const ticket = Symbol();
    preparing.current = ticket;
    setProcessing(true);
    const current = () => preparing.current === ticket;
    return { current, finish() {
      if (!current()) return;
      preparing.current = null;
      setProcessing(false);
    } };
  };
  const attempt = useRef<{ id: string; key: string } | null>(null);
  const [sent, setSent] = useState<Session>();
  const chat = state?.sessions.find(s => s.id === sent?.id) ?? sent;
  const [reply] = useLiveResource({
    initial: "", reset: true,
    load: desktop && sent ? async () => {
      const items = await call(link, "GET /api/sessions/:id/items", { id: sent.id });
      const last = items.findLast(item => item.type === "agent" || item.type === "error");
      return last?.type === "agent" ? last.markdown : last?.type === "error" ? last.message : "";
    } : null,
    reloadOn: event => !!sent && (event.type === "item.appended" && event.item.sessionId === sent.id || event.type === "session.upserted" && event.session.id === sent.id),
    reloadDelay: 140,
  }, [link, sent?.id]);
  const [hover, setHover] = useState(false);
  const [pulse, setPulse] = useState(false);
  const [folded, setFolded] = useState(() => !!desktop && innerHeight < 150);
  const style = useActiveSkin().botStatus.dragStyle;
  const field = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const blocked = !bot.enabled ? "机器人已暂停" : !live ? "工作台连接中断" : "";
  const busy = !!blocked || sending || !!assignment;
  const text = withFileRefs(draft.trim(), attach.files.map(attach.refOf));
  const canSend = !busy && !processing && !screenshots.length && !!draft.trim() && !attach.failed && !attach.uploading && text.length <= 20000;
  const canStore = !busy && !processing && !screenshots.length && !attach.failed && !attach.uploading && (!!draft.trim() || !attach.empty);
  function preview() {
    if (!canSend || inFlight.current || preparing.current) return;
    try {
      // Generate resource markers only from the visible file list, not tokens pasted into the text box.
      const refs = [...attach.images.map(({ key, name }) => resourceToken({ kind: "image", key, name })),
        ...attach.files.map(path => resourceToken({ kind: "file", ref: attach.refOf(path) }))];
      const message = resourceMessage(refs.join("\n"), attach.images);
      setAssignment({ ...message, text: [draft.trim(), message.text].filter(Boolean).join("\n") });
      setError("");
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  }
  useEffect(() => {
    if (!desktop) return;
    const resized = () => setFolded(innerHeight < 150);
    window.addEventListener("resize", resized);
    return () => window.removeEventListener("resize", resized);
  }, [desktop]);
  useEffect(() => {
    if (!pulse) return;
    const timeout = setTimeout(() => setPulse(false), 560);
    return () => clearTimeout(timeout);
  }, [pulse]);
  function dock(action: "left" | "right" | "fold" | "expand") {
    void window.amo?.dockBotDesktop?.(action).catch(reason => setError(String(reason)));
  }
  async function send() {
    if (!canSend || preparing.current || inFlight.current) return;
    const attachments = attach.images.flatMap(image => image.id ?? []);
    const key = JSON.stringify([bot.id, text, attachments]);
    if (key !== attempt.current?.key) attempt.current = { id: crypto.randomUUID(), key };
    setSending(true); inFlight.current = true; setError("");
    try {
      const chat = await call(link, "POST /api/bots/:id/chat", { id: bot.id }, { id: attempt.current.id, text, attachments });
      attempt.current = null;
      setDraft(""); attach.reset(); setSent(chat);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setSending(false); inFlight.current = false; }
  }
  const zone = hover || pulse;
  const action = hover ? "松手加入草稿 · 不会自动发送" : "拖入文件，或在下方粘贴截图";
  return <div className={"robot-desktop-draft" + (desktop ? " is-window" : "") + (zone ? " bot-drag-zone" : "")} data-testid="bot-desktop-draft"
    data-folded={folded || undefined} data-drag-style={style} data-bot-over={hover ? "message" : undefined} data-bot-dropped={pulse && !hover ? "message" : undefined}
    onDragOver={e => {
      e.preventDefault();
      if (busy) return;
      if (attach.onDragOver(e)) {
        setOver(canPreviewVideo && [...e.dataTransfer.items].some(i=>i.type.startsWith("video/")) ? "松手在本机选帧" : "");
        setHover(true);
      } else if (canPreviewLink && e.dataTransfer.types.includes("text/uri-list")) {
        e.dataTransfer.dropEffect="copy";setOver("松手预览网页链接");setHover(true);
      }
    }}
    onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {setHover(false);setOver("");} }}
    onDrop={e => {
      e.preventDefault(); setHover(false); setOver("");
      if (busy) return;
      if (e.dataTransfer.files.length) accept([...e.dataTransfer.files]);
      else if (canPreviewLink && e.dataTransfer.types.includes("text/uri-list")) {
        const url=outsideLink(e.dataTransfer.getData("text/uri-list").split(/\r?\n/).find(row=>row && !row.startsWith("#")) || "");
        if (!url) {setError("仅支持 HTTP 或 HTTPS 网页链接。");return;}
        setOutside({kind:"web",url,title:"拖入的链接",token:crypto.randomUUID()});body.current?.scrollTo(0,0);
      } else if (!attach.onDrop(e)) return;
      setPulse(true); if (folded) dock("expand");
      field.current?.focus();
    }} onPaste={e => {
      const pasted = [...e.clipboardData.files];
      if (!pasted.length) return;
      e.preventDefault();
      if (!busy) accept(pasted);
    }}>
    {desktop && <header className="robot-desktop-bar titlebar">
      <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={folded ? 34 : 24} />
      <strong>{folded && hover ? over || "松手加入" : bot.name}</strong>
      {!folded && <><button type="button" title="停靠到屏幕左侧" aria-label="左停靠" onClick={() => dock("left")}>⇤</button>
        <button type="button" title="停靠到屏幕右侧" aria-label="右停靠" onClick={() => dock("right")}>⇥</button></>}
      <button type="button" title={folded ? "展开提问" : "收起为桌面挂件"} onClick={() => dock(folded ? "expand" : "fold")}>{folded ? "展开" : "收起"}</button>
      <WindowControls maximize={false} pin={!folded} />
    </header>}
    <div ref={body} className="robot-desktop-body" hidden={folded}>
      {desktop && <div className="robot-desktop-label">桌面助手 <span>拖动标题栏移动</span></div>}
      {assistant && outside && <OutsideCard entry={outside} key={outside.token} disabled={busy || processing} beginPreparation={beginPreparation} dismiss={()=>setOutside(undefined)} append={append}
        addImage={f=>attach.addImages([f])} addPath={p=>attach.addFiles([p])} preview={f=>queueVideos([f])}/>}
      {video && videos.length > 1 && <small role="status">还有 {videos.length - 1} 段视频排队，关闭当前预览后查看下一段。</small>}
      {video && <OutsideVideo file={video} disabled={busy || processing} beginPreparation={beginPreparation} onClose={()=>setVideos(list=>list.slice(1))} onFrame={(f,t)=>{attach.addImages([f]);append("请分析第 "+t.toFixed(2)+" 秒的画面。");}}/>}
      {((!assistant || !outside && !video) || hover) && <div className="robot-desktop-drop">
        <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={42} />
        <div><strong>{hover && over ? over : action}</strong><p>图片以附件发送，{canPreviewVideo && "视频可选帧，"}其他文件只引用路径。</p></div>
      </div>}
      <div className="robot-desktop-files">
        {attach.images.map(image => <div key={image.key} data-state={image.state}><img src={image.preview} alt={image.name} />
          <span>{image.name} · {image.error ?? (image.state === "ready" ? "图片已就绪" : "正在添加…")}</span>
          <button type="button" disabled={sending} aria-label={"移除" + image.name} onClick={() => attach.removeImage(image.key)}>×</button>
        </div>)}
        {attach.files.map(path => <div key={path}><span>路径 · {path}</span>
          <button type="button" disabled={sending} aria-label={"移除" + path} onClick={() => attach.removeFile(path)}>×</button>
        </div>)}
      </div>
      <textarea className="field" aria-label="向桌面助手提问" ref={field} value={draft} disabled={busy} rows={3}
        placeholder="想问什么？用 Win + Shift + S 截图后，在这里按 Ctrl + V。" onChange={e => { setDraft(e.currentTarget.value); setError(""); }} />
      <div className="robot-desktop-actions">
        <input hidden ref={file} type="file" multiple disabled={busy} onChange={e => { accept([...(e.currentTarget.files ?? [])]); e.currentTarget.value = ""; }} />
        <button type="button" className="btn-ghost" disabled={busy} onClick={() => file.current?.click()}>添加文件</button>
        <button type="button" className="btn-ghost" title="文字和附件只保留在当前窗口，关闭窗口后清空" disabled={!canStore || !!saved} onClick={() => {
          if (!canStore || preparing.current || inFlight.current) return;
          setSaved({ text: draft, attachments: attach.take() }); setDraft(""); setError("");
        }}>暂存草稿</button>
        {!initialText && <button type="button" className="btn-ghost" disabled={!canSend || !state} onClick={preview}>交办任务</button>}
        <button type="button" className="btn-primary" disabled={!canSend} onClick={() => void send()}>{sending ? "正在发送…" : processing ? "正在准备素材…" : "发送到新聊天"}</button>
      </div>
      <small className="settings-hint">发送只打开新聊天。交办会先预览，确认后才开工。</small>
      {saved && <div className="robot-desktop-stash">
        <small>当前窗口暂存 · {saved.attachments.images.length} 张图 · {saved.attachments.files.length} 个文件 · 关闭后清空</small>
        <span>{saved.text.slice(0, 80)}</span>
        <button className="link-btn" type="button" disabled={busy || processing || !!draft || !attach.empty} onClick={() => {
          attach.restore(saved.attachments); setDraft(saved.text); setSaved(undefined); setError("");
        }}>恢复草稿</button>
        <button type="button" className="link-btn" disabled={busy} onClick={() => { attach.release(saved.attachments); setSaved(undefined); }}>移除暂存</button>
      </div>}
      {assignment && state && <QuickAssignment bot={bot} link={link} state={state} message={assignment} scope={"desktop:" + bot.id}
        onClose={() => setAssignment(undefined)} onDone={() => {
          setAssignment(undefined); setDraft(""); attach.reset(); attempt.current = null; setError("");
        }}/>}
      {assignment && !state && <button className="link-btn" type="button" onClick={() => setAssignment(undefined)}>返回编辑</button>}
      {attach.notice && <div role="status">{attach.notice}</div>}
      {(blocked || error || text.length > 20000) && <div role="alert" className="form-error">{blocked || error || "消息连同路径不能超过 20,000 字。"}</div>}
      {chat && <section className="robot-desktop-answer" aria-label="上次提问">
        <div><strong>{desktop ? SESSION_LOOK[chat.status].label : "已发送"}</strong>
          <button type="button" className="btn-ghost small" onClick={() => void window.amo?.openInWorkbench?.({ taskId: chat.taskId ?? undefined, sessionId: chat.id })}>打开聊天</button>
        </div>
        {reply && <p>{reply}</p>}
      </section>}
    </div>
  </div>;
}
