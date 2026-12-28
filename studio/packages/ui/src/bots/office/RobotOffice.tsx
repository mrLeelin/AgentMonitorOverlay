import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BotGroup, StudioBot } from "@amo-studio/protocol";
import { ArrowLeft, ArrowUpRight, Building2, ChevronLeft, ChevronRight, Footprints, Layers, Minus, Moon, Plus, Power, RotateCcw, ScanFace, Sun, Tags, Users, X } from "lucide-react";
import type { ViewContext } from "../../shell/views.js";
import { call, type HostLink } from "../../host/client.js";
import { useLiveResource } from "../../host/live.js";
import { TaskModelPill } from "../../lib/TaskModels.js";
import { modelBadge } from "../../lib/task-models.js";
import { BotAvatar } from "../BotAvatar.js";
import { BotGroupDialog } from "../BotGroupDialog.js";
import { statusLabels, useBotActivity } from "../BotActivity.js";
import type { BotNavStatus } from "../botNavStatus.js";
import { currentWork, stepText } from "../workDisplay.js";
import { RunClock, WorkProgress } from "../WorkThread.js";
import { openStation } from "../botSurface.js";
import { activeDiscussion, encodeLayout, planTrips, roomsFor, type Discussion, type Resident } from "./layout.js";
import { mountScene, type SceneState } from "./scene.js";
import { useOfficeEvidence } from "./evidence.js";
import "./office.css";

type Props = {
  context: ViewContext; rows: { bot: StudioBot; status: BotNavStatus }[]; groups: readonly BotGroup[];
  bots: readonly StudioBot[]; exit(): void;
};
const colors = ["#ffac41","#5598ff","#33c8a7","#ff7964","#ab85ea","#5cbec9"];
const slotOrder = [5,6,1,2,4,7,0,3];
const face = (bot:StudioBot,size=24) => <BotAvatar botId={null} avatar={bot.avatar} name={bot.name} size={size}/>;
const homeKey = (id:string) => "amo.office.home."+id;
function preferred(id:string) {
  try { return localStorage.getItem(homeKey(id)) ?? ""; } catch { return ""; }
}

function useHomes(link:HostLink, bots:readonly StudioBot[], groups:readonly BotGroup[], online:boolean) {
  const [layout,setLayout] = useState<{key:string;homes:Map<string,string>}>();
  const [failure,setFailure] = useState("");
  const [revision,reload] = useState(0);
  const memo = useRef(new Map<string,string>());
  const key=JSON.stringify([bots.map(b=>b.id),groups.map(g=>[g.id,g.memberIds]),online,revision]);
  useEffect(()=>{
    if(!online)return;
    let stale=false;
    const ids=bots.map(b=>b.id);
    for(const id of ids) if(!memo.current.has(id)) memo.current.set(id,preferred(id));
    setFailure("");
    void call(link,"POST /api/internal-plugins/robot-office/layout",{},{
      members:encodeLayout(ids,groups,memo.current)
    }).then(reply=>{
      if(stale)return;
      const homes=new Map<string,string>();
      for(const seat of reply.seats){
        const id=ids[Number(seat.id)]!;
        const home=seat.group===""?"":groups[Number(seat.group)]!.id;
        homes.set(id,home);
        if(home){
          try { localStorage.setItem(homeKey(id),home); } catch { /* In-memory seating still works. */ }
        }
      }
      memo.current=homes;setLayout({key,homes});
    }).catch((err:unknown)=>{if(!stale)setFailure(err instanceof Error?err.message:"暂时无法分配工位");});
    return ()=>{stale=true};
  },[link.url,link.token,key]);
  function choose(id?:string,group?:string){
    if(id&&group)memo.current.set(id,group);
    reload(v=>v+1);
  }
  return {homes:layout?.key===key?layout.homes:null,choose,failure};
}

// Only keep identities of active replies. Never feed conversation text to the scene or layout worker.
function GroupActivity({link,group,report}:{link:HostLink;group:BotGroup;report:(d:Discussion)=>void}) {
  const sessions=useRef(new Set<string>());
  const [active]=useLiveResource<Discussion|null>({
    initial:null,reset:true,
    load:async()=>{
      const posts=await call(link,"GET /api/bot-groups/:id/posts",{id:group.id});
      sessions.current=new Set(posts.flatMap(p=>p.replies.flatMap(r=>r.sessionId ? [r.sessionId] : [])));
      return activeDiscussion(group,posts);
    },
    onError:()=>report({group:group.id,ids:[]}),
    reloadOn:e=>e.type==="bot-group-posts.changed"&&e.groupId===group.id ||
      e.type==="session.upserted"&&sessions.current.has(e.session.id),
    reloadDelay:160,
  },[link.url,link.token,group.id,JSON.stringify(group.memberIds)]);
  useEffect(()=>{report(active??{group:group.id,ids:[]})},[active,group.id]);
  return null;
}

function Floor({names,state,select,image,owner,failed,handle}:{
  names:string[];state:SceneState;select(id:string):void;image?:string;owner?:string;
  failed():void;handle:{current:ReturnType<typeof mountScene>|null};
}) {
  const canvas=useRef<HTMLCanvasElement>(null);
  const current=useRef(state);
  useLayoutEffect(()=>{current.current=state});
  useLayoutEffect(()=>{
    try {
      const scene=mountScene(canvas.current!,names,()=>current.current,select,failed);
      handle.current=scene;
      return ()=>{handle.current=null;scene.dispose()};
    } catch { failed(); }
  },[]);
  useLayoutEffect(()=>{
    const scene=handle.current;
    if(!scene||!image||!owner)return;
    const img=new Image();
    img.onload=()=>{if(img.naturalWidth&&img.naturalHeight)scene.preview(owner,img)};
    img.src=image;
    return ()=>{img.onload=null;scene.preview("")};
  },[image,owner]);
  return <canvas tabIndex={0} className="world" aria-label="办公室三维场景" ref={canvas}/>;
}

export default function RobotOffice({context,rows,bots,groups,exit}:Props) {
  const {link,state,online,setView}=context;
  const connected=online!==false;
  const {detail}=useBotActivity();
  const {homes,choose,failure}=useHomes(link,bots,groups,connected);
  const [mode,view]=useState<SceneState["mode"]>("全景");
  const [level,setLevel]=useState(0),[zone,enter]=useState(-1);
  const [selected,select]=useState<string>(),[follow,track]=useState<string>();
  const [drawer,show]=useState(false),[filter,filterBy]=useState<BotNavStatus>();
  const [night,darken]=useState(false),[tags,toggle]=useState(true),[lost,fail]=useState(false);
  const [editing,edit]=useState<string>();
  const [disableError,setDisableError]=useState(""),[stopping,setStopping]=useState(false);
  const [talks,update]=useState<Discussion[]>([]);
  const [clock,tick]=useState(0);
  const handle=useRef<ReturnType<typeof mountScene>|null>(null);
  const root=useRef<HTMLElement>(null);
  const rooms=homes?roomsFor(bots.map(b=>b.id),groups,homes):[];
  const levels=Math.max(1,Math.ceil(rooms.length/3));
  const page=Math.min(level,levels-1);
  const visible=rooms.slice(page*3,page*3+3);
  const names=visible.map(r=>r.name);
  const directory=new Map(rows.map(row=>[row.bot.id,row]));
  const tasks=new Map(state.tasks.filter(t=>!t.archivedAt).map(t=>[t.id,t]));
  const work=(id:string)=>connected?currentWork(detail.work?.[id]):undefined;
  const residents:Resident[]=visible.flatMap((room,index)=>room.seats.map((id,n)=>{
    const {status}=directory.get(id)!;
    const card=work(id),task=card&&tasks.get(card.taskId);
    const color=colors[Array.from(id).reduce((h,c)=>h*31+c.charCodeAt(0)>>>0,0)%colors.length]!;
    return {id,slot:index*8+slotOrder[n]!,color,status,group:room.group,caption:statusLabels[status],
      title:card?.title??"",project:card?.project??"",lead:!!task?.lead,review:card?.activity==="review"&&status==="review"};
  }));
  const focus=residents.find(r=>r.id===follow)??residents.find(r=>r.status==="help"||r.review)??residents[0];
  const structure=JSON.stringify([page,names,residents.map(r=>[r.id,r.slot])]);
  const person=selected?directory.get(selected)?.bot:undefined;
  const card=person&&work(person.id),task=card&&tasks.get(card.taskId);
  const proof=useOfficeEvidence(link,connected&&homes?task:undefined);
  const panel=!!person||drawer||!!editing;
  const available=connected&&!!homes&&!lost;
  const activeGroups=groups.filter(g=>visible.some(r=>r.group===g.id));
  useEffect(()=>{if(!available)update([])},[available]);
  useEffect(()=>{
    if(!available)return;
    const timer=window.setInterval(()=>{if(!document.hidden)tick(v=>v+1)},12000);
    return ()=>window.clearInterval(timer);
  },[available]);
  const idle=residents.filter(r=>r.status==="idle");
  const rest=idle.length&&clock%3===1?idle[Math.floor(clock/3)%idle.length]?.id:undefined;
  const trips=planTrips(residents,visible,talks.filter(t=>activeGroups.some(g=>g.id===t.group&&t.ids.every(id=>g.memberIds.includes(id)))),rest);
  const scene:SceneState={mode,zone,night,tags,panel,focus:focus?.id,rows:residents,trips};
  const unresolved=rows.filter(r=>r.status==="help"||r.status==="review");
  function close(){show(false);select(undefined);filterBy(undefined)}
  function list(status?:BotNavStatus){select(undefined);filterBy(status);show(true)}
  function navigate(next:SceneState["mode"],room=-1){
    close();view(next);enter(room);root.current?.focus();
  }
  function find(id:string){
    const index=rooms.findIndex(r=>r.seats.includes(id));
    if(index<0)return;
    setLevel(Math.floor(index/3));track(id);navigate("跟拍");
  }
  function go(next:number){setLevel(next);navigate("全景")}
  useEffect(()=>{
    if(!connected){close();edit(undefined)}
  },[connected]);
  useEffect(()=>{
    if(selected&&!person)close();
    if(homes&&zone>=visible.length)enter(-1);
  },[selected,person,zone,homes,visible.length]);
  useEffect(()=>{
    function escape(e:KeyboardEvent){
      if(e.key!=="Escape"||editing||e.defaultPrevented)return;
      if(panel)close();else if(mode!=="全景"||zone>=0)navigate("全景");
    }
    window.addEventListener("keydown",escape);
    return ()=>window.removeEventListener("keydown",escape);
  },[panel,editing,mode,zone]);
  async function disable(){
    setStopping(true);setDisableError("");
    try{await call(link,"PUT /api/internal-plugins/:id",{id:"robot-office"},{action:"disable"});exit()}
    catch(err){setDisableError(err instanceof Error?err.message:"停用失败");setStopping(false)}
  }

  return <section className="robot-office" data-testid="robot-office" ref={root} tabIndex={-1} data-night={night}>
    {available&&<>
      {activeGroups.map(g=><GroupActivity key={g.id} group={g} link={link} report={d=>update(old=>[...old.filter(item=>item.group!==d.group),d])}/>)}
      <div className="ro-stage" key={structure}>
        <Floor names={names} state={scene} select={id=>select(id)} image={proof.image} owner={person?.id} failed={()=>fail(true)} handle={handle}/>
        {visible.map((room,i)=><button hidden type="button" data-room key={i} aria-label={"进入 "+room.name} className="ro-zone" onClick={()=>navigate("全景",i)}>
          <strong>{room.name}</strong><small>{room.members.length} 人 · {room.seats.length} 席</small><ArrowUpRight size={15}/>
        </button>)}
        {residents.map(r=>{
          const bot=directory.get(r.id)!.bot;
          return <button hidden key={r.id} type="button" data-resident data-status={r.status} className="ro-tag"
            title={bot.name+" · "+r.caption} aria-label={"查看工位 "+bot.name} onClick={()=>select(bot.id)}>
            {face(bot)}<strong>{bot.name}</strong><small>{trips.get(r.id)?.kind==="meeting"?"群聊中":trips.get(r.id)?.kind==="visit"?"跨群回复":r.caption}</small>
          </button>;
        })}
      </div>
    </>}
    <header className="ro-header">
      <button aria-label="返回团队总览" title="返回团队总览" onClick={exit}><ArrowLeft/><span>机器人办公室</span></button>
      {available&&<div className="ro-modes">{(["全景","跟拍","漫游"] as const).map((m,i)=><button key={m} aria-label={m}
        disabled={!focus&&m==="跟拍"} aria-pressed={mode===m} onClick={()=>navigate(m,m==="漫游"?zone:-1)}>
        {i===0?<Layers/>:i===1?<ScanFace/>:<Footprints/>}{m}</button>)}</div>}
      <button aria-label="群组与工位" disabled={!connected} onClick={()=>list()}><Users/><span>群组与工位</span>{bots.length}</button>
    </header>
    {!available&&<div className="ro-empty" role="status">
      <Building2 size={30}/>
      <b>{!connected?"已断开连接，暂停展示工作内容":failure|| (lost?"三维视图不可用，可从列表查看工位":"正在安排工位…")}</b>
      {connected&&(lost||failure)&&<button onClick={()=>{fail(false);choose()}}>重试</button>}
    </div>}
    {available&&!panel&&<>
      <div className="ro-info">
        {levels>1&&<div className="ro-level"><button disabled={!page} aria-label="上一层" onClick={()=>go(page-1)}><ChevronLeft/></button>{page+1} / {levels} 层
          <button disabled={page+1>=levels} aria-label="下一层" onClick={()=>go(page+1)}><ChevronRight/></button></div>}
        {zone>=0?<button onClick={()=>navigate("全景")}><ArrowLeft/>{visible[zone]?.name}</button>:mode==="跟拍"&&focus?
          <button onClick={()=>select(focus.id)}>{face(directory.get(focus.id)!.bot)}{directory.get(focus.id)!.bot.name} · {focus.caption}</button>:
          <strong>{bots.length} 位机器人 · {groups.length} 个群组</strong>}
        {unresolved.length>0&&<div>{(["help","review"] as const).map(s=>{
          const count=unresolved.filter(r=>r.status===s).length;
          return count?<button key={s} data-status={s} onClick={()=>list(s)}>{statusLabels[s]} {count}</button>:null;
        })}</div>}
      </div>
      <div className="ro-tip">{!bots.length?"前往团队总览添加机器人":mode==="漫游"?"WASD 移动 · 拖动转向 · E 查看工位":mode==="跟拍"?"跟随当前成员 · 点名牌切换工位":"点击群名进入房间 · 拖动旋转 · 滚轮缩放"}</div>
      <div className="ro-tools">
        {mode!=="漫游"&&<><button aria-label="缩小" onClick={()=>handle.current?.zoomBy(-.14)}><Minus/></button><button aria-label="放大" onClick={()=>handle.current?.zoomBy(.14)}><Plus/></button></>}
        <button aria-pressed={tags} aria-label="显示名牌" title="显示名牌" onClick={()=>toggle(!tags)}><Tags/></button>
        <button aria-pressed={night} aria-label="夜间灯光" title="夜间灯光" onClick={()=>darken(!night)}>{night?<Sun/>:<Moon/>}</button>
        <button aria-label="复位视角" title="复位视角" onClick={()=>handle.current?.reset()}><RotateCcw/></button>
      </div>
    </>}
    {(person||drawer)&&<><div className="ro-mask" onClick={close}/>
      <aside className="ro-panel" role="dialog" aria-label={person?"机器人工位":"群组与工位"}>
        <div className="ro-heading"><strong>{person?"机器人工位":filter?statusLabels[filter]:"群组与工位"}</strong><button autoFocus aria-label="关闭面板" onClick={close}><X/></button></div>
        {person?<><h2>{face(person,38)}{person.name}<small>{statusLabels[directory.get(person.id)!.status]}</small></h2>
          <p>{person.purpose||"暂无职责说明"}</p>
          <TaskModelPill model={modelBadge({profileId:person.profileId,options:{model:person.model??undefined,effort:person.effort??undefined,fast:person.fast??undefined}},state.profiles)}/>
          <h3>主工位</h3>
          <div className="ro-choices">
            {groups.filter(g=>g.memberIds.includes(person.id)).map(g=><button key={g.id} aria-pressed={homes?.get(person.id)===g.id}
              onClick={()=>choose(person.id,g.id)}>{g.name}</button>)}
            {!groups.some(g=>g.memberIds.includes(person.id))&&"公共办公区"}
          </div>
          {card?<section className="ro-card">
            <small>{card.project} · {card.status} <RunClock card={card}/></small>
            <h3>{card.title}</h3><WorkProgress card={card}/><p>{stepText(card)}</p>
            {proof.loading&&<p>正在核对交付版本…</p>}
            {proof.image&&<img src={proof.image} alt="当前交付的图片快照"/>}
            {proof.summary&&<p><b>交付说明</b>　{proof.summary}</p>}
            {proof.verification&&<p><b>验证记录</b>　{proof.verification}</p>}
            {task&&<button onClick={()=>setView({kind:"task",taskId:task.id,back:{kind:"bots"},nav:Date.now()})}>打开原任务<ArrowUpRight/></button>}
          </section>:<p>暂无可展示的负责卡片</p>}
          <div className="ro-choices">
            <button disabled={!available} onClick={()=>find(person.id)}><ScanFace/>跟拍</button>
            <button onClick={()=>openStation(person.id,"待办与任务")}>全部工作</button>
            <button disabled={!person.enabled} onClick={()=>setView({kind:"bots",botId:person.id,chat:"empty-home"})}>聊天</button>
          </div>
          <button className="ro-wide" onClick={()=>list()}>查看群组与工位</button>
        </>:<>
          {!filter&&<>
            <p>每位机器人只有一个主工位，可加入多个群组。未入群的成员在公共办公区。走动与休息为动画，工作状态以名牌为准。</p>
            <button className="ro-wide" onClick={()=>edit("new")}><Plus/>新建群组</button>
            {groups.map(g=><div className="ro-group" key={g.id}>
              <button onClick={()=>setView({kind:"bots",groupId:g.id})}>{g.name} · {g.memberIds.length} 人<ArrowUpRight/></button>
              <button onClick={()=>edit(g.id)}>管理成员</button></div>)}
            <h3>全部成员 · {bots.length}</h3>
          </>}
          {rows.filter(r=>!filter||r.status===filter).map(({bot,status})=><button className="ro-member" key={bot.id} onClick={()=>select(bot.id)}>
            {face(bot,30)}<strong>{bot.name}</strong><small data-status={status}>{statusLabels[status]}</small><ChevronRight/></button>)}
          {!filter&&<button className="ro-wide" disabled={stopping} onClick={()=>void disable()}><Power/>停用办公室插件</button>}
          {disableError&&<p role="alert">{disableError}</p>}
        </>}
      </aside></>}
    {editing&&(editing==="new"||groups.some(g=>g.id===editing))&&<BotGroupDialog bots={bots} link={link} group={groups.find(g=>g.id===editing)}
      onClose={()=>edit(undefined)} onSaved={()=>{edit(undefined);close();go(0)}}/>}
  </section>;
}
