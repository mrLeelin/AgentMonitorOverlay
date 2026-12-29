import { useState } from "react";
import { ArrowRight, Bot, ChevronRight, Folder, Layers, MessageCirclePlus, Pencil, Plus, Search, X, type LucideIcon } from "lucide-react";
import { Bar, Empty, IconButton, Sheet } from "./controls.js";
import { alive, belongs, boardLabels, type Card, type Connection } from "./model.js";
import { CardGlyph, Entry, has, kindIcons, MList, SelectComputer, Sessions, useAction, type Hub } from "./hub.js";
import { BotEditor, GroupEditor } from "./Robot.js";
export type DirectoryKind="project"|"topic"|"bot";
const names={project:"项目",topic:"专题",bot:"机器人"};
const summary={project:"暂无项目，请先在电脑上添加项目",topic:"暂无专题，创建后可在这里管理多个项目的任务",bot:"暂无机器人，可在这里新建助手并分配工作"};
export function Directory({hub,kind}:{hub:Hub;kind:DirectoryKind}){
  const [peer,pick]=useState(""),[query,search]=useState(""),[create,compose]=useState<"topic"|"bot"|"group">();
  const [find,toggle]=useState(false);
  const connections=hub.connections.filter(c=>!peer||c.peer.id===peer);
  const available=connections.filter(c=>c.data?.directory?.personal&&alive(c));
  const grants=available.filter(c=>kind==="topic"?has(c,"organize"):has(c,"configureBots")&&c.data?.directory?.botsEnabled);
  const list=hub.cards.filter(c=>(c.kind===kind||kind==="bot"&&c.kind==="group")&&(!peer||c.connection.peer.id===peer)&&
    [c.title,c.summary,c.project,c.connection.peer.name].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  const filtered=list.filter(c=>c.kind===kind).sort((a,b)=>{
    if(kind!=="project")return 0;
    const isCommon=(row:Card)=>!!row.connection.data?.catalog?.projects.find(p=>p.common&&p.id===row.entityId);
    return Number(isCommon(a))-Number(isCommon(b));
  });
  const groups=list.filter(c=>c.kind==="group");
  const Icon=kindIcons[kind];
  const multi=connections.length>1;
  return <>
    <header className="rw-mast"><div className="rw-expand"><h1>{names[kind]}</h1>
      <small>{filtered.filter(c=>!c.connection.data?.catalog?.projects.find(p=>c.kind==="project"&&p.id===c.entityId&&p.common)).length} 个{names[kind]} · {connections.length} 台电脑</small>
    </div><IconButton name={"搜索"+names[kind]} icon={Search} onClick={()=>{toggle(!find);search("");}} flag={find}/></header>
    {find&&<div className="rw-search"><Search size={17}/><input aria-label={"搜索"+names[kind]} autoFocus placeholder={"查找"+names[kind]} value={query} onChange={e=>search(e.target.value)}/><IconButton icon={X} name="关闭搜索" onClick={()=>{toggle(false);search("");}}/></div>}
    {hub.connections.length>1&&<div className="rw-filters"><select aria-label="筛选电脑" value={peer} onChange={e=>pick(e.target.value)}><option value="">全部电脑</option>{hub.connections.map(c=><option key={c.peer.id} value={c.peer.id}>{c.peer.name} · {c.peer.address}</option>)}</select></div>}
    <div className="rw-scroll rw-board hub-directory">
      {connections.map(c=>c.error||!c.data?.directory?.personal||kind==="bot"&&!c.data.directory.botsEnabled?
        <div className="hub-tip" key={c.peer.id}><b>{c.peer.name}</b><p>{c.error||(!c.data?.directory?"升级电脑端到配套版本后可使用完整工作台。":!c.data.directory.personal?
          "当前仅限指定项目。在电脑「设备连接 → 调整权限」选择「我的设备」，确认后即可查看全部项目、专题和机器人。":"电脑端已关闭 Bots，请在电脑的功能开关中启用。")}</p></div>:null)}
      {groups.length>0&&<><h3>机器人团队</h3>{groups.map(g=><Entry key={g.key} row={g} hub={hub} detail={(multi?g.connection.peer.name+" · ":"")+g.group!.memberIds.length+" 位成员"}/>)}</>}
      {kind==="bot"&&<h3>我的机器人</h3>}
      {filtered.map(row=>{
        const related=hub.cards.filter(t=>belongs(t,row)&&!t.task?.archived);
        const tasks=related.filter(t=>t.kind==="task");
        const active=tasks.filter(t=>t.task?.column!=="done");
        const running=tasks.filter(t=>t.running>0).length;
        const waiting=tasks.filter(t=>t.pending.length).length+(row.bot?.waiting||0);
        const detail=row.bot?[row.bot.enabled?"已启用":"已暂停",row.connection.data?.catalog?.profiles.find(p=>p.id===row.bot?.profileId)?.name??"默认渠道",row.project].join(" · "):
          row.kind==="topic"?row.section!.workspaceIds.map(id=>row.connection.data?.catalog?.projects.find(p=>p.id===id)?.name).filter(Boolean).join("、")||"暂未关联项目":
          (related.filter(t=>t.kind==="topic").length+" 个专题 · "+related.filter(t=>t.kind==="bot").length+" 个机器人");
        return <button key={row.key} className="hub-card" data-kind={row.kind} onClick={()=>hub.open(row)}>
          <span className="hub-title"><CardGlyph row={row} size={21}/>
            <span className="rw-expand"><strong>{row.title}</strong><small>{multi?row.connection.peer.name+" · ":""}{detail}</small></span><ChevronRight size={17}/></span>
          <span className="hub-count"><span>{tasks.length} 个任务</span>{row.bot?<span>{row.bot.open} 项待办</span>:<span>未完成 {active.length}</span>}
            {running>0&&<span className="live">{running} 执行中</span>}{waiting>0&&<span className="hub-attention">{waiting} 待处理</span>}</span>
          {!!tasks.length&&<span className="hub-progress" aria-label={"完成 "+(tasks.length-active.length)+" 个任务"}><i style={{width:(100*(1-active.length/tasks.length))+"%"}}/></span>}
        </button>;
      })}
      {!list.length&&<Empty icon={Icon} title={query?"未找到匹配内容":"暂无"+names[kind]} hint={query?"更换关键词或电脑再试。":summary[kind]}/>}
      {kind==="bot"&&grants.length>0&&<button className="rw-link" onClick={()=>compose("group")}><Plus size={17}/>创建机器人团队</button>}
      {kind!=="project"&&available.length>0&&!grants.length&&<p className="rw-hint">需要电脑授权「{kind==="topic"?"管理任务、专题与事项":"配置机器人和团队"}」才能创建和编辑。</p>}
    </div>
    {kind!=="project"&&grants.length>0&&<button className="rw-fab" onClick={()=>compose(kind)}><Plus size={19}/>新建{names[kind]}</button>}
    {create==="topic"&&<TopicEditor hub={hub} targets={grants} close={()=>compose(undefined)}/>}
    {create==="bot"&&<BotEditor hub={hub} targets={grants} close={()=>compose(undefined)}/>}
    {create==="group"&&<GroupEditor hub={hub} targets={grants} close={()=>compose(undefined)}/>}
  </>;
}

export function TopicEditor({targets,hub,close,card,project}:{targets:Connection[];hub:Hub;close:()=>void;card?:Card;project?:string}){
  const [pc,pick]=useState(targets[0]?.peer.id);
  const [title,rename]=useState(card?.title||""), [description,describe]=useState(card?.summary||"");
  const [ids,choose]=useState(card?.section?.explicit??(project?[project]:[]));
  const c=targets.find(t=>t.peer.id===pc);
  const {run,busy,error}=useAction(hub);
  const projects=c?.data?.catalog?.projects.filter(w=>!w.common)??[];
  return <Sheet title={card?"编辑专题":"新建专题"} close={close}>
    <form className="rw-form" onSubmit={e=>{
      e.preventDefault();if(!c||busy||!title.trim())return;
      void run(c,card?{type:"editTopic",id:card.entityId,title,description,workspaceIds:ids}:{type:"createTopic",title,workspaceIds:ids},()=>{close();hub.message(card?"已保存专题":"已创建专题");});
    }}>
      {!card&&targets.length>1&&<SelectComputer targets={targets} value={pc!} choose={id=>{pick(id);choose([]);}}/>}
      <label>专题名称<input value={title} onChange={e=>rename(e.target.value)} maxLength={100} placeholder="例如，移动端验收"/></label>
      {card&&<label>说明<textarea value={description} onChange={e=>describe(e.target.value)} maxLength={2000}/></label>}
      <MList label="常用项目" value={ids} items={projects} change={choose}/>
      <small>专题里的任务也会自动关联其所属项目。</small>
      {error&&<p className="rw-alert">{error}</p>}
      <button className="rw-primary" disabled={!title.trim()||!c||busy}>保存专题</button>
    </form>
  </Sheet>;
}

export function FolderPage({hub,card}:{hub:Hub;card:Card}){
  const [edit,setEdit]=useState(false);
  const [column,filter]=useState("");
  const c=card.connection, topic=card.kind==="topic";
  const related=hub.cards.filter(t=>belongs(t,card)&&t.key!==card.key);
  const tasks=related.filter(t=>t.kind==="task"&&!t.task?.archived);
  const archived=related.filter(t=>t.kind==="task"&&t.task?.archived);
  const projects=hub.cards.filter(t=>t.kind==="project"&&belongs(card,t));
  const isCommon=!!c.data?.catalog?.projects.find(w=>w.id===card.entityId)?.common;
  const canOrganize=has(c,"organize")&&c.data?.directory?.personal;
  const personal=c.data?.directory?.personal;
  return <div className="rw-layer">
    <Bar back={hub.back} title={card.title} sub={c.peer.name+" · "+(topic?"专题":"项目")}>
      {topic&&canOrganize&&<IconButton name="编辑专题" icon={Pencil} onClick={()=>setEdit(true)}/>}
    </Bar>
    <div className="rw-scroll rw-board hub-folder">
      {c.error&&<p className="rw-alert">{c.error}，当前只显示缓存。</p>}
      {card.summary&&<p className="hub-desc">{card.summary}</p>}
      {topic&&<div className="hub-tags">{projects.map(p=><button key={p.key} onClick={()=>hub.open(p)}><Folder size={15}/>{p.title}</button>)}</div>}
      {topic&&personal&&<>
        <h3>专题会话<span>{card.sessions.length}</span></h3>
        <Sessions card={card} hub={hub}/>
        {has(c,"create")&&<button className="rw-link" onClick={()=>hub.start({card})}><MessageCirclePlus size={17}/>新建专题会话</button>}
      </>}
      {!topic&&<>
        <h3>专题</h3>
        {related.filter(t=>t.kind==="topic").map(t=><Entry hub={hub} row={t} key={t.key} detail={t.section?.workspaceIds.length+" 个关联项目"}/>)}
        {canOrganize&&!isCommon&&<button className="rw-link" onClick={()=>setEdit(true)}><Layers size={17}/>新建专题</button>}
        {related.some(t=>t.kind==="bot")&&<><h3>项目机器人</h3>{related.filter(t=>t.kind==="bot").map(t=><Entry hub={hub} row={t} key={t.key} detail={t.bot?.enabled?"已启用":"已暂停"}/>)}</>}
      </>}
      <h3>{topic?"专题任务":"项目任务"}<span>{tasks.length}</span></h3>
      <div className="hub-tags">{[["","全部"],...Object.entries(boardLabels)].map(([key,name])=><button key={key} aria-pressed={column===key} onClick={()=>filter(key!)}>{name} {tasks.filter(t=>!key||t.task?.column===key).length}</button>)}</div>
      {tasks.filter(t=>!column||t.task?.column===column).map(t=><Entry hub={hub} row={t} key={t.key}/>)}
      {!tasks.length&&<p className="rw-hint">还没有任务，创建后会自动出现在这里。</p>}
      {archived.length>0&&<details><summary>已归档任务 · {archived.length}</summary>{archived.map(t=><Entry hub={hub} row={t} key={t.key}/>)}</details>}
    </div>
    {(has(c,"create")||canOrganize)&&<button className="rw-fab" onClick={()=>hub.start({computer:c.peer.id,workspaceId:card.workspaceId,topicId:topic?card.entityId:undefined})}><Plus size={18}/>新建任务</button>}
    {edit&&<TopicEditor hub={hub} targets={[c]} card={topic?card:undefined} project={topic?undefined:card.entityId} close={()=>setEdit(false)}/>}
  </div>;
}
