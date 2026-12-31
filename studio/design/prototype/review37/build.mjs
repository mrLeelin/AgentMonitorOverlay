import {build} from 'vite'
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
const dir=path.dirname(fileURLToPath(import.meta.url)), ui=path.resolve(dir,'../../../packages/ui/src')
const imports=fs.readFileSync(ui+'/main.tsx','utf8').match(/^import "\.\/.*?\.css";/gm).map(s=>s.replace('./','../../../packages/ui/src/')).join('\n')
const {output}= (await build({configFile:false,logLevel:'error',publicDir:false,
 plugins:[{name:'isolated',enforce:'pre',load(id){
 if(id.replaceAll('\\','/').endsWith('/host/client.ts')) return 'export class HostApiError extends Error{};export const call=(...args)=>window.preview(...args), request=async()=>[],loadState=()=>call(null,"GET /api/state"),copyText=async()=>{},copyRich=copyText,discoverHost=async()=>null;'
 if(id.endsWith('WorktreeReclaimPanel.tsx'))return fs.readFileSync(id,'utf8').replace('function evaluateDryRun(', 'export function evaluateDryRun(')
 if(id.endsWith('ResponsibilityDialog.tsx')) return fs.readFileSync(id,'utf8')
 .replace('const [history, showHistory]', 'const [hiddenTime, hideTime]=useState(false);const [history, showHistory]')
 .replace('<button type="button" className="rc-tool" aria-label={full', '{split&&!compact&&<button type="button" className="review-journey" aria-expanded={!hiddenTime} onClick={()=>hideTime(!hiddenTime)}><Waypoints size={15}/>{hiddenTime?"展开":"收起"}时间线</button>}<button type="button" className="rc-tool" aria-label={full')
 .replace('className="rc-layout"','className="rc-layout" data-quiet={hiddenTime&&!compact}')
 if(id.endsWith('demo.tsx')) return imports+'\n'+fs.readFileSync(id,'utf8')
 }}],oxc:{jsx:{runtime:'automatic'}},build:{write:false,assetsInlineLimit:9999999,cssCodeSplit:false,reportCompressedSize:false,target:'es2022',rolldownOptions:{input:dir+'/demo.tsx',output:{codeSplitting:false}}},worker:{format:'es'}}))
let js=output.find(x=>x.type==='chunk'&&x.isEntry).code, css=output.find(x=>x.fileName.endsWith('.css')).source
for(const a of output.filter(x=>x.type==='asset'&&x.fileName.endsWith('.svg'))){
 const url='data:image/svg+xml;base64,'+Buffer.from(a.source).toString('base64')
 js=js.replaceAll('./'+a.fileName,url).replaceAll(a.fileName,url)
}
const html='<!doctype html><html lang="zh-CN" data-theme="light"><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\';style-src \'unsafe-inline\';img-src data: blob:;font-src data:;connect-src \'none\';form-action \'none\';base-uri \'none\'"><title>AMO Studio · 03 责任链与 07 设置 · 离线评审</title><style>'+css+'\n'+fs.readFileSync(dir+'/review.css','utf8')+'</style><body><div id="root"></div><script>'+fs.readFileSync(dir+'/isolate.js','utf8')+'</script><script type="module">'+js.replace(/<\/script/gi,'<\\/script')+'</script></body></html>'
fs.writeFileSync(dir+'/../studio-03-07.prototype.html',html)
console.log(html.length,output.map(x=>x.fileName).slice(0,8))
