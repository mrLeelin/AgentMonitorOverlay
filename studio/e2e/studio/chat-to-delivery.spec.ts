import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { BotGroup, BotWorkBoard, GroupWorkBoard, Session, StudioBot } from "@amo-studio/protocol";
import { defaultScript } from "@amo-studio/testkit";
import { firstSession, items, project, snapshot, workflow } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("a canceled interpretation keeps the unsent draft and a late decision cannot start work",async()=>{
  const request="请调整一下卡册的布局";
  const studio=await launchStudio({taskSidebar:false,mockScript:({lastUserText:text})=>{
    if (text.includes('"单聊意图":true')) return {kind:"text",text:'{"action":"assign","kind":"execute","changesAllowed":true}',chunks:4,delayMs:600};
    return {kind:"text",text:"没有发起工作。"};
  }});
  const {api,page}=studio;
  try {
    const ws=await project(studio,"CancelFixture");
    const bot=await api<StudioBot>("POST","/api/bots",{name:"阿林",purpose:"界面开发",executionMode:"standard",profileId:"codex-mock",memory:"",enabled:true,workspaceId:ws.id});
    const home=await api<Session>("POST","/api/bots/"+bot.id+"/home",{});
    await page.getByTestId("bots-nav").getByRole("button",{name:bot.name,exact:true}).click();
    const field=page.getByRole("textbox",{name:"输入消息",exact:true});
    await field.fill(request);
    const response=page.waitForResponse(r=>r.url().endsWith("/home-work/resolve"));
    await field.press("Enter");
    await page.getByRole("button",{name:"取消发送",exact:true}).click();
    await expect(field).toBeEditable();
    await expect(field).toHaveText(request);
    await response;
    await expect(page.locator(".bot-home-work-dialog")).toHaveCount(0);
    expect((await items(studio,home.id)).some(i=>i.type==="user")).toBe(false);
    expect((await api<BotWorkBoard>("GET","/api/bots/"+bot.id+"/work")).cards).toHaveLength(0);
  } finally {await studio.close();}
});

test("Claude desktop conversation can authorize only its own completed proposal",async()=>{
  const prompt="卡册改成宽屏怎么样？",proposal="卡册用宽屏三栏，保留右侧详情。",go="行，按这个改。";
  const intent={action:"approve",round:1,kind:"execute",changesAllowed:true};
  let sawProposal=false,verified=false;
  const studio=await launchStudio({taskSidebar:false,claudeMockScript:({lastUserText:text})=>{
    const json=(value:unknown)=>({kind:"text" as const,text:JSON.stringify(value)});
    if (text.includes('"单聊意图":true')) {
      if (!text.includes(go)) return json({action:"chat"});
      sawProposal=text.includes(proposal);
      return json(intent);
    }
    if (text.includes('"单聊交办核对":true')) {
      verified=text.includes(prompt) && !text.includes(proposal);
      return json({...intent,evidence:"按这个改"});
    }
    return {kind:"text",text:proposal};
  }});
  const {api,page}=studio;
  try {
    const ws=await project(studio,"ClaudeFixture");
    const bot=await api<StudioBot>("POST","/api/bots",{name:"小舟",purpose:"界面设计",profileId:"claude-mock",memory:"",enabled:true,workspaceId:ws.id});
    const home=await api<Session>("POST","/api/bots/"+bot.id+"/home",{});
    await page.getByTestId("bots-nav").getByRole("button",{name:bot.name,exact:true}).click();
    const field=page.getByRole("textbox",{name:"输入消息",exact:true});
    await field.fill(prompt);
    await field.press("Enter");
    await expect(page.getByText(proposal,{exact:true}).first()).toBeVisible({timeout:30000});
    await expect.poll(async()=>(await snapshot(studio)).sessions.find(s=>s.id===home.id)?.status).toBe("idle");
    await field.fill(go);
    await field.press("Enter");
    await expect(page.getByRole("dialog",{name:"确认创建任务？"})).toContainText(proposal,{timeout:30000});
    expect(sawProposal).toBe(true);
    expect(verified).toBe(true);
    await page.getByRole("button",{name:"取消",exact:true}).click();
    expect((await api<BotWorkBoard>("GET","/api/bots/"+bot.id+"/work")).cards).toHaveLength(0);
  } finally {await studio.close();}
});

test("a worker that stopped after a promise continues on its original card and files a checked delivery",async()=>{
  const goal="请把示例表的列数改成三列。",promise="我接下来会把示例表改为三列，核对结果后交付。";
  const job={action:"assign",kind:"execute",changesAllowed:true};
  let checked=0,continued=0,checkout="";
  const studio=await launchStudio({taskSidebar:false,mockScript:req=>{
    const text=req.lastUserText;
    const json=(value:unknown)=>({kind:"text" as const,text:JSON.stringify(value)});
    if (text.includes('"单聊意图":true')) return json(job);
    if (text.includes('"单聊交办核对":true')) return json({...job,evidence:goal});
    if (text.includes('"收尾核对":true')) {
      checked++;
      return json({action:text.includes(promise) && !text.includes(goal) ? "continue" : "wait"});
    }
    if (text.includes("上轮停在了计划")) {
      if (!req.afterToolOutput) {
        continued++;
        const guard="if ((Get-Location).Path -ne '"+checkout.replaceAll("'","''")+"') { throw 'Wrong fixture' }";
        return defaultScript({...req,lastUserText:"[[shell: "+guard+"; Set-Content -LiteralPath sample.txt -Value columns=3 -Encoding ascii; Get-Content -LiteralPath sample.txt]]"});
      }
      if (req.toolOutputsSinceUser===1 && req.lastTool?.output.includes("columns=3") && readFileSync(join(checkout,"sample.txt"),"utf8").trim()==="columns=3") {
        const proof={summary:"已完成示例表三列布局。",verification:"已从独立工作树读回 columns=3。",acceptanceChecks:[{criterion:"列数",status:"verified",detail:"实际值为 3"}]};
        return defaultScript({...req,afterToolOutput:false,lastTool:null,lastUserText:"[[mcp: task_submit_result "+JSON.stringify(proof)+"]]"});
      }
      return {kind:"text",text:"本轮结束。"};
    }
    return {kind:"text",text:promise,waitMs:1200};
  }});
  const {api,page}=studio;
  try {
    const ws=await project(studio,"CompletionFixture");
    const bot=await api<StudioBot>("POST","/api/bots",{name:"小米",purpose:"界面开发",executionMode:"full",profileId:"codex-mock",memory:"",enabled:true,workspaceId:ws.id});
    const path="/api/bots/"+bot.id;
    await api("POST",path+"/home",{});
    await page.getByTestId("bots-nav").getByRole("button",{name:bot.name,exact:true}).click();
    const field=page.getByRole("textbox",{name:"输入消息",exact:true});
    await field.fill(goal);
    await field.press("Enter");
    await page.getByRole("button",{name:"创建并开始"}).click();
    const cards=async()=>(await api<BotWorkBoard>("GET",path+"/work")).cards;
    await expect.poll(async()=>(await cards()).length).toBe(1);
    const taskId=(await cards())[0]!.taskId;
    const session=await firstSession(studio,taskId);
    checkout=session.cwd!;
    expect(checkout).toBeTruthy();
    expect(checkout).not.toBe(ws.path);
    await expect.poll(()=>checked,{timeout:15000}).toBe(1);
    await expect.poll(()=>continued,{timeout:12000}).toBe(1);
    await expect(page.getByTestId("delivery-chat-card")).toContainText("已完成示例表三列布局",{timeout:20000});
    expect(await cards()).toHaveLength(1);
    expect(readFileSync(join(checkout,"sample.txt"),"utf8").trim()).toBe("columns=3");
    expect(readFileSync(join(ws.path,"sample.txt"),"utf8")).toContain("lark");
    expect((await items(studio,session.id)).filter(i=>i.id.startsWith("i-chat-completion-"))).toHaveLength(1);
    expect(checked).toBe(1);
  } finally {await studio.close();}
});

test("first work in a temporary chat has its own confirmation and a single recipient",async()=>{
  const goal="麻烦你给卡册加一个按稀有度排序的入口。";
  const job={action:"assign",kind:"execute",changesAllowed:true};
  const studio=await launchStudio({taskSidebar:false,mockScript:({lastUserText:text})=>{
    if (text.includes('"单聊意图":true')) return {kind:"text",text:JSON.stringify(text.includes("怎么样") ? {action:"progress",job:1} : job)};
    if (text.includes('"单聊交办核对":true')) return {kind:"text",text:JSON.stringify({...job,evidence:goal})};
    return {kind:"text",text:"收到排序要求。"};
  }});
  const {page,api}=studio;
  try {
    const w=await project(studio,"GalleryTemp");
    const bot=await api<StudioBot>("POST","/api/bots",{name:"小梦",purpose:"客户端开发",executionMode:"standard",profileId:"codex-mock",memory:"",enabled:true,workspaceId:w.id});
    const path="/api/bots/"+bot.id;
    const home=await api<Session>("POST",path+"/home",{});
    const chats=()=>api<Session[]>("GET",path+"/chats");
    await page.getByTestId("bots-nav").getByRole("button",{name:bot.name,exact:true}).click();
    await page.getByRole("button",{name:"新建临时聊天",exact:true}).first().click();
    const input=page.getByRole("textbox",{name:"聊天消息",exact:true});
    await input.fill(goal);
    await input.press("Enter");
    const dialog=page.getByRole("dialog",{name:"确认创建任务？"});
    await expect(dialog).toContainText("只授权本次工作",{timeout:15000});
    await dialog.getByRole("button",{name:"取消",exact:true}).click();
    expect(await chats()).toHaveLength(1);
    await expect(input).toHaveText(goal);
    await input.press("Enter");
    await dialog.getByRole("button",{name:"创建并开始"}).click({timeout:10000});
    await expect(page.locator(".turn-work-card")).toHaveCount(1,{timeout:15000});
    const sessions=await chats();
    expect(sessions).toHaveLength(2);
    const temp=sessions.find(s=>s.id!==home.id)!;
    expect((await items(studio,temp.id)).some(i=>i.type==="user")).toBe(false);
    expect(await api("GET",path+"/home-work/grants")).toEqual([]);
    const {cards}=await api<BotWorkBoard>("GET",path+"/work");
    expect(cards).toMatchObject([{sourceSessionId:temp.id}]);
    const worker=await firstSession(studio,cards[0]!.taskId);
    await expect.poll(async()=>(await items(studio,worker.id)).filter(i=>i.type==="user" && i.text.includes(goal)).length).toBe(1);
    const ask=page.getByRole("textbox",{name:"输入消息",exact:true});
    await ask.fill("怎么样了？");
    await ask.press("Enter");
    await expect(page.getByTestId("bot-conversation-reply")).toContainText("最新进展",{timeout:15000});
    await expect(page.getByTestId("bot-conversation-reply")).toContainText("收到排序要求。");
    expect((await items(studio,home.id)).some(i=>i.type==="notice" && i.botConversation)).toBe(false);
    await screenshot(studio.app,"studio","tmp-first-chat-work",page);
  } finally {await studio.close();}
});

for(const room of ["personal","group"] as const) test(room+" conversation takes a design through correction and delivery on the same task",async()=>{
  const feedback="卡册太像手机界面了，想往端游方向改。",proposal="卡册改成宽屏三栏，保留原画，右侧显示卡牌详情。";
  const go="行，那就按这版做吧。", status="刚才那个进展怎么样了？",extra="再支持鼠标滚轮浏览，其他地方别动。";
  const clarify="你想给哪个界面加滚轮浏览？",answer="就刚才的卡册。";
  const result="卡册已改成宽屏三栏，支持滚轮浏览。";
  const revise="详情区的底色再淡一点。";
  const revised="详情区底色已调浅，保留三栏和滚轮浏览。";
  const follow={action:"append",job:1,changesAllowed:true};
  const approved={action:"approve",round:1,changesAllowed:true};
  const decisions:string[]=[];
  let checkout="",toolReport="";
  const studio=await launchStudio({taskSidebar:false,mockScript:req=>{
    const text=req.lastUserText;
    const json=(value:unknown)=>({kind:"text" as const,text:JSON.stringify(value)});
    if (text.startsWith("{")) {
      const m=JSON.parse(text);
      if (m.单聊意图 || m.意图判断) {
        const input=m.本人??m.议题;
        decisions.push(input);
        if (input===feedback) return json({action:"chat"});
        if (input===go && m.上下文.at(-1)?.回复===proposal) return json(room==="group"?approved:{...approved,kind:"execute"});
        if (input===status && m.近期交办?.length===1) return json({action:"progress",job:1});
        if (input===extra) return json({action:"clarify",question:clarify});
        if (input===answer && m.轮次记录.at(-1)?.状态==="待澄清") return json({...follow,round:m.轮次记录.length});
        if (input===revise && m.近期交办?.length===1) return json(follow);
        return json({action:"clarify",question:"没找到这项工作"});
      }
      if (m.单聊交办核对 || m.交办核对) return json(m.上下文[0]===feedback && !text.includes(proposal)
        ? {...approved,kind:room==="group"?"lead":"execute",evidence:"按这版做",...(m.交办核对?{member:1}:{})} : {action:"hold"});
      if (m.追加核对) return json(m.本人===answer ? {...follow,round:m.轮次记录.length,originalEvidence:extra,evidence:answer} : {...follow,evidence:m.本人});
    }
    if (text.includes(extra) || text.includes(revise)) {
      const changing=text.includes(revise);
      const content="gallery: three columns, mouse wheel"+(changing?", light background":"");
      if (room==="personal" && !req.afterToolOutput && checkout) {
        const check="if ((Get-Location).Path -ne '"+checkout.replaceAll("'","''")+"') { throw 'Wrong fixture' }";
        return defaultScript({...req,lastUserText:"[[shell: "+check+"; Set-Content -LiteralPath sample.txt -Value '"+content+"' -Encoding ascii; Get-Content -LiteralPath sample.txt]]"});
      }
      if (room==="personal" && req.toolOutputsSinceUser===1) {
        toolReport=req.lastTool?.output??"";
        if (!toolReport.includes(content) || readFileSync(join(checkout,"sample.txt"),"utf8").trim()!==content)
          return {kind:"text",text:"示例文件变更未核实。"};
      }
      if (!req.afterToolOutput || room==="personal" && req.toolOutputsSinceUser===1) {
        const proof={summary:changing?revised:result,verification:room==="personal"?"已从示例文件读回 "+content:"已按本次讨论和追加要求核对示例方案。",
          acceptanceChecks:[{criterion:changing?"调浅底色并保留布局":"布局和滚轮",status:"verified",detail:"示例检查通过"}]};
        return defaultScript({...req,afterToolOutput:false,lastTool:null,lastUserText:"[[mcp: task_submit_result "+JSON.stringify(proof)+"]]"});
      }
      return {kind:"text",text:"已提交本轮结果。"};
    }
    return {kind:"text",text:text.includes(feedback) && !text.includes(go) ? proposal : "已收到卡册要求。"};
  }});
  const {page,app,api}=studio;
  try {
    const w=await project(studio,"GalleryFixture");
    const worker=await api<StudioBot>("POST","/api/bots",{name:"小禾",purpose:"实现游戏界面",executionMode:room==="personal"?"full":"standard",profileId:"codex-mock",memory:"",enabled:true,workspaceId:w.id});
    const group=room==="group" ? await api<BotGroup>("POST","/api/bot-groups",{name:"界面开发团队",ownerId:worker.id,memberIds:[worker.id],policy:{mode:"direct",workspaceId:w.id}}) : undefined;
    const home=!group && await api<Session>("POST","/api/bots/"+worker.id+"/home",{});
    const open=()=>page.getByTestId(group?"bot-groups-nav":"bots-nav").getByRole("button",{name:group?.name??worker.name,exact:true}).click();
    const cards=async()=>group ? (await api<GroupWorkBoard>("GET","/api/bot-groups/"+group.id+"/work")).cards :
      (await api<BotWorkBoard>("GET","/api/bots/"+worker.id+"/work")).cards.filter(c=>home && c.sourceSessionId===home.id);
    await open();
    const input=page.getByRole("textbox",{name:group?"团队消息":"输入消息",exact:true});
    const send=async(text:string)=>{
      await input.fill(text);
      await input.press("Enter");
    };
    await send(feedback);
    await expect(page.getByText(proposal,{exact:true}).first()).toBeVisible({timeout:15000});
    expect(await cards()).toHaveLength(0);
    if (home) await expect.poll(async()=>(await snapshot(studio)).sessions.find(s=>s.id===home.id)?.status).toBe("idle");
    await send(go);
    if (!group) {
      const confirm=page.getByRole("dialog",{name:"确认创建任务？"});
      await expect(confirm).toContainText(proposal,{timeout:15000});
      await expect(confirm).toContainText(go);
      await screenshot(app,"studio","tmp-chat-first-permission",page);
      await confirm.getByRole("button",{name:"创建并开始"}).click();
    }
    await expect.poll(async()=>(await cards()).length,{timeout:20000}).toBe(1);
    const taskId=(await cards())[0]!.taskId;
    const session=await firstSession(studio,taskId);
    if (!group) {
      expect(session.cwd).toBeTruthy();
      expect(session.cwd).not.toBe(w.path);
      checkout=session.cwd!;
    }
    const workerItems=()=>items(studio,session.id);
    await expect.poll(async()=>(await workerItems()).some(i=>i.type==="turn" && i.state==="completed"),{timeout:15000}).toBe(true);
    const first=(await workerItems()).find(i=>i.type==="user");
    for (const text of [feedback,proposal,go]) expect(first?.text).toContain(text);
    await send(status);
    const progress=group ? page.getByTestId("bot-group-post").filter({hasText:status}) : page.getByTestId("bot-conversation-reply").filter({hasText:status});
    await expect(progress).toContainText(group?"任务进展":feedback,{timeout:15000});
    expect((await workerItems()).filter(i=>i.type==="user")).toHaveLength(1);
    await send(extra);
    await expect(page.getByText(clarify,{exact:true}).first()).toBeVisible({timeout:15000});
    expect((await workerItems()).filter(i=>i.type==="user")).toHaveLength(1);
    await send(answer);
    await expect.poll(async()=>(await workerItems()).filter(i=>i.type==="user" && i.text===extra+"\n\n"+answer).length,{timeout:15000}).toBe(1);
    if (!group) await expect.poll(()=>toolReport,{timeout:15000}).toContain("mouse wheel");
    const delivery=page.getByTestId("delivery-chat-card").filter({hasText:result});
    await expect(delivery).toBeVisible({timeout:30000});
    if (!group) {
      expect(session.cwd).not.toBe(w.path);
      expect(readFileSync(join(session.cwd!,"sample.txt"),"utf8")).toContain("mouse wheel");
      expect(readFileSync(join(w.path,"sample.txt"),"utf8")).toContain("lark");
    }
    await expect(page.locator(".toast")).toHaveCount(0,{timeout:10000});
    await screenshot(app,"studio","tmp-chat-to-delivery-"+room,page);
    await page.getByTestId("scope-all").click();
    await expect(delivery).toHaveCount(0);
    await open();
    await expect(delivery).toBeVisible();
    expect((await cards()).map(c=>c.taskId)).toEqual([taskId]);
    await send(revise);
    const change=page.getByTestId("chat-return");
    await expect(change.getByTestId("root-delivery-quick-confirm")).toBeEnabled({timeout:15000});
    await expect(change.getByTestId("root-delivery-quick-confirm")).toBeInViewport();
    expect((await workflow(studio,taskId)).results.at(-1)?.state).toBe("submitted");
    await screenshot(app,"studio","tmp-chat-revision-"+room,page);
    await change.getByRole("button",{name:"编辑修改意见"}).click();
    await expect(change.locator("textarea")).toHaveValue(revise);
    await change.getByTestId("root-delivery-quick-confirm").click();
    await expect.poll(async()=>(await workflow(studio,taskId)).results[0]?.state,{timeout:20000}).toBe("returned");
    await expect.poll(async()=>(await workerItems()).some(i=>i.type==="user" && i.text.includes(revise)),{timeout:20000}).toBe(true);
    await expect(change).toHaveCount(0);
    const next=page.getByTestId("delivery-chat-card").filter({hasText:revised});
    await expect(next).toContainText("第 2 版",{timeout:25000});
    await expect.poll(async()=>(await snapshot(studio)).sessions.find(s=>s.id===session.id)?.status).toBe("idle");
    await next.getByRole("button",{name:/查看交付/}).click();
    const dialog=page.getByTestId("root-delivery-review-dialog");
    if (group) await dialog.getByTestId("root-delivery-modal-accept").click();
    else {
      expect(readFileSync(join(w.path,"sample.txt"),"utf8")).toContain("lark");
      expect(readFileSync(join(checkout,"sample.txt"),"utf8")).toContain("light background");
      await dialog.getByRole("button",{name:"采用",exact:true}).click();
    }
    await expect(dialog).toHaveCount(0,{timeout:20000});
    await expect.poll(async()=>(await workflow(studio,taskId)).results.map(r=>r.state)).toEqual(["returned","accepted"]);
    if (group) await expect(page.getByTestId("bot-group-post").filter({hasText:revise})).toContainText("第 1 版已退回原负责人修改");
    if (!group) expect(readFileSync(join(w.path,"sample.txt"),"utf8")).toContain("mouse wheel, light background");
    await expect(page.locator(".toast")).toHaveCount(0,{timeout:10000});
    await screenshot(app,"studio","tmp-chat-accepted-"+room,page);
    expect(decisions).toEqual([feedback,go,status,extra,answer,revise]);
    expect((await cards()).map(c=>c.taskId)).toEqual([taskId]);
  } finally { await studio.close(); }
});
