import { linkSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { afterEach,expect,it } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import { HostError } from "../../core/shared.js";
import { visibleProjectPath } from "./group-files.js";
import { previewTool,runPreview } from "./operation-preview.js";

const roots:string[]=[];
afterEach(async()=>{for (const root of roots.splice(0)) await removeTempDir(root);});
const check=()=>{};
function fixture() {
  const root=mkdtempSync(join(tmpdir(),"amo-chat-preview-"));
  roots.push(root);
  const cwd=join(root,"Project");
  mkdirSync(cwd);
  const write=(name:string,text:string)=>writeFileSync(join(cwd,name),text);
  return {root,cwd,write};
}
const signal=()=>new AbortController().signal;

it("accepts a single static document or draft with bounded actions and viewport",()=>{
  const valid={tool:"preview",path:"release/主页.html",width:1280,height:800,clicks:["卡册"]};
  expect(previewTool.parse(valid)).toEqual(valid);
  for (const path of ["../index.html","public/../index.html","././a.html","http://example.invalid/index.html","C:/index.html","/index.html",
    "private/x.html","credentials.html","keys/index.html","a\\b.html","node_modules/card/index.html","x.html?file=a.html","a.html:other.html",
    "layout.js","app.db","COM1.html","path /index.html","%2e%2e/index.html","dist/keys/index.html","build/private/index.html",
    "out/artifacts/index.htm","tools/.env/dist/test.html","app/dist/x-secret.html","build/../test.html","out/dist/credentials.html",
    "apps/cache/out/index.html","dist/hidden/Credentials.json"]) expect(previewTool.safeParse({...valid,path}).success,path).toBe(false);
  for (const value of [{path:undefined},{html:"<h1>hello</h1>"},{width:99999},{height:-20},{clicks:Array(7).fill("a")},{url:"https://example.invalid"}])
    expect(previewTool.safeParse({...valid,...value}).success).toBe(false);
  for (const waitForText of [""," ", "长".repeat(201),"密钥：非真实样例"]) expect(previewTool.safeParse({...valid,waitForText}).success).toBe(false);
});

it.each(["dist","web/build","out"])("renders static output at %s without expanding project search or exposing the parent site",async dir=>{
  const {cwd,write}=fixture();
  const path=dir+"/index.html";
  mkdirSync(join(cwd,dir,"assets"),{recursive:true});
  expect(visibleProjectPath(path)).toBe(false);
  write("other.js",'document.body.textContent="意外读取了项目根目录";');
  write(dir+"/assets/primary.js",'document.querySelector("p").textContent="本地站点就绪";');
  write(dir+"/assets/extra.js",'document.querySelector("p").textContent+="，已加载相对资源";');
  write(dir+"/assets/test.js",'document.body.textContent="不应加载";console.error("密钥：纯粹的测试数据");');
  write(path,'<p>加载中</p><script src="/assets/primary.js?v=1"></script><script src="assets/extra.js"></script>'+
    '<script src="/other.js"></script><script src="assets/test.js"></script>');
  const result=await runPreview(cwd,{tool:"preview",path},check,signal());
  expect(result.detail).toContain("本地站点就绪，已加载相对资源");
  expect(result.detail).not.toMatch(/意外读取|不应加载|纯粹的测试数据/);
  expect(result.summary).toContain("未加载 2 项资源");
},35000);

it("waits for visible asynchronous content after a click before recording the page",async()=>{
  const {cwd}=fixture();
  const html='<p hidden>更新完成</p><button onclick="setTimeout(()=>{this.textContent=\'更新完成\';document.title=\'已重新渲染\'},240)">刷新</button>';
  const result=await runPreview(cwd,{tool:"preview",html,clicks:["刷新"],waitForText:"更新完成"},check,signal());
  expect(result.detail).toContain("已重新渲染");
  expect(result.detail).toContain("更新完成");
  expect(result.summary).toContain("已显示指定文字");
  expect(result.detail).not.toContain("刷新");
},35000);

it("will not pass hidden content off as a completed async view",async()=>{
  const {cwd}=fixture();
  await expect(runPreview(cwd,{tool:"preview",html:"<main hidden>完成</main>",waitForText:"完成"},check,signal())).rejects.toThrow("未显示指定文字");
},35000);

it("blocks synthetic credentials in draft or rendered text and redacts dynamic error messages",async()=>{
  const {cwd,write}=fixture();
  const sample="模拟测试数据";
  const sensitive="令牌："+sample;
  write("index.html","<h2>"+sensitive+"</h2>");
  await expect(runPreview(cwd,{tool:"preview",path:"index.html"},check,signal())).rejects.toThrow("无法安全读取");
  await expect(runPreview(cwd,{tool:"preview",html:"<h2>"+sensitive+"</h2>"},check,signal())).rejects.toThrow("无法安全读取");
  const concealed='["令","牌"].join("")+"：'+sample+'"';
  for(const target of ["document.title","document.querySelector('h1').textContent"]) {
    const html="<h1>示例</h1><script>"+target+"="+concealed+"</script>";
    await expect(runPreview(cwd,{tool:"preview",html},check,signal())).rejects.toThrow("无法安全读取");
  }
  const summary=await runPreview(cwd,{tool:"preview",html:"<p>正常显示</p><script>console.error("+concealed+");</script>"},check,signal());
  expect(summary.detail).toContain("错误详情已隐藏");
  expect(summary.detail+summary.summary).not.toContain(sample);
},45000);

it("refuses hardlinks, parent aliases, invalid or sensitive content before launching",async()=>{
  const {root,cwd,write}=fixture();
  write("secret-page.html","密码");
  write("unsafe.html","<script>const password = 'example-fixture'</script>");
  write("index.html","<b>private</b>");
  linkSync(join(cwd,"index.html"),join(cwd,"copy.html"));
  const out=join(root,"out");
  mkdirSync(out);
  writeFileSync(join(out,"index.html"),"other project");
  symlinkSync(out,join(cwd,"alias"),"junction");
  for (const path of ["secret-page.html","unsafe.html","copy.html","alias/index.html","missing.html","../out/index.html"]) {
    await expect(runPreview(cwd,{tool:"preview",path},check,signal())).rejects.toThrow("无法安全读取");
  }
});

it("cancels before opening a browser or exposing a revoked result",async()=>{
  const {cwd}=fixture();
  const page={tool:"preview" as const,html:"<h1>draft</h1>"};
  await expect(runPreview(cwd,page,check,AbortSignal.abort())).rejects.toMatchObject({name:"AbortError"});
  await expect(runPreview(cwd,page,()=>{throw new HostError("read_only","项目权限变化");},signal())).rejects.toThrow("项目权限变化");
});

it("renders a static HTML project, serves local scripts and styles, performs a click and collects real errors",async()=>{
  const {cwd,write}=fixture();
  mkdirSync(join(cwd,"release"));
  write("release/test.html",'<title>卡册样例</title><link rel="stylesheet" href="./style.css"><button>打开</button><div>初始</div><script src="album.js"></script>');
  write("release/style.css","button { color: rgb(0, 50, 100); }");
  write("release/album.js",'const button=document.querySelector("button"); button.onclick=()=>{ document.querySelector("div").textContent="卡册已打开 "+getComputedStyle(button).color; console.error("样例错误"); };');
  const result=await runPreview(cwd,{tool:"preview",path:"release/test.html",clicks:["打开"],width:760,height:540},check,signal());
  expect(result.mime).toBe("image/jpeg");
  expect(result.image.subarray(0,2)).toEqual(Buffer.from([255,216]));
  expect(result.image.length).toBeGreaterThan(900);
  expect(result.summary).toContain("760 × 540");
  expect(result.detail).toContain("卡册样例");
  expect(result.detail).toContain("卡册已打开 rgb(0, 50, 100)");
  expect(result.detail).toContain("样例错误");
  expect(result.detail).not.toContain("初始");
  expect(readdirSync(join(cwd,"release")).sort()).toEqual(["album.js","style.css","test.html"]);
},35000);

it("isolates generated HTML from project scripts and external resources without writing a draft",async()=>{
  const {cwd,write}=fixture();
  write("project.js",'document.body.textContent="不得读取的项目";');
  const html='<h1>离线试稿</h1><script src="./project.js"></script><script src="https://example.invalid/missing.js"></script><button onclick="this.textContent=\'完成\'">开始</button>';
  const result=await runPreview(cwd,{tool:"preview",html,clicks:["开始"]},check,signal());
  expect(result.detail).toContain("离线试稿");
  expect(result.detail).toContain("完成");
  expect(result.summary).toContain("未加载");
  expect(result.detail).not.toContain("不得读取的项目");
  expect(result.detail).not.toContain("example.invalid");
  expect(readdirSync(cwd)).toEqual(["project.js"]);
},35000);

it("cannot render disabled or linked project resources",async()=>{
  const {root,cwd,write}=fixture();
  write("index.html",'<p>公开页</p><script src="private.js"></script><script src="copy.js"></script><script src="example.js"></script>');
  write("private.js",'document.querySelector("p").textContent="私密脚本";');
  write("example.js",'const token = "fixture-only";document.querySelector("p").textContent="有敏感内容";');
  writeFileSync(join(root,"shared.js"),'document.querySelector("p").textContent="越界脚本";');
  linkSync(join(root,"shared.js"),join(cwd,"copy.js"));
  const result=await runPreview(cwd,{tool:"preview",path:"index.html"},check,signal());
  expect(result.detail).toContain("公开页");
  expect(result.detail).not.toMatch(/私密脚本|有敏感内容|越界脚本/);
  expect(result.summary).toContain("未加载 3 项资源");
},35000);

it("will not publish the screenshot if a file changed after the first read",async()=>{
  const {cwd,write}=fixture();
  write("changing.html","<h1>旧稿</h1>");
  let checks=0;
  await expect(runPreview(cwd,{tool:"preview",path:"changing.html"},()=>{
    if (++checks===6) write("changing.html","<h1>改过的稿件</h1>");
  },signal())).rejects.toThrow(/无法安全读取/);
},35000);

it("stops a browser in flight and discards its result when canceled",async()=>{
  const {cwd}=fixture();
  const cancel=new AbortController();
  let checks=0;
  await expect(runPreview(cwd,{tool:"preview",html:"<h1>样例</h1>"},()=>{
    if (++checks===4) cancel.abort();
  },cancel.signal)).rejects.toMatchObject({name:"AbortError"});
},35000);

it("does not pass off an absent interaction as successful or return a password page",async()=>{
  const {cwd}=fixture();
  await expect(runPreview(cwd,{tool:"preview",html:"<p>示例</p>",clicks:["没有该按钮"]},check,signal())).rejects.toThrow("未能点击");
  await expect(runPreview(cwd,{tool:"preview",html:"<form><input type=password></form>"},check,signal())).rejects.toThrow("无法安全读取");
},45000);

it("does not contact an actual loopback service, and bounds the visible evidence",async()=>{
  const {cwd}=fixture();
  let connections=0;
  const server=createServer((_,res)=>res.end("should not be reached"));
  server.on("connection",socket=>{connections++;socket.destroy();});
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  try {
    const address=server.address();
    if (!address || typeof address==="string") throw Error("loopback unavailable");
    const host="127.0.0.1:"+address.port;
    const html='<p>'+("样例".repeat(5000))+'</p><img src="http://'+host+'/image.png">'+
      '<script>fetch("http://'+host+'/test.json").catch(()=>{});new WebSocket("wss://'+host+'/socket");</script>';
    const result=await runPreview(cwd,{tool:"preview",html},check,signal());
    expect(connections).toBe(0);
    expect(result.detail).toContain("样例");
    expect(result.detail.length).toBeLessThan(3700);
    expect(result.summary).not.toContain("样例");
    expect(result.summary.length).toBeLessThan(150);
  } finally {server.close();}
},35000);
