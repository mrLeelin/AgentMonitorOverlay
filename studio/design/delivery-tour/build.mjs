// 在 studio 下执行 node design/delivery-tour/build.mjs，只生成离线评审稿。
import { build } from "vite";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { pages } from "./pages.mjs";
const dir = fileURLToPath(new URL(".",import.meta.url));
const shots = resolve(dir, "../../screenshots/studio");
const out = resolve(shots,"delivery-tour");
mkdirSync(out,{recursive:true});
const originals = pages.map(p => "data:image/png;base64," + readFileSync(resolve(shots,p[2]+".png")).toString("base64"));
const result = await build({
  configFile:false, root:dir, logLevel:"warn",
  define:{ "process.env.NODE_ENV":JSON.stringify("production") },
  build:{
    write:false, target:"chrome120", cssCodeSplit:false, assetsInlineLimit:200000, chunkSizeWarningLimit:1000,
    rolldownOptions:{ input:resolve(dir,"app.jsx"), output:{format:"iife",codeSplitting:false} }
  }
});
const output = result.output;
const script = output.find(a=>a.type==="chunk" && a.isEntry).code;
const css = output.filter(a=>a.fileName.endsWith(".css")).map(a=>a.source).join("\n");
const packages = ["react","react-dom","lucide-react","@fontsource-variable/jetbrains-mono"];
const licenses = [...packages.map(p=>resolve(dir,"../../node_modules",p,"LICENSE")), resolve(dir,"../../packages/ui/src/bots/mascots/LICENSE")]
  .map(f=>readFileSync(f,"utf8")).join("\n");
writeFileSync(resolve(out,"index.html"),`<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<link rel="icon" href="data:,"><title>交付与验收 · AMO Studio 交互原型</title>
<style>${css}</style></head><body><div id="app"></div>
<script>window.existing=${JSON.stringify(originals)};</script><script>${script.replace(/<\/script/gi,"<\\/script")}</script>
<script type="text/plain" id="attribution">${licenses}</script></body></html>`);
console.log("Preview:",resolve(out,"index.html"));
