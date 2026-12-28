import { useEffect, useState } from "react";
import { BookOpen, FileCode2, FolderGit2, X } from "lucide-react";
import { botCanSeeProject, DEFAULT_BOT_PREFERENCES, type ExperienceBoard, type ExperienceDraft, type ExperienceSource,
  type ExperienceText, type OutcomeLibrarySelection, type ProjectExperience, type StateSnapshot, type StudioBot } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { Modal } from "../lib/Modal.js";
import { showToast } from "../lib/toast.js";
import { BotAvatar } from "./BotAvatar.js";
import { BotCreation } from "./BotCreation.js";
import { useBots } from "./roster.js";
import "./groupWork.css";
import "./experience.css";

type Scope = { link: HostLink; workspaceId: string; taskId?: string; botId?: string };
type Source = OutcomeLibrarySelection & {revision?:string};
const errorText=(e:unknown)=>e instanceof Error?e.message:String(e);
const usageLabel={pending:"待提供",provided:"已提供",adopted:"已采用",verified:"已验证",disabled:"版本失效"};
const ref=(p:ProjectExperience)=>({taskId:p.source.taskId,id:p.id,version:p.version});
const toggle=(list:string[],id:string)=>list.includes(id)?list.filter(x=>x!==id):[...list,id];

export function KeepExperience({link,source}:{link:HostLink;source:Source}) {
  const [open,set]=useState(false);
  return <>
    <button type="button" className="btn-ghost small" onClick={()=>set(true)}>留作经验</button>
    {open && <ExperienceDialog link={link} workspaceId={source.workspaceId} from={source} close={()=>set(false)}/>}
  </>;
}

function useLibrary(scope:Scope) {
  const {link,workspaceId,taskId,botId}=scope;
  const [data,,reload]=useLiveResource<{list?:ExperienceBoard;error?:string}>({
    initial:{},reset:true,reloadDelay:180,
    load:async()=>{
      try { return {list:await call(link,"POST /api/experiences/list",{},{workspaceId,taskId,botId})}; }
      catch(e) { return {error:errorText(e)}; }
    },
    reloadOn:e=>e.type==="bots.changed" || e.type==="workspace.upserted" || e.type==="topic.upserted" ||
      e.type==="task.upserted" && e.task.workspaceId===workspaceId || e.type==="data.purged",
  },[link.url,link.token,workspaceId,taskId,botId]);
  return {...data,reload};
}

export function ExperienceLibrary(scope:Scope) {
  const [show,set]=useState(false);
  return <>
    <button type="button" className="btn-ghost small ex-open" onClick={()=>set(true)}><BookOpen size={14}/>{scope.botId?"参与作品与学习记录":"项目经验"}</button>
    {show && <ExperienceDialog {...scope} close={()=>set(false)}/>}
  </>;
}

export function ExperienceUses(scope:Scope) {
  const {list}=useLibrary(scope);
  if (!list?.uses.length) return null;
  return <details className="ex-uses"><summary>本次经验 · {list.uses.length} 条</summary>
    {list.uses.map(row=><div key={row.ref.id}><strong>{row.title} · v{row.ref.version}</strong>
      <b>{usageLabel[row.state]}</b><small>{row.label}</small>
      {row.method && <p>{row.method}</p>}{row.boundary && <small>限制 · {row.boundary}</small>}{row.evidence && <small>原版 · {row.evidence}</small>}
      {row.check && <small>本次核对 · {row.check}</small>}{row.applied && <p>{row.applied}</p>}{row.proof && <p>{row.proof}</p>}</div>)}
  </details>;
}

type Input = ExperienceText & {learners:string[];authorIds:string[];enabled:boolean};
type Edit = { source:ExperienceSource; initial:Input; original?:ProjectExperience; candidate?:ExperienceDraft };
const editing=(p:ProjectExperience):Edit=>({source:p.source,initial:p,original:p});

function Person({bot,id}:{bot?:StudioBot;id:string}) {
  const name=bot?.name ?? "原成员 "+id.slice(-6);
  return <span className="gw-person"><BotAvatar botId={null} name={name} avatar={bot?.avatar} size={19}/>{name}</span>;
}

function ExperienceDialog(props: Scope & {from?:Source;close():void}) {
  const {link,workspaceId,botId,from,close}=props;
  const {list,error:loadError,reload}=useLibrary({link,workspaceId,botId});
  const [directory,setDirectory]=useState<StateSnapshot>();
  const [edit,begin]=useState<Edit>();
  const [error,fail]=useState("");
  const [filter,search]=useState("");
  const [busy,block]=useState(false);
  const bots=useBots(link);
  const project=directory?.workspaces.find(w=>w.id===workspaceId);
  const people=project?bots.filter(b=>b.enabled && botCanSeeProject(b,project)):[];
  useEffect(()=>{
    let stale=false;
    void (async()=>{
      const current=await call(link,"GET /api/state");
      if(!stale) setDirectory(current);
      if (!from) return;
      const revision=from.revision ?? (await call(link,"POST /api/outcomes/library/preview",{},from)).revision;
      const candidate=await call(link,"POST /api/experiences/draft",{},{...from,revision});
      if (!stale) begin({source:candidate.source,candidate,initial:{...candidate,learners:[],authorIds:[],enabled:true}});
    })().catch(e=>{if(!stale)fail(errorText(e));});
    return ()=>{stale=true;};
  },[link.url,link.token,workspaceId,from?.entryId,from?.taskId,from?.revision]);
  const records=list?.records.filter(p=>(p.title+" "+p.topics.join(" ")+" "+p.method+" "+p.label).toLowerCase().includes(filter.toLowerCase())) ?? [];
  async function openSource(p:ProjectExperience) {
    try {
      const latest=await call(link,"POST /api/outcomes/library/preview",{},p.source);
      if(latest.revision!==p.source.revision) throw new Error("来源已经变化，不能把当前文件当作原来的版本。");
      await window.amo?.openOutcome?.({...p.source,orderedIds:[p.source.entryId]});
    } catch(e) { fail(errorText(e)); }
  }
  return <Modal portal busy={busy} className={`gw-dialog ex-dialog${edit ? " gw-work-studio" : ""}`} backdropClassName="ex-layer" closeOnBackdrop={false} label={edit?"留作经验":"项目经验"} onClose={close}>
    <header className="gw-studio-head">
      <span className="gw-head-badge" aria-hidden="true"><BookOpen size={17}/></span>
      <div className="gw-head-text">
        <strong>{edit ? edit.original ? "编辑项目经验" : "留作经验" : "项目经验"}</strong>
        <small>{project?.name ? `项目 · ${project.name}` : "沉淀可复用的项目做法与验证标准"}</small>
      </div>
      <button type="button" aria-label="关闭经验" disabled={busy} className="bot-icon-button" onClick={close}><X size={16}/></button>
    </header>
    {(error || loadError) && <p role="alert" className="form-error">{error||loadError}</p>}
    {directory && edit ? <ExperienceEditor key={(edit.original?.id ?? "new")+"/"+edit.original?.version} {...{link,edit,busy,block,directory,people}}
      back={()=>{if(from)close();else begin(undefined);}}
      saved={(value,stay)=>{reload(); if(stay)begin(editing(value));else if(from)close();else begin(undefined);}}/> :
      <div className="gw-body">{from || !list || !directory ? !error && !loadError && "正在核对来源…" : <>
        <input type="search" className="field" aria-label="搜索经验" value={filter} placeholder="搜索做法、适用关键词或来源" onChange={e=>search(e.target.value)}/>
        {!records.length && <small>暂无匹配的做法。打开成果或保存的结论，点「留作经验」。</small>}
        {records.map(p=><article className="ex-entry" key={p.id}>
          <header><strong>{p.title}</strong>
            <span className="ex-status-pill" data-state={p.sourceUnavailable?"unavailable":p.enabled?"active":"disabled"}>v{p.version} · {p.sourceUnavailable?"来源失效，已停供":p.enabled?"使用中":"已停用"}</span>
          </header>
          <small className="ex-source-label">{p.label}</small><p>{p.method}</p>
          <div className="ex-tags"><small>适用</small>{p.topics.map(t=><span key={t} className="ex-tag">{t}</span>)}</div>
          {(p.authorIds.length > 0 || p.learners.some(k=>!p.authorIds.includes(k))) && <section className="ex-people">
            {p.authorIds.map(k=><small key={k} className="ex-person-chip"><Person bot={bots.find(b=>b.id===k)} id={k}/><span>参与作品</span></small>)}
            {p.learners.filter(k=>!p.authorIds.includes(k)).map(k=><small key={k} className="ex-person-chip"><Person bot={bots.find(b=>b.id===k)} id={k}/><span>已学习</span></small>)}
          </section>}
          <section className="ex-entry-actions"><button type="button" className="btn-ghost small" onClick={()=>begin(editing(p))}>查看与编辑</button>
            {window.amo?.openOutcome && !p.sourceUnavailable && <button type="button" className="btn-ghost small" onClick={()=>void openSource(p)}>查看来源版本</button>}
          </section>
        </article>)}
      </>}</div>}
  </Modal>;
}

function ExperienceEditor({link,edit,busy,block,directory,people,back,saved}:{link:HostLink;edit:Edit;busy:boolean;block(b:boolean):void;directory:StateSnapshot;
  people:readonly StudioBot[];back():void;saved(value:ProjectExperience,stay:boolean):void}) {
  const {initial,source,candidate,original}=edit;
  const [data,set]=useState(initial);
  const [tags,editTags]=useState(initial.topics.join("、"));
  const [error,fail]=useState("");
  const [create,creating]=useState(false),[skill,writing]=useState(false);
  const [operationId]=useState(()=>crypto.randomUUID());
  const authors=(candidate?.contributors ?? original?.contributors ?? []).map(b=>b.id);
  const bots=useBots(link);
  const keywords=tags.split(/[、,，;\n]+/u).map(s=>s.trim()).filter(Boolean);
  const patch=(p:Partial<Input>)=>set(current=>({...current,...p}));
  const canSave=!!data.method.trim() && !!data.title.trim() && !!keywords.length && !!data.check.trim();
  const changed=JSON.stringify(data)!==JSON.stringify(initial) || tags!==initial.topics.join("、");
  const fixedRoster=!!directory.workspaces.find(w=>w.id===source.workspaceId)?.allowedBotIds?.length;
  async function save(stay=false) {
    if(!canSave||busy)return;
    block(true);fail("");
    try {
      const result=await call(link,"POST /api/experiences/save",{},{
        operationId,source,expected:original?ref(original):undefined,title:data.title,method:data.method,boundary:data.boundary,
        topics:keywords,check:data.check,enabled:data.enabled,authorIds:data.authorIds,
        learners:data.learners,
      });
      showToast({text:"已保存项目经验，不改变原交付。"});
      saved(result,stay);
    } catch(e){fail(errorText(e));}
    finally {block(false);}
  }
  const related=candidate?.related ?? people.flatMap(b=>{
    const hits=keywords.filter(t=>t.length>=2 && (b.name+" "+b.purpose).includes(t));
    return hits.length ? [{id:b.id,reason:"职责匹配 "+hits.join("、")}] : [];
  });
  const label=original?.label ?? candidate?.label;
  const ordered=[...people].sort((a,b)=>Number(related.some(r=>r.id===b.id))-Number(related.some(r=>r.id===a.id)));
  return <>
    <div className="gw-studio-split">
      <div className="gw-studio-main">
        <div className="gw-summary ex-origin-banner"><strong>{label}</strong><small>{original?.evidence ?? candidate?.evidence}</small></div>
        <label className="gw-label gw-title-field"><span>经验标题</span><input className="field" value={data.title} maxLength={100} onChange={e=>patch({title:e.target.value})}/></label>
        <label className="gw-label"><span>要沿用的做法</span><textarea className="field" value={data.method} rows={4} maxLength={1400}
          placeholder="只保留你认可的部分" onChange={e=>patch({method:e.target.value})}/></label>
        <label className="gw-label"><span>限制与未验证项</span><textarea className="field" value={data.boundary} rows={2} maxLength={600}
          placeholder="哪些地方不能照搬？" onChange={e=>patch({boundary:e.target.value})}/></label>
        <label className="gw-label"><span>下次怎样检查</span><textarea className="field" value={data.check} rows={2} maxLength={600}
          placeholder="写明可观察的结果和证据" onChange={e=>patch({check:e.target.value})}/></label>
      </div>
      <aside className="gw-studio-rail" aria-label="触发与学习对象">
        <label className="gw-label"><span>适用关键词</span><input className="field" value={tags} placeholder="例如 近防炮、机枪散布" onChange={e=>editTags(e.target.value)}/>
          <small>新任务命中任一关键词时提供。使用具体词语，以免影响同项目的其他工作。</small></label>
        {original && <label className="gw-tree-card"><input type="checkbox" checked={data.enabled} onChange={e=>patch({enabled:e.target.checked})}/>
          <span className="gw-tree-copy"><strong>启用此经验</strong><small>停用后不再主动提供给新任务</small></span></label>}
        {!!authors.length && <details><summary>关联原版参与作品（可选）</summary><small>仅勾选实际对这一部分有贡献的成员。</small>
          {authors.map(id=><label key={id} className="gw-tree"><input type="checkbox" checked={data.authorIds.includes(id)}
            onChange={()=>patch({authorIds:toggle(data.authorIds,id)})}/><Person id={id} bot={bots.find(b=>b.id===id)}/></label>)}
        </details>}
        <section className="ex-learn"><strong>教给已有机器人 · {data.learners.length} 人</strong><small>不选也可保存到项目。学习者不会获得原作成绩，修订或停用后旧引用失效。</small>
          <div className="gw-scroll">
          {ordered.map(b=><label key={b.id} className="gw-tree"><input type="checkbox" checked={data.learners.includes(b.id)}
            onChange={()=>patch({learners:toggle(data.learners,b.id)})}/><Person id={b.id} bot={b}/><small>{related.find(r=>r.id===b.id)?.reason}</small></label>)}
          {data.learners.filter(k=>!people.some(b=>b.id===k)).map(k=><button key={k} type="button" className="link-btn" onClick={()=>patch({learners:toggle(data.learners,k)})}>移除不可用成员 · {k.slice(-6)}</button>)}
          </div>
        </section>
        {original && <>
          <details><summary>修订记录 · {original.history.length}</summary>
            {original.history.map(p=><article className="ex-entry" key={p.version}><strong>v{p.version} · {p.title}</strong><p>{p.method}</p>
              <small>{p.check}</small><button type="button" className="link-btn" onClick={()=>{patch({title:p.title,method:p.method,check:p.check,boundary:p.boundary});editTags(p.topics.join("、"));}}>恢复内容到草稿</button></article>)}
          </details>
          <div className="ex-tools">
            <button className="btn-ghost small" disabled={fixedRoster || original.sourceUnavailable || !original.enabled || changed || busy} type="button" onClick={()=>creating(true)}>培养新机器人</button>
            {fixedRoster && <small>项目指定了接单名单，请教给已有的授权成员。</small>}
            <button className="btn-ghost small" disabled={original.sourceUnavailable || !original.enabled || changed || busy} type="button" onClick={()=>writing(true)}>起草项目技能</button>
            {changed && <small>先保存新版再导出</small>}
          </div>
        </>}
      </aside>
    </div>
    {error && <p role="alert" className="form-error">{error}</p>}
    <footer><button className="btn-ghost small" type="button" disabled={busy} onClick={back}>返回</button>
      {!original && <button className="btn-ghost small" type="button" disabled={!canSave||busy} onClick={()=>void save(true)}>保存并继续培养</button>}
      <button className="btn-primary" type="button" disabled={!canSave||busy||!!original&&!changed} onClick={()=>void save()}>保存经验</button></footer>
    {original && create && <BotCreation entry="blank" link={link} bots={bots} profiles={directory.profiles} workspaces={directory.workspaces}
      seed={{purpose:"负责"+keywords.join("、")+"相关工作。按项目经验检查已确认的做法，保留未测项。",workspaceId:source.workspaceId,
        preferences:{...DEFAULT_BOT_PREFERENCES,workProjectIds:[source.workspaceId]}}}
      training={original.title} onClose={()=>creating(false)} train={async draft=>{
        const {bot,record}=await call(link,"POST /api/experiences/train",{},{workspaceId:source.workspaceId,ref:ref(original),draft,operationId});
        saved(record,true);
        return bot;
      }} onBot={()=>{creating(false);showToast({text:"已创建机器人并关联本项目经验。"});}}/>}
    {original && skill && <SkillExport link={link} entry={original} people={people} close={()=>writing(false)}/>}
  </>;
}

function SkillExport({link,entry,people,close}:{link:HostLink;entry:ProjectExperience;people:readonly StudioBot[];close():void}) {
  const [slug,name]=useState("practice-"+entry.id.slice(0,8));
  const [botId,pick]=useState<string>();
  const [plan,preview]=useState<{markdown:string;path:string;revision:string}>();
  const [busy,lock]=useState(false),[error,fail]=useState("");
  async function execute() {
    if(busy)return;
    lock(true);fail("");
    try {
      const result=await call(link,"POST /api/experiences/skill",{},{workspaceId:entry.source.workspaceId,slug,botId,ref:ref(entry),confirm:plan?.revision});
      if (!result.saved) preview(result);
      else { showToast({text:result.attached?"已创建项目技能并挂载。":"已创建项目技能。"}); close(); }
    } catch(e){fail(errorText(e));preview(undefined);}
    finally {lock(false);}
  }
  return <Modal portal label="起草项目技能" backdropClassName="ex-extra" className={`gw-dialog ex-skill-dialog${plan ? " gw-work-studio" : ""}`} onClose={close} busy={busy}>
    <header className="gw-studio-head">
      <span className="gw-head-badge" aria-hidden="true"><FileCode2 size={17}/></span>
      <div className="gw-head-text">
        <strong>起草项目技能</strong>
        <small>{plan ? "确认目标路径与 SKILL.md 内容后正式写入仓库" : "将项目经验封装为团队可复用的 .agents/skills 技能"}</small>
      </div>
      <button type="button" aria-label="关闭" disabled={busy} className="bot-icon-button" onClick={close}><X size={16}/></button>
    </header>
    <div className={plan ? "gw-studio-split" : "gw-body"}>
      <div className={plan ? "gw-studio-rail ex-skill-config" : "ex-skill-stack"}>
        <div className="gw-summary gw-notice">写入项目 <code>.agents/skills</code>，其他使用该项目的人和工具也可能读取。挂载后需要工作目录包含此文件，且渠道支持该技能。停用经验不会删除已导出的技能。</div>
        <label className="gw-label"><span>技能名称</span><input className="field" value={slug} disabled={!!plan} onChange={e=>name(e.target.value)}/></label>
        <section className="ex-learn"><strong>同时挂载给一位机器人（可选）</strong><div className="gw-scroll">{people.map(b=><label key={b.id} className="gw-tree"><input type="checkbox"
          checked={b.id===botId} disabled={!!plan} onChange={()=>pick(b.id===botId?undefined:b.id)}/><Person bot={b} id={b.id}/></label>)}</div></section>
      </div>
      {plan && <div className="gw-studio-main ex-skill-result">
        <div className="ex-skill-path" title={plan.path}><FolderGit2 size={14} aria-hidden="true"/><code>{plan.path}</code></div>
        <div className="gw-preview-box gw-review-message ex-skill-preview"><span className="gw-preview-label">SKILL.md 预览</span><pre>{plan.markdown}</pre></div>
      </div>}
    </div>
    {error && <p role="alert" className="form-error">{error}</p>}
    <footer className="gw-studio-foot"><button className="btn-ghost" disabled={busy} type="button" onClick={()=>plan?preview(undefined):close()}>{plan?"返回修改":"取消"}</button>
      <button className="btn-primary" disabled={busy||!slug} type="button" onClick={()=>void execute()}>{plan?"确认写入":"预览技能"}</button></footer>
  </Modal>;
}
