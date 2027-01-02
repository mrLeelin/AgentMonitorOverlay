import { test, expect } from "@playwright/test";
import { defaultScript, type MockScript } from "@amo-studio/testkit";
import type { Session, Task, Topic, StudioBot, StudioSettings, BotRequest, ReleaseProgress, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";
import { acceptMockResult, createBot, firstSession, items, project, resultIn, snapshot, submitMessage } from "../support/bot-lead-local.js";

test("新建任务保留整条多人消息，失败后在原会话用相同收件人和编号重试",async()=>{
  const studio=await launchStudio({taskSidebar:false});
  const {page}=studio;
  try {
    const ws=await project(studio,"RelayDraft");
    for (const name of ["小松","小竹"]) await createBot(studio,ws,name);
    await page.getByTestId("scope-ws-"+ws.name).click();
    await page.getByRole("button",{name:"+ 新任务"}).click();
    const first=page.getByLabel("第一句话");
    const recipient=(name:string)=>page.getByTestId("bots-nav").getByRole("button",{name,exact:true});
    await recipient("小松").dragTo(first);
    await page.keyboard.insertText("负责检查，然后 ");
    await recipient("小竹").dragTo(first);
    await page.keyboard.insertText("复核这个分工是否合理？");
    await expect(first.locator(".bot-mention-chip")).toHaveCount(2);
    await expect(page.getByText(/发送后自动安排接力/)).toHaveCount(0);
    await screenshot(studio.app,"studio","collaboration-newtask-recipients",page);
    await page.route("**/api/bot-mentions",route=>route.fulfill({status:409,json:{error:{code:"conflict",message:"模拟未送达"}}}),{times:1});
    const firstSend=page.waitForRequest("**/api/bot-mentions");
    await page.getByTestId("draft-start").click();
    const payload=(await firstSend).postDataJSON();
    expect(payload.recipients).toHaveLength(2);
    expect(payload.text).toMatch(/@小松\s*负责检查，然后\s*@小竹\s*复核这个分工是否合理？/);
    const input=page.getByRole("textbox",{name:"输入消息"});
    await expect(input.locator(".bot-mention-chip")).toHaveCount(2);
    await expect(input).toContainText("复核这个分工是否合理？");
    const nextSend=page.waitForRequest("**/api/bot-mentions");
    await input.press("Enter");
    expect((await nextSend).postDataJSON()).toEqual(payload);
    await expect(input).toHaveText("");
    expect(await studio.api("GET","/api/bot-requests")).toEqual([]);
  } finally {await studio.close();}
});

test("派单失败后经再来一次、进度提问和继续，重新派单只接续原修复及只读验证",async()=>{
  test.setTimeout(120000);
  const goal="那你安排机器人修复一下，提交推送后继续发版。";
  const diagnosis="Studio 实际构建在源码解压阶段失败。Windows tar.exe 报 Invalid empty pathname。";
  const jobs=[
    {bot:"公司Codex",write:true,contract:"archive-repair",instruction:"修复共享树中 studio/scripts/github-release.mjs 的 Git 归档中文路径解压失败问题，并在 studio/scripts/github-release.test.mjs 添加回归测试。保留已有测试、签名和校验。"},
    {bot:"公司Claude",write:false,instruction:"独立只读验证中文文件名解压修复，核对 Git 归档中文路径及内容、原有校验、回归测试和变更边界。"}
  ];
  const mockScript:MockScript=req=>{
    if (req.lastUserText.startsWith("{")) {
      const input=JSON.parse(req.lastUserText);
      if (input.接力授权) return {kind:"text",text:JSON.stringify(input.本人==="重新派单" ?
        {permit:true,evidence:input.本人,retry:3,followUp:"请只补充允许提交的文件范围、发布版本及说明。"} :
        {permit:false,reason:"未明确授权提交和推送范围"})};
    }
    if (req.afterToolOutput && req.lastTool?.name.includes("bot_collaborate")) {
      return {kind:"text",text:req.lastTool.output.includes("本轮结束后自动派卡")?"修复和独立验证已排队，本轮结束后自动派卡。未安排提交、推送或发布。":"本次派单失败，未创建新任务。"};
    }
    if (req.afterToolOutput || req.lastUserText.includes("原任务 ")) return defaultScript(req);
    const text=req.lastUserText.trim();
    if (text.endsWith("核对原始解压故障")) return {kind:"text",text:diagnosis};
    if (text.endsWith("还不行吗？")) return {kind:"text",text:"当前还没有派卡。"};
    // Reproduce failed calls through the actual tool. Only the final attempt uses ordinary repair jobs.
    if ([goal,"再来一次","继续","重新派单"].some(s=>text.endsWith(s))) {
      const args=text.endsWith("重新派单")?{jobs}:{fix:"公司Codex",git:"公司Claude",push:true,paths:["studio/scripts/github-release.mjs"]};
      return defaultScript({...req,lastUserText:"[[mcp: bot_collaborate "+JSON.stringify(args)+"]]"});
    }
    return defaultScript(req);
  };
  let studio=await launchStudio({mockScript});
  try {
    const open=async(name:string,title:string)=>{
      await studio.page.evaluate(()=>{
        localStorage.setItem("amo.notifyInApp","0");
        localStorage.setItem("amo.notifySound","0");
        window.dispatchEvent(new Event("amo:notifyPrefs"));
      });
      await studio.page.getByTestId("scope-ws-"+name).click();
      await studio.page.locator(`[data-testid="task-card"][data-task-id="${task.id}"]`).filter({hasText:title}).click();
    };
    const ws=await studio.api<Workspace>("POST","/api/workspaces",{path:studio.workspace("RetryDemo")});
    // This case checks a workspace-write repair. Pin the simulated owners' policy before creating them.
    const expected=(await studio.api<StudioSettings>("GET","/api/settings")).executionPolicy!;
    await studio.api("PUT","/api/execution-policy",{expected,value:{ownerBased:true,defaultMode:"standard",projects:[]}});
    const fix=await createBot(studio,ws,"公司Codex"), verify=await createBot(studio,ws,"公司Claude","claude-mock");
    const holder=await createBot(studio,ws,"发版机器人");
    const {task,session}=await studio.api<{task:Task;session:Session}>("POST","/api/tasks",{
      title:"原对话重试派单",workspaceId:ws.id,executorBotId:holder.id,firstSession:{profileId:"codex-mock",text:"核对原始解压故障"}
    });
    const status=()=>studio.api<ReleaseProgress|null>("POST","/api/sessions/"+session.id+"/release-plan",{action:"status"});
    const idle=async(id:string)=>expect.poll(async()=>(await snapshot(studio)).sessions.find(s=>s.id===id)?.status,{timeout:20000}).toBe("idle");
    await expect.poll(async()=>(await items(studio,session.id)).some(i=>i.type==="agent" && i.markdown===diagnosis && !i.streaming),{timeout:20000}).toBe(true);
    await idle(session.id);
    await open(ws.name,task.title);
    const send=async(text:string)=>{
      const input=studio.page.getByRole("textbox",{name:"输入消息"});
      await input.fill(text);
      await input.press("Enter");
      await expect.poll(async()=>{
        const log=await items(studio,session.id);
        const message=log.findLast(i=>i.type==="user" && i.text===text);
        return message && log.some(i=>i.seq>message.seq && i.type==="agent" && !i.streaming);
      },{timeout:20000}).toBe(true);
      await idle(session.id);
    };
    for (const text of [goal,"再来一次","还不行吗？","继续"]) {
      await send(text);
      expect(await status()).toBeNull();
    }
    const attempts=async()=>(await items(studio,session.id)).flatMap(i=>i.type==="tool" && i.name==="amo.bot_collaborate"?[i]:[]);
    expect((await attempts()).map(i=>i.status)).toEqual(["failed","failed","failed"]);
    // Recovery must work from the transcript after replacing the Host, without a cached proposal.
    const root=studio.root;
    await studio.close({keepData:true});
    studio=await launchStudio({root,mockScript});
    const {page,app}=studio;
    await open(ws.name,task.title);
    await send("重新派单");
    const calls=await attempts();
    expect(calls.map(i=>i.status),calls.at(-1)?.detail).toEqual(["failed","failed","failed","completed"]);
    const last=calls.at(-1)!;
    expect(last.detail).toContain("本轮结束后自动派卡");
    await expect.poll(async()=>(await status())?.stages.length,{timeout:20000}).toBe(2);
    const run=(await status())!;
    expect(run.request).toMatchObject({request:goal,commit:false,push:false,releases:[],jobs:[{botId:fix.id,write:true},{botId:verify.id,write:false}]});
    const [repair,review]=run.stages.map(s=>s.taskId) as [string,string];
    const manager=await firstSession(studio,run.managerId!);
    const first=await firstSession(studio,repair);
    expect(first.options.permission).toBe("workspace-write");
    const state=await snapshot(studio);
    expect(state.tasks.filter(t=>t.managerTaskId===run.managerId)).toHaveLength(2);
    expect(state.sessions.some(s=>s.taskId===review)).toBe(false);
    expect(state.tasks.find(t=>t.id===repair)?.originBrief).toMatchObject({goal,summary:diagnosis});
    const card=page.getByRole("region",{name:"协作进度"});
    await expect(card).toContainText("等待上一步验收",{timeout:15000});
    await expect(page.locator(".thread-inner").getByRole("region",{name:"协作进度"})).toHaveCount(1);
    await expect(card.locator(".collaboration-trigger")).toHaveAttribute("aria-expanded","true");
    await expect(card.locator(".collaboration-step").first()).toContainText("公司Codex");
    expect(await card.evaluate(node=>node.previousElementSibling?.querySelector("[data-item-id]")?.getAttribute("data-item-id"))).toBe(run.messageId);
    expect((await items(studio,session.id)).find(i=>i.id===run.messageId)).toMatchObject({type:"user",text:"重新派单"});
    const instructions=card.locator(".collaboration-work > span");
    await expect(instructions).toHaveText(jobs.map(job=>job.instruction));
    await expect(card.locator(".collaboration-access")).toHaveText(["可写项目","只读"]);
    await expect(instructions.first()).toHaveCSS("text-overflow","ellipsis");
    await card.getByRole("button",{name:"展开指令"}).click();
    await expect(instructions.first()).toHaveCSS("white-space","pre-wrap");
    expect(await instructions.evaluateAll(rows=>rows.every(row=>row.scrollWidth<=row.clientWidth+1))).toBe(true);
    await card.getByRole("button",{name:"收起指令"}).click();
    await expect(instructions.first()).toHaveCSS("white-space","nowrap");
    await card.getByText("原要求与授权记录").click();
    await expect(card.getByText(goal,{exact:true})).toBeVisible();
    await screenshot(app,"studio","collaboration-retry-dispatched",page);
    await card.getByText("原要求与授权记录").click();
    for (const id of [repair,review]) {
      const worker=await firstSession(studio,id);
      if (id===review) expect(worker.options.permission).toBe("plan");
      await idle(worker.id);
      const checks=state.tasks.find(t=>t.id===id)?.requiredChecks ?? [];
      if (id===repair) expect(checks.some(c=>c.criterion.includes("中文路径"))).toBe(true);
      const acceptanceChecks=checks.length?checks.map(c=>({requiredId:c.id,criterion:c.criterion,status:"verified",detail:"隔离测试逐项核验"})):
        [{criterion:"独立复核",status:"verified",detail:"隔离测试已核对前置结果"}];
      await submitMessage(studio,worker.id,"[[mcp: task_submit_result "+JSON.stringify({summary:"隔离测试交付",verification:"核对接力任务验收流程",acceptanceChecks})+"]]");
      const result=await resultIn(studio,id,"submitted",20000);
      if (id===repair) expect((await snapshot(studio)).sessions.some(s=>s.taskId===review)).toBe(false);
      await idle(manager.id);
      await acceptMockResult(studio,manager.id,result.id,"已核对本次隔离验收");
      await resultIn(studio,id,"accepted",20000);
    }
    await expect(card.locator(".collaboration-count")).toHaveText("已验收 2/2",{timeout:15000});
    await expect(card.locator(".collaboration-trigger")).toHaveAttribute("aria-expanded","false");
    await expect(page.locator(".collaboration-jump")).toHaveCount(0);
    await card.getByRole("button",{name:/展开协作详情/}).click();
    await expect(card.locator(".collaboration-step")).toHaveCount(2);
    await card.getByRole("button",{name:/收起协作详情/}).click();
    expect((await status())?.stages.map(s=>s.status)).toEqual(["已验收","已验收"]);
    await screenshot(app,"studio","collaboration-retry-accepted",page);
    const notices=page.getByTestId("msg-notice");
    await expect(notices.filter({hasText:"请只补充允许提交的文件范围"})).toHaveCount(1);
    await idle(manager.id);
    await studio.api("PATCH","/api/tasks/"+run.managerId+"/workflow/delivery-mode",{mode:"strict"});
    await submitMessage(studio,manager.id,"[[mcp: task_submit_result "+JSON.stringify({
      summary:"已交付归档修复和验证记录",verification:"中文路径解压验证通过",
      acceptanceChecks:[{criterion:"检查归档",status:"verified",detail:"已复核两步交付"}]
    })+"]]");
    const final=await resultIn(studio,run.managerId!,"submitted",20000);
    await expect(notices.filter({hasText:"协作待你验收 · 已交付归档修复和验证记录"})).toHaveCount(1);
    await expect(notices.filter({hasText:"本次修复与验证已验收"})).toHaveCount(0);
    await idle(manager.id);
    await studio.close({keepData:true});
    studio=await launchStudio({root,mockScript});
    await open(ws.name,task.title);
    const reopened=studio.page.getByTestId("msg-notice");
    await expect(reopened.filter({hasText:"协作待你验收"})).toHaveCount(1);
    await studio.api("POST","/api/tasks/"+run.managerId+"/workflow/user-review",{resultId:final.id,accept:true,review:"已核对"});
    await expect(reopened.filter({hasText:"本次修复与验证已验收，后续操作未执行"})).toHaveCount(1);
    await expect(reopened.filter({hasText:"请只补充"})).toHaveCount(1);
    await screenshot(studio.app,"studio","collaboration-origin-report",studio.page);
  } finally { await studio.close(); }
});

test("原对话接力交付，手输和已绑定的指令均不并发分发",async()=>{
  let operation="";
  const studio=await launchStudio({mockScript:req=>{
    if (req.lastUserText.startsWith("{")) {
      const input=JSON.parse(req.lastUserText);
      if (input.接力授权) return {kind:"text",text:JSON.stringify({permit:true,evidence:input.本人})};
    }
    if (req.lastUserText.includes("测试长对话")) return {kind:"text",text:"这是一段用于滚动定位的回复。\n\n".repeat(60)};
    if (req.afterToolOutput && req.lastTool?.name.includes("bot_collaborate")) return {kind:"text",text:"已安排接力。"};
    if (req.lastUserText.endsWith("停止协作")) return {kind:"text",text:"收到按钮文案，保留当前工作。"};
    if (req.lastUserText.endsWith("这项工作到这里就好。")) {
      return defaultScript({...req,lastUserText:"[[mcp: bot_collaborate "+JSON.stringify({relay:{action:"stop",operation}})+"]]"});
    }
    if (req.lastUserText.includes("修复 sample.txt 并验证") && !req.lastUserText.includes("原任务 ")) {
      const plan={fix:"公司Codex",git:"Git小管理",paths:["sample.txt"]};
      return defaultScript({...req,lastUserText:"[[mcp: bot_collaborate "+JSON.stringify(plan)+"]]"});
    }
    if (req.lastUserText.includes("先排查启动问题") && !req.lastUserText.includes("原任务 ")) {
      const plan={jobs:[{bot:"公司Codex",instruction:"排查启动问题"},{bot:"Git小管理",instruction:"复核诊断结果"}]};
      return defaultScript({...req,lastUserText:`[[mcp: bot_collaborate ${JSON.stringify(plan)}]]`});
    }
    return defaultScript(req);
  }});
  const {page,app}=studio;
  try {
    const ws=await project(studio,"ReleaseDemo");
    await page.evaluate(()=>{
      localStorage.setItem("amo.notifyInApp","0");
      localStorage.setItem("amo.notifySound","0");
      window.dispatchEvent(new Event("amo:notifyPrefs"));
    });
    const topic=await studio.api<Topic>("POST","/api/topics",{title:"发布验证",workspaceIds:[ws.id]});
    const bots:StudioBot[]=[];
    for (const name of ["公司Codex","Git小管理","发版机器人"]) bots.push(await studio.api<StudioBot>("POST","/api/bots",{
      name,purpose:name+"协作测试",memory:"",profileId:"codex-mock",workspaceId:ws.id,enabled:true
    }));
    const {task,session}=await studio.api<{task:Task;session:Session}>("POST","/api/tasks",{
      title:"恢复发布",workspaceId:ws.id,topicId:topic.id,executorBotId:bots[2]!.id,firstSession:{profileId:"codex-mock",text:"核对发布状态"}
    });
    await expect.poll(async()=>(await snapshot(studio)).sessions.find(s=>s.id===session.id)?.status,{timeout:15000}).toBe("idle");
    await page.getByTestId("scope-topic-"+topic.title).click();
    await page.getByTestId("task-card").filter({hasText:task.title}).click();
    const input=page.getByRole("textbox",{name:"输入消息"});
    await expect(page.getByRole("button",{name:"安排协作",exact:true})).toHaveCount(0);
    await input.fill("请安排 @公司Codex 先排查启动问题，然后 @Git小管理 复核诊断结果");
    await expect(page.getByText(/发送后自动安排接力/)).toHaveCount(0);
    await input.press("Enter");
    const cards=page.locator(".thread-inner").getByRole("region",{name:"协作进度"});
    const card=cards.last();
    await expect(page.getByText("已安排接力。",{exact:true})).toBeVisible({timeout:20000});
    await expect(page.getByRole("button",{name:/bot_collaborate.*失败/})).toHaveCount(0);
    await expect(card.getByText("确认协作")).toHaveCount(0);
    await expect(card.getByRole("button",{name:"打开画布"})).toBeVisible({timeout:15000});
    await expect(card.getByRole("button",{name:"查看主控"})).toBeVisible({timeout:15000});
    await expect(card.getByRole("button",{name:"原任务"})).toHaveCount(0);
    await expect(card).toContainText("等待上一步验收");
    await expect(card.locator(".collaboration-step")).toHaveCount(2);
    await expect(card.locator("[aria-current=step]")).toContainText("公司Codex");
    await expect(card.locator(".collaboration-count")).toHaveText("已验收 0/2");
    await expect(card.locator(".collaboration-step").last()).toHaveAttribute("data-tone","waiting");
    await screenshot(app,"studio","chat-collaboration-progress",page);
    await expect(page.locator(".collaboration-jump")).toHaveCount(0);
    const run=await studio.api<ReleaseProgress>("POST","/api/sessions/"+session.id+"/release-plan",{action:"status"});
    const manager=await firstSession(studio,run.managerId!);
    await expect.poll(async()=>(await snapshot(studio)).sessions.find(s=>s.id===manager.id)?.status).toBe("idle");
    await submitMessage(studio,manager.id,'[[mcp: decision_request {"question":"优先复核哪一项？","options":["启动日志","环境配置"]}]]');
    const decision=page.locator(".thread-inner").getByTestId("decision-card");
    await expect(decision).toContainText("优先复核哪一项？",{timeout:15000});
    await screenshot(app,"studio","chat-collaboration-decision",page);
    await decision.getByRole("button",{name:"启动日志"}).click();
    await expect(decision).toHaveCount(0);
    await expect.poll(async()=>(await items(studio,manager.id)).some(i=>i.type==="user" && i.text.includes("我的决定：启动日志")),{timeout:15000}).toBe(true);
    await input.fill("测试长对话");
    await input.press("Enter");
    await expect(page.locator(".thread-inner")).toContainText("这是一段用于滚动定位的回复。");
    const jump=page.getByRole("button",{name:/定位协作/});
    await expect(jump).toBeVisible({timeout:15000});
    await screenshot(app,"studio","chat-collaboration-jump",page);
    await jump.click();
    await expect(card).toBeInViewport();
    await expect(jump).toHaveCount(0);
    const openOrigin=async()=>{
      await page.getByTestId("scope-ws-"+ws.name).click();
      await page.locator(`[data-testid="task-card"][data-task-id="${task.id}"]`).click();
      await expect(card).toBeVisible({timeout:15000});
    };
    // Derived lead and step cards belong to the normal lead/canvas flow and do not show the origin bar.
    await card.getByRole("button",{name:"查看主控"}).click();
    await expect(page.getByRole("textbox",{name:"输入消息"})).toBeVisible({timeout:15000});
    await expect(page.getByRole("region",{name:"协作进度"})).toHaveCount(0);
    await screenshot(app,"studio","chat-collaboration-lead-clean",page);
    await openOrigin();
    await card.locator(".collaboration-step").first().locator("button.collaboration-badge").click();
    await expect(page.getByRole("textbox",{name:"输入消息"})).toBeVisible({timeout:15000});
    await expect(page.getByRole("region",{name:"协作进度"})).toHaveCount(0);
    await screenshot(app,"studio","chat-collaboration-step-clean",page);
    await openOrigin();
    await card.getByRole("button",{name:"打开画布"}).click();
    await expect(page.getByTestId("canvas-viewport")).toBeVisible({timeout:15000});
    await openOrigin();
    await card.getByText("停止后续工作").click();
    await card.getByRole("button",{name:"确认停止"}).click();
    await expect(card).toContainText("后续工作已停止");
    await expect(card).toHaveAttribute("data-tone","stopped");
    await screenshot(app,"studio","chat-collaboration-stopped",page);
    await input.fill("@公司Codex @Git小管理 你们各自负责什么");
    await expect(page.getByText(/尚未收到请求/)).toBeVisible();
    await page.getByRole("button",{name:"选择收件人 · 公司Codex"}).click();
    await page.getByRole("button",{name:"选择收件人 · Git小管理"}).click();
    await expect(input.locator(".bot-mention-chip")).toHaveCount(2);
    await input.fill("@公司Codex 修复 sample.txt 并验证，然后 @Git小管理 提交");
    // Replacing the whole message deliberately discards the old recipients. Pick the actual
    // recipients on this version before asserting that the collaboration is bound to them.
    await expect(input.locator(".bot-mention-chip")).toHaveCount(0);
    await page.getByRole("button",{name:"选择收件人 · 公司Codex"}).click();
    await page.getByRole("button",{name:"选择收件人 · Git小管理"}).click();
    await expect(input.locator(".bot-mention-chip")).toHaveCount(2);
    await expect(page.getByText(/发送后按顺序派卡/)).toHaveCount(0);
    await input.press("Enter");
    await expect(card).toContainText("仅本地提交",{timeout:15000});
    await expect(card).toContainText("等待修复验收");
    await expect(card.getByText("确认协作",{exact:true})).toHaveCount(0);
    expect(await studio.api<BotRequest[]>("GET","/api/bot-requests")).toHaveLength(0);
    await expect(cards).toHaveCount(2);
    await expect(page.locator(".msg-user-row").last()).toContainText("公司Codex 修复 sample.txt 并验证，然后 Git小管理 提交");
    expect((await items(studio,session.id)).some(i=>i.type==="user" && i.botLetter?.kind==="mention" &&
      i.botLetter.text==="@公司Codex 修复 sample.txt 并验证，然后 @Git小管理 提交")).toBe(true);
    await expect(cards.first()).toHaveAttribute("data-tone","stopped");
    await screenshot(app,"studio","chat-collaboration-direct",page);
    operation=(await card.getAttribute("data-operation"))!;
    await input.fill("停止协作");
    await input.press("Enter");
    await expect(page.getByText("收到按钮文案，保留当前工作。",{exact:true})).toBeVisible();
    await expect(card).not.toHaveAttribute("data-tone","stopped");
    await input.fill("这项工作到这里就好。");
    await input.press("Enter");
    await expect(card).toContainText("后续工作已停止");
    await input.fill("@公司Codex 先排查启动问题，然后 @Git小管理 复核诊断结果");
    await expect(page.getByText(/发送后按顺序派卡/)).toHaveCount(0);
    await input.press("Enter");
    await expect(card).toContainText("等待上一步验收",{timeout:15000});
    await expect(card.getByText("确认协作",{exact:true})).toHaveCount(0);
    await card.getByText("停止后续工作").click();
    await card.getByRole("button",{name:"确认停止"}).click();
    await expect(card).toContainText("后续工作已停止");
    await openOrigin();
    await expect(cards).toHaveCount(3);
    await expect(page.locator(".collaboration-jump")).toHaveCount(0);
  } finally {await studio.close();}
});

test("新任务与机器人新聊天的第一条接力指令只发到原会话",async()=>{
  let operation="";
  const stopReplies:string[]=[];
  const studio=await launchStudio({mockScript:req=>{
    if (req.lastUserText.includes("只执行本步，交付后等待主控验收。") || req.lastUserText.startsWith("本次只读接力")) return {kind:"text",text:"正在核对启动流程。".repeat(18),chunks:80,delayMs:180};
    if (req.afterToolOutput) {
      if (operation && req.lastTool) stopReplies.push(req.lastTool.output);
      return {kind:"text",text:"已核对分工。"};
    }
    if (operation && req.lastUserText.includes("取消协作")) {
      stopReplies.push("model selected stop");
      return defaultScript({...req,lastUserText:"[[mcp: bot_collaborate "+JSON.stringify({relay:{action:"stop",operation}})+"]]"});
    }
    if (!req.lastUserText.includes("先分析再复核")) return defaultScript(req);
    const jobs=[{bot:"排查员",instruction:"分析启动问题"},{bot:"复核员",instruction:"复核原因"}];
    return defaultScript({...req,lastUserText:`[[mcp: bot_collaborate ${JSON.stringify({jobs})}]]`});
  }});
  const {page}=studio;
  try {
    const ws=await project(studio,"ChatFirst");
    await page.evaluate(()=>{
      localStorage.setItem("amo.notifyInApp","0");
      localStorage.setItem("amo.notifySound","0");
      window.dispatchEvent(new Event("amo:notifyPrefs"));
    });
    for (const name of ["排查员","复核员","协调员"]) await studio.api("POST","/api/bots",{
      name,purpose:"测试对话接力",memory:"",profileId:"codex-mock",workspaceId:ws.id,enabled:true
    });
    const text="@排查员 @复核员 先分析再复核，按顺序处理启动问题";
    const card=page.getByRole("region",{name:"协作进度"});
    await page.getByTestId("scope-ws-"+ws.name).click();
    await page.getByRole("button",{name:"+ 新任务"}).click();
    await page.getByLabel("第一句话").fill(text);
    await expect(page.getByText(/发送后自动安排接力/)).toHaveCount(0);
    await page.getByTestId("draft-start").click();
    await expect(card).toContainText("等待上一步验收",{timeout:15000});
    await expect(card.locator(".work-live .work-elapsed")).toBeVisible({timeout:10000});
    await expect(card.locator(".work-live .work-elapsed")).not.toHaveText("已运行 0:00");
    await screenshot(studio.app,"studio","task-collaboration-live",page);
    await expect(card.getByText("确认协作")).toHaveCount(0);
    await card.getByText("停止后续工作",{exact:true}).click();
    await card.getByRole("button",{name:"确认停止"}).click();
    await expect(card).toHaveAttribute("data-tone","stopped");
    await expect(card.locator(".work-live")).toHaveCount(0);
    await page.getByTestId("bots-nav").getByRole("button",{name:"协调员",exact:true}).click();
    // Wait for the initial home navigation to finish before selecting the separate temporary chat.
    await expect(page.getByTestId("thread-head")).toContainText("协调员");
    await page.getByTestId("bot-tab-chats").click();
    await page.getByRole("button",{name:"新建临时聊天",exact:true}).click();
    const chat=page.getByRole("textbox",{name:"聊天消息",exact:true});
    await chat.fill(text);
    await chat.press("Enter");
    await expect(card).toContainText("等待上一步验收",{timeout:15000});
    await expect(card.getByText("确认协作")).toHaveCount(0);
    await expect(card.locator(".collaboration-step")).toHaveCount(2);
    await expect(card.locator(".work-live .work-elapsed")).toBeVisible({timeout:10000});
    await screenshot(studio.app,"studio","bot-collaboration-live",page);
    operation=(await card.getAttribute("data-operation"))!;
    await page.getByRole("textbox",{name:"输入消息"}).fill("取消协作");
    await page.getByRole("textbox",{name:"输入消息"}).press("Enter");
    await expect.poll(()=>stopReplies,{timeout:12000}).toContainEqual(expect.stringContaining("已停止"));
    await expect(card).toHaveAttribute("data-tone","stopped",{timeout:10000});
    expect((await studio.api<BotRequest[]>("GET","/api/bot-requests")).some(r=>r.botName!=="协调员")).toBe(false);
  } finally { await studio.close(); }
});
