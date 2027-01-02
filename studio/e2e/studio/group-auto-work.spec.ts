import { roomTool } from "../support/chat-tools.js";
import { expect, test } from "@playwright/test";
import { appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { defaultScript } from "@amo-studio/testkit";
import { join } from "node:path";
import type { BotGroup, GroupWorkBoard, StudioBot } from "@amo-studio/protocol";
import { firstSession, items, project } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("an explicitly tracked local commit goes to the version manager on its own card", async()=>{
  const topic="单独建卡跟踪当前项目的 Git 提交，不推送。";
  const fix="请修复标题的排版问题。";
  let dir="";
  const revision=()=>execFileSync("git",["log","-1","--format=%h %s"],{cwd:dir,windowsHide:true,encoding:"utf8"}).trim();
  const studio=await launchStudio({taskSidebar:false,mockScript:req=>{
    const {lastUserText:text}=req;
    if (text.includes('"群内工具":')) {
      const m=JSON.parse(text);
      const kind=m.议题===fix ? "execute" : "commit";
      const member=m.可用团队.find((b:{姓名:string})=>b.姓名===(kind==="commit"?"小管":"小码")).编号;
      return roomTool(m,{action:"assign",kind,member,changesAllowed:true,...(kind==="commit" && {inline:false}),evidence:kind==="commit"?topic:fix});
    }
    if (text.includes(topic) && !req.afterToolOutput) {
      // A wrong working directory must fail before touching any files.
      const command="if ((Get-Location).Path -ne '"+dir.replaceAll("'","''")+"') { throw 'Wrong fixture' }; git -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false commit -qm group-fixture -- sample.txt";
      return defaultScript({...req,lastUserText:"[[shell: "+command+"]]"});
    }
    if (req.afterToolOutput && req.toolOutputsSinceUser===1 && revision().endsWith(" group-fixture")) {
      const proof={summary:"本地提交完成，未推送。"+revision(),verification:"已核对隔离项目 Git 记录。",acceptanceChecks:[{criterion:"提交范围",status:"verified",detail:"只提交 sample.txt"}]};
      return defaultScript({...req,afterToolOutput:false,lastTool:null,lastUserText:"[[mcp: task_submit_result "+JSON.stringify(proof)+"]]"});
    }
    return {kind:"text",text:"已收到测试任务。",waitMs:1200};
  }});
  const {page,app}=studio;
  try {
    const w=await project(studio,"TeamFixture");
    dir=w.path;
    appendFileSync(join(w.path,"sample.txt"),"pending\n");
    const add=(name:string,purpose:string,executionMode:string)=>studio.api<StudioBot>("POST","/api/bots",{name,purpose,executionMode,profileId:"codex-mock",enabled:true,memory:"",workspaceId:w.id});
    const owner=await add("小夏","项目统筹","read-only"), dev=await add("小码","前端开发","standard"), git=await add("小管","版本管理员，负责 Git 本地提交","full");
    const group=await studio.api<BotGroup>("POST","/api/bot-groups",{name:"项目团队",memberIds:[owner.id,dev.id,git.id],ownerId:owner.id,policy:{mode:"direct",workspaceId:w.id}});
    const room=page.getByRole("region",{name:"Bot 团队"});
    await page.getByTestId("bot-groups-nav").getByRole("button",{name:group.name,exact:true}).click();
    const input=room.getByRole("textbox",{name:"团队消息"});
    const board=()=>studio.api<GroupWorkBoard>("GET","/api/bot-groups/"+group.id+"/work");
    await input.fill(topic);
    await input.press("Enter");
    const verify=async(title:string,owner:StudioBot,isolated:boolean)=>{
      const card=room.getByRole("region",{name:"群内任务 · "+title,exact:true});
      await expect(card).toBeVisible({timeout:20000});
      await expect(card.locator(".gw-meta .gw-person")).toHaveText(owner.name);
      const avatar=card.locator(".gw-meta .gw-person .bot-avatar");
      await expect(avatar.locator(".bot-avatar-face")).toBeVisible();
      const roster=room.getByRole("region",{name:"团队成员"}).getByRole("listitem").filter({hasText:owner.name}).locator(".bot-avatar");
      await expect(roster).toBeVisible();
      const hue=(el:Element)=>getComputedStyle(el).getPropertyValue("--avatar-hue");
      expect(await avatar.evaluate(hue)).toBe(await roster.evaluate(hue));
      await expect(card.locator(".gw-project-chip")).toHaveText(w.name);
      await expect(room.getByRole("button",{name:/确认开工|预览交办/})).toHaveCount(0);
      const record=(await board()).cards.find(c=>c.title===title)!;
      expect(record).toMatchObject({ownerId:owner.id,workspaceId:w.id,receipt:{action:"execute"}});
      const session=await firstSession(studio,record.taskId);
      expect((session.cwd??w.path)!==w.path).toBe(isolated);
      await expect.poll(async()=>(await items(studio,session.id)).filter(i=>i.type==="user"&&i.text.startsWith(title)&&!i.delivery).length).toBe(1);
    };
    await verify(topic,git,false);
    await screenshot(app,"studio","team-work-after",page);
    await expect.poll(revision,{timeout:16000}).toMatch(/ group-fixture$/);
    expect(execFileSync("git",["status","--porcelain"],{cwd:dir,windowsHide:true,encoding:"utf8"})).toBe("");
    expect(execFileSync("git",["rev-list","--count","HEAD"],{cwd:dir,windowsHide:true,encoding:"utf8"}).trim()).toBe("2");
    const done=room.getByTestId("delivery-chat-card").filter({hasText:revision()});
    await expect(done).toContainText("已交付",{timeout:25000});
    await expect(done).toContainText(git.name);
    await expect(done).toContainText("已验证 1 / 1 项");
    await expect(room.locator(".bot-group-stats dd").first()).toHaveText("1");
    await screenshot(app,"studio","team-work-receipt",page);
    await input.fill(fix);
    await input.press("Enter");
    await verify(fix,dev,true);
    await page.getByTestId("scope-all").click();
    await expect(room).toHaveCount(0);
    await page.getByTestId("bot-groups-nav").getByRole("button",{name:group.name,exact:true}).click();
    await verify(fix,dev,true);
    await expect(done).toBeVisible();
    await expect(room.locator(".bot-group-stats dd").first()).toHaveText("2");
    expect((await board()).cards).toHaveLength(2);
    await screenshot(app,"studio","team-work-reopen",page);
  } finally {await studio.close();}
});

test("a read-only chair can hand off a previous Git request on the person's follow-up, with one real work card",async()=>{
  const original="单独建卡跟踪这次本地 Git 提交，不推送。";
  const question="小夏，你不能直接提交 Git 吗？";
  const follow="那你自己叫人负责啊。";
  const studio=await launchStudio({taskSidebar:false,mockScript:({lastUserText:text})=>{
    if(text.includes('"群内工具":')) {
      const m=JSON.parse(text);
      if(m.议题===original) return roomTool(m,{"action":"unavailable"});
      if(m.议题===question) return {kind:"text",text:"我只有只读权限。版本管理员可以负责本地提交。"};
      const member=m.可用团队.find((b:{姓名:string})=>b.姓名==="小管").编号;
      const linked=m.上下文?.[0]?.本人===original && m.上下文[1]?.本人===question && m.上下文[1].回复.includes("版本管理员");
      return roomTool(m,linked ? {action:"delegate",kind:"commit",inline:false,member,round:1,changesAllowed:true,evidence:follow} : {action:"unavailable"});
    }
    return {kind:"text",text:text.includes('"议题"') ? "我只有只读权限。版本管理员可以负责本地提交。" : "正在核对改动。",waitMs:500};
  }});
  const {page,app}=studio;
  try {
    const w=await project(studio,"TeamFixture");
    const add=(name:string,purpose:string,executionMode:string)=>studio.api<StudioBot>("POST","/api/bots",{name,purpose,executionMode,profileId:"codex-mock",enabled:true,memory:"",workspaceId:w.id});
    const chair=await add("小夏","项目统筹","read-only"), worker=await add("小管","Git 版本管理","standard");
    const group=await studio.api<BotGroup>("POST","/api/bot-groups",{name:"项目团队",memberIds:[chair.id,worker.id],ownerId:chair.id,policy:{mode:"direct",workspaceId:w.id}});
    const room=page.getByRole("region",{name:"Bot 团队"});
    const cards=async()=>(await studio.api<GroupWorkBoard>("GET","/api/bot-groups/"+group.id+"/work")).cards;
    await page.getByTestId("bot-groups-nav").getByRole("button",{name:group.name,exact:true}).click();
    const input=room.getByRole("textbox",{name:"团队消息"});
    for (const text of [original,question]) {
      await input.fill(text);
      await input.press("Enter");
      await expect(room.getByTestId("bot-group-post").filter({hasText:text})).toContainText("已回复");
      expect(await cards()).toHaveLength(0);
    }
    await input.fill(follow);
    await input.press("Enter");
    const row=room.getByTestId("bot-group-post").filter({hasText:follow});
    await expect(row.locator(".gw-card")).toHaveCount(1,{timeout:15000}).catch(async error=>{
      throw new Error(String(error)+"\n"+await room.locator(".bot-group-timeline").innerText());
    });
    await expect(row.locator(".gw-person")).toHaveText(worker.name);
    await expect(row.locator(".gw-card header strong")).toHaveText(original);
    await expect(row.getByRole("button",{name:/确认开工|预览交办/})).toHaveCount(0);
    expect(await cards()).toMatchObject([{ownerId:worker.id,workspaceId:w.id,receipt:{action:"execute"}}]);
    const session=await firstSession(studio,(await cards())[0]!.taskId);
    expect(session.cwd??w.path).toBe(w.path);
    expect(session.options.executionMode).toBe("standard");
    await expect.poll(async()=>(await items(studio,session.id)).some(i=>i.type==="user"&&i.text.startsWith([original,question,follow].join("\n\n"))&&!i.delivery)).toBe(true);
    await screenshot(app,"studio","team-work-followup",page);
  } finally {await studio.close();}
});
