import { useEffect, useRef, useState } from "react";
import { SEARCH_KINDS, type StateSnapshot, type StudioBot, type WorkHit, type WorkQuery } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { onHostEvent, onHostReconnect } from "../host/events.js";
import { attachmentUrl } from "../lib/attachments.js";
import { Modal } from "../lib/Modal.js";
import "./workSearch.css";

// 搜索类型也是 Host 的筛选值，旧版仍使用「成果」。
const kindLabel = (kind: WorkHit["kind"]) => kind === "成果" ? "产出" : kind;

export function WorkSearch({ link, state, bots, initial, close, jump }: { link: HostLink; state: StateSnapshot; bots: readonly StudioBot[]; initial: string; close(): void; jump(hit: WorkHit): void }) {
  const [q, set] = useState<WorkQuery>({ text: initial });
  const [open, select] = useState<string>();
  const [data, show] = useState<{ hits: WorkHit[]; total: number; source?: WorkHit; parent?: WorkHit }>();
  const [error, fail] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const scroll = useRef(0);
  const parentId = useRef<string | undefined>(undefined);
  const epoch = useRef(0);
  function change(patch: Partial<WorkQuery>) {
    scroll.current = 0; select(undefined); show(undefined); set({ ...q, offset: 0, ...patch });
  }
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function load() {
      const id = ++epoch.current;
      clearTimeout(timer); show(undefined); fail("");
      if (!q.text.trim()) return;
      timer = setTimeout(() => {
        call(link, "POST /api/work-search", {}, { ...q, open, parentId:parentId.current }).then(res => {
          if (id === epoch.current) show(res);
        }, e => { if (id === epoch.current) fail(String(e)); });
      }, 240);
    }
    load();
    const off = onHostEvent(e => { if (/^(workspace|topic|bots|bot-files|data|task|session|items|decision)\./.test(e.type)) load(); });
    const back = onHostReconnect(load);
    return () => { ++epoch.current; clearTimeout(timer); off(); back(); };
  }, [link, q, open]);
  useEffect(() => { if (list.current && data) list.current.scrollTop = scroll.current; }, [data]);
  async function parent(hit: WorkHit) {
    const id = ++epoch.current;
    try {
      const res = await call(link, "POST /api/work-search", {}, { ...q, open: open ?? hit.id, parentId:hit.taskId });
      if (epoch.current !== id) return;
      if (res.source?.taskId || res.source?.topicId) jump(res.source);
      else if (res.parent) jump(res.parent);
      else show(res);
    } catch (e) { show(undefined); fail(String(e)); }
  }
  const page = q.offset ?? 0;
  const source = data?.source;
  const target = source ?? data?.parent;
  const detail = source?.detail ?? "", keyword = q.text.trim();
  const start = detail.toLowerCase().indexOf(keyword.toLowerCase());
  const mark = useRef<HTMLElement>(null);
  useEffect(() => { if (source && !source.image) mark.current?.scrollIntoView({ block:"center" }); },[source]);
  return <Modal portal label="全局搜索" className="ws-dialog" backdropClassName="ws-layer" onClose={close}>
    <header><strong>全局搜索</strong><button type="button" className="btn-ghost" onClick={close}>关闭</button></header>
    <input className="field" type="search" autoFocus placeholder="搜索旧要求、文件、交付或经验" maxLength={200} value={q.text} onChange={e => change({ text: e.target.value })}/>
    <section>
      <select aria-label="搜索项目" className="field" onChange={e => change({ workspaceId: e.target.value })}><option value="">全部项目</option>
        {state.workspaces.filter(w => !w.archivedAt && w.builtin !== "common").map(w => <option key={w.id} value={w.id}>{w.name}</option>)}</select>
      <select aria-label="搜索机器人" className="field" onChange={e => change({ botId: e.target.value })}><option value="">全部机器人</option>
        {bots.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}</select>
      <select aria-label="搜索类型" className="field" onChange={e => change({ kind: e.target.value })}><option value="">全部类型</option>
        {SEARCH_KINDS.map(k => <option key={k} value={k}>{kindLabel(k)}</option>)}</select>
      <select aria-label="选用状态" className="field" onChange={e => change({ choice: e.target.value })}><option value="">全部选用状态</option>
        {["已选用","曾选用","未选用","已否决"].map(k => <option key={k}>{k}</option>)}</select>
      <input aria-label="起始日期" type="date" className="field" onChange={e => change({ since: e.target.value && new Date(e.target.value + "T00:00:00").toISOString() })}/>
      <input aria-label="结束日期" type="date" className="field" onChange={e => change({ until: e.target.value && new Date(e.target.value + "T23:59:59.999").toISOString() })}/>
    </section>
    {error ? <p role="alert">{error}<button className="btn-ghost" onClick={() => set({ ...q })}>重试</button></p> : !data ? <p>{q.text.trim() ? "正在核对可见内容…" : "输入关键词开始搜索"}</p> :
      open ? <><header><button className="btn-ghost" onClick={() => select(undefined)}>← 返回搜索结果</button>
        {target && (target.taskId || target.topicId) && <button className="btn-primary" onClick={() => void parent(target)}>{target.topicId ? "打开原专题" : "打开原任务"}</button>}</header>
        {source ? <article><b>{source.title}</b><small>{source.project} · {source.version} · {source.at ? new Date(source.at).toLocaleString() : "时间未记录"}</small>
          {source.image && <img src={attachmentUrl(link,source.image)} alt="产出快照"/>}<pre>{start < 0 ? detail : <>{detail.slice(0,start)}<mark ref={mark}>{detail.slice(start,start+keyword.length)}</mark>{detail.slice(start+keyword.length)}</>}</pre></article> : <p>原位置已失效或当前无权查看，请返回重新查找。</p>}</> :
      <><header><span>{data.total ? "找到 " + data.total + " 项" : "没有匹配项"}</span>
        {page > 0 && <button className="btn-ghost" onClick={() => change({offset: page-50})}>上一页</button>}
        {page + 50 < data.total && <button className="btn-ghost" onClick={() => change({offset: page+50})}>下一页</button>}</header>
        <div className="ws-list" ref={list}>{data.hits.map(h => <button key={h.id} onClick={() => { scroll.current = list.current?.scrollTop ?? 0; parentId.current = h.taskId; select(h.id); }}>
          <small>{kindLabel(h.kind)} · {h.project} · {h.version} · {h.at ? new Date(h.at).toLocaleString() : "时间未记录"}</small>
          <b>{h.title}</b><span>{h.snippet}</span></button>)}</div></>}
  </Modal>;
}
