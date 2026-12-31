import React,{useState,useEffect} from 'react'
import {createRoot} from 'react-dom/client'
import {evaluateDryRun} from '../../../packages/ui/src/settings/WorktreeReclaimPanel'
import {ResponsibilityHub} from '../../../packages/ui/src/task/ResponsibilityHub'
import {SettingsDialog} from '../../../packages/ui/src/settings/SettingsDialog'
import {DeviceContext} from '../../../packages/ui/src/devices/useDeviceDesk'
import {emitHostEvent} from '../../../packages/ui/src/host/events'
import {DEFAULT_ROUTING_BEHAVIORS,DEFAULT_WORKTREE_SETTINGS,DEFAULT_CHAT_SETTINGS,studioCatalog} from '@amo-studio/protocol'
import {applySkin,toggleSkinMode} from '../../../packages/ui/src/lib/skin'
import {ChevronLeft,ChevronRight,RotateCcw} from 'lucide-react'
const link={url:'offline',token:''}
const at=(m=0)=>new Date(Date.UTC(2026,11,30,1,m)).toISOString()
const bots=['工程助手','验收助手','文档助手','设计助手'].map((name,i)=>({id:'b'+i,name,profileId:'offline',purpose:'界面协作',memory:'',description:'界面协作组',skills:[],permissions:[],workspaceIds:['p0'],enabled:true,createdAt:at(),updatedAt:at()}))
const contact=i=>({kind:'bot',id:bots[i].id,label:bots[i].name,bot:bots[i]})
const node=(id,title,i=0,parentId?,lead=false,status='进行中')=>({id,title,bot:bots[i],parentId,lead,status,project:'AMO Studio',pending:0,column:status==='已完成'?'done':'doing',updatedAt:at(126),sessionId:'s'+id})
const group={kind:'group',id:'g',label:'界面协作组'}
const origin=contact(0)
const root={...node('a','任务状态入口',0,null,true),requirement:'只在任务会话显示和修改状态，机器人聊天隐藏状态。保留原有快捷键。'}
const chains=[
 {rootId:'a',origin,contact:group,mode:'strict',nodes:[root,node('b','核对聊天与任务入口',1,'a',true),{...node('c','运行界面回归检查',1,'b',false,'等待审批'),pending:1},{...node('d','整理验收说明',2,'a',false,'等待回复'),pending:1},node('e','校对状态菜单',3,'b',false,'已完成')],actions:[
 {revision:'approval',taskId:'c',request:{kind:'approval',item:{id:'ac',type:'approval',sessionId:'sc',kind:'command',state:'pending',summary:'npm run e2e -- status-menu.spec.ts',detail:'仅在隔离测试环境检查状态菜单'}}},
 {revision:'decision',taskId:'d',request:{kind:'decision',decision:{id:'dd',sessionId:'sd',createdAt:at(120),question:'验收说明需要附上完整日志吗？',options:['附上日志','仅保留摘要'],detail:'两种方式均保留操作截图。'}}}],
 replyPreview:'机器人聊天的状态文字已隐藏。任务会话保留状态菜单，正在核对窄窗口下的显示。',transfer:{revision:'t',targets:[origin,contact(1),contact(2)]},transfers:[{at:at(50),to:group,label:group.label,reason:'集中处理本轮验收问题'}]},
 {rootId:'f',origin,contact:origin,mode:'strict',nodes:[node('f','调整弹窗拖动范围')],actions:[],outcome:{id:'rf',status:'待验收',summary:'支持拖动标题栏，窗口缩小时保留可见的关闭入口。',verification:'已在普通窗口和窄窗口中检查拖动、关闭和重开。',pendingReview:true}},
 {rootId:'h',origin,contact:origin,mode:'delivery',nodes:[node('h','复核聊天输入框',0,null,false,'已完成')],actions:[],outcome:{id:'rh',status:'已交付',summary:'单人对话隐藏收件说明，多人对话显示收件人数。',verification:'已检查单人、多人和附件预览。',supplement:true}}]
for(const c of chains)c.followUp={revision:c.rootId,sessionId:'s'+c.rootId,reopen:c.rootId==='h'}
const interactions=[{id:'q',createdAt:at(37),sender:bots[0],recipient:bots[3],text:'窄窗口是否保留状态图标？',status:'已答复',reply:'仅在任务中保留。'}]
const tasks=chains.flatMap(c=>c.nodes.map(n=>({...n,lead:n.lead||undefined,managerTaskId:n.parentId,workspaceId:'p0',createdAt:at(),description:n.requirement||n.title,botId:n.bot.id,personalReview:!!c.outcome,column:n.id==='f'?'review':n.column,finalDelivery:c.outcome?'strict':undefined,labels:[],tags:[],attachments:[]})))
const workspaces=['AMO Studio','AMO Reviewer','便签'].map((name,i)=>({id:'p'+i,name,path:'D:/Preview/'+['Studio','Reviewer','Notes'][i],createdAt:at(),updatedAt:at()}))
const worktrees=['using','dirty','ready','using','unmerged','ready','blocked'].map((state,i)=>{
 const w=workspaces[[0,0,0,1,1,2,2][i]],name=['任务会话状态','弹窗拖动范围','聊天输入框','批注侧栏','文件对比','便签搜索','快捷键冲突'][i]
 return {id:'w'+i,state,kind:['lead','task','task','lead','fork','task','task'][i],name,workspaceId:w.id,workspace:w.name,repoPath:w.path,owner:name,head:'ead92b'+i,branch:'ui/'+['status','drag','composer','review','diff','search','keys'][i],path:w.path+'-wt/'+i,occupants:state==='using'?[{name,status:'进行中'}]:[],reason:['会话运行中','有未提交修改','已合并','会话运行中','存在未合并提交','已合并','等待检查'][i],createdAt:at(),releasedAt:state==='using'?null:at(88),reclaimAt:null}
})
const leadTask=tasks[0]
leadTask.botLead={kind:'appointed',term:{termId:'demo',state:'active',generation:1,botId:bots[0].id,name:bots[0].name}}
const profiles=[{id:'offline',label:'Codex',runtime:'codex',provider:null,model:null}]
const state={workspaces,tasks,profiles,topics:[],sessions:[],bots,items:[],groups:[],decisions:[],todos:[],canvases:[],agents:[],projects:[],presets:[],seq:1}
const internalPlugins=[['usage','用量统计','stats'],['unity','Unity 验收','unity-verification','unity.verify'],['refs-drive','ReFS 虚拟磁盘','refs-drive','refs.plan'],['gorilla','平台接入',null,'gorilla.board'],['orders','团队工单',null,'orders.manage'],['chat','聊天',null,'chat.messaging']].map(([id,name,settingsPage,permission])=>({id,name,settingsPage,preferences:{autoRefresh:false},permissions:permission?[permission]:[],installed:true,enabled:true,state:'ready',version:'1.0.0',apiVersion:1,description:name+' · 离线预览',dependencies:[],revision:1}))
let settings={internalPlugins,modules:Object.fromEntries(studioCatalog.ids.map(i=>[i,true])),botsEnabled:true,teamTasksEnabled:true,commonWorkspace:{name:'公共目录',path:'D:/Preview/Common',id:'common'},planeWorktreeRetentionDays:7,unityFrameRetentionDays:7,worktrees:structuredClone(DEFAULT_WORKTREE_SETTINGS),presets:[],disabledFeatures:[],experimentalFeatures:[],modelPrefs:{},quotaDisplay:{},quickModels:[],projectGroups:[],topicGroups:[],autoCompactProfiles:{},claudeLocal:{dir:'',signedIn:false},claudeAccounts:{accounts:[]},routingConfig:{groups:[],rules:[],behaviors:DEFAULT_ROUTING_BEHAVIORS,botRoutes:[],defaultGroupId:null},network:{mode:'system'},executionPlanMode:'auto',subagentMode:'auto',subagentLimit:4,shellHelp:true,externalPlugins:[]}
const oldResult={id:'old-f',createdAt:at(63),state:'returned',summary:'已支持在标题栏拖动弹窗。',review:'请在缩小窗口后检查关闭入口。',verification:'已验证普通窗口拖动。'}
const deliveries=[oldResult,{id:'rf',createdAt:at(118),state:'submitted',summary:chains[1].outcome.summary}].map((r,i)=>({...r,taskId:'f',sessionId:'sf',project:'AMO Studio',version:i+1,title:chains[1].nodes[0].title,workspaceId:'p0',latest:i===1,total:0,verified:0,bot:bots[0]}))
const historyRows=[{id:'prev',taskId:'c',sessionId:'sc',at:at(75),kind:'question',label:'检查范围',status:'已回复'}]
const notify=message=>window.notice?.(message)
window.preview=async(_,route,params={},body={})=>{

 if(route.endsWith('/badge'))return {members:tasks.map(t=>t.id),pending:chains.reduce((n,c)=>n+c.actions.length+Number(!!(c.outcome?.pendingReview||c.outcome?.supplement)),0)}
 if(route.endsWith('/history/:rootId'))return historyRows.filter(r=>chains.find(c=>c.rootId===params.rootId)?.nodes.some(n=>n.id===r.taskId))
 if(route.endsWith('/respond')){
 const c=chains[0],n=c.nodes.find(n=>n.id===body.taskId)
 c.actions=c.actions.filter(a=>a.revision!==body.revision);n.pending=0;n.status='进行中'
 historyRows.unshift({id:body.revision,taskId:n.id,sessionId:n.sessionId,at:at(130),kind:body.response.kind,label:n.title,status:body.response.decision==='accept'?'已批准':body.response.decision?'已拒绝':'已回复'});notify('已模拟处理，可在审批与答复记录中查看');return {}
 }
 if(route.endsWith('/transfer')){const c=chains.find(c=>c.rootId===params.id);c.contact=c.transfer.targets.find(t=>t.id===body.target.id);c.transfers.unshift({at:at(137),to:c.contact,label:c.contact.label,reason:body.reason});notify('已模拟转交联系入口');return {}}
 if(route.endsWith('/follow-up')){const c=chains.find(c=>c.rootId===body.rootId);c.replyPreview='已追加要求：'+body.text;if(body.reopen){delete c.outcome;c.nodes[0].column='doing';c.followUp.reopen=false;c.nodes[0].status="进行中"}notify('已在原型中追加要求');return {queued:true}}
 if(route.endsWith('/workflow')){
 const c=chains.find(c=>c.nodes.some(n=>n.id===params.id))||chains[0],o=c.outcome
 const result={managerTaskId:null,model:'',...o,taskId:c.rootId,sessionId:'s'+c.rootId,createdAt:at(118),submittedByBotId:'b0',state:o?.supplement?'delivered':c.accepted?'accepted':'submitted',status:'submitted',acceptanceChecks:[],worktrees:[],artifacts:[],files:[],evidence:[],includedResultIds:[]}
 return {rootTaskId:c.rootId,results:o?(c.rootId==='f'?[{...result,...oldResult},result]:[result]):c.rootId==='a'?[{...result,taskId:'e',sessionId:'se',managerTaskId:'b',id:'resultE',summary:'已校对全部状态选项',verification:'任务会话可切换状态，机器人聊天无状态入口。',state:'accepted'}]:[],deliveryIssues:[],decisions:[],rootReviewGate:o?{resultId:o.id,blockers:[],supplement:o.supplement,dependentTasks:o.supplement?[{taskId:'a',title:root.title}]:[]}:undefined}
 }
 if(route.endsWith('/bot-lead/control')){
 const bot=bots.find(b=>b.id===body.botId)
 root.bot=bot;leadTask.bot=bot;leadTask.botId=bot.id;Object.assign(leadTask.botLead.term,{botId:bot.id,name:bot.name})
 notify('已模拟更换主控，原交办入口保留');return {}
 }
 if(route.endsWith('/user-review')||route.endsWith('/confirm-delivered')){
 const c=chains.find(c=>c.rootId===params.id)
 if(body.accept===false){deliveries[1].state='returned';delete c.outcome;c.replyPreview='已退回修改：'+body.review;c.nodes[0].status='进行中';c.nodes[0].column='doing';tasks.find(t=>t.id===params.id).column='doing';notify('本次退回仅在原型中生效');return {state:'returned'}}
 if(c.rootId==="f")deliveries[1].state="accepted";c.accepted=true;c.outcome={...c.outcome,pendingReview:false,supplement:false,status:'已验收'}
 c.nodes[0].column='done';c.nodes[0].status='已完成';tasks.find(t=>t.id===params.id).column='done';notify('已在原型中确认本版交付');return {state:'accepted'}
 }
 switch(route){
 case 'GET /api/responsibility/:kind/:id':return structuredClone(params.kind==='task'?{chains:[chains[0]],interactions:[]}:{chains,interactions})
 case 'POST /api/worktrees/cleanup':{
 const checked=worktrees.length,removed=[]
 for(let i=checked-1;i>=0;i--)if(evaluateDryRun(worktrees[i],settings.worktrees,settings.planeWorktreeRetentionDays,Date.now()).hit)removed.push(...worktrees.splice(i,1))
 notify('仅回收预览列表中的样例');return {checked,removed,skipped:checked-removed.length,errors:[]}}
 case 'GET /api/worktrees':return [...worktrees]
 case 'DELETE /api/worktrees/:id':{const i=worktrees.findIndex(w=>w.id===params.id);if(i>=0)worktrees.splice(i,1);notify('已从预览列表移除');return {}}
 case 'GET /api/settings':return settings
 case 'PUT /api/settings':settings={...settings,...body};emitHostEvent({type:'settings.updated',seq:2,settings});window.repaint();notify('只在本次预览生效');return settings
 case 'GET /api/scratchpad':return {pages:[],activeId:null}
 case 'GET /api/stats/tokens':return {days:[],models:[],turns:0,generatedAt:at(),ms:15}
 case 'GET /api/unity/storage':return {entries:[],refs:{volumes:[]},root:'D:/Preview/Unity',legacy:false,checkedAt:Date.now()}
 case 'POST /api/outcomes/list':return []
 case 'POST /api/internal-plugins/refs-storage':if(body.action==='inspect')return {baselines:[],allocation:{revision:1},volumes:[{drive:'R',id:'preview',serial:'demo',freeBytes:78*1024**3}],acceptanceEnabled:false};break
 case 'GET /api/unity/console':return {state:'idle',stage:'空闲',queue:[],history:[],waiting:0,settings:{team:'foreground',personal:'foreground',revision:1},sampledAt:Date.now(),paused:false,resident:false}
 case 'GET /api/gorilla/chat':return {recent:[],state:'off',groups:[],enabled:false}
 case 'POST /api/internal-plugins/refs-drive':if(body.action==='inspect')return {hosts:[{host:'D',volume:'预览磁盘',freeGiB:150,occupied:false}],letters:['R','S'],suggestion:{index:0,sizeGiB:80},drive:null};break
 case 'GET /api/skills':return {sources:[],notes:[]}
 case 'GET /api/mcp':return {entries:[],servers:[],loadLocal:true,claudeConfig:''}
 case 'GET /api/git-editor':return {detected:[],selected:null,configuredPath:null}
 case 'GET /api/state':return state
 case 'GET /api/profiles/:id/choices':return {models:[{id:'default',label:'默认',isDefault:true,efforts:[],reasoningEfforts:[]}],efforts:[],permissions:[],modes:[]}
 case 'GET /api/maintenance/clis':return {items:[]}
 case 'GET /api/maintenance':return {studioRoot:'D:/Preview/Studio',source:null,mode:'packaged',claude:null,codex:null}
 case 'GET /api/data/retention':return {taskRetentionDays:null}
 case 'GET /api/dsh/folders':return {available:true,folders:[]}
 case 'GET /api/tasks/:id/workflow/return-target/:resultId':return {project:'AMO Studio',cwd:workspaces[0].path,title:tasks.find(t=>t.id===params.id)?.title,bot:bots[0],model:{profileId:'offline',runtime:'codex',options:{model:null,effort:null}},revision:'demo'}
 case 'GET /api/bots':return bots
 case 'GET /api/settings/chat':
 case 'GET /api/chat/settings':return DEFAULT_CHAT_SETTINGS
 }
 if(!route.startsWith('GET')){notify('仅演示操作，未连接后台');throw Error('离线预览未连接后台')}
 return []
}
// Let both variants start at the same scroll origin after the decision form takes focus.
new MutationObserver(records=>{
 for(const record of records)for(const n of record.addedNodes){
 const view=n.matches?.('.rc-preview')?n:n.querySelector?.('.rc-preview')
 if(view)requestAnimationFrame(()=>requestAnimationFrame(()=>{view.scrollTop=0}))
 }
}).observe(document.body,{subtree:true,childList:true})
applySkin()
const query=new URLSearchParams(location.search)
const modes=['原版','清晰版','紧凑版']
let timeout
function Desk(){
 const [task,setTask]=useState(false)
 const [tab,setTab]=useState(query.get('page')==='7'?7:3),[mode,setMode]=useState(Math.max(0,['A','B','C'].indexOf(query.get('variant')||'B'))),[hint,setHint]=useState(''),[open,show]=useState(true),[,force]=useState(0)
 window.repaint=()=>force(x=>x+1)
 window.notice=s=>{setHint(s);clearTimeout(timeout);timeout=setTimeout(()=>setHint(''),2400)}
 useEffect(()=>{document.documentElement.dataset.look=['A','B','C'][mode];query.set('variant',['A','B','C'][mode]);query.set('page',String(tab));try{history.replaceState(null,'','?'+query)}catch{}
 const key=e=>{if(e.defaultPrevented||e.altKey||e.ctrlKey||e.metaKey||e.target.closest('input,textarea,select,[contenteditable],[role=separator],[role=tablist],[role=tree],[role=radiogroup]'))return
 if(['ArrowLeft','ArrowRight'].includes(e.key))setMode((mode+(e.key==='ArrowRight'?1:2))%3)}
 window.addEventListener('keydown',key);return ()=>window.removeEventListener('keydown',key)},[mode,tab])
 useEffect(()=>{if(tab===3)document.querySelector('.rc-trigger')?.click()},[tab,task])
 const jump=()=>{notify('离线原型保留跳转入口，不打开真实会话');setTimeout(()=>document.querySelector('.rc-trigger')?.click(),80)}
 return <><main id="desk">{tab===3?<ResponsibilityHub key={String(task)} link={link} id={task?'a':'b0'} kind={task?'task':'bot'} deliveries={deliveries} directory={{...state,link,profiles,onCanvas:jump,onTask:jump}} tasks={tasks} profiles={profiles} onOpen={jump} onContact={jump}/>:open?<SettingsDialog link={link} state={state} settings={settings} page="worktrees" onClose={()=>show(false)} onOpenTask={jump} onOpenBotChat={jump}/>:<button className="btn-primary" onClick={()=>show(true)}>重新打开设置</button>}</main>
 <div id="dock">{[3,7].map(t=><button key={t} aria-pressed={tab===t} onClick={()=>{setTab(t);show(true);if(t===3)document.querySelector('.rc-trigger')?.click()}}>{t===3?'03  责任链':'07  设置'}</button>)}<i/><button aria-label="上一版" onClick={()=>setMode((mode+2)%3)}><ChevronLeft size={15}/></button>{modes.map((m,i)=><button key={m} aria-pressed={mode===i} onClick={()=>setMode(i)}>{m}</button>)}<button aria-label="下一版" onClick={()=>setMode((mode+1)%3)}><ChevronRight size={15}/></button><i/>{tab===3&&<button title="切换交办来源" onClick={()=>setTask(!task)}>{task?'返回机器人视角':'任务视角'}</button>}<span>离线样例 · 不保存</span><button onClick={()=>toggleSkinMode()}>深浅色</button><button title="重置样例" aria-label="重置样例" onClick={()=>location.reload()}><RotateCcw size={14}/></button></div>{hint&&<div id="hint" role="status">{hint}</div>}</>
}
class Boundary extends React.Component{
 state={missing:false}
 static getDerivedStateFromError(){return {missing:true}}
 render(){return this.state.missing?<main id="desk"><div>此场景缺少离线数据。<button className="btn-primary" onClick={()=>location.reload()}>重置预览</button></div></main>:this.props.children}
}
createRoot(document.getElementById('root')).render(<DeviceContext.Provider value={{enabled:true,settingsLoaded:true,manager:{state:async()=>({peers:[],trusted:[],name:'离线预览',addresses:[]}),change:async()=>{throw Error('未连接设备')}},managePeers:false,peers:[],cards:[]}}><Boundary><Desk/></Boundary></DeviceContext.Provider>)
