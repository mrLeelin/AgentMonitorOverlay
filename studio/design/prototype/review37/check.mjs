import {chromium} from 'playwright'
import {pathToFileURL} from 'node:url'
import {resolve} from 'node:path'
const browser=await chromium.launch({args:['--disable-gpu']})
const url=pathToFileURL(resolve('../studio-03-07.prototype.html')).href
const page=await browser.newPage({viewport:{width:1360,height:900},timezoneId:'Asia/Singapore'})
const p=page, args=process.argv.slice(2)
p.setDefaultTimeout(1800)
let errors=[],calls=[]
p.on('pageerror',e=>{errors.push(e.message);console.log('ERR',e.message,e.stack?.slice(0,320))})
p.on('console',m=>{if(m.type()==='debug')calls.push(m.text());else if(m.type()==='error'&&errors.length<6){errors.push(m.text());console.log('ERR',m.text().slice(0,150))}})
const wait=(n=300)=>page.waitForTimeout(n)
const body=()=>p.locator('body').innerText()
const click=async sel=>{await p.locator(sel).first().click();await wait(220)}
const btn=async name=>{await p.getByText(name,{exact:true}).first().click();await wait(240)}
const photo=async name=>{await wait(220);await p.screenshot({path:'../../../screenshots/studio/37-'+name+'.png'})}
const goto=async(t=3,v='B')=>{await page.goto(url+'?page='+t+'&variant='+v);await wait(450)}
try{
if(args[0]==='scan'){
await goto(7)
let ids=await p.locator('.settings-tab,.settings-foot-btn').evaluateAll(ns=>ns.map(n=>n.id).filter(i=>i.startsWith('settings-tab-')))
console.log(ids.length)
for(let id of ids){
 if(!(await p.locator('#'+id).count()))await goto(7)
 calls=[];errors=[]
 await p.locator('#'+id).evaluate(n=>n.click());await wait(430)
 console.log(id.slice(13),calls.join(' ').replaceAll('GET /api/',''),(await p.locator('.settings-page-inner').allInnerTexts()).join('').replaceAll('\n',' ').slice(0,64))
}
}else if(args[0]==='custom'){await eval('(async()=>{'+args.slice(1).join(' ')+'})()')}
else{
for(let t of [3,7]){await goto(t);console.log((await body()).slice(0,530),calls);await photo('base'+t)}
}
}finally{await browser.close()}
