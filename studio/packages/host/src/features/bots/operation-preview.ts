import { isUtf8 } from "node:buffer";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, extname, join, relative } from "node:path";
import { z } from "zod";
import type { Browser } from "playwright-core";
import { HostError } from "../../core/shared.js";
import { checkedRoot, safeEvidence, visibleProjectPath } from "./group-files.js";

const unavailable=()=>new HostError("conflict","无法安全读取这个项目页面，请检查相对路径、文件内容及访问权限。");
const origin="https://amo-preview.invalid";
const documentType="text/html; charset=utf-8";
const resources=new Map([
  [".css","text/css"],[".js","text/javascript"],[".mjs","text/javascript"],[".json","application/json"],
  [".png","image/png"],[".jpg","image/jpeg"],[".jpeg","image/jpeg"],[".webp","image/webp"],[".gif","image/gif"],
  [".svg","image/svg+xml"],[".ico","image/x-icon"],[".avif","image/avif"],[".woff","font/woff"],[".woff2","font/woff2"],
  [".otf","font/otf"],[".ttf","font/ttf"],
]);
const headers={
  "Content-Security-Policy":"default-src 'none'; sandbox allow-scripts allow-same-origin; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options":"nosniff", "X-DNS-Prefetch-Control":"off", "Referrer-Policy":"no-referrer", "Cache-Control":"no-store",
};
// Only the static renderer may enter generated sites. Other directory and leaf checks stay identical to project queries.
const bundle=(part:string)=>/^(?:dist|build|out)$/i.test(part);
const allowed=(name:string)=>name.length<=280 && safeEvidence(name) && !/[?#%]/.test(name) &&
  name.split("/").every((part,i,parts)=>(visibleProjectPath(part) || i<parts.length-1 && bundle(part)) &&
    !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part));
export const previewTool=z.object({
  tool:z.literal("preview"),
  path:z.string().trim().min(1).max(280).refine(s=>allowed(s) && /\.html?$/i.test(s)).optional(),
  html:z.string().trim().min(1).max(64000).refine(safeEvidence).optional(),
  width:z.number().int().min(240).max(2560).optional(),height:z.number().int().min(200).max(1800).optional(),
  clicks:z.array(z.string().trim().min(1).max(100).refine(safeEvidence)).max(6).optional(),
  waitForText:z.string().trim().min(1).max(200).refine(safeEvidence).optional(),
}).strict().refine(input=>!!input.path!==!!input.html);

// Only serve regular, unshared files. Recheck identity after opening and reading in case the project moved.
async function loadAsset(cwd:string,name:string,type:string,reserve:(size:number)=>void,guard:()=>void,versions:Map<string,()=>Promise<void>>) {
  if (!allowed(name)) throw unavailable();
  const path=join(cwd,name);
  guard();
  await checkedRoot(dirname(path));
  const before=await lstat(path);
  const unchanged=async()=>{
    const info=await lstat(path);
    if (!info.isFile() || info.nlink!==1 || info.dev!==before.dev || info.ino!==before.ino || info.size!==before.size ||
        info.mtimeMs!==before.mtimeMs || info.ctimeMs!==before.ctimeMs || relative(path,await realpath(path))) throw unavailable();
  };
  if (!before.isFile() || before.nlink!==1 || relative(path,await realpath(path))) throw unavailable();
  reserve(before.size);
  const handle=await open(path,"r");
  try {
    const verify=async()=>{
      const live=await handle.stat();
      if (live.dev!==before.dev || live.ino!==before.ino || live.nlink!==1) throw unavailable();
      await unchanged();
      guard();
    };
    await verify();
    const body=Buffer.alloc(before.size);
    const {bytesRead}=await handle.read(body,0,body.length,0);
    if (bytesRead!==body.length) throw unavailable();
    if ((type.startsWith("text/") || type==="application/json" || type==="image/svg+xml") && (!isUtf8(body) || !safeEvidence(body.toString("utf8"))))
      throw unavailable();
    await verify();
    if (!versions.has(path)) versions.set(path,unchanged);
    return body;
  } finally { await handle.close(); }
}

async function launch(signal:AbortSignal) {
  const {chromium}=await import("playwright-core");
  for (const channel of ["chrome","msedge",undefined]) {
    signal.throwIfAborted();
    try {
      return await chromium.launch({channel,headless:true,chromiumSandbox:true,timeout:10000,
        args:["--disable-background-networking","--no-proxy-server","--host-resolver-rules=MAP * ~NOTFOUND","--disable-quic","--dns-prefetch-disable",
          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"]});
    } catch { /* A different supported local Chromium installation may be available. */ }
  }
  throw new HostError("conflict","无法启动隔离的本机浏览器，本次没有截图。");
}

export async function runPreview(cwd:string,input:z.infer<typeof previewTool>,check:()=>void,signal:AbortSignal) {
  const parsed=previewTool.safeParse(input);
  if (!parsed.success || /^[/\\]{2}/.test(cwd)) throw unavailable();
  const {width=1280,height=800,path,html,clicks=[],waitForText}=parsed.data;
  const timeout=AbortSignal.timeout(30000);
  const stop=AbortSignal.any([signal,timeout]);
  let invalid=false;
  const guard=()=>{
    stop.throwIfAborted();
    if (invalid) throw unavailable();
    try { check(); } catch(error) { invalid=true;throw error; }
    stop.throwIfAborted();
  };
  guard();
  const root=await checkedRoot(cwd).catch(()=>{throw unavailable();});
  let remaining=32*1024*1024, requests=0, blocked=0;
  const reserve=(n:number)=>{
    if (n>12*1024*1024 || (remaining-=n)<0) throw unavailable();
  };
  const validate=async()=>{
    const live=await checkedRoot(cwd).catch(()=>{throw unavailable();});
    if (root.dev!==live.dev || root.ino!==live.ino) throw unavailable();
    guard();
  };
  // A built site often references /assets/foo.js. Its apparent site root must never expose the parent project's files.
  const parts=(path??"draft.html").split("/");
  const index=parts.findIndex(bundle);
  const site=index===-1 ? "" : parts.slice(0,index+1).join("/")+"/";
  const url=origin+"/"+parts.slice(index+1).map(encodeURIComponent).join("/");
  const versions=new Map<string,()=>Promise<void>>();
  const document=path ? await loadAsset(cwd,path,documentType,reserve,guard,versions).catch(()=>{guard();throw unavailable();}) : Buffer.from(html!);
  if (!document.length) throw unavailable();
  const errors:string[]=[];
  function record(text:string) {
    if (errors.length===6) return;
    errors.push(text.length<8000 && safeEvidence(text)?text.replace(/(?:https?|file|wss?):\S+/gi,"[地址]").replace(/\s+/g," ").slice(0,200):"错误详情已隐藏");
  }
  let browser:Browser|undefined;
  const close=()=>browser?.close().catch(()=>{});
  stop.addEventListener("abort",close,{once:true});
  try {
    await validate();
    browser=await launch(stop);
    guard();
    const ctx=await browser.newContext({viewport:{width,height},offline:true,acceptDownloads:false,serviceWorkers:"block",permissions:[]});
    // The renderer gets no local profile, server, network fallback, or filesystem URL. A generated draft gets only its own bytes.
    await ctx.routeWebSocket("**/*",socket=>socket.close());
    await ctx.route("**/*",async route=>{
      const req=route.request();
      try {
        const address=new URL(req.url());
        if (++requests>160 || req.method()!=="GET" || address.origin!==origin || address.username || address.password) throw unavailable();
        await validate();
        if (req.isNavigationRequest()) {
          if (address.href!==url || req.frame().parentFrame()) throw unavailable();
          await route.fulfill({headers,contentType:documentType,body:document});
          return;
        }
        if (!path) throw unavailable();
        const resource=decodeURIComponent(address.pathname.slice(1));
        const name=resource.startsWith(site) ? resource : site+resource;
        const type=resources.get(extname(name).toLowerCase());
        if (!type || (req.resourceType()==="fetch" || req.resourceType()==="xhr") && type!=="application/json") throw unavailable();
        const body=await loadAsset(cwd,name,type,reserve,guard,versions);
        await validate();
        await route.fulfill({headers,contentType:type,body});
      } catch {
        blocked++;
        await route.abort().catch(()=>{});
      }
    });
    const page=await ctx.newPage();
    page.on("pageerror",error=>record(error.message));
    page.on("console",entry=>{if (entry.type()==="error") record(entry.text());});
    await page.goto(url,{waitUntil:"load",timeout:12000});
    for (const label of clicks) {
      await validate();
      await page.getByText(label,{exact:true}).click({timeout:3000}).catch(()=>{
        throw new HostError("conflict","未能点击指定的可见文字，请核对页面状态或按钮名称。");
      });
    }
    await validate();
    if (waitForText) {
      await page.getByText(waitForText,{exact:true}).filter({visible:true}).first().waitFor({state:"visible",timeout:6000}).catch(()=>{
        throw new HostError("conflict","页面未显示指定文字，请核对页面状态和异步加载情况。");
      });
      await validate();
    }
    // Await font layout and one paint of the result, without guessing a fixed delay for every page.
    await page.evaluate("document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))");
    guard();
    const content=async()=>{
      if (page.url().split("#")[0]!==url || ctx.pages().length!==1 || requests>160 || remaining<0) throw unavailable();
      // Keep an unexpectedly large DOM out of the browser transport as well as out of chat history.
      const {body,title}=await page.locator("body").evaluate(element=>{
        const page=element as unknown as {innerText:string;ownerDocument:{title:string}};
        const body=page.innerText, title=page.ownerDocument.title;
        return {body:body.length<=512000?body:null,title:title.length<=4096?title:null};
      },undefined,{timeout:2000});
      if (body===null || title===null || !safeEvidence(title) || !safeEvidence(body) || await page.locator("input[type=password]").count()) throw unavailable();
      return {body,title};
    };
    await content();
    const image=await page.screenshot({type:"jpeg",quality:87,animations:"disabled",timeout:5000});
    const {body,title}=await content();
    // If a developer saved a different version while the page was drawing, do not call it a current screenshot.
    for (const verify of versions.values()) await verify();
    await validate();
    const summary=[(path?"已打开本地页面":"已生成临时预览")+"并截图（"+width+" × "+height+"）",
      clicks.length?"已点击 "+clicks.length+" 次":"",waitForText?"已显示指定文字":"",blocked?"未加载 "+blocked+" 项资源":"",errors.length?"页面有报错":""].filter(Boolean).join("，")+"。";
    const detail=[summary,title.slice(0,200),body.trim().slice(0,2000),...errors.map(e=>"页面错误："+e)].filter(Boolean).join("\n");
    return {summary,detail,image,mime:"image/jpeg" as const};
  } catch(error) {
    signal.throwIfAborted();
    if (timeout.aborted) throw new HostError("conflict","预览超时，未返回截图。");
    check();
    if (error instanceof HostError) throw error;
    throw new HostError("conflict","无法完成本地预览，请检查项目入口和依赖文件。");
  } finally {
    stop.removeEventListener("abort",close);
    await close();
  }
}
