import { splitFileRefItems, type BotChatApproval, type BotHomeWorkPreview, type ModelProfile, type StudioBot } from "@amo-studio/protocol";
import { ChevronDown, ClipboardList, FilePenLine, FolderOpen, GitBranch, GitCommitHorizontal, Maximize2, Minimize2, Repeat2, RotateCcw, ShieldCheck, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { call, type HostLink } from "../host/client.js";
import { useDialogSize } from "../lib/dialogSize.js";
import { Modal } from "../lib/Modal.js";
import { useLiveResource } from "../host/live.js";
import { showToast } from "../lib/toast.js";
import { BotAvatar } from "./BotAvatar.js";
import { BotDialogResize } from "./BotDialogResize.js";
import { useModelSummary } from "./BotSettingsSections.js";
import { operationApproval } from "./operationApproval.js";
import "./HomeWorkComposer.css";

type Action = "execute" | "lead" | "append" | "reply";
type Attempt = BotChatApproval;
type Activity = "revoking" | "running" | "stopping" | "dispatching" | "location";

// Approval is a property of a delivered message. Switching editors can neither approve it
// nor erase it, and finishing an older operation must never consume the person's new draft.
export function useHomeWorkComposer({ link, bot, sessionId, disabled, profiles, focusDraft, onOriginal }: {
  link: HostLink; bot?: StudioBot; sessionId: string | null; disabled: boolean; profiles: readonly ModelProfile[];
  focusDraft(): void; onOriginal?(taskId: string): void;
}) {
  const id=bot?.id;
  const [pending,setPending,reload]=useLiveResource<BotChatApproval|null>({
    initial:null,reset:true,
    load:id && sessionId && !disabled ? ()=>call(link,"GET /api/bots/:id/home-work/pending",{id},undefined,{sessionId}) : null,
    reloadOn:(event):boolean=>{
      if (event.type==="bot-chat-approval.changed") return event.sessionId===sessionId;
      if (!pending) return false;
      if (event.type==="item.appended" || event.type==="item.updated")
        return event.item.sessionId===sessionId && (event.item.type==="user" || event.item.type==="turn");
      if (event.type==="session.upserted") return event.session.id===sessionId;
      if (event.type==="task.upserted") return !!pending.preview.candidates?.some(card=>card.taskId===event.task.id);
      return event.type==="bots.changed" || event.type==="settings.updated" || event.type==="workspace.upserted" || event.type==="workspace.removed";
    },
  },[link.url,link.token,id,sessionId,disabled]);
  const [activity,setActivity]=useState<Activity>();
  const [error,setError]=useState("");
  const locked=useRef(false);
  const attempt=pending?.request.sessionId===sessionId && !disabled ? pending : null;
  const current=useRef(attempt?.requestId);
  current.current=attempt?.requestId;
  useEffect(()=>{locked.current=false;setActivity(undefined);setError("");},[attempt?.requestId]);
  if (!attempt || !id || !bot) return {hint:null,dialog:null,busy:false};
  const {request,requestId,preview}=attempt;
  const stage=activity??(attempt.running?"running":undefined);
  const busy=!!stage;
  const operation=preview.inlineCommit?"commit":preview.inlineOperation;
  const same=()=>current.current===requestId;
  const close=()=>{
    if (!same()) return;
    setPending(null);
    requestAnimationFrame(()=>{if (!current.current && document.activeElement===document.body) focusDraft();});
  };
  const cancel=async(stop=false)=>{
    if (!same() || (stop ? stage!=="running" : locked.current)) return;
    setActivity(stop?"stopping":"revoking"); setError("");
    if (!stop) locked.current=true;
    try {
      await call(link,"POST /api/bots/:id/home-work/cancel",{id},{requestId});
      if (!stop) close();
      else if (same()) reload();
    } catch {
      if (same()) {
        setActivity(stop?"running":undefined);
        if (!stop) locked.current=false;
        setError(stop?"停止请求未确认，请重试或等待运行结果。":"未确认取消，请重试。");
      }
    }
  };
  const changeLocation=async(useWorktree:boolean)=>{
    if (!same() || locked.current || !preview.execution) return;
    locked.current=true;
    setActivity("location"); setError("");
    setPending({...attempt,preview:{...preview,revision:undefined,execution:{...preview.execution,useWorktree}}});
    try {
      const draft={...request,useWorktree};
      const plan=await call(link,"POST /api/bots/:id/home-work/preview",{id},draft);
      if (plan.kind!==preview.kind || plan.project?.id!==preview.project?.id || plan.execution?.useWorktree!==useWorktree || !plan.revision)
        throw Error("任务或工作目录已变化，请取消后再试。");
      if (same()) setPending({requestId,request:draft,preview:plan});
    } catch (err) {
      if (same()) {
        setPending(attempt);
        setError(err instanceof Error?err.message:String(err));
      }
    }
    finally { if (same()) {locked.current=false;setActivity(undefined);} }
  };
  const confirm=async(action:Action,taskId?:string)=>{
    if (!same() || !preview.revision || locked.current) return;
    locked.current=true;
    setActivity(operation==="run"?"running":"dispatching"); setError("");
    const reopenResultId=preview.candidates?.find(c=>c.taskId===taskId)?.reopenResultId;
    try {
      const receipt=await call(link,"POST /api/bots/:id/home-work/dispatch",{id},{
        ...request,revision:preview.revision,action,confirm:true,...(taskId && {taskId}),...(reopenResultId && {reopenResultId}),
      });
      close();
      if (receipt.status) showToast({text:receipt.status,error:receipt.state==="failed" || receipt.state==="unknown"});
    } catch (err) {
      if (!same()) return;
      setError(err instanceof Error?err.message:String(err));
      reload();
    } finally { if (same()) {locked.current=false;setActivity(undefined);} }
  };
  const hint=operation && <InlineApproval key={requestId} bot={bot} plan={preview} kind={operation}
    busy={busy} error={error} activity={stage} cancel={()=>void cancel()} stop={()=>void cancel(true)} approve={()=>void confirm("execute")}/>;
  const dialog=!operation && <HomeWorkDialog key={requestId} link={link} bot={bot} profile={profiles.find(p=>p.id===bot.profileId)}
    attempt={attempt} visibleText={splitFileRefItems(request.text).text} changeLocation={use=>void changeLocation(use)}
    busy={busy} error={error} activity={stage} onClose={()=>void cancel()} confirm={(action,taskId)=>void confirm(action,taskId)} onOriginal={onOriginal}/>;
  return {hint,dialog,busy};
}

function InlineApproval({bot,plan,kind,busy,error,activity,cancel,stop,approve}:{
  bot:StudioBot; plan:BotHomeWorkPreview; kind:keyof typeof operationApproval; busy:boolean; error:string;
  activity?:Activity; cancel():void; stop():void; approve():void;
}) {
  const first=useRef<HTMLButtonElement>(null);
  const consent=operationApproval[kind];
  const running=activity==="running" || activity==="stopping";
  const title=running?"项目脚本运行中":consent.title;
  useEffect(()=>{first.current?.focus({preventScroll:true});},[]);
  return <section className="bot-inline-approval" aria-label={title} data-testid="bot-inline-approval"
    onKeyDown={event=>{
      if(event.key==="Escape" && !busy) {event.preventDefault();event.stopPropagation();cancel();}
    }}>
    <header>
      {kind==="commit"?<GitCommitHorizontal aria-hidden="true" size={16}/>:<ShieldCheck aria-hidden="true" size={16}/>}
      <strong>{title}</strong>
      <span><BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={18}/>{bot.name}</span>
    </header>
    <div className="bot-inline-scope">
      <details><summary>{plan.project?.name}{plan.execution?.branch && <> · {plan.execution.branch}</>}</summary><code>{plan.execution?.path}</code></details>
      <pre aria-label={consent.context}>{plan.context}</pre>
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    <footer>
      {running ? <>
        <small role="status">{activity==="stopping"?"正在等待脚本退出…":"结束后会在聊天中显示结果。"}</small>
        <button className="btn-ghost small" type="button" disabled={activity==="stopping"} onClick={stop}>{activity==="stopping"?"正在停止…":"停止运行"}</button>
      </> : <>
        <small>{consent.scope}</small>
        <button type="button" ref={first} className="btn-ghost small" disabled={busy} onClick={cancel}>{activity==="revoking"?"正在取消…":"取消"}</button>
        <button type="button" className="btn-primary small" disabled={busy} onClick={approve}>{busy && activity!=="revoking"?consent.action+"中…":"仅本次"+consent.action}</button>
      </>}
    </footer>
  </section>;
}

function HomeWorkDialog({ link, bot, profile, attempt, visibleText, busy, activity, error, onClose, confirm, onOriginal, changeLocation }: {
  activity?: Activity;
  changeLocation(use: boolean): void;
  link: HostLink; bot: StudioBot; profile?: ModelProfile; attempt: Attempt; visibleText: string; busy: boolean; error: string;
  onClose(): void; confirm(action: Action, taskId?: string): void; onOriginal?(taskId: string): void;
}) {
  const heading = useId();
  const model = useModelSummary(link, bot, profile);
  const plan = attempt.preview;
  const [base, setBase] = useState<{ label: string; available: boolean }>();
  useEffect(() => {
    if (!plan.project || !plan.execution) return;
    let active = true;
    void call(link, "GET /api/workspaces/:id/git/status", { id: plan.project.id }).then(repo => {
      if (active) setBase({ available: !!(repo.repo && repo.head), label: repo.repo ? [repo.branch ?? "分离的 HEAD", repo.head?.slice(0, 10) ?? "暂无提交"].join(" · ") : "无可用 Git 基线" });
    }, () => { if (active) setBase({ label: "未能读取 Git 基线", available: false }); });
    return () => { active = false; };
  }, [link, plan.project?.id, !!plan.execution]);
  const title = plan.kind === "existing" ? (plan.candidates && plan.candidates.length > 1 ? "继续哪个任务？" : "核对原任务") :
    plan.kind === "project" ? "请确认项目" : "确认创建任务？";
  const size = useDialogSize("amo.botHomeWorkDialog.size.v1", 360, 280, true);
  const [full, setFull] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const expand = useRef<HTMLButtonElement>(null);
  // 等 Modal 记住打开前的焦点，再把回车留给安全的取消操作。
  useEffect(() => { cancel.current?.focus({ preventScroll: true }); }, []);
  const single = plan.candidates?.length===1 ? plan.candidates[0] : undefined;
  const [original, setOriginal] = useState(plan.appendTaskId ?? (single && !plan.duplicateTitle && !error ? single.taskId : ""));
  const [query, setQuery] = useState("");
  const choices = (plan.candidates ?? []).filter(row => [row.title, row.project, row.taskId].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  const groups = [...new Set(choices.map(row => row.workspaceId))];
  const card = plan.candidates?.find(row => row.taskId === original);
  return <Modal movable={!full} portal labelledBy={heading} busy={busy} onClose={onClose} backdropClassName="bot-home-work-layer"
    className={`bot-action bot-home-work-dialog${size.resizing ? " is-resizing" : ""}${size.customized || full ? " is-resized" : ""}`}
    style={full ? { width: "100%", height: "100%" } : single && !size.customized ? { height: "auto", containerType:"inline-size" } : size.style}
    onKeyDown={e => {
      if (e.key !== "Tab" || e.defaultPrevented) return;
      const controls = e.currentTarget.querySelectorAll<HTMLElement>("button:enabled, input:enabled, [tabindex='0']");
      const first = controls[0], last = controls[controls.length - 1];
      if (e.target !== (e.shiftKey ? first : last)) return;
      e.preventDefault();
      (e.shiftKey ? last : first)?.focus();
    }}>
    <header className="bot-home-work-head">
      <ClipboardList aria-hidden="true" size={20}/>
      <h2 id={heading}>{title}</h2>
      {size.customized && <button type="button" className="bot-icon-button" aria-label="恢复默认大小" title="恢复默认大小"
        onClick={() => { setFull(false); size.reset(); expand.current?.focus(); }}><RotateCcw aria-hidden="true" size={16} /></button>}
      <button type="button" ref={expand} className="bot-icon-button" aria-label={full ? "还原" : "最大化"} title={full ? "还原" : "最大化"} onClick={() => setFull(!full)}>
        {full ? <Minimize2 aria-hidden="true" size={16} /> : <Maximize2 aria-hidden="true" size={16} />}
      </button>
      <button type="button" className="bot-icon-button" aria-label="关闭" title="关闭" disabled={busy} onClick={onClose}><X aria-hidden="true" size={18} /></button>
    </header>
    <div className="bot-home-work-body">
      <div className="bot-home-work-identity">
        <div><BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={32} /><strong>{bot.name}</strong>
          {plan.execution && <span className="bot-home-work-mode">{plan.kind === "lead" ? "由它带队分工" : "由它独立执行"}</span>}
        </div>
        {model.content}
      </div>
      <div className="bot-home-work-message">
        <span>{plan.trial ? "本次只试做" : plan.kind === "existing" ? "追加内容" : "任务内容"}</span>
        {plan.trial && <strong>{plan.title}</strong>}
        <blockquote>{visibleText.trim()}</blockquote>
        {plan.context && <details open><summary>这次沿用的要求</summary><p className="bot-home-context">{plan.context}</p></details>}
      </div>
      {plan.project && <HomeWorkDetails base={base} plan={plan} busy={busy} changeLocation={changeLocation} />}
      {plan.kind === "project" && <p>项目不明确或超出访问范围。请告诉我你指的是哪个项目，或检查我能访问的项目。</p>}
      {plan.kind === "existing" && (plan.candidates?.length ? <>
        {!single && <input className="field" type="search" aria-label="搜索原任务" placeholder="搜索项目或任务" value={query} disabled={busy} onChange={e => { setQuery(e.target.value); setOriginal(""); }}/>}
        <div className="bot-home-targets" role="group" aria-label="原任务">
          {!choices.length && <p className="side-note">没有匹配的任务</p>}
          {groups.map(id => {
            const rows = choices.filter(row => row.workspaceId === id);
            return <section key={id ?? "project"}>
              {!plan.project && <small>{rows[0]?.project}</small>}
              {rows.map(row => <button type="button" key={row.taskId} title={row.title} disabled={busy} aria-pressed={row.taskId === original} onClick={() => setOriginal(row.taskId)}>
                <span>{row.title}{rows.some(r => r.title === row.title && r.taskId !== row.taskId) && " · " + row.taskId.slice(-6)}</span>
                <small>{row.reopenResultId ? "已交付 · 可重开" : row.canAppend ? "可追加" : "查看原卡"}</small>
              </button>)}
            </section>;
          })}
        </div>
        {card?.reason && <p className="side-note">{card.reason}</p>}
      </> : <p>请补充原任务的标题或编号，或者先发消息查找原任务。</p>)}
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    <footer className="bot-home-work-actions">
        {card ? <button className="link-btn" type="button" disabled={busy || !onOriginal} onClick={() => onOriginal?.(card.taskId)}>打开原任务</button>
          : <span><FilePenLine size={14} aria-hidden="true" />取消后，原消息仍在聊天中</span>}
        <button className="btn-ghost" type="button" disabled={busy} ref={cancel} onClick={onClose}>{activity === "revoking" ? "正在取消…" : "取消"}</button>
        {card && <button className="btn-primary" type="button" disabled={busy || !card.canAppend && !card.reopenResultId} onClick={() => confirm("append", card.taskId)}>{busy ? "发送中…" : card.reopenResultId ? "确认重开并发送" : "发送到原任务"}</button>}
        {(plan.kind === "execute" || plan.kind === "lead") && <button className="btn-primary" type="button" disabled={busy || (plan.execution?.useWorktree && !base?.available)} onClick={() => confirm(plan.kind === "lead" ? "lead" : "execute")}>{busy ? "创建中…" : "创建并开始"}</button>}
    </footer>
    {!full && <BotDialogResize size={size} label="调整任务确认弹窗大小" />}
  </Modal>;
}

function HomeWorkDetails({ base, plan, busy, changeLocation }: { base?: { label: string; available: boolean }; plan: BotHomeWorkPreview; busy: boolean; changeLocation(use: boolean): void }) {
  const [showPath, setShowPath] = useState(false);
  const pathId = useId();
  return <dl className="bot-home-work-details">
    <div className="bot-home-project">
      <dt><FolderOpen size={16} aria-hidden="true" />{plan.kind === "existing" ? "所属项目" : "开工项目"}</dt>{" "}
      <dd>
        <div><strong>{plan.project?.name}</strong>
          {plan.execution && <span className="bot-home-work-branch"><GitBranch size={14} aria-hidden="true" />{base?.label ?? "正在核对项目版本"}</span>}
          {plan.execution && <button type="button" className="link-btn bot-home-path-toggle" aria-controls={pathId} aria-expanded={showPath} onClick={() => setShowPath(!showPath)}>
            {showPath ? "收起路径" : "完整路径"}<ChevronDown size={14} aria-hidden="true" />
          </button>}
        </div>
        {plan.execution && <code id={pathId} hidden={!showPath}>{plan.execution.path}</code>}
        {plan.execution && <div className="bot-home-tree">
          <label className="bot-tree-choice">创建独立工作树<input className="worktree-switch" type="checkbox" checked={plan.execution.useWorktree} disabled={busy || plan.trial || (!plan.execution.useWorktree && !base?.available)}
            aria-describedby={pathId + "-location"} onChange={e => changeLocation(e.currentTarget.checked)}/></label>
          <p id={pathId + "-location"}>{plan.trial ? base && !base.available ? "无法创建独立工作树，暂时不能试做。" : "只在独立工作树中生成试稿，后续开发等你确认。" :
            plan.execution.useWorktree ? base && !base.available ? "无法创建工作树，请取消勾选以使用原项目目录。" : "从当前 Git 提交创建独立工作树，不包含未提交改动。" : "使用项目原目录，包含当前未提交的改动。"}</p>
        </div>}
      </dd>
    </div>
    {plan.execution && <>
      <div>
        <dt><ShieldCheck size={16} aria-hidden="true" />文件权限</dt>
        <dd>{plan.fileAccess}<span>接单不会扩大文件权限。</span></dd>
      </div>
      <div>
        <dt><Repeat2 size={16} aria-hidden="true" />后续授权</dt>
        <dd>{plan.once ? "只授权本次工作，不改变后续开工设置。" : <>{plan.confirmation ? "确认后，若权限和执行位置不变，本项目的同类任务将直接开工。" : "此权限和执行位置已获授权。"}<span>可在「工作范围」撤销授权。</span></>}</dd>
      </div>
    </>}
  </dl>;
}
