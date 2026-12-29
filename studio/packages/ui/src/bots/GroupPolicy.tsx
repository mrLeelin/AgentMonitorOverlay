import { useState } from "react";
import { acceptsBotMessages, supportsIsolatedReply, type BotGroup, type BotGroupPost, type GroupPolicy, type GroupPostInput, type LibraryProject, type ModelProfile, type StudioBot } from "@amo-studio/protocol";
import { BookOpen, ChevronDown, UserPlus } from "lucide-react";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { Modal } from "../lib/Modal.js";
import { showError } from "../lib/toast.js";
import { BotAvatar } from "./BotAvatar.js";
import { LibraryDialog } from "./BotLibrary.js";
import { groupMembers, useBotGroups } from "./roster.js";
import "./groupPolicy.css";

type Info={link:HostLink;group:BotGroup;projects:LibraryProject[]};
const message=(e:unknown)=>e instanceof Error?e.message:String(e);
export function useLibraryProjects(link:HostLink,active:boolean) {
  return useLiveResource<LibraryProject[]|null>({
    initial:null, reset:true, load:active?()=>call(link,"GET /api/bot-library/projects"):null,
    reloadOn:e=>["workspace.upserted","workspace.removed","bot-library.changed","data.purged","settings.updated"].includes(e.type),
    onError:e=>showError(message(e)),
  },[link.url,link.token,active])[0];
}
const rules = { review:"只分析，不改代码", plan:"先给我看方案", direct:"明确交办就开工", plain:"普通群聊" } as const;
type Rule = GroupPolicy["mode"] | "plain";
type RuleDraft = { original?: GroupPolicy; mode:Rule; workspaceId:string };

export function GroupPolicyPanel({link,group,projects,enabled,loading}:Info&{enabled:boolean;loading:boolean}){
  const [busy,lock]=useState(false);
  const [draft,edit]=useState<RuleDraft>();
  const policy=group.policy;
  const project=projects.find(p=>p.id===policy?.workspaceId);
  const mode=policy?.mode??"plain";
  const defaultProject=!policy?"未关联":!policy.workspaceId?"按消息识别":project?.name??(loading?"正在加载…":"项目不可用");
  const stale=draft && (draft.original?.mode!==policy?.mode || draft.original?.workspaceId!==policy?.workspaceId);
  const changed=draft && (draft.mode!==mode || draft.mode!=="plain" && draft.workspaceId!==(policy?.workspaceId??""));
  const missing=draft?.workspaceId && !projects.some(p=>p.id===draft.workspaceId);
  const canSave=!!draft && changed && !stale && !busy && (draft.mode==="plain" || enabled && !missing);
  async function update(){
    if(!draft||!canSave)return;
    const next:GroupPolicy|null=draft.mode==="plain"?null:{mode:draft.mode,workspaceId:draft.workspaceId||undefined};
    lock(true);
    try {
      await call(link,"PATCH /api/bot-groups/:id",{id:group.id},{policy:next});
      edit(undefined);
    }
    catch(e){showError(message(e));}
    finally{lock(false);}
  }
  return <section className="gp-settings" aria-label="协作设置" data-editing={draft ? "true" : undefined}>
    <div className="gp-settings-head">
      <span className="gp-settings-title">协作设置</span>
      {(enabled||policy||draft)&&<button type="button" className="link-btn gp-adjust" aria-expanded={!!draft} disabled={busy}
        onClick={()=>edit(draft?undefined:{original:policy,mode,workspaceId:policy?.workspaceId??""})}>
        调整设置<ChevronDown size={13}/>
      </button>}
    </div>
    {!draft&&<dl>
      <dt>默认项目</dt><dd title={defaultProject}>{defaultProject}</dd>
      <dt>开工规则</dt><dd>{!enabled&&policy?"群聊交办已关闭":rules[mode]}</dd>
    </dl>}
    {draft&&<div className="gp-settings-form">
      <label>开工规则<select aria-label="开工规则" value={draft.mode} disabled={busy||!!stale} onChange={e=>edit({...draft,mode:e.target.value as Rule})}>
        {enabled?(["review","plan","direct"] as const).map(value=><option key={value} value={value}>{rules[value]}</option>):
          draft.mode!=="plain"&&<option disabled value={draft.mode}>群聊交办已关闭</option>}
        <option value="plain">{rules.plain}</option>
      </select></label>
      {draft.mode==="plain"?<small>普通群聊不关联项目，成员可按权限使用工具。{policy?.workspaceId?"保存后会清除默认项目。":""}</small>:
        enabled&&<label>默认项目<select aria-label="默认项目" value={draft.workspaceId} disabled={busy||loading||!!stale}
          onChange={e=>edit({...draft,workspaceId:e.target.value})}>
          <option value="">按消息识别</option>
          {missing&&<option disabled value={draft.workspaceId}>{loading?"正在加载…":"项目不可用"}</option>}
          {projects.map(w=><option key={w.id} value={w.id}>{w.name}</option>)}
        </select></label>}
      {enabled && draft.mode==="direct" && <small>明确交办时，发送按钮会显示「发送并开工」。只想听建议时可说「先讨论」。</small>}
      {enabled && draft.mode==="plan" && <small>先讨论方案。确认后发「按这版做」，团队会在独立工作树中开工。</small>}
      {!!stale&&!busy&&<small role="alert">群设置已变更，请取消后重新调整。</small>}
      <div className="gp-actions">
        <button type="button" className="btn-ghost small" disabled={busy} onClick={()=>edit(undefined)}>取消</button>
        <button type="button" className="btn-primary small" disabled={!canSave} onClick={()=>void update()}>{busy?"保存中…":"保存设置"}</button>
      </div>
    </div>}
  </section>;
}

type PostProps=Info&{root:BotGroupPost;answer?:string;bots:readonly StudioBot[];profiles:readonly ModelProfile[];enabled:boolean;send(payload:GroupPostInput):Promise<void>;reload():void;original?:BotGroupPost};
export function PostTools(props:PostProps) {
  const {link,group,projects,root,answer,enabled,original}=props;
  const [library,open]=useState<Parameters<typeof LibraryDialog>[0]["initial"]>();
  const [inviting,invite]=useState(false);
  const [busy,block]=useState(false);
  const scope=root.scope;
  if(!scope)return null;
  const project=projects.find(w=>w.id===scope.workspaceId);
  const guest=scope.invite;
  const seed={text:(answer||root.text).slice(0,32000),source:group.name+" · "+(answer?"讨论汇总":"本人消息"),origin:{groupId:group.id,postId:root.id}};
  const source=original?.text;
  const refs=scope.references??[];
  async function revoke(){
    block(true);
    try{await call(link,"POST /api/bot-groups/:id/posts/:postId/revoke",{id:group.id,postId:root.id});props.reload();}
    catch(e){showError(message(e));}finally{block(false);}
  }
  return <div className="gp-context">
    <span>{scope.workspaceId?"用于 "+(project?.name??"原项目（不可用）"):"通用讨论"}</span>
    {scope.batch&&<button type="button" className="link-btn" onClick={()=>{
      const batch=scope.batch!;
      const sibling=document.getElementById("gp-"+batch.id+"-"+((batch.index+1)%batch.count));
      if(sibling)sibling.scrollIntoView({block:"center"});else showError("其他项目的消息不在当前记录中。");
    }}>同次发送 · {scope.batch.index+1}/{scope.batch.count}　查看下一项</button>}
    {scope.recordingIssue&&<span className="bl-warn">{scope.recordingIssue}</span>}
    {guest?<><span title={source}>临时邀请 · {scope.revoked?"已撤销":answer?"已结束":"仅分享摘要"}</span>
      {source&&<button className="link-btn" type="button" onClick={()=>document.getElementById("gp-"+guest.postId)?.scrollIntoView({block:"center"})}>回到原消息</button>}
      {!scope.revoked&&!answer&&!root.coordination?.stopped&&<button type="button" className="link-btn" disabled={busy} onClick={()=>void revoke()}>撤销邀请</button>}</>:
      <>
        {enabled&&group.policy&&<button type="button" className="link-btn" onClick={()=>invite(true)}><UserPlus size={13}/>邀请协作</button>}
        <button type="button" className="link-btn" onClick={()=>open({kind:"knowledge",workspaceId:scope.workspaceId,entryId:scope.decisionId,seed:scope.decisionId?undefined:seed})}>
          <BookOpen size={13}/>{scope.decisionId?"查看记录":"存入知识库"}</button>
        {answer&&<button type="button" className="link-btn" onClick={()=>open({kind:"skill",workspaceId:scope.workspaceId,seed})}>提炼技能</button>}
      </>}
    {!!refs.length&&<details><summary>本次参考 · {refs.length}</summary>
      {refs.map(r=><button key={r.id} type="button" className="link-btn" onClick={()=>open({kind:r.kind,workspaceId:r.workspaceId??undefined,entryId:r.id})}>
        {r.kind==="knowledge"?"知识":"技能"} · {r.title} v{r.version} · {r.state==="conflict"?"冲突，未提供正文":"已选入摘要"}</button>)}
      <small>显示讨论时的版本。打开查看当前内容和历史版本。</small>
    </details>}
    {inviting&&<Invite {...props} close={()=>invite(false)}/>}
    {library&&<LibraryDialog link={link} initial={library} close={()=>open(undefined)}/>}
  </div>;
}

function Invite({link,group,projects,root,bots,profiles,send,close}:PostProps&{close():void}){
  const groups=useBotGroups(link).filter(g=>g.id!==group.id);
  const [team,choose]=useState("");
  const [ids,set]=useState<string[]>([]);
  const [text,write]=useState("");
  const [error,fail]=useState("");
  const [busy,block]=useState(false);
  const [attempt,keep]=useState<{id:string;key:string}>();
  const workspaceId=root.scope?.workspaceId;
  const project=projects.find(w=>w.id===workspaceId);
  const other=groups.find(g=>g.id===team);
  const options=other?groupMembers(other,bots):bots.filter(b=>!group.memberIds.includes(b.id));
  function reason(bot:StudioBot){
    if(!acceptsBotMessages(bot)||bot.preferences?.allowPeerCollaboration===false||bot.preferences?.allowGroupAsk===false)return "未启用协作";
    if(!supportsIsolatedReply(profiles.find(p=>p.id===bot.profileId&&!p.hidden&&!p.unavailable)?.runtime))return "渠道不支持";
    if(project&&(project.allowedBotIds?.length&&!project.allowedBotIds.includes(bot.id)||bot.preferences?.workProjectIds&&!bot.preferences.workProjectIds.includes(project.id)))return "无项目权限";
    return "";
  }
  const selected=options.filter(b=>ids.includes(b.id)&&!reason(b));
  const host=selected.find(b=>b.id===other?.ownerId)??selected[0];
  const valid=!!host&&ids.length===selected.length&&ids.length<=6&&!!text.trim()&&(!team||other)&&(!workspaceId||project);
  async function submit(){
    if(!valid||busy||!host)return;
    const key=JSON.stringify([team,ids,host.id,text]);
    const id=attempt?.key===key?attempt.id:crypto.randomUUID();
    keep({id,key});fail("");block(true);
    try{await send({id,text,targetIds:ids,coordination:{mode:"discuss",hostId:host.id},scope:{workspaceId,invite:{postId:root.id,groupId:team||undefined,botIds:ids}}});close();}
    catch(e){fail(message(e));}finally{block(false);}
  }
  return <Modal portal className="gp-invite" label="邀请协作" busy={busy} onClose={close} closeOnBackdrop={false}>
    <h2>邀请协作</h2>
    <p>{project?.name??(workspaceId?"原项目不可用":"通用讨论")} · 本次仅讨论。只发送下方摘要，不分享原文、群史、知识库或私聊。</p>
    {workspaceId&&!project&&<p className="form-error" role="alert">原项目已归档或不可访问，无法邀请。</p>}
    <select className="field" aria-label="选择其他团队" value={team} onChange={e=>{
      const g=groups.find(g=>g.id===e.target.value);choose(e.target.value);set(g?groupMembers(g,bots).filter(b=>!reason(b)).map(b=>b.id):[]);
    }}><option value="">单独邀请机器人</option>{groups.map(g=><option value={g.id} key={g.id}>{g.name}</option>)}</select>
    <div className="bl-grid">{options.map(b=><label key={b.id} className="bl-person"><input type="checkbox" disabled={!!reason(b)||busy}
      checked={ids.includes(b.id)} onChange={e=>set(e.target.checked?[...ids,b.id]:ids.filter(id=>id!==b.id))}/><BotAvatar name={b.name} avatar={b.avatar} size={22} botId={null}/>{b.name}
      <small>{reason(b)||(host?.id===b.id?"汇总":"")}</small></label>)}
      {!options.length&&<small>没有其他可邀请的机器人。</small>}
    </div>
    <textarea className="field" rows={5} placeholder="填写允许分享的问题和摘要" aria-label="分享摘要" maxLength={1200} value={text} onChange={e=>write(e.target.value)}/>
    <small>已选 {selected.length} / 6 人 · 摘要 {text.length} / 1200 字。完成或撤销后结束本次访问。</small>
    {error&&<div className="form-error" role="alert">{error}</div>}
    <footer><button type="button" className="btn-ghost" disabled={busy} onClick={close}>取消</button>
      <button type="button" className="btn-primary" disabled={busy||!valid} onClick={()=>void submit()}>发送邀请</button></footer>
  </Modal>;
}
