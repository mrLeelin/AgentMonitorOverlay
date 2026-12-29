import { ArrowUpRight, Check, ChevronDown, CornerUpLeft, CircleAlert, CircleCheck, CirclePause, CircleStop, Clock3, Hourglass, LoaderCircle } from "lucide-react";
import { collaborationLinks, collaborationStatus, isCollaborationOrigin, type StepTone } from "./collaborationStatus.js";
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { type ReleaseDelegationRoutes, type ReleaseProgress, type Session, type SessionItem } from "@amo-studio/protocol";
import { call } from "../host/client.js";
import { BotAvatar } from "./BotAvatar.js";
import { ActivityLine } from "./WorkActivity.js";
import type { LeadDirectory } from "./LeadAppointment.js";
import { pinScroll } from "../lib/scrollPin.js";
import { REVEAL_ITEM_EVENT } from "../chat/Transcript.js";
import "./release-plan.css";

type Command=ReleaseDelegationRoutes["POST /api/sessions/:id/release-plan"]["req"];
const labels:Record<string,string> = { waiting:"等待推送验收",uploading:"上传结果待核对",preview:"已核对公开测试版",promoting:"转正结果待核对",published:"已核对正式版" };

export function useChatCollaboration(directory:LeadDirectory|undefined,session:Session|undefined,items:readonly SessionItem[],scroller:RefObject<HTMLDivElement|null>,onError?:(message:string)=>void) {
  const [history,setHistory]=useState<{id:string;rows:ReleaseProgress[]}>();
  const [busy,setBusy]=useState(false);
  const version=useRef(0);
  const link=directory?.link, id=session?.id;
  const currentTask=session?.taskId ? directory?.tasks.find(t=>t.id===session.taskId) : undefined;
  const rows=history && history.id===id ? history.rows : [];
  const progress=rows.at(-1);
  const last=items.at(-1);
  const refresh=session?.status==="idle" || last?.type==="notice" || last?.type==="tool" && last.name.endsWith("bot_collaborate") && last.status==="completed" ? last?.id : undefined;
  const status=progress && collaborationStatus(progress);
  const active=progress && !progress.stopped && !status?.complete ? progress : undefined;
  const interval=active ? active.queued || !active.stages.length ? 700 : 2500 : 0;

  useEffect(()=>{
    if (!id || !link || busy) return;
    let disposed=false;
    const token=version.current;
    void call(link,"GET /api/sessions/:id/release-plans",{id}).then(rows=>{
      if (!disposed && token===version.current) setHistory({id,rows});
    }).catch(()=>{ /* Remote and archived sessions have no local plans. */ });
    return ()=>{disposed=true;};
  },[id,link,session?.status,refresh,busy]);

  // Only one unfinished operation is allowed per source task. Don't reread old evidence on every tick.
  const operation=active?.operation;
  useEffect(()=>{
    if (!id || !link || !operation || !interval || busy) return;
    let disposed=false;
    const token=version.current;
    const read=async()=>{
      try {
        const result=await call(link,"POST /api/sessions/:id/release-plan",{id},{action:"status",operation});
        if (result && !disposed && token===version.current)
          setHistory(prev=>prev?.id===id ? {id,rows:prev.rows.map(r=>r.operation===operation?result:r)} : prev);
      } catch { /* Keep the last snapshot while disconnected. */ }
      if (!disposed) timer=window.setTimeout(read,interval);
    };
    let timer=window.setTimeout(read,interval);
    return ()=>{disposed=true;window.clearTimeout(timer);};
  },[id,link,operation,interval,busy]);

  async function send(cmd:Command) {
    if (!link || !id || busy) return false;
    const token=++version.current;
    setBusy(true);
    try {
      const result=await call(link,"POST /api/sessions/:id/release-plan",{id},cmd);
      if (result && token===version.current) setHistory(prev=>({id,rows:[...(prev?.id===id?prev.rows:[]).filter(r=>r.operation!==result.operation),result]}));
      return true;
    } catch(e) {onError?.(e instanceof Error?e.message:String(e));return false;}
    finally {version.current++;setBusy(false);}
  }
  function command(text:string):Command|undefined {
    if (active && /^(停止|取消|恢复)协作[。！!]?$/.test(text)) return {action:text.startsWith("恢复")?"retry":"stop",operation:active.operation};
  }

  const cards=new Map<string,ReactNode>();
  const [target,setTarget]=useState<HTMLElement|null>(null);
  const [visible,setVisible]=useState(false);
  const [jump,setJump]=useState<string>();
  useLayoutEffect(()=>{
    const root=scroller.current;
    if (!root || !target || target.dataset.operation!==operation) { setVisible(false);return; }
    const observer=new IntersectionObserver(([entry])=>setVisible(!!entry?.isIntersecting),{root});
    observer.observe(target);
    return ()=>observer.disconnect();
  },[target,operation,scroller]);
  useLayoutEffect(()=>{
    const root=scroller.current;
    if (!jump || !root || jump!==operation || target?.dataset.operation!==jump) return;
    pinScroll(root,()=>target.getBoundingClientRect().top-root.getBoundingClientRect().top-16);
    target.focus({preventScroll:true});
    setJump(undefined);
  },[jump,operation,target,scroller]);
  const locate=()=>{
    if (!active || !directory) return;
    if (active.source!==id) return directory.onTask(active.original,active.source);
    if (!target && active.messageId) window.dispatchEvent(new CustomEvent(REVEAL_ITEM_EVENT,{detail:active.messageId}));
    setJump(active.operation);
  };
  if (session && directory) for (const row of rows) {
    if (!isCollaborationOrigin(row,session,currentTask) || row.source!==id || !row.messageId) continue;
    // Direct sends have a receipt instead of a model turn. Show the instruction without replaying it.
    cards.set(row.messageId,<Fragment key={row.operation}>
      {row.messageId.startsWith("i-collaborate-") && <div className="msg-user-row"><div className="msg-user">{row.request.request}</div></div>}
      <CollaborationProgress row={row} directory={directory} session={session}
        track={row===active?setTarget:undefined} busy={busy} act={action=>void send({action,operation:row.operation})}/>
    </Fragment>);
  }
  const jumpBar=active && status && !visible && <div className="chat-collaboration collaboration-jump" data-tone={status.tone}>
    <button type="button" className="collaboration-pill" onClick={locate}>
      <CornerUpLeft size={14} aria-hidden/>{status.shared?"定位协作":"定位任务"}<span>{status.label}</span>
      {status.steps.length>1 && <span>已验收 {status.count}/{status.steps.length}</span>}
    </button>
  </div>;
  return {send,command,busy,cards:session?cards:undefined,jumpBar};
}

const icons={queued:Clock3,waiting:Hourglass,running:LoaderCircle,review:CirclePause,done:CircleCheck,blocked:CircleAlert,stopped:CircleStop};
const publicationTone:Record<string,StepTone>={waiting:"waiting",uploading:"review",preview:"done",promoting:"review",published:"done"};

function CollaborationProgress({row,directory,busy,act,session,track}:{session:Session;row:ReleaseProgress;directory:LeadDirectory;busy:boolean;act:(action:"retry"|"stop")=>void;track:((node:HTMLElement|null)=>void)|undefined}) {
  const {bots,tasks,topics,onTask,onCanvas}=directory;
  const {request:r,stopped}=row;
  const panelId=useId();
  const {steps,current,count,complete,tone,label,error,canRetry,shared}=collaborationStatus(row);
  const subject=shared?"协作":"执行";
  const tally=steps.length>1 ? `已验收 ${count}/${steps.length}` : "";
  const {canvasTopicId,showManager}=collaborationLinks(row,session,tasks,topics);
  const [open,setOpen]=useState(!complete && !stopped);
  const [confirmStop,setConfirmStop]=useState(false);
  const [expanded,setExpanded]=useState(false);
  useEffect(()=>{if (complete || stopped) setOpen(false);},[complete,stopped]);
  const Icon=icons[tone];
  const retry=canRetry && <button type="button" disabled={busy} className="collaboration-retry" onClick={()=>act("retry")}>核对并恢复</button>;
  function member(role:typeof steps[number]["role"],size:number) {
    const bot=bots.find(b=>b.id===r.members[role]);
    const name=bot?.name??"成员不可用";
    return <span className="bot-identity" title={name}><BotAvatar botId={bot?.id} name={name} avatar={bot?.avatar} size={size}/><span>{name}</span></span>;
  }
  return <section ref={track} tabIndex={-1} className="chat-collaboration collaboration-card" aria-label={subject+"进度"} data-tone={tone} data-operation={row.operation}>
    <button type="button" className="collaboration-trigger" aria-expanded={open} aria-controls={panelId}
      aria-label={`${open?"收起":"展开"}${subject}详情 · ${label}${tally?" · "+tally:""}`} onClick={()=>{setOpen(!open);setConfirmStop(false);}}>
      <strong>{shared?"协作任务":"任务进度"}</strong>
      <span className="collaboration-state" role="status"><Icon size={14} aria-hidden/>{(tone!=="done" || !tally) && label}
        {tally && <span className="collaboration-count">{tally}</span>}
      </span>
      <span className="collaboration-toggle">{open?"收起":"详情"}<ChevronDown size={14} aria-hidden/></span>
    </button>
    {!open && stopped && error && <p className="collaboration-stop-note">{error}</p>}
    {open && <div id={panelId}>
      {tally && <div className="collaboration-meter">{steps.map(s=><span key={s.role} data-tone={s.tone}/>)}</div>}
      <div className="collaboration-body">
        {error && <p className="collaboration-reason" role={stopped?"status":"alert"}>{error}</p>}
        {steps.map(({role,stage,tone:state,label:status,detail},i)=>{
          const job=r.jobs?.[i];
          const title=job?.instruction??(role==="fix"?"修复与验证":role==="git"?r.push?"提交并推送同名分支":"仅本地提交":"发布与回读");
          const StateIcon=icons[state];
          const badge=<><StateIcon size={14} aria-hidden/>{status}</>;
          return <div key={role} className="collaboration-step" data-tone={state} aria-current={i===current?"step":undefined}>
            <div className="collaboration-line">
              <span className="collaboration-index" aria-hidden>{state==="done"?<Check size={14}/>:i+1}</span>
              {member(role,20)}
              {job && <small className="collaboration-access">{job.write?"可写项目":"只读"}</small>}
              {stage ? <button type="button" className="collaboration-badge" title={stage.status+" · 打开任务"} onClick={()=>onTask(stage.taskId,stage.sessionId)}>{badge}<ArrowUpRight size={12} aria-hidden/></button> :
                <span className="collaboration-badge">{badge}</span>}
            </div>
            {job ? <button type="button" className="collaboration-work" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}><span>{title}</span></button> :
              <div className="collaboration-work">{title}</div>}
            {detail && detail!==error && <p className="collaboration-reason">{detail}</p>}
            {state === "running" && !error && !stopped && stage?.live && <ActivityLine live={stage.live} clock/>}
            {stage?.evidence && <details><summary>验证证据</summary><pre>{stage.evidence}</pre></details>}
          </div>;
        })}
        {r.releases.map((release,i)=>{
          const proof=row.publications[i];
          return <p className="collaboration-publication" key={release.product}>{release.product==="studio"?"Studio":"Android"} {release.version} · {release.promote?"公开测试版并转正式":"仅公开测试版"}
            {proof && <><span data-tone={publicationTone[proof.status]}>{labels[proof.status]}</span>{proof.url && <a target="_blank" rel="noreferrer" href={proof.url}>查看发布</a>}</>}</p>;
        })}
      </div>
      <div className="collaboration-links">
        {!!r.jobs?.length && <button type="button" className="link-btn" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>{expanded?"收起指令":"展开指令"}</button>}
        {canvasTopicId && row.managerId && <button type="button" className="link-btn" onClick={()=>onCanvas(canvasTopicId,row.managerId!)}>打开画布</button>}
        {showManager && <button type="button" className="link-btn" onClick={()=>onTask(row.managerId!)}>查看主控</button>}
      </div>
      <footer>
        <details><summary>原要求与授权记录</summary>
          <p>{r.request}</p>
          {r.paths.length>0 && <><p>{row.repository || "本地"} / {row.branch} · {row.base.slice(0,10)}</p><p>修复范围 · {r.paths.join("、")}</p></>}
          {r.notes && <p>公开说明 · {r.notes}</p>}
          {row.authorizedAt && <p>安排时间 · {new Date(row.authorizedAt).toLocaleString()}</p>}
          {row.sha && <p>提交 · {row.sha}</p>}{row.pushed && <p>远端回读 · {row.pushed}</p>}
          <small>协作编号 · {row.operation}</small>
        </details>
        {!stopped && !complete && <div className="collaboration-actions">
          {confirmStop ? <>
            <span>停止后续工作？</span>
            <button type="button" className="link-btn" disabled={busy} onClick={()=>setConfirmStop(false)}>取消</button>
            <button type="button" className="link-btn" disabled={busy} onClick={()=>{setConfirmStop(false);act("stop");}}>确认停止</button>
          </> : <>{retry}<button type="button" disabled={busy} className="link-btn" onClick={()=>setConfirmStop(true)}>停止后续工作</button></>}
        </div>}
      </footer>
    </div>}
  </section>;
}
