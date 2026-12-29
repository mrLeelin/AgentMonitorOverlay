import { test, expect } from "@playwright/test";
import type { Session, Task, Topic, StudioBot, BotRequest } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";
import { project, snapshot } from "../support/bot-lead-local.js";

test("普通任务纯文本不转交，切换后恢复草稿绑定，机器人主聊天与新聊天可核对收件人",async()=>{
  const studio=await launchStudio();
  const {page,app}=studio;
  try {
    const ws=await project(studio,"MentionDemo");
    const topic=await studio.api<Topic>("POST","/api/topics",{title:"收件人测试",workspaceIds:[ws.id]});
    const bots:StudioBot[]=[];
    for(const name of ["修复员","发布员"]) bots.push(await studio.api<StudioBot>("POST","/api/bots",{
      name,purpose:"收件人测试",memory:"",profileId:"codex-mock",workspaceId:ws.id,enabled:true
    }));
    const {task,session}=await studio.api<{task:Task;session:Session}>("POST","/api/tasks",{
      title:"收件人核对",workspaceId:ws.id,topicId:topic.id,firstSession:{profileId:"codex-mock",text:"核对状态"}
    });
    const idle=async()=>expect.poll(async()=>(await snapshot(studio)).sessions.find(s=>s.id===session.id)?.status,{timeout:15000}).toBe("idle");
    const open=async()=>{
      await page.getByTestId("scope-topic-"+topic.title).click();
      await page.getByTestId("task-card").filter({hasText:task.title}).click();
    };
    const home=()=>page.getByTestId("bots-nav").getByRole("button",{name:"发布员",exact:true}).click();
    const requests=()=>studio.api<BotRequest[]>("GET","/api/bot-requests");
    await idle();await open();
    const input=page.getByRole("textbox",{name:"输入消息"});
    await input.fill("@修复员 这是引用");
    await page.getByText("仅发送文字",{exact:true}).click();
    await expect(input).toBeEmpty();
    await idle();
    expect(await requests()).toHaveLength(0);
    await input.fill("@修复员 核对任务");
    const bind=page.getByRole("button",{name:"选择收件人 · 修复员"});
    await bind.click();
    await expect(input.locator(".bot-mention-chip")).toHaveCount(1);
    await home();
    await expect(page.getByRole("region",{name:"主聊天工作入口"})).toBeVisible();
    await expect(input).toBeEmpty();
    await input.fill("@修复员 核对主聊天");
    await expect(bind).toBeVisible();
    await bind.click();
    await expect(input.locator(".bot-mention-chip")).toHaveCount(1);
    await screenshot(app,"studio","release-home",page);
    await page.getByTestId("bot-tab-chats").click();
    await page.getByRole("button",{name:"新建临时聊天",exact:true}).click();
    const chat=page.getByRole("textbox",{name:"聊天消息",exact:true});
    await chat.fill("@修复员 核对新聊天");
    await expect(bind).toBeVisible();
    await open();
    await expect(input.locator(".bot-mention-chip")).toHaveText("修复员");
    await expect(input).toContainText("核对任务");
    expect(await requests()).toHaveLength(0);
  } finally { await studio.close(); }
});
