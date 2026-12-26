import { randomBytes,createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { DeviceState } from "@amo-studio/protocol";
import { companion } from "./documents.js";
import { fail, privateIP } from "./transport.js";

/** A phone with no client yet cannot speak our pinned protocol. Serve only the bundled, checked APK and
 * its static landing page for five minutes. It never shares a listener or credentials with Studio. */
export async function offerPhone(ip:string, signal?:AbortSignal) {
  const meta=await companion().catch(()=>fail("此版本未附带手机安装包，请使用配套 Windows 预览包"));
  const chunks:Buffer[]=[];
  for(let offset=0;offset<meta.size;){
    signal?.throwIfAborted();
    const part=await companion(offset,meta.sha256);
    const bytes=Buffer.from(part.content,"base64");
    if(!bytes.length) return fail("安装包不完整");
    chunks.push(bytes);
    offset+=bytes.length;
  }
  const apk=Buffer.concat(chunks);
  if(apk.length!==meta.size||createHash("sha256").update(apk).digest("hex")!==meta.sha256) return fail("安装包校验失败");
  signal?.throwIfAborted();
  return startOffer(ip,apk,meta.versionName,meta.sha256);
}

export async function startOffer(ip:string,apk:Buffer,version:string,sha256:string){
  if(!(privateIP(ip)||ip==="127.0.0.1")||!/^\d+\.\d+\.\d+$/.test(version)||!/^[0-9a-f]{64}$/.test(sha256))return fail("安装包或网卡不可用");
  const root="/"+randomBytes(24).toString("base64url")+"/";
  const name="Studio-Remote-"+version+".apk";
  const html=Buffer.from('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>安装 Studio 远程</title>'+
    '<style>body{background:#0e131d;color:#eef4ff;font:17px/1.65 system-ui;margin:auto;padding:10vh 7vw;max-width:440px}p,small{color:#bbc9df}a{display:block;color:#0b1f40;background:#95baff;padding:14px 18px;border-radius:14px;text-align:center;font-weight:650;text-decoration:none}code{overflow-wrap:anywhere;font-size:13px}</style>'+
    '<h1>Studio 远程</h1><p>Android 9 及以上 · '+version+' 测试版</p><a download href="./'+name+'">下载 APK · '+Math.ceil(apk.length/1024)+' KB</a>'+
    '<p>已有直连版请直接更新，保留配对。首次安装后，在电脑上生成配对邀请。</p><details><summary>安装包校验</summary><small>请与电脑端显示的 SHA-256 核对</small><br><code>'+sha256+'</code></details></html>');
  let timer:NodeJS.Timeout|undefined,downloads=0,stopped=false;
  const expires=Date.now()+300000;
  const server=createServer({headersTimeout:6000,requestTimeout:8000,maxHeaderSize:4096},(req,res)=>{
    const remote=req.socket.remoteAddress||"";
    const binary=req.url===root+name;
    if(stopped||Date.now()>=expires||!(privateIP(remote)||remote==="127.0.0.1")||req.headers.host!==ip+":"+(server.address() as AddressInfo).port||
      (req.method!=="GET"&&req.method!=="HEAD")||(!binary&&req.url!==root)||req.headers["transfer-encoding"]||Number(req.headers["content-length"]??0)!==0) {
      res.writeHead(404,{connection:"close"});res.end();return;
    }
    const body=binary?apk:html;
    res.writeHead(200,{"Content-Length":body.length,"Content-Type":binary?"application/vnd.android.package-archive":"text/html; charset=utf-8",
      "Cache-Control":"no-store","Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff",connection:"close",
      "Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      ...(binary?{"Content-Disposition":'attachment; filename="'+name+'"'}:{})});
    if(binary&&req.method==="GET")res.once("finish",()=>{downloads++;});
    res.end(req.method==="HEAD"?undefined:body);
  });
  function close(){
    if(stopped)return;
    stopped=true;clearTimeout(timer);
    server.close();server.closeAllConnections();
  }
  server.maxConnections=8;
  server.setTimeout(10000,s=>s.destroy());
  await new Promise<void>((done,reject)=>{
    server.once("error",reject);
    server.listen(0,ip,()=>{server.removeListener("error",reject);done();});
  }).catch(()=>fail("无法开启手机安装码，请检查当前网卡"));
  const link="http://"+ip+":"+(server.address() as AddressInfo).port+root;
  timer=setTimeout(close,300000);
  timer.unref();
  server.on("error",close);
  return {close,state():DeviceState["offer"]{
    if(Date.now()>=expires)close();
    return stopped?undefined:{link,version,sha256,expires,downloads};
  }};
}
