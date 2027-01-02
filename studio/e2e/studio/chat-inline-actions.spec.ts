import { chatScript } from "../support/chat-tools.js";
import { expect, test } from "@playwright/test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BotGroup, BotGroupPost, BotWorkBoard, GroupWorkBoard, Session, StudioBot, Workspace } from "@amo-studio/protocol";
import { items, project, snapshot } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

for (const room of ["personal","group","personal-full","group-standard"] as const) test(room+" can preview and edit in chat without a task or carrying full evidence to the next turn",async()=>{
  test.setTimeout(120_000);
  const group=room.startsWith("group"),standard=room==="personal" || room==="group-standard";
  const show="打开 index.html，截张图给我。";
  const canceled="把 label.txt 中的 Old Title 改成 New Title，改之前让我确认。";
  const change="请将 label.txt 里的 Old Title 换成 New Title，保留第二行。";
  const marker=group?"GROUP-DETAIL-729":"ORIGINAL-DETAIL-328";
  const viewport=group?{width:960,height:600}:{width:1280,height:800};
  const summary=`已打开本地页面并截图（${viewport.width} × ${viewport.height}）。`;
  const inputs:string[]=[];
  const studio=await launchStudio({taskSidebar:false,mockScript:chatScript(
    text=>[show,canceled,change].some(q=>text.includes(q)),data=>{
      inputs.push(JSON.stringify(data));
      const input=data.本人??data.议题;
      const step=input===show ? {tool:"preview",path:"index.html",...(group && viewport)} :
        {tool:"edit",path:"label.txt",before:"Old Title",after:"New Title"};
      return {action:"operate",step,...(group && {member:1}),...(step.tool==="edit" && {changesAllowed:true}),...(input===canceled && {confirmFirst:true})};
    })});
  const {app,page,api}=studio;
  try {
    const ws=await project(studio,"ChatActions");
    expect(resolve(ws.path)).toBe(resolve(studio.root,"workspaces","ChatActions"));
    writeFileSync(join(ws.path,"index.html"),`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>本地预览</title>
      <style>body{color:#ecf6ff;background:#152233;font:26px sans-serif;padding:80px}main{padding:40px;background:#24374e;border-radius:24px}h1{margin:0 0 40px}article{display:flex;gap:22px}div{flex:1;border-radius:15px;padding:42px 22px;background:#496a87}div:nth-child(2){background:#507067}div:last-child{background:#685775}small{font-size:16px;color:#a8bdcf}</style>
      <main><h1>卡册首页</h1><article><div>春日 · 12</div><div>森林 · 8</div><div>星空 · 24</div></article><p>共 44 张卡片</p><small>${marker}</small></main></html>`);
    const file=join(ws.path,"label.txt");
    const original="Old Title\nKeep this line\n";
    writeFileSync(file,original);
    const label=()=>readFileSync(file,"utf8");
    const bot=await api<StudioBot>("POST","/api/bots",{name:"小禾",purpose:"核对和调整首页",executionMode:standard?"standard":"full",profileId:"codex-mock",enabled:true,memory:"",workspaceId:ws.id});
    const other=await api<StudioBot>("POST","/api/bots",{name:"小豆",purpose:"核对范围",executionMode:"read-only",profileId:"codex-mock",enabled:true,memory:"",workspaceId:ws.id});
    const botPath="/api/bots/"+bot.id;
    const home=await api<Session>("POST",botPath+"/home",{});
    const team=await api<BotGroup>("POST","/api/bot-groups",{name:"首页团队",ownerId:bot.id,memberIds:[bot.id],policy:{mode:"direct",workspaceId:ws.id}});
    const groupPath="/api/bot-groups/"+team.id;
    const tasks=async()=>(await snapshot(studio)).tasks.map(t=>t.id).sort();
    const before=await tasks();
    const noNewCard=async()=>{
      expect(await tasks()).toEqual(before);
      expect((await api<BotWorkBoard>("GET",botPath+"/work")).cards).toHaveLength(0);
      expect((await api<GroupWorkBoard>("GET",groupPath+"/work")).cards).toHaveLength(0);
    };
    const history=async()=>group ? JSON.stringify(await api<BotGroupPost[]>("GET",groupPath+"/posts")) : JSON.stringify(await items(studio,home.id));
    const parts:string[]=[];
    const images:string[]=[];
    const approvals:{path:string;body:unknown}[]=[];
    page.on("request",r=>{
      const url=new URL(r.url());
      if (r.method()==="GET" && url.pathname.startsWith("/api/bot-operations/")) {
        const part=url.searchParams.get("part")??"all";
        parts.push(part);
        if (part==="image") images.push(url.pathname+url.search);
      }
      if (r.method()!=="POST") return;
      if (url.pathname===botPath+"/home-work/dispatch" && r.postDataJSON().confirm===true ||
          url.pathname.startsWith(groupPath+"/posts/") && url.pathname.endsWith("/commit-approval") && r.postDataJSON().allow===true)
        approvals.push({path:url.pathname,body:r.postDataJSON()});
    });
    await page.getByTestId(group?"bot-groups-nav":"bots-nav").getByRole("button",{name:group?team.name:bot.name,exact:true}).click();
    const input=page.getByRole("textbox",{name:group?"团队消息":"输入消息",exact:true});
    const send=async(text:string)=>{await input.fill(text);await input.press("Enter");};
    const row=(text:string)=>group?page.getByTestId("bot-group-post").filter({hasText:text}):page.getByTestId("bot-conversation-reply").nth(text===show?0:1);
    await send(show);
    const preview=row(show);
    await expect(preview.getByTestId("bot-operation")).toBeVisible({timeout:35000});
    await preview.scrollIntoViewIfNeeded();
    const thumbnail=preview.getByTestId("bot-operation-preview");
    await expect(thumbnail).toBeVisible();
    const size=()=>thumbnail.locator("img").evaluate((img:HTMLImageElement)=>({width:img.naturalWidth,height:img.naturalHeight}));
    await expect.poll(size).toEqual(viewport);
    await expect(preview).toContainText(summary);
    expect(parts).toContain("image");
    expect(parts).not.toContain("detail");
    expect(parts).not.toContain("all");
    await expect(preview).not.toContainText(marker);
    await thumbnail.click();
    await expect(page.getByTestId("lightbox")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("lightbox")).toHaveCount(0);
    await screenshot(app,"studio","tmp-chat-preview-"+room,page);
    const toggle=preview.getByTestId("bot-operation-toggle");
    await toggle.click();
    const detail=preview.getByTestId("bot-operation-details");
    await expect(detail).toContainText(marker);
    expect(parts).toContain("detail");
    await toggle.click();
    await expect(detail).toHaveCount(0);
    await toggle.click();
    await expect(detail).toContainText(summary);
    await expect(detail).toContainText(marker);
    await toggle.click();
    await expect(detail).toHaveCount(0);
    await noNewCard();
    expect(label()).toBe(original);
    expect(await history()).not.toContain(marker);

    const approval=(text:string)=>group?row(text):page.getByTestId("bot-inline-approval");
    await send(canceled);
    const first=approval(canceled);
    await expect(first).toContainText("确认本次修改",{timeout:15000});
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(first).toContainText("Old Title");
    await expect(first).toContainText("New Title");
    await expect(first.getByRole("button",{name:"创建并开始"})).toHaveCount(0);
    const old=group?undefined:await api<import("@amo-studio/protocol").BotChatApproval>("GET",botPath+"/home-work/pending?sessionId="+home.id);
    if (room==="personal-full") await page.keyboard.press("Escape");
    else await first.getByRole("button",{name:group?"取消修改":"取消",exact:true}).click();
    if (group) await expect(first).toContainText("已取消本次修改");
    else {
      await expect(first).toHaveCount(0);
      await expect(input).toHaveText("");
      await expect(page.locator(".msg-user").filter({hasText:canceled})).toHaveCount(1);
      const {requestId,request:draft,preview:{conversationId,revision}}=old!;
      expect(conversationId).toBeTruthy();
      expect(revision).toBeTruthy();
      expect(requestId).toBeTruthy();
      await expect(api("POST",botPath+"/home-work/dispatch",{...draft,conversationId,revision,action:"execute",confirm:true})).rejects.toThrow("409");
    }
    expect(label()).toBe(original);
    await noNewCard();
    await send(change);
    const clerk=approval(change);
    const apply=clerk.getByRole("button",{name:"仅本次修改",exact:true});
    if (standard) {
      await expect(apply).toBeVisible({timeout:15000});
      expect(label()).toBe(original);
      await screenshot(app,"studio","tmp-chat-edit-consent-"+room,page);
      await apply.click();
    }
    await expect(row(change).getByTestId("bot-operation")).toBeVisible({timeout:15000});
    await expect(row(change)).toContainText("已修改");
    await expect(row(change).getByTestId("bot-operation-preview")).toHaveCount(0);
    const editToggle=row(change).getByTestId("bot-operation-toggle");
    await editToggle.click();
    await expect(row(change).getByTestId("bot-operation-details")).toHaveText("已重新读取并核对修改后的文件。\nNew Title");
    await editToggle.click();
    expect(label()).toBe("New Title\nKeep this line\n");
    await noNewCard();
    expect(inputs).toHaveLength(3);
    for (const transcript of [...inputs,await history()]) {
      expect(transcript).not.toContain(marker);
      expect(transcript).not.toContain("base64,");
    }
    await screenshot(app,"studio","tmp-chat-edit-"+room,page);

    // Replay the exact request after another edit. A spent approval can never re-apply the replacement.
    expect(approvals).toHaveLength(standard?1:0);
    if (standard) {
      const repeated=approvals[0]!;
      writeFileSync(file,original);
      const replay=api("POST",repeated.path,repeated.body);
      if (group) await expect(replay).rejects.toThrow("409");
      else expect(await replay).toMatchObject({repeated:true});
      expect(label()).toBe(original);
    }
    await noNewCard();

    // Losing access must also clear an already enlarged image. Its old URL is not a lasting grant.
    await preview.scrollIntoViewIfNeeded();
    await expect.poll(size).toEqual(viewport);
    await expect(preview).toContainText(summary);
    await thumbnail.click();
    await expect(page.getByTestId("lightbox")).toBeVisible();
    await api("PATCH","/api/workspaces/"+ws.id,{allowedBotIds:[other.id]});
    await expect(page.getByTestId("lightbox")).toHaveCount(0);
    await expect(api("GET",images[0]!)).rejects.toThrow(/ -> 4\d\d /);
    await expect(thumbnail).toHaveCount(0);
  } finally {await studio.close();}
});

for (const room of ["personal","group"] as const) test(room+" runs an approved project check and sends only its receipt to the next model turn",async()=>{
  const group=room==="group";
  const request="帮我运行一下项目里的 verify 检查。";
  const follow="上次检查的退出码是多少？";
  const marker="AMO-LOCAL-CHECK-328";
  const nextInputs:string[]=[];
  const studio=await launchStudio({taskSidebar:false,mockScript:chatScript(
    text=>text.includes(request)||text.includes(follow),data=>{
      const input=data.本人??data.议题;
      if (input===request) return {action:"operate",step:{tool:"run",script:"verify"},changesAllowed:true,...(group && {member:1})};
      nextInputs.push(JSON.stringify(data));
      return {action:"chat",reply:"上次退出码是 0。"};
    })});
  const {app,page,api}=studio;
  try {
    const path=studio.workspace("SampleChecks");
    expect(resolve(path)).toBe(resolve(studio.root,"workspaces","SampleChecks"));
    writeFileSync(join(path,"package.json"),JSON.stringify({name:"sample-checks",version:"1.0.0",scripts:{verify:"node check.cjs"}}));
    writeFileSync(join(path,"check.cjs"),'console.log("'+marker+'"); console.log("local fixture data\\n".repeat(2000));');
    const ws=await api<Workspace>("POST","/api/workspaces",{path});
    const bot=await api<StudioBot>("POST","/api/bots",{name:"小宁",purpose:"协助检查项目",executionMode:"full",profileId:"codex-mock",enabled:true,memory:"",workspaceId:ws.id});
    const home=await api<Session>("POST","/api/bots/"+bot.id+"/home",{});
    const team=await api<BotGroup>("POST","/api/bot-groups",{name:"检查团队",ownerId:bot.id,memberIds:[bot.id],policy:{mode:"direct",workspaceId:ws.id}});
    const tasks=async()=>(await snapshot(studio)).tasks.map(t=>t.id).sort();
    const before=await tasks();
    await page.getByTestId(group?"bot-groups-nav":"bots-nav").getByRole("button",{name:group?team.name:bot.name,exact:true}).click();
    const input=page.getByRole("textbox",{name:group?"团队消息":"输入消息",exact:true});
    const send=async(text:string)=>{await input.fill(text);await input.press("Enter");};
    const row=(text:string)=>group?page.getByTestId("bot-group-post").filter({hasText:text}):page.getByTestId(text===request?"bot-conversation-reply":"msg-agent").last();
    await send(request);
    const check=row(request);
    const approval=group?check:page.getByTestId("bot-inline-approval");
    await expect(approval).toContainText("node check.cjs",{timeout:15000});
    await expect(approval).toContainText("访问网络");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(approval.getByRole("button",{name:"创建并开始"})).toHaveCount(0);
    await screenshot(app,"studio","tmp-chat-run-consent-"+room,page);
    await approval.getByRole("button",{name:"仅本次运行",exact:true}).click();
    await expect(check).toContainText("退出码 0",{timeout:25000});
    await expect(check).not.toContainText(marker);
    const toggle=check.getByTestId("bot-operation-toggle");
    await toggle.click();
    const details=check.getByTestId("bot-operation-details");
    await expect(details).toContainText(marker);
    await expect(details).toContainText("已截断");
    await toggle.click();
    await expect(details).toHaveCount(0);
    await send(follow);
    await expect(row(follow)).toContainText("上次退出码是 0",{timeout:15000});
    expect(nextInputs).toHaveLength(1);
    expect(nextInputs[0]).toContain("退出码 0");
    const transcript=group?await api<BotGroupPost[]>("GET","/api/bot-groups/"+team.id+"/posts"):await items(studio,home.id);
    for (const text of [nextInputs[0]!,JSON.stringify(transcript)]) {
      expect(text).not.toContain(marker);
      expect(text).not.toContain("local fixture data");
    }
    expect(await tasks()).toEqual(before);
    await screenshot(app,"studio","tmp-chat-run-"+room,page);
  } finally {await studio.close();}
});

for (const room of ["personal","group"] as const) test(room+" stopping an approved script keeps the actual interruption receipt in chat",async()=>{
  const group=room==="group",request="请运行项目的 watchsample 脚本。";
  const employee="小宁",chair="小林";
  const studio=await launchStudio({taskSidebar:false,mockScript:chatScript(text=>text.includes(request),data=>{
    const member=group ? data.可用团队.find((row:{姓名:string})=>row.姓名===employee)?.编号 : undefined;
    return {action:"operate",step:{tool:"run",script:"watchsample"},changesAllowed:true,member};
  })});
  const {app,page,api}=studio;
  const path=studio.workspace("ChatStop");
  const marker=join(path,"started.txt");
  const readPid=()=>existsSync(marker)?Number(readFileSync(marker,"utf8")):0;
  try {
    expect(resolve(path)).toBe(resolve(studio.root,"workspaces","ChatStop"));
    writeFileSync(join(path,"package.json"),JSON.stringify({name:"sample-watch",version:"1.0.0",scripts:{watchsample:"node watch.cjs"}}));
    // A bounded fixture even if an assertion fails before the normal stop request.
    writeFileSync(join(path,"watch.cjs"),[
      'const fs=require("node:fs");',
      'fs.writeFileSync("started.txt",String(process.pid));',
      'console.log("fixture running");',
      'const end=Date.now()+30000;',
      'const poll=setInterval(()=>{if(fs.existsSync("release.txt")||Date.now()>end)clearInterval(poll)},100);',
    ].join("\n"));
    const ws=await api<Workspace>("POST","/api/workspaces",{path});
    const bot=await api<StudioBot>("POST","/api/bots",{name:employee,purpose:"执行项目检查",executionMode:"full",profileId:"codex-mock",enabled:true,memory:"",workspaceId:ws.id});
    const botPath="/api/bots/"+bot.id;
    await api("POST",botPath+"/home",{});
    const tasks=async()=>(await snapshot(studio)).tasks.map(t=>t.id).sort();
    if (group) {
      const owner=await api<StudioBot>("POST","/api/bots",{name:chair,purpose:"组织协作",executionMode:"read-only",profileId:"codex-mock",enabled:true,memory:"",workspaceId:ws.id});
      const team=await api<BotGroup>("POST","/api/bot-groups",{name:"运行团队",ownerId:owner.id,memberIds:[owner.id,bot.id],policy:{mode:"direct",workspaceId:ws.id}});
      await page.getByTestId("bot-groups-nav").getByRole("button",{name:team.name,exact:true}).click();
    } else await page.getByTestId("bots-nav").getByRole("button",{name:employee,exact:true}).click();
    const before=await tasks();
    const input=page.getByRole("textbox",{name:group?"团队消息":"输入消息",exact:true});
    await input.fill(request);
    await input.press("Enter");
    const row=group?page.getByTestId("bot-group-post").filter({hasText:request}):page.getByTestId("bot-conversation-reply");
    const approval=group?row:page.getByTestId("bot-inline-approval");
    await expect(approval).toContainText("node watch.cjs",{timeout:15000});
    if (group) {
      const actor=approval.locator(".gc-commit-approval");
      await expect(actor).toContainText(employee);
      await expect(actor.locator(".bot-avatar")).toHaveCount(1);
      await screenshot(app,"studio","tmp-chat-run-employee",page);
    }
    expect(readPid()).toBe(0);
    await approval.getByRole("button",{name:"仅本次运行",exact:true}).click();
    await expect.poll(readPid,{timeout:15000}).toBeGreaterThan(0);
    const pid=readPid();
    expect(()=>process.kill(pid,0)).not.toThrow();
    const running=group?row:page.getByRole("region",{name:"项目脚本运行中"});
    const stop=running.getByRole("button",{name:group?"停止":"停止运行",exact:true});
    await expect(stop).toBeVisible();
    if (!group) {
      await page.keyboard.press("Escape");
      await expect(stop).toBeVisible();
    }
    await screenshot(app,"studio","tmp-chat-stopping-"+room,page);
    const submitted=page.waitForResponse(r=>r.request().method()==="POST" && r.url().endsWith(group?"/stop-coordination":"/home-work/cancel"));
    await stop.click();
    expect((await submitted).ok()).toBe(true);
    await expect(row).toContainText("已停止运行",{timeout:18000});
    await expect(row.getByTestId("bot-operation-toggle")).toBeVisible();
    await expect.poll(()=>{try {process.kill(pid,0);return true;} catch {return false;}},{timeout:5000}).toBe(false);
    expect(await tasks()).toEqual(before);
    await screenshot(app,"studio","tmp-chat-stopped-"+room,page);
  } finally {
    writeFileSync(join(path,"release.txt"),"stop");
    await studio.close();
  }
});
