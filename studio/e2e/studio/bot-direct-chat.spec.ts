import { expect, test } from "@playwright/test";
import type { BotGroup, Session, StudioBot } from "@amo-studio/protocol";
import { items, project } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

for (const channel of ["home","temporary","group","ordinary"] as const) test("direct delivery to the selected "+channel+" bot",async()=>{
  const group=channel==="group" || channel==="ordinary";
  const question=channel==="ordinary"?"解释一下本地提交。":channel==="temporary"?"‘提交 Git’这个按钮是做什么的？":"@AmoStudio 提交";
  const reply=channel==="temporary" || channel==="ordinary"?"它会把选中的改动提交到本地仓库，不会自动推送。":"这次需要提交哪些文件？";
  const calls:string[]=[];
  const preflight:string[]=[];
  const studio=await launchStudio({taskSidebar:false,mockScript:({lastUserText})=>{
    calls.push(lastUserText);
    return {kind:"text",text:reply,waitMs:4500};
  }});
  const {app,api,page}=studio;
  try {
    const ws=await project(studio,"AmoStudio");
    const make=(name:string)=>api<StudioBot>("POST","/api/bots",{name,purpose:"版本管理",profileId:"codex-mock",memory:"",enabled:true,workspaceId:ws.id,executionMode:"full"});
    const bot=await make(channel==="ordinary"?"小林":"小禾");
    const openBot=()=>page.getByTestId("bots-nav").getByRole("button",{name:bot.name,exact:true}).click();
    const openGroup=()=>page.getByTestId("bot-groups-nav").getByRole("button",{name:"项目团队",exact:true}).click();
    const home=await api<Session>("POST","/api/bots/"+bot.id+"/home",{});
    if (group) {
      const other=await make(channel==="ordinary"?"小禾":"小林");
      await api<BotGroup>("POST","/api/bot-groups",{name:"项目团队",memberIds:[bot.id,other.id],ownerId:bot.id,...(channel==="group" && {policy:{mode:"direct",workspaceId:ws.id}})});
      await openGroup();
    } else await openBot();
    if (channel==="temporary") await page.getByRole("button",{name:"新建临时聊天",exact:true}).first().click();
    page.on("request",req=>{if(req.url().includes("/home-work/resolve")||req.url().includes("/bot-mentions/resolve"))preflight.push(req.url());});
    const field=page.getByRole("textbox",{name:group?"团队消息":channel==="temporary"?"聊天消息":"输入消息",exact:true});
    await field.fill(question);
    await field.press("Enter");
    await expect.poll(()=>calls.length).toBeGreaterThan(0);
    await expect(page.locator(group?"[data-testid=bot-group-post]":".msg-user").filter({hasText:question}).first()).toBeVisible({timeout:3000});
    await expect(page.getByText("取消发送",{exact:true})).toHaveCount(0);
    await expect(page.locator(".bot-home-work-hint, .bot-home-work-dialog")).toHaveCount(0);
    const verify=async(completed:boolean)=>{
      const identity=group?page.locator(".gc-panel .gc-person").first():page.getByTestId("thread-head").locator(".bot-chat-identity");
      await expect(identity).toHaveText(bot.name);
      await expect(identity.locator(".bot-avatar-face")).toHaveCount(1);
      await expect(identity.locator(".bot-avatar")).toHaveAttribute("aria-label","打开"+bot.name+"的机器人工位");
      const message=group?page.locator(".bot-group-bubble"):page.getByTestId("msg-user");
      await expect(message).toHaveText([question]);
      const body=group?page.locator(".gc-panel"):page.getByTestId("msg-agent");
      if (completed) await expect(body).toContainText([reply]);
      else await expect(body.filter({hasText:reply})).toHaveCount(0);
      if (group) {
        await expect(page.locator(".gc-panel .gc-meta")).toHaveText("回复");
        await expect(page.locator(".gc-panel [role=status]").first()).toHaveText(completed?"已回复":"回复中");
        await expect(page.getByRole("button",{name:"停止回复",exact:true})).toHaveCount(completed?0:1);
      } else {
        const head=page.getByTestId("thread-head");
        await expect(head.locator(".bot-chat-kind")).toHaveText(channel==="home"?"主聊天":"临时聊天");
        await expect(head.getByTestId("bot-chat-model").locator(".mark")).toBeVisible();
        await expect(head.getByTestId("bot-chat-model")).toContainText("Mock Model");
        await expect(head.locator(".task-model-effort")).toHaveText("思考 默认");
      }
      await expect(page.locator(".bot-home-work-dialog,.bot-inline-approval,.bot-home-work-hint")).toHaveCount(0);
    };
    await verify(false);
    await screenshot(app,"studio","chat-direct-"+channel+"-after",page);
    if(!group) {
      const chat=channel==="home"?home:(await api<Session[]>("GET","/api/bots/"+bot.id+"/chats")).find(c=>c.id!==home.id)!;
      const user=(await items(studio,chat.id)).filter(i=>i.type==="user");
      expect(user).toHaveLength(1);
      expect(user[0]).toMatchObject({text:question,desktopInput:true,fromPerson:true});
    }
    await expect(page.getByText(reply,{exact:true}).first()).toBeVisible({timeout:12000});
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(question);
    expect(calls[0]).not.toMatch(/意图判断|单聊意图/);
    expect(preflight).toEqual([]);
    await verify(true);
    await screenshot(app,"studio","chat-direct-"+channel+"-reply",page);
    if (group) {
      await openBot();
      await expect(page.getByTestId("thread-head")).toBeVisible();
      await openGroup();
    } else if (channel==="temporary") {
      const list=page.getByRole("region",{name:"Bot 聊天列表"});
      await list.locator(".bot-workspace-chat-row").filter({hasText:"主聊天"}).click();
      await expect(page.getByTestId("msg-user")).toHaveCount(0);
      await list.locator(".bot-workspace-chat-row").filter({hasText:question}).click();
    } else {
      await page.getByTestId("scope-all").click();
      await expect(page.getByTestId("thread-head")).toHaveCount(0);
      await openBot();
    }
    await verify(true);
    expect(calls).toHaveLength(1);
    expect(preflight).toEqual([]);
  } finally { await studio.close(); }
});
