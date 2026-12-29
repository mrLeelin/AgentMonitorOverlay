import { useEffect, useRef, useState } from "react";
import { BookOpen, Check, Download, FilePlus2, History, Puzzle, Search, Upload, X } from "lucide-react";
import { type SkillCatalog, type LibraryDetail, type LibraryChange, type LibraryList, type LibraryKind, type StudioBot, type LibraryProject } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { Modal } from "../lib/Modal.js";
import { showToast } from "../lib/toast.js";
import { BotAvatar } from "./BotAvatar.js";
import { useBots } from "./roster.js";
import "./botLibrary.css";

const states={active:"已生效",draft:"待确认",conflict:"待裁定"};
const err=(e:unknown)=>e instanceof Error ? e.message : String(e);
type Seed={text:string; source:string; title?:string;origin?:{groupId:string;postId:string}};
type Initial={kind:LibraryKind; workspaceId?:string; entryId?:string; seed?:Seed; botId?:string};
type Props={link:HostLink; initial:Initial; close():void};
const labelOf=(kind:LibraryKind)=>kind==="skill"?"技能库":"知识库";
export function LibraryEntryPoint({link,workspaceId,rail,botId}:{link:HostLink;workspaceId?:string;rail?:boolean;botId?:string}){
  const [open,set]=useState<Initial>();
  return <><div className={"bl-entry"+(rail?" rail":"")+(botId?" profile":"")}>
    {(["knowledge","skill"] as const).map(kind=><button type="button" key={kind} title={labelOf(kind)} aria-label={labelOf(kind)}
      onClick={()=>set({kind,workspaceId,botId})} className={rail?"nav-rail-btn":"btn-ghost small"}>
      {kind==="knowledge"?<BookOpen size={15}/>:<Puzzle size={15}/>}{!rail&&labelOf(kind)}
    </button>)}
  </div>{open&&<LibraryDialog link={link} initial={open} close={()=>set(undefined)}/>}</>;
}

export function LibraryDialog({link,initial,close}:Props){
  const [kind,setKind]=useState(initial.kind);
  const [scope,setScope]=useState(initial.workspaceId??"all");
  const [query,search]=useState("");
  const [debounced,filter]=useState("");
  const [offset,page]=useState(0);
  const [active,select]=useState(initial.entryId??"");
  const [comparison,compare]=useState<{old:LibraryDetail;next:Extract<LibraryChange,{action:"create"}>}>();
  const [seed,create]=useState(initial.seed);
  const [error,fail]=useState("");
  const [status,notify]=useState("");
  const [busy,block]=useState(false);
  const [dirty,mark]=useState(!!initial.seed);
  const [generation,remount]=useState(0);
  const [discard,ask]=useState<{go:()=>void}>();
  const [external,showExternal]=useState(false);
  const file=useRef<HTMLInputElement>(null);
  const bots=useBots(link);
  const selectedBot=bots.find(b=>b.id===initial.botId);
  const [list,,reload]=useLiveResource<LibraryList|null>({
    initial:null,reset:false,
    load:async()=>{ const result=await call(link,"POST /api/bot-library/list",{},{
      kind,workspaceId:scope==="all"?undefined:scope||null,botId:initial.botId,query:debounced,offset,
    }); return result; },
    reloadOn:e=>["bot-library.changed","workspace.upserted","workspace.removed","bots.changed","data.purged"].includes(e.type),
    onError:e=>fail(err(e)),
  },[link.url,link.token,kind,scope,initial.botId,debounced,offset]);
  const id=active || list?.entries[0]?.id;
  const [detail,,refresh]=useLiveResource<LibraryDetail|null>({
    initial:null,reset:true,load:id&&!seed&&!external ? async()=>{
      const value=await call(link,"GET /api/bot-library/:id",{id});
      if(value.kind!==kind||initial.botId&&(value.workspaceId&&!list?.projects.some(w=>w.id===value.workspaceId)||kind==="skill"&&!value.botIds.includes(initial.botId))){
        select("");return null;
      }
      return value;
    }:null,
    reloadOn:e=>!dirty&&e.type==="bot-library.changed",
    onError:e=>{if(!busy)fail(err(e));}
  },[link.url,link.token,id,!!seed,external]);
  useEffect(()=>{const timer=setTimeout(()=>filter(query.trim()),180);return()=>clearTimeout(timer);},[query]);
  useEffect(()=>{if(list && offset && !list.entries.length)page(Math.max(0,offset-40));},[list,offset]);
  function leave(go:()=>void){ if(busy)return; if(dirty)ask({go}); else go(); }
  function reset(){fail("");notify("");compare(undefined);create(undefined);select("");page(0);showExternal(false);mark(false);remount(k=>k+1);}
  function pin(flag:boolean){if(flag&&id&&!seed)select(id);mark(flag);}
  async function save(cmd:LibraryChange) {
    if(busy)return;
    block(true);fail("");
    try {
      if(cmd.action==="create"&&cmd.kind==="skill"&&cmd.source.startsWith("导入副本")){
        const existing=await call(link,"POST /api/bot-library/list",{},{kind:"skill",workspaceId:cmd.workspaceId,query:cmd.title});
        const key=(s:string)=>s.trim().normalize("NFKC").toLowerCase().replace(/\s+/g," ");
        const match=existing.entries.find(item=>key(item.title)===key(cmd.title));
        if(match){
          const old=await call(link,"GET /api/bot-library/:id",{id:match.id});
          compare({old,next:cmd});return;
        }
      }
      const res=await call(link,"POST /api/bot-library/change",{},cmd);
      mark(false); create(undefined);compare(undefined);
      if(cmd.action==="remove"||cmd.action==="assign"&&initial.botId&&!cmd.botIds.includes(initial.botId)) {select("");fail("");}
      else { select(res.id);if(cmd.action==="create"){setScope(cmd.workspaceId??"");page(0);search("");filter("");} }
      reload();if(cmd.action!=="remove"&&cmd.action!=="create")refresh();
      notify(cmd.action==="remove"?"已删除":cmd.action==="create"&&cmd.kind==="skill"?"已保存草稿":cmd.action==="assign"?"已保存分配":"已更新"+labelOf(kind));
    } catch(e){ fail(err(e)); }
    finally { block(false); }
  }
  async function importFile(f:File){
    if(f.size>128000) {fail("文件过大，正文最多 32000 字。");return;}
    const text=await f.text();
    if(!text.trim() || text.length>32000 || text.includes("\0")) { fail("请选择 1 到 32000 字的 Markdown 文本。");return; }
    const title=(text.match(/^name:\s*([^\r\n]+)/m)?.[1]??text.match(/^#\s+([^\r\n]+)/m)?.[1]??f.name.replace(/\.md$/i,"")).trim();
    reset();create({title:title.slice(0,100),text,source:"导入副本 · "+f.name});mark(true);
  }
  const skill=kind==="skill";
  const closeDialog=()=>{if(discard)ask(undefined);else leave(close);};
  return <Modal portal label={labelOf(kind)} className="bl-library" onClose={closeDialog} busy={busy} closeOnBackdrop={false}>
    <header className="bl-top">
      <div className="bl-tabs">{(["knowledge","skill"] as const).map(k=>
        <button key={k} type="button" aria-pressed={kind===k} onClick={()=>{if(kind!==k)leave(()=>{reset();setKind(k);search("");filter("");});}}>
          {k==="skill"?<Puzzle size={16}/>:<BookOpen size={16}/>}{labelOf(k)}</button>)}</div>
      {selectedBot&&<span className="bl-person"><BotAvatar botId={null} name={selectedBot.name} avatar={selectedBot.avatar} size={21}/>{selectedBot.name} · {skill?"已分配":"可访问范围"}</span>}
      {status&&<small role="status">{status}</small>}
      <div className="bl-actions">
        {!initial.botId && <><button type="button" className="btn-ghost small" onClick={()=>leave(()=>file.current?.click())}><Upload size={14}/>导入 {skill?"SKILL.md":"Markdown"}</button>
        <input hidden ref={file} type="file" accept=".md,text/markdown" onChange={e=>{const f=e.target.files?.[0];e.target.value="";if(f)void importFile(f).catch(e=>fail(err(e)));}}/>
        <button type="button" className="btn-primary small" onClick={()=>leave(()=>{reset();create({text:"",source:"本人填写"});})}><FilePlus2 size={15}/>{skill?"新建技能":"新建知识"}</button></>}
        <button type="button" className="bot-icon-button" aria-label="关闭资料库" onClick={closeDialog}><X size={17}/></button>
      </div>
    </header>
    {discard&&<div className="bl-notice" role="alert">有未保存的编辑。
      <button type="button" className="btn-ghost small" onClick={()=>ask(undefined)}>继续编辑</button>
      <button type="button" className="btn-ghost small" onClick={()=>{ask(undefined);mark(false);discard.go();}}>放弃编辑</button>
    </div>}
    {error&&<div className="bl-notice form-error" role="alert">{error}<button type="button" className="link-btn" onClick={()=>leave(()=>{reset();reload();refresh();})}>重新读取</button></div>}
    <div className="bl-layout">
      <aside className="bl-index">
        <select className="field" aria-label="资料范围" value={scope} onChange={e=>{const next=e.target.value;leave(()=>{reset();setScope(next);});}}>
          <option value="all">全部范围</option><option value="">公共</option>
          {list?.projects.map(w=><option key={w.id} value={w.id}>{w.name}</option>)}
        </select>
        {!skill&&!initial.botId&&list?.projects.filter(p=>p.id===scope).map(project=><RecordSwitch key={project.id} {...{link,project}}/>)}
        <div className="bl-search"><Search size={14}/><input aria-label="搜索资料" placeholder="搜索标题或正文" value={query} disabled={dirty||!!seed} maxLength={300}
          onChange={e=>{search(e.target.value);page(0);if(!dirty)select("");}}/></div>
        {skill&&<button className="bl-ext" type="button" aria-pressed={external} onClick={()=>leave(()=>{reset();showExternal(!external);})}>外部技能 · 查看来源</button>}
        <div className="bl-index-count">{skill?"AMO 技能":"知识条目"}{list?" · "+list.total:""}</div>
        <div className="bl-rows">{list?.entries.map(e=><button key={e.id} type="button" data-testid="library-entry" aria-current={!external&&!seed&&id===e.id}
          onClick={()=>leave(()=>{reset();page(offset);select(e.id);})}>
          <strong>{e.title}</strong><small>{list.projects.find(p=>p.id===e.workspaceId)?.name??"公共"} · v{e.version}<span data-state={e.state}>{states[e.state]}</span></small>
        </button>)}
        {list&&!list.entries.length&&<p>{query?"没有匹配的条目":"此范围暂无条目"}</p>}</div>
        {list&&list.total>40&&<footer><button className="link-btn" disabled={!offset} onClick={()=>leave(()=>{page(offset-40);select("");})}>上一页</button> {offset+1}–{offset+list.entries.length} <button className="link-btn" disabled={offset+40>=list.total} onClick={()=>leave(()=>{page(offset+40);select("");})}>下一页</button></footer>}
      </aside>
      <section className="bl-detail">
      {external ? <ExternalSkills link={link} workspaceId={scope==="all"?undefined:scope||undefined}
        onImport={initial.botId?undefined:value=>{reset();create(value);mark(true);}}/> :
        comparison?<article className="bl-content"><h2>对比同名技能</h2>
          <p>{comparison.old.title} · 确认后保存为新草稿，重新验证前暂停使用。</p>
          <div className="bl-diff"><div><b>AMO · v{comparison.old.version}</b><pre>{comparison.old.versions[0]?.text}</pre></div>
            <div><b>导入内容</b><pre>{comparison.next.text}</pre></div></div>
          <div className="bl-actions"><button className="btn-ghost small" type="button" onClick={()=>{create(comparison.next);compare(undefined);setScope(comparison.next.workspaceId??"");}}>返回编辑</button>
            {comparison.old.versions[0]?.text===comparison.next.text.trim()?<span>内容相同，无需更新</span>:
              <button className="btn-primary small" type="button" disabled={busy}
                onClick={()=>void save({action:"revise",id:comparison.old.id,revision:comparison.old.revision,text:comparison.next.text,source:comparison.next.source})}>保存为新草稿</button>}</div>
        </article> :
        seed && list ? <EntryEditor key={generation} {...{seed,kind,list,busy,save,mark}} scope={scope==="all"?"choose":scope} cancel={()=>leave(reset)}/> :
        detail && list && detail.id===id && detail.kind===kind ? <EntryView key={generation+":"+id+":"+detail.revision} {...{bots,detail,list,busy,save,leave}} mark={pin}/> :
        <div className="bl-blank">{skill?<Puzzle size={32}/>:<BookOpen size={32}/>}<h3>{list&&!id?"暂无"+labelOf(kind).slice(0,-1):"正在读取…"}</h3>
        <p>{skill?"将常用工作方法保存到 AMO，确认后分配给机器人。":"在这里保留已确认的项目规则和依据。删除来源团队不会删除这些资料。"}</p></div>}
      </section>
    </div>
  </Modal>;
}

export function RecordSwitch({link,project}:{link:HostLink;project:LibraryProject}) {
  const [busy,set]=useState(false);
  return <label className="bl-record" title="只记录本人发出的完整指令，例子为记住：规则名=内容。不会额外调用模型。">
    <input type="checkbox" checked={project.autoRecord} disabled={busy} onChange={async e=>{
      set(true);
      try { await call(link,"PUT /api/bot-library/projects/:id",{id:project.id},{autoRecord:e.target.checked}); }
      catch(error){showToast({text:err(error),error:true});}finally{set(false);}
    }}/>自动记录项目决定
    {project.autoRecord&&<small>仅识别「记住：规则名=内容」</small>}
  </label>;
}

type Editing = {list:LibraryList; busy:boolean; save(cmd:LibraryChange):Promise<void>; mark(flag:boolean):void};
function EntryEditor({seed,kind,scope,list,busy,save,mark,cancel,base}:Editing&{
  seed:Seed;kind:LibraryKind;scope:string;cancel():void;base?:LibraryDetail;
}) {
  const [title,rename]=useState(seed.title??"");
  const [text,write]=useState(seed.text);
  const [source,cite]=useState(seed.source);
  const [project,choose]=useState(scope);
  const skill=kind==="skill";
  const ready=!busy && project!=="choose" && !!title.trim() && !!text.trim() && !!source.trim()
    && (!project||list.projects.some(p=>p.id===project));
  function submit(draft=false){
    if(!ready)return;
    if(base) void save({action:"revise",id:base.id,revision:base.revision,text,source});
    else void save({action:"create",kind,title,text,source,workspaceId:project||null,draft,origin:seed.origin});
  }
  return <div className="bl-editor" onChange={()=>mark(true)}>
    <h2>{base?"编辑版本":skill?"新建技能":"新建知识"}</h2>
    <div className="bl-fields">
      <label>名称<input className="field" readOnly={!!base} aria-label="条目名称" autoFocus={!base} maxLength={100} value={title} onChange={e=>rename(e.target.value)}/></label>
      <label>适用范围<select className="field" aria-label="适用范围" disabled={!!base} value={project} onChange={e=>choose(e.target.value)}>
        <option value="choose" disabled>请选择</option><option value="">公共</option>
        {list.projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
    </div>
    {project===""&&<small className="bl-warn">公共资料可跨项目使用。保存前请删去私聊、密钥和项目内部内容。</small>}
    <label className="bl-writing">{skill?"SKILL.md · 写明适用条件、操作步骤及检查方法":"正文 · 写明结论及理由"}
      <textarea className="field" aria-label="条目正文" value={text} maxLength={32000} onChange={e=>write(e.target.value)}/></label>
    <label>{base?"变更原因和来源":"依据或来源"}<input className="field" aria-label="条目来源" value={source} maxLength={480} onChange={e=>cite(e.target.value)}/></label>
    <footer><small>{skill?"保存后需要重新验证。仅保存文本，不运行脚本。":text.length+" / 32000"}</small>
      <button className="btn-ghost small" type="button" disabled={busy} onClick={cancel}>取消</button>
      {!skill&&!base&&<button className="btn-ghost small" type="button" disabled={!ready} onClick={()=>submit(true)}>存为草稿</button>}
      <button className="btn-primary small" type="button" disabled={!ready} onClick={()=>submit()}>{skill?"保存草稿":base?"保存新版本":"确认保存"}</button>
    </footer>
  </div>;
}

function exportDocument(detail:LibraryDetail) {
  const a=document.createElement("a");
  a.download=detail.kind==="skill"?"SKILL.md":detail.title.replace(/[^\p{L}\p{N}_-]/gu,"-")+".md";
  const body=detail.versions[0]!.text;
  const markdown=detail.kind==="skill" && !/^---\r?\n/.test(body)
    ? "---\nname: "+JSON.stringify(detail.title)+"\ndescription: "+JSON.stringify(body.split("\n")[0]!.slice(0,200))+"\n---\n\n"+body : body;
  a.href=URL.createObjectURL(new Blob([markdown],{type:"text/markdown;charset=utf-8"}));
  a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000);
}

function EntryView({bots,detail:d,list,busy,save,mark,leave}:Editing&{bots:readonly StudioBot[];detail:LibraryDetail;leave(go:()=>void):void}){
  const [editing,edit]=useState(false);
  const [remove,confirm]=useState(false);
  const [validated,check]=useState(false);
  const [members,pick]=useState(d.botIds);
  const skill=d.kind==="skill";
  const project=list.projects.find(p=>p.id===d.workspaceId);
  const base={id:d.id,revision:d.revision};
  const current=d.versions[0]!;
  if(editing)return <EntryEditor {...{list,busy,save,mark}} kind={d.kind} scope={d.workspaceId??""} base={d}
    seed={{title:d.title,text:current.text,source:""}} cancel={()=>leave(()=>{mark(false);edit(false);})}/>;
  const eligible=bots.filter(b=>b.enabled && (!project||(!project.allowedBotIds?.length||project.allowedBotIds.includes(b.id)) &&
    (!b.preferences?.workProjectIds||b.preferences.workProjectIds.includes(project.id))));
  const modified=members.length!==d.botIds.length || members.some(id=>!d.botIds.includes(id));
  const users=bots.filter(b=>d.botIds.includes(b.id));
  return <article className="bl-content">
    <div className="bl-content-head">
      <small>{project?.name??"公共"} · v{d.version} · <span data-state={d.state}>{states[d.state]}</span></small>
      <div className="bl-actions">
        <button type="button" className="btn-ghost small" onClick={()=>exportDocument(d)}><Download size={14}/>导出</button>
        {d.state!=="conflict"&&<button type="button" className="btn-ghost small" disabled={busy||modified} onClick={()=>edit(true)}>编辑</button>}
        <button type="button" className="btn-ghost small" disabled={busy||modified} onClick={()=>confirm(!remove)}>删除</button>
      </div>
    </div>
    <h2>{d.title}</h2>
    <small>{d.source} · {new Date(current.at).toLocaleString()}</small>
    {d.sourceUnavailable&&<small>原群消息已不可用，已确认的内容和依据仍保留。</small>}
    {remove&&<div className="bl-notice" role="alert">
      <span>将永久删除所有版本。{skill?"已关联 "+users.length+" 个机器人，删除后不再提供此技能。":"历史引用将失效。"}</span>
      <button type="button" className="btn-ghost small" onClick={()=>confirm(false)}>取消</button>
      <button type="button" className="btn-ghost small bl-warn" disabled={busy} onClick={()=>void save({...base,action:"remove"})}>确认删除</button>
    </div>}
    {d.candidate ? <>
      <p className="bl-warn">同名规则有不同内容，裁定前暂停引用正文。</p>
      <div className="bl-diff"><div><b>原规则 · v{d.version}</b><small>{d.source}</small><pre>{current.text}</pre>
        <button type="button" className="btn-ghost small" disabled={busy} onClick={()=>void save({...base,action:"keep"})}>保留原规则</button></div>
      <div><b>新说法</b><small>{d.candidate.source}</small><pre>{d.candidate.text}</pre>
        <button type="button" className="btn-primary small" disabled={busy} onClick={()=>void save({...base,action:"accept"})}>采用新版本</button></div></div></> :
      <pre>{current.text}</pre>}
    {d.state==="draft"&&<div className="bl-notice">
      <label><input type="checkbox" checked={validated} onChange={e=>check(e.target.checked)}/>{skill?"我已验证步骤和检查方法":"我已核对依据与适用范围"}</label>
      <button type="button" className="btn-primary small" disabled={!validated||busy} onClick={()=>void save({...base,action:"publish"})}><Check size={14}/>确认生效</button></div>}
    {skill&&<section className="bl-assign"><h3>分配给机器人</h3>
      <small>{d.state==="active"?"仅在匹配任务时提供说明，不会改变执行权限。":"草稿暂不参与任务。确认后恢复已有分配。"}</small>
      <div className="bl-grid">{bots.filter(b=>eligible.includes(b)||d.botIds.includes(b.id)).map(b=>
        <label key={b.id} className="bl-person"><input type="checkbox" disabled={busy||d.state!=="active"||!eligible.includes(b)&&!members.includes(b.id)}
          checked={members.includes(b.id)} onChange={e=>{
            const next=e.target.checked?[...members,b.id]:members.filter(x=>x!==b.id);
            pick(next);mark(next.length!==d.botIds.length||next.some(id=>!d.botIds.includes(id)));
          }}/><BotAvatar botId={null} name={b.name} avatar={b.avatar} size={22}/>{b.name}{!eligible.includes(b)&&"（不可用）"}</label>)}</div>
      {!eligible.length&&<small>该范围没有可分配的机器人。</small>}
      {modified&&<button type="button" className="btn-primary small" disabled={busy} onClick={()=>void save({...base,action:"assign",botIds:members})}>保存分配</button>}
    </section>}
    {d.versions.length>1&&<details className="bl-history"><summary><History size={14}/> 历史版本 · 最近 {d.versions.length} 版</summary>
      {d.versions.slice(1).map(v=><details key={v.version}><summary>v{v.version} · {v.source} · {new Date(v.at).toLocaleString()}</summary><pre>{v.text}</pre>
        <button type="button" className="btn-ghost small" disabled={busy||!!d.candidate||modified}
          onClick={()=>void save({...base,action:"restore",version:v.version})}>恢复 v{v.version} 为新{skill?"草稿":"版本"}</button></details>)}
    </details>}
  </article>;
}

function ExternalSkills({link,workspaceId,onImport}:{link:HostLink;workspaceId?:string;onImport?:(seed:Seed)=>void}){
  const [error,fail]=useState("");
  const [busy,block]=useState(false);
  async function importSkill(path:string){
    block(true);
    try {
      const result=await call(link,"POST /api/bot-library/skill-file",{},{workspaceId,path});
      onImport?.({text:result.text,title:result.name.slice(0,100),source:("导入副本 · "+path).slice(0,480)});
    }catch(e){fail(err(e));}finally{block(false);}
  }
  const [filter,search]=useState("");
  const [catalog,,reload]=useLiveResource<SkillCatalog|null>({
    initial:null,reset:true,load:()=>call(link,"GET /api/skills",{},undefined,workspaceId?{workspaceId}:undefined),
    onError:e=>fail(err(e))
  },[link.url,link.token,workspaceId]);
  return <article className="bl-content"><h2>外部技能</h2>
    <p>在机器人设置中引用原件，可跟随外部更新。用上方「导入 SKILL.md」保存独立副本。扫描结果不代表每个渠道均已启用。</p>
    <input className="field" aria-label="筛选外部技能" placeholder="搜索外部技能" value={filter} onChange={e=>search(e.target.value)}/>
    {error&&<p role="alert">{error} <button type="button" className="link-btn" onClick={()=>{fail("");reload();}}>重试</button></p>}
    {catalog?.sources.map(s=>{
      const matches=s.skills.filter(t=>t.name.toLowerCase().includes(filter.toLowerCase()));
      return <details key={s.id} className="bl-history" open={!!filter&&!!matches.length}><summary>{s.name} · {s.exists?matches.length:"目录不可用"}</summary>
        <small>{s.root}</small>
        {matches.map(t=><p key={t.path}><b>{t.name}</b>　{t.description}<small>{t.path} {t.diagnostics.join(" · ")}</small>
          {onImport&&<button type="button" disabled={busy} className="btn-ghost small" onClick={()=>void importSkill(t.path)}>导入为 AMO 技能</button>}</p>)}
      </details>;
    })}
  </article>;
}
