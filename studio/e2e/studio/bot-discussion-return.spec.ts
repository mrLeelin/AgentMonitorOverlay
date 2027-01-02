import { test, expect } from "@playwright/test";
import type { BotGroup, Session, Task, Topic } from "@amo-studio/protocol";
import { createBot, items, project, snapshot } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";
import { composerModel } from "../support/bot-composer.js";

test("share a single reply or a task outcome and return just the selected advice as an unsent draft", async () => {
  test.setTimeout(120000);
  const studio=await launchStudio({taskSidebar:true, mockScript:composerModel(()=>({action:"chat"}),req=>({kind:"text",text:req.lastUserText.includes("【讨论 ·") ?
    "群里意见：先试短点射，再调整持续开火反馈。" : "保留现在的散布，另测过热。"}))});
  const {page,app}=studio;
  try {
    const w=await project(studio,"护送模式");
    const author=await createBot(studio,w,"小游"), peer=await createBot(studio,w,"阿青");
    await studio.api<BotGroup>("POST","/api/bot-groups",{name:"原型讨论",memberIds:[author.id,peer.id]});
    const input=page.getByRole("textbox",{name:"输入消息",exact:true});
    const discuss=async (where:"原对话"|"原任务")=>{
      const modal=page.getByRole("dialog",{name:"发到群里讨论"});
      await modal.getByRole("checkbox",{name:"阿青"}).check();
      await modal.getByLabel("公开内容").fill("连射时的散布应该怎样表现？");
      await modal.getByRole("button",{name:"预览讨论"}).click();
      await expect(modal.locator("pre")).toContainText("连射时的散布");
      await expect(modal.locator("pre")).not.toContainText("私人备注");
      await screenshot(app,"studio","bot-discussion-out-"+where,page);
      await modal.getByRole("button",{name:"确认发到群里"}).click();
      const room=page.getByRole("region",{name:"Bot 团队"});
      await expect(room).toBeVisible();
      const back=room.getByRole("button",{name:"带回"+where});
      await expect(back).toBeVisible({timeout:25000});
      await screenshot(app,"studio","bot-discussion-back-"+where,page);
      await back.click();
      await expect(input).toContainText("群里意见");
    };
    await page.getByTestId("bots-nav").getByRole("button",{name:"小游",exact:true}).click();
    await input.fill("先聊一下机枪。私人备注");
    await page.getByRole("button",{name:"发送",exact:true}).click();
    const turn=page.getByTestId("turn").filter({hasText:"保留现在的散布"}).last();
    const more=turn.getByTestId("turn-foot").getByRole("button",{name:"更多回复操作"});
    await expect(more).toBeVisible({timeout:20000});
    await expect(turn.getByText("发到群里讨论")).toHaveCount(0);
    await input.fill("已有草稿");
    await turn.getByTestId("msg-agent").last().click({button:"right"});
    const discussItem=page.getByRole("menuitem",{name:"发到群里讨论"});
    await expect(discussItem).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(discussItem).toBeHidden();
    await more.click();
    await expect(page.getByRole("menuitem",{name:"复制回复"})).toBeVisible();
    await screenshot(app,"studio","bot-discussion-menu",page);
    await discussItem.click();
    await expect(page.getByRole("dialog",{name:"发到群里讨论"}).getByLabel("公开内容")).toHaveValue("保留现在的散布，另测过热。");
    await discuss("原对话");
    await expect(input).toContainText("已有草稿");
    const topic=await studio.api<Topic>("POST","/api/topics",{title:"手感调整"});
    const root=await studio.api<{task:Task;session:Session}>("POST","/api/tasks",{workspaceId:w.id,title:"原有控制台",topicId:topic.id,
      lead:true,leadMode:"local",leadWorktree:false,firstSession:{profileId:"codex-mock",text:"先讨论"}});
    await expect.poll(async()=>(await snapshot(studio)).sessions.find(s=>s.id===root.session.id)?.status).toBe("idle");
    await studio.api("POST","/api/outcomes/library/conclusion",{workspaceId:w.id,taskId:root.task.id,title:"散布手感",text:"保持现有散布。"});
    await page.getByTestId("scope-ws-"+w.name).click();
    await page.locator(".board-outcomes").getByRole("button",{name:"项目产出库"}).click();
    const lib=page.getByRole("dialog",{name:"项目产出库"});
    await lib.locator(".outcome-library-row").filter({hasText:"散布手感"}).click();
    await lib.getByRole("button",{name:"发到群里讨论"}).click();
    await discuss("原任务");
    expect((await items(studio,root.session.id)).filter(i=>i.type==="user" && i.text.includes("群里意见"))).toHaveLength(0);
    expect((await snapshot(studio)).tasks.filter(t=>t.lead)).toHaveLength(1);
  } finally {await studio.close();}
});
