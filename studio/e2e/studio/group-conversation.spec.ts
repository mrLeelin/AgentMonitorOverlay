import { expect, test } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { BotGroup, GroupWorkBoard, StudioBot } from "@amo-studio/protocol";
import { firstSession, items, project } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("an appearance question survives a veto on starting a separate task",async()=>{
  const question="现在我看看卡册界面什么样子";
  const studio=await launchStudio({taskSidebar:false,mockScript:({lastUserText:text})=>{
    const m=JSON.parse(text);
    if(m.交办核对) return {kind:"text",text:'{"action":"hold"}'};
    if(m.意图判断 && !m.仅限答复) return {kind:"text",text:'{"action":"assign","kind":"execute","changesAllowed":false}'};
    if(m.仅限答复) return {kind:"text",text:'{"action":"inspect","query":{"kind":"source","terms":["album"]}}'};
    return {kind:"text",text:JSON.stringify(m.只读依据).includes("columns: 4") ? "卡册每行放 4 张卡。这个布局来自代码，我还没看到运行画面。" : "没有找到依据"};
  }});
  const {page,app}=studio;
  try {
    const w=await project(studio,"PreviewFixture");
    writeFileSync(join(w.path,"album.ts"),"export const album = { columns: 4 };");
    const bot=await studio.api<StudioBot>("POST","/api/bots",{name:"小夏",purpose:"项目统筹",executionMode:"read-only",profileId:"codex-mock",enabled:true,memory:"",workspaceId:w.id});
    const group=await studio.api<BotGroup>("POST","/api/bot-groups",{name:"预览讨论",memberIds:[bot.id],ownerId:bot.id,policy:{mode:"direct",workspaceId:w.id}});
    await page.getByTestId("bot-groups-nav").getByRole("button",{name:group.name,exact:true}).click();
    const room=page.getByRole("region",{name:"Bot 团队"});
    const input=room.getByRole("textbox",{name:"团队消息"});
    await input.fill(question);
    await input.press("Enter");
    const row=room.getByTestId("bot-group-post").filter({hasText:question});
    await expect(row).toContainText("已回复");
    expect((await studio.api<GroupWorkBoard>("GET","/api/bot-groups/"+group.id+"/work")).cards).toHaveLength(0);
    await expect(row).toContainText("卡册每行放 4 张卡");
    await expect(row).toContainText("album.ts");
    await expect(row).not.toContainText("请说明要做的具体工作");
    await screenshot(app,"studio","group-view-after",page);
  } finally { await studio.close(); }
});

test("a verified preview shows the worker's own checkout image in the card and its follow-up",async()=>{
  const examples=[
    {question:"现在我看看卡册界面什么样子",name:"album",label:"卡册",width:360,columns:4},
    {question:"背包界面也让我看看",name:"bag",label:"背包",width:300,columns:3},
  ];
  const studio=await launchStudio({taskSidebar:false,mockScript:({lastUserText:text})=>{
    const job={action:"assign",kind:"execute",changesAllowed:false};
    if(text.includes('"意图判断":true')) return {kind:"text",text:JSON.stringify(text.includes('"议题":"结果呢"') ? {action:"progress",job:1} : job)};
    const message:string=text.includes('"交办核对":true') ? JSON.parse(text).本人 : text;
    const entry=examples.find(e=>message.includes(e.question))!;
    if(text.includes('"交办核对":true')) return {kind:"text",text:JSON.stringify({...job,member:1,evidence:entry.question})};
    return {kind:"text",text:entry.label+"预览如下。\n\n!["+entry.label+"]("+entry.name+".png)"};
  }});
  const {page,app}=studio;
  try {
    const w=await project(studio,"PreviewFixture");
    for(const e of examples) {
      const png=await page.evaluate(({width,label,columns})=>{
        const canvas=document.createElement("canvas");
        canvas.width=width;canvas.height=144;
        const c=canvas.getContext("2d")!;
        c.fillStyle="#202b45";c.fillRect(0,0,width,144);
        c.fillStyle="#f3d9a4";c.font="bold 16px sans-serif";c.fillText(label+" · 隔离测试图",16,26);
        const step=(width-20)/columns;
        for(let i=0;i<columns;i++){
          c.fillStyle=i%2 ? "#467b87" : "#615890";c.fillRect(15+i*step,40,step-10,90);
          c.fillStyle="#f3d9a4";c.fillText(String(i+1),step/2+5+i*step,92);
        }
        return canvas.toDataURL().split(",")[1]!;
      },e);
      writeFileSync(join(w.path,e.name+".png"),Buffer.from(png,"base64"));
    }
    const git=(...args:string[])=>execFileSync("git",args,{cwd:w.path,windowsHide:true});
    git("add","album.png","bag.png");
    git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","-c","commit.gpgsign=false","commit","-qm","Preview fixtures");
    const bot=await studio.api<StudioBot>("POST","/api/bots",{name:"小测",purpose:"测试",executionMode:"read-only",profileId:"codex-mock",enabled:true,memory:"",workspaceId:w.id});
    const group=await studio.api<BotGroup>("POST","/api/bot-groups",{name:"预览讨论",memberIds:[bot.id],ownerId:bot.id,policy:{mode:"direct",workspaceId:w.id}});
    const open=()=>page.getByTestId("bot-groups-nav").getByRole("button",{name:group.name,exact:true}).click();
    await open();
    const room=page.getByRole("region",{name:"Bot 团队"});
    const input=room.getByRole("textbox",{name:"团队消息"});
    const send=async(t:string)=>{await input.fill(t);await input.press("Enter");};
    const verify=async(t:string,e:typeof examples[number])=>{
      const row=room.getByTestId("bot-group-post").filter({hasText:t});
      await expect(row.locator(".gw-answer")).toContainText(e.label+"预览如下。",{timeout:20000});
      await expect(row.locator(".bot-avatar-face").first()).toBeVisible();
      const img=row.getByTestId("md-image");
      await expect(img).toHaveAttribute("alt",e.label);
      await img.scrollIntoViewIfNeeded();
      await expect.poll(()=>img.evaluate(i=>[(i as HTMLImageElement).naturalWidth,(i as HTMLImageElement).naturalHeight])).toEqual([e.width,144]);
    };
    for(const e of examples){
      await send(e.question);
      await verify(e.question,e);
      await screenshot(app,"studio","group-view-"+e.name,page);
    }
    await send("结果呢");
    await verify("结果呢",examples[1]!);
    const {cards}=await studio.api<GroupWorkBoard>("GET","/api/bot-groups/"+group.id+"/work");
    expect(cards).toHaveLength(2);
    for(const card of cards) {
      const s=await firstSession(studio,card.taskId);
      expect(card.openingCwd).toBeTruthy();
      expect(card.openingCwd).toBe(s.cwd);
      expect(s.cwd).not.toBe(w.path);
      expect(s.options.permission).toBe("read-only");
    }
    await page.getByTestId("scope-all").click();
    await expect(room).toHaveCount(0);
    await open();
    for(const e of examples) await verify(e.question,e);
    await verify("结果呢",examples[1]!);
  } finally { await studio.close(); }
});

test("the chair keeps a casual exchange in chat without a specialist round or work card", async()=>{
  const turns=[
    ["我觉得开局有点慢","是等对手出牌太久，还是看完动画才能操作？"],
    ["第二个，尤其第一回合","那我会让你一看到手牌就能选。入场动画可以继续播，点牌就跳过。"],
  ] as const;
  const studio=await launchStudio({taskSidebar:false,mockScript:({lastUserText:text})=>{
    const m=JSON.parse(text);
    if(m.意图判断) return {kind:"text",text:'{"action":"chat"}'};
    const linked=m.上下文?.at(-1)?.本人===turns[0][0] && m.上下文.at(-1).回复===turns[0][1];
    return {kind:"text",text:m.议题===turns[0][0] ? turns[0][1] : linked ? turns[1][1] : "缺少上下文"};
  }});
  const {page,app}=studio;
  try {
    const w=await project(studio,"ChatFixture");
    const members=[];
    for(const [name,purpose] of [["小夏","制作人"],["小策","策划"]] as const) {
      members.push(await studio.api<StudioBot>("POST","/api/bots",{name,purpose,executionMode:"read-only",profileId:"codex-mock",enabled:true,memory:"",workspaceId:w.id}));
    }
    const group=await studio.api<BotGroup>("POST","/api/bot-groups",{name:"项目讨论",memberIds:members.map(b=>b.id),ownerId:members[0]!.id,policy:{mode:"direct",workspaceId:w.id}});
    await page.getByTestId("bot-groups-nav").getByRole("button",{name:group.name,exact:true}).click();
    const room=page.getByRole("region",{name:"Bot 团队"});
    const input=room.getByRole("textbox",{name:"团队消息"});
    for(const [question,answer] of turns) {
      await input.fill(question);
      await input.press("Enter");
      const row=room.getByTestId("bot-group-post").filter({hasText:question});
      await expect(row.locator(".gc-person")).toHaveText(members[0]!.name);
      await expect(row.locator(".gc-person .bot-avatar-face")).toBeVisible();
      await expect(row.locator(".md")).toHaveText(answer);
      await expect(row.locator(".gc-stage,.gw-card")).toHaveCount(0);
    }
    expect((await studio.api<GroupWorkBoard>("GET","/api/bot-groups/"+group.id+"/work")).cards).toHaveLength(0);
    await screenshot(app,"studio","group-conversation-chat",page);
  } finally { await studio.close(); }
});

test("a short approval after a card gallery discussion starts one lead and carries the approved scope",async()=>{
  const feedback="卡册还是太像手游了，想要端游的感觉。", confirmation="对的 确实你安排吧";
  const proposal="卡册按宽屏分三栏，左侧分类、中间陈列卡牌、右侧显示详情。支持鼠标悬停预览和滚轮浏览。";
  const studio=await launchStudio({taskSidebar:false,mockScript:({lastUserText:text})=>{
    const approve={action:"approve",round:1,changesAllowed:true};
    if(text.includes('"意图判断":true')) return {kind:"text",text:JSON.stringify(JSON.parse(text).议题===feedback ? {action:"chat"} : approve)};
    if(text.includes('"交办核对":true')) {
      const check=JSON.parse(text);
      const agreed=check.本人===confirmation && check.上下文[0]===feedback && check.轮次记录?.[0]?.状态==="讨论已回复" && !text.includes(proposal);
      return {kind:"text",text:JSON.stringify(agreed ? {...approve,kind:"lead",member:1,evidence:"你安排吧"} : {action:"hold"})};
    }
    return {kind:"text",text:text.includes('"议题"') ? proposal : "已收到卡册改版要求。"};
  }});
  const {page,app}=studio;
  try {
    const w=await project(studio,"SuperCardsFixture");
    const add=(name:string,purpose:string,executionMode:string)=>studio.api<StudioBot>("POST","/api/bots",{name,purpose,executionMode,profileId:"codex-mock",enabled:true,memory:"",workspaceId:w.id});
    const chair=await add("小夏","项目统筹","read-only"),lead=await add("小码","带队实现游戏界面","standard");
    const group=await studio.api<BotGroup>("POST","/api/bot-groups",{name:"卡册开发测试团队",memberIds:[chair.id,lead.id],ownerId:chair.id,policy:{mode:"direct",workspaceId:w.id}});
    await page.getByTestId("bot-groups-nav").getByRole("button",{name:group.name,exact:true}).click();
    const room=page.getByRole("region",{name:"Bot 团队"}), input=room.getByRole("textbox",{name:"团队消息"});
    const cards=async()=>(await studio.api<GroupWorkBoard>("GET","/api/bot-groups/"+group.id+"/work")).cards;
    await input.fill(feedback);
    await input.press("Enter");
    await expect(room).toContainText(proposal);
    expect(await cards()).toHaveLength(0);
    await input.fill(confirmation);
    await input.press("Enter");
    const row=room.getByTestId("bot-group-post").filter({hasText:confirmation});
    await expect(row.locator(".gw-card .gw-meta .gw-person")).toContainText(lead.name,{timeout:20000});
    await expect(row.locator(".gw-person .bot-avatar-face").first()).toBeVisible();
    await expect(room.locator(".bot-group-timeline .gw-card")).toHaveCount(1);
    await expect(room.getByRole("button",{name:/确认开工/})).toHaveCount(0);
    await expect.poll(cards,{timeout:20000}).toMatchObject([{ownerId:lead.id,receipt:{action:"lead",state:"delivered"}}]);
    await expect(row.locator(".gw-receipt-line")).toHaveCount(0,{timeout:15000});
    await expect(row.locator(".gw-card-status")).not.toHaveText("主控启动中");
    const [card]=await cards();
    const session=await firstSession(studio,card!.taskId);
    const opening=(await items(studio,session.id)).find(i=>i.type==="user");
    for(const text of [feedback,proposal,confirmation]) expect(opening?.text).toContain(text);
    await screenshot(app,"studio","tmp-group-design-approved",page);
  } finally { await studio.close(); }
});

test("a direct task reports its actual reply in the local conversation", async()=>{
  const task="核对一下标题的显示，别改代码。";
  const report="已检查标题。预览缺少字体，暂时无法核对最终效果。";
  const second="再核对一下图标，不要修改。";
  const other="已检查图标，缺少深色版本。";
  const ask="刚才怎么没回音？";
  const studio=await launchStudio({taskSidebar:false,mockScript:({lastUserText:text})=>{
    const job={action:"assign",kind:"execute",changesAllowed:false};
    if(text.includes('"意图判断":true')) return {kind:"text",text:JSON.stringify(text.includes('"议题":"'+ask+'"') ? {action:"progress",job:1} : job)};
    if(text.includes('"交办核对":true')) return {kind:"text",text:JSON.stringify({...job,member:1,evidence:text.includes(second)?second:task})};
    return {kind:"text",text:text.includes(second)?other:report};
  }});
  const {page,app}=studio;
  try {
    const w=await project(studio,"TeamFixture");
    const bot=await studio.api<StudioBot>("POST","/api/bots",{name:"小测",purpose:"项目测试",executionMode:"read-only",profileId:"codex-mock",enabled:true,memory:"",workspaceId:w.id});
    const group=await studio.api<BotGroup>("POST","/api/bot-groups",{name:"测试团队",memberIds:[bot.id],ownerId:bot.id,policy:{mode:"direct",workspaceId:w.id}});
    const room=page.getByRole("region",{name:"Bot 团队"});
    const cards=async()=>(await studio.api<GroupWorkBoard>("GET","/api/bot-groups/"+group.id+"/work")).cards;
    await page.getByTestId("bot-groups-nav").getByRole("button",{name:group.name,exact:true}).click();
    const input=room.getByRole("textbox",{name:"团队消息"});
    await input.fill(task);
    await input.press("Enter");
    const card=room.getByTestId("bot-group-post").locator(".gw-card");
    await expect(card).toHaveCount(1,{timeout:15000});
    const session=await firstSession(studio,(await cards())[0]!.taskId);
    await expect.poll(async()=>(await items(studio,session.id)).some(i=>i.type==="agent"&&i.markdown===report&&!i.streaming)).toBe(true);
    await expect(card).toHaveAttribute("data-live","false");
    await expect(card.locator(".gw-answer")).toHaveText(report);
    await screenshot(app,"studio","group-conversation-after",page);
    await input.fill(ask);
    await input.press("Enter");
    const response=room.getByTestId("bot-group-post").filter({hasText:ask});
    await expect(response.locator(".gw-answer")).toHaveText(report);
    expect(await cards()).toHaveLength(1);
    await screenshot(app,"studio","group-conversation-progress",page);
    await input.fill(second);
    await input.press("Enter");
    await expect(card.filter({hasText:second}).locator(".gw-answer")).toHaveText(other,{timeout:15000});
    expect(await cards()).toHaveLength(2);
    await page.getByTestId("scope-all").click();
    await expect(room).toHaveCount(0);
    await page.getByTestId("bot-groups-nav").getByRole("button",{name:group.name,exact:true}).click();
    await expect(card.filter({hasText:task}).locator(".gw-answer")).toHaveText(report);
    await expect(card.filter({hasText:second}).locator(".gw-answer")).toHaveText(other);
    await expect(response.locator(".gw-answer")).toHaveText(report);
    const posts=await studio.api("GET","/api/bot-groups/"+group.id+"/posts");
    expect(JSON.stringify(posts)).not.toContain(report);
    expect(JSON.stringify(posts)).not.toContain(other);
  } finally { await studio.close(); }
});
