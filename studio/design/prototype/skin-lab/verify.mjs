import fs from 'node:fs'
import {chromium} from 'playwright'
import {pathToFileURL} from 'node:url'
import {resolve} from 'node:path'
import assert from 'node:assert/strict'
const browser=await chromium.launch({args:['--disable-gpu']})
const path=resolve('../../../screenshots/studio')+'/'
fs.mkdirSync(path,{recursive:true})
const url=pathToFileURL(resolve('../studio-skin.prototype.html')).href
const page=await browser.newPage({viewport:{width:1440,height:940},timezoneId:'Asia/Singapore'})
const p=page, errors=[],rows=[]
p.setDefaultTimeout(3200)
p.on('pageerror',e=>{errors.push(e.message);console.log('ERR',e.message)})
p.on('console',m=>{if(m.type()==='error'){errors.push(m.text());console.log('ERR',m.text().slice(0,120))}})
const wait=(n=270)=>p.waitForTimeout(n)
const body=()=>p.locator('body').innerText()
const click=async sel=>{await p.locator(sel).first().click();await wait(120)}
const btn=async name=>{await p.getByText(name,{exact:true}).first().click();await wait(125)}

const photo=async name=>{await wait();await p.screenshot({path:path+'skin-lab-'+name+'.png'})}

const network=[]
p.on('request',req=>{if(/^https?:/.test(req.url()))network.push(req.url())})
await p.goto(url);await wait(400)
const read=async names=>p.evaluate(names=>names.map(s=>{const n=document.querySelector(s);return n?getComputedStyle(n).borderTopLeftRadius:null}),names)
const check=(input,expected,observed)=>{rows.push({input,expected,observed});assert.deepEqual(observed,expected,input)}

const names=['直角','利落','标准','圆润','胶囊感']
const expect=[[0,0,0,0],[6,5,4,4],[11,8,7,7],[18,14,7,12],[24,18,7,16]]
const shapes=async (pageName,selectors)=>{
 for(const [i,shape] of names.entries()){
  await click('.lab-steps button:nth-child('+(i+1)+')')
  check([pageName,shape,selectors],expect[i].map(n=>n+'px'),await read(selectors))
 }
}
async function drag(target){
 const b=await p.locator(target).boundingBox()
 await p.mouse.move(b.x+44,b.y+16);await p.mouse.down();await p.mouse.move(b.x+74,b.y+34,{steps:6});await p.mouse.up();await wait(190)
 const a=await p.locator(target).boundingBox()
 check('拖动 '+target,[30,18],[Math.round(a.x-b.x),Math.round(a.y-b.y)])
}
try{
if(process.argv[2]==='gallery'){
 await photo('overview')
 const gallery=['.lab-mini','.lab-directory .settings-card-body','#lab-path','.lab-directory .btn-primary']
 await shapes('控件总览',gallery)
 for(const [i,label] of ['炭灰极简','AMO 暗夜','星夜靛蓝','AMO 浅灰','纸感编辑部','深海青','森林苔','暖琥珀'].entries()){
  await click('.lab-skins button:nth-child('+(i+1)+')')
  const selected=await p.evaluate(()=>[document.querySelector('.lab-title h1').innerText,document.documentElement.dataset.theme,document.querySelector('#lab-main').scrollWidth-document.querySelector('#lab-main').clientWidth])
  check('切换至 '+label,[label,[3,4].includes(i)?'light':'dark',0],selected)
  if(i===4)await photo('paper')
 }
 await btn('炭灰极简');await btn('圆角对照');await photo('compare');await btn('现状');await photo('compare-old')
 await btn('方案');await click('.lab-sample:nth-child(3)');check('试用利落',['6px','5px','4px','4px'],await read(gallery))
 await btn('重置');await btn('选择…');await photo('picker');await click('.lab-dir:nth-of-type(2)');check('样例目录','D:/Preview/Reviewer',await p.locator('#lab-path').inputValue())
 await btn('现状');await btn('方案');check('切换方案保留填写内容','D:/Preview/Reviewer',await p.locator('#lab-path').inputValue())
 await btn('保存');check('保存后不再有未保存内容',true,await p.locator('.lab-directory .btn-primary').isDisabled())
 await btn('试用弹窗');await photo('dialog');await drag('.lab-popup .modal-head');await p.keyboard.press('Escape');await wait()
 check('Esc 关闭',0,await p.locator('.lab-popup').count())
 await click('#lab-alert');check('关闭通知禁用提示音',true,await p.locator('#lab-audio').isDisabled())
 await click('[aria-label=增加]');check('并行上限增加','4',await p.locator('.lab-counter output').innerText())
 await click('.lab-tasks .lab-seg button:nth-child(2)');check('筛选待验收',['调整弹窗拖动范围'],await p.locator('.lab-task-name').allInnerTexts())
 await btn('调整弹窗拖动范围');await wait();check('进入正确任务','调整弹窗拖动范围',await p.locator('.rc-heading h3').innerText())
 await btn('控件总览');await p.setViewportSize({width:390,height:844});await wait();await photo('mobile')
 check('窄窗口内容不横溢',0,await p.locator('#lab-main').evaluate(el=>el.scrollWidth-el.clientWidth))
}else{
 await btn('03 责任链');await wait()
 const chain=['.rc-modal','.rc-preview .rc-request','.approval-detail','.rc-open button']
 await btn('现状');await photo('chain-old');check('责任链原样',['12px','11px','7px'],await read([chain[0],chain[1],chain[3]]))
 await btn('方案');await photo('chain');await shapes('责任链',chain)
 await btn('追加要求');await p.getByLabel('追加要求',{exact:true}).fill('检查窄窗口');await btn('现状');await btn('方案')
 check('切换前后保留草稿','检查窄窗口',await p.getByLabel('追加要求',{exact:true}).inputValue())
 await btn('左侧分工树');await btn('收起时间线');await btn('展开时间线');await drag('.rc-bar')
 await btn('07 设置');await wait()
 await photo('setting')
 const common=['.settings-modal','.settings-card-body','#settings-default-folder','.settings-card-body .btn-primary']
 await shapes('项目与目录',common)
 await click('#settings-tab-worktrees');await btn('现状');await photo('trees-old');await btn('方案');await photo('trees')
 const trees=['.settings-modal','.wt-card','.worktree-search-input','.settings-page-actions button']
 await shapes('工作树管理',trees)
 await btn('回收设置');await click('.worktree-preset-card:nth-child(2)');check('平衡模式',['2 棵','5 棵'],await p.locator('.worktree-preview-num').allInnerTexts())
 await btn('工作树列表');await btn('AMO 浅灰');await photo('tree-light')
 await p.setViewportSize({width:390,height:844});await click('#settings-tab-common');await photo('narrow-settings')
}
check('网络请求',[],network)
check('脚本错误',[],errors)
console.log('PASS',rows.length)
fs.writeFileSync(path+'skin-lab-'+process.argv[2]+'.json',JSON.stringify(rows,null,2))
}finally{await browser.close()}
