// Offline review only. Bundle the live controls and the existing isolated scene data without modifying the application.
import { build } from 'vite'
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
const dir=path.dirname(fileURLToPath(import.meta.url))
const read=name=>fs.readFileSync(path.resolve(dir,name),'utf8')
const imports=read('../../../packages/ui/src/main.tsx').match(/^import "\.\/.*?\.css";/gm).map(s=>s.replace('./','../../../packages/ui/src/')).join('\n')
const fixture=read('../review37/demo.tsx').split('// Let both variants')[0]
if(!fixture.includes('window.preview=') || fixture.includes('createRoot(document')) throw Error('Check isolated fixture boundaries')
const isolated={name:'skin-preview',enforce:'pre',load(id){
 if(id.replaceAll('\\','/').endsWith('/host/client.ts'))return 'export class HostApiError extends Error{};export const call=(...args)=>window.preview(...args), request=async()=>[],loadState=()=>call(null,"GET /api/state"),copyText=async()=>{},copyRich=copyText,discoverHost=async()=>null;'
 if(id.endsWith('WorktreeReclaimPanel.tsx'))return read(id).replace('function evaluateDryRun(', 'export function evaluateDryRun(')
 if(id.endsWith('demo.tsx')&&id.includes('review37'))return fixture+'\nexport {link,state,profiles,tasks,deliveries,settings,bots,chains}'
 if(id.endsWith('gallery.tsx'))return imports+'\n'+read(id)
}}
const {output}=await build({configFile:false,publicDir:false,logLevel:'error',plugins:[isolated],oxc:{jsx:{runtime:'automatic'}},build:{write:false,assetsInlineLimit:9999999,cssCodeSplit:false,reportCompressedSize:false,target:'es2022',rolldownOptions:{input:dir+'/gallery.tsx',output:{codeSplitting:false}}},worker:{format:'es'}})
let js=output.find(a=>a.isEntry).code, css=output.find(a=>a.fileName.endsWith('.css')).source
for(const a of output.filter(x=>x.type==='asset'&&x.fileName.endsWith('.svg'))){
 const url='data:image/svg+xml;base64,'+Buffer.from(a.source).toString('base64')
 js=js.replaceAll('./'+a.fileName,url).replaceAll(a.fileName,url)
}
const html='<!doctype html><html lang="zh-CN" data-theme="dark"><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\';style-src \'unsafe-inline\';img-src data: blob:;font-src data:;connect-src \'none\';form-action \'none\';base-uri \'none\'"><title>AMO Studio · 控件与皮肤 · 离线原型</title><style>'+css+'\n'+read('gallery.css')+'</style><body><div id="root"></div><script>'+read('../review37/isolate.js')+'\nwindow.amo.pickDirectory=async()=>"D:/Preview/Studio";</script><script type="module">'+js.replace(/<\/script/gi,'<\\/script')+'</script></body></html>'
fs.writeFileSync(dir+'/../studio-skin.prototype.html',html)
console.log('studio-skin.prototype.html',html.length)
