// Run with node android-direct/test/device-chat.mjs. Build the mobile entry in memory, never launch a device.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { chromium } from "playwright";
import { build } from "vite";

const root=fileURLToPath(new URL("../../",import.meta.url));
const folder=join(root,"screenshots/studio");
mkdirSync(folder,{recursive:true});
const bundle=await build({root:join(root,"packages/ui"),configFile:false,publicDir:false,logLevel:"error",
  build:{write:false,target:"chrome95",assetsInlineLimit:file=>file.endsWith(".svg")?true:undefined,
    rollupOptions:{input:join(root,"packages/ui/src/devices/mobile.tsx"),output:{format:"iife"}}}});
const browser=await chromium.launch({channel:"msedge",headless:true});
try {
  const page=await browser.newPage({viewport:{width:390,height:840}});
  page.setDefaultTimeout(9000);
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  page.on("dialog",dialog=>void dialog.accept());
  await page.route("**/*",route=>route.request().url()==="https://studio.invalid/" ?
    route.fulfill({contentType:"text/html",body:'<!doctype html><html lang="zh"><style>html,body,#root{height:100%;margin:0;background:#0c121c}</style><body><div id="root"></div></body></html>'}):route.abort());
  await page.goto("https://studio.invalid/");
  await page.evaluate(()=>{
    const peer={id:"pc",name:"测试电脑",address:"127.0.0.1"};
    const bots=["小宁","小林"].map((name,i)=>({id:"b"+i,name,profileId:"test",workspaceId:"project",enabled:true,open:0,waiting:0}));
    const room={id:"room",name:"画面组",memberIds:bots.map(b=>b.id)};
    const test=window.deviceTest={fail:true,canPropose:true,posts:[],commands:[],started:false};
    const base={edition:2,name:peer.name,project:"相册样例",scope:"one",model:"模拟模型",sessions:[],rights:["send","create","dispatch","reviewWork"],
      catalog:{projects:[{id:"project",name:"相册样例"}],profiles:[{id:"test",name:"本机模拟"}],topics:[]},
      directory:{personal:true,botsEnabled:true,bots,groups:[room],tasks:[]}};
    window.StudioDirect={
      invitation:()=>"",version:()=>"{}",theme:()=>{},focusTarget:()=>null,
      request:(id,json)=>{
        const {op,action}=JSON.parse(json);
        const respond=(data,error="")=>queueMicrotask(()=>window.directResponse(id,data,error));
        if(op==="state")return respond({name:"手机",peers:[peer]});
        if(op==="focus")return respond({items:[],settings:{}});
        if(op!=="command")return respond({});
        if(action.op==="list")return respond(base);
        const c=action.command;
        if(c?.type==="group")return respond({...base,posts:test.posts,groupChat:{revision:"room-1",canPropose:test.canPropose,project:"相册样例",
          proposal:test.posts.length&&(!test.started||test.follow)&&test.canPropose?"post":undefined,
          follow:test.follow,status:test.recognized?undefined:test.revised?"第 1 版的修改要求已送达原负责人。":test.started&&!test.follow?"工作要求已送达。":undefined}});
        test.commands.push(c);
        if(c?.type==="post"){
          if(test.fail){test.fail=false;return respond(null,"项目、成员或上文已变化，消息未发出。");}
          if(test.revised) {
            test.recognized=true;
            test.posts.push({id:"feedback",text:c.text,createdAt:new Date().toISOString(),replies:[{botId:"b0",botName:"小宁",status:"completed",result:"第 2 版已认可。"}]});
            return respond(base);
          }
          if(test.started) {
            test.revised=true;
            test.posts.push({id:"revision",text:c.text,createdAt:new Date().toISOString(),replies:[{botId:"b0",botName:"小宁",status:"completed",result:"收到，原负责人会按你的要求继续修改第 1 版。"}]});
            return respond(base);
          }
          test.posts=[{id:"post",text:c.text,createdAt:new Date().toISOString(),replies:[{botId:"b0",botName:"小宁",status:"completed",result:"可以改成三栏，确认后再开始。"}]}];
          return respond(base);
        }
        if(c?.type==="groupWork"&&!c.token)return respond({...base,groupPreview:{postId:"post",token:"only-this-device",project:"相册样例",
          title:"相册首页",action:"execute",name:"小宁",botId:"b0",profile:"模拟渠道",model:"test-model",effort:"high",message:"将首页调整成三栏，保留五张卡。"}});
        if(c?.type==="groupWork"&&c.token==="only-this-device"&&test.canPropose){
          test.started=true;
          return respond({...base,groupReceipt:{taskId:"work",action:"execute",state:"delivered"}});
        }
        if(c?.type==="groupFollow"&&!c.token)return respond({...base,groupPreview:{postId:"post",token:"original-"+test.follow,
          project:"相册样例",title:"相册首页",action:test.follow,name:"小宁",botId:"b0",profile:"模拟渠道",model:"test-model",
          effort:"high",message:"右边再空一点。",version:test.follow==="return"?1:undefined,summary:test.follow==="return"?"首版已交付。":undefined}});
        if(c?.type==="groupFollow"&&c.token==="original-"+test.follow){
          test.follow=undefined;
          return respond({...base,groupReceipt:{taskId:"work",action:"append",state:"queued"}});
        }
        return respond(null,"意外操作");
      },
    };
  });
  for (const item of bundle.output) if (item.type==="asset" && item.fileName.endsWith(".css"))await page.addStyleTag({content:item.source});
  await page.addScriptTag({content:bundle.output.find(item=>item.type==="chunk"&&item.isEntry).code});
  const button=name=>page.getByRole("button",{name,exact:true});
  await button("浏览机器人").click();
  await page.getByRole("button",{name:/画面组/}).click();
  await button("发群消息").click();
  await page.getByText("新工作先确认，已交付的任务可按授权直接改稿。",{exact:false}).waitFor();
  await page.getByRole("checkbox",{name:"小宁"}).check();
  const field=page.getByRole("textbox",{name:"群消息"});
  const goal="对的，就这么安排吧。";
  await field.fill(goal);
  await button("确认发送").click();
  await page.getByRole("alert").filter({hasText:"消息未发出"}).first().waitFor();
  assert.equal(await field.inputValue(),goal);
  assert.ok(await page.getByRole("checkbox",{name:"小宁"}).isChecked());
  await button("确认发送").click();
  await button("预览交办").click();
  await button("确认开工").waitFor();
  await page.getByText("将首页调整成三栏，保留五张卡。",{exact:true}).waitFor();
  const state=await page.evaluate(()=>window.deviceTest);
  assert.equal(state.started,false);
  assert.deepEqual(state.commands.filter(c=>c.type==="post").map(c=>[c.text,c.revision,c.targetIds]),[[goal,"room-1",["b0"]],[goal,"room-1",["b0"]]]);
  assert.equal(await page.locator("dialog[open]").evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
  await page.screenshot({path:join(folder,"tmp-device-group-confirm.png"),animations:"disabled"});
  await page.evaluate(()=>{window.deviceTest.canPropose=false;});
  await page.getByText("原提案或权限已变化",{exact:false}).waitFor();
  assert.equal(await button("确认开工").count(),0);
  await button("返回群聊").click();
  await page.evaluate(()=>{window.deviceTest.canPropose=true;});
  await button("预览交办").click();
  await button("确认开工").click();
  await page.getByText("工作要求已送达。",{exact:true}).first().waitFor();
  assert.equal(await page.evaluate(()=>window.deviceTest.commands.filter(c=>!!c.token).length),1);
  // A previously issued follow-up preview is still readable on an older Host.
  for(const kind of ["append","return"]){
    await page.evaluate(action=>{window.deviceTest.follow=action;},kind);
    await button(kind==="append"?"预览追加要求":"预览退回意见").click();
    await page.getByText("右边再空一点。",{exact:true}).waitFor();
    if(kind==="return"){
      await page.getByText("查看本版交付摘要",{exact:true}).click();
      await page.getByText("首版已交付。",{exact:true}).waitFor();
      await page.screenshot({path:join(folder,"tmp-device-group-return.png"),animations:"disabled"});
    }
    await button(kind==="append"?"确认追加":"确认退回").click();
    await page.getByRole("dialog",{name:"核对交办内容"}).waitFor({state:"hidden"});
  }
  assert.deepEqual(await page.evaluate(()=>window.deviceTest.commands.filter(c=>!!c.token).map(c=>[c.type,c.token])),
    [["groupWork","only-this-device"],["groupFollow","original-append"],["groupFollow","original-return"]]);
  if(await button("关闭提示").isVisible())await button("关闭提示").click();
  const prior=await page.evaluate(()=>window.deviceTest.commands.length);
  await button("发群消息").click();
  await page.getByRole("checkbox",{name:"小宁"}).check();
  await field.fill("第三列再窄一点，其他保持原样。");
  await button("确认发送").click();
  await page.getByText("第 1 版的修改要求已送达原负责人。",{exact:true}).waitFor();
  assert.deepEqual(await page.evaluate(n=>window.deviceTest.commands.slice(n).map(c=>c.type),prior),["post"]);
  assert.equal(await button("预览退回意见").count(),0);
  assert.equal(await button("确认退回").count(),0);
  await page.screenshot({path:join(folder,"device-group-revise.png"),animations:"disabled"});
  await button("发群消息").click();
  await page.getByRole("checkbox",{name:"小宁"}).check();
  await field.fill("这版可以，保留这个布局。");
  await button("确认发送").click();
  const recognized=page.getByText("第 2 版已认可。",{exact:true});
  await recognized.waitFor();
  await recognized.scrollIntoViewIfNeeded();
  assert.deepEqual(await page.evaluate(n=>window.deviceTest.commands.slice(n).map(c=>c.type),prior),["post","post"]);
  assert.equal(await button("预览交办").count(),0);
  assert.equal(await button("确认退回").count(),0);
  await page.screenshot({path:join(folder,"device-group-recognize.png"),animations:"disabled"});
  assert.deepEqual(errors,[]);
  console.log("PASS mobile draft, selected recipients, new assignment preview, revoked confirmation, legacy append and return, direct revision and recognition");
} finally { await browser.close(); }
