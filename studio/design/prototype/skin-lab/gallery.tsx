import React,{useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react'
import {createRoot} from 'react-dom/client'
import {ArrowUpRight,ArrowRight,Box,Check,ChevronRight,CircleAlert,CircleCheck,Clock3,Columns2,Ellipsis,Folder,FolderOpen,GitFork,Layers3,LayoutGrid,Maximize2,MessageSquareText,Minus,MousePointer2,PanelLeftClose,PanelLeftOpen,Plus,RotateCcw,Settings2,ScanLine,X} from 'lucide-react'
import {BUILTIN_SKINS,deriveSkin,applySkin} from '../../../packages/ui/src/lib/skin'
import {SettingCard,SettingField,SettingSwitch} from '../../../packages/ui/src/settings/SettingField'
import {ResponsibilityHub} from '../../../packages/ui/src/task/ResponsibilityHub'
import {SettingsDialog} from '../../../packages/ui/src/settings/SettingsDialog'
import {DeviceContext} from '../../../packages/ui/src/devices/useDeviceDesk'
import {BotAvatar} from '../../../packages/ui/src/bots/BotAvatar'
import {Modal} from '../../../packages/ui/src/lib/Modal'
import {link,state,profiles,tasks,deliveries,settings,bots,chains} from '../review37/demo'
const skins=BUILTIN_SKINS.slice().sort((a,b)=>Number(b.id==='carbon-cyan')-Number(a.id==='carbon-cyan'))
const shapes=[['直角',0],['利落',4],['标准',7],['圆润',12],['胶囊感',16]]
const sizes=[['紧凑','compact'],['标准','standard'],['舒展','comfortable']]
const fonts=[['系统','system'],['无衬线','sans'],['衬线标题','editorial']]
const panels=[['平面','flat'],['微立体','elevated'],['玻璃','glass']]
const scenes=[['gallery','控件总览',LayoutGrid],['compare','圆角对照',ScanLine],['chain','03 责任链',GitFork],['settings','07 设置',Settings2]]
const params=new URLSearchParams(location.search)
const initial=skins.find(s=>s.id===params.get('skin'))||skins[0]
const mode=params.get('variant')==='A'?'A':'B'
const fromQuery=scenes.find(s=>s[0]===params.get('scene'))?.[0]||'gallery'
const choose=(arr,key,fallback)=>arr.find(row=>String(row[1])===params.get(key))?.[1]??fallback
const palette=s=>deriveSkin(s,s.mode)
const labels=['窗口','卡片','输入框','按钮']
function proposed(r){
 if(!r)return [0,0,0,0]
 return [Math.round(r*1.5),Math.round(r*1.125),Math.min(7,r),r]
}

function Seg({options,value,change,title}){
 return <div className="lab-seg" role="group" aria-label={title}>{options.map(([text,id])=><button key={id} aria-pressed={id===value} onClick={()=>change(id)}>{text}</button>)}</div>
}
function Side({skin,config,change,pick,reset}){
 return <aside id="lab-side" aria-label="外观参数">
 <div className="lab-line"><strong>外观参数</strong><button className="lab-text" onClick={reset} title="恢复当前皮肤的原始参数"><RotateCcw size={13}/>重置</button></div>
 <div className="lab-block"><h3>内置皮肤</h3><div className="lab-skins">{skins.map(s=>{
 const p=palette(s)
 return <button key={s.id} aria-pressed={s.id===skin.id} onClick={()=>pick(s)}><i style={{background:'linear-gradient(125deg,'+p.panel+' 0 45%,'+p.accent+' 46% 100%)'}}/>{s.name}</button>
 })}</div></div>
 <div className="lab-block"><h3>圆角 <small>{config.radius} px</small></h3>
 <div className="lab-steps" role="group" aria-label="圆角">{shapes.map(([name,r])=><button key={r} onClick={()=>change('radius',r)} aria-pressed={r===config.radius}><i style={{borderTopLeftRadius:r}}/>{name}</button>)}</div>
 {!shapes.some(s=>s[1]===config.radius)&&<div className="lab-note">此皮肤使用独立圆角值</div>}</div>
 {[[sizes,'density','界面密度'],[fonts,'uiFont','界面字体'],[panels,'panelStyle','卡片层次']].map(([options,key,name])=><div className="lab-block" key={key}><h3>{name}</h3><Seg options={options} title={name} value={config[key]} change={v=>change(key,v)}/></div>)}
 <div className="lab-block"><h3>主题颜色</h3><div className="lab-swatches">{[['强调','accent'],['文字','ink'],['背景','bgSolid'],['卡片','panel'],['边框','line']].map(([label,key])=><span key={key} title={palette(config)[key]}><i style={{background:palette(config)[key]}}/>{label}</span>)}</div></div>
 <div className="lab-sidefoot"><Box size={14}/>离线预览，修改仅本页有效</div>
 </aside>
}
function Metrics({values}){
 return <div className="lab-metrics">{values.map((v,i)=><div key={i}><svg width="36" height="36" viewBox="0 0 36 36" fill="none" aria-hidden="true"><path d="M4 33V4H33" stroke="currentColor" opacity=".35" strokeDasharray="2 3"/><path d={'M4 33V'+(4+v)+' Q4 4 '+(4+v)+' 4 H33'} stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"/><circle cx="4" cy="33" r="2" fill="currentColor"/><circle cx="33" cy="4" r="2" fill="currentColor"/></svg><div><span>{labels[i]}</span><b>{v}<small> px</small></b></div></div>)}</div>
}
function Section({title,icon:Icon,action,children,more}){
 return <section className="lab-section"><div className="lab-heading"><h3><Icon size={16}/>{title}</h3>{action}</div><div className={'lab-box '+(more||'')}>{children}</div></section>
}
function Gallery({skin,config,variant,go,notify,openDialog,folder,setFolder,applied,setApplied}){
 const [on,toggle]=useState(true),[auto,setAuto]=useState(false),[view,setView]=useState('all'),[sort,setSort]=useState('按最近更新'),[text,setText]=useState('')
 const [show,setShow]=useState(false),[count,setCount]=useState(3)
 useEffect(()=>{
 if(!show)return
 const close=e=>{if(e.key==='Escape'||(!e.key&&!e.target.closest('.lab-actions')))setShow(false)}
 document.addEventListener('pointerdown',close);document.addEventListener('keydown',close)
 return()=>{document.removeEventListener('pointerdown',close);document.removeEventListener('keydown',close)}
 },[show])
 const rows=chains.map(c=>{
  const node=c.nodes[0]
  if(c.outcome?.pendingReview)return [node.title,'待验收','wait',CircleAlert,node.bot]
  if(node.column==='done')return [node.title,'已完成','done',CircleCheck,node.bot]
  return [node.title,'进行中','live',Clock3,node.bot]
 })
 const levels=variant==='B'?proposed(config.radius):[['default','default-light'].includes(config.id)?16:12,config.id==='default'?11:Math.min(18,Math.max(8,Math.round(config.radius*1.12))),7,config.id==='default'?3:config.radius]
 const save=()=>{setApplied(folder.trim());setFolder(folder.trim());notify('目录已在本次预览中更新')}
 const jump=(s,page)=> <button className="lab-text" onClick={()=>go(s,page)}>{s==='chain'?'进入责任链':'在设置中查看'} <ArrowUpRight size={14}/></button>
 return <div className="lab-catalog">
 <div className="lab-title"><div><h1>{skin.name}</h1><span>{variant==='B'?'统一方案':'当前样式'} · {shapes.find(s=>s[1]===config.radius)?.[0]||'预设'} · {sizes.find(s=>s[1]===config.density)?.[0]}</span></div><Metrics values={levels}/></div>
 <div className="lab-cols"><div className="lab-stack">
 <Section title="目录表单" icon={Folder} action={jump('settings','common')} more="lab-directory">
 <SettingCard ariaLabel="默认路径"><SettingField stack label="选择项目起始目录" htmlFor="lab-path" hint="添加项目时点「选择文件夹」，从这个文件夹开始选。不填就从系统默认的位置开始。">
 <div className="settings-row"><input className="field mono" id="lab-path" value={folder} placeholder={'例如 G:'+String.fromCharCode(92)+'PROJECT'} onChange={e=>setFolder(e.target.value)} onKeyDown={e=>{if(e.key==='Enter')save()}}/>
 <button className="btn-ghost small" onClick={()=>openDialog('folder')}>选择…</button><button className="btn-primary small" disabled={folder.trim()===applied} onClick={save}>保存</button></div>
 </SettingField></SettingCard></Section>
 <Section title="任务列表" icon={Layers3} action={jump('chain')} more="lab-tasks">
 <div className="lab-line"><Seg title="任务筛选" value={view} options={[[ '全部','all'],['待验收','wait'],['已完成','done']]} change={setView}/>
 <select aria-label="排列方式" className="field" value={sort} onChange={e=>setSort(e.target.value)}><option>按最近更新</option><option>按创建时间</option></select></div>
 {view!=='all'&&!rows.some(r=>r[2]===view)&&<p className="lab-muted">没有符合条件的任务。</p>}
 {(sort==='按最近更新'?rows:rows.slice().reverse()).map(([name,label,status,Icon,bot])=>{
 return view==='all'||view===status?<button className="lab-task" key={name} onClick={()=>go('chain',name)}><span className="lab-task-name">{name}</span><span className="lab-avatar"><BotAvatar size={20} botId={null} name={bot.name}/>{bot.name}</span><span className={'lab-badge '+status}><Icon size={13}/>{label}</span><ChevronRight size={14}/></button>:null
 })}</Section>
 <Section title="输入与反馈" icon={MessageSquareText} more="lab-compose">
 <textarea className="field" rows={2} maxLength={200} placeholder="填写追加要求，试试多行文字…" aria-label="追加要求" value={text} onChange={e=>setText(e.target.value)}/>
 <div className="lab-line"><span className="lab-muted">{text.length} / 200</span><button className="btn-primary small" disabled={!text.trim()} onClick={()=>{setText('');notify('已模拟发送，未连接真实会话')}}>发送 <ArrowRight size={13}/></button></div>
 </Section>
 </div><div className="lab-stack">
 <Section title="按钮与选择" icon={MousePointer2} more="lab-buttons">
 <div className="lab-actions"><button className="btn-primary" onClick={()=>notify('预览已确认')}><Check size={15}/>确认</button><button className="btn-ghost" onClick={()=>notify('已取消')}>取消</button><button className="btn-ghost" disabled>不可用</button><button className="btn-ghost lab-icon" aria-label="更多操作" aria-expanded={show} onClick={()=>setShow(!show)}><Ellipsis size={17}/></button>
 {show&&<div className="lab-menu" onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))setShow(false)}}><button onClick={()=>{setShow(false);go('settings','worktrees')}}><FolderOpen size={14}/>工作树管理</button><button onClick={()=>{setShow(false);openDialog('confirm')}}><RotateCcw size={14}/>恢复默认值</button></div>}</div>
 <div className="lab-row"><label htmlFor="lab-alert">应用内通知</label><SettingSwitch id="lab-alert" checked={on} onChange={toggle}/></div>
 <div className="lab-row"><label htmlFor="lab-audio">提示音</label><SettingSwitch id="lab-audio" disabled={!on} checked={on&&auto} onChange={setAuto}/></div>
 <div className="lab-row"><span>并行任务上限</span><div className="lab-counter"><button aria-label="减少" disabled={count<=1} onClick={()=>setCount(count-1)}><Minus size={14}/></button><output>{count}</output><button aria-label="增加" disabled={count>=10} onClick={()=>setCount(count+1)}><Plus size={14}/></button></div></div></Section>
 <Section title="弹窗与操作" icon={Columns2} action={<button className="lab-text" onClick={()=>openDialog('confirm')}>试用弹窗 <Maximize2 size={13}/></button>} more="lab-stage">
 <div className="lab-mini"><span className="lab-mini-icon"><RotateCcw size={18}/></span><strong>恢复默认路径？</strong><p>下次添加项目时，从系统默认目录开始选择。已有项目不受影响。</p><div><button className="btn-ghost small" onClick={()=>notify('已保留当前路径')}>取消</button><button className="btn-primary small" onClick={()=>openDialog('confirm')}>恢复默认</button></div></div>
 </Section>
 <div className="lab-explain"><span><Box size={15}/>形状规则</span><p>{variant==='B'?'窗口包住卡片，输入框保留较小圆角。头像、状态标签和开关保持原有形状。':'现有卡片最小圆角为 8 px，输入框固定 7 px。部分页面另有自己的尺寸。'}</p></div>
 </div></div></div>
}
function Compare({config,variant,change,go}){
 const values=r=>variant==='B'?proposed(r):[12,Math.min(18,Math.max(8,Math.round(r*1.12))),7,r]
 return <div className="lab-catalog lab-comparison">
 <div className="lab-title"><div><h1>圆角对照</h1><span>{config.name} · {variant==='B'?'统一方案':'当前样式'} · 点击任意一行试用</span></div>
 <button className="lab-text" onClick={()=>go('gallery')}>返回总览 <ArrowRight size={15}/></button></div>
 <div className="lab-matrix">
 <div className="lab-columns"><span>圆角档位</span>{labels.map(l=><span key={l}>{l}</span>)}<span>组合效果</span></div>
 {shapes.map(([name,r])=>{
 const [win,card,input,button]=values(r)
 return <button className="lab-sample" aria-pressed={config.radius===r} key={name} onClick={()=>{change('radius',r);go('gallery')}}>
 <span className="lab-sample-name"><i>{config.radius===r&&<Check size={12}/>}</i><b>{name}</b></span>
 {[win,card,input,button].map((n,i)=><span className="lab-corner" key={i}><i style={{borderTopLeftRadius:n}}/><span>{n}<small> px</small></span></span>)}
 <span className="lab-sample-pane" style={{borderRadius:win}}><span style={{borderRadius:card}}><span style={{borderRadius:input}}><Folder size={14}/>项目目录</span><b style={{borderRadius:button}}>选择</b></span></span>
 </button>
 })}
 </div>
 <div className="lab-explain"><span><Box size={15}/>对照说明</span><p>「现状」按设置页的窗口、目录卡片、输入框和保存按钮展示。「方案」让责任链和设置中心共享同一组尺寸。按钮实际弧度受自身高度限制。</p></div>
 </div>
}
function App(){
 const [skin,setSkin]=useState(initial),[edits,setEdits]=useState(()=>Object.fromEntries([['radius',shapes],['density',sizes],['uiFont',fonts],['panelStyle',panels]].filter(([k])=>params.has(k)).map(([k,list])=>[k,choose(list,k,initial[k])])))
 const [scene,setScene]=useState(fromQuery),[variant,setVariant]=useState(mode),[fold,setFold]=useState(innerWidth<940),[where,setWhere]=useState('common')
 const [focus,setFocus]=useState(null),[dialog,setDialog]=useState(''),[open,setOpen]=useState(true),[hint,setHint]=useState(''),[,paint]=useState(0)
 const [folder,setFolder]=useState(''),[applied,setApplied]=useState(''),timer=useRef()
 const config=useMemo(()=>Object.keys(edits).length?{...skin,...edits,id:'lab-'+skin.id}:skin,[skin,edits])
 const change=(k,v)=>setEdits(cur=>({...cur,[k]:v}))
 const pick=s=>{setSkin(s);setEdits({})}
 function notify(text){clearTimeout(timer.current);setHint(text);timer.current=setTimeout(()=>setHint(''),2100)}
 window.notice=notify;window.repaint=()=>paint(n=>n+1)
 function go(next,target){
 setDialog('');setOpen(true)
 if(next==='settings')setWhere(target||'common')
 if(next==='chain')setFocus(target||null)
 setScene(next)
 if(innerWidth<940)setFold(true)
 }
 useLayoutEffect(()=>{
 const root=document.documentElement
 applySkin(config);root.dataset.layer=config.panelStyle;root.dataset.variant=variant;root.dataset.scene=scene;root.dataset.fold=String(fold)
 const r=proposed(config.radius)
 for(const [i,k] of ['window','card','field','button'].entries())root.style.setProperty('--lab-'+k,r[i]+'px')
 root.style.setProperty('--lab-native-window',['default','default-light'].includes(config.id)?'16px':'12px')
 root.style.setProperty('--lab-pad',({compact:12,standard:16,comfortable:19})[config.density]+'px')
 root.style.setProperty('--lab-now-card',(config.id==='default'?11:Math.min(18,Math.max(8,Math.round(config.radius*1.12))))+'px')
 const q=new URLSearchParams({scene,variant,skin:skin.id,...edits})
 try{history.replaceState(null,'','?'+q)}catch{}
 },[config,variant,scene,fold])
 useEffect(()=>{
 if(scene!=='chain')return
 document.querySelector('.rc-trigger')?.click()
 if(focus){
 const obs=new MutationObserver(()=>{const node=[...document.querySelectorAll('.rc-branch-item')].find(n=>n.title===focus)
 if(node){obs.disconnect();node.click()}})
 obs.observe(document.body,{childList:true,subtree:true})
 return()=>obs.disconnect()
 }
 },[scene,focus])
 useEffect(()=>{const key=e=>{if(e.target.closest('input,textarea,select,[contenteditable],[role=tablist],[role=radiogroup],[role=separator],[role=tree],.modal'))return
 if(e.key==='ArrowLeft'||e.key==='ArrowRight')setVariant(v=>v==='A'?'B':'A')}
 window.addEventListener('keydown',key);return()=>window.removeEventListener('keydown',key)},[])
 useEffect(()=>{
  const mq=matchMedia('(max-width:939px)')
  const resize=()=>setFold(mq.matches)
  mq.addEventListener('change',resize)
  return()=>mq.removeEventListener('change',resize)
 },[])
 const jump=()=>notify('离线预览不会打开真实工作区')
 const host={link,state,profiles,tasks,onCanvas:jump,onTask:jump,bots}
 const launch=()=>{if(scene==='chain'&&!document.querySelector('.rc-modal'))document.querySelector('.rc-trigger')?.click();else setOpen(true)}
 return <>
 <header id="lab-head"><div className="lab-brand"><span className="lab-logo"><i/><i/><i/></span><strong>AMO Studio</strong><em>外观原型</em></div>
 <nav aria-label="预览场景">{scenes.map(([id,name,Icon])=><button aria-pressed={scene===id} key={id} onClick={()=>scene===id?launch():go(id)}><Icon size={16}/>{name}</button>)}</nav>
 <div className="lab-head-actions"><Seg title="对照模式" options={[[ '现状','A'],['方案','B']]} value={variant} change={setVariant}/><button className="lab-tool" aria-label={fold?'展开参数':'收起参数'} title={fold?'展开参数':'收起参数'} onClick={()=>setFold(!fold)}>{fold?<PanelLeftOpen size={18}/>:<PanelLeftClose size={18}/>}</button></div></header>
 {!fold&&<Side {...{skin,config,change,pick}} reset={()=>{setEdits({});notify('已恢复「'+skin.name+'」的预设参数')}}/>}
 {!fold&&<button id="lab-dismiss" aria-label="关闭参数面板" onClick={()=>setFold(true)}/>}
 <main id="lab-main" key={scene}>
 {scene==='compare'?<Compare {...{config,variant,change,go}}/>:scene==='gallery'?<Gallery {...{skin,config,variant,go,notify,folder,setFolder,applied,setApplied}} openDialog={setDialog}/>:scene==='chain'?<ResponsibilityHub link={link} id="b0" kind="bot" deliveries={deliveries} directory={{...host,...state}} tasks={tasks} profiles={profiles} onOpen={jump} onContact={jump}/>:open?<SettingsDialog link={link} state={state} settings={settings} page={where} onClose={()=>setOpen(false)} onOpenTask={jump} onOpenBotChat={jump}/>:<button className="btn-primary" onClick={launch}>重新打开设置</button>}
 </main>
 {dialog&&<Modal portal label={dialog==='folder'?'选择目录':'恢复默认路径'} className="lab-popup" onClose={()=>setDialog('')}>
 <header className="modal-head" data-dialog-grip=""><strong>{dialog==='folder'?'选择目录':'恢复默认路径？'}</strong><button className="lab-tool" aria-label="关闭" onClick={()=>setDialog('')}><X size={17}/></button></header>
 {dialog==='folder'?<><p>以下为离线样例目录。</p>{state.workspaces.map(w=><button className="lab-dir" key={w.id} onClick={()=>{setFolder(w.path);setDialog('')}}><Folder size={17}/>{w.name}<small>{w.path}</small><ChevronRight size={14}/></button>)}</>:<><p>下次添加项目时，从系统默认目录开始选择。已有项目不受影响。</p><div className="lab-end"><button className="btn-ghost" onClick={()=>setDialog('')}>取消</button><button className="btn-primary" onClick={()=>{setApplied('');setFolder('');setDialog('');notify('已恢复默认路径')}}>恢复默认</button></div></>}
 </Modal>}
 {hint&&<div className="lab-toast" role="status">{hint}</div>}
 </>
}
class Safe extends React.Component{
 state={error:false}
 static getDerivedStateFromError(){return {error:true}}
 render(){return this.state.error?<div className="lab-toast">此操作需要真实后台。<button className="btn-ghost" onClick={()=>location.reload()}>返回预览</button></div>:this.props.children}
}
createRoot(document.getElementById('root')).render(<DeviceContext.Provider value={{enabled:true,settingsLoaded:true,manager:{state:async()=>({peers:[],trusted:[],name:'离线预览',addresses:[]}),change:async()=>{throw Error('未连接设备')}},managePeers:false,peers:[],cards:[]}}><Safe><App/></Safe></DeviceContext.Provider>)
