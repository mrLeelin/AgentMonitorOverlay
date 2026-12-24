// 设置原型 A，分组导航和固定底栏。
import React,{useState,useRef,useEffect} from 'react'
import {createRoot} from 'react-dom/client'
import '../../packages/ui/src/styles/base.css'
import '../../packages/ui/src/styles/controls.css'
import '../../packages/ui/src/settings/settings.css'
import '../../packages/ui/src/styles/workbench.css'
import '../../packages/ui/src/styles/motion.css'
import {SettingCard,SettingField} from '../../packages/ui/src/settings/SettingField'
import {IconRead,IconGlobe,IconPlan,IconAgent,IconTerminal,IconShield,IconEnvironment,IconSearch,IconChevronRight,IconX,IconCheck,IconSparkle,IconArrowDown,IconReply,IconWorktree,IconTrash} from '../../packages/ui/src/chat/icons'
import '../../packages/ui/src/newtask/newtask.css'
import './preview.css'

const catalogGroups=[
 ['general','使用偏好',IconPlan,'notice chat appearance scratchpad'],
 ['models','模型与会话',IconAgent,'models routing execution-plan topic-memory prompt-templates quota stats'],
 ['advanced','项目与权限',IconShield,'common worktrees lead-permissions safety git-editor'],
 ['tools','工具与自动化',IconTerminal,'bots skills mcp duty devices'],
 ['maintenance','系统与数据',IconEnvironment,'network features experimental data']
].map(([id,name,Icon,items])=>({id,name,Icon,items:items.split(' ')}))
const foot=['plugins','gorilla','maintenance']

const pages=Object.fromEntries(CATALOG.map(p=>[p.id,p]))
Object.assign(pages,{notice:{label:'通知与侧边栏'},chat:{label:'对话与快捷键'},safety:{label:'操作确认'},plugins:{label:"插件管理",keywords:"内部插件 外部插件 安装 授权 任务摘要 自动刷新"}})
pages.maintenance.label='环境与维护'
const fields={
 hdr:['HDR 显示（scRGB）','仅适用于已开启 HDR 的 Windows 设备。正式版重启后生效。',false,IconEnvironment,'cyan'],
 view:['工作步骤展示','控制对话中工作步骤的展开程度。',['标准','简洁','详细','完全展开'],IconRead,'cyan'],
 notify:['应用内通知','在 Studio 内显示通知。',true,IconSparkle,'cyan'],
 sound:['提示音','收到通知时播放提示音。',true,IconCheck,'green'],
 inbox:['收件箱与运行中分组','在侧边栏单独显示待处理和运行中的任务。',true,IconPlan,'purple'],
 send:['发送与开始快捷键','在对话输入框中发送消息或开始任务。',['Enter 发送，Shift+Enter 换行','Ctrl+Enter 发送，Enter 换行'],IconTerminal,'cyan'],
 follow:['后续消息处理方式','会话正在运行时，决定下一条消息何时发送。',['本轮结束后发送','插入当前回合'],IconReply,'amber'],
 todo:['放进待办快捷键','关闭后仍可点击「放进待办」。',['Alt+Enter','Ctrl+Shift+Enter','关闭'],IconPlan,'green'],
 jump:['发送后跳到最新','关闭后保留当前阅读位置。',true,IconArrowDown,'green'],
 suggest:['建议的下一句','回复结束后在输入框显示建议，按 Tab 填入。',false,IconSparkle,'purple'],
 archive:['归档确认','归档任务前再次确认。',true,IconShield,'amber'],
 clean:['清理与删除确认','清理或删除前再次确认。',true,IconTrash,'red'],
 tree:['独立工作树自动放宽权限','仅用于预览权限入口，不会更改实际授权。',false,IconWorktree,'amber'],
 mode:['连接方式','跟随启动环境时，使用启动 Studio 时的代理环境变量。',['跟随启动环境','手动代理','直接连接'],IconEnvironment,'cyan'],
 plan:['规划方式','控制会话何时使用执行清单。',['智能规划','不使用','强制规划'],IconPlan,'green']
}
const cards={
 appearance:[['显示','hdr']],

 notice:[['通知','notify sound'],['侧边栏','inbox']],
 chat:[['输入与发送','send follow todo'],['阅读与建议','view jump suggest']],
 safety:[['任务操作','archive clean'],['工作树权限','tree']],
 network:[['模型连接代理','mode']],
 'execution-plan':[['执行清单','plan']]
}
const fieldAliases={send:'回车 输入',follow:'排队 插话',sound:'铃声 声音',notify:'消息提醒',hdr:'亮度',mode:'代理 proxy'}
const aliases={appearance:'亮度 界面',notice:'声音 铃声 消息提醒 界面',chat:'回车 换行 排队 插话 输入 界面',safety:'清除 界面 权限',network:'代理 proxy'}
function Plugins({values,save,go}){
 const [filter,setFilter]=useState('全部')
 const [install,stage]=useState(false)
 const update=patch=>save({...values,...patch})
 const {usage=true,external=false,read=false,workspace='',alerts=false,refresh=true}=values
 const count=Number(read)+Number(alerts)
 return <>
 <div className="settings-row">
 {['全部','内部插件','外部插件'].map(name=><button className="chip" key={name} aria-pressed={filter===name} onClick={()=>setFilter(name)}>{name}</button>)}
 <button className="btn-ghost small" style={{marginLeft:'auto'}} onClick={()=>{stage(!install);setFilter('外部插件')}}>{install?'取消预览':'从本地安装…'}</button>
 </div>
 {install&&<SettingCard title="安装预览 · 示例包">
 <SettingField label="桌面提醒 1.0.0" hint="申请在工作台显示通知。安装后默认停用，启用时再授权。">
 <button className="btn-primary small" onClick={()=>{update({installed:true});stage(false)}} disabled={values.installed}>{values.installed?'已安装':'模拟安装'}</button></SettingField></SettingCard>}
 {filter!=='外部插件'&&<SettingCard title="用量统计" extra={<span className="settings-pill">内部插件 · {usage?'已启用':'已停用'}</span>}>
 <SettingField label="用量统计" hint={usage?'可从「模型与会话」打开统计页。':'启用后恢复「模型与会话」下的统计页。'}>
 <div className="settings-row">{usage&&<button className="btn-ghost small" onClick={()=>go('stats')}>打开统计页</button>}
 <button className="btn-ghost small" onClick={()=>update({usage:!usage})}>{usage?'停用':'启用'}</button></div></SettingField>
 {usage&&<SettingField label="统计页自动刷新" hint="收到用量更新通知后刷新当前范围。" htmlFor="refresh"><input type="checkbox" className="settings-switch" id="refresh" checked={refresh} onChange={()=>update({refresh:!refresh})}/></SettingField>}
 </SettingCard>}
 {filter!=='内部插件'&&<>
 <SettingCard title="任务摘要 · 示例" extra={<span className="settings-pill">外部插件 · {external?'已启用':'已停用'}</span>}>
 <SettingField label={external?'已授权 '+count+' 项':'启用时授权'} hint={external?'先停用，再修改权限或工作区。':'只勾选需要的权限，也可不授予权限。'} stack>
 <div className="grant">
 <label><input type="checkbox" checked={read} disabled={external} onChange={()=>update({read:!read,workspace:''})}/> 读取所选工作区的任务标题和所在列</label>
 {read&&<select className="field" aria-label="授权工作区" disabled={external} value={workspace} onChange={e=>update({workspace:e.target.value})}><option value="">请选择工作区</option><option>示例项目 A</option><option>示例项目 B</option></select>}
 <label><input type="checkbox" checked={alerts} disabled={external} onChange={()=>update({alerts:!alerts})}/> 在工作台显示通知</label>
 </div></SettingField>
 <div className="settings-row end plugin-actions"><span className="settings-hint">{read&&!workspace?'请先选择授权工作区':external&&workspace?'仅限 '+workspace:'仅在原型中模拟'}</span>
 <button className={external?'btn-ghost small':'btn-primary small'} disabled={read&&!workspace} onClick={()=>update({external:!external})}>{external?'停用':count?'授权 '+count+' 项并启用':'无权限启用'}</button></div>
 </SettingCard>
 {values.installed&&<SettingCard title="桌面提醒 · 示例" extra={<span className="settings-pill">外部插件 · {values.reminder?'已启用':'已停用'}</span>}><SettingField label="在工作台显示通知" hint="此示例只演示安装和通知授权。"><button className="btn-ghost small" onClick={()=>update({reminder:!values.reminder})}>{values.reminder?'停用':'授权通知并启用'}</button></SettingField></SettingCard>}
 </>}
 </>
}
function App(){
 const [page,setPage]=useState('chat')
 const [open,setOpen]=useState(true),[light,setLight]=useState(false)
 const [expanded,expand]=useState(['general'])
 const [query,search]=useState(''),[values,save]=useState({})
 const usage=values.usage!==false
 const groups=catalogGroups.map(g=>({...g,items:g.items.filter(id=>id!=='stats'||usage)}))
 const ids=groups.flatMap(g=>g.items)
 const input=useRef(null)
 const q=query.trim().toLowerCase()
 const groupOf=id=>groups.find(g=>g.items.includes(id))
 const matches=(s)=>s?.toLowerCase().includes(q)
 const hits=[...ids,...foot].flatMap(id=>{
   const keys=cards[id]?.flatMap(([,list])=>list.split(' '))||[]
   const found=keys.filter(k=>matches([fields[k][0],typeof fields[k][2]==='boolean'?'':fields[k][2],fieldAliases[k]].join(' ')))
   if(found.length)return found.map(k=>[id,k])
   return matches([pages[id].label,pages[id].keywords,id==='plugins'&&!usage?'用量统计 已停用':'',aliases[id],groupOf(id)?.name].join(' '))?[[id,null]]:[]
 })
 function go(id,k?){
   setPage(id);search('')
   const group=groupOf(id)
   if(group&&!expanded.includes(group.id))expand([...expanded,group.id])
   requestAnimationFrame(()=>{
     const el=document.getElementById(k||'')
     if(el){el.focus();el.scrollIntoView({block:'center'});el.animate([{outline:'2px solid var(--primary)'},{outline:'2px solid transparent'}],{duration:1400})}
     document.querySelector('nav [aria-selected=true]')?.scrollIntoView({block:'nearest'})
   })
 }
 useEffect(()=>{
   function key(e){
     if(e.ctrlKey&&e.key.toLowerCase()==='k'){e.preventDefault();input.current?.select()}
     if(e.key==='Escape')query?search(''):setOpen(false)
   }
   window.addEventListener('keydown',key)
   return ()=>window.removeEventListener('keydown',key)
 },[query])
 function tab(id){
   return <button key={id} className="settings-tab" aria-selected={page===id} onClick={()=>go(id)}>{pages[id].label}</button>
 }
 function row(k){
   const [label,hint,opts,Icon,tone]=fields[k]
   const val=values[k]??(Array.isArray(opts)?opts[0]:opts)
   const change=v=>save({...values,[k]:v})
   return <SettingField key={k} htmlFor={k} label={label} hint={hint} icon={<Icon/>} iconTone={tone}>
     {Array.isArray(opts)?<select id={k} className="field" title={val} value={val} onChange={e=>change(e.target.value)}>{opts.map(o=><option key={o}>{o}</option>)}</select>:
     <input className="settings-switch" type="checkbox" id={k} checked={val} onChange={e=>change(e.target.checked)}/>}
   </SettingField>
 }
 const active=groupOf(page)
 return <>
 {open&&<div className="modal-backdrop settings-backdrop"><div className="modal settings-modal" role="dialog" aria-label="设置">
 <div className="settings-body">
 <div className="settings-sidebar">
 <div className="settings-sidebar-head">
 <div className="settings-sidebar-title-row"><span className="settings-title">设置</span>{q&&<span className="settings-pill brand">匹配 {hits.length}</span>}</div>
 <div className="settings-search"><span className="settings-search-icon"><IconSearch/></span>
 <input className="field" ref={input} value={query} placeholder="搜索设置" onChange={e=>search(e.target.value)} onKeyDown={e=>{if(e.key==='Enter'&&hits.length)go(...hits[0])}}/>
 {query?<button className="settings-search-clear" aria-label="清空搜索" onClick={()=>search('')}><IconX/></button>:<span className="settings-search-kbd">Ctrl K</span>}</div></div>
 <nav className="settings-nav">
 {q?<span className="settings-hint">按 Enter 打开首项</span>:<>
 {groups.map(({id,name,Icon,items})=><div className="settings-group" data-settings-group={id} key={id}>
 <button className="settings-group-toggle" aria-expanded={expanded.includes(id)} data-current={active?.id===id} onClick={()=>expand(expanded.includes(id)?expanded.filter(i=>i!==id):[...expanded,id])}><Icon/>{name}<span className="settings-group-arrow"><IconChevronRight/></span></button>
 {expanded.includes(id)&&<div className="settings-group-reveal" data-expanded="true"><div className="settings-group-pages"><div className="settings-group-tabs">{items.map(tab)}</div></div></div>}
 </div>)}</>}
 </nav>
 <div className="settings-sidebar-foot">{foot.map(id=><button key={id} className="settings-foot-btn" aria-current={page===id?'page':undefined} onClick={()=>go(id)}>{id==='plugins'?<IconTerminal/>:id==='gorilla'?<IconGlobe/>:<IconEnvironment/>}{pages[id].label}</button>)}</div>
 </div>
<div className="settings-page">
 <header className="settings-page-head"><div className="settings-page-titles">
 {!q&&active&&<span className="settings-page-crumb">{active.name}</span>}
 <h2 className="settings-page-title">{q?'搜索结果':pages[page].label}</h2></div>
 <button className="settings-close" aria-label="关闭设置" onClick={()=>setOpen(false)}><IconX/></button></header>
 <div key={page+q} className="settings-page-content" data-layout="form"><div className="settings-page-inner">
 {q?<>{hits.length===0?<div className="settings-search-empty">没有找到「{query}」，试试「回车」「提示音」或「代理」。<button className="btn-ghost" onClick={()=>search('')}>返回{pages[page].label}</button></div>:
 <SettingCard title="点击结果，前往对应设置">{hits.map(([id,k])=><button className="result" key={id+k} onClick={()=>go(id,k)}><span>{k?fields[k][0]:pages[id].label}</span><span className="settings-hint">{[groupOf(id)?.name,k&&pages[id].label].filter(Boolean).join(' / ')}</span><IconChevronRight/></button>)}</SettingCard>}</>:<>
 {page==='plugins'&&<Plugins values={values} save={save} go={go}/>}
 {page==='stats'&&<div className="settings-row"><span className="settings-hint">由内部插件「用量统计」提供</span><button className="btn-ghost small" onClick={()=>go('plugins')}>管理插件</button></div>}
 {page!=='plugins'&&(cards[page]?.map(([title,list])=><SettingCard title={title} key={title}>{list.split(' ').map(row)}
 {page==='network'&&values.mode==='手动代理'&&<SettingField label="代理地址" htmlFor="proxy"><input id="proxy" className="field" placeholder="仅演示，不会连接" value={values.proxy||''} onChange={e=>save({...values,proxy:e.target.value})}/></SettingField>}
 </SettingCard>)??<><p className="settings-page-intro">此页沿用原有内容，本轮仅预览入口位置。</p><SettingCard title="页面内容"><div className="result">{pages[page].keywords.split(' ').slice(0,6).join(' · ')}</div></SettingCard></>)}

 </>}
 </div></div></div></div></div></div>}
 <footer className="demo"><span>离线原型</span>
 <button className="btn-ghost small" onClick={()=>{document.documentElement.dataset.theme=light?'dark':'light';setLight(!light)}}>{light?'深色':'浅色'}</button>
 {!open&&<button className="btn-primary small" onClick={()=>setOpen(true)}>重新打开设置</button>}</footer>
 </>
}
createRoot(document.getElementById('root')).render(<App/>)
