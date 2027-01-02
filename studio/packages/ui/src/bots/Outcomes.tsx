import { VisualReview } from "../gitreview/VisualReview.js";
import { History } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { OutcomeGroup, OutcomePlan, OutcomePreview, OutcomeReceipt, OutcomeSource, OutcomeVersion, OutcomeView, StudioBot, Task } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { attachmentUrl, uploadAttachment } from "../lib/attachments.js";
import { Modal } from "../lib/Modal.js";
import { frameDoc } from "../viewer/passages.js";
import { noLocalOutcomeDraft } from "../task/sessionDraft.js";
import "./outcomes.css";
import "./lead-appointment.css";
import { BotAvatar } from "./BotAvatar.js";
import { KeepExperience } from "./Experiences.js";

type Viewer = { path: string; project: string; tasks: Task[]; taskId?: string; sessionId?: string; text?: string };
type Props = { link: HostLink; workspaceId?: string; taskId?: string; botId?: string; resultId?: string; viewer?: Viewer };
type Shot = { image: string; view: OutcomeView };
type Entry = { group: OutcomeGroup; preview: OutcomePreview; shot?: Shot };
const time = (iso: string) => new Date(iso).toLocaleString();
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const bridge = () => window.amo as { captureOutcome?(rect: { x: number; y: number; width: number; height: number }): Promise<string> } | undefined;
const picture = (link: HostLink, id: string) => id.startsWith("data:image/") ? id : attachmentUrl(link, id);
const versionLabel = (v: OutcomeVersion) => v.selected ? "我选用的版本" : v.decision === "reject" ? "已否决" : v.decision ? "曾选用" : v.id ? "交付" : "当前文件";

async function capture(frame: HTMLIFrameElement | null): Promise<Shot> {
  const take = bridge()?.captureOutcome;
  if (!frame || !take) throw new Error("请在 Studio 查看器中打开 HTML 预览后选用。");
  const box = frame.getBoundingClientRect();
  if (box.top < -1 || box.left < -1 || box.bottom > innerHeight + 1 || box.right > innerWidth + 1) throw new Error("请让整个预览区域可见再保存。");
  const rect = { x: box.x, y: box.y, width: box.width, height: box.height };
  const outcomeView = crypto.randomUUID();
  const view = await new Promise<OutcomeView>(resolve => {
    const finish = (tab = "", scrollY = 0, resources: string[] = []) => {
      clearTimeout(timeout);
      window.removeEventListener("message", receive);
      resolve({ width: Math.round(rect.width), height: Math.round(rect.height), tab, scrollY, resources });
    };
    const receive = (e: MessageEvent) => {
      if (e.source !== frame.contentWindow || e.data?.outcomeView !== outcomeView) return;
      finish(typeof e.data.tab === "string" ? e.data.tab.slice(0, 100) : "", Number(e.data.scrollY) || 0,
        Array.isArray(e.data.resources) ? e.data.resources.filter((s: unknown) => typeof s === "string").slice(0, 30) : []);
    };
    const timeout = setTimeout(finish, 500);
    window.addEventListener("message", receive);
    frame.contentWindow?.postMessage({ amoPassage: { outcomeView } }, "*");
  });
  if (!frame.isConnected) throw new Error("页面已关闭，请重新打开。");
  return { image: await take(rect), view };
}

async function upload(link: HostLink, url: string, thumb: boolean) {
  const response = await fetch(url);
  if (!response.ok) throw new Error("无法读取快照。");
  let blob = await response.blob();
  if (thumb) {
    const image = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    const ratio = Math.min(1, 280 / image.width, 180 / image.height);
    canvas.width = Math.max(1, Math.round(image.width * ratio));
    canvas.height = Math.max(1, Math.round(image.height * ratio));
    canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
    image.close();
    blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(new Error("生成缩略图失败。")), "image/png"));
  }
  return (await uploadAttachment(link, blob, thumb ? "产出缩略图.png" : "选用画面.png")).id;
}

function ContinueWork({ link, entry, back }: { link: HostLink; entry: Entry; back(): void }) {
  const { group, preview } = entry;
  const [bots, setBots] = useState<StudioBot[]>([]);
  const [botId, setBot] = useState("");
  const [readOnly, setReadOnly] = useState(false);
  const [title, setTitle] = useState((group.title + " · 继续修改").slice(0, 100));
  const [text, setText] = useState("");
  const [plan, setPlan] = useState<OutcomePlan>();
  const [operationId, setOperation] = useState(() => crypto.randomUUID());
  const [receipt, setReceipt] = useState<OutcomeReceipt>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { void call(link, "GET /api/bots", {}).then(setBots).catch(e => setError(errorText(e))); }, [link]);
  const recipient = bots.find(b => b.id === botId);
  const avatar = recipient && <BotAvatar botId={null} name={recipient.name} avatar={recipient.avatar} size={18}/>;
  const data = { taskId: group.taskId, versionId: preview.version.id, botId: botId || undefined, ...(botId && { readOnly }), title, text, operationId };
  useEffect(() => {
    if (!receipt || !botId) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function check(attempt: number) {
      const board = await call(link, "GET /api/bots/:id/work", { id: botId });
      if (!active) return;
      const commission = board.cards.find(c => c.taskId === receipt?.taskId)?.commission;
      if (commission?.state === "delivered") setReceipt(old => old && { ...old, status: "已交办给" + bots.find(b => b.id === botId)?.name });
      else if (commission?.state === "failed") setReceipt(old => old && { ...old, status: "启动失败，请在机器人工作清单打开原卡重试。" });
      else if (attempt < 5) timer = setTimeout(() => void check(attempt + 1).catch(() => {}), 600);
    }
    void check(0).catch(() => {});
    return () => { active = false; clearTimeout(timer); };
  }, [receipt?.taskId, botId, bots, link]);
  async function submit() {
    setBusy(true); setError("");
    try {
      if (plan) setReceipt(await call(link, "POST /api/outcomes/continue", {}, { ...data, revision: plan.revision }));
      else setPlan(await call(link, "POST /api/outcomes/plan", {}, data));
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  return <div className="outcome-form">
    <strong>{group.project} · {group.title} / {group.path}</strong>
    {receipt ? <p role="status">{avatar} {receipt.status} · {receipt.taskId}</p> : plan ? <>
      <b>{avatar} {plan.target}</b><pre>{plan.text}</pre>
      <div className="outcome-images">{plan.attachments.map((image, i) => <img key={i} alt={"图 " + (i + 1)} src={attachmentUrl(link, image)}/>)}</div>
      <small>不携带 · {plan.excluded.join("、")}</small>
    </> : <>
      <label>接收方<select aria-label="接收方" disabled={busy} className="field lead-bot-select" value={botId} onChange={e => setBot(e.target.value)}>
        <button type="button">{avatar}<span className="lead-bot-name">{recipient ? "新任务 · " + recipient.name : "原会话"}</span></button>
        <option value="">原会话</option>{bots.filter(b => b.enabled).map(b => <option key={b.id} value={b.id} label={"新任务 · " + b.name}>
          <BotAvatar botId={null} name={b.name} avatar={b.avatar} size={18}/><span className="lead-bot-name">新任务 · {b.name}</span>
        </option>)}
      </select></label>
      {botId && <label>新任务标题<input disabled={busy} className="field" value={title} maxLength={100} onChange={e => setTitle(e.target.value)}/></label>}
      {botId && <label className="outcome-check"><input type="checkbox" disabled={busy} checked={readOnly} onChange={e => setReadOnly(e.target.checked)}/> 只在原目录查看，不改文件</label>}
      <label>本次补充<textarea className="field" rows={4} disabled={busy} value={text} onChange={e => setText(e.target.value)} maxLength={6000}/></label>
    </>}
    {error && <p role="alert" className="form-error">{error}</p>}
    <footer>
      <button type="button" className="btn-ghost small" disabled={busy} onClick={back}>{receipt ? "完成" : "取消"}</button>
      {plan && !receipt && <button type="button" className="btn-ghost small" disabled={busy} onClick={() => { setPlan(undefined); setError(""); setOperation(crypto.randomUUID()); }}>重新编辑</button>}
      {!receipt && <button type="button" className="btn-primary" disabled={busy || !text.trim()} onClick={() => void submit()}>{plan ? "确认发送" : "预览发送内容"}</button>}
    </footer>
  </div>;
}

function VersionList({ link, groups, inspect, resultId }: { link: HostLink; groups: OutcomeGroup[]; resultId?: string; inspect(g: OutcomeGroup, v?: OutcomeVersion): void }) {
  return <div className="outcome-list">
    {!groups.length && <p>还没有保存的产出。可在查看器里选择图片、Markdown 或 HTML，或在交付摘要中链接项目文件。</p>}
    {groups.map(group => {
      const latest = group.versions.find(v => !v.decision);
      const selected = group.versions.find(v => v.selected);
      const delivery = resultId && group.versions.find(v => !v.decision && v.resultId === resultId);
      return <article key={group.versions[0]?.id ?? group.taskId + group.path}>
        <header>{selected?.thumbnail && <img alt="已选版本" src={attachmentUrl(link, selected.thumbnail)}/>}
          <div><b>{group.title} · {group.path}</b><small>{group.project} · 任务 {group.taskId.slice(-8)}</small></div>
        </header>
        {delivery && <button type="button" className="link-btn" disabled={delivery.removed} onClick={() => inspect(group, delivery)}>本次交付 · {time(delivery.at)}{delivery.removed && " · 已清理"}</button>}
        <div className="outcome-tabs">
          <button type="button" disabled={!group.currentAt} onClick={() => inspect(group)}>当前文件<small>{group.currentAt ? time(group.currentAt) : "已移动或不可读"}</small></button>
          <button type="button" disabled={!latest || latest.removed} onClick={() => inspect(group, latest)}>最新交付<small>{latest ? latest.removed ? "已清理" : time(latest.at) : "暂无文件交付"}</small></button>
          <button type="button" disabled={!selected} onClick={() => inspect(group, selected)}>我选用的版本<small>{selected ? time(selected.at) : "尚未选择"}</small></button>
        </div>
        {selected && <p>{[selected.view?.tab, selected.reason, selected.keep && "保持：" + selected.keep].filter(Boolean).join(" · ")}</p>}
        <details><summary>版本与决定 · {group.versions.length}</summary>
          {group.versions.map(v => <div key={v.id}><button type="button" className="link-btn" disabled={v.removed} onClick={() => inspect(group, v)}>
            {versionLabel(v)} · {time(v.at)} {v.removed && " · 已清理"}</button> {v.view?.tab} {v.reason} {v.keep}</div>)}
        </details>
      </article>;
    })}
  </div>;
}

export function Outcomes({ link, viewer, taskId, resultId, workspaceId, botId }: Props) {
  const [opened, setOpened] = useState(false);
  const [groups, setGroups] = useState<OutcomeGroup[]>([]);
  const [entry, setEntry] = useState<Entry>();
  const [reason, setReason] = useState("");
  const [keep, setKeep] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [continuing, setContinuing] = useState(false);
  const [confirm, setConfirm] = useState<{ action: "unselect" | "clean"; revision: string; message: string; blocked: boolean }>();
  const [saved, setSaved] = useState("");
  const frame = useRef<HTMLIFrameElement>(null);
  const shot = useRef<Shot | undefined>(undefined);
  const label = viewer || resultId ? "用这版" : "最近产出";
  const version = entry?.preview.version;
  const image = entry?.shot?.image ?? (entry?.preview.image && picture(link, entry.preview.image));
  const view = entry?.shot?.view ?? version?.view;
  const html = version?.kind === "html" && !image;
  function close() { shot.current = undefined; setOpened(false); setEntry(undefined); setGroups([]); setConfirm(undefined); setContinuing(false); setError(""); setSaved(""); }
  async function run(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError(""); setSaved("");
    try { await fn(); } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  async function inspect(group: OutcomeGroup, v?: OutcomeVersion, sessionId?: string) {
    const source: OutcomeSource = { taskId: group.taskId, path: group.path, versionId: v?.id, sessionId };
    const preview = await call(link, "POST /api/outcomes/preview", {}, source);
    if (viewer?.text !== undefined && !v && preview.text !== viewer.text) throw new Error("当前文件已改变，请刷新查看器并重新确认。");
    setEntry({ group, preview, shot: !v && viewer ? shot.current : undefined });
    setKeep(v?.keep ?? ""); setReason(v?.reason ?? ""); setConfirm(undefined);
  }
  async function list() {
    setEntry(undefined); setContinuing(false); setConfirm(undefined);
    const rows = await call(link, "POST /api/outcomes/list", {}, { workspaceId, taskId, botId, resultId });
    setGroups(rows);
    return rows;
  }
  async function fromViewer(id: string) {
    const task = viewer!.tasks.find(t => t.id === id);
    if (!task) throw new Error("请先选择来源任务。");
    await inspect({ taskId: id, workspaceId: task.workspaceId, title: task.title, project: viewer!.project, path: viewer!.path, versions: [] }, undefined, viewer!.sessionId);
  }
  async function open() {
    shot.current = undefined;
    if (viewer && /\.html?$/i.test(viewer.path)) {
      try { shot.current = await capture(document.querySelector<HTMLIFrameElement>(".vw-frame")); }
      catch (e) { setOpened(true); throw e; }
    }
    setOpened(true);
    if (viewer) {
      if (viewer.taskId) await fromViewer(viewer.taskId);
    } else {
      const rows = await list();
      if (resultId && rows.length === 1) {
        const v = rows[0]!.versions.find(v => v.resultId === resultId && !v.decision && !v.removed);
        if (v) await inspect(rows[0]!, v);
      }
    }
  }
  async function choose(decision: "use" | "reject") {
    if (!entry) return;
    const { source, revision } = entry.preview;
    const captured = entry.shot;
    const thumbnail = image ? await upload(link, image, true) : undefined;
    const captureId = captured ? await upload(link, captured.image, false) : undefined;
    const chosen = await call(link, "POST /api/outcomes/choose", {}, { source, revision, decision, reason, keep, view,
      capture: captureId, thumbnail });
    await inspect(entry.group, chosen);
    setSaved(decision === "use" ? "已选用，原任务的验收状态不变。" : "已记录否决理由。");
  }
  async function change(action: "unselect" | "clean", revision?: string) {
    const info = await call(link, "POST /api/outcomes/change", {}, { taskId: entry!.group.taskId, versionId: version!.id, action, revision,
      ...(action === "clean" ? { noLocalDraft: noLocalOutcomeDraft(version!.id, entry!.preview.image) } : {}) });
    if (!revision) setConfirm({ ...info, action });
    else {
      if (viewer && action === "unselect") await inspect(entry!.group, version);
      else await list();
      setSaved(action === "clean" ? "已清理快照，原文件保留。" : "已取消选用，历史决定保留。");
    }
  }
  if (viewer && !bridge()?.captureOutcome) return <small title="请从 Studio 会话打开文件后选用版本">选用需连接 Studio</small>;
  return <>
    <button type="button" className="btn-ghost small outcome-open" disabled={busy} onClick={() => void run(open)}>{workspaceId && !viewer && !resultId && !taskId && !botId && <History size={15} aria-hidden="true"/>}{label}</button>
    {resultId && taskId && <VisualReview link={link} taskId={taskId} resultId={resultId}/>}
    {opened && <Modal portal busy={busy || continuing} label={continuing ? "继续修改" : "产出与版本"} backdropClassName="outcomes-layer" className="outcomes-modal" onClose={close}>
      <header><strong>{continuing ? "继续修改" : entry ? "产出与版本" : viewer ? "选择来源任务" : "最近产出"}</strong>
        {!continuing && <button type="button" className="btn-ghost small" disabled={busy} onClick={close}>关闭</button>}</header>
      {error && <div className="form-error" role="alert">{error}</div>}
      {saved && <div role="status">{saved}</div>}
      {continuing && entry ? <ContinueWork link={link} entry={entry} back={() => setContinuing(false)} /> :
        entry && version ? <>
          <div className="outcome-meta"><b>{entry.group.title} · {entry.preview.source.path}</b>
            <small>{entry.group.project} · 任务 {entry.group.taskId.slice(-8)} · {versionLabel(version)} · {time(version.at)} · {version.resultId ? "交付 " + version.resultId.slice(-8) : "未关联交付"}</small>
          </div>
          <div className="outcome-body">
            {image && <img className="outcome-picture" src={image} alt="版本预览"/>}
            {view && <p>仅保留截图 · {view.tab || "未识别页签"} · {view.width} × {view.height} · 滚动 {view.scrollY}px · {view.resources.length} 项资源记录</p>}
            {html && <>
              <iframe ref={frame} sandbox="allow-scripts" title="交付 HTML" srcDoc={frameDoc('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; img-src data: blob:">' + entry.preview.text)}/>
              <button type="button" className="btn-ghost small" onClick={() => void run(async () => setEntry({ ...entry, shot: await capture(frame.current) }))}>锁定当前画面</button>
              <small>交付原文预览不加载外部资源。选择页签后锁定画面，仅保留截图。</small>
            </>}
            {version.kind === "markdown" && <pre>{entry.preview.text}</pre>}
            {version.kind === "markdown" && <small>保留此时的 Markdown 正文</small>}
            {version.kind === "image" && <small>保留原图与缩略图</small>}
            <div className="outcome-form">
              <label>选择或否决理由<input className="field" maxLength={1500} value={reason} disabled={busy || !!version.selected} onChange={e => setReason(e.target.value)} placeholder="选用时可不填"/></label>
              <label>保持不变<input className="field" maxLength={1500} value={keep} disabled={busy || !!version.selected} onChange={e => setKeep(e.target.value)} placeholder="例如，保留底部的高度"/></label>
            </div>
          </div>
          {confirm ? <div className="outcome-confirm">
            <p>{confirm.message}</p>
            {version.references.map(ref => <div key={ref}>引用任务 · {ref}</div>)}
            <footer><button type="button" className="btn-ghost small" onClick={() => setConfirm(undefined)}>取消</button>
              {!confirm.blocked && <button type="button" className="btn-primary" disabled={busy} onClick={() => void run(() => change(confirm.action, confirm.revision))}>确认{confirm.action === "clean" ? "清理" : "取消选用"}</button>}</footer>
          </div> : <footer>
            {!viewer && <button type="button" className="btn-ghost small" onClick={() => void run(async () => { await list(); })}>返回列表</button>}
            {version.id && <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void run(() => change("clean"))}>清理快照</button>}
            {version.selected ? <>
              <KeepExperience link={link} source={{workspaceId:entry.group.workspaceId,taskId:entry.group.taskId,entryId:"snapshot/"+version.id}}/>
              <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void run(() => change("unselect"))}>取消选用</button>
              <button type="button" className="btn-primary" disabled={busy} onClick={() => setContinuing(true)}>继续修改</button>
            </> : <>
              <button type="button" className="btn-ghost small" disabled={busy || !!html || !reason.trim()} onClick={() => void run(() => choose("reject"))}>记录否决</button>
              <button type="button" className="btn-primary" disabled={busy || !!html} onClick={() => void run(() => choose("use"))}>确认用这版</button>
            </>}
          </footer>}
        </> : viewer ? <div className="outcome-form">
          {viewer.tasks.map(t => <button type="button" key={t.id} className="btn-ghost" onClick={() => void run(() => fromViewer(t.id))}>{t.title} · {t.id.slice(-8)}</button>)}
          {!viewer.tasks.length && <p>此项目暂无可关联的本地任务。</p>}
        </div> : <VersionList link={link} groups={groups} resultId={resultId} inspect={(g, v) => void run(() => inspect(g, v))}/>}
    </Modal>}
  </>;
}
