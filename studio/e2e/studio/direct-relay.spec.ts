import { expect, test } from "@playwright/test";
import { defaultScript, type MockScript } from "@amo-studio/testkit";
import { composerModel } from "../support/bot-composer.js";
import type { ReleaseProgress, Session } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";
import { createBot, items, project, snapshot } from "../support/bot-lead-local.js";

test("SuperCards read-only relay returns to the original bot, reuses cards and never creates a lead",async()=>{
  test.setTimeout(100000);
  const goal="在 SuperCards 项目中，让小策先提出三条新手引导优化方案，再由小码根据小策的方案评估实现难度，最后由小测制定对应的测试用例。只读分析，不修改文件。";
  const amendment="追加要求，三条方案都要允许跳过引导。";
  const jobs=[{bot:"小策",instruction:"提出三个引导方案"},{bot:"小码",instruction:"评估上一步的难度"},{bot:"小测",instruction:"制定对应的测试用例"}];
  const proof=["初版方案", "新版可跳过方案", "更新后难度", "跳过验证用例"];
  let operation="";
  const mockScript: MockScript=req=>{
    const text=req.lastUserText;
    const call=(name:string,args:unknown)=>defaultScript({...req,lastUserText:"[[mcp: "+name+" "+JSON.stringify(args)+"]]"});
    if (req.afterToolOutput) return {kind:"text",text:text.startsWith("请验收") ? "已核对本步的方案和证据。" : "已收到要求，按原分工顺序继续。"};
    if (text.startsWith("请验收本次只读接力交付")) {
      const id=/"resultId":"([^"]+)"/.exec(text)?.[1];
      operation=/"operation":"([^"]+)"/.exec(text)?.[1] ?? "";
      return call("bot_collaborate",{relay:{action:"accept",operation,resultId:id,review:"已核对上一步的真实记录。"}});
    }
    if (text.startsWith("本次只读接力")) {
      if (text.includes("只处理第 2 步") && !text.includes(amendment)) return {kind:"text",text:"已开始核对第一版。"};
      const summary=text.includes("只处理第 3 步") ? proof[3] : text.includes("只处理第 2 步") ? proof[2] : text.includes(amendment) ? proof[1] : proof[0];
      return call("task_submit_result",{summary,verification:"按给定材料逐项核验",acceptanceChecks:[{criterion:"核对结果",status:"verified",detail:"已确认"}]});
    }
    if (text.startsWith(amendment)) return call("bot_collaborate",{relay:{action:"amend",operation,fromStep:1}});
    if (text.includes(goal)) return call("bot_collaborate",{project:"SuperCards",jobs});
    return {kind:"text",text:"等待核对。"};
  };
  const studio=await launchStudio({mockScript:composerModel(()=>({action:"chat"}),mockScript),taskSidebar:false});
  try {
    const {page,app}=studio;
    const target=await project(studio,"SuperCards"), other=await project(studio,"Demo");
    const owner=await createBot(studio,other,"公司Codex");
    for (const job of jobs) await createBot(studio,target,job.bot);
    const home=await studio.api<Session>("POST","/api/bots/"+owner.id+"/home",{});
    const history=()=>studio.api<ReleaseProgress[]>("GET","/api/sessions/"+home.id+"/release-plans");
    await page.getByTestId("bots-nav").getByRole("button",{name:owner.name,exact:true}).click();
    const input=page.getByRole("textbox",{name:"输入消息",exact:true});
    await input.fill(goal);
    await input.press("Enter");
    const statuses=async()=> (await history())[0]?.stages.map(s=>s.status);
    await expect.poll(statuses,{timeout:26000}).toEqual(["已验收","等待继续"]);
    const first=(await history())[0]!;
    expect(first.managerId).toBeUndefined();
    await page.locator(".collaboration-card").first().scrollIntoViewIfNeeded();
    await expect(page.getByText("查看主控",{exact:true})).toHaveCount(0);
    await screenshot(app,"studio","rc-relay/initial",page);
    await input.fill(amendment);
    await input.press("Enter");
    await expect.poll(statuses,{timeout:40000}).toEqual(["已验收","已验收","已验收"]);
    const rows=await history();
    expect(rows).toHaveLength(1);
    const stages=rows[0]!.stages;
    expect(stages.slice(0,2).map(s=>s.taskId)).toEqual(first.stages.map(s=>s.taskId));
    const state=await snapshot(studio);
    expect(state.tasks.filter(t=>!t.botId)).toHaveLength(3);
    for(const step of stages){
      const t=state.tasks.find(t=>t.id===step.taskId)!;
      expect(t.workspaceId).toBe(target.id);
      expect(t.lead).toBeFalsy();
      expect(state.sessions.find(s=>s.id===step.sessionId)?.options.permission).toBe("read-only");
    }
    const last=(await items(studio,stages[2]!.sessionId!)).find(i=>i.type==="user");
    expect(last).toMatchObject({text:expect.stringContaining(proof[1]!)});
    expect(last).toMatchObject({text:expect.stringContaining(proof[2]!)});
    await expect(page.locator(".collaboration-count").first()).toContainText("3/3",{timeout:10000});
    await page.locator(".collaboration-trigger").first().click();
    await page.locator(".collaboration-card").first().scrollIntoViewIfNeeded();
    await screenshot(app,"studio","rc-relay/complete",page);
  } finally {await studio.close();}
});
