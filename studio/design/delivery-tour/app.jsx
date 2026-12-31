import React, {useEffect, useLayoutEffect, useRef, useState} from "react";
import {createRoot} from "react-dom/client";
import { ArrowLeft, ArrowRight, ArrowUpRight, Check, ChevronDown, ChevronRight, ChevronLeft, X, Info, History, Sun, Moon, Layers3, ClipboardCheck, Maximize2, Minimize2, BookOpen, FileText, GitCompareArrows, CodeXml, Activity, SlidersHorizontal, GitBranch, GitCommitHorizontal, CheckCircle2, Clock3, Copy, Undo2, RotateCcw, MessageSquare, MessageSquarePlus, MessagesSquare, FileCode2, Search, List, ZoomIn, ZoomOut, Network, Workflow, TriangleAlert, Rows3, Columns2, CircleDot, ScrollText, Ticket, Inbox, Plus, Minus, Play, LockKeyhole, Circle, CircleCheck, GitPullRequest, LayoutGrid } from "lucide-react";
import {BotAvatar} from "../../packages/ui/src/bots/BotAvatar.tsx";
import {Mark} from "../../packages/ui/src/chat/pickers.tsx";
import leadAvatar from "../../packages/ui/src/bots/mascots/K2.svg?inline";
import devAvatar from "../../packages/ui/src/bots/mascots/B1.svg?inline";
import testAvatar from "../../packages/ui/src/bots/mascots/R3.svg?inline";
import {pages} from "./pages.mjs";
import "./preview.css";

const title="返回收藏页后保留筛选条件与滚动位置";
const people = [["项目助手",leadAvatar],["客户端开发",devAvatar],["验证助手",testAvatar]];
const tabs = [[FileText,"看效果"],[CodeXml,"查代码 Review"],[GitCompareArrows,"版本对照"],[Activity,"诊断与日志"]];
const sections=["交付摘要","效果对照","核验结果","文件范围","下级交付"];
const scenes = {ready:"待我验收",blocked:"需复测",report:"仅交报告",waiting:"待发起人确认",returned:"已退回",marked:"已标记通过",reported:"报告已提交",done:"原单已通过"};
const scopeNames=["团队工单","本地任务","聊天交付卡","交付记录","责任链","主控工作流"];
const formats=[["接入并推送","将 2 个正式文件推送到 origin/main，再提交猩球审核。"],["仅标记通过","仅更新工单状态，不接入代码，也不推送分支。"],["仅推送远端","保留本地工作区，仅将正式改动推送至 origin/main。"]];
const checks=[
 ["返回时还原原分类","从「史诗」分类打开第 48 张卡，返回后仍停留在「史诗」。"],
 ["保留离开前的列表位置","返回后第一张可见卡片仍为第 48 张，偏移量保持 12 px。"],
 ["切换分类时回到顶部","手动切换到「全部」时定位到第一张，旧偏移不会带入。"],
 ["删除当前卡片后正常回退","原卡片移除后，选择最近的有效位置。空列表时显示空状态。"]
];
const members=[
 {who:1,name:"恢复筛选与滚动位置",time:"14:08",note:"保存分类、卡片编号和可见偏移，在列表完成布局后恢复。",files:"2 个正式文件"},
 {who:2,name:"复测四条返回路径",time:"14:18",note:"逐项验证详情返回、切换分类和删除后的定位。测试脚本单独归类。",files:"1 个验收专用文件"}
];
const files=[
 {name:"CollectionView.cs",path:"Assets/Scripts/UI/",lines:[
 ["  public void OnReturn()","  public void OnReturn()"],["  {","  {"],["      SelectTab(0);","      SelectTab(state.Filter);"],["      ScrollToTop();","      RebuildList();"],[null,"      RestoreAnchor(state.Anchor);"],["  }","  }"],["",""],["  private void OnLeave()","  private void OnLeave()"],["  {","  {"],[null,"      state.Filter = selectedTab;"],[null,"      state.Anchor = FirstVisible();"],["      Hide();","      Hide();"],["  }","  }"]
 ]},
 {name:"CollectionState.cs",path:"Assets/Scripts/UI/",lines:[["public class CollectionState","public class CollectionState"],["{","{"],[null,"    public int Filter;"],[null,"    public ScrollAnchor Anchor;"],["}","}"]]},
 {name:"ReturnTests.cs",path:"Assets/Tests/PlayMode/",lines:[[null,"[UnityTest]"],[null,"public IEnumerator RestoreFilter()"],[null,"{"],[null,"    SelectEpic();"],[null,"    yield return OpenAndReturn(48);"],[null,"    Assert.AreEqual(48, FirstCard());"],[null,"}"]]}
];

function Btn({icon:I,children,cls="",...rest}){
  return <button type="button" className={cls} {...rest}>{I&&<I size={16} aria-hidden/>}{children}</button>
}
function Icon({icon,label,...props}){return <Btn cls="icon" title={label} aria-label={label} icon={icon} {...props}/>}
function Person({n=0,size=22,model=false}){
  return <span className="by"><BotAvatar botId={null} name={people[n][0]} avatar={people[n][1]} size={size}/>{people[n][0]}{model&&<span className="model"><Mark profile={{runtime:"codex"}} small/>gpt-6.3-astra <span>· 思考强度 高</span></span>}</span>
}
function Status({state}){
 const ok=state==="done"||state==="local"||state==="verified", bad=state==="blocked"||state==="returned";
 return <span className={"status "+(ok?"ok":bad?"bad":"wait")}><i/>{state==="local"?"已交付":state==="verified"?"已核验":state==="old"?"历史版本":scenes[state]}</span>
}
function Count({f}){
 return <span className="changes"><b>+{f.lines.filter(([a,b])=>a!==b&&b).length}</b><b>−{f.lines.filter(([a,b])=>a!==b&&a).length}</b></span>
}
function Sheet({name,onClose,children,large=false}){
 const ref=useRef();
 useLayoutEffect(()=>{const el=ref.current; el.showModal();return()=>el.close()},[]);
 return <dialog ref={ref} className={large?"large":""} aria-label={name} onCancel={e=>{e.preventDefault();onClose()}} onClick={e=>{if(e.target===ref.current)onClose()}}><header><h2>{name}</h2><Icon icon={X} label="关闭对话框" onClick={onClose}/></header><section>{children}</section></dialog>
}
function AnchorCard({dex, tone, highlight=false}){
 const emblems=[
  "M0 -24 6 -6 20 0 6 6 0 24 -6 6 -20 0 -6 -6Z",
  "M-19 -14 -5 -5 0 -23 5 -5 19 -14 13 12 0 20 -13 12Z",
  "M0 -24 18 -6 8 12 0 22 -9 12 -18 -6Z",
  "M-20 6 Q-3 6 3 -22 Q24 6 0 22 Q-18 18 -20 6Z"
 ];
 return <div className={"mini-card c"+tone+(highlight?" highlighted":"")}><svg viewBox="0 0 72 96" fill="none" aria-hidden>
  <g stroke="currentColor" strokeWidth=".8"><path d="M5 16 16 5H56L67 16V80L56 91H16L5 80Z"/><path opacity=".6" d="M2 31 36 2 70 31M2 65 36 94 70 65M10 22H62V74H10Z"/>
   <g transform="translate(36 46)"><circle r="23" opacity=".65"/><circle r="18" strokeDasharray="1 4"/><path d={emblems[(dex+tone)%4]} strokeWidth="1.4" fill="currentColor" fillOpacity=".24"/><path d="M0 -10 6 0 0 9 -6 0Z" fill="currentColor"/><path d="M0 -24V-32M0 24V32M-26 0H-31M26 0H31"/></g></g></svg><b>#{String(dex).padStart(2,"0")}</b></div>
}
function Evidence({before}){
 const idx=before?1:48;
 return <article className={"evidence "+(before?"before":"after")}>
  <header><span>{before?"修复前":"修复后"}</span><strong>{before?"返回后跳到顶部":"返回后停在原位"}</strong></header>
  <div className="mock">
   <div className="mockbar"><span className={before?"on":""}>全部</span><span>稀有</span><span className={!before?"on":""}>史诗</span><span>传说</span><SlidersHorizontal size={13}/></div>
   <div className="mini-line">{[0,1,2,3,4].map((i)=><AnchorCard key={i} dex={i+idx} tone={before?[2,3,1,0,2][i]:[0,0,0,0,0][i]} highlight={!before&&!i}/>)}<div className="scroll-demo"><i/></div></div>
  </div>
  <div className="evidence-foot">{before?<Undo2/>:<CircleCheck/>}{before?"全部 · 第 1 张":"史诗 · 第 48 张"}<span>偏移 {before?"0":"12"} px</span></div>
 </article>
}
function Comparison(){return <div className="pair"><Evidence before/><Evidence/></div>}
function Read({ctx}){
 const {local,scene,version,old,go,setTab,popup,font,adjust,small,menu,setMenu}=ctx;
 const blocked=!local&&scene==="blocked", first=old||(!local&&(scene==="report"||scene==="reported"));
 const names=first?["交付摘要","核验结果","下级交付"]:sections;
 const article=useRef(),[active,mark]=useState(0);
 function jump(i){
   const content=article.current;
   const node=content.querySelectorAll("section.chapter")[i];
   if(!node)return;setMenu(false);mark(i);
   content.scrollTo({top:i===0?0:node.offsetTop-18,behavior:matchMedia("(prefers-reduced-motion: reduce)").matches?"instant":"smooth"});
 }
 function track(e){
   const a=e.currentTarget;
   let next=0;
   [...a.querySelectorAll("section.chapter")].forEach((s,i)=>{if(s.offsetTop<=a.scrollTop+50)next=i});
   if(a.scrollTop>0&&a.scrollTop+a.clientHeight>=a.scrollHeight-2)next=names.length-1;
   mark(next)
 }
 const navigator=<nav aria-label="交付章节">{names.map((c,i)=><Btn key={c} data-act={"chapter"+i} aria-current={i===active?"location":undefined} onClick={()=>jump(i)}><em>0{i+1}</em>{c}</Btn>)}</nav>;
 useLayoutEffect(()=>{article.current.scrollTop=ctx.offset[version]||0;return()=>{if(article.current)ctx.offset[version]=article.current.scrollTop}},[version]);
 const controls=<div className="type"><span>正文字号</span><Icon icon={Minus} label="减小字号" disabled={font<=13} onClick={()=>adjust(font-1)}/><output>{font}</output><Icon icon={Plus} label="增大字号" disabled={font>=22} onClick={()=>adjust(font+1)}/></div>;
 return <div className="read-frame">
  <aside className="outline"><div className="out-title"><BookOpen/>交付目录</div>{navigator}<div className="aside-end">
   {!local&&<div className="scope"><div><GitBranch/><code>origin/main</code></div><div><GitCommitHorizontal/><code>{old?"4cf7bd2":"ca5d82e"}</code></div></div>}
   {controls}</div></aside>
  <div className="compact"><Btn icon={List} onClick={()=>popup("toc")}>目录</Btn>{controls}</div>
  <article className="reading" ref={article} onScroll={track} style={{"--reading":font+"px"}}>
   <section className="chapter intro"><div className="bar-title"><h2>交付摘要</h2><Btn cls="quiet" icon={Copy} onClick={()=>ctx.copy(ctx.summary)}>复制正文</Btn></div>
    <p>{ctx.summary}</p>
    {old&&<p className="notice">第 1 版已退回。还需要处理卡片移除后的定位，并补齐复测记录。</p>}
    {blocked&&<Btn icon={TriangleAlert} cls="problem" onClick={()=>setTab(3)}>验收基准已变化，请重新验证后再通过。<ArrowRight/></Btn>}
   </section>
   {!first&&<section className="chapter"><div className="bar-title"><h2>效果对照</h2><Btn icon={ZoomIn} cls="quiet" data-act="expand" onClick={()=>popup("evidence")}>放大查看</Btn></div><Comparison/></section>}
   <section className="chapter"><div className="bar-title"><h2>核验结果 <span className="passcount">{ctx.done} / 4</span></h2><Btn cls="quiet" onClick={()=>setTab(3)}>验证记录 <ArrowRight/></Btn></div>
    <div className="checks">{checks.map(([name,detail],i)=><details key={name}><summary>{i<ctx.done?<CheckCircle2 className="green"/>:<Clock3 className="amber"/>}{name}<span>{i<ctx.done?"已验证":"待复测"}</span><ChevronDown/></summary><p>{i<ctx.done?detail:"当前版本尚未完成这一项验证。"}</p></details>)}</div>
   </section>
   {!first&&<section className="chapter"><h2>文件范围</h2><p>{local?"本版记录 3 个变更文件，可在「查代码」中查看提交差异。":"本次交付包含 2 个正式文件。另有 1 个 PlayMode 测试文件，仅用于验收，不随正式改动推送。"}</p><Btn cls="link" icon={CodeXml} onClick={()=>setTab(1)}>打开代码 Review <ArrowUpRight/></Btn></section>}
   <section className="chapter"><h2>下级交付</h2>{members.map((m,i)=><Btn key={i} cls="person-row" onClick={()=>ctx.openMember(i)}><Person n={m.who}/><span>{m.name}</span><em>{m.time}</em><ChevronRight/></Btn>)}</section>
   <div className="end"/>
  </article>
  {ctx.modal==="toc"&&<Sheet name="交付目录" onClose={ctx.dismiss}><div onClick={ctx.dismiss} className="toc">{navigator}</div></Sheet>}
 </div>
}

function Code({ctx}) {
 const {local,rv,change,popup,selectLine}=ctx;
 const f=files[rv.file];
 const notes=Object.entries(rv.notes);
 let a=rv.file===0?32:1,b=a;
 const cell=(val,n,flag='',side='n')=>{
   const key=rv.file+"-"+side+"-"+n;
   return val===null?<div className="blank"/>:<div className={"code-cell "+(flag==="+"?"add":flag==="−"?"del":"")}>
    <button type="button" className="line" aria-label={`第 ${n} 行${rv.work?"，添加批注":""}`} disabled={!rv.work} onClick={()=>selectLine(key,val)}><span>{rv.work?<Plus/>:null}{n}</span><i>{flag}</i><code>{val.split(/(\b(?:public|private|void|class|new|int|return|yield)\b|\w+(?=\())/g).map((s,i)=>i%2===1?<span key={i}>{s}</span>:s)}</code></button>
    {rv.work&&rv.notes[key]&&<Btn cls="inline-note" icon={MessageSquare} onClick={()=>selectLine(key,val)}>{rv.notes[key].note}</Btn>}
   </div>
 };
 return <div className="review">
   <div className="reviewbar"><strong><GitPullRequest/>Git Review</strong><span className="mini">{rv.work?"当前工作区 · 批注草稿":"提交快照 · 只读"}</span>
   <code>8ad90b3 <ArrowRight/> ca5d82e</code><div className="fill"/>
   <Btn cls="outline-btn" icon={rv.work?LockKeyhole:MessageSquarePlus} onClick={()=>change({work:!rv.work})} data-act="workspace">{rv.work?"返回提交快照":"工作区批注"}</Btn></div>
   <div className="review-inner">
   <aside className="file-rail">
    {[0,1].map(g=><section key={g}><h3>{g===1?(local?"测试文件":"验收专用"):"正式改动"} <span>{g?1:2}</span></h3>{files.map((f,i)=>((i<2?0:1)===g)&&<Btn key={i} data-act={"file"+i} aria-pressed={i===rv.file} onClick={()=>change({file:i})}>
      {rv.seen[i]?<CheckCircle2 className="green"/>:<FileCode2/>}<span>{f.name}</span><Count f={f}/></Btn>)}</section>)}
    <div className="review-bottom">{!local&&<p><Info/>验收专用文件不会推送到目标分支。</p>}<div>已查看 <b>{Object.values(rv.seen).filter(Boolean).length} / 3</b></div><progress value={Object.values(rv.seen).filter(Boolean).length} max="3"/></div>
   </aside>
   <div className="patch"><header><span className="file-path">{f.path}<b>{f.name}</b></span>
    <select aria-label="选择文件" className="file-picker" value={rv.file} onChange={e=>change({file:Number(e.target.value)})}>{files.map((f,i)=><option key={i} value={i}>{i===2?"验收专用 · ":""}{f.name}</option>)}</select>
    <div className="switch"><Btn aria-pressed={!rv.split} data-act="unified" icon={Rows3} onClick={()=>change({split:false})}>单栏</Btn><Btn aria-pressed={rv.split} data-act="split" icon={Columns2} onClick={()=>change({split:true})}>双栏</Btn></div>
    <label><input data-act="seen" type="checkbox" checked={!!rv.seen[rv.file]} onChange={e=>change({seen:{...rv.seen,[rv.file]:e.target.checked}})}/>已查看</label>
   </header>
   <div className="code-scroll" key={rv.file}>
    {rv.split&&<div className="side heads"><span>修改前</span><span>修改后</span></div>}
    {f.lines.map(([x,y],i)=>{
      const na=x!==null?a++:0,nb=y!==null?b++:0,eq=x===y;
      return <div className={rv.split?"side":"single"} key={i}>
       {(rv.split||(!eq&&x!==null))&&cell(x,na,eq?"":"−","o")}
       {(rv.split||y!==null)&&cell(y,nb,eq?"":"+")}</div>
    })}</div>
    <div className="code-foot">{rv.work?<><Btn icon={MessageSquare} onClick={()=>popup("notes")}>批注草稿 {notes.length}</Btn><span>点行号可写批注</span><div className="fill"/><Btn disabled={!notes.length} icon={Copy} onClick={()=>ctx.copy(notes.map(([k,x])=>x.label+" "+x.note).join("\n"))}>复制批注</Btn></>:<><LockKeyhole/> 当前版本只读 <div className="fill"/><Btn icon={ArrowRight} onClick={()=>change({file:(rv.file+1)%3})}>下一个文件</Btn></>}</div>
   </div>
   </div>
 </div>
}
function Version({ctx}){
 const [only,setOnly]=useState(false);
 const rows=[
  ["标题","修复收藏页返回定位"],
  ["改写","从详情页返回时恢复筛选条件。","返回时同时恢复筛选条件、卡片编号和可见偏移。"],
  ["新增","","原卡片已被删除时，回退到最近的有效位置。"],
  ["标题","复测范围"],
  ["相同","从「史诗」分类打开第 48 张卡片，返回收藏页。"],
  ["改写","已验证 2 项，另 2 项尚未验证。","4 项均已验证。切换分类回到顶部，删除卡片不再越界。"],
  ["标题","交付文件"],
  ["相同","CollectionView.cs"],
  ["新增","","CollectionState.cs"],
  ["新增","","ReturnTests.cs · 仅用于验收"]
 ];
 return <div className="comparison">
 <div className="comp-bar"><strong><GitCompareArrows/>交付正文对照</strong><span>2 处改写 · 3 处新增</span><div className="fill"/><label><input data-act="only" type="checkbox" checked={only} onChange={e=>setOnly(e.target.checked)}/>仅看差异</label></div>
 <div className="side comp-title">{[1,2].map(n=><div key={n}><b>第 {n} 版</b><span>{n===1?"已退回 · 13:20":"最新 · 14:32"}</span><Btn onClick={()=>ctx.pick(n)}>单独查看<ArrowUpRight/></Btn></div>)}</div>
 <div className="diff-scroll">{rows.map(([kind,before,after],i)=>only&&after==null?null:<div key={i} className={"side pair-line "+(after==null?"same":"changed")}>{[before,after??before].map((v,j)=><div key={j} className={!v?"blank":""}>{v&&after!=null&&<i>{j?"+":"−"}</i>}{kind==="标题"?<h3>{v}</h3>:v}</div>)}</div>)}</div>
 </div>
}
function Logs({ctx}){
 const blocked=!ctx.local&&["blocked","report","reported"].includes(ctx.scene);
 return <div className="logs">
 <div className="bar-title"><h2>{ctx.local?"验证记录":"Unity 验收"}</h2><span className={blocked?"amber":"green"}>{blocked?"需要复测":"已通过"}</span></div>
 <div className="facts">{[["验收版本","ca5d82e"],["测试环境","Unity · PlayMode"],["验证范围","收藏页与卡片详情"],["通过用例",ctx.done+" / 4"]].map(([k,v])=><div key={k}><small>{k}</small><b>{v}</b></div>)}</div>
 {blocked&&<div className="notice">目标分支已更新，请按新基准重新运行测试。<Btn cls="primary" data-act="retest" onClick={()=>ctx.popup("retest")}>重新验证</Btn></div>}
 <h2>执行记录</h2>
 <div className="activity">{[["14:02","准备验收版本","使用独立的工作目录，排除与本单无关的文件。"],["14:12","执行交互测试","验证筛选条件、滚动位置与分类切换。"],["14:18",blocked?"基准已更新":"核对边界情况",blocked?"上次结果不适用于当前提交。":"原卡片移除后，选中最近的有效卡片。"],["14:32","整理交付","已将验证结果和文件清单附在第 2 版。"]].map(([time,name,desc],i)=><div key={name}><em>{time}</em>{blocked&&i===2?<TriangleAlert className="amber"/>:<CheckCircle2 className="green"/>}<b>{name}</b><span>{desc}</span></div>)}</div>
 <details className="raw"><summary><ScrollText/>展开原始日志<ChevronDown/></summary><pre>14:02:11   checkout    ca5d82e{"\n"}14:12:26   PlayMode    CollectionReturnTests{"\n"}14:18:08   result      {ctx.done} of 4 verified</pre></details>
 </div>
}

function Delivery({ctx}){
 const {local,old,scene,version,tab,setTab,popup,go,dismiss,mode}=ctx;
 const isTeam=!local, settled=["waiting","done","returned","marked","reported"].includes(scene);
 const stage=old?"old":local?"local":scene;
 const tags=scenes[scene];
 const label=scene==="report"?"提交核对报告":scene==="blocked"?"查看复测要求":mode===1?"仅标记通过":mode===2?"确认远端推送":"确认推送并通过";
 return <section className="window delivery" aria-label={local?"本地任务交付":"团队工单交付"}>
  <div className="head">
    <div className="window-top"><span className="key">{local?<FileText/>:<Ticket/>}{local?"本地任务":"SC-218"}</span>
     <h1>{title}</h1><Btn cls="revision" data-act="history" onClick={()=>popup("history")}>第 {version} 版<ChevronDown/></Btn>
     <Status state={stage}/><div className="fill"/><Controls ctx={ctx}/></div>
    <div className="meta"><span><Layers3/>SuperCards</span><i/><Person model/><i/><time>12 月 30 日 {old?"13:20":"14:32"} 提交</time>{!local&&<Btn cls="link" onClick={()=>popup("ticket")}>猩球原单<ArrowUpRight/></Btn>}</div>
    <div className="tabrow"><nav role="tablist" aria-label="交付视图" onKeyDown={e=>{
      const next={ArrowRight:(tab+1)%4,ArrowLeft:(tab+3)%4,Home:0,End:3}[e.key];
      if(next!==undefined){e.preventDefault();setTab(next);e.currentTarget.children[next].focus()}
    }}>{tabs.map(([Icon,name],i)=><Btn role="tab" aria-selected={i===tab} tabIndex={tab===i?0:-1} key={i} data-act={"tab"+i} icon={Icon} onClick={()=>setTab(i)}>{name}{i===0&&<em>{ctx.done} / 4</em>}{i===1&&<em>3</em>}{i===3&&scene==="blocked"&&<i/>}</Btn>)}</nav>
    <Btn cls="history" icon={History} onClick={()=>popup("history")}>历史交付 <em>2</em></Btn></div>
  </div>
  <div className="pane">
   {old&&tab!==0&&tab!==2?<div className="old-pane"><History size={32}/><h2>第 1 版 · 历史记录</h2><p>{tab===1?"该版只保留了文件清单。":"该版只完成了分类与详情返回验证。"}</p>{tab===1&&<code>CollectionView.cs</code>}<Btn cls="outline-btn" onClick={()=>ctx.pick(2)}>查看最新版本</Btn></div>:
    tab===0?<Read ctx={ctx}/>:tab===1?<Code ctx={ctx}/>:tab===2?<Version ctx={ctx}/>:<Logs ctx={ctx}/>}
  </div>
  <footer className="decision">
   {old?<><span className="muted"><LockKeyhole/> 第 1 版已退回 · 仅供查看</span><div className="fill"/><Btn cls="primary" onClick={()=>ctx.pick(2)}>返回第 2 版 <ArrowRight/></Btn></>:
    local?<><span className="muted"><LockKeyhole/>本版交付记录只读 · 无需本人验收</span><div className="fill"/><Btn cls="primary" onClick={()=>popup("continueLocal")}>继续任务 <ArrowUpRight/></Btn></>:
    settled?<><div className="decision-info"><strong>{tags}</strong><small>{scene==="waiting"?"已提交猩球审核，发起人确认后才算完成。":scene==="returned"?"修改意见已回到原工单，等待重新交付。":scene==="marked"?"仅更新此工单状态，未推送代码。":scene==="reported"?"仅提交报告，未标记验收通过。":"发起人已在原单确认，本版只读。"}</small></div><div className="fill"/><Btn cls="outline-btn" onClick={()=>popup("ticket")}>查看回执 <ArrowUpRight/></Btn></>:
    <><div className="decision-info">
     {scene==="report"?<><strong>报告模式</strong><small>保留未测项，不推送代码，也不标记验收通过。</small></>:scene==="blocked"?<><strong className="amber">等待复测</strong><small>目标分支已经变化，当前禁止通过。</small></>:<>
      <Btn cls="mode" data-act="mode" onClick={()=>popup("mode")} icon={GitBranch}>{formats[mode][0]} {mode!==1&&<code>origin/main</code>}<ChevronDown/></Btn>
      <small>{mode===1?formats[mode][1]:"仅推送 2 个正式文件，随后交由猩球发起人确认。"}</small></>}
    </div><div className="fill"/><div className="actions">
    <Btn cls="outline-btn" icon={Undo2} data-act="return" onClick={()=>popup("return")}>退回修改</Btn>
    <Btn cls="primary" icon={scene==="blocked"?Activity:Check} data-act="accept" onClick={()=>scene==="blocked"?setTab(3):popup("confirm")}>{label}</Btn>
    </div></>}
  </footer>
  {isTeam&&<div className="links-bar"><Btn icon={Workflow} onClick={()=>go(5)}>主控工作流</Btn><Btn icon={Network} onClick={()=>go(4)}>责任链</Btn><Btn icon={MessagesSquare} onClick={()=>go(2)}>工单聊天</Btn><div className="fill"/><Btn icon={History} onClick={()=>popup("receipts")}>回写记录</Btn></div>}
 </section>
}

function Controls({ctx}) {
 return <div className="controls"><Icon icon={ctx.big?Minimize2:Maximize2} label={ctx.big?"还原窗口":"放大窗口"} onClick={()=>ctx.zoom(!ctx.big)}/><Icon icon={X} label="关闭当前界面" onClick={()=>ctx.setClosed(true)}/></div>
}
function Chat({ctx}){
 const [group,setGroup]=useState(false);
 return <section className="window aux chat">
 <header className="aux-head"><h1><MessagesSquare/>工单聊天</h1><div className="switch"><Btn aria-pressed={!group} onClick={()=>setGroup(false)}>私聊</Btn><Btn aria-pressed={group} onClick={()=>setGroup(true)}>项目群</Btn></div><div className="fill"/><Btn icon={Network} onClick={()=>ctx.go(4)}>责任链</Btn><Btn icon={Inbox} cls="outline-btn" onClick={()=>ctx.go(3)}>交付记录 · 4</Btn><Controls ctx={ctx}/></header>
 <div className="chatlog"><div className="date">12 月 30 日　周三</div>
 <div className="mychat">从卡片详情返回收藏页时，保留分类和列表位置。如果原来那张卡已经删了，也要能正常返回。</div>
 <div className="sender"><Person size={28} model/><time>13:20</time></div>
 <Btn cls="oldcard" icon={History} onClick={()=>ctx.detail(1)}>SC-218　第一版已退回<span className="fill"/>查看历史<ChevronRight/></Btn>
 <div className="sender"><Person size={28} model/><time>14:32</time></div>
 <p>第 2 版补上了卡片被移除时的回退逻辑。下面是这次交付的结果。</p>
 <div className="chat-card">
   <div className="bar-title"><strong className="key"><Ticket/>SC-218</strong><span>团队工单 · 第 2 版</span><div className="fill"/><Status state={ctx.scene}/></div>
   <h2>{title}</h2><p>{ctx.summary}</p>
   <div className="facts-line"><span><CheckCircle2/>{ctx.done} / 4 已验证</span><span><FileCode2/>2 个正式文件</span><span><GitBranch/>main</span></div>
   <div className="card-foot"><Btn cls="quiet" icon={GitCompareArrows} onClick={()=>ctx.detail(2,2)}>版本对照</Btn><div className="fill"/><Btn cls="primary" data-act="open-detail" onClick={()=>ctx.detail(2)}>查看交付 <ArrowRight/></Btn></div>
 </div>
 {group&&<small className="privacy"><LockKeyhole/>仅你可见，验收意见将返回原任务。</small>}
 </div><div className="chat-draft"><textarea value={ctx.draft} onChange={e=>ctx.setDraft(e.target.value)} placeholder="补充要求仅保留为本页草稿…" aria-label="补充要求"/><div><span>原型不会发送消息</span><Btn icon={FileText} disabled={!ctx.draft.trim()} onClick={()=>ctx.copy(ctx.draft)}>复制草稿</Btn></div></div>
 </section>
}
function InboxPage({ctx}){
 const [filter,setFilter]=useState(0),[query,search]=useState("");
 const rows=[
   [0,title,"SC-218","第 2 版","14:32",ctx.scene,0],
   [1,title,"本地任务","第 2 版","14:32","local",0],
   [0,"补充卡片删除后的回退逻辑","SC-218 · 客户端","下级交付","14:08","verified",1,0],
   [0,"复测分类切换与返回路径","SC-218 · 测试","下级交付","14:18","verified",2,1]
 ];
 const pending=r=>["ready","blocked","report"].includes(r[5]);
 const filtered=rows.sort((a,b)=>Number(pending(b))-Number(pending(a))||b[4].localeCompare(a[4])).filter(r=>(filter===0||(filter===1?pending(r):!pending(r)))&&(r[1]+r[2]+people[r[6]][0]).toLowerCase().includes(query.trim().toLowerCase()));
 return <section className="window aux inbox">
  <header className="aux-head"><h1><Inbox/>交付记录</h1><span className="mini">{rows.filter(pending).length} 项待处理</span><div className="fill"/><Controls ctx={ctx}/></header>
  <div className="inbox-search"><Search/><input aria-label="搜索交付" placeholder="搜索工单号、任务或提交人" value={query} onChange={e=>search(e.target.value)}/>{query&&<Icon label="清空搜索" icon={X} onClick={()=>search("")}/>}</div>
  <div className="filters">{["全部","待处理","其他"].map((f,i)=><Btn key={i} aria-pressed={filter===i} onClick={()=>setFilter(i)}>{f}</Btn>)}</div>
  <div className="inbox-scroll"><small>今天 · {filtered.length} 项</small>
  {filtered.map(([type,name,key,v,t,s,n,m])=><div className="result-row" key={key}><button className="record" onClick={()=>m!==undefined?ctx.openMember(m):type?ctx.go(1):ctx.detail(2)}>
    <span className="badge-icon">{type?<FileText/>:<Ticket/>}</span><span><span><b>{key}</b>{v}<time>{t}</time></span>
    <strong>{name}</strong><Person n={n} size={20}/></span><Status state={s}/></button>
    <Icon icon={m!==undefined?Workflow:ArrowUpRight} label={m!==undefined?"打开主控工作流":"在聊天里定位"} onClick={()=>m!==undefined?ctx.go(5):ctx.go(2)}/></div>)}
   {!filtered.length&&<p>没有匹配的交付。</p>}</div>
  <div className="helper"><Info/>点标题查看详情，点右侧图标回到来源。</div>
 </section>
}
function Journey({ctx}){
 const [picked,setPicked]=useState(-1);
 const person=picked+1, child=members[picked];
 return <section className="window aux chain">
   <header className="aux-head"><h1><Network/>责任链</h1><span className="mini">SC-218</span><div className="fill"/><Btn icon={Workflow} onClick={()=>ctx.go(5)}>主控工作流</Btn><Controls ctx={ctx}/></header>
   <div className="branch-map">
    <div className="tree"><button aria-pressed={picked===-1} onClick={()=>setPicked(-1)}><Person size={26}/><span>总主控</span></button>
    <div className="fork">{members.map((m,i)=><button key={i} aria-pressed={picked===i} onClick={()=>setPicked(i)}><Person n={m.who}/><span>已核验</span></button>)}</div></div>
   </div>
   <div className="chain-main">
    <div className="rc-info"><div className="bar-title"><h2>交付速览</h2><Status state={child?"verified":ctx.scene}/></div>
    <h3>{child?.name||title}</h3><div className="meta"><Person n={person} model/></div>
    <p>{child?.note||ctx.summary}</p>
    <div className="small-facts"><span><ClipboardCheck/>{child?child.files:ctx.done+" / 4 已验证"}</span><span><Clock3/>{child?.time||"14:32"}</span></div>
    <div className="actions"><Btn cls="primary" data-act="open-detail" onClick={()=>child?ctx.openMember(picked):ctx.detail(2)}>查看交付 <ArrowRight/></Btn><Btn cls="outline-btn" onClick={()=>ctx.go(2)}>回到工单聊天</Btn></div>
    </div>
    <div className="timeline"><h2><History/>流转时间线</h2>
    {(child?[["13:34","收到派工"],["13:48","开始处理"],[child.time,"提交检查结果"],["14:25","直属主控已核验"]]:[["12:45","从猩球接单"],["13:20","提交第 1 版"],["13:29","退回补充异常处理"],["14:32","提交第 2 版"],["现在",scenes[ctx.scene]]]).map(([t,k],i)=><div className="moment" key={i}><i/><time>{t}</time>{!child&&i===1?<Btn onClick={()=>ctx.detail(1)}>{k}<ArrowUpRight/></Btn>:<span>{k}</span>}</div>)}</div>
   </div>
 </section>
}
function Flow({ctx}){
 const [selected,select]=useState(0);
 return <section className="window aux flow">
 <header className="aux-head"><h1><Workflow/>主控工作流</h1><span className="mini">SC-218</span><div className="fill"/><Btn icon={Network} onClick={()=>ctx.go(4)}>责任链</Btn><Controls ctx={ctx}/></header>
 <div className="flow-top"><div><Person model/><h2>{title}</h2></div><div className="fill"/><Status state={ctx.scene}/></div>
 <div className="flow-body"><aside><div className="bar-title"><b>下级交付</b><span className="green">2 / 2 已核验</span></div>
 {members.map((m,i)=><button key={i} aria-pressed={selected===i} onClick={()=>select(i)}><Person n={m.who} size={23}/><strong>{m.name}</strong><span className="green"><CheckCircle2/>已核验 <em>{m.time}</em></span></button>)}</aside>
 <article><div className="bar-title"><h2>{members[selected].name}</h2><span className="mini">已核验</span></div><Person n={selected+1} model/>
 <p>{members[selected].note}</p>
 <h3>核验依据</h3><div className="checks">{checks.slice(selected*2,selected*2+2).map(([name,info])=><details key={name}><summary><CircleCheck className="green"/>{name}<ChevronDown/></summary><p>{info}</p></details>)}</div>
 <h3>关联文件</h3>{files.slice(selected===0?0:2,selected===0?2:3).map((f,i)=><Btn cls="linked-file" key={i} icon={FileCode2} onClick={()=>ctx.openFile(selected===0?i:2)}>{f.name}<Count f={f}/><ChevronRight/></Btn>)}
 <p className="quiet"><LockKeyhole/>由直属主控核验，当前仅供查看。</p>
 </article></div>
 <footer className="decision"><span className="muted">第 2 版已引用这两份下级交付</span><div className="fill"/><Btn cls="primary" data-act="open-detail" onClick={()=>ctx.detail(2)}>查看总交付 <ArrowRight/></Btn></footer>
 </section>
}

function Popup({ctx}){
 const {modal,dismiss,popup,mode,scene,version,pick,go,detail,change,setScene,member,rv,line}=ctx;
 const [text,write]=useState(modal==="edit"?rv.notes[line.key]?.note||"":modal==="return"?ctx.reason:"");
 const [safe,confirm]=useState(false);
 if(!modal||modal==="toc")return null;
 const report=scene==="report";
 const action=(name,perform,disabled=false)=><div className="confirm-actions"><Btn onClick={dismiss} cls="outline-btn">取消</Btn><Btn cls="primary" data-act="confirm" disabled={disabled} onClick={perform}>{name}</Btn></div>;
 const entries={
  continueLocal:["继续本地任务",<><h3>{title}</h3><Person model/><label className="field-label" htmlFor="local-next">追加要求</label><textarea id="local-next" placeholder="补充这项任务的要求…" value={text} onChange={e=>write(e.target.value)}/><p>原型仅供试填，不会重开任务或发送消息。</p>{action("复制草稿",()=>{ctx.copy(text);dismiss()},!text.trim())}</>],
  history:["历史交付",<><div className="past">{[2,1].map(n=><Btn key={n} onClick={()=>pick(n)} aria-pressed={version===n}><span><b>第 {n} 版</b><small>{n===1?"初次提交":"补齐边界处理与复测"}</small></span><time>12 月 30 日 {n===1?"13:20":"14:32"}</time><ChevronRight/></Btn>)}</div><Btn cls="primary full" icon={GitCompareArrows} onClick={()=>{ctx.setTab(2);dismiss()}}>对照两个版本</Btn></>],
  evidence:["效果对照 · 收藏页",<><Comparison/><p>示例路径为选择「史诗」后打开第 48 张卡，再返回列表。绿色高亮标出恢复的位置。</p></>],
  ticket:["猩球原单 · SC-218",<><h3>{title}</h3><p>从详情页返回时恢复收藏列表。如果原卡片已删除，定位到附近仍有效的卡片。</p><div className="fact-row"><span>所属项目</span>SuperCards</div><div className="fact-row"><span>当前状态</span><Status state={scene}/></div><div className="fact-row"><span>发起人</span>林然</div><p className="muted">原单内容为示例，此处不连接猩球。</p><Btn cls="outline-btn full" onClick={()=>popup("receipts")}>查看回写记录</Btn></>],
  receipts:["回写记录",<><div className="timeline">{[["13:20","第 1 版提交审核"],["13:29","补充处理卡片删除的情况"],["14:32","第 2 版已交付"],["现在",scenes[scene]]].map(([time,line])=><div className="moment" key={time}><i/><time>{time}</time>{line}</div>)}</div><p className="muted">仅演示原单状态。验收通过后仍需发起人最终确认。</p></>],
  mode:["选择通过方式",<div className="mode-list">{formats.map(([n,desc],i)=><Btn key={i} aria-pressed={mode===i} data-act={"mode"+i} onClick={()=>{ctx.setMode(i);dismiss()}}><span><b>{n}</b><small>{desc}</small></span>{mode===i?<CircleCheck className="green"/>:<Circle/>}</Btn>)}</div>],
  return:["退回第 2 版",<><div className="fact-row"><span>接收人</span><Person/></div><label className="field-label" htmlFor="reason">需要修改的内容</label><textarea id="reason" autoFocus value={text} onChange={e=>{write(e.target.value);ctx.setReason(e.target.value)}} placeholder="说明哪一步仍有问题，以及期望结果…"/><p className="muted">模拟退回原工单，保留本版记录，不执行推送。</p>
    {action("模拟退回",()=>{setScene("returned");dismiss()},!text.trim())}</>],
  confirm:[report?"提交核对报告":formats[mode][0]+" · 第 2 版",<>
    <h3>{title}</h3><p>{report?"报告保留未测项，仅供发起人核对。":formats[mode][1]}</p>
    {!report&&mode!==1&&<><div className="fact-row"><span>目标分支</span><code>origin/main</code></div><div className="fact-row"><span>推送范围</span>2 个正式文件 · 排除 1 个验收文件</div>
     <label className="check-field"><input type="checkbox" data-act="ack" checked={safe} onChange={e=>confirm(e.target.checked)}/>{mode===2?"已核对远端版本与复测记录":"已核对推送范围，Unity 已退出运行模式"}</label></>}
    <div className="notice"><Info/>原型演示，不会修改仓库或工单。</div>
    {action(report?"模拟提交报告":mode===1?"模拟通过":"模拟推送并通过",()=>{ctx.finish(report?"reported":mode===1?"marked":"waiting");dismiss()},!report&&mode!==1&&!safe)}
  </>],
  retest:["重新验证",<><p>将按示例中的最新基准重新核对 4 项用例。模拟结束后可继续验收。</p>{action("模拟复测通过",()=>{setScene("ready");dismiss()})}</>],
  member:["下级交付",<><Person n={member+1} model/><h3>{members[member].name}</h3><p>{members[member].note}</p><div className="fact-row"><span>文件范围</span>{members[member].files}</div><Btn cls="primary full" onClick={()=>ctx.openFile(member?2:0)}>查看关联改动</Btn></>],
  edit:["工作区批注",<><div className="muted">{line.label}</div><pre>{line.value}</pre><label htmlFor="note" className="field-label">批注内容</label><textarea id="note" value={text} autoFocus onChange={e=>write(e.target.value)} placeholder="写下问题或修改建议…"/>
    <p className="muted">批注仅保留在本次预览中。</p>
    {rv.notes[line.key]&&<Btn cls="danger" onClick={()=>{let notes={...rv.notes};delete notes[line.key];change({notes});dismiss()}}>删除批注</Btn>}
    {action("保存草稿",()=>{change({notes:{...rv.notes,[line.key]:{...line,note:text}}});dismiss()},!text.trim())}</>],
  notes:["工作区批注草稿",Object.keys(rv.notes).length?<div className="mode-list">{Object.values(rv.notes).map(n=><Btn key={n.key} onClick={()=>ctx.selectLine(n.key,n.value,n.label)}><span><b>{n.label}</b><small>{n.note}</small></span><ChevronRight/></Btn>)}</div>:<p>选择代码行即可添加批注。</p>],
  help:["关于这份原型",<><p>六个入口共用同一组示例。可切换皮肤、浏览旧版截图、在工作区写批注，或演示退回和通过。</p><p>使用数字键 1–6 切换界面，T 切换主题，Esc 关闭浮层。</p><p className="muted">界面截图取自项目的 Electron 测试记录。所有操作仅影响本页，不连接 Host、Git、Unity 或猩球。</p></>]
 };
 const [name,body]=entries[modal];
 return <Sheet name={name} onClose={dismiss} large={modal==="evidence"}>{body}</Sheet>
}

function App(){
 const initial=pages.findIndex(p=>location.hash==="#"+p[0]);
 const [page,pickPage]=useState(Math.max(0,initial)),[theme,setTheme]=useState("dark"),[modal,popup]=useState(""),[gallery,setGallery]=useState(false),[focused,setFocus]=useState(false);
 const [big,zoom]=useState(false),[closed,setClosed]=useState(false),[tab,setTab]=useState(0),[version,setVersion]=useState(2),[font,adjust]=useState(15),[menu,setMenu]=useState(false);
 const [scene,setScene]=useState("ready"),[mode,setMode]=useState(0),[reason,setReason]=useState(""),[member,setMember]=useState(0),[draft,setDraft]=useState("");
 useEffect(()=>{const query=matchMedia("(max-width:659px)");const onChange=()=>change({split:!query.matches});query.addEventListener("change",onChange);return()=>query.removeEventListener("change",onChange)},[]);
 const [rv,writeReview]=useState({file:0,work:false,seen:{},split:matchMedia('(min-width: 660px)').matches,notes:{}}),[line,setLine]=useState({});
 const offset=useRef({}),[toast,note]=useState(""),timer=useRef();
 const dismiss=()=>popup("");
 const local=page===1,old=version===1;
 const done=local&&!old?4:old||scene==="report"||scene==="reported"?2:scene==="blocked"?3:4;
 useLayoutEffect(()=>{document.documentElement.dataset.theme=theme},[theme]);
 function go(n){setClosed(false);dismiss();setTab(0);setVersion(2);zoom(false);setFocus(false);pickPage(n);history.replaceState(null,"","#"+pages[n][0])}
 function detail(ver,t=0){go(0);setGallery(false);setVersion(ver);setTab(t)}
 function change(data){writeReview(r=>({...r,...data}))}
 function openMember(i){setMember(i);popup("member")}
 function openFile(i){detail(2,1);change({file:i,work:false})}
 function pick(v){setVersion(v);setTab(0);dismiss()}
 function selectLine(key,value,label){setLine({key,value,label:label||files[rv.file].name+" · 第 "+key.split("-")[2]+" 行"});popup("edit")}
 function finish(status){setScene(status);setTab(0)}
 const summary=old?"从卡片详情返回时保留原来的分类。处理卡片被移除的情况，仍需要补充验证。":!local&&(scene==="report"||scene==="reported")?"已完成筛选与定位核对。分类切换和卡片删除两条路径尚未复测，本次仅提交报告。":"从详情页返回时，收藏列表会恢复到离开前的分类和位置。原卡片已删除时，自动定位到最近一张可用卡片。";
 async function copy(text){try{await navigator.clipboard.writeText(text);note("已复制")}catch{note("无法访问剪贴板，请手动选择文本复制")}clearTimeout(timer.current);timer.current=setTimeout(()=>note(""),1800)}
 function toggle(){setTheme(t=>t==="dark"?"light":"dark")}
 useEffect(()=>{
  const key=e=>{
   if(modal||e.ctrlKey||e.altKey||e.metaKey||e.target.closest("input,textarea,select"))return;
   if(/^[1-6]$/.test(e.key))go(Number(e.key)-1);
   if(e.key.toLowerCase()==="t")toggle();
   if(e.key==="Escape"){setFocus(false);zoom(false)}
   if(gallery&&(e.key==="ArrowRight"||e.key==="ArrowLeft"))go((page+(e.key==="ArrowLeft"?5:1))%6)
  };
  const hash=()=>{const id=pages.findIndex(p=>"#"+p[0]===location.hash); if(id>=0)go(id)};
  window.addEventListener("hashchange",hash);window.addEventListener("keydown",key);return()=>{window.removeEventListener("keydown",key);window.removeEventListener("hashchange",hash)}
 },[modal,gallery,page]);
 const ctx={local,old,scene,setScene,version,tab,setTab,popup,modal,mode,setMode,go,pick,detail,change,openFile,summary,done,rv,line,selectLine,menu,setMenu,member,openMember,dismiss,copy,font,adjust,offset:offset.current,big,zoom,setClosed,reason,setReason,draft,setDraft,finish};
 const View=[Delivery,Delivery,Chat,InboxPage,Journey,Flow][page];
 return <>
   <header className="demo-bar"><div className="brand"><Layers3/>交付预览</div>
   <nav aria-label="六个界面">{pages.map(([id],i)=><Btn key={i} data-act={id} title={scopeNames[i]} aria-pressed={page===i} onClick={()=>go(i)}><em>0{i+1}</em><span>{scopeNames[i]}</span></Btn>)}</nav>
   <div className="tools"><Icon icon={Info} label="打开说明" onClick={()=>popup("help")}/><Icon icon={theme==="dark"?Sun:Moon} label="切换主题" onClick={toggle}/><Btn cls="outline-btn" icon={gallery?Play:LayoutGrid} data-act="gallery" onClick={()=>{setGallery(!gallery);setFocus(false)}}>{gallery?"交互原型":"现状截图"}</Btn></div>
   </header>
   {gallery?<div className={"gallery "+(focused?"zoomed":"")}><div className="shot-head"><span>项目测试截图　/　{scopeNames[page]}</span><span className="fill"/><Icon label="上一张" icon={ChevronLeft} onClick={()=>go((page+5)%6)}/><span>{page+1} / 6</span><Icon label="下一张" icon={ChevronRight} onClick={()=>go((page+1)%6)}/><Icon label={focused?"缩小":"放大"} icon={focused?ZoomOut:ZoomIn} onClick={()=>setFocus(!focused)}/></div><div className="shot-view"><img src={window.existing[page]} alt={scopeNames[page]+"测试截图"} onClick={()=>setFocus(!focused)}/></div></div>:
   <main className={big?"big":""}><div className="backdrop" style={{backgroundImage:"url("+window.existing[2]+")"}}/>
    {closed?<Btn cls="primary" onClick={()=>setClosed(false)}>重新打开{scopeNames[page]}</Btn>:<View ctx={ctx} key={page}/>}
   </main>}
   {!gallery&&<footer className="demo-foot"><span><CircleDot/>交互原型 · 仅演示，不执行真实操作</span><div className="fill"/>{!local&&<><label>工单状态<select data-act="scene" value={scene} onChange={e=>{setScene(e.target.value);setMode(0);setVersion(2);setTab(0)}}>{Object.entries(scenes).map(([k,v])=><option value={k} key={k}>{v}</option>)}</select></label><Icon icon={RotateCcw} label="重置示例" onClick={()=>{setScene("ready");setMode(0);setReason("");setDraft("");change({file:0,notes:{},seen:{},work:false,split:matchMedia("(min-width: 660px)").matches});offset.current={};adjust(15);go(0)}}/></>}</footer>}
   <Popup key={modal} ctx={ctx}/>{toast&&<div className="toast" role="status">{toast}</div>}
 </>
}
createRoot(document.getElementById("app")).render(<App/>);
