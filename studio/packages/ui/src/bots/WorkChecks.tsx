import { useEffect, useState } from "react";
import { CHECK_MODES, CHECK_TRIGGERS, type CheckBoard, type CheckChange, type CheckMode, type CheckScope, type CheckTrigger, type WorkCheck } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { Modal } from "../lib/Modal.js";
import { attachable, attachmentUrl, uploadAttachment } from "../lib/attachments.js";
import "./workChecks.css";
import { BotAvatar } from "./BotAvatar.js";

type Props = CheckScope & { link: HostLink; bot: string; avatar?: string | null; title?: string; project?: string; onOpen(id: string): void };
type Command<T> = T extends CheckChange ? Omit<T, keyof CheckScope | "revision"> : never;
type Change = (command: Command<CheckChange>) => Promise<void>;
const label = (e: unknown) => e instanceof Error ? e.message : String(e);
const modes = Object.keys(CHECK_MODES) as CheckMode[];
const triggers = Object.keys(CHECK_TRIGGERS) as CheckTrigger[];
const help = {
  remind: "只提示发生了什么，不启动模型。",
  analyze: "按本机交付、操作与补丁记录分析，不启动模型。",
  propose: "先列出检查依据与方案，等你确认后再开独立任务。",
  execute: "符合条件时，按下方授权内容开独立任务。沿用此机器人的执行权限，同一事项只开一次。",
};

export function useCheckSummary(link: HostLink, botId: string, enabled: boolean) {
  const [summary, set, reload] = useLiveResource<CheckBoard | null>({
    initial: null, reset: true, reloadDelay: 250,
    load: enabled ? () => call(link, "POST /api/bot-checks/board", {}, { botId }) : null,
    onError: () => set(null),
    reloadOn: e => e.type === "bots.changed" || e.type === "data.purged" || e.type === "workspace.upserted" || e.type === "topic.upserted",
  }, [link.url, link.token, botId, enabled]);
  useEffect(() => {
    if (!enabled || !summary?.daily) return;
    const midnight = new Date();
    midnight.setHours(24, 0, 1, 0);
    const timer = setTimeout(reload, midnight.getTime() - Date.now());
    return () => clearTimeout(timer);
  }, [summary, reload, enabled]);
  return enabled ? summary : null;
}

const unique = (events: WorkCheck[]) => [...new Map(events.map(e => [e.key, e])).values()];

export function WorkChecks(props: Props) {
  const [open, show] = useState(false);
  return <>
    <button className="link-btn" type="button" onClick={() => show(true)}>{props.taskId ? "检查与授权" : "每日摘要"}</button>
    {open && <Panel {...props} close={() => show(false)}/>}
  </>;
}
function Panel({ link, botId, bot, avatar, taskId, title, project, onOpen, close }: Props & { close(): void }) {
  const [error, fail] = useState(""), [busy, lock] = useState(false);
  const [trigger, select] = useState<CheckTrigger>("delivery");
  const [mode, choose] = useState<CheckMode>("remind");
  const [instruction, write] = useState(""), [authorized, allow] = useState(false);
  const [readOnly, setReadOnly] = useState(true);
  const [date, setDate] = useState(new Date().toLocaleDateString());
  useEffect(() => {
    if (taskId) return;
    const timer = setInterval(() => setDate(new Date().toLocaleDateString()), 60000);
    return () => clearInterval(timer);
  }, [taskId]);
  const [board, set, reload] = useLiveResource<CheckBoard | null>({
    initial: null, reset: true, reloadDelay: 120,
    load: () => call(link, "POST /api/bot-checks/board", {}, { botId, taskId }),
    onError: e => { fail(label(e)); set(null); },
    reloadOn: e => e.type === "bots.changed" || e.type === "data.purged" || e.type === "workspace.upserted" || e.type === "task.upserted" && e.task.id === taskId,
  }, [link.url, link.token, botId, taskId, date]);
  const change: Change = async cmd => {
    if (!board || busy) return;
    fail(""); lock(true);
    try {
      set(await call(link, "POST /api/bot-checks/change", {}, { botId, taskId, revision: board.revision, ...cmd }));
      if (cmd.action === "rule") { allow(false); write(""); choose("remind"); setReadOnly(true); }
    } catch (e) { fail(label(e)); reload(); } finally { lock(false); }
  };
  const current = board?.rules.find(r => r.trigger === trigger && r.enabled);
  const actionMode=current?.mode??mode;
  const go = (id: string) => { close(); onOpen(id); };
  const open = board?.events.filter(e => !e.resolvedAt) ?? [];
  const past = board?.events.filter(e => e.resolvedAt && (taskId || new Date(e.resolvedAt).toLocaleDateString() === date)) ?? [];
  const render = (e: WorkCheck) => <CheckDetail key={e.id} event={e} link={link} busy={busy} change={change} go={go} summary={!taskId}/>;
  const recovered = past.filter(e => !open.some(row => row.key === e.key));
  const digest = (events: WorkCheck[]) => unique(events).map(e => <article key={e.key}>
    <div className="wc-rule"><b>{e.title}</b><button type="button" className="link-btn" onClick={() => go(e.taskId)}>打开原任务 ↗</button></div>
    <small>{e.project} · {e.owner && <><BotAvatar botId={e.ownerId} name={e.owner} size={15}/> {e.owner} · </>}{events.filter(row => row.key === e.key).map(row => CHECK_TRIGGERS[row.trigger]).join("、")}</small>
  </article>);
  return <Modal portal label={taskId ? "检查与授权" : "每日摘要"} className="wc-panel" busy={busy} onClose={close}>
    <header><div><strong>{taskId ? "检查与授权" : "每日摘要"}</strong><small><BotAvatar botId={botId} name={bot} avatar={avatar} size={16}/> {bot} · {taskId ? project + " / " + title : date}</small></div>
      <button type="button" className="btn-ghost small" disabled={busy} onClick={close}>关闭</button></header>
    {error && <div role="alert" className="form-error">{error}</div>}
    {board && <div className="wc-body">
      {taskId ? <section>
        {board.rules.filter(r => r.enabled).map(r => <div className="wc-rule" key={r.trigger}>
          <div><b>{CHECK_TRIGGERS[r.trigger]} · {CHECK_MODES[r.mode]}</b><small>{project} · 仅此任务{r.mode === "execute" &&
            (r.readOnly === false ? " · 独立工作树，沿用机器人权限" : " · 只读核对")}</small>{r.instruction && <p>{r.instruction}</p>}</div>
          <button type="button" className="link-btn" disabled={busy} onClick={() => void change({ action: "rule", rule: { ...r, enabled: false } })}>停止规则</button>
        </div>)}
        <div className="wc-row">
          <select className="field" aria-label="触发条件" value={trigger} onChange={e => { select(e.target.value as CheckTrigger); allow(false); write(""); setReadOnly(true); }}>
            {triggers.map(t => <option value={t} key={t}>{CHECK_TRIGGERS[t]}</option>)}</select>
          <select className="field" aria-label="允许动作" value={current?.mode ?? mode} disabled={!!current || busy} onChange={e => { choose(e.target.value as CheckMode); allow(false); setReadOnly(true); }}>
            {modes.map(m => <option value={m} key={m}>{CHECK_MODES[m]}</option>)}</select>
        </div>
        {trigger === "screen" ? <small>{current && !current.screenModel ? "旧规则只读本机记录。停止后重新启用，可让机器人核对截图。" :
          "由当前机器人的模型只读核对任务要求、本版交付及所附截图。判断不清时留给你核对。"}
          {current && !current.screenModel ? null : actionMode === "execute" || actionMode === "propose" ? help[actionMode] : "不会开新任务。"}</small> :
          <small>{help[current?.mode ?? mode]} {trigger === "parallel" && "读取当前工作树的 Git 差异，交负责人协调。"}</small>}
        {!current && mode === "execute" && <>
          <textarea className="field" aria-label="授权工作内容" placeholder="明确写下允许执行的工作与范围" value={instruction} maxLength={1200} onChange={e => { write(e.target.value); allow(false); }}/>
          <label><input type="checkbox" checked={!readOnly} disabled={busy} onChange={e => { setReadOnly(!e.target.checked); allow(false); }}/> 允许在独立工作树内按机器人权限修改文件，未勾选时只读核对</label>
          <label><input type="checkbox" checked={authorized} onChange={e => allow(e.target.checked)}/> 授权 <BotAvatar botId={botId} name={bot} avatar={avatar} size={16}/> {bot} 在{project}执行上述工作，包含当前未处理事项</label>
        </>}
        <button type="button" className="btn-primary small" disabled={busy || !!current || mode === "execute" && (!instruction.trim() || !authorized)}
          onClick={() => void change({ action: "rule", rule: { trigger, mode, enabled: true, instruction, readOnly, ...(trigger==="screen" && {screenModel:true}) }, authorize: authorized })}>{current ? "已启用，先停止可换规则" : "启用规则"}</button>
      </section> : <label><input type="checkbox" checked={board.daily} disabled={busy} onChange={e => void change({ action: "daily", enabled: e.target.checked })}/> 每日汇总仍需处理和今天已恢复的检查，关闭不影响规则</label>}
      {(!!taskId || board.daily) && <>
        <h4>仍需处理 · {new Set(open.map(e => e.key)).size}</h4>
        {!open.length && <small>暂时没有待处理检查。</small>}
        {taskId ? open.map(render) : digest(open)}
        {taskId && past.length > 0 && <details><summary>历史检查 · 仅供对照 · {unique(past).length}</summary>{past.map(render)}</details>}
        {!taskId && <><h4>今日已恢复或结束 · {unique(recovered).length}</h4>{digest(recovered)}</>}
        <small>已读只关闭提醒，处理检查不会验收任务。</small>
      </>}
    </div>}
  </Modal>;
}

function CheckDetail({ event: e, link, busy, go, change, summary }: {
  event: WorkCheck; link: HostLink; busy: boolean; go(id: string): void; change: Change; summary: boolean;
}) {
  const [line, select] = useState<number>(), [reason, write] = useState(""), [error, fail] = useState("");
  const [uploading, upload] = useState(false);
  const canEdit = !summary && !e.resolvedAt;
  async function attach(file: File) {
    if (line === undefined) return;
    upload(true); fail("");
    try {
      if (!attachable(file)) throw new Error("请选择 20 MiB 以内的 PNG、JPEG、WebP 或 GIF。");
      const bitmap = await createImageBitmap(file);
      const description = bitmap.width + "×" + bitmap.height + " · " + file.name.slice(0, 240);
      bitmap.close();
      const image = await uploadAttachment(link, file, file.name);
      await change({ action: "supplement", eventId: e.id, line, image: image.id, description });
    } catch (err) { fail(label(err)); } finally { upload(false); }
  }
  return <article>
    <div className="wc-rule"><b>{CHECK_TRIGGERS[e.trigger]} · {summary ? e.title : CHECK_MODES[e.mode]}</b>
      <button type="button" className="link-btn" onClick={() => go(e.taskId)}>打开原任务 ↗</button></div>
    <small>{e.project} · {e.owner ? <><BotAvatar botId={e.ownerId} name={e.owner} size={16}/> {e.owner} 负责</> : "未指定负责机器人"}{e.resultId && " · 交付 " + e.resultId.slice(-8)} {e.at && " · " + new Date(e.at).toLocaleString()}</small>
    {e.mode !== "remind" && e.trigger === "delivery" && <small>按交付人填写的完成标准与证据归类，仍需人工核验。</small>}
    {(!summary && e.mode !== "remind" || e.trigger === "screen") && e.lines.map((l, n) => <div key={n} className="wc-line">
      <b data-status={l.state}>{l.state}</b><div><strong>{l.title}</strong><p>{l.detail}</p>
        {l.supplement && <p>{l.supplement.reason ? "未测原因 · " + l.supplement.reason : "补图待人工核对 · " + l.supplement.description}
          {l.supplement.image && <img src={attachmentUrl(link, l.supplement.image)} alt="补充截图"/>}</p>}
        {canEdit && e.trigger === "screen" && (line !== n ?
          <button type="button" className="link-btn" onClick={() => { select(n); write(""); }}>补图或说明未测原因</button> :
          <div><input aria-label="补充截图" disabled={busy || uploading} type="file" accept="image/png,image/jpeg,image/gif,image/webp" onChange={ev => {
            const f = ev.target.files?.[0]; if (f) void attach(f); ev.target.value = "";
          }}/>
            <input className="field" aria-label="未测原因" value={reason} onChange={ev => write(ev.target.value)} maxLength={500} placeholder="说明为什么尚未测试"/>
            <button type="button" className="link-btn" disabled={busy || uploading || !reason.trim()} onClick={() => void change({ action: "supplement", eventId: e.id, line: n, reason })}>记录原因</button>
            {error && <p role="alert">{error}</p>}</div>)}
      </div></div>)}
    {e.related?.filter(t => t.taskId !== e.taskId).map(t => <button type="button" key={t.taskId} className="link-btn" onClick={() => go(t.taskId)}>{t.title} ↗</button>)}
    {e.proposal && !summary && <p>{e.proposal}</p>}
    {e.dispatch && <small>{e.dispatch === "queued" ? "等待复核授权" : e.dispatch === "blocked" ? "未继续自动执行，请人工核对" : "已建立后续工作"}</small>}
    <div className="wc-row">
      {e.executionTaskId && <button type="button" className="link-btn" onClick={() => go(e.executionTaskId!)}>查看后续工作</button>}
      {canEdit && <>
        {!e.seen && <button type="button" className="link-btn" disabled={busy} onClick={() => void change({ action: "seen", eventId: e.id })}>提醒已读</button>}
        <button type="button" className="link-btn" disabled={busy} onClick={() => void change({ action: "resolve", eventId: e.id })}>检查已处理</button>
        {e.mode === "propose" && e.proposal && !e.dispatch && <button type="button" className="btn-primary small" disabled={busy} onClick={() => void change({ action: "confirm", eventId: e.id })}>确认并开独立任务</button>}
      </>}
    </div>
  </article>;
}
