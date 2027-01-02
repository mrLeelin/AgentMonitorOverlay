import { roomTool } from "../support/chat-tools.js";
import { expect, test } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { BotGroup, BotGroupPost, GroupWorkBoard, StudioBot } from "@amo-studio/protocol";
import { project } from "../support/bot-lead-local.js";
import { launchStudio } from "../support/studio.js";

test("automatic handoff keeps the lead inside the explicitly addressed pair",async()=>{
  const studio=await launchStudio({taskSidebar:false,mockScript:({lastUserText})=>{
    if (!lastUserText.includes('"群内工具":')) return {kind:"text",text:"仅模拟接单"};
    const m=JSON.parse(lastUserText);
    const member=m.可用团队.find((b:{点名:boolean;姓名:string})=>b.点名 && b.姓名==="甲方").编号;
    return roomTool(m,{action:"assign",kind:"lead",member,changesAllowed:true,evidence:"只由你们两人更新首页文案"});
  }});
  try {
    const w=await project(studio,"TeamFixture");
    const add=(name:string)=>studio.api<StudioBot>("POST","/api/bots",{name,purpose:"统筹任务",profileId:"codex-mock",enabled:true,executionMode:"standard",memory:"",workspaceId:w.id});
    const owner=await add("主持人"), a=await add("甲方"), b=await add("乙方");
    const group=await studio.api<BotGroup>("POST","/api/bot-groups",{name:"多人点名测试",memberIds:[owner.id,a.id,b.id],ownerId:owner.id,policy:{mode:"direct",workspaceId:w.id}});
    const room=studio.page.getByRole("region",{name:"Bot 团队"});
    await studio.page.getByTestId("bot-groups-nav").getByRole("button",{name:group.name,exact:true}).click();
    const input=room.getByRole("textbox",{name:"团队消息"});
    await input.fill("@甲方 @乙方 只由你们两人更新首页文案，任选一位负责，不要交给其他人。");
    await input.press("Enter");
    await expect(room.getByTestId("bot-group-post").first().locator(".gw-card")).toBeVisible({timeout:15000});
    const API="/api/bot-groups/"+group.id;
    const posts=await studio.api<BotGroupPost[]>("GET",API+"/posts");
    expect(posts.find(p=>!p.rootPostId)?.targetIds.sort()).toEqual([a.id,b.id].sort());
    const start=room.getByRole("button",{name:/确认开工/});
    const cards=async()=>(await studio.api<GroupWorkBoard>("GET",API+"/work")).cards;
    await expect(start).toHaveCount(0);
    await expect.poll(async()=>(await cards()).length,{timeout:15000}).toBe(1);
    expect([a.id,b.id]).toContain((await cards())[0]?.ownerId);
  } finally {await studio.close();}
});

test("a new directory request after changing the group default reads the newly selected project",async()=>{
  const studio=await launchStudio({taskSidebar:false,mockScript:({lastUserText})=>({
    kind:"text",text:lastUserText.includes('"群内工具":')?roomTool(JSON.parse(lastUserText),{action:"directories"}).text:"[]",
  })});
  try {
    const a=await project(studio,"RedFixture"), b=await project(studio,"BlueFixture");
    mkdirSync(join(a.path,"OnlyRed"));
    mkdirSync(join(b.path,"OnlyBlue"));
    const bot=await studio.api<StudioBot>("POST","/api/bots",{name:"主持人",purpose:"负责沟通",profileId:"codex-mock",enabled:true,executionMode:"read-only",memory:"",workspaceId:a.id});
    const team=await studio.api<BotGroup>("POST","/api/bot-groups",{name:"项目切换测试",memberIds:[bot.id],policy:{mode:"direct",workspaceId:a.id}});
    const room=studio.page.getByRole("region",{name:"Bot 团队"});
    const input=room.getByRole("textbox",{name:"团队消息"});
    await studio.page.getByTestId("bot-groups-nav").getByRole("button",{name:team.name,exact:true}).click();
    await input.fill("列出项目根目录下的所有子目录。");
    await input.press("Enter");
    const rows=room.getByTestId("bot-group-post");
    await expect(rows.first()).toContainText("OnlyRed");
    await room.getByRole("button",{name:"调整设置"}).click();
    await room.getByLabel("默认项目",{exact:true}).selectOption(b.id);
    await room.getByRole("button",{name:"保存设置"}).click();
    await expect(room.getByRole("region",{name:"协作设置"}).locator("dd").first()).toHaveText(b.name);
    await input.fill("请列出当前默认项目的目录结构。");
    await input.press("Enter");
    await expect(rows.nth(1)).toContainText("已回复");
    const posts=await studio.api<BotGroupPost[]>("GET","/api/bot-groups/"+team.id+"/posts");
    expect.soft(posts.filter(p=>!p.rootPostId).map(p=>p.scope?.workspaceId)).toEqual([b.id,a.id]);
    expect(await rows.nth(1).innerText()).toContain("OnlyBlue");
  } finally {await studio.close();}
});

test("a natural confirmation after automatic dispatch keeps the original task without another launch",async()=>{
  const topic="请为当前项目补齐新建界面的文案。";
  const follow="确认，就按刚才说的做。";
  const prompts:string[]=[];
  const studio=await launchStudio({taskSidebar:false,mockScript:({lastUserText})=>{
    if(lastUserText.includes('"群内工具":')) {
      prompts.push(lastUserText);
      const m=JSON.parse(lastUserText), member=m.可用团队[0].编号;
      return roomTool(m,{action:m.议题===topic?"assign":"approve",kind:"lead",member,changesAllowed:true,evidence:m.议题});
    }
    return {kind:"text",text:"模拟回复"};
  }});
  try {
    const w=await project(studio,"DraftFixture");
    const bot=await studio.api<StudioBot>("POST","/api/bots",{name:"主控",purpose:"统筹任务",profileId:"codex-mock",enabled:true,executionMode:"standard",memory:"",workspaceId:w.id});
    const group=await studio.api<BotGroup>("POST","/api/bot-groups",{name:"确认测试",memberIds:[bot.id],policy:{mode:"direct",workspaceId:w.id}});
    const room=studio.page.getByRole("region",{name:"Bot 团队"});
    await studio.page.getByTestId("bot-groups-nav").getByRole("button",{name:group.name,exact:true}).click();
    const input=room.getByRole("textbox",{name:"团队消息"});
    await input.fill(topic);
    await input.press("Enter");
    const start=room.getByRole("button",{name:/确认开工/});
    await expect(room.locator(".bot-group-timeline .gw-card")).toHaveCount(1,{timeout:15000});
    await expect(start).toHaveCount(0);
    await input.fill(follow);
    await input.press("Enter");
    await expect(room.getByTestId("bot-group-post").nth(1)).toContainText("已回复");
    expect(prompts).toHaveLength(2);
    expect.soft(prompts.at(-1)).toContain(topic);
    const board=await studio.api<GroupWorkBoard>("GET","/api/bot-groups/"+group.id+"/work");
    expect(board.cards).toHaveLength(1);
    await expect(start).toHaveCount(0);
    await expect.poll(async()=>(await studio.api<GroupWorkBoard>("GET","/api/bot-groups/"+group.id+"/work")).cards.map(card=>card.title),
      {timeout:15000}).toEqual([topic]);
  } finally {await studio.close();}
});
