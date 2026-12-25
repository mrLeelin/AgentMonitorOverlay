import { useEffect, useState, type RefObject } from "react";
import type { NoteAnswer, NoteDraft, NoteReferences } from "@amo-studio/protocol";
import type { HostLink } from "../host/client.js";
import { attachmentUrl } from "../lib/attachments.js";
import { notesCall } from "../notes/api.js";
import { Modal } from "../lib/Modal.js";
import { BotAvatar } from "../bots/BotAvatar.js";
import "./noteWork.css";

const stateName: Record<string,string> = { started: "已启动", delivered: "已送达", unknown: "待查证", carded: "已建卡", failed: "启动失败，打开原卡恢复" };
export function NoteWork({ link, page, area, images }: { link: HostLink; page: number; area: RefObject<HTMLTextAreaElement | null>; images: string[] }) {
  const [state, set] = useState<NoteReferences>({ refs: [] });
  const [live, connect] = useState<NoteAnswer>();
  const [open, show] = useState(false);
  const [busy, block] = useState(false);
  const [error, fail] = useState("");
  const [summary, read] = useState("");
  const [preview, display] = useState<NoteAnswer>();
  const path = "/references?page=" + page;
  const work = (action: string, data = {}) => notesCall<NoteAnswer>(link, "POST", "/work", { action, ...data });
  const reload = () => notesCall<NoteReferences>(link, "GET", path).then(set);
  useEffect(() => { void reload().catch(e => fail(String(e))); }, [link, path]);
  async function run(action: () => Promise<void>) {
    if (busy) return;
    block(true); fail(""); read("");
    try { await action(); } catch (e) { fail(e instanceof Error ? e.message : String(e)); display(undefined); connect(undefined); }
    finally { block(false); }
  }
  async function refresh() {
    display(undefined); connect(undefined);
    await reload();
    connect(await work("targets"));
  }
  async function save(next: NoteReferences) {
    const current = await notesCall<NoteReferences>(link, "POST", path, next);
    set(current); display(undefined);
    return current;
  }
  const d = state.draft;
  const targets = live?.targets ?? [];
  const project = targets.find(p => p.workspaceId === d?.workspaceId && live?.scope === d?.scope);
  const task = project?.tasks.find(t => t.id === d?.taskId);
  const bot = project?.bots.find(b => b.id === d?.botId);
  const ordinary = d?.mode === "task";
  const face = (id: string, name: string) => <BotAvatar botId={id} name={name} avatar={live?.avatars?.[id]} size={22}
    onOpen={botId => void work("station", { botId, scope: live?.scope }).catch(e => fail(String(e)))} />;
  const selected = () => {
    const el = area.current;
    if (!el || !el.value.slice(el.selectionStart, el.selectionEnd).trim()) throw new Error("请先在便签选中要交办的文字。");
    return { text: el.value.slice(el.selectionStart, el.selectionEnd), start: el.selectionStart };
  };
  const draft = (mode: NoteDraft["mode"], ref?: NoteReferences["refs"][number]) => run(async () => {
    const target = targets.find(p => p.tasks.some(t => t.id === ref?.taskId));
    const value = { ...selected(), mode, images: [], operationId: crypto.randomUUID(), scope: live?.scope,
      taskId: ref?.taskId, workspaceId: target?.workspaceId, botId: target?.tasks.find(t => t.id === ref?.taskId)?.botId };
    await save({ ...state, draft: value });
  });
  const change = (patch: Partial<NoteDraft>) => run(async () => {
    if (d && !d.pending) await save({ ...state, draft: { ...d, plan: undefined, ...patch } });
  });
  function send(action: "check" | "confirm") {
    void run(async () => {
      if (!d || !d.scope) return;
      const current = action === "check" ? state : await save({ ...state, draft: { ...d, pending: true } });
      const { receipt } = await work(action, { draft: current.draft });
      if (!receipt) {
        await save({ ...current, draft: { ...d, pending: false, plan: undefined } });
        fail("尚未查到送达记录，未重发。请核对原卡后用原操作编号重新预览。");
        return;
      }
      const prior = current.refs.find(r => r.taskId === receipt.taskId && r.scope === d.scope);
      const ref = prior ? { ...prior, additions:[...prior.additions ?? [],{start:d.start,text:d.text}] } :
        { taskId:receipt.taskId, start:d.start, text:d.text, scope:d.scope };
      await save({ ...current, draft:undefined, refs:[...current.refs.filter(r => r !== prior),{ ...ref, state:receipt.state ?? "delivered" }] });
      connect(await work("targets"));
    });
  }
  return <>
    <button className="btn-ghost small" type="button" onMouseDown={e => e.preventDefault()} onClick={() => { show(true); void run(refresh); }}>
      {d ? "交办草稿" : state.refs.length ? "任务引用 " + state.refs.length : "交办"}</button>
    {open && <Modal label="便签交办" portal busy={busy} className="nw-dialog" backdropClassName="nw-layer" onClose={() => show(false)}>
      <header><b>便签 {page+1} · {busy ? "正在核对…" : live ? "Studio 已连接" : "离线草稿"}</b>
        <button disabled={busy} className="link-btn" onClick={() => void run(refresh)}>重新连接并核对</button>
        <button disabled={busy} className="btn-ghost" onClick={() => show(false)}>关闭</button></header>
      <fieldset disabled={busy}>
        {error && <p role="alert">{error}</p>}
        {!d ? <><p>仅使用已选文字和勾选的图片。</p>
          <div className="nw-modes">
            <button className="btn-ghost" onClick={() => void draft("new")}><b>交给机器人</b><small>独立建卡，机器人立即开工并提交产出</small></button>
            <button className="btn-ghost" onClick={() => void draft("task")}><b>新建普通任务</b><small>存入待办，稍后在 Studio 选择模型启动</small></button>
            <button className="btn-ghost" onClick={() => void draft("bind")}><b>绑定已有任务</b><small>只关联原卡，不发送选区</small></button>
          </div></> :
          <section><b>{d.mode === "bind" ? "绑定引用 · 不发送" : d.mode === "append" ? "追加要求" : ordinary ? "普通任务 · 存入待办" : "交给机器人"} · 选区快照</b>
            <pre>{d.text}</pre>
            {d.pending ? <><small>操作编号 {d.operationId}</small><button className="btn-primary" onClick={() => send("check")}>查证原操作 · 不重发</button></> :
              preview?.plan ? <>
                <div className="nw-preview">{bot && face(bot.id,bot.name)} {preview.receiver} · {project?.project} · {d.images.length} 张图
                  {d.images.map((id,i) => <img key={id} alt={"图 " + (i+1)} src={attachmentUrl(link,id)}/>)}
                  <div>{preview.plan.title}</div>
                </div>
                <button className="btn-primary" onClick={() => send("confirm")}>{ordinary ? "确认存入待办" : "确认发送选区"}</button>
                <button className="btn-ghost" onClick={() => display(undefined)}>返回编辑</button>
              </> : <>
              {d.mode !== "append" && <select className="field" aria-label="交办项目" value={project?.workspaceId ?? ""} onChange={e => change({ scope: live?.scope, workspaceId: e.target.value, botId: undefined, taskId: undefined })}>
                <option value="">选择目标项目</option>{targets.map(p => <option key={p.workspaceId} value={p.workspaceId}>{p.project}</option>)}</select>}
              {d.mode === "new" && project && <div className="nw-bots" role="group" aria-label="交办收件人">
                {!project.bots.length && <small>该项目没有可接收交办的机器人。</small>}
                {project.bots.map(b => <button type="button" className="btn-ghost" key={b.id} aria-label={b.name} aria-pressed={bot?.id === b.id}
                  onClick={() => change({ botId: b.id })}>{face(b.id,b.name)}{b.name}</button>)}
              </div>}
              {ordinary && live && !live.canFileTask && <p role="alert">当前 Studio 版本不支持从便签新建普通任务。</p>}
              {d.mode === "bind" ? <>
                <select className="field" aria-label="绑定任务" value={task?.id ?? ""} onChange={e => change({ taskId: e.target.value })}>
                  <option value="">选择原任务</option>{project?.tasks.map(t => <option key={t.id} value={t.id}>{t.title} · {t.status}</option>)}</select>
                {task?.botId && <p>{face(task.botId,task.owner)} {task.owner}</p>}
                <button disabled={!task} className="btn-primary" onClick={() => void run(async () => {
                  const now = await work("targets", { scope: d.scope });
                  if (!task || !now.targets?.find(p => p.workspaceId === project?.workspaceId)?.tasks.some(t => t.id === task.id && t.botId === task.botId && t.title === task.title)) throw new Error("任务已变化，请重新核对。");
                  await save({ ...state, draft: undefined, refs: [...state.refs.filter(r => r.taskId !== task.id), { text: d.text, start: d.start, taskId: task.id, scope: now.scope }] });
                })}>确认绑定</button></> : <>
                {d.mode === "append" && bot && <p>{face(bot.id,bot.name)} {bot.name} · {task?.title}</p>}
                {[...new Set([...images,...d.images])].map((id,i) => <label key={id}><input type="checkbox" checked={d.images.includes(id)} onChange={e => change({ images: e.target.checked ? [...d.images,id] : d.images.filter(x => x !== id) })}/>
                  <img alt="" src={attachmentUrl(link,id)}/>图 {i+1}</label>)}
                  <button className="btn-primary" disabled={ordinary ? !live?.canFileTask || !project : !bot} onClick={() => void run(async () => {
                    const answer = await work("preview", { draft: d });
                    await save({ ...state, draft: { ...d, plan: answer.plan } }); display(answer);
                  })}>{ordinary ? "预览普通任务" : "预览本次交办"}</button>
              </>}
              <button className="btn-ghost" onClick={() => void run(async () => { await save({ ...state, draft: undefined }); })}>放弃草稿</button>
            </>}
          </section>}
        {state.refs.map(r => {
          const t = live?.scope === r.scope ? targets.flatMap(p => p.tasks).find(t => t.id === r.taskId) : undefined;
          return <section key={r.taskId}><b>{t?.botId && face(t.botId,t.owner)} {t ? t.title + " · " + t.status + " · " + (t.botId ? t.owner : "普通任务") : "待核对任务"} {r.state && stateName[r.state]}</b>
            <details><summary>原选区 · 第 {r.start+1} 字</summary><pre>{r.text}</pre>
              {r.additions?.map((item,i) => <pre key={i}>追加 {i+1} · 第 {item.start+1} 字{"\n"}{item.text}</pre>)}</details>
            <button className="btn-ghost" disabled={!t} onClick={() => void run(async () => { await work("open", { taskId: r.taskId, scope: r.scope }); })}>打开任务</button>
            <button className="btn-ghost" disabled={!t} onClick={() => void run(async () => { read((await work("result", { taskId: r.taskId, scope: r.scope })).summary ?? ""); })}>打开产出</button>
            {t && t.botId && !d && <button className="btn-ghost" onClick={() => void draft("append",r)}>追加当前选区</button>}
            <button className="btn-ghost" onClick={() => void run(async () => { await save({ ...state, refs: state.refs.filter(x => x !== r) }); })}>解除绑定 · 保留任务</button>
          </section>;
        })}
        {summary && <pre>{summary}</pre>}
      </fieldset>
    </Modal>}
  </>;
}
