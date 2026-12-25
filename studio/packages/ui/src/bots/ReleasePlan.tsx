import { ArrowUpRight, Check, ChevronUp, CircleAlert, CircleCheck, CirclePause, CircleStop, Clock3, Hourglass, LoaderCircle, X } from "lucide-react";
import { collaborationLinks, collaborationStatus, isCollaborationOrigin, type StepTone } from "./collaborationStatus.js";
import { useEffect, useId, useRef, useState } from "react";
import { type ReleaseDelegationRoutes, type ReleaseProgress, type Session } from "@amo-studio/protocol";
import { call } from "../host/client.js";
import { BotAvatar } from "./BotAvatar.js";
import type { LeadDirectory } from "./LeadAppointment.js";
import "./release-plan.css";

type Command=ReleaseDelegationRoutes["POST /api/sessions/:id/release-plan"]["req"];
const labels:Record<string,string> = { waiting:"等待推送验收",uploading:"上传结果待核对",preview:"已核对公开测试版",promoting:"转正结果待核对",published:"已核对正式版" };
export function useChatCollaboration(directory:LeadDirectory|undefined,session:Session|undefined,lastItem:string|undefined,onError?:(message:string)=>void) {
  const [row,setRow]=useState<ReleaseProgress|null>(null);
  const [busy,setBusy]=useState(false);
  const version=useRef(0);
  const link=directory?.link, id=session?.id;
  const [scope,setScope]=useState(id);
  const currentTask=session?.taskId ? directory?.tasks.find(t=>t.id===session.taskId) : undefined;
  const progress=scope===id && isCollaborationOrigin(row,session,currentTask)?row:null;
  const settledItem=session?.status==="idle"?lastItem:undefined;
  const polling=progress && !progress.stopped && (!progress.stages.length || progress.stages.some(s=>s.status!=="已验收"));
  const interval=polling ? progress.queued || !progress.stages.length ? 700 : 2500 : 0;
  useEffect(()=>{
    if (!id || !link || busy) return;
    let active=true;
    let timer:number|undefined;
    const read=async()=>{
      const token=version.current;
      try {
        const result=await call(link,"POST /api/sessions/:id/release-plan",{id},{action:"status"});
        if (active && token===version.current) { setRow(result);setScope(id); }
      } catch { /* A remote, archived or otherwise ineligible session has no local plan. */ }
      if (active && interval) timer=window.setTimeout(read,interval);
    };
    void read();
    return ()=>{ active=false;window.clearTimeout(timer); };
  },[id,link,session?.status,settledItem,interval,busy]);
  async function send(cmd:Command) {
    if (!link || !id || busy) return false;
    const token=++version.current;
    setBusy(true);
    try {
      const result=await call(link,"POST /api/sessions/:id/release-plan",{id},cmd);
      if (token===version.current) {setRow(result);setScope(id);}
      return true;
    } catch(e) {onError?.(e instanceof Error?e.message:String(e));return false;}
    finally {version.current++;setBusy(false);}
  }
  function command(text:string):Command|undefined {
    if (!progress) return;
    const {operation,stopped}=progress;
    if (!stopped && /^(停止|取消|恢复)协作[。！!]?$/.test(text)) return {action:text.startsWith("恢复")?"retry":"stop",operation};
  }
  return {send,command,busy,card:progress && directory && session && <CollaborationProgress key={progress.operation} row={progress} directory={directory} session={session}
    busy={busy} act={text=>{const cmd=command(text);if (cmd) void send(cmd);}}/>};
}

const icons={queued:Clock3,waiting:Hourglass,running:LoaderCircle,review:CirclePause,done:CircleCheck,blocked:CircleAlert,stopped:CircleStop};
const publicationTone:Record<string,StepTone>={waiting:"waiting",uploading:"review",preview:"done",promoting:"review",published:"done"};

function CollaborationProgress({row,directory,busy,act,session}:{session:Session;row:ReleaseProgress;directory:LeadDirectory;busy:boolean;act:(text:string)=>void}) {
  const {bots,tasks,topics,onTask,onCanvas}=directory;
  const {request:r,stopped}=row;
  const panelId=useId();
  const panel=useRef<HTMLDivElement>(null);
  const [open,setOpen]=useState(false);
  const [confirmStop,setConfirmStop]=useState(false);
  const [expanded,setExpanded]=useState(false);
  useEffect(()=>{
    if (!open || !panel.current) return;
    const drawer=panel.current;
    const rail=drawer.parentElement!;
    const transcript=rail.closest(".thread-col")?.querySelector(".thread-wrap");
    const resize=()=>{
      const top=transcript?.getBoundingClientRect().top ?? 0;
      drawer.style.setProperty("--collaboration-space",Math.max(160,rail.getBoundingClientRect().top-top-10)+"px");
    };
    const observer=new ResizeObserver(resize);
    if (transcript) observer.observe(transcript);
    if (rail.parentElement) observer.observe(rail.parentElement);
    resize();
    return ()=>observer.disconnect();
  },[open]);
  const {steps,current,count,complete,tone,label,error,canRetry}=collaborationStatus(row);
  const {canvasTopicId,showManager,showOriginal}=collaborationLinks(row,session,tasks,topics);
  const Icon=icons[tone];
  const first=Math.max(0,current);
  const active=steps[first], next=steps[first+1];
  const stepText=current>=0 && !row.queued ? `第 ${current+1} 步` : "";
  const meter=<span className="collaboration-meter" aria-hidden>{steps.map(s=><span key={s.role} data-tone={s.tone}/>)}</span>;
  const retry=canRetry && <button type="button" disabled={busy} className="collaboration-retry" onClick={()=>act("恢复协作")}>核对并恢复</button>;
  function member(role:typeof steps[number]["role"],size:number) {
    const bot=bots.find(b=>b.id===r.members[role]);
    const name=bot?.name??"成员不可用";
    return <span className="bot-identity" title={name}><BotAvatar botId={bot?.id} name={name} avatar={bot?.avatar} size={size}/><span>{name}</span></span>;
  }
  function navigate(taskId:string,sessionId?:string) {
    panel.current?.hidePopover();
    onTask(taskId,sessionId);
  }
  function openCanvas() {
    if (!canvasTopicId || !row.managerId) return;
    panel.current?.hidePopover();
    onCanvas(canvasTopicId,row.managerId);
  }
  return <section className="chat-collaboration" aria-label="协作进度" data-tone={tone}>
    <div className="collaboration-pill">
      <button type="button" className="collaboration-trigger" popoverTarget={panelId} aria-controls={panelId} aria-haspopup="dialog" aria-expanded={open}
        title={error || label} aria-label={`${open?"收起":"展开"}协作详情 · ${label} ${stepText} · 已验收 ${count}/${steps.length}`}>
        <span className="collaboration-state" role="status"><Icon size={14} aria-hidden/><strong>{label}</strong></span>
        {meter}
        <span className="collaboration-progress">{stepText && <span>{stepText} · </span>}<span className="collaboration-count"><span>已验收 </span>{count}/{steps.length}</span></span>
        {active && <span className="collaboration-relay">
          {member(active.role,18)}
          {next && !error && <span className="collaboration-next">{complete || stopped?"·":"→"}{member(next.role,16)}</span>}
          {steps.length>first+2 && !error && <small>+{steps.length-first-2}</small>}
        </span>}
        {error && <span className="collaboration-alert" role="alert">{error}</span>}
        <span className="collaboration-toggle"><span>{open?"收起":"详情"}</span><ChevronUp size={13} aria-hidden/></span>
      </button>
      {retry}
    </div>
    <div id={panelId} ref={panel} popover="auto" role="dialog" aria-label="协作详情" className="collaboration-drawer"
      onToggle={event=>{const shown=event.newState==="open";setOpen(shown);if(!shown)setConfirmStop(false);}}>
      <header>
        <div className="collaboration-headline">
          <Icon aria-hidden size={15}/>
          <strong>{label}</strong>
          <span>{stepText && stepText+" · "}已验收 {count}/{steps.length}</span>
        </div>
        {!!r.jobs?.length && <button type="button" className="link-btn" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>{expanded?"收起指令":"展开指令"}</button>}
        {canvasTopicId && row.managerId && <button type="button" className="link-btn" onClick={openCanvas}>打开画布</button>}
        {showManager && <button type="button" className="link-btn" onClick={()=>navigate(row.managerId!)}>查看主控</button>}
        {showOriginal && <button type="button" className="link-btn" onClick={()=>navigate(row.original,row.source)}>原任务</button>}
        <button type="button" className="link-btn" aria-label="关闭协作详情" onClick={()=>panel.current?.hidePopover()}><X size={14}/></button>
      </header>
      {meter}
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
              {stage ? <button type="button" className="collaboration-badge" title={stage.status+" · 打开任务"} onClick={()=>navigate(stage.taskId,stage.sessionId)}>{badge}<ArrowUpRight size={12} aria-hidden/></button> :
                <span className="collaboration-badge">{badge}</span>}
            </div>
            {job ? <button type="button" className="collaboration-work" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}><span>{title}</span></button> :
              <div className="collaboration-work">{title}</div>}
            {detail && detail!==error && <p className="collaboration-reason">{detail}</p>}
            {stage?.evidence && <details><summary>验证证据</summary><pre>{stage.evidence}</pre></details>}
          </div>;
        })}
        {r.releases.map((release,i)=>{
          const proof=row.publications[i];
          return <p className="collaboration-publication" key={release.product}>{release.product==="studio"?"Studio":"Android"} {release.version} · {release.promote?"公开测试版并转正式":"仅公开测试版"}
            {proof && <><span data-tone={publicationTone[proof.status]}>{labels[proof.status]}</span>{proof.url && <a target="_blank" rel="noreferrer" href={proof.url}>查看发布</a>}</>}</p>;
        })}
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
            <button type="button" className="link-btn" disabled={busy} onClick={()=>{setConfirmStop(false);act("停止协作");}}>确认停止</button>
          </> : <>{retry}<button type="button" disabled={busy} className="link-btn" onClick={()=>setConfirmStop(true)}>停止后续工作</button></>}
        </div>}
      </footer>
    </div>
  </section>;
}
