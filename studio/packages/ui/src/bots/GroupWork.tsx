import { useRef, useState, type ReactNode } from "react";
import { GROUP_WORK_TEXT_MAX, supportsLeadRuntime, supportsReadOnlyBotRuntime } from "@amo-studio/protocol";
import { BriefcaseBusiness, Check, ChevronRight, Cpu, FolderGit2, GitBranch, Lock, Plus, Sparkles, UserCheck, Users, X } from "lucide-react";
import type { BotGroupPost, GroupWorkBoard, GroupWorkCard, GroupWorkDraft, GroupWorkPreview, GroupWorkReceipt, GroupWorkSource,
  ModelProfile, StudioBot, Task } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { Mark } from "../chat/pickers.js";
import { Markdown } from "../lib/markdown.js";
import { FileLinks, viewFile } from "../files/FileLinks.js";
import { showError } from "../lib/toast.js";
import { effortLabel } from "../lib/choices.js";
import { readStoredJson, writeStored, writeStoredJson } from "../lib/stored.js";
import { useSettings } from "../settings/useSettings.js";
import { Modal } from "../lib/Modal.js";
import { BotAvatar } from "./BotAvatar.js";
import { RootDeliveryReviewDialog, useRootDelivery } from "../task/RootDeliveryReview.js";
import { WorkProgress } from "./WorkThread.js";
import { progressOf } from "./workDisplay.js";
import { ActivityLine, ActivityTime } from "./WorkActivity.js";
import { groupCardStatus } from "./groupCardStatus.js";
import "./groupWork.css";
import { GroupLeadControl, GroupProgress } from "./GroupProgress.js";

export type GroupSelection = GroupWorkSource & { text: string; botId?: string; botName?: string;
  fromSummary?: boolean; coordination?: GroupWorkDraft["coordination"]; request?: string };
const failText = (e: unknown) => e instanceof Error ? e.message : String(e);
const short = (text: string, n: number) => text.replace(/\s+/gu, " ").trim().slice(0, n);
function lengthIssue(text: string) {
  const over = text.trim().length - GROUP_WORK_TEXT_MAX;
  return over > 0 ? `已超出 ${over} 个字符。请精简到 ${GROUP_WORK_TEXT_MAX} 个字符以内，保留限制和验收要求。` : undefined;
}
const sourceId = (s: GroupWorkSource) => s.replyId ?? s.postId;
const delivery = { carded: "已建卡", queued: "已排队", delivered: "已送达", failed: "未送达，请回原卡核对", unknown: "送达情况待核对" };

export function useGroupWork(link: HostLink, id: string, picker: boolean) {
  const [resource, , reload] = useLiveResource<{ board?: GroupWorkBoard; error?: string }>({
    initial: {}, reset: true, reloadDelay: 220,
    load: async () => {
      try { return { board: await call(link, "GET /api/bot-groups/:id/work", { id }, undefined, picker ? { picker: "1" } : {}) }; }
      catch (e) { return { error: failText(e) }; }
    },
    reloadOn: (e): boolean => {
      if (e.type === "bot-group-posts.changed") return e.groupId === id;
      if (e.type === "bot-groups.changed" || e.type === "bots.changed" || e.type === "workspace.upserted" || e.type === "workspace.removed" || e.type === "data.purged" || e.type==="settings.updated") return true;
      const cards = resource.board?.cards;
      if (!picker && !cards?.length) return false;
      if (e.type === "item.updated" || e.type === "item.appended") {
        const item = e.item;
        if (item.type === "user" || item.type==="turn" || item.type==="agent" && !item.streaming && item.phase!=="commentary") {
          if (cards?.some(c=>c.sessionId===item.sessionId)) return true;
        }
        // Streamed command output doesn't change the card. Refresh at tool boundaries only.
        if (item.type !== "turn" && (item.type !== "tool" || e.type === "item.updated" && item.status === "running")) return false;
        return !!cards?.some(c => c.work.live?.sessionId === item.sessionId || c.steps?.some(s => s.live?.sessionId === item.sessionId));
      }
      if (e.type === "session.upserted") return !!e.session.taskId && !!(cards?.some(c => c.taskId === e.session.taskId || c.steps?.some(s => s.taskId === e.session.taskId)) ||
        resource.board?.targets.some(t => t.taskId === e.session.taskId));
      return e.type === "task.upserted" || e.type === "bot-lead.changed" ||
        e.type === "topic.upserted" || e.type === "decision.upserted" || e.type === "task.note.added" || e.type === "checklist.upserted";
    },
  }, [link.url, link.token, id, picker]);
  return { ...resource, reload };
}

type Context = { link: HostLink; groupId: string; bots: readonly StudioBot[]; onSent(receipt: GroupWorkReceipt): void; onClose(): void;
  policy?:import("@amo-studio/protocol").GroupPolicy;permissions?:import("@amo-studio/protocol").GroupProject[] };
function Once({checked,change}:{checked:boolean;change(flag:boolean):void}){
  return <label className="gp-once"><input type="checkbox" checked={checked} onChange={e=>change(e.target.checked)}/>仅这次由机器人执行，仍受项目和执行卡权限限制</label>;
}
function Person({ id, name, bots, profiles }: { id?: string; name?: string; bots: readonly StudioBot[]; profiles?: readonly ModelProfile[] }) {
  if (!id) return <span className="gw-person">本地主控</span>;
  const bot = bots.find(b => b.id === id);
  const profile = bot && profiles?.find(p => p.id === bot.profileId);
  const label = name || bot?.name || "原成员";
  return <span className="gw-person"><BotAvatar botId={null} name={label} avatar={bot?.avatar} size={20}/><span>{label}</span>
    {profile && bot && <small><Mark profile={profile} small/>{bot.model || profile.model || "默认模型"} · {bot.effort ? effortLabel(bot.effort) : "默认强度"}</small>}
  </span>;
}

export function GroupReview({ link, task, tasks, profiles, project, onOpen, onClose }: {
  link: HostLink; task: Task; tasks: readonly Task[]; profiles: readonly ModelProfile[]; project: string; onOpen(id: string, sessionId?: string): void; onClose(): void;
}) {
  const delivery = useRootDelivery(link, task, tasks, true, true);
  return <RootDeliveryReviewDialog link={link} task={task} tasks={tasks} delivery={delivery} workspaceName={project}
    profiles={profiles} onOpenTask={onOpen} onClose={onClose}/>;
}

export function GroupOpeningReply({link,card}:{link:HostLink;card:GroupWorkCard}) {
  return <div className="gw-answer"><FileLinks link={link} workspaceId={card.workspaceId} sessionId={card.sessionId} cwd={card.openingCwd}
    onPreview={target=>viewFile(target,card.workspaceId,card.sessionId)} onError={showError}>
    <Markdown source={card.openingReply!}/>
  </FileLinks></div>;
}

export function GroupCard({ card, bots, link, onReload, onOpen, onAppend, composing }: { card: GroupWorkCard; bots: readonly StudioBot[]; composing: boolean; link: HostLink; onReload(): void;
  onOpen(id: string, session?: string): void; onAppend?(card: GroupWorkCard): void }) {
  const { work, receipt } = card;
  const { activity, status, shared, count, single, live, since } = groupCardStatus(card);
  const detail = work.decision?.question || (!work.evidence && !live && (work.plan?.current || work.latestNote?.text));
  const showReceipt = receipt.state !== "delivered" || receipt.action === "append";
  const localHint = onAppend && !card.ownerId && work.column === "doing" && card.sessionId
    ? "本地主控可在原任务停止当前回合，发消息继续。已派出的任务会继续运行。" : undefined;
  return <section className="gw-card" aria-label={`群内任务 · ${card.title}`} data-activity={activity} data-live={activity === "running" && !!(live || card.steps?.some(s => s.live))}>
    <header>
      <span className="gw-card-icon" aria-hidden="true"><BriefcaseBusiness size={14}/></span>
      <strong>{work.title}</strong>
      <span className="gw-card-status" role="status">{status}</span>
    </header>
    <div className="gw-card-body">
      <div className="gw-meta">
        <span className="gw-project-chip"><FolderGit2 size={12} aria-hidden="true"/>{work.project}</span>
        <Person bots={bots} id={card.ownerId} name={card.owner}/>
        {shared && <>{card.ownerId && <span className="gw-meta-chip">主控</span>}<span className="gw-team-count">共 {count} 个机器人</span></>}
        {!card.steps?.length && (progressOf(work)?.total ?? 0) > 1 && <WorkProgress card={work}/>}
      </div>
      {card.openingReply ? <GroupOpeningReply link={link} card={card}/> : detail && <p>{detail}</p>}
      {live && <ActivityLine live={live} current={live === work.live ? work.plan?.current : undefined}/>}
      {single ? <button className="gw-single-step" type="button" onClick={() => onOpen(single.taskId)}>
        {!card.ownerId && single.ownerId && <Person bots={bots} id={single.ownerId} name={single.owner}/>}
        <span>{single.title}{single.status !== status && " · " + single.status}{single.recheck && " · " + single.recheck}</span><ChevronRight size={13}/>
      </button> : !!card.steps?.length && <GroupProgress steps={card.steps} bots={bots} onOpen={onOpen} hint={localHint} shared={shared} local={!card.ownerId}/>}
    </div>
    <footer>
      <ActivityTime since={since}/>
      {showReceipt && <small className="gw-receipt-line" data-state={receipt.state}>{receipt.action === "append" ? "追加要求" : "开工要求"} · {delivery[receipt.state]}</small>}
      <div className="gw-card-actions">
        {onAppend && card.leadControl && <GroupLeadControl key={JSON.stringify(card.leadControl)} taskId={card.taskId} link={link}
          control={card.leadControl} onReload={onReload} disabled={composing}/>}
        {onAppend && !card.blocked && <button type="button" className="btn-ghost small" disabled={composing} onClick={() => onAppend(card)}><Plus size={13}/>追加要求</button>}
        <button type="button" title={card.blocked ?? localHint} className="btn-ghost small gw-open-task" onClick={() => onOpen(card.taskId, card.sessionId)}>
          查看任务<ChevronRight size={14}/></button>
      </div>
    </footer>
  </section>;
}

const preview = (ctx: Context, d: GroupWorkDraft) => call(ctx.link, "POST /api/bot-groups/:id/work/preview", { id: ctx.groupId }, d);
const dispatch = (ctx: Context, d: GroupWorkDraft, revision: string) =>
  call(ctx.link, "POST /api/bot-groups/:id/work/dispatch", { id: ctx.groupId }, { ...d, revision });

// Keep the ordinary group composer and its unsent draft separate. A follow-up never goes to the group's reply targets.
export function GroupFollowUp(ctx: Context & { card: GroupWorkCard; current?: GroupWorkCard }) {
  const { current, bots } = ctx;
  const key = "amo.groupWork.follow." + ctx.groupId + "." + ctx.card.taskId;
  const [saved] = useState(() => {
    const value = readStoredJson(key) as {text:string; operationId:string; recipientKey:string} | undefined;
    return typeof value?.text==="string" && typeof value.operationId==="string" && typeof value.recipientKey==="string" ? value : undefined;
  });
  const [card, retarget] = useState({...ctx.card,recipientKey:saved?.recipientKey ?? ctx.card.recipientKey});
  const [text, set] = useState(saved?.text ?? "");
  const [once,allow]=useState(false);
  const gated=ctx.policy?.mode==="review";
  const readOnly=ctx.permissions?.find(p=>p.id===ctx.card.workspaceId)?.permission==="read-only";
  const [plan,setPlan]=useState<GroupWorkPreview>();
  const [busy, block] = useState(false);
  const [error, fail] = useState("");
  const sending = useRef(false);
  const [operationId] = useState(() => saved?.operationId ?? crypto.randomUUID());
  function remember(value:string,recipientKey=card.recipientKey) {
    if (value) writeStoredJson(key,{text:value,recipientKey,operationId});
    else if ((readStoredJson(key) as {operationId?:string}|undefined)?.operationId===operationId) writeStored(key,null);
  }
  const changed = !!current && (current.recipientKey !== card.recipientKey || current.title !== card.title);
  const issue = !current ? "当前无法核对原任务，已保留输入。" : current.blocked || (changed ? "主控或任务已变化，尚未发送。" : lengthIssue(text));
  async function send() {
    if (!text.trim() || issue || sending.current || gated&&!once || readOnly) return;
    sending.current = true;
    block(true); fail("");
    try {
      const d: GroupWorkDraft = { workspaceId: card.workspaceId, text, sources: [], target: { action: "append", taskId: card.taskId }, operationId, once:gated&&once };
      const p = await preview(ctx, d);
      if (!p.receipt && (p.recipientKey !== card.recipientKey || p.title !== card.title)) throw new Error("目标已变化，请重新核对。");
      if(!p.receipt&&ctx.policy&&ctx.policy.mode!=="direct"&&plan?.revision!==p.revision){setPlan(p);return;}
      const receipt = p.receipt ?? await dispatch(ctx,d,p.revision);
      remember("");
      ctx.onSent(receipt);
    } catch (e) { fail(failText(e)); }
    finally { sending.current = false; block(false); }
  }
  return <form className="gw-follow" aria-label="给主控追加要求" onSubmit={e => { e.preventDefault(); void send(); }}>
    <header>
      <span className="gw-follow-badge"><Sparkles size={11} aria-hidden="true"/>定向追加</span>
      <span className="gw-follow-arrow">追加到</span>
      <strong>{current?.title ?? "暂不可用"}</strong>
      {current && <Person bots={bots} id={current.ownerId} name={current.owner}/>}
      <button type="button" disabled={busy} className="bot-icon-button" aria-label="取消追加" onClick={()=>{remember("");ctx.onClose();}}><X size={15}/></button>
    </header>
    <div className="gw-follow-input-wrap">
      <textarea autoFocus rows={2} className="field" aria-label="追加要求" value={text} disabled={busy}
        placeholder="写下本次要补充的要求…" onChange={e => { remember(e.target.value); set(e.target.value); fail("");setPlan(undefined); }}/>
    </div>
    {gated&&<Once checked={once} change={allow}/>}
    {readOnly&&<p role="alert">项目为只读，不能交办。</p>}
    {plan&&<div className="gc-notice">{plan.project} · {plan.message}</div>}
    <footer>{issue || error ? <span role="alert" className="form-error">{issue || error}</span> : <small className="gw-follow-privacy"><Lock size={12} aria-hidden="true"/>只发给原任务主控，群里不广播</small>}
      {changed && current && !current.blocked ? <button type="button" disabled={busy} className="btn-ghost small"
        onClick={() => { remember(text,current.recipientKey); retarget(current); fail(""); }}>确认当前接收方</button> :
        <button className="btn-primary small" disabled={busy || !text.trim() || !!issue || gated&&!once || readOnly}>{busy ? "正在发送…" : plan?"确认追加":ctx.policy&&ctx.policy.mode!=="direct"?"预览追加":"发送追加要求"}</button>}</footer>
  </form>;
}

function Materials({ sources, posts, bots, onChange }: { sources: GroupSelection[]; posts: BotGroupPost[]; bots: readonly StudioBot[];
  onChange(next: GroupSelection[]): void }) {
  const [more, show] = useState(false);
  const choices = posts.filter(p=>!p.discussion && !p.coordination).flatMap(p => p.replies.flatMap(r => r.status === "completed" && r.result?.trim() && bots.some(b => b.id === r.botId) ?
    [{ postId: p.id, replyId: r.id, botId: r.botId, botName: r.botName, text: r.result }] : []));
  const others = choices.filter(r => !sources.some(s => sourceId(s) === r.replyId));
  const picked = sources.filter(s => s.replyId);
  if (!picked.length && !others.length) return null;
  return <section className="gw-materials" aria-label="选中的方案">
    <header>{picked.length ? "引用内容 · " + picked.length : "需要带上讨论过的方案吗？"}
      {others.length > 0 && <button type="button" className="link-btn" aria-expanded={more} onClick={() => show(!more)}>{more ? "收起" : picked.length ? "再选回复" : "选取回复"}</button>}
    </header>
    {picked.map(s => <div key={sourceId(s)} className="gw-ref"><Person bots={bots} id={s.botId} name={s.botName}/>
      <span>{short(s.text,150)}</span>{s !== sources[0] && <button type="button" className="bot-icon-button" aria-label="移除引用" onClick={() => onChange(sources.filter(x => x !== s))}><X size={14}/></button>}
    </div>)}
    {more && <div className="gw-scroll">{others.map(r => <button key={r.replyId} type="button" className="gw-ref" disabled={sources.length >= 6}
      onClick={() => { onChange([...sources,r]); show(false); }}><Person bots={bots} id={r.botId} name={r.botName}/><span>{short(r.text,90)}</span><Plus size={14}/></button>)}</div>}
  </section>;
}

function Pick({ active, disabled, onPick, children }: { active: boolean; disabled?: boolean; onPick(): void; children: ReactNode }) {
  return <button type="button" className="gw-choice" disabled={disabled} aria-pressed={active} onClick={onPick}>
    <span>{children}</span>{active && <Check size={15} aria-hidden="true"/>}
  </button>;
}

export function GroupWorkDialog(ctx: Context & { source: GroupSelection; ownerId?: string; posts: BotGroupPost[]; profiles: readonly ModelProfile[] }) {
  const { source, ownerId, posts, groupId, link, bots, profiles } = ctx;
  const settings=useSettings(link);
  const { board, error: loadError, reload } = useGroupWork(link,groupId,true);
  const post=posts.find(p=>p.id===source.postId);
  const bound=(post?.coordination?posts.find(p=>p.id===post.coordination?.rootId):post)?.scope?.workspaceId;
  const [projectId, chooseProject] = useState<string|undefined>(bound??ctx.policy?.workspaceId);
  const gated=ctx.policy?.mode==="review";
  const [once,allow]=useState(false);
  const [chosen, choose] = useState<string>();
  const [botId, nominate] = useState(ownerId);
  const [kind, assign] = useState<"lead" | "execute" | "local">("lead");
  const [profileId, pick] = useState<string>();
  const channels = profiles.filter(p => !p.hidden && !p.unavailable && supportsLeadRuntime(p.runtime)).map(p=>{
    const pref=settings?.modelPrefs?.[p.id];
    return {...p,model:pref?.model || p.model,reasoningEffort:pref?.effort || p.reasoningEffort};
  });
  const local = channels.find(p => p.id === profileId);
  const [sources, select] = useState([source]);
  const [query, filter] = useState("");
  const [title, rename] = useState("");
  // A pasted or prefilled limit at the end of a long post must survive until the person edits it.
  const [text, write] = useState(source.replyId ? (ctx.policy && source.request) || "" : source.text);
  const tooLong = lengthIssue(text);
  const [coordination, setCoordination] = useState(source.coordination);
  const [tree, checkout] = useState(true);
  const [readOnly, restrict] = useState(false);
  const [review, confirm] = useState<{ draft: GroupWorkDraft; plan: GroupWorkPreview }>();
  const [busy, block] = useState(false), locked = useRef(false);
  const [error, fail] = useState("");
  const [operationId] = useState(() => crypto.randomUUID());
  const project = board?.projects.find(p => p.id === projectId) ?? (projectId === undefined && board?.projects.length === 1 ? board.projects[0] : undefined);
  const roots = board?.targets.filter(t => t.workspaceId === project?.id) ?? [];
  const available = roots.filter(t => !t.blocked);
  const mode = chosen ?? (available.length ? "existing" : "new");
  const original = available.find(t => t.taskId === mode);
  const creating = mode === "new";
  const taskTitle = title.trim() || short(text, 40);
  const people = kind === "lead" ? project?.eligible : project?.workers;
  const memberIssue = (id: string) => {
    if (project?.access?.[id] === "unavailable") return "成员渠道不可用，请重新选择。";
    if (!readOnly) return project?.access?.[id] === "read-only" ? "成员只允许读取，请勾选「本次只读」。" : "";
    const profile = bots.find(b=>b.id===id)?.profileId;
    const runtime = profiles.find(p=>p.id===profile && !p.hidden && !p.unavailable)?.runtime;
    return runtime && supportsReadOnlyBotRuntime(runtime) ? "" : "成员渠道不支持只读，请重新选择。";
  };
  const projectReadOnly = ctx.policy && ctx.permissions?.find(p=>p.id===project?.id)?.permission === "read-only";
  const permissionIssue = !creating ? projectReadOnly ? "项目为只读，不能追加。" : "" :
    projectReadOnly && !readOnly ? "项目只允许读取，请勾选「本次只读」。" :
    kind !== "local" && botId ? memberIssue(botId) : "";
  const canStart = project && !tooLong && !permissionIssue && (!gated||once) && (!bound||bound===project.id) && text.trim() && (creating ? kind === "local" ? local : botId && people?.includes(botId) : original);
  const matches = roots.filter(t => t.title.toLowerCase().includes(query.toLowerCase()) || t.taskId.includes(query));
  const button = !review ? "预览交办" : ({ lead:"确认建卡并带队", append:"确认追加", execute:"确认独立执行", local:"确认新建主控" })[review.draft.target.action];
  function changeProject(id: string) { chooseProject(id); choose(undefined); filter(""); fail(""); confirm(undefined); }
  async function submit() {
    if (locked.current || !project || !canStart) return;
    locked.current = true; block(true); fail("");
    try {
      if (review) {
        ctx.onSent(await dispatch(ctx, review.draft, review.plan.revision));
      } else {
        const target: GroupWorkDraft["target"] = !creating ? { action:"append", taskId:original!.taskId } :
          kind === "local" ? { action:"local", title:taskTitle, profileId:profileId!, useWorktree:tree } :
          kind === "execute" ? { action:"execute", title:taskTitle, botId:botId! } :
          { action:"lead", title:taskTitle, botId:botId!, useWorktree:tree };
        const draft: GroupWorkDraft = { operationId, once:gated&&once, text, workspaceId: project.id, target, sources: sources.map(({postId,replyId}) => ({postId,replyId})),
          ...(creating ? { readOnly } : {}),
          ...(!source.replyId && source.text.length > GROUP_WORK_TEXT_MAX ? { originalLength:source.text.length } : {}),
          coordination: creating && kind !== "execute" ? coordination : undefined };
        const plan = await preview(ctx, draft);
        if (plan.receipt) ctx.onSent(plan.receipt);
        else confirm({ draft, plan });
      }
    } catch (e) { fail(failText(e)); confirm(undefined); reload(); }
    finally { locked.current = false; block(false); }
  }
  const previewTitle = review ? "核对交办内容" : "按这个方案开工";
  const modeOptions = [
    { key: "lead" as const, label: "成员带队", hint: "拆解派工", icon: Users },
    { key: "execute" as const, label: "成员独立做", hint: "单人直出", icon: UserCheck },
    { key: "local" as const, label: "本地主控", hint: "本机编排", icon: Cpu },
  ];
  return <Modal portal className={`gw-dialog gw-work-studio${review ? " is-review" : ""}`} label={previewTitle} busy={busy} onClose={ctx.onClose} closeOnBackdrop={false}>
    <header className="gw-studio-head">
      <span className="gw-head-badge" aria-hidden="true"><BriefcaseBusiness size={17}/></span>
      <div className="gw-head-text">
        <strong>{previewTitle}</strong>
        <small>{review ? "确认接收方、工作目录与最终指令后正式建卡" : "整理群聊讨论结论，交办为可执行任务"}</small>
      </div>
      <button type="button" className="bot-icon-button" aria-label="关闭" disabled={busy} onClick={ctx.onClose}><X size={17}/></button>
    </header>
    {review ? <div className="gw-body gw-review-body">
      <div className="gw-review-banner">
        <div className="gw-review-pills">
          <span className="gw-project-chip"><FolderGit2 size={12} aria-hidden="true"/>{review.plan.project}</span>
          <span className="gw-meta-chip">{!creating ? "追加到原任务" : kind === "execute" ? "成员独立做" : kind === "local" ? "本地主控" : "成员带队"}</span>
          {review.draft.coordination && <span className="gw-meta-chip">{review.draft.coordination === "relay" ? "顺序接力" : "协作分工"} · 最多自动退回一次</span>}
          {review.draft.target.action !== "append" && <>
            <span className="gw-meta-chip"><Lock size={12} aria-hidden="true"/>{review.draft.readOnly ? "本次只读" : "沿用已有权限"}</span>
            <span className="gw-meta-chip"><GitBranch size={12} aria-hidden="true"/>{(review.draft.target.action === "execute" ? review.plan.useWorktree : review.draft.target.useWorktree) ? "独立工作树" : "原项目目录"}</span>
          </>}
        </div>
        <strong className="gw-review-title">{review.plan.title}</strong>
        <div className="gw-review-assignee">
          <span className="gw-review-assignee-label">接收方</span>
          {creating && kind === "local" && local ? <LocalProfile profile={local}/> :
            <Person bots={bots} id={review.plan.botId} name={review.plan.recipient} profiles={creating ? profiles : undefined}/>}
        </div>
      </div>
      <div className="gw-preview-box gw-review-message">
        <span className="gw-preview-label">将发送的完整指令</span>
        <pre>{review.plan.message}</pre>
      </div>
      {!canStart && <p className="form-error">目标已变化，请返回重新选择。</p>}
    </div> : <div className="gw-studio-split">
      <div className="gw-studio-main">
        {loadError && <p className="form-error" role="alert">{loadError} <button type="button" className="link-btn" onClick={reload}>重试</button></p>}
        {!board && !loadError && <p className="gw-loading">正在核对项目和主控…</p>}
        {board && !board.projects.length && <p className="form-error">本群没有可用项目，请检查成员的工作范围和项目授权。</p>}
        {creating && <label className="gw-label gw-title-field">
          <span>任务名称</span>
          <input className="field" value={title} maxLength={100} placeholder={short(text, 40) || "输入任务标题，留空则取要求前 40 字"} onChange={e => rename(e.target.value)}/>
        </label>}
        {source.fromSummary && creating && kind !== "execute" && <div className="gc-notice">
          <label>主控分工方式 <select className="gc-method" value={coordination ?? "manual"} onChange={e => setCoordination(e.target.value === "relay" ? "relay" : e.target.value === "collaborate" ? "collaborate" : undefined)}>
            <option value="manual">主控自行安排</option><option value="collaborate">协作分工</option><option value="relay">顺序接力</option>
          </select></label>
          {coordination && <div>{coordination === "relay" ? "请在本次要求里写明人选和先后顺序。" : "主控可并行安排独立工作。"}独立检查未通过时，符合条件的原卡最多自动退回一次，修复经主控验收后由原检查员复验。最终由你验收。</div>}
        </div>}
        {source.request && <div className="gc-notice">
          <details><summary>查看原讨论要求</summary>{source.request}</details>
          {!text.trim() && <button type="button" className="link-btn" onClick={() => write(source.request!)}>用我的原话填写要求</button>}
        </div>}
        <label className="gw-label gw-req-field">
          <span>本次要求</span>
          <textarea className="field" rows={5} value={text} autoFocus disabled={busy} aria-invalid={!!tooLong}
            aria-describedby={tooLong ? "gw-requirement-error" : undefined}
            placeholder="写清要做出什么、验收标准以及需要保留的部分…" onChange={e => write(e.target.value)}/>
        </label>
        {tooLong && <span id="gw-requirement-error" className="form-error" role="alert">{tooLong}</span>}
        <Materials sources={sources} posts={posts} bots={bots} onChange={select}/>
      </div>
      <aside className="gw-studio-rail" aria-label="交办设置">
        <label className="gw-label">
          <span>执行项目</span>
          <select className="field" value={project?.id ?? ""} onChange={e => changeProject(e.target.value)}>
            <option value="" disabled>选择项目</option>{board?.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        {project && <>
          {roots.length > 0 && <div className="gw-rail-section">
            <span className="gw-rail-heading">交办去向</span>
            <div className="gw-switch">
              <button type="button" aria-pressed={!creating} onClick={() => choose("existing")}>追加到原任务</button>
              <button type="button" aria-pressed={creating} onClick={() => choose("new")}>新建任务</button>
            </div>
          </div>}
          {creating ? <>
            <div className="gw-rail-section">
              <span className="gw-rail-heading">执行方式</span>
              <div className="gw-mode-grid">
                {modeOptions.map(({ key: k, label, hint, icon: Icon }) => (
                  <button key={k} type="button" className="gw-mode-card" aria-label={label} aria-pressed={k === kind} onClick={() => assign(k)}>
                    <span className="gw-mode-icon" aria-hidden="true"><Icon size={15}/></span>
                    <strong>{label}</strong>
                    <small>{hint}</small>
                  </button>
                ))}
              </div>
            </div>
            <div className="gw-rail-section gw-rail-grow">
              <span className="gw-rail-heading">{kind === "local" ? "选择本地主控渠道" : kind === "lead" ? "指定带队成员" : "指定执行成员"}</span>
              {kind === "local" ? <div className="gw-scroll">{channels.map(p => <Pick key={p.id} active={profileId === p.id} onPick={() => pick(p.id)}>
                <LocalProfile profile={p}/></Pick>)}{!channels.length && <small>没有可用的主控渠道。</small>}</div> :
              <div className="gw-scroll">{bots.filter(b => people?.includes(b.id)).map(b => {
                const issue = memberIssue(b.id);
                return <Pick key={b.id} disabled={!!issue} active={b.id === botId} onPick={() => nominate(b.id)}>
                  <Person id={b.id} bots={bots} profiles={profiles}/>{issue && <small>{issue}</small>}</Pick>;
              })}</div>}
              {kind !== "local" && !people?.length && <small>没有可用成员，请检查项目授权和模型渠道。</small>}
            </div>
            <div className="gw-limits">
              <label className="gw-tree-card">
                <input type="checkbox" aria-label="本次只读" checked={readOnly} disabled={busy} onChange={e => restrict(e.target.checked)}/>
                <Lock size={15} aria-hidden="true"/>
                <span className="gw-tree-copy"><strong>本次只读</strong><small>{kind === "execute" ?
                  readOnly ? "在原项目目录查看，不修改文件" : "沿用已有权限，在独立工作树执行" :
                  readOnly ? "主控和子任务都只能读取项目" : "未勾选时沿用已有权限"}</small></span>
              </label>
              {kind !== "execute" && <label className="gw-tree-card">
                <input type="checkbox" checked={tree} disabled={busy} onChange={e => checkout(e.target.checked)}/>
                <GitBranch size={15} aria-hidden="true"/>
                <span className="gw-tree-copy"><strong>使用独立工作树</strong><small>{tree ? "使用独立的项目副本" : "使用原项目目录"}</small></span>
              </label>}
            </div>
          </> : <div className="gw-rail-section gw-rail-grow">
            <span className="gw-rail-heading">选择要追加的主控任务</span>
            <input className="field" aria-label="搜索原主控" placeholder="搜索任务名称或编号" type="search" value={query}
              onChange={e => { filter(e.target.value); choose("existing"); }}/>
            <div className="gw-scroll">{matches.map(t => <Pick key={t.taskId} active={t.taskId === mode} disabled={!!t.blocked} onPick={() => choose(t.taskId)}>
              <strong>{t.title}</strong><small><Person bots={bots} id={t.ownerId} name={t.owner}/> · {t.taskId.slice(-6)} {t.blocked}</small></Pick>)}
              {!matches.length && <small>没有匹配的主控任务。</small>}</div>
          </div>}
        </>}
      </aside>
    </div>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <footer className="gw-studio-foot">{permissionIssue?<small role="alert">{permissionIssue}</small>:
      bound&&project?.id!==bound?<small role="alert">只能交办到原消息所属项目。请核对项目及成员权限。</small>:
      gated&&!review?<Once checked={once} change={allow}/>:<small>仅发送本次要求和选中内容，不含群内其他闲聊</small>}
      <button type="button" className="btn-ghost" disabled={busy} onClick={() => { if (review) confirm(undefined); else ctx.onClose(); }}>{review ? "返回修改" : "取消"}</button>
      <button type="button" className="btn-primary" disabled={busy || !canStart} onClick={() => void submit()}>{busy ? "正在处理…" : button}</button>
    </footer>
  </Modal>;
}

function LocalProfile({ profile }: { profile: ModelProfile }) {
  return <span className="gw-person"><Mark profile={profile} small/>{profile.label}
    <small>{profile.model || "默认模型"} · {profile.reasoningEffort ? effortLabel(profile.reasoningEffort) : "默认强度"}</small></span>;
}
