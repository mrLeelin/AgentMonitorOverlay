import { useEffect,useState,useRef } from "react";
import { createRoot } from "react-dom/client";
import { Users, Pause, Play, Power, X, Footprints, Layers, ScanFace } from "lucide-react";
import { BotAvatar } from "../../packages/ui/src/bots/BotAvatar";
import { people,teams,paint } from "./demo";
import { activity,beats,cast,end,phase,pose,type Day } from "./day";
import { start,type View } from "./scene";
import "./style.css";
import "./life.css";

function Face({i}:{i:number}){
  return <><BotAvatar name={people[i].name} botId={null} avatar={"mascot:"+people[i].avatar}/>{people[i].name}</>
}
function App(){
  const [enabled,power]=useState(true),[paused,stop]=useState(matchMedia("(prefers-reduced-motion: reduce)").matches);
  const [mode,setMode]=useState("跟拍"),[room,enter]=useState(-1),[panel,open]=useState(-1);
  const [time,set]=useState(0),[size,grow]=useState(20),[names,rename]=useState([...teams]),[shared,share]=useState(true);
  const [speed,rate]=useState(1),[lost,error]=useState(false);
  const [night,darken]=useState(false),[third,create]=useState(false);
  const [proof,flip]=useState(0);
  const canvas=useRef<HTMLCanvasElement>(null),scene=useRef<ReturnType<typeof start>|null>(null);
  const day=useRef<Day>({time:0,follow:true,size,names,night}).current;
  const view=useRef<View>({zone:-1,selected:-1,walk:false,tags:true,panel:false,day}).current;
  const frozen=paused||panel!==-1||!enabled,part=phase(time),hero=pose(6,time);
  function switchView(next:string,zone=-1){
    setMode(next);enter(zone);view.zone=zone;scene.current?.reset();
  }
  function jump(n:number){set(n);switchView("跟拍")}
  useEffect(()=>{
    Object.assign(day,{time,follow:mode==="跟拍",size,names,night});
    Object.assign(view,{zone:room,walk:mode==="漫游",panel:panel!==-1});
  },[time,mode,size,names,night,frozen,room,panel]);
  useEffect(()=>{
    if(!enabled)return;
    const fail=()=>{error(true);power(false);open(-1)};
    try{scene.current=start(canvas.current!,view,i=>{if(i<day.size)open(i)},fail)}
    catch(e){console.error(e);fail()}
    const esc=(e:KeyboardEvent)=>{if(e.key==="Escape"){if(view.panel)open(-1);else switchView("全景")}};
    window.addEventListener("keydown",esc);
    return ()=>{window.removeEventListener("keydown",esc);scene.current?.dispose();scene.current=null};
  },[enabled]);
  useEffect(()=>{
    if(frozen)return;
    let last=performance.now();
    const timer=setInterval(()=>{
      const now=performance.now(),dt=Math.min(.35,(now-last)/1000);last=now;
      if(!document.hidden)set(t=>(t+dt*speed)%end);
    },50);
    return ()=>clearInterval(timer);
  },[frozen,speed]);
  const ids=people.slice(0,size).map((_,i)=>i);
  const belongs=(i:number,j:number)=>Math.floor(i/8)===j||shared&&i===6&&j===1;
  function roster(members:number[]){
    return <div className="list">{members.map(i=><button key={i} onClick={()=>open(i)}><Face i={i}/><b>{activity(i,time)}</b><span>{names[Math.floor(i/8)]} · {people[i].role}</span></button>)}</div>
  }
  const meeting=time>=24&&time<31,coffee=time>=56&&time<62;
  const line=meeting?time<26?"高度表会挡住山峰吗？":time<28?"移到左下角，给航线留出空间。":"好，交两版给大家对照。":coffee?"等反馈的时候，喝杯咖啡。":hero.moving?"沿走廊前往下一个地点":part===1?"到"+names[1]+"找搭档核对飞行视野":beats[part][3];
  const speaker=meeting?(time<26?5:time<28?6:13):6;
  return <main className="story" data-case={night?4:0}>
    {enabled?<><canvas className="world" ref={canvas}/>
      {people.map((p,i)=><button hidden id={"seat"+i} key={i} className={"tag "+(i===6?"hero":"")} onClick={()=>open(i)}><Face i={i}/><small>{activity(i,time)}</small></button>)}
      {mode==="全景"&&room<0&&panel===-1&&names.map((s,j)=><button className="zone glass" id={"zone"+j} key={j} onClick={()=>switchView("全景",j)}>{s}<small>{ids.filter(i=>belongs(i,j)).length} 人 · {ids.filter(i=>Math.floor(i/8)===j).length} 席</small></button>)}
      {panel===-1&&<>
        <header><div className="brand glass"><div className="mark"><i/><i/><i/></div><div><h1>办公室的一天</h1><span>AMO STUDIO　/　群组演示</span></div></div>
        <div className="switch glass">{["全景","跟拍","漫游"].map((s,i)=><button key={i} aria-pressed={mode===s} onClick={()=>switchView(s)}>{i===0?<Layers/>:i===1?<ScanFace/>:<Footprints/>}{s}</button>)}</div>
        <div className="utilities"><button className="glass" onClick={()=>open(-2)}><Users/>群组与工位 <b>{size}</b></button><button className="glass square" title="停用演示" onClick={()=>power(false)}><Power/></button></div></header>
        {room>=0&&<button className="back glass" onClick={()=>switchView("全景")}>返回全景</button>}
        <section className="reel glass">
          <div className="message"><button onClick={()=>open(speaker)}><Face i={speaker}/></button><span>{line}</span><small>{mode==="漫游"?"WASD 移动 · E 工位":Math.floor(time)+" / "+end+" 秒"}</small></div>
          <input aria-label="演示进度" type="range" min="0" max={end} step=".1" value={time} onChange={e=>{set(+e.target.value);stop(true)}}/>
          <div className="chapters"><button title={paused?"继续":"暂停"} onClick={()=>stop(!paused)}>{paused?<Play/>:<Pause/>}</button>
          {beats.map(([n,s],i)=><button key={n} aria-pressed={i===part} onClick={()=>jump(n)}>{s}</button>)}
          <button title="播放速度" onClick={()=>rate(speed%3+1)}>{speed}×</button></div>
        </section>
      </>}
    </>:<section className="flat glass"><h2>{lost?"三维视图不可用":"办公室演示已停用"}</h2><p>演示名单保留，模拟日程已暂停。</p><button className="primary" onClick={()=>{switchView("跟拍");error(false);power(true)}}>重新启用</button>{roster(ids)}</section>}
    {panel!==-1&&<><div className="scrim" onClick={()=>open(-1)}/><aside className="glass" role="dialog">
      <div className="row caption">{panel<0?"群组与工位":"成员详情"}<button className="square" aria-label="关闭" onClick={()=>open(-1)}><X/></button></div>
      {panel===-2?<><h2>{size} 位机器人 · {size} 个主工位</h2>
        <p>群成员可以重叠。改名会同步门牌，临时协作不搬主工位。以下设置只影响演示。</p>
        {names.map((s,j)=><div className="edit" key={j}>{j===2&&!third?<strong>{s}</strong>:<input aria-label={"群名"+j} value={s} maxLength={8} onChange={e=>rename(names.map((n,k)=>k===j?e.target.value:n))} onBlur={()=>{if(!s.trim())rename(names.map((n,k)=>k===j?teams[j]:n))}}/>}
          <button onClick={()=>{open(-1);switchView("全景",j)}}>{ids.filter(i=>belongs(i,j)).length} 人 · 查看</button></div>)}
        <label className="join"><input type="checkbox" checked={night} onChange={()=>darken(!night)}/>夜间灯光</label>
        <label className="join"><input type="checkbox" checked={shared} onChange={()=>share(!shared)}/><Face i={6}/>同时加入第二个群</label>
        <button className="simulate" onClick={()=>{rename([names[0],names[1],third?"公共办公区":"测试验收群"]);create(!third)}}>{third?"解散演示新群，恢复公共区":"将公共区成员组建为新群"}</button>
        <button className="simulate" onClick={()=>grow(size===20?24:20)}>{size===20?"增设 4 个工位":"撤回增设的 4 个工位"}</button>
        {roster(ids)}</>:<>
          <div className="row identity"><Face i={panel}/><b>{activity(panel,time)}</b></div>
          <p>主工位　{names[Math.floor(panel/8)]} · {panel%8+1} 号<br/>所在群　{names.slice(0,third?3:2).filter((_,j)=>belongs(panel,j)).join("、")||"未加入群组"}</p>
          <h2>{cast.includes(panel)?"风谷 · 飞行高度表":people[panel].task}</h2>
          <p>{panel===6&&meeting?"主控正在组织布局讨论。":panel===6?line:cast.includes(panel)?"与界面设计一起检查高度表是否遮挡航线。":people[panel].detail}</p>
          {cast.includes(panel)&&<><img className="art" alt="高度表位置对比" src={paint(6,proof).toDataURL()}/><div className="tabs">{["左下角","右上角"].map((s,i)=><button key={s} aria-pressed={proof===i} onClick={()=>flip(i)}>{s}</button>)}</div><p>模拟提案 · 仍需飞行画面验证。</p></>}
          <button className="primary" onClick={()=>open(-2)}>群组与工位</button>
        </>}
    </aside></>}
  </main>
}
createRoot(document.getElementById("app")!).render(<App/>);
