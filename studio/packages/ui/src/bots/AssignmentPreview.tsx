import { useEffect, useRef, useState } from "react";
import { botCanSeeProject, projectWorkspaces, topicWorkspaceIds, type BotAssignment, type BotAssignmentPreview, type BotWorkStartReceipt, type StateSnapshot, type StudioBot, type Task, type Topic, type Workspace } from "@amo-studio/protocol";
import { Modal } from "../lib/Modal.js";
import { attachmentUrl } from "../lib/attachments.js";
import { call, type HostLink } from "../host/client.js";
import { resourceMessage } from "../attach/inlineResources.js";
import type { useBotRecipients } from "../attach/useBotRecipients.js";
import { arrange, assignmentDraft, assignmentMessage, label, type AssignmentDraft } from "./assignmentMaterials.js";
import { BotAvatar } from "./BotAvatar.js";
import "./assignmentPreview.css";

type Recipient = { id: string; name: string; avatar?: string | null };
type AssignmentRecipient = Recipient & { message: ReturnType<typeof resourceMessage>; title?: string };
type Prepared = { project: string; rows: Row[]; readOnly: boolean; send(): Promise<void> };

export function useAssignmentPreview(scope: string | null, targets: ReturnType<typeof useBotRecipients>, text: string,
  images: Parameters<typeof resourceMessage>[1], expand: (s: string) => string, report?: (s: string) => void, destination?: unknown) {
  const [state, set] = useState<{ scope: string | null; recipients: AssignmentRecipient[]; source: string; prepared?: Prepared; key: string }>();
  const current = state?.scope === scope ? state : undefined;
  useEffect(() => { set(old => old?.scope === scope ? old : undefined); }, [scope]);
  const source = () => JSON.stringify([text, images.map(i => [i.key, i.id]), targets.recipients, targets.input.botMentions.map(b => [b.id, b.name]), destination]);
  const prepared = current?.prepared;
  const changed = !!prepared && current.source !== source();
  const close = () => set(undefined);
  function review() {
    if (current) set({ ...current, prepared: undefined });
  }
  function dispatch() {
    if (!prepared || changed) return;
    review();
    void prepared.send();
  }
  function open() {
    try {
      const recipients = targets.recipients.map(({ botId }) => {
        const bot = targets.input.botMentions.find(b => b.id === botId);
        if (!bot) throw new Error("提及的机器人已不可用，请重新选择。");
        const request = targets.requestText(text);
        if (!request) throw new Error("请填写给" + bot.name + "的要求。");
        const body = targets.recipients.length > 1 ? text.trim() : request;
        if (expand(body) !== body) throw new Error("交办中含其他提及，请移除项目、会话或指令标签后再交办。");
        const message = resourceMessage(body, images);
        assignmentDraft(message);
        return { id: botId, name: bot.name, avatar: bot.avatar, message };
      });
      set({ scope, recipients, source: source(), key: crypto.randomUUID() });
    } catch (err) { report?.(reason(err)); }
  }
  function duplicate(bot: Recipient, message: AssignmentRecipient["message"], title: string) {
    assignmentDraft(message);
    set({ scope, source: source(), key: crypto.randomUUID(), recipients: [{ id: bot.id, name: bot.name, avatar: bot.avatar, message, title }] });
  }
  const notice = (reopen = open) => prepared && <div className="assignment-ready" role="status">
    {changed ? "草稿或目标已变化，请重新核对交办。" : <>
      <b>待交办 · {prepared.project}{prepared.readOnly && " · 本次只读"}</b>
      {prepared.rows.map(row => <span key={row.id} title={row.title}><BotAvatar botId={row.id} name={row.name} avatar={row.avatar} size={20}/>{row.name} · {row.appendTo ? "追加" : "新建"}「{row.title}」</span>)}
      <small>发送将使用已核对的要求和材料</small>
    </>}
    {(!changed || !!targets.recipients.length) && <button type="button" className="link-btn" onClick={changed ? reopen : review}>重新预览</button>}
    <button type="button" className="link-btn" onClick={close}>取消交办</button>
  </div>;
  return { key: current?.key, recipients: current?.recipients, open, duplicate, close, dispatch, notice, changed, prepared: !!prepared,
    prepare: (next: Prepared) => { if (current) set({ ...current, prepared: next }); } };
}
type Props = {
  link: HostLink; tasks: readonly Task[]; topics: readonly Topic[]; workspaces: readonly Workspace[];
  scope: string; workspaceId?: string; topicId?: string; recipients: AssignmentRecipient[]; readOnly?: boolean; useWorktree?: boolean;
  onTask(id: string): void; onClose(): void; onDone(): void;
} & ({ prepared: boolean; onPrepare(next: Prepared): void; confirmHere?: false } | { confirmHere: true; prepared?: never; onPrepare?: never });

/** Desktop and material drafts have no chat send button. The same preview must still check for duplicates before dispatch. */
export function QuickAssignment({ bot, link, state, message, scope, onClose, onDone }: {
  bot: StudioBot; link: HostLink; state: StateSnapshot; message: AssignmentRecipient["message"]; scope: string; onClose(): void; onDone(): void;
}) {
  try { assignmentDraft(message); } catch (err) {
    return <Modal portal label="交办预览" className="assignment-preview" onClose={onClose}>
      <header><strong>交办预览</strong></header>
      <p role="alert" className="form-error">{reason(err)}</p>
      <button type="button" className="btn-ghost" onClick={onClose}>返回编辑</button>
    </Modal>;
  }
  const projects = state.workspaces.filter(w => botCanSeeProject(bot, w));
  const project = projects.find(w => w.id === bot.workspaceId) ?? (projects.length === 1 ? projects[0] : undefined);
  const topics = state.topics.filter(t => topicWorkspaceIds(t, state.tasks, state.workspaces).some(id => projects.some(p => p.id === id)));
  return <AssignmentPreview confirmHere scope={scope} link={link} workspaces={projects} tasks={state.tasks} topics={topics}
    workspaceId={project?.id} recipients={[{ id: bot.id, name: bot.name, avatar: bot.avatar, message }]}
    onTask={taskId => void window.amo?.openInWorkbench?.({ taskId })} onClose={onClose} onDone={onDone}/>;
}
type Check = { data?: BotAssignment; result?: BotAssignmentPreview; error?: string; key?: string };
type Row = Recipient & { title: string; draft: AssignmentDraft; selected: boolean; appendTo?: string; receipt?: BotWorkStartReceipt; failure?: string };
// Retain per-recipient edits when visiting the original card. Paths and instructions stay in this renderer.
const drafts = new Map<string, { source: string; rows: Row[]; topicId: string; workspaceId: string; readOnly: boolean }>();
const reason = (error: unknown) => error instanceof Error ? error.message : String(error);

function Materials({ draft, change, locked }: { draft: AssignmentDraft; change(next: AssignmentDraft): void; locked: boolean }) {
  const input = useRef<HTMLTextAreaElement>(null);
  const drag = useRef<number | undefined>(undefined);
  function insert(token: string) {
    const el = input.current!;
    const start = el.selectionStart;
    change({ ...draft, text: draft.text.slice(0, start) + token + draft.text.slice(el.selectionEnd) });
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(start + token.length, start + token.length); });
  }
  return <>
    <textarea className="field" ref={input} aria-label="交办要求" value={draft.text} readOnly={locked} rows={3} onChange={e => change({ ...draft, text: e.target.value })} />
    {!!draft.materials.length && <div className="assignment-materials">{draft.materials.map((m, i) => {
      const token = label(draft.materials, i);
      return <div key={m.key} draggable={!locked} onDragStart={() => { drag.current = i; }} onDragEnd={() => { drag.current = undefined; }}
        onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); if (!locked && drag.current !== undefined) change(arrange(draft, drag.current, i)); }}>
        <span title={m.name}>{token} {m.name}</span>
        <button type="button" disabled={locked} onClick={() => insert(token)}>插入引用</button>
        <button type="button" aria-label={"前移" + token} disabled={locked || !i} onClick={() => change(arrange(draft, i, i - 1))}>↑</button>
        <button type="button" aria-label={"后移" + token} disabled={locked || i === draft.materials.length - 1} onClick={() => change(arrange(draft, i, i + 1))}>↓</button>
        <button type="button" disabled={locked} onClick={() => change(arrange(draft, i))}>移除</button>
      </div>;
    })}</div>}
  </>;
}

function initialRows(recipients: AssignmentRecipient[]): Row[] {
  return recipients.map(({ id, name, avatar, message, title }) => {
    const draft = assignmentDraft(message);
    const prefix = draft.text.replace(/【(图|文件) \d+】/gu, "").trim().split(/\r?\n/)[0] || draft.materials[0]?.name || "新任务";
    const suffix = recipients.length > 1 ? " · " + name : "";
    return { id, name, avatar, draft, title: title ?? prefix.slice(0, Math.min(60, 100 - suffix.length)) + suffix, selected: true };
  });
}

export function AssignmentPreview(props: Props) {
  const { link, tasks, topics, workspaces, onTask } = props;
  const projects = projectWorkspaces(workspaces);
  const source = JSON.stringify([props.workspaceId, props.topicId, props.recipients, props.readOnly, props.useWorktree]);
  const saved = drafts.get(props.scope);
  const restore = saved?.source === source ? saved : undefined;
  const [topicId, setTopic] = useState(restore?.topicId ?? props.topicId ?? "");
  const [workspaceId, setProject] = useState(restore?.workspaceId ?? props.workspaceId ?? "");
  const [readOnly, setReadOnly] = useState(props.readOnly ?? restore?.readOnly ?? false);
  const [rows, setRows] = useState(() => restore?.rows ?? initialRows(props.recipients));
  const [checks, setChecks] = useState<Record<string, Check>>({});
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [refresh, setRefresh] = useState(0);
  const topic = topics.find(t => !t.archivedAt && t.id === topicId);
  const ids = topic ? topicWorkspaceIds(topic, tasks, workspaces) : [];
  const choices = projects.filter(p => !ids.length || ids.includes(p.id));
  const valid = (!topicId || !!topic) && choices.some(p => p.id === workspaceId);
  const locked = busy || rows.some(row => row.receipt);
  useEffect(() => {
    drafts.delete(props.scope);
    drafts.set(props.scope, { source, rows: rows.map(r => ({ ...r, appendTo: undefined, receipt: undefined })), workspaceId, topicId, readOnly });
    if (drafts.size > 12) drafts.delete(drafts.keys().next().value!);
  }, [props.scope, source, rows, workspaceId, topicId, readOnly]);
  function recheck() {
    setRows(old => old.map(r => ({ ...r, appendTo: undefined })));
    setChecks({});
    setRefresh(n => n + 1);
  }
  function update(id: string, patch: Partial<Row>) {
    setRows(prev => prev.map(r => r.id === id ? { ...r, ...patch } : r));
  }
  function edit(id: string, patch: Partial<Row>) {
    setChecks({}); setRefresh(n => n + 1);
    update(id, { ...patch, appendTo: undefined, failure: undefined });
  }
  const requests = JSON.stringify(rows.map(r => {
    try {
      const message = assignmentMessage(r.draft);
      if (!r.title.trim() || !message.text) throw new Error("请填写标题和交办要求。");
      return { id: r.id, data: { workspaceId, ...(topicId ? { topicId, linkedProject: !!ids.length } : {}), title: r.title.trim(), ...message, readOnly, useWorktree: props.useWorktree } };
    } catch (e) { return { id: r.id, error: reason(e) }; }
  }));
  useEffect(() => {
    if (!valid) { setChecks({}); return; }
    let active = true;
    const timer = setTimeout(async () => {
      const next: Record<string, Check> = {};
      for (const row of JSON.parse(requests) as { id: string; data?: Omit<BotAssignment, "operationId">; error?: string }[]) {
        if (!active) return;
        if (!row.data) { next[row.id] = { error: row.error }; continue; }
        try {
          const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([props.scope, row])));
          const key = "amo.dispatch." + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
          const data = { ...row.data, operationId: localStorage.getItem(key) || crypto.randomUUID() };
          const result = await call(link, "POST /api/bots/:id/work/preview", { id: row.id }, data);
          next[row.id] = { result, data, key };
        } catch (e) { next[row.id] = { error: reason(e) }; }
      }
      if (!active) return;
      setChecks(next);
      setRows(old => old.map(r => {
        const receipt = next[r.id]?.result?.receipt;
        return receipt ? { ...r, receipt, failure: undefined } : { ...r, appendTo: undefined };
      }));
    }, 180);
    return () => { active = false; clearTimeout(timer); };
  }, [link.url, link.token, props.scope, requests, valid, refresh]);

  const pending = rows.filter(r => r.selected && !r.receipt);
  // A freshly created session can precede its first message. Reuse the operation id to read its receipt, never resend it.
  const awaiting = JSON.stringify(rows.flatMap(r => r.receipt && (r.receipt.state === "started" || r.receipt.state === "unknown") && checks[r.id]?.data
    ? [{ id: r.id, taskId: r.receipt.taskId, data: checks[r.id]!.data! }] : []));
  useEffect(() => {
    if (busy || awaiting === "[]") return;
    const waiting: { id: string; taskId: string; data: BotAssignment }[] = JSON.parse(awaiting);
    const delays = [450, 1200, 3000, 6000];
    let active = true;
    let timer: number;
    function schedule() {
      const delay = delays.shift();
      if (!active || !delay) return;
      timer = window.setTimeout(async () => {
        for (const { id, taskId, data } of waiting) {
          if (!active) return;
          try {
            const { receipt } = await call(link, "POST /api/bots/:id/work/preview", { id }, data);
            if (!active || !receipt || receipt.taskId !== taskId) continue;
            setRows(old => old.map(row => row.id === id && row.receipt?.taskId === taskId ? { ...row, receipt } : row));
          } catch { /* The last receipt and manual recheck remain available offline. */ }
        }
        schedule();
      }, delay);
    }
    schedule();
    return () => { active = false; clearTimeout(timer); };
  }, [link.url, link.token, awaiting, busy]);
  function ready(row: Row) {
    const preview = checks[row.id]?.result;
    return !!preview && !preview.receipt && (!preview.candidates.length || preview.candidates.some(c => c.target && c.taskId === row.appendTo));
  }
  const canSend = valid && !!pending.length && pending.every(ready);
  async function send() {
    if (!canSend || sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      for (const row of pending) {
        const check = checks[row.id]!;
        try {
          localStorage.setItem(check.key!, check.data!.operationId);
          const receipt = await call(link, "POST /api/bots/:id/work/dispatch", { id: row.id },
            { ...check.data!, revision: check.result!.revision, appendTo: row.appendTo });
          update(row.id, { receipt, failure: undefined });
        } catch (e) { update(row.id, { failure: reason(e) }); }
      }
    } finally { sending.current = false; setBusy(false); }
  }
  async function retryStart(row: Row) {
    if (!row.receipt || sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      const result = await call(link, "POST /api/bots/:id/work/retry", { id: row.id }, { taskId: row.receipt.taskId });
      update(row.id, { receipt: { ...result, repeated: true }, failure: undefined });
    } catch (e) { update(row.id, { failure: reason(e) }); }
    finally { sending.current = false; setBusy(false); }
  }
  const unconfirmed = props.confirmHere && rows.some(row => row.receipt?.state && row.receipt.state !== "delivered");
  function done() {
    // Keep the draft and its idempotency key while the task exists but first-message delivery is uncertain.
    if (unconfirmed) return props.onClose();
    for (const row of rows) if (row.receipt && checks[row.id]?.key) localStorage.removeItem(checks[row.id]!.key!);
    drafts.delete(props.scope);
    props.onDone();
  }
  const count = rows.filter(r => r.receipt).length;
  if (props.prepared) return null;
  return <Modal portal label="交办预览" className="assignment-preview" backdropClassName="assignment-backdrop" busy={busy} onClose={props.confirmHere && count ? done : props.onClose}>
    <header><strong>{busy ? "正在交办" : count ? "交办结果" : "交办预览"}</strong><span>{props.confirmHere ?
      unconfirmed ? "已有关联任务，尚未确认送达。可在原任务核对，关闭后保留草稿。" : count ? "已送达，可打开原任务查看进度。" :
      !projects.length ? "没有可交办的项目，请先调整机器人的工作范围。" : "确认后由机器人负责并开工。同名任务可追加要求。" :
      "每位机器人独立建卡、提交产出，也可追加到已有任务。"}</span></header>
    <div className="assignment-destination">
      <label>专题<select className="field" disabled={locked} value={topicId} onChange={e => {
        const id = e.target.value, selected = topics.find(t => t.id === id);
        const allowed = selected ? topicWorkspaceIds(selected, tasks, workspaces) : [];
        const available = projects.filter(p => !allowed.length || allowed.includes(p.id));
        recheck(); setTopic(id);
        setProject(available.length === 1 ? available[0]!.id : available.some(p => p.id === workspaceId) ? workspaceId : "");
      }}><option value="">不关联专题</option>{topics.filter(t => !t.archivedAt).map(t => <option key={t.id} value={t.id}>{t.title}</option>)}</select></label>
      <label>执行项目<select className="field" disabled={locked} value={valid ? workspaceId : ""} onChange={e => { recheck(); setProject(e.target.value); }}>
        <option value="" disabled>请选择执行项目</option>{choices.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select></label>
    </div>
    <div className="bot-ticket-options">
      <label title="不勾选时沿用现有项目权限"><input type="checkbox" checked={readOnly} disabled={locked} onChange={e => { recheck(); setReadOnly(e.target.checked); }}/>本次只读</label>
      {props.useWorktree && <span>新任务使用独立工作树，追加时沿用原任务目录。</span>}
    </div>
    <div className="assignment-rows">{rows.map(row => {
      const check = checks[row.id];
      const candidates = check?.result?.candidates;
      const receipt = row.receipt;
      const images = row.draft.materials.filter(m => m.kind === "图");
      return <article key={row.id} aria-label={row.name}>
        <header><label>{!props.confirmHere && <input type="checkbox" checked={row.selected} disabled={busy || !!receipt} onChange={e => update(row.id, { selected: e.target.checked })}/>}<BotAvatar botId={row.id} name={row.name} avatar={row.avatar} size={28}/>{row.name}</label>
          <span>{receipt ? receipt.state === "unknown" ? "待核对送达" : receipt.state === "failed" ? "已建卡 · 启动失败" :
            receipt.state === "carded" ? "已建卡 · 未启动" : receipt.state === "started" ? "等待送达" : "已送达" :
            ready(row) ? (row.appendTo ? "追加到原卡" : "新建任务") + " · " + images.length + " 张图、" + (row.draft.materials.length - images.length) + " 份文件" : valid && !check ? "正在核对…" : "待核对"}</span>
        </header>
        {receipt ? <div>{row.title}　<button type="button" className="link-btn" disabled={busy} onClick={() => onTask(receipt.taskId)}>打开原任务</button>
          {(receipt.state === "failed" || receipt.state === "carded") && <button type="button" className="link-btn" disabled={busy} onClick={() => void retryStart(row)}>重试启动</button>}
          {receipt.status && <p>{receipt.status}</p>}
          {row.failure && <div role="alert" className="form-error">{row.failure}</div>}
        </div> : <>
          {check?.result?.channelNotice && <small>{check.result.channelNotice}</small>}
          <input aria-label="任务标题" maxLength={100} className="field" disabled={busy} value={row.title} onChange={e => edit(row.id, { title: e.target.value })}/>
          <Materials draft={row.draft} change={draft => edit(row.id, { draft })} locked={busy}/>
          {!!images.length && <div className="assignment-images">{images.map((m, i) => <img key={m.key} src={attachmentUrl(link, m.id)} alt={"图 " + (i + 1)} />)}</div>}
          {(check?.error || row.failure) && <div role="alert" className="form-error">{check?.error || row.failure}</div>}
          {!!candidates?.length && <div className="assignment-matches">
            <b>有同名任务</b>　打开原卡、追加要求，或修改标题另建。
            {candidates.map(c => {
              const owner = tasks.find(t => t.id === c.taskId)?.holderBot;
              return <div key={c.taskId}>
                {c.thumbnail && <img src={attachmentUrl(link, c.thumbnail)} alt="原任务图片"/>}
                <span>{[c.project, c.topic].filter(Boolean).join(" · ")} · {c.owner && <BotAvatar botId={owner?.id} name={c.owner} avatar={owner?.avatar} size={18}/>} {c.owner ?? "未指定负责人"} · {c.status} · {new Date(c.updatedAt).toLocaleString()}</span>
                <button type="button" className="link-btn" disabled={busy} onClick={() => onTask(c.taskId)}>打开已有任务</button>
                {c.target ? <label><input type="radio" disabled={busy} checked={row.appendTo === c.taskId} onChange={() => update(row.id, { appendTo: c.taskId })}/>追加到{c.target.label}</label> : <small>{c.reason}</small>}
              </div>;
            })}
          </div>}
        </>}
      </article>;
    })}</div>
    <footer>
      {(!props.confirmHere || !count) && <button type="button" className="btn-ghost small" disabled={busy} onClick={props.onClose}>返回编辑</button>}
      <button type="button" className="btn-ghost small" disabled={busy} onClick={recheck}>重新核对</button>
      {count > 0 && !pending.length ? <button type="button" className="btn-primary" disabled={busy} onClick={done}>{unconfirmed ? "保留草稿并关闭" : "完成交办"}</button> :
        props.confirmHere ? <button type="button" className="btn-primary" disabled={!canSend || busy} onClick={() => void send()}>
          {busy ? "交办中…" : pending[0]?.appendTo ? "确认追加" : "确认交办"}</button> :
        <button type="button" className="btn-primary" disabled={!canSend || busy}
          onClick={() => props.onPrepare({ project: choices.find(p => p.id === workspaceId)!.name, rows: pending, readOnly, send })}>
          {busy ? "交办中…" : count ? `回输入框重试剩余 ${pending.length} 位` : `回输入框发送（${pending.length} 位）`}</button>}
    </footer>
  </Modal>;
}
