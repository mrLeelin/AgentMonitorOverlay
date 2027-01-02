import { roomTool } from "../support/chat-tools.js";
import { test, expect } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { BotGroup, BotGroupPost, GroupWorkBoard, StudioBot } from "@amo-studio/protocol";
import { createBot, firstSession, items, project, snapshot } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("group coordination collects advice, checks it and waits for the person to choose a lead", async () => {
  const studio = await launchStudio({ mockScript: req => {
    const text = req.lastUserText;
    if (!text.includes("已有意见")) return { kind: "text", text: "已接收工作。" };
    const count = text.match(/"name":/g)?.length ?? 0;
    return { kind: "text", text: count >= 3 ? "建议保留常用操作，收起低频按钮。先验证窄窗口与键盘导航，再交付。" :
      count === 2 ? "补充键盘导航和窄窗口验收。" : text.includes("设计师") ? "将低频操作收进更多菜单。" : "保留复制和分支操作。" };
  } });
  const { page, app } = studio;
  try {
    const w = await project(studio, "聊天界面");
    const a = await createBot(studio, w, "设计师"), b = await createBot(studio, w, "检查员");
    const group = await studio.api<BotGroup>("POST", "/api/bot-groups", { name:"工作台小组", memberIds:[a.id,b.id] });
    await page.getByTestId("bot-groups-nav").getByRole("button", { name:group.name, exact:true }).click();
    const room = page.getByRole("region", { name: "Bot 团队" });
    const input = room.getByRole("textbox", { name:"团队消息" });
    await input.fill("优化聊天界面，讨论好方案再动手。");
    await room.getByRole("button", { name: "回复对象：自动组织" }).click();
    await page.getByRole("menuitemradio", { name: "所有 Bots" }).click();
    const method = room.getByLabel("本次协作方式");
    await expect(method).toHaveValue("auto");
    await expect(room.getByText(/最多 4 次回复/)).toBeHidden();
    await method.selectOption("collaborate");
    await expect(room.getByText(/最多 4 次回复/)).toBeVisible();
    await method.selectOption("plain");
    await expect(room.getByText(/最多 4 次回复/)).toBeHidden();
    await method.selectOption("auto");
    await expect(room.getByText(/最多 4 次回复/)).toBeHidden();
    await method.selectOption("relay");
    await expect(room.getByText(/最多 4 次回复/)).toBeVisible();
    await input.press("Enter");
    const panel = room.getByRole("region", { name:"群聊协作进度" });
    await expect(panel).toContainText("方案已汇总", { timeout: 30000 });
    await expect(panel).toContainText("建议保留常用操作");
    await expect(panel.locator("header strong")).toHaveText("接力");
    await expect(panel.getByText("交叉补充")).toBeHidden();
    await panel.locator("summary").click();
    await expect(panel.getByText("交叉补充")).toBeVisible();
    await screenshot(app, "studio", "group-coordination-discuss", page);
    await panel.locator("summary").click();
    const posts = await studio.api<BotGroupPost[]>("GET", "/api/bot-groups/" + group.id + "/posts");
    expect(posts.map(p => p.coordination?.stage)).toEqual(["summary","review","input"]);
    expect(posts.every(p => p.coordination?.mode === "relay" && !p.coordination.automatic)).toBe(true);
    expect(posts.flatMap(p => p.replies)).toHaveLength(4);
    expect((await snapshot(studio)).tasks.filter(t => t.lead)).toHaveLength(0);
    await panel.getByRole("button", { name:"继续讨论" }).click();
    await expect(input).toContainText("建议保留常用操作");
    await expect(method).toHaveValue("discuss");
    await panel.getByRole("button", { name:"预览交办" }).click();
    const dialog = page.getByRole("dialog", { name:"按这个方案开工" });
    await expect(dialog.getByLabel("主控分工方式")).toHaveValue("relay");
    await dialog.getByRole("button", { name:"用我的原话填写要求" }).click();
    await expect(dialog.getByLabel("本次要求")).toHaveValue("优化聊天界面，讨论好方案再动手。");
    await dialog.getByLabel("主控分工方式").selectOption("collaborate");
    await expect(dialog.getByText(/主控可并行安排/)).toBeVisible();
    await dialog.getByLabel("主控分工方式").selectOption("relay");
    await dialog.getByLabel("本次要求").fill("先调整消息布局，再让检查员验证键盘导航。");
    await dialog.getByRole("button", { name:/设计师/ }).first().click();
    await dialog.getByRole("button", { name:"预览交办" }).click();
    const preview = page.getByRole("dialog", { name:"核对交办内容" });
    await expect(preview.locator("pre")).toContainText("【接力】");
    await expect(preview.locator("pre")).toContainText("建议保留常用操作");
    expect((await snapshot(studio)).tasks.filter(t => t.lead)).toHaveLength(0);
    await screenshot(app, "studio", "group-coordination-preview", page);
    await preview.getByRole("button", { name:"确认建卡并带队" }).click();
    await expect(room.locator(".bot-group-timeline .gw-card")).toHaveCount(1);
    await expect(panel.getByRole("button", { name:"预览交办" })).toHaveCount(0);
    await expect(input).toContainText("建议保留常用操作");
    expect((await snapshot(studio)).tasks.filter(t => t.lead)).toHaveLength(1);
  } finally { await studio.close(); }
});

test("普通群由群主按模型结果选人和协作方式，正文与摘要中的说法都不改写选择", async () => {
  const opening = "验收，大家一起讨论一下布局，再帮我安排先后顺序。";
  const offer = "要我先请交互设计核对布局，再整理键盘验证顺序吗？";
  const quote = "例子里的 @外部顾问 是什么意思？";
  const explain = "这是示例中的提及。要我只解释用法，不邀请别人吗？";
  const confirmation = "对的 确实你安排吧";
  const studio = await launchStudio({ taskSidebar:false, mockScript: ({lastUserText:text}) => {
    const m=JSON.parse(text);
    if (m.候选成员) {
      if (m.议题===opening) return {kind:"text",text:offer};
      if (m.议题===quote) return {kind:"text",text:explain};
      if (m.议题==="谢谢") return {kind:"text",text:"不客气，意见已留在群里。"};
      const prior=m.上下文?.at(-1);
      if (m.议题===confirmation && prior?.本人===opening && prior.回复===offer) return roomTool(m,{invite:[1],mode:"relay"});
      if (m.议题===confirmation && prior?.本人===quote && prior.回复===explain) return {kind:"text",text:"只说明用法就好，这里没有邀请其他人。"};
      return {kind:"text",text:"缺少上轮本人原话或主持人问题。"};
    }
    return { kind:"text", text:m.已有意见?.length ? "建议方式：协作\n\n先核对布局，再验证键盘。" : "请保留键盘导航。" };
  } });
  const { page, app } = studio;
  try {
    const w = await project(studio, "工作台");
    const owner = await createBot(studio,w,"主持人"), invited = await createBot(studio,w,"交互设计"), other = await createBot(studio,w,"验收");
    await createBot(studio,w,"外部顾问");
    const group = await studio.api<BotGroup>("POST", "/api/bot-groups", {name:"方案交流", memberIds:[owner.id, invited.id, other.id]});
    await page.getByTestId("bot-groups-nav").getByRole("button",{name:group.name,exact:true}).click();
    const room = page.getByRole("region",{name:"Bot 团队"});
    const input = room.getByRole("textbox",{name:"团队消息"});
    const posts = () => studio.api<BotGroupPost[]>("GET","/api/bot-groups/"+group.id+"/posts");
    await input.fill(opening);
    await expect(room.getByLabel("本次协作方式")).toHaveValue("auto");
    await expect(room.getByRole("button",{name:"回复对象：自动组织"})).toBeVisible();
    await input.press("Enter");
    await expect(room.getByTestId("bot-group-post").last()).toContainText(offer);
    expect((await posts()).find(p=>p.text===opening)?.targetIds).toEqual([owner.id]);
    await input.fill(confirmation);
    await input.press("Enter");
    const panel = room.getByRole("region",{name:"群聊协作进度"}).last();
    await expect(panel).toContainText("先核对布局，再验证键盘。",{timeout:30000});
    await expect(panel.locator("header strong")).toHaveText("接力");
    const root = (await posts()).find(p=>p.text===confirmation);
    expect(root?.targetIds).toEqual([owner.id,invited.id]);
    expect(root?.coordination).toMatchObject({mode:"relay",organized:true,automatic:true,hostId:owner.id});
    await input.fill("谢谢");
    await input.press("Enter");
    await expect(room.getByTestId("bot-group-post").last()).toContainText("不客气，意见已留在群里。");
    expect((await posts()).find(p=>p.text==="谢谢")?.targetIds).toEqual([owner.id]);
    await input.fill(quote);
    await expect(room.getByRole("status",{name:"本次邀请"})).toHaveCount(0);
    await input.press("Enter");
    await expect(room.getByTestId("bot-group-post").last()).toContainText(explain);
    const quoted = (await posts()).find(p=>p.text===quote);
    expect(quoted?.targetIds).toEqual([owner.id]);
    expect(quoted?.scope?.invite).toBeUndefined();
    await input.fill(confirmation);
    await input.press("Enter");
    await expect(room.getByTestId("bot-group-post").last()).toContainText("只说明用法就好，这里没有邀请其他人。");
    expect((await posts()).filter(p=>p.text===confirmation).map(p=>p.targetIds)).toEqual([[owner.id],[owner.id,invited.id]]);
    await room.getByRole("button",{name:"提及",exact:true}).click();
    await room.getByRole("listbox",{name:"提及"}).getByRole("option",{name:other.name,exact:true}).click();
    await studio.api("PATCH","/api/bot-groups/"+group.id,{memberIds:[owner.id,invited.id]});
    await expect(room.getByRole("alert")).toContainText("离开本群");
    await expect(room.getByRole("button",{name:"发送团队消息"})).toBeDisabled();
    await expect(room.getByRole("status",{name:"本次邀请"})).toHaveCount(0);
    await input.press("Enter");
    await expect(input).toContainText("@验收");
    expect((await posts()).some(p=>p.scope?.invite)).toBe(false);
    expect((await snapshot(studio)).tasks.filter(t=>t.lead)).toHaveLength(0);
    await screenshot(app,"studio","group-organizer-mode",page);
  } finally { await studio.close(); }
});

test("project group automatically invites relevant specialists and respects a single mention", async () => {
  const studio = await launchStudio({ taskSidebar:false, mockScript: ({ lastUserText: text }) => {
    if (text.includes('"群内工具":')) {
      const room=JSON.parse(text);
      if (room.议题.includes("好的，谢谢")) return roomTool(room,{action:"acknowledge"});
      if (!room.可用团队.some((b:{点名:boolean})=>b.点名)) return roomTool(room,{action:"collaborate",panel:{chair:1,speakers:[2,3,4]}});
    }
    if (text.includes("已有意见") && text.includes('"name":')) return { kind:"text", text:JSON.stringify({summary:"战斗入场先展示双方阵容，再切换到可操作的战斗界面。主界面用卡牌插画突出主操作，保留跳过入场的选项。"}) };
    return { kind:"text", text:text.includes("小绘") ? "用卡牌插画突出主操作。" : text.includes("小码") ? "跳过时应恢复战斗镜头和输入。" : "入场时依次展示双方阵容。" };
  } });
  const { page, app } = studio;
  try {
    const w = await project(studio, "SuperCards");
    const ids = [];
    for (const name of ["小夏","小策","小绘","小码","小管","小测"]) ids.push((await createBot(studio,w,name)).id);
    const group = await studio.api<BotGroup>("POST", "/api/bot-groups", { name:"SuperCards 开发团队", memberIds:ids, policy:{ mode:"direct", workspaceId:w.id } });
    expect(group.ownerId).toBe(ids[0]);
    await page.getByTestId("bot-groups-nav").getByRole("button",{name:group.name,exact:true}).click();
    const room = page.getByRole("region",{name:"Bot 团队"});
    const input = room.getByRole("textbox",{name:"团队消息"});
    const posts = () => studio.api<BotGroupPost[]>("GET","/api/bot-groups/"+group.id+"/posts");
    await input.fill("需要增加一个 进入战斗的 Timeline 。 然后整套Ui不像是个游戏");
    await expect(room.getByLabel("本次协作方式")).toHaveCount(0);
    await expect(room.getByLabel(/^回复对象/)).toHaveCount(0);
    await expect(room.getByRole("button",{name:"发送团队消息"})).toBeEnabled();
    await input.press("Enter");
    const panel = room.getByRole("region",{name:"群聊协作进度"}).first();
    await expect(panel).toContainText("方案已汇总",{timeout:30000});
    await expect(panel.locator(".gc-stage .gc-person")).toHaveCount(3);
    await expect(panel.locator(".gc-stage").first()).toBeVisible();
    await expect(panel.getByRole("button",{name:/继续讨论|预览交办/})).toHaveCount(0);
    const [summary, root] = await posts();
    expect(root?.targetIds).toEqual(ids.slice(0,4));
    expect(root?.replies.map(r=>r.botId)).toEqual(ids.slice(1,4));
    expect(summary?.replies[0]?.botId).toBe(ids[0]);
    await screenshot(app,"studio","group-auto-team",page);
    await panel.locator("summary").click();
    await input.fill("@小绘 主界面怎么改？");
    await input.press("Enter");
    await expect(room.getByRole("region",{name:"群聊协作进度"}).last()).toContainText("已回复");
    await expect(panel.locator(".gc-stage").first()).toBeHidden();
    expect((await posts())[0]?.replies.map(r=>r.botId)).toEqual([ids[2]]);
    await input.fill("好的，谢谢");
    await input.press("Enter");
    await expect(room.getByTestId("bot-group-post").last()).toContainText("好的，谢谢");
    await expect(room.getByTestId("bot-group-post").last().getByRole("button")).toHaveCount(0);
    expect((await posts())[0]?.targetIds).toEqual([]);
    expect((await snapshot(studio)).tasks.filter(t=>t.lead)).toHaveLength(0);
    await screenshot(app,"studio","group-auto-direct",page);
  } finally { await studio.close(); }
});

test("project chat reads only real directory names and retains the request through short replies",async()=>{
  const studio=await launchStudio({taskSidebar:false,mockScript:({lastUserText:text})=>({
    kind:"text", text:text.includes("刚才说的目录") ? "建议先看 Assets。" :
      text.includes('"群内工具":') && text.includes("300字以内") ? roomTool(JSON.parse(text),{action:"directories",depth:2}).text :
      text.includes("实际目录") && text.includes("Assets/Scenes") ? '[{"index":1,"purpose":"游戏资源"},{"index":2,"purpose":"项目配置"},{"index":3,"purpose":"场景资源"}]' : "未收到项目上下文",
  })});
  const {page,app}=studio;
  try {
    const w=await project(studio,"SuperCards");
    mkdirSync(join(w.path,"Assets","Scenes"),{recursive:true});
    mkdirSync(join(w.path,"ProjectSettings"));
    const owner=await studio.api<StudioBot>("POST","/api/bots",{name:"小夏",purpose:"制作人",executionMode:"read-only",profileId:"codex-mock",workspaceId:w.id,enabled:true,memory:""});
    const group=await studio.api<BotGroup>("POST","/api/bot-groups",{name:"SuperCards 开发团队",memberIds:[owner.id],policy:{mode:"direct",workspaceId:w.id}});
    await page.getByTestId("bot-groups-nav").getByRole("button",{name:group.name,exact:true}).click();
    const room=page.getByRole("region",{name:"Bot 团队"});
    const input=room.getByRole("textbox",{name:"团队消息"});
    const rows=room.getByTestId("bot-group-post");
    for(const [i,text] of ["小夏，帮我检查一下当前项目的目录结构，简单介绍一下主要目录分别是做什么的。只读查看，不修改任何文件，300字以内。","直接看就行。","确认，按原来的要求，只查看目录结构。"].entries()) {
      await input.fill(text);
      await input.press("Enter");
      await expect(rows.nth(i)).toContainText("Assets/Scenes",{timeout:20000});
      await expect(rows.nth(i)).toContainText("场景资源");
      await expect(rows.nth(i).getByRole("button",{name:/预览交办|继续讨论|确认开工|邀请协作|知识库|提炼技能/})).toHaveCount(0);
      if (!i) await screenshot(app,"studio","group-readonly-directories",page);
    }
    await input.fill("刚才说的目录里，建议我先了解哪个？");
    await input.press("Enter");
    const follow=rows.nth(3);
    await expect(follow).toContainText("建议先看 Assets。");
    await expect(follow).not.toContainText(/用于 SuperCards|预览交办|继续讨论|邀请协作|存入知识库|提炼技能/);
    await screenshot(app,"studio","group-readonly-followup",page);
    const more=follow.getByRole("button",{name:"更多群消息操作"});
    await more.focus();
    await expect(more).toHaveCSS("opacity","1");
    await more.press("Enter");
    const menu=page.getByRole("menu",{name:"更多群消息操作"});
    await expect(menu.getByRole("menuitem")).toHaveText(["继续讨论","预览交办","邀请协作"]);
    await screenshot(app,"studio","group-reply-menu",page);
    await page.keyboard.press("Escape");
    await expect(more).toBeFocused();
    expect((await studio.api<GroupWorkBoard>("GET","/api/bot-groups/"+group.id+"/work")).cards).toHaveLength(0);
  } finally {await studio.close();}
});

test("a confirmed project proposal hands over to a writable lead and shows only one work card", async () => {
  const proposal = "先制作大厅主视觉和战斗入场分镜。双方阵容依次出现，玩家可以跳过入场动画。";
  const original="请实现大厅改版和战斗入场动画，保留原有卡面和结算页。";
  let repeatedPlanning=0;
  const studio = await launchStudio({taskSidebar:false,mockScript:({lastUserText})=>{
    if (lastUserText.includes('"群内工具":')) {
      const m=JSON.parse(lastUserText);
      if (m.议题===original) return roomTool(m,{action:"collaborate",panel:{chair:1,speakers:[2,3]}});
      if (m.议题.startsWith("按这版方案做")) return roomTool(m,{"action":"approve","changesAllowed":true,"round":2,kind:"lead",member:2});
      if (m.议题==="按这个方案做") return roomTool(m,{"action":"approve","changesAllowed":true});
      const member=m.可用团队.find((b:{姓名:string})=>b.姓名==="小码").编号;
      return roomTool(m,{action:"assign",changesAllowed:true,kind:"lead",member});
    }
    if (lastUserText.includes("候选成员")) repeatedPlanning++;
    return {kind:"text",text:lastUserText.includes('"name":')?JSON.stringify({summary:proposal}):lastUserText.includes("小绘")?"统一卡牌边框与大厅材质。":"跳过时恢复镜头和输入。"};
  }});
  const {page,app}=studio;
  try {
    const w=await project(studio,"SuperCards");
    const bot=(name:string,purpose:string,executionMode:string)=>studio.api<StudioBot>("POST","/api/bots",{
      name,purpose,executionMode,profileId:"codex-mock",workspaceId:w.id,enabled:true,memory:"",
    });
    const owner=await bot("小夏","游戏制作人","read-only");
    const code=await bot("小码","客户端开发","standard");
    const artist=await bot("小绘","UI 设计","standard");
    const group=await studio.api<BotGroup>("POST","/api/bot-groups",{name:"SuperCards 开发团队",startWithPlan:true,memberIds:[owner.id,code.id,artist.id]});
    expect(group.policy).toEqual({mode:"plan",workspaceId:w.id});
    const board=()=>studio.api<GroupWorkBoard>("GET","/api/bot-groups/"+group.id+"/work?picker=1");
    await page.getByTestId("bot-groups-nav").getByRole("button",{name:group.name,exact:true}).click();
    const room=page.getByRole("region",{name:"Bot 团队"});
    const input=room.getByRole("textbox",{name:"团队消息"});
    const start=room.getByRole("button",{name:"确认开工 · SuperCards",exact:true});
    const send=room.getByRole("button",{name:"发送团队消息",exact:true});
    const timeline=room.locator(".bot-group-timeline");
    await expect(room.getByLabel("本次项目")).toHaveCount(0);
    await expect(room.getByText("成员权限",{exact:true})).toHaveCount(0);
    await input.fill("按这个方案做");
    await send.click();
    await expect(timeline).toContainText("没有找到这次引用的同项目讨论");
    await input.fill(original);
    await expect(send).toBeEnabled();
    await input.press("Enter");
    await expect(timeline).toContainText(proposal,{timeout:30000});
    expect(repeatedPlanning).toBe(0);
    expect((await board()).cards).toHaveLength(0);
    await input.fill("按这个方案做之前先讨论，不要开工。");
    await expect(send).toBeEnabled();
    await expect(start).toHaveCount(0);
    const approval="按这版方案做，把入场动画和大厅一起改好。";
    await input.fill(approval);
    await input.press("Enter");
    await expect(start).toBeEnabled();
    await screenshot(app,"studio","group-send-approval",page);
    await start.click();
    await expect(timeline.locator(".gw-card")).toHaveCount(1,{timeout:20000});
    await expect(timeline.getByRole("button",{name:"预览交办"})).toHaveCount(0);
    await expect(timeline.getByText(approval,{exact:true})).toHaveCount(1);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const state=await board();
    expect(state.cards).toHaveLength(1);
    expect(state.cards[0]).toMatchObject({ownerId:code.id,workspaceId:w.id});
    const session=await firstSession(studio,state.cards[0]!.taskId);
    await expect.poll(async()=> (await items(studio,session.id)).some(row=>row.type==="user"&&row.text.includes(proposal)&&row.text.includes(approval)&&row.text.includes(original))).toBe(true);
    await input.fill(approval);
    await expect(send).toBeEnabled();
    await expect(start).toHaveCount(0);
    await input.fill("");
    await screenshot(app,"studio","group-send-receipt",page);
    await room.getByRole("button",{name:"调整设置"}).click();
    await room.getByLabel("开工规则",{exact:true}).selectOption("direct");
    await room.getByRole("button",{name:"保存设置"}).click();
    await expect(room.getByText("明确交办就开工",{exact:true})).toBeVisible();
    await input.fill("帮我实现战斗结算动画");
    await expect(send).toBeEnabled();
    await studio.api("PATCH","/api/bot-groups/"+group.id,{policy:{mode:"direct"}});
    await expect(room.getByRole("alert")).toContainText("草稿");
    await input.fill("SuperCards：帮我实现战斗结算动画");
    await expect(send).toBeEnabled();
    await studio.api("PATCH","/api/bot-groups/"+group.id,{policy:{mode:"direct",workspaceId:w.id}});
    await expect(room.getByRole("alert")).toContainText("草稿");
    await input.press("Enter");
    await expect(input).toHaveText("SuperCards：帮我实现战斗结算动画");
    await input.fill("帮我实现战斗结算动画");
    await send.click();
    await expect(timeline.locator(".gw-card")).toHaveCount(2,{timeout:20000});
    await expect(start).toHaveCount(0);
    await page.evaluate(()=>document.documentElement.setAttribute("data-theme","light"));
    await (await app.browserWindow(page)).evaluate(main=>{main.setMinimumSize(540,480);main.setContentSize(780,720);});
    await expect(room.locator(".bot-group-overview")).toHaveCount(0);
    await expect(timeline.locator(".gw-card").last()).toBeInViewport();
    await screenshot(app,"studio","group-send-narrow",page);
    expect((await board()).cards).toHaveLength(2);
  } finally {await studio.close();}
});

test("edited and restored continuation stays on the original project, and a newer summary invalidates a draft approval",async()=>{
  const studio=await launchStudio({taskSidebar:false,mockScript:({lastUserText})=>({kind:"text",text:lastUserText.includes('"群内工具":') && JSON.parse(lastUserText).议题.includes("实现一个像")?"这是参考对象吗？":"方案是给战斗增加可跳过的入场分镜。可以参考 SuperCards 的卡牌动效。"})});
  const {page}=studio;
  try {
    const game=await project(studio,"SuperCards");
    const other=await project(studio,"EmberBattle");
    const host=await createBot(studio,game,"小夏");
    const create=(name:string)=>studio.api<BotGroup>("POST","/api/bot-groups",{name,memberIds:[host.id],policy:{mode:"direct",workspaceId:game.id}});
    const group=await create("跨项目团队");
    const second=await create("另一团队");
    const open=(name:string)=>page.getByTestId("bot-groups-nav").getByRole("button",{name,exact:true}).click();
    const room=page.getByRole("region",{name:"Bot 团队"});
    const input=room.getByRole("textbox",{name:"团队消息"});
    const timeline=room.locator(".bot-group-timeline");
    const url="/api/bot-groups/"+group.id+"/posts";
    const posts=()=>studio.api<BotGroupPost[]>("GET",url);
    await open(group.name);
    await input.fill("EmberBattle：先给我一个战斗入场方案。");
    await input.press("Enter");
    await expect(timeline.getByText("已回复",{exact:true})).toBeVisible();
    await timeline.getByRole("button",{name:"更多群消息操作"}).click();
    await page.getByRole("menuitem",{name:"继续讨论"}).click();
    await input.press("Control+End");
    await page.keyboard.insertText(" 再看下性能。");
    await expect(room.locator(".gp-scope")).toHaveText("继续讨论 · EmberBattle");
    await open(second.name);
    await expect(input).toHaveText("");
    await open(group.name);
    await expect(input).toContainText("再看下性能。");
    await expect(room.locator(".gp-scope")).toHaveText("继续讨论 · EmberBattle");
    await room.getByRole("button",{name:"发送团队消息"}).click();
    await expect(timeline.getByText("已回复",{exact:true})).toHaveCount(2);
    expect((await posts()).find(p=>p.text.includes("再看下性能"))?.scope?.workspaceId).toBe(other.id);
    await input.fill("就按这个方案做");
    const start=room.getByRole("button",{name:"发送团队消息"});
    await expect(start).toBeEnabled();
    await expect(room.locator(".gp-scope")).toHaveText("EmberBattle");
    await studio.api("POST",url,{id:"another-topic",text:"请给主界面做一个新方案",organize:"discuss",targetIds:[],scope:{workspaceId:game.id}});
    await expect(timeline.getByText("已回复",{exact:true})).toHaveCount(3);
    await expect(start).toBeDisabled();
    await expect(room.getByRole("alert")).toContainText("草稿");
    await input.press("Enter");
    expect((await snapshot(studio)).tasks.filter(t=>t.lead)).toHaveLength(0);
    await input.fill("实现一个像 EmberBattle 一样的入场动画");
    await start.click();
    await expect(timeline).toContainText("参考对象");
    expect((await posts()).find(p=>p.text==="实现一个像 EmberBattle 一样的入场动画")?.scope?.workspaceId).toBe(game.id);
    await expect(room.getByRole("button",{name:/确认开工/})).toHaveCount(0);
  } finally {await studio.close();}
});
