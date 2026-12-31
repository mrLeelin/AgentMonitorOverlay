import { expect, test } from "@playwright/test";
import type { BotLeadOperationReceipt, DecisionRequest, StudioBot, Topic } from "@amo-studio/protocol";
import { project, workbench } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("老板办公室随本人决定更新来访者，入座查看和重新进入不改变工作", async () => {
  test.setTimeout(150_000);
  const studio=await launchStudio();
  const {app,page,api}=studio;
  try {
    await page.clock.setFixedTime(new Date(2026,11,31,10));
    await app.evaluate(({BrowserWindow},url)=>BrowserWindow.getAllWindows().find(w=>w.webContents.getURL()===url)!.setSize(1440,900),page.url());
    const ws=await project(studio,"office");
    const topic=await api<Topic>("POST","/api/topics",{title:"设计评审",workspaceIds:[ws.id]});
    const create=(name:string,avatar:string,purpose:string)=>api<StudioBot>("POST","/api/bots",{
      name,avatar:"mascot:"+avatar,purpose,memory:"",profileId:"codex-mock",workspaceId:ws.id,enabled:true
    });
    const a=await create("小麦","A1","确定大厅配色");
    const b=await create("晴天","F1","确认窗外景色");
    const request=(bot:StudioBot,question:string)=>api<BotLeadOperationReceipt>("POST","/api/bot-leads/appointments",{
      operationId:"office-"+bot.id,source:{kind:"manual"},intent:"create",workspaceId:ws.id,
      title:bot.purpose,topic:{topicId:topic.id},botId:bot.id,firstMessage:'[[mcp: decision_request '+JSON.stringify({question})+']]'
    });
    await api("PUT","/api/internal-plugins/robot-office",{action:"enable"});
    await workbench(page);
    const enter=page.getByRole("button",{name:"打开 3D 办公室",exact:true});
    const office=page.getByTestId("robot-office");
    const button=(name:string)=>office.getByRole("button",{name,exact:true});
    const capture=(name:string)=>screenshot(app,"studio/office-boss",name,page);
    await enter.click();
    await expect(button("进入 公共办公区")).toBeVisible({timeout:15000});
    const room=office.locator("[data-boss]");
    const world=office.locator("canvas.world");
    const arrivals=office.locator('[data-place="boss"]');
    const read=async (expected:StudioBot[])=>{
      await expect(office.locator("[data-resident]")).toHaveCount(2);
      await expect(button("团队与工位").locator("b")).toHaveText("2");
      await expect(room.locator("b")).toHaveCount(expected.length?1:0);
      if(expected.length)await expect(room.locator("b")).toHaveText(String(expected.length));
      await expect(arrivals).toHaveCount(expected.length,{timeout:20000});
      for(const bot of expected){
        const tag=arrivals.filter({hasText:bot.name});
        await expect(tag.locator("strong")).toHaveText(bot.name);
        await expect(tag.locator("small")).toHaveText("需要你");
        await expect(tag.locator("img")).toHaveAttribute("src",new RegExp("/"+bot.avatar!.split(":")[1]+"[-.]"));
        await expect.poll(()=>tag.locator("img").evaluate(el=>(el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      }
    };
    await read([]);
    await capture("overview");
    await room.click();
    await page.waitForTimeout(1300);
    await expect(world).toHaveAttribute("data-owner","reading");
    await capture("room");
    await expect(world).toHaveAttribute("data-owner","coffee",{timeout:20000});
    await capture("coffee");
    await expect(world).toHaveAttribute("data-owner","stretch",{timeout:25000});
    await capture("stretch");
    const first=await request(a,"大厅用暖色吗？");
    await expect(button("需要你 1")).toBeVisible({timeout:25000});
    await read([a]);
    await expect(world).toHaveAttribute("data-owner","listening");
    await page.waitForTimeout(900);
    await capture("greeting");
    await button("入座").click();
    await expect(button("离座")).toBeVisible();
    await expect(world).toHaveAttribute("data-owner","seated");
    await page.waitForTimeout(600);
    await capture("one");
    const second=await request(b,"窗外可以种树吗？");
    await expect(button("需要你 2")).toBeVisible({timeout:25000});
    await read([a,b]);
    await page.waitForTimeout(600);
    await capture("two");
    await button("查看工位 小麦").click();
    await expect(office.locator(".ro-panel h2")).toContainText(a.name);
    await expect(office.locator(".ro-card")).toContainText(a.purpose);
    await expect(office.locator(".ro-card")).toContainText("大厅用暖色吗？");
    await expect(button("打开原任务")).toBeVisible();
    await capture("detail");
    await page.keyboard.press("Escape");
    await expect(button("离座")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(button("入座")).toBeVisible();
    await expect(world).toHaveAttribute("data-owner","listening");
    await page.waitForTimeout(1200);
    await capture("listening");
    await button("夜间灯光").click();
    await page.waitForTimeout(1100);
    await capture("evening");
    const decisions=await api<DecisionRequest[]>("GET","/api/decisions");
    const answer=async (taskId:string)=>{
      const id=decisions.find(d=>d.taskId===taskId)!.id;
      await api("POST","/api/decisions/"+id+"/answer",{answer:"可以。"});
    };
    await answer(first.taskId);
    await read([b]);
    await expect(office.locator('[aria-label="查看工位 小麦"]')).toHaveAttribute("data-place","desk",{timeout:18000});
    await button("返回团队总览").click();
    await enter.click();
    await expect(room).toBeVisible();
    await room.click();
    await read([b]);
    await expect(world).toHaveAttribute("data-owner","listening");
    await page.waitForTimeout(800);
    await capture("single-visitor");
    await button("入座").click();
    await expect(world).toHaveAttribute("data-owner","seated");
    await page.waitForTimeout(600);
    await capture("reopened");
    await button("查看工位 晴天").click();
    await expect(office.locator(".ro-panel h2")).toContainText(b.name);
    await expect(office.locator(".ro-card")).toContainText(b.purpose);
    await expect(office.locator(".ro-card")).toContainText("窗外可以种树吗？");
    await page.keyboard.press("Escape");
    await answer(second.taskId);
    await read([]);
    await expect(office.locator('[aria-label="查看工位 晴天"]')).toHaveAttribute("data-place","desk",{timeout:18000});
    // The first visitor may already be taking a break after the answer.
    await button("回工位").click();
    await expect(office.locator('[data-place="desk"]')).toHaveCount(2,{timeout:18000});
    await expect(button("需要你 1")).toHaveCount(0);
    await button("离座").click();
    await expect(world).toHaveAttribute("data-owner","reading");
    await page.emulateMedia({reducedMotion:"reduce"});
    await button("入座").click();
    await expect(world).toHaveAttribute("data-owner","seated");
    await page.keyboard.press("Escape");
    await expect(world).toHaveAttribute("data-owner","reading");
    await page.waitForTimeout(300);
    await capture("returned");
    await page.keyboard.press("Escape");
    await expect(room).toBeVisible();
  } finally { await studio.close(); }
});
