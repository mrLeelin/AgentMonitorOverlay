import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'
import {chromium} from 'playwright'
import {pathToFileURL} from 'node:url'
import {resolve} from 'node:path'
const browser=await chromium.launch({args:['--disable-gpu']})
const url=pathToFileURL(resolve('../studio-03-07.prototype.html')).href
const page=await browser.newPage({viewport:{width:1360,height:900},timezoneId:'Asia/Singapore'})
const p=page, args=process.argv.slice(2)
p.setDefaultTimeout(3500)
let errors=[]
p.on('pageerror',e=>{errors.push(e.message);console.log('ERR',e.message,e.stack?.slice(0,320))})
p.on('console',m=>{if(m.type()==='error'&&errors.length<6){errors.push(m.text());console.log('ERR',m.text().slice(0,150))}})
const wait=(n=300)=>page.waitForTimeout(n)
const body=()=>p.locator('body').innerText()
const click=async sel=>{await p.locator(sel).first().click();await wait(220)}
const btn=async name=>{await p.getByText(name,{exact:true}).first().click();await wait(240)}
const photo=async name=>{await wait(220);await p.screenshot({path:'../../../screenshots/studio/37-'+name+'.png'})}
const goto=async(t=3,v='B')=>{await page.goto(url+'?page='+t+'&variant='+v);await wait(450)}
const rows=[]
function check(input,expected,observed){
 rows.push({input,expected,observed})
 assert.deepEqual(observed,expected,input)
}
const reports='../../../screenshots/studio/37-checks.json'
const picture=async name=>{await wait();await photo(name)}
const scope=async(label,k)=>{
 const actual=await p.evaluate(()=>[document.querySelector('.rc-bar .dim').innerText,document.querySelector('.rc-heading h3').innerText,document.querySelector('.rc-heading svg').getAttribute('class'),document.querySelector('.rc-heading strong').innerText,...[...document.querySelectorAll('.rc-request .rc-actor b')].map(n=>n.innerText)])
 check(label,['3 项工作 · 1 项咨询 · '+(k+2)+' 项待处理','任务状态入口','lucide lucide-folder-clock',k?'等你处理 '+k:'进行中',...(k===2?['验收助手']:[]),...(k?['文档助手']:[])],actual)
}
const cards=async(label,n)=>{
 const values=await p.locator('.settings-kpi-card').evaluateAll(els=>els.map(n=>[n.innerText,n.querySelector('svg').getAttribute('class'),n.getAttribute('aria-pressed')]))
 check(label,[[n+'\n棵 · 3 仓库\n全部工作树（待接入 1 · 暂不可删 1）','lucide lucide-folder-git2','true'],['1\n棵\n有本地改动 · 含未提交改动或本地文件','lucide lucide-git-compare-arrows','false'],['2\n棵\n正在使用 · 会话或任务占用中','lucide lucide-layers','false'],[(n-5)+'\n棵\n可安全删除 · 已释放且无未保存改动','lucide lucide-trash2','false']],values)
}
const contains=async label=>check(label,true,(await body()).includes(label))
async function drag(sel){
 const bar=p.locator(sel),pos=await bar.boundingBox()
 await p.mouse.move(pos.x+80,pos.y+16);await p.mouse.down();await p.mouse.move(pos.x+116,pos.y+36,{steps:8});await p.mouse.up();await wait()
 const end=await bar.boundingBox()
 check('拖动 '+sel,[36,20],[Math.round(end.x-pos.x),Math.round(end.y-pos.y)])
}
try{
if(args[0]==='scan'){
 await goto(7)
 const tabs=await p.locator('.settings-tab,.settings-foot-btn').evaluateAll(ns=>ns.map(n=>[n.id,n.getAttribute('aria-label')||n.innerText]).filter(([i])=>i.startsWith('settings-tab-')))
 check('全部内置模块打开时的设置导航',28,tabs.length)
 for(const [id,label] of tabs){
 await p.locator('#'+id).evaluate(n=>n.click());await wait(460)
 const title=await p.locator('.settings-page-title').innerText()
 const txt=await p.locator('.settings-page-inner').innerText()
 console.log(id,title,txt.length)
 check(id,[label,true],[title,txt.length>5&&!txt.startsWith('正在加载')])
 }
}else if(args[0]==='scenes'){
 await goto();await btn('左侧分工树');await btn('转交联系入口');await click('.rc-settings .btn-ghost:nth-child(2)');await p.getByLabel('转交原因').fill('集中处理验收问题');await btn('确认转交');await contains('转交记录 · 2')
 await btn('任务视角');await btn('更换负责机器人');await p.locator('[role=dialog] select').last().selectOption({index:1});await btn('确认换任');await contains('已模拟更换主控')
 await goto();await btn('调整弹窗拖动范围');await picture('03-delivery');await btn('查看历史交付');await contains('历史交付 · 只读');await btn('查看最新版本');await contains('确认完成')
 await goto();await btn('复核聊天输入框');await btn('补验本版交付');await contains('确认补验');await btn('确认补验');await contains('查看交付 · 已验收')
 await goto(7);await btn('工作树设置');await p.locator('.worktree-scope-bar select').selectOption({index:1});await btn('编辑规则');await contains('始终检出');await picture('07-rules')
 await goto(7);await p.locator('input[type=search]').first().fill('快捷键');await wait();await click('#settings-tab-chat');await contains('发送与开始快捷键')
 await goto(7);await btn('深浅色');await btn('紧凑版');await picture('07-light')
 await p.setViewportSize({width:790,height:620})
 for(const t of [3,7]){await goto(t);await picture('narrow-'+t)}
}else{
 await goto();await scope('两项申请',2);await picture('03-B');await btn('原版');await picture('03-A');await btn('清晰版');await btn('收起时间线');await btn('展开时间线');await btn('左侧分工树');await picture('03-left');await btn('进入主控系统');await btn('派工与验收记录');await contains('已验收');await picture('03-tree')
 await btn('返回责任链');await drag('.rc-bar');await btn('批准');await scope('批准命令后',1);await btn('仅保留摘要');await click('.rc-request .qc-foot button');await scope('答复文档助手后',0)
 await btn('审批与答复记录');await contains('已批准');await picture('03-history')
 await click('.rc-close');await click('.rc-trigger');await scope('关闭重开',0)
 await goto(7);await cards('3 个仓库 7 棵工作树',7);await picture('07-B');await btn('原版');await picture('07-A');await btn('清晰版');await btn('回收设置');await click('.worktree-preset-card:nth-child(2)');await contains('立即按当前规则回收（预计 2 棵）');await wait(2300);await picture('07-reclaim-B')
 await btn('原版');await picture('07-reclaim-A');await btn('清晰版');await click('.worktree-reclaim-run-btn');await btn('工作树列表');await cards('平衡模式模拟回收后',5);await btn('刷新状态');await cards('刷新后',5);await drag('.settings-page-head');await click('.settings-close');await btn('重新打开设置');await cards('关闭重开后',5)
}
check('浏览器错误',[],errors)
console.log('PASS',rows.length)
writeFileSync(reports.replace('checks','checks-'+(args[0]||'main')),JSON.stringify(rows,null,2))
}finally{await browser.close()}
