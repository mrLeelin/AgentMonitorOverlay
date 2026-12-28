import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Armchair, Check, ChevronRight, Footprints, Image, Layers3, Minus, Mouse, Plus, Power, RotateCcw, Settings2, Tags, Users, X } from "lucide-react";
import { BotAvatar } from "../../packages/ui/src/bots/BotAvatar";
import { start, type View } from "./scene";
import { floor, teams, paint, people, scenarios, simulate, situation, resolveDemo } from "./demo";
import "./style.css";

function Person({id,size=24}:{id:number;size?:number}) {
  const p=people[id];
  return <><BotAvatar botId={null} name={p.name} avatar={"mascot:"+p.avatar} size={size}/><strong>{p.name}</strong></>;
}
function Status({id}:{id:number}) {
  return <span className={"status s"+({"需要你":2,"待验收":0,"工作中":1}[people[id].status]??4)}><i/>{people[id].status}</span>;
}
function Proof({id,scene}:{id:number;scene:ReturnType<typeof start>|null}) {
  const [variant,change]=useState(0);
  const canvas=useRef<HTMLCanvasElement>(null);
  useEffect(()=>{
    const picture=paint(id,variant);
    canvas.current?.getContext("2d")?.drawImage(picture,0,0);
    scene?.preview(id,picture);
    return ()=>{if(variant)scene?.preview(id,paint(id))};
  },[id,variant,scene]);
  return <><div className="row proof"><Image size={16}/>{people[id].proof}<small>演示产出</small></div>
    <canvas className="art" width="960" height="540" ref={canvas} aria-label={people[id].task}/>
    {(id%4===0||id%4===2)&&<div className="tabs">{(id%4===0?["第二版 · 清晨","第一版 · 暮色"]:["左下角","右上角"]).map((text,i)=>
      <button key={i} aria-pressed={variant===i} onClick={()=>change(i)}>{text}</button>)}</div>}</>;
}
function App() {
  const [revision,refresh]=useState(0);
  function applyCase(i:number){simulate(i);go(-1);switchMode(false);refresh(n=>n+1)}
  const [mode,change]=useState<"room"|"off"|"fail">("room");
  const [panel,show]=useState(""),[selected,pick]=useState(-1);
  const [zone,go]=useState(-1),[filter,limit]=useState("");
  const [walk,roam]=useState(false),[tags,toggle]=useState(true);
  const canvas=useRef<HTMLCanvasElement>(null), scene=useRef<ReturnType<typeof start>|null>(null);
  const view=useRef<View>({zone:-1,walk:false,selected:-1,panel:false,tags:true});
  const active=mode==="room", p=people[selected];
  function select(i:number){if(people[i]?.status==="空位")return;pick(i);show("seat")}
  function close(){limit("");pick(-1);show("")}
  function switchMode(next:boolean){close();roam(next);scene.current?.reset()}
  function activate(){switchMode(false);change("room")}
  useEffect(()=>{
    Object.assign(view.current,{zone,walk,selected,panel:!!panel,tags});
    const escape=(e:KeyboardEvent)=>{if(e.key==="Escape"){if(panel)close();else if(walk)switchMode(false);else if(floor){go(-1);scene.current?.reset()}}};
    window.addEventListener("keydown",escape);
    return ()=>window.removeEventListener("keydown",escape);
  },[zone,walk,selected,panel,tags]);
  useEffect(()=>{
    if(!active)return;
    function fail(){close();change("fail")}
    try{scene.current=start(canvas.current!,view.current,select,fail)}
    catch(err){console.error(err);fail()}
    return ()=>{scene.current?.dispose();scene.current=null};
  },[active]);
  const count=(group:number,status="")=>people.filter((p,i)=>(group<0||Math.floor(i/8)===group)&&p.status!=="空位"&&(!status||p.status===status)).length;
  const summary=(group:number)=>{
    const n=count(group),help=count(group,"需要你"),review=count(group,"待验收");
    if(situation===5)return "未同步";
    if(!n)return "暂无成员";
    return [n+" 人",help?help+" 需要你":"",review?review+" 待验收":"",!help&&!review?count(group,"工作中")+" 工作中":""].filter(Boolean).join(" · ");
  };
  const groupName=floor&&zone<0?"全体成员":teams[Math.max(zone,0)];
  const inTeam=(i:number)=>!floor||zone<0||Math.floor(i/8)===zone;
  const list=<div className="list">{!count(zone)&&<p>这个项目组当前没有成员。</p>}{people.map((person,i)=>person.status!=="空位"&&inTeam(i)&&(!filter||person.status===filter)&&<button key={i} onClick={()=>select(i)}>
    <Person id={i} size={34}/><Status id={i}/><ChevronRight size={16}/><span>{person.task}</span></button>)}</div>;
  return <main data-case={situation} data-revision={revision} className={walk&&active?"walk":""}>
    {active&&<>
      {floor&&!panel&&!walk&&zone<0&&teams.map((team,i)=><button className="zone glass" id={"zone"+i} key={i} onClick={()=>{go(i);scene.current?.reset()}}>{team}<small>{summary(i)}</small><ChevronRight/></button>)}
      <canvas ref={canvas} className="world" aria-label="办公室三维场景"/>
      {people.map((person,i)=><button hidden key={i} id={"seat"+i} className="tag" title={person.name+" · "+person.status+" · "+person.task} onClick={()=>select(i)}><Person id={i}/><Status id={i}/></button>)}
    </>}
    <header>
      <div className="brand"><div className="mark"><i/><i/><i/></div><div><h1>{active?"机器人办公室":"机器人团队总览"}</h1>
      <span>AMO STUDIO <b>／</b> 设计演示</span></div></div>
      {active&&!panel&&<>
        <div className="switch glass"><button aria-pressed={!walk} onClick={()=>{go(-1);switchMode(false)}}><Layers3/>{floor?"全景":"俯视"}</button>
        <button aria-pressed={walk} onClick={()=>switchMode(true)}><Footprints/>漫游</button></div>
        <div className="utilities"><button className="glass" onClick={()=>show("team")}><Users/>团队 <b>{count(zone)}</b></button>
        <button className="glass square" title="插件设置" aria-label="插件设置" onClick={()=>show("settings")}><Settings2/></button></div>
      </>}
    </header>
    {!active&&<section className="flat glass">
      <div className="row"><Users/><h2>{groupName}</h2></div>
      <p>{mode==="off"?"3D 办公室已停用，仍可查看演示工位。":"3D 视图不可用，已切换到列表。可以检查 WebGL 支持后重试。"}</p>
      {list}<button className="primary" onClick={activate}><Power/>{mode==="off"?"启用 3D 办公室":"重新加载 3D 办公室"}</button>
    </section>}
    {active&&!panel&&<>
      <div className="project"><div><i/>{floor?"AMO  /  01 F":"项目 01"}</div><h2>{groupName}</h2>
        <div className="counter">{["需要你","待验收","已退回","未同步"].map(status=>{
          const i=people.findIndex((p,index)=>inTeam(index)&&p.status===status);
          return i<0?null:<button key={status} onClick={()=>{if(!floor)return select(i);limit(status);show("team")}}><Status id={i}/> {count(zone,status)}</button>
        })}{!count(zone,"需要你")&&!count(zone,"待验收")&&situation!==5&&<span>{summary(zone)}</span>}</div>
      </div>
      {floor&&zone>=0&&!walk&&<button className="back glass" onClick={()=>{go(-1);scene.current?.reset()}}>返回公司全景</button>}
      <div className="dock">
        {!walk&&<><button aria-label="缩小" title="缩小" onClick={()=>scene.current?.adjust(-.14)}><Minus/></button>
        <button aria-label="放大" title="放大" onClick={()=>scene.current?.adjust(.14)}><Plus/></button><em/></>}
        <button aria-pressed={tags} title="显示名牌" aria-label="显示名牌" onClick={()=>toggle(!tags)}><Tags/></button>
        <button title="视角复位 (R)" aria-label="视角复位" onClick={()=>scene.current?.reset()}><RotateCcw/></button>
      </div>
      {floor&&!walk?<nav className="cases glass" aria-label="演示情境">{scenarios.map((s,i)=><button key={i} aria-pressed={situation===i} onClick={()=>applyCase(i)}>{s}</button>)}</nav>:<footer>{walk?<><kbd>W A S D</kbd> 移动 <Mouse/> 拖动转向 <kbd>E</kbd> 查看工位 <kbd>Esc</kbd> 俯视</>:<><Mouse/> 拖动旋转 · 滚轮缩放 <em/><Armchair/> 点击机器人查看工位</>}</footer>}
    </>}
    {panel&&<>
      <div className="scrim" onClick={close}/>
      <aside className="glass" role="dialog" aria-label="办公室面板" key={panel}>
        <div className="row caption">{panel==="settings"?<><Settings2/>内部插件</>:panel==="team"?<><Users/>项目团队</>:<><Armchair/>机器人工位</>}
        <button aria-label="关闭" className="square" autoFocus onClick={close}><X/></button></div>
        {panel==="settings"?<>
          <h2>3D 机器人办公室</h2><p>演示开关只在这个页面生效。停用将关闭三维视图并释放渲染资源，团队列表仍然可用。</p>
          <button className="option" role="switch" aria-checked={tags} onClick={()=>toggle(!tags)}>显示工位名牌<span>{tags&&<Check size={14}/>}</span></button>
          <button className="danger" onClick={()=>{switchMode(false);change("off")}}><Power/>停用办公室插件</button>
        </>:panel==="team"?<><h2>{groupName}</h2><p>{filter||summary(zone)}</p>{list}</>:<>
          <div className="row identity"><Person id={selected} size={42}/><Status id={selected}/></div>
          <div className="muted">{p.role}　/　{teams[Math.floor(selected/8)]}</div>
          <h2>{p.task}</h2><p>{p.detail}</p>{situation!==5&&<Proof key={selected} id={selected} scene={scene.current}/>}
          <p className="limit">{p.limit}</p>
          {floor&&["需要你","待验收"].includes(p.status)&&<button className="simulate" onClick={()=>{resolveDemo(selected);refresh(n=>n+1)}}>{p.status==="需要你"?"模拟回复并继续":"模拟退回补证"}</button>}
          <button className="primary" onClick={()=>{pick(-1);limit("");show("team")}}><Users/>查看项目团队<ChevronRight/></button>
        </>}
        <small className="note">演示数据 · 未连接 Studio</small>
      </aside>
    </>}
  </main>
}
createRoot(document.getElementById("app")!).render(<App/>);
