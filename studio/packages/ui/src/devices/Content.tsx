import { memo, useState, type ReactNode } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Check, CheckCircle2, ChevronRight, Clipboard, Code2, FileText, GitBranch, Image as ImageIcon, LoaderCircle, OctagonAlert, Terminal, XCircle } from "lucide-react";
import type { DeviceDocument, DeviceMessage, DeviceRight, DeviceSession, QuestionAnswer, RemoteAction } from "@amo-studio/protocol";
import { requestId, when, type Bridge } from "./model.js";

const plugins=[remarkGfm];
const states:Record<string,string>={accepted:"已允许",declined:"已拒绝","resolved-elsewhere":"已在其他设备处理",answered:"已回答",cancelled:"已取消",dismissed:"已关闭",unsent:"未发出",held:"等待接收",waiting:"排队中",expired:"已过期",failed:"失败",completed:"完成",running:"执行中"};

export function Copy({value,bridge}:{value:string;bridge:Bridge}) {
  const [copied,done]=useState("");
  return <button className="rw-copy" aria-label="复制" onClick={()=>{
    const work=bridge.copy?bridge.copy(value):navigator.clipboard?.writeText(value);
    if(!work)return done("请长按复制");
    work.then(()=>done("已复制")).catch(()=>done("请长按复制")).finally(()=>setTimeout(()=>done(""),1800));
  }}>{copied==="已复制"?<Check size={15}/>:<Clipboard size={15}/>}{copied}</button>;
}

export const RichText=memo(function RichText({text,bridge,docs,open}:{text:string;bridge:Bridge;docs?:DeviceDocument[];open?:(index:number)=>void}) {
  return <div className="rw-rich">
    <Markdown remarkPlugins={plugins} skipHtml urlTransform={u=>u} components={{
      // No remote images, navigation, raw HTML or code is loaded into the privileged UI.
      a:({href,children})=>{
        const ref=docs?.find(d=>d.label===String(children)||href?.replace(/#.*$/,"").endsWith(d.name));
        return ref&&open?<button className="rw-inline" onClick={()=>open(ref.index)}>{children}</button>:
          /^https?:\/\//i.test(href||"")?<span className="rw-inline">{children}<Copy value={href!} bridge={bridge}/></span>:<span>{children}</span>;
      },
      img:({alt})=><span>{alt||"图片"}</span>,
      table:({children})=><div className="rw-table"><table>{children}</table></div>,
      pre:({node,children})=>{
        const token=node?.children[0];
        const raw=token?.type==="element"&&token.children[0]?.type==="text"?token.children[0].value:"";
        const lang=token?.type==="element"?String(token.properties.className||"").replace("language-",""):"";
        return <div className="rw-code"><div><Code2 size={15}/>{lang||"代码"}<Copy value={raw} bridge={bridge}/></div><pre>{children}</pre></div>;
      },
    }}>{text}</Markdown>
  </div>;
});

export function grouped(rows:DeviceMessage[],showTools:boolean){
  const groups:{id:string;items:DeviceMessage[];ops:boolean}[]=[];
  for(const r of rows){
    const ops=r.type==="operation";
    if(ops&&!showTools)continue;
    const last=groups.at(-1);
    if(ops&&last?.ops)last.items.push(r);
    else groups.push({id:r.id,ops,items:[r]});
  }
  return groups;
}
export function Operations({items,bridge,open}:{items:DeviceMessage[];bridge:Bridge;open:(item:DeviceMessage,index:number)=>void}){
  const failed=items.filter(m=>m.operation?.status==="failed"||m.operation?.status==="declined").length;
  const running=items.some(m=>m.operation?.status==="running");
  const files=new Set(items.flatMap(m=>m.operation?.files?.map(f=>f.path)||[])).size;
  return <details className="rw-ops" open={!!failed||undefined}>
    <summary>{running?<LoaderCircle size={17} className="rw-spin"/>:failed?<XCircle size={17} className="danger"/>:<Terminal size={16}/>}
      {items.length} 个操作{files>0?" · "+files+" 个文件":""}{failed?" · "+failed+" 个失败":""}<ChevronRight size={16}/></summary>
    {items.map(m=>{
      const op=m.operation;
      if(!op)return <p key={m.id}>{m.text}</p>;
      return <details key={m.id} className="rw-op" open={op.status==="failed"||undefined}>
        <summary>{op.status==="completed"?<CheckCircle2 size={16}/>:op.status==="running"?<LoaderCircle size={16}/>:<OctagonAlert className="danger" size={16}/>}
          <span className="rw-expand">{m.text}</span><small>{states[op.status]}</small></summary>
        <small>{op.name}{op.durationMs!=null?" · "+(op.durationMs/1000).toFixed(1)+" 秒":""}{op.exitCode!=null?" · 退出码 "+op.exitCode:""}</small>
        {op.input&&<><div className="rw-rowtitle">输入<Copy bridge={bridge} value={op.input}/></div><pre>{op.input}</pre></>}
        {op.output&&<><div className="rw-rowtitle">输出<Copy bridge={bridge} value={op.output}/></div><pre>{op.output}</pre></>}
        {op.files?.map((f,i)=><details key={i}><summary>{f.path} <span className="live">+{f.added}</span> <span className="danger">−{f.removed}</span></summary>
          {f.diff?<pre className="rw-diff">{f.diff.split("\n").map((line,n)=><span key={n} data-mark={line[0]}>{line+"\n"}</span>)}</pre>:<small>没有可用的文件差异</small>}</details>)}
        <Documents item={m} open={open}/>
      </details>;
    })}
  </details>;
}
function Documents({item,open}:{item:DeviceMessage;open:(item:DeviceMessage,index:number)=>void}) {
  return <>{item.documents?.map(ref=><button key={ref.index} className="rw-file" onClick={()=>open(item,ref.index)}><FileText size={17}/>{ref.name}</button>)}</>;
}

function Questions({msg,disabled,submit}:{msg:DeviceMessage;disabled:boolean;submit:(answers:QuestionAnswer[])=>void}) {
  const [rows,set] = useState<QuestionAnswer[]>(() => msg.questions!.map(q => ({id:q.id,selected:[]})));
  const edit = (i:number, change:Partial<QuestionAnswer>) => set(rows.map((a,j) => i===j ? {...a,...change} : a));
  return <div>{msg.questions!.map((q,i) => <fieldset key={q.id} disabled={disabled}>
    <legend>{q.question}</legend>
    {q.options.map(o => <label key={o.label} className="rw-option"><input type={q.multiSelect ? "checkbox" : "radio"} name={msg.id+q.id} checked={rows[i]!.selected.includes(o.label)} onChange={e => edit(i,{selected:!q.multiSelect ? [o.label] : e.target.checked ? [...rows[i]!.selected,o.label] : rows[i]!.selected.filter(v => v!==o.label),other:""})}/><span>{o.label}<small>{o.description}</small></span></label>)}
    {(q.other || !q.options.length) && <input aria-label="自定义回答" placeholder="输入回答" value={rows[i]!.other || ""} onChange={e => edit(i,{other:e.target.value,selected:[]})}/>}
  </fieldset>)}<button className="rw-primary" disabled={disabled || rows.some(r=> !r.selected.length && !r.other?.trim())} onClick={() => submit(rows)}>提交回答</button></div>;
}
export function Message({m,model,bridge,session,can,busy,act,open,image,child,target,desktopOnly}:{target?:string;desktopOnly?:boolean;m:DeviceMessage;model:string;bridge:Bridge;session:DeviceSession;can:(right:DeviceRight)=>boolean;busy:boolean;act:(action:RemoteAction)=>void;open:(item:DeviceMessage,index:number)=>void;image:(item:DeviceMessage,index:number)=>void;child:(id:string)=>void}) {
  const [extra,more]=useState(false),[feedback,edit]=useState("");
  const ref={sessionId:session.id,itemId:m.id};
  let content:ReactNode;
  if(m.type==="turn")return <div className="rw-note">输入 {m.usage?.input.toLocaleString()} · 输出 {m.usage?.output.toLocaleString()} tokens{m.usage?.duration?" · "+Math.round(m.usage.duration/1000)+" 秒":""}</div>;
  if(m.type==="subagent")return <button className="rw-line" onClick={()=>child(m.childId!)}><GitBranch size={16}/><span className="rw-expand">子会话 · {m.text}</span><ChevronRight size={16}/></button>;
  if(m.type==="notice"||m.type==="compaction"||m.type==="error")return <div className={m.type==="error"?"rw-alert":"rw-note"}>{m.text}</div>;
  if(m.type==="agent")content=<><RichText text={m.text} bridge={bridge} docs={m.documents} open={i=>open(m,i)}/>{m.streaming&&<span className="rw-writing">正在回复…</span>}</>;
  if(m.type==="user")content=<><div className="rw-bubble">{m.text}</div>{m.state&&<small>{states[m.state]||m.state}</small>}{Array.from({length:m.images||0},(_,i)=><button className="rw-file" key={i} onClick={()=>image(m,i)}><ImageIcon size={16}/>查看图片 {i+1}</button>)}</>;
  if(m.type==="approval"||m.plan)content=<>
    {m.plan?<RichText text={m.text} bridge={bridge}/>:<pre className={extra?"":"clamped"}>{m.text}</pre>}
    {!m.plan&&(m.text.length>66||m.text.split("\n").length>3)&&<button className="rw-link" onClick={()=>more(!extra)}>{extra?"收起":"查看完整操作"}</button>}
    {m.pending&&(desktopOnly&&!m.plan?<small>请在工作电脑上审批</small>:can("approve")?<>{m.plan&&<textarea aria-label="修改意见" placeholder="需要调整时填写修改意见" value={feedback} onChange={e=>edit(e.target.value)}/>}
      <div className="rw-actions">
        <button disabled={busy||!!m.plan&&!feedback.trim()} onClick={()=>act(m.plan?{...ref,op:"review",decision:"revise",feedback,requestId:requestId()}:{...ref,op:"approve",decision:"decline",requestId:requestId()})}>{m.plan?"要求修改":"拒绝"}</button>
        <button disabled={busy} className="rw-primary" onClick={()=>{if(confirm("确认允许"+(target?"「"+target+"」":"工作电脑")+"执行下列内容？\n"+m.text))act(m.plan?{...ref,op:"review",decision:"approve",requestId:requestId()}:{...ref,op:"approve",decision:"accept",requestId:requestId()});}}>{target?"允许在 "+target+" 执行":"允许执行"}</button>
      </div></>:<small>请在电脑上审批</small>)}
  </>;
  if(m.type==="question"&&!m.plan)content=m.pending&&m.questions?.length&&can("send")?
    desktopOnly?<><p>{m.text}</p><small>请在工作电脑上答复</small></>:<Questions msg={m} disabled={busy} submit={answers=>act({...ref,op:"answer",answers,requestId:requestId()})}/>:<p>{m.text}</p>;
  return <article data-kind={m.type} data-pending={m.pending}>
    <div className="rw-by"><b>{m.type==="user"?"你":m.type==="agent"?model:m.type==="approval"?"审批请求":m.plan?"审核计划":"模型提问"}</b><time>{when(m.time)}</time>
      {!m.pending&&m.state&&m.type!=="user"&&<small>{states[m.state]}</small>}
      {(m.type==="user"||m.type==="agent")&&<Copy value={m.text} bridge={bridge}/>}</div>
    {content}<Documents item={m} open={open}/>
  </article>;
}
