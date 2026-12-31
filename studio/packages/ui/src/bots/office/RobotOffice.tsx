import { movableDialog } from "../../lib/dialogMove.js";
import { shellColor } from "./robot.js";
import { bays, bossZone, cafeZone, galleryZone, seatsPerBay } from "./floor.js";
import { companyProgress, officeCovers, officeTime, personality } from "./life.js";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BotGroup, StudioBot } from "@amo-studio/protocol";
import { ArrowLeft, ArrowUpRight, Building2, Cat, ChevronRight, ClipboardCheck, Clock, Footprints, Layers, ListChecks, MapPin, MessageCircle, Monitor, Moon, Plus, Power, ScanFace, Sun, Sunset, Tags, Users, X } from "lucide-react";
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
import { activeDiscussion, breakGroup, encodeLayout, mealGroup, planTrips, roomsFor, type BreakGroup, type Discussion, type Resident } from "./layout.js";
import { mountScene, type SceneState } from "./scene.js";
import { useOfficeEvidence } from "./evidence.js";
import { OfficePurpose } from "./OfficePurpose.js";
import "./office.css";

type Props = {
  context: ViewContext; rows: { bot: StudioBot; status: BotNavStatus }[]; groups: readonly BotGroup[];
  bots: readonly StudioBot[]; exit(): void;
};
const slotOrder = [1,0,2,4,3,5];
const covers=Object.values(import.meta.glob<string>("./office-*.webp",{eager:true,query:"?url&no-inline",import:"default"}));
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

function Floor({names,state,select,image,owner,failed,handle,leaveWalk}:{
  names:string[];state:SceneState;select(id:string):void;image?:string;owner?:string;
  failed():void;leaveWalk():void;handle:{current:ReturnType<typeof mountScene>|null};
}) {
  const canvas=useRef<HTMLCanvasElement>(null);
  const current=useRef(state);
  useLayoutEffect(()=>{current.current=state});
  useLayoutEffect(()=>{
    try {
      const scene=mountScene(canvas.current!,names,()=>current.current,select,failed,leaveWalk);
      handle.current=scene;
      return ()=>{handle.current=null;scene.dispose()};
    } catch { failed(); }
  },[]);
  useLayoutEffect(()=>{
    if(state.mode!=="漫游"||state.panel)return;
    const scene=handle.current;
    scene?.lockMouse();
    return ()=>scene?.releaseMouse();
  },[state.mode,state.panel]);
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
  const [hour,setHour]=useState(()=>new Date().getHours());
  const [override,setLight]=useState<SceneState["light"]>();
  const clock=officeTime(hour);
  const light=override??clock.light;
  const growth=useMemo(()=>companyProgress(state.tasks),[state.tasks]);
  const [toy,toss]=useState(0);
  const [pet,invite]=useState<{id:string;until:number}>();
  const restRound=useRef(0);
  const night=light==="night";
  const [tags,toggle]=useState(true),[lost,fail]=useState(false);
  const [editing,edit]=useState<string>();
  const [disableError,setDisableError]=useState(""),[stopping,setStopping]=useState(false);
  const [talks,update]=useState<Discussion[]>([]);
  const [rest,setRest]=useState<BreakGroup>();
  const idle=useRef<string[]>([]);
  const handle=useRef<ReturnType<typeof mountScene>|null>(null);
  const root=useRef<HTMLElement>(null);
  const rooms=homes?roomsFor(bots.map(b=>b.id),groups,homes):[];
  const levels=Math.max(1,Math.ceil(rooms.length/bays.length));
  const page=Math.min(level,levels-1);
  const visible=rooms.slice(page*bays.length,(page+1)*bays.length);
  const names=visible.map(r=>r.name);
  const directory=new Map(rows.map(row=>[row.bot.id,row]));
  const tasks=new Map(state.tasks.filter(t=>!t.archivedAt).map(t=>[t.id,t]));
  const work=(id:string)=>connected?currentWork(detail.work?.[id]):undefined;
  const residents:Resident[]=visible.flatMap((room,index)=>room.seats.map((id,n)=>{
    const {status}=directory.get(id)!;
    const card=work(id),task=card&&tasks.get(card.taskId);
    const color=shellColor(id);
    return {id,slot:index*seatsPerBay+slotOrder[n]!,color,status,group:room.group,caption:statusLabels[status],
      title:card?.title??"",project:card?.project??"",lead:!!task?.lead,review:card?.activity==="review"&&status==="review"};
  }));
  const focus=residents.find(r=>r.id===follow)??residents.find(r=>r.status==="help"||r.review)??residents[0];
  const structure=JSON.stringify([page,names,residents.map(r=>[r.id,r.slot])]);
  const person=selected?directory.get(selected)?.bot:undefined;
  const coverByBot=useMemo(()=>officeCovers(bots.map(bot=>bot.id),covers),[bots]);
  const cover=person&&coverByBot.get(person.id);
  const memberships=person?groups.filter(g=>g.memberIds.includes(person.id)):[];
  const card=person&&work(person.id),task=card&&tasks.get(card.taskId);
  const proof=useOfficeEvidence(link,connected&&homes?task:undefined);
  const panel=!!person||drawer||!!editing;
  const available=connected&&!!homes&&!lost;
  const activeGroups=groups.filter(g=>visible.some(r=>r.group===g.id));
  useEffect(()=>{if(!available)update([])},[available]);
  useEffect(()=>{
    const sync=()=>setHour(new Date().getHours());
    const timer=window.setInterval(sync,15000);
    document.addEventListener("visibilitychange",sync);
    return ()=>{clearInterval(timer);document.removeEventListener("visibilitychange",sync)};
  },[]);
  useEffect(()=>{
    if(!pet)return;
    const timer=window.setTimeout(()=>invite(undefined),Math.max(0,pet.until-Date.now()));
    return ()=>clearTimeout(timer);
  },[pet]);
  useLayoutEffect(()=>{idle.current=residents.filter(r=>r.status==="idle").map(r=>r.id)});
  useEffect(()=>{
    setRest(undefined);
    invite(undefined);
    if(!available)return;
    let tick=0;
    let meal:BreakGroup|undefined;
    const timer=window.setInterval(()=>{
      if(document.hidden)return;
      if(tick%9===0){
        const round=Math.floor(tick/9);
        if(clock.lunch){
          meal=mealGroup(idle.current,round);
          setRest({...meal,ids:meal.ids.slice(0,1)});
        }else{
          const group=breakGroup(idle.current,round);
          if(round%6===1&&group.ids.length)group.pet=group.ids.pop();
          setRest(group);
        }
      }
      if(tick%9===1&&meal)setRest(old=>old?.lunch?meal:old);
      if(tick%9===(clock.lunch?7:6))setRest(undefined);
      tick++;
    },4000);
    return ()=>window.clearInterval(timer);
  },[available,structure,clock.lunch]);
  const lastTrips=useRef<SceneState["trips"]>(new Map());
  const breaks=pet?{...(rest??{ids:[],round:0}),pet:pet.id}:rest;
  const trips=planTrips(residents,visible,talks.filter(t=>activeGroups.some(g=>g.id===t.group&&t.ids.every(id=>g.memberIds.includes(id)))),breaks,page,lastTrips.current);
  useLayoutEffect(()=>{lastTrips.current=trips});
  const boss=zone===bossZone;
  const visitors=residents.filter(r=>r.status==="help").length;
  const scene:SceneState={mode,zone,light,page,tags,panel,focus:focus?.id,rows:residents,trips,toy,growth};
  const unresolved=rows.filter(r=>r.status==="help"||r.status==="review");
  function close(){show(false);select(undefined);filterBy(undefined)}
  function list(status?:BotNavStatus){select(undefined);filterBy(status);show(true)}
  function navigate(next:SceneState["mode"],room=-1){
    close();view(next);enter(room);root.current?.focus();
  }
  function find(id:string){
    const index=rooms.findIndex(r=>r.seats.includes(id));
    if(index<0)return;
    setLevel(Math.floor(index/bays.length));track(id);navigate("跟拍");
  }
  function go(next:number){setLevel(next);navigate("全景")}
  function play(){
    toss(n=>n+1);
    const free=idle.current.filter(id=>!trips.has(id));
    const id=pet?.id??free[restRound.current++%Math.max(1,free.length)];
    if(id&&!clock.lunch)invite({id,until:Date.now()+22000});
    navigate("逗猫");
  }
  useEffect(()=>{
    if(!connected){close();edit(undefined)}
  },[connected]);
  useEffect(()=>{
    if(selected&&!person)close();
    if(homes&&zone<bossZone&&zone>=visible.length)enter(-1);
  },[selected,person,zone,homes,visible.length]);
  useEffect(()=>{
    function escape(e:KeyboardEvent){
      if(e.key!=="Escape"||editing||e.defaultPrevented)return;
      if(panel)close();else if(mode==="入座")navigate("全景",bossZone);else if(mode!=="全景"||zone>=0)navigate("全景");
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
        <Floor names={names} state={scene} select={id=>select(id)} image={proof.image} owner={person?.id} failed={()=>fail(true)} handle={handle} leaveWalk={()=>navigate("全景")}/>
        <button hidden type="button" data-cafe className="ro-zone" aria-label="进入 员工餐厅" onClick={()=>navigate("全景",cafeZone)}>
          <i style={{background:"#dc783a"}}/><strong>员工餐厅</strong>{clock.lunch&&<b>午餐中</b>}
        </button>
        <button hidden type="button" data-gallery className="ro-zone" aria-label="查看公司成长" onClick={()=>navigate("全景",galleryZone)}>
          <i style={{background:"#d9a336"}}/><strong>荣誉墙</strong><b>{growth.count}</b>
        </button>
        <button hidden type="button" data-boss className="ro-zone" aria-label="进入 老板办公室" onClick={()=>navigate("全景",bossZone)}>
          <i/><strong>老板办公室</strong>{visitors>0&&<b>{visitors}</b>}
        </button>
        {visible.map((room,i)=><button hidden type="button" data-room key={i} aria-label={"进入 "+room.name} className="ro-zone" title={`${room.name} · ${room.members.length} 人 · ${room.seats.length} 席`} onClick={()=>navigate("全景",i)}>
          <i style={{background:"#"+bays[i]!.color.toString(16).padStart(6,"0")}}/><strong>{room.name}</strong>
        </button>)}
        {residents.map(r=>{
          const bot=directory.get(r.id)!.bot;
          return <button hidden key={r.id} type="button" data-resident data-status={r.status} className="ro-tag"
            title={bot.name+" · "+r.caption} aria-label={"查看工位 "+bot.name} onClick={()=>select(bot.id)}>
            {face(bot)}<strong>{bot.name}</strong><small>{trips.get(r.id)?.kind==="meeting"?"群聊中":trips.get(r.id)?.kind==="visit"?"跨群回复":r.caption}</small>
          </button>;
        })}
        {mode==="漫游"&&!panel&&<span className="ro-aim" aria-hidden="true"/>}
      </div>
    </>}
    <header className="ro-header">
      <div className="ro-location">
        <button type="button" className="ro-back" aria-label="返回团队总览" title="返回团队总览" onClick={exit}><ArrowLeft aria-hidden="true"/>返回</button>
        <div className="ro-brand">
          <strong>AMO 办公大楼</strong><span>{page+1}F · {page?"研发中心":"综合办公层"}</span>
          <small>本层 {residents.length} 人 · {visible.length} 个工位岛 · 最多 {bays.length*seatsPerBay} 席</small>
        </div>
      </div>
      {available&&<div className="ro-modes" role="group" aria-label="视角">{(["全景","跟拍","漫游"] as const).map((m,i)=><button key={m} aria-label={m} title={m}
        disabled={!focus&&m==="跟拍"} aria-pressed={mode===m} onClick={()=>navigate(m,m==="漫游"?zone:-1)}>
        {i===0?<Layers/>:i===1?<ScanFace/>:<Footprints/>}<span>{m}</span></button>)}</div>}
      <div className="ro-actions">
        {available&&<div className="ro-time" role="group" aria-label="灯光">
          <button aria-pressed={!override} aria-label="跟随本机时间" title="跟随本机时间" onClick={()=>setLight(undefined)}><Clock/></button>
          <button aria-pressed={light==="morning"} aria-label="白天灯光" title="晴朗工作日" onClick={()=>setLight("morning")}><Sun/></button>
          <button aria-pressed={light==="sunset"} aria-label="黄昏灯光" title="下班黄昏" onClick={()=>setLight("sunset")}><Sunset/></button>
          <button aria-pressed={night} aria-label="夜间灯光" title="加班暖夜" onClick={()=>setLight("night")}><Moon/></button>
        </div>}
        <button aria-label="团队与工位" title="团队与工位" disabled={!connected} onClick={()=>list()}><Users/><span>团队与工位</span><b>{bots.length}</b></button>
        {available&&<button aria-label="回工位" title="让休息中的员工回工位" onClick={()=>{invite(undefined);setRest(undefined)}}><Monitor/><span>回工位</span></button>}
      </div>
    </header>
    {!available&&<div className="ro-empty" role="status">
      <Building2 size={30}/>
      <b>{!connected?"已断开连接，暂停展示工作内容":failure|| (lost?"三维视图不可用，可从列表查看工位":"正在安排工位…")}</b>
      {connected&&(lost||failure)&&<button onClick={()=>{fail(false);choose()}}>重试</button>}
    </div>}
    {available&&!panel&&<>
      <div className="ro-level"><small>电梯</small>
        {Array.from({length:levels},(_,i)=>levels-i-1).map(n=><button key={n} aria-pressed={n===page} title={`${n+1}F`}
          aria-label={n===page+1?"下一层":n===page-1?"上一层":`${n+1}F`} onClick={()=>go(n)}>{n+1}F</button>)}
      </div>
      <div className="ro-info">
        {mode==="逗猫"?<button onClick={()=>navigate("全景")}><ArrowLeft/>返回全景</button>:boss?<><button onClick={()=>navigate("全景")}><ArrowLeft/>老板办公室</button>
          {mode!=="漫游"&&<button className="ro-seat" onClick={()=>navigate(mode==="入座"?"全景":"入座",bossZone)}>{mode==="入座"?"离座":"入座"}</button>}
        </>:zone>=0?<button onClick={()=>navigate("全景")}><ArrowLeft/>{zone===cafeZone?"员工餐厅":zone===galleryZone?"荣誉墙":visible[zone]?.name}</button>:mode==="跟拍"&&focus?
          <button onClick={()=>select(focus.id)}>{face(directory.get(focus.id)!.bot)}{directory.get(focus.id)!.bot.name} · {focus.caption}</button>:
          <strong>{bots.length} 位机器人 · {groups.length} 个团队</strong>}
        {unresolved.length>0&&<div>{(["help","review"] as const).map(s=>{
          const count=unresolved.filter(r=>r.status===s).length;
          return count?<button key={s} data-status={s} onClick={()=>list(s)}>{statusLabels[s]} {count}</button>:null;
        })}</div>}
      </div>
      {zone===galleryZone&&mode==="全景"&&<div className="ro-growth" title="当前可见的本机已完成任务，不含机器人聊天">
        <strong>已完成 {growth.count} 项 · {growth.awards} 座奖杯</strong><span>{growth.next?"再完成 "+(growth.next-growth.count)+" 项点亮下一座":"已点亮全部奖杯"}</span>
      </div>}
      <div className="ro-tip">{mode==="逗猫"?"点击右下角小猫再次抛球 · Esc 返回":!bots.length?"前往团队总览添加机器人":mode==="漫游"?"WASD 移动 · 圆点对准机器人，左键或 E 查看工位 · Esc 退出":boss?
        (visitors?"本层 "+visitors+" 位需要你 · 点击来访者查看工作":"本层暂无来访 · 需要你时，机器人会来到桌前"):
        zone===cafeZone?"每天 12:00 至 13:00 · 空闲成员轮流来吃午餐":zone===galleryZone?"本机已完成任务 · 不含机器人聊天":
        mode==="跟拍"?"跟随当前成员 · 点名牌切换工位":"左键旋转 · 右键平移 · 点击房间或机器人查看详情"}</div>
      <div className="ro-tools">
        {mode!=="漫游"&&<button aria-label="逗猫" aria-pressed={mode==="逗猫"} title="逗猫 · 抛个小球" onClick={play}><Cat/></button>}
        {mode!=="漫游"&&mode!=="入座"&&<><button aria-label="缩小" onClick={()=>handle.current?.zoomBy(1.18)}>−</button><button aria-label="放大" onClick={()=>handle.current?.zoomBy(.85)}>+</button></>}
        <button aria-pressed={tags} aria-label="显示名牌" title="显示名牌" onClick={()=>toggle(!tags)}><Tags/></button>
        {mode!=="入座"&&<button aria-label="复位视角" title="复位视角" onClick={()=>handle.current?.reset()}>↺</button>}
      </div>
    </>}
    {(person||drawer)&&<><div className="ro-mask" onClick={close}/>
      <aside key={person?.id} ref={movableDialog} className="ro-panel" data-person={person?"":undefined} role="dialog" aria-label={person?"机器人工位":"团队与工位"}>
        <div data-dialog-grip="" className="ro-heading" style={cover?{backgroundImage:`url("${cover}")`}:undefined}>
          <strong>{person?<><Monitor/>机器人工位</>:filter?statusLabels[filter]:"团队与工位"}</strong>
          <button autoFocus aria-label="关闭面板" onClick={close}><X/></button>
        </div>
        {person?<>
          <h2 className="ro-identity">{face(person,68)}{person.name}<small data-status={directory.get(person.id)!.status}>{statusLabels[directory.get(person.id)!.status]}</small></h2>
          <div className="ro-profile">
            <OfficePurpose source={person.purpose}/>
            <section className="ro-card">
              <div className="ro-section-label"><ClipboardCheck/>当前任务{card&&<WorkProgress card={card}/>}</div>
              {card?<>
                <h3>{card.title}</h3><p>{stepText(card)}</p>
                {proof.loading&&<p>正在核对交付版本…</p>}
                {proof.image&&<img src={proof.image} alt="当前交付的图片快照"/>}
                {proof.summary&&<p><b>交付说明</b>　{proof.summary}</p>}
                {proof.verification&&<p><b>验证记录</b>　{proof.verification}</p>}
                <div className="ro-task-link">
                  <span>{card.project} · {card.status} <RunClock card={card}/></span>
                  {task&&<button onClick={()=>setView({kind:"task",taskId:task.id,back:{kind:"bots"},nav:Date.now()})}>打开原任务<ArrowUpRight/></button>}
                </div>
              </>:<p>暂无可展示的负责卡片</p>}
            </section>
            <div className="ro-home">
              <span className="ro-section-label"><MapPin/>主工位</span>
              <button aria-label="查看团队与工位" title="查看团队与工位" onClick={()=>list()}>
                {memberships.length>1?"团队与工位":memberships[0]?.name??"公共办公区"}<ChevronRight/>
              </button>
            </div>
            {memberships.length>1&&<div className="ro-choices">
              {memberships.map(g=><button key={g.id} aria-pressed={homes?.get(person.id)===g.id}
                onClick={()=>choose(person.id,g.id)}>{g.name}</button>)}
            </div>}
            <p className="ro-trait">办公室性格 · {personality(person.id)}</p>
            <TaskModelPill model={modelBadge({profileId:person.profileId,options:{model:person.model??undefined,effort:person.effort??undefined,fast:person.fast??undefined}},state.profiles)}/>
          </div>
          <div className="ro-profile-actions">
            <button disabled={!available} onClick={()=>find(person.id)}><ScanFace/>跟拍</button>
            <button onClick={()=>openStation(person.id,"待办与任务")}><ListChecks/>全部工作</button>
            <button disabled={!person.enabled} onClick={()=>setView({kind:"bots",botId:person.id,chat:"empty-home"})}><MessageCircle/>聊天</button>
          </div>
        </>:<>
          {!filter&&<>
            <p>每位机器人只有一个主工位，可加入多个团队。未加入团队的机器人在公共办公区。走动与休息为动画，工作状态以名牌为准。</p>
            <button className="ro-wide" onClick={()=>edit("new")}><Plus/>新建团队</button>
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
