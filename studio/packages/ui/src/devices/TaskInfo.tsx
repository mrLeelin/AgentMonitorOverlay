import { useState } from "react";
import { Archive, ArchiveRestore, ChevronRight, ClipboardCheck, ListChecks, Pencil } from "lucide-react";
import { boardLabels, type Card } from "./model.js";
import { Sheet } from "./controls.js";
import { Entry, has, useAction, useDetail, type Hub } from "./hub.js";

export function TaskInfo({card,hub}:{card:Card;hub:Hub}) {
  const [panel,toggle]=useState<"edit"|"results"|undefined>(hub.delivery?"results":undefined);
  const c=card.connection,t=card.task;
  const {run,busy,error}=useAction(hub);
  if(!t)return null;
  const local=hub.cards.filter(x=>x.connection.peer.id===c.peer.id);
  const parent=local.find(x=>x.task?.id===t.managerId&&!!t.managerId);
  const children=local.filter(x=>x.task?.managerId===t.id);
  const holder=t.holder&&local.find(x=>x.bot?.id===t.holder!.id);
  const topic=local.find(x=>x.kind==="topic"&&x.entityId===t.topicId);
  return <section className="hub-taskinfo">
    <div className="hub-tags">
      <span>{t.archived?"已归档":boardLabels[t.column]}</span>{t.lead&&<span>主控任务</span>}
      {topic&&<button onClick={()=>hub.open(topic)}>{topic.title}<ChevronRight size={14}/></button>}
      {holder&&<button onClick={()=>hub.open(holder)}>{holder.title}<ChevronRight size={14}/></button>}
    </div>
    {t.description&&<p className="hub-desc">{t.description}</p>}
    {parent&&<Entry hub={hub} row={parent} detail="上级任务"/>}
    {children.length>0&&<details><summary>下级任务 · {children.length}</summary>{children.map(x=><Entry hub={hub} row={x} key={x.key}/>)}</details>}
    {c.data?.directory?.personal&&<div className="hub-tags">
      {!t.archived&&has(c,"organize")&&<button onClick={()=>toggle("edit")}><Pencil size={15}/>编辑任务</button>}
      {!t.archived&&<button onClick={()=>toggle("results")}><ClipboardCheck size={16}/>交付与决策</button>}
      {has(c,"organize")&&has(c,"details")&&<button disabled={busy} onClick={()=>{
        if(confirm((t.archived?"恢复":"归档")+"任务「"+t.title+"」和相关会话？"))void run(c,{type:"archiveTask",id:t.id,archived:!t.archived},()=>{if(!t.archived)hub.back();});
      }}>{t.archived?<ArchiveRestore size={16}/>:<Archive size={16}/>}{t.archived?"恢复任务":"归档任务"}</button>}
    </div>}
    {error&&<p className="rw-alert">{error}</p>}
    {panel==="edit"&&<Edit card={card} hub={hub} close={()=>toggle(undefined)}/>}
    {panel==="results"&&<Delivery card={card} hub={hub} close={()=>toggle(undefined)}/>}
  </section>;
}

function Edit({card,hub,close}:{card:Card;hub:Hub;close:()=>void}){
  const [t]=useState(card.task!);
  const [title,rename]=useState(t.title),[description,describe]=useState(t.description||""),[changed,setChanged]=useState(false);
  const [status,move]=useState(t.column),[topic,choose]=useState(t.topicId||"");
  const c=card.connection;
  const {run,busy,error}=useAction(hub);
  return <Sheet title="编辑任务" close={close}><div className="rw-form">
    <label>任务名称<input maxLength={100} value={title} onChange={e=>rename(e.target.value)}/></label>
    <label>看板状态<select value={status} onChange={e=>move(e.target.value as typeof status)}>{Object.entries(boardLabels).map(([id,label])=><option key={id} value={id}>{label}</option>)}</select></label>
    <label>所属专题<select value={topic} onChange={e=>choose(e.target.value)}><option value="">无专题</option>{c.data?.catalog?.topics.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
    {(t.description?.length||0)>=600?<small>此任务的说明较长，请在电脑编辑说明。</small>:<label>任务说明<textarea rows={4} maxLength={2000} value={description} onChange={e=>{describe(e.target.value);setChanged(true);}}/></label>}
    {error&&<p className="rw-alert">{error}</p>}
    <button className="rw-primary" disabled={!title.trim()||busy} onClick={()=>void run(c,{type:"editTask",id:t.id,updatedAt:t.updatedAt,title,column:status,topicId:topic||null,description:changed?description:undefined},close)}>保存任务</button>
  </div></Sheet>;
}

function Delivery({card,hub,close}:{card:Card;hub:Hub;close:()=>void}){
  const c=card.connection;
  const {value,error:failure,reload}=useDetail(hub,c,"workflow",card.entityId);
  const {run,busy,error}=useAction(hub);
  const [draft,edit]=useState<Record<string,string>>({});
  const rows=value?.workflow;
  const completed=(id:string)=>()=>{
    if(hub.batch?.current.item===id)hub.batch.next();else reload();
  };
  const field=(id:string,placeholder:string)=><textarea rows={2} aria-label={placeholder} maxLength={4000} placeholder={placeholder} value={draft[id]||""} onChange={e=>edit({...draft,[id]:e.target.value})}/>;
  return <Sheet title="交付与决策" close={close}>
    {hub.batch&&<div className="pf-queue">剩余 {hub.batch.count} 项<button onClick={hub.batch.next}>跳过</button><button onClick={hub.batch.exit}>退出</button></div>}
    {hub.batch&&rows&&!rows.results.some(r=>r.id===hub.delivery)&&!rows.decisions.some(d=>d.id===hub.delivery)&&<p>该事项已变化，请跳过并刷新。</p>}
    {(error||failure||c.error)&&<p className="rw-alert">{error||failure||c.error}</p>}
    {rows&&!rows.results.length&&!rows.decisions.length&&<p className="rw-hint">暂无交付结果或等待你处理的决策。</p>}
    {rows?.decisions.filter(q=>!hub.batch||q.id===hub.delivery).map(q=><section className="hub-item" key={q.id}><strong>{q.question}</strong><p>{q.detail}</p>
      {has(c,"reviewWork")&&has(c,"send")&&<>
        <div className="hub-tags">{q.options.map(v=><button key={v} onClick={()=>edit({...draft,[q.id]:v})}>{v}</button>)}</div>
        {field(q.id,"你的决定")}
        <button className="rw-primary" disabled={busy||!draft[q.id]?.trim()} onClick={()=>void run(c,{type:"decision",taskId:card.entityId,id:q.id,text:draft[q.id]!},completed(q.id))}>确认回答</button>
      </>}
    </section>)}
    {rows?.results.filter(r=>!hub.batch||r.id===hub.delivery).map(r=><section className="hub-item" key={r.id}>
      <strong>{r.state==="submitted"?"已提交":r.state==="accepted"?"已验收":r.state==="delivered"?r.recognizedAt?"已认可":"已交付":r.state==="manual"?"手动完成":r.state==="returned"?r.chatRevision?"已提出修改":"已退回":"历史记录"}</strong>
      <p>{r.summary}</p><h3>验证记录</h3><p>{r.verification}</p>{r.review&&<p>{r.review}</p>}
      {r.reviewable&&has(c,"reviewWork")&&<>
        {field(r.id,"验收结论或退回原因")}
        <div className="hub-tags">{[false,true].map(accept=><button key={String(accept)} disabled={busy||!draft[r.id]?.trim()} onClick={()=>{
          if(confirm(accept?"确认验收此交付？":"确认退回此交付？"))void run(c,{type:"reviewDelivery",taskId:card.entityId,id:r.id,accept,text:draft[r.id]!},completed(r.id));
        }}>{accept?"确认验收":"退回"}</button>)}</div>
      </>}
    </section>)}
  </Sheet>;
}
