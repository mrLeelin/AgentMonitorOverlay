import {build} from 'vite'
import {readFileSync,writeFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
const file = name=>fileURLToPath(new URL(name,import.meta.url))
const read = path=>readFileSync(file('../../packages/ui/src/'+path),'utf8')
const pages = ['settings/catalog.ts','modules/internalPlugins.tsx','platforms/gorilla/navigation.ts'].flatMap(path=>
  [...read(path).matchAll(/{\s+id: "([^"]+)", group: .*?label: "([^"]+)", keywords: "([^"]+)"/g)].map(([,id,label,keywords])=>({id,label,keywords})))
const result = await build({configFile:false,envDir:false,publicDir:false,define:{CATALOG:JSON.stringify(pages)},
  build:{write:false,assetsInlineLimit:1000000,cssCodeSplit:false,rolldownOptions:{input:file('main.tsx'),output:{format:'iife',codeSplitting:false}}}})
const out=result.output
if(out.length!==2)throw Error(out.map(o=>o.fileName))
writeFileSync(file('../settings-refactor.html'),`<!doctype html><html lang="zh-CN" data-theme="dark"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AMO Studio · 设置重构原型</title><style>${out.find(o=>o.type==='asset').source}</style><body class="studio-workbench"><div id="root"></div><script>${out.find(o=>o.type==='chunk').code.replaceAll('</script','<\\/script')}</script></body></html>`)
