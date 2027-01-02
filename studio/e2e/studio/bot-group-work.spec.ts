import { test, expect } from "@playwright/test";
import { defaultScript } from "@amo-studio/testkit";
import type { BotGroup, BotGroupPost, GroupWorkBoard, Session, Task, Topic } from "@amo-studio/protocol";
import { createBot, firstSession, items, project, resultIn, snapshot, submitMessage } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";
import { selectSettingsPage } from "../support/settings.js";

test("manual group handoff preserves long personal constraints before preview",async()=>{
  const studio=await launchStudio({taskSidebar:false});
  const {page,app}=studio;
  try {
    const w=await project(studio,"群聊交办核对");
    const lead=await createBot(studio,w,"小游");
    const group=await studio.api<BotGroup>("POST","/api/bot-groups",{name:"原型讨论",memberIds:[lead.id],ownerId:lead.id});
    const url="/api/bot-groups/"+group.id;
    const note="交办一次界面检查。请核对布局、文字、按钮和交互反馈，保留当前工程已有的资源。\n";
    const tail="\n请保留现有资源，只核对界面。\n";
    const text=note.repeat(180).slice(0,6000-tail.length)+tail+"禁止发布。";
    await studio.api("POST",url+"/posts",{id:"long",text,targetIds:[]});
    await page.getByTestId("bot-groups-nav").getByRole("button",{name:group.name,exact:true}).click();
    await page.getByRole("button",{name:"从这条消息交办"}).click();
    const editor=page.getByRole("dialog",{name:"按这个方案开工"});
    const field=editor.getByLabel("本次要求");
    const preview=editor.getByRole("button",{name:"预览交办"});
    await expect(field).toHaveValue(text);
    await expect(editor.getByRole("alert")).toContainText("已超出 5 个字符");
    await expect(preview).toBeDisabled();
    await field.press("Control+End");
    await screenshot(app,"studio","group-handoff-long",page);
    const short="请核对原型界面，检查布局和交互反馈。禁止发布。";
    await field.fill(short);
    await expect(preview).toBeEnabled();
    await field.fill(text);
    await expect(field).toHaveValue(text);
    await expect(preview).toBeDisabled();
    await field.fill(short);
    await preview.click();
    const review=page.getByRole("dialog",{name:"核对交办内容"});
    await expect(review.locator("pre")).toHaveText(short);
    await screenshot(app,"studio","group-handoff-review",page);
    await review.getByRole("button",{name:"返回修改"}).click();
    await expect(field).toHaveValue(short);
    await editor.getByRole("button",{name:"取消"}).click();
    expect((await studio.api<GroupWorkBoard>("GET",url+"/work")).cards).toHaveLength(0);
    expect((await studio.api<BotGroupPost[]>("GET",url+"/posts"))[0]?.text).toBe(text);
  } finally { await studio.close(); }
});

test("group discussion carries the selected reply into one managed task and follows up on the right lead", async () => {
  test.setTimeout(145_000);
  const idea = "先用一场护送战验证手感。近防炮跟着光标转动，连续开火时散布增大，松开后逐渐收束。";
  const studio = await launchStudio({ taskSidebar: false, mockScript: req => req.lastUserText.includes("[[mcp:") ? defaultScript(req) : ({
    kind: "text", text: req.lastUserText.includes("你是 阿青。") ? idea : "已记录本轮要求，继续处理战斗原型。",
  }) });
  const { app, page } = studio;
  try {
    const w = await project(studio, "余烬行城");
    const artist = await createBot(studio, w, "阿青");
    const leader = await createBot(studio, w, "小游");
    const group = await studio.api<BotGroup>("POST", "/api/bot-groups", { name: "游戏创作群", memberIds: [artist.id, leader.id] });
    const url = "/api/bot-groups/" + group.id;
    const board = () => studio.api<GroupWorkBoard>("GET", url + "/work");
    await page.getByTestId("bot-groups-nav").getByRole("button", { name: group.name, exact: true }).click();
    const room = page.getByRole("region", { name: "Bot 团队" });
    const input = room.getByRole("textbox", { name: "团队消息" });
    await input.fill("@阿青 先聊聊近防炮的手感，先别开工。");
    await input.press("Enter");
    await expect(room.getByText(idea, { exact: true })).toBeVisible({ timeout: 30_000 });
    expect((await snapshot(studio)).tasks.filter(t => t.lead)).toHaveLength(0);
    await expect(room.getByText("按这个方案开工")).toHaveCount(0);
    const more = room.getByRole("button", { name: "更多回复操作" });
    const start = page.getByRole("menuitem", { name: "按这个方案开工" });
    await more.click();
    await expect(start).toBeVisible();
    await screenshot(app, "studio", "bot-group-work-menu", page);
    await page.keyboard.press("Escape");
    await expect(more).toBeFocused();
    await room.getByText(idea, { exact: true }).click({button:"right"});
    await start.click();
    const editor = page.getByRole("dialog", { name: "按这个方案开工" });
    const title = "履带城堡 · 近防炮试玩";
    await editor.getByLabel("本次要求").fill("先做 PC 版，保留连射散布。");
    await editor.getByLabel("任务名称").fill(title);
    await editor.getByRole("button", { name: /小游/ }).click();
    await screenshot(app, "studio", "bot-group-work-pick", page);
    await editor.getByRole("button", { name: "预览交办" }).click();
    const preview = page.getByRole("dialog", { name: "核对交办内容" });
    await expect(preview).toContainText(idea);
    await expect(preview).not.toContainText("先别开工");
    await screenshot(app, "studio", "bot-group-work-review", page);
    await preview.getByRole("button", { name: "确认建卡并带队" }).click();
    const timeline = page.locator(".bot-group-timeline");
    const card = timeline.getByRole("region", { name: "群内任务 · " + title });
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(more).toHaveCount(0);
    await expect(card).toContainText(leader.name);
    const root = (await board()).cards[0]!;
    const original = await firstSession(studio,root.taskId);
    await expect(card.getByRole("button", { name: "追加要求" })).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => (await snapshot(studio)).sessions.find(s => s.id === original.id)?.status).toBe("idle");
    await expect(card.getByText("开工要求 · 已送达")).toHaveCount(0);
    await card.getByRole("button", {name:"更多任务操作"}).click();
    await page.getByRole("menuitem", {name:"暂停主控", exact:true}).click();
    await expect(card).toContainText("已派出的子任务会继续运行");
    await card.getByRole("button", {name:"确认暂停主控"}).click();
    await expect(card.getByRole("button", {name:"恢复主控",exact:true})).toBeVisible();
    await expect(card.getByRole("button", {name:"追加要求"})).toHaveCount(0);
    await screenshot(app, "studio", "bot-group-work-paused", page);
    await card.getByRole("button", {name:"恢复主控",exact:true}).click();
    await card.getByRole("button", {name:"确认恢复主控"}).click();
    await expect(card.getByRole("button", {name:"追加要求"})).toBeVisible({ timeout: 15000 });
    await input.fill("尚未发送的群聊");
    await card.getByRole("button", { name: "追加要求" }).click();
    const append = room.getByRole("form", { name: "给主控追加要求" });
    const requirement = "机枪增加过热，保留上一版散布。";
    await append.getByRole("textbox").fill(requirement);
    await screenshot(app, "studio", "bot-group-work-follow", page);
    await append.getByRole("button", { name: "发送追加要求" }).click();
    await expect(input).toHaveText("尚未发送的群聊");
    const count = async (id: string, value: string) => (await items(studio,id)).filter(i => i.type === "user" && i.text.includes(value) && !i.delivery).length;
    await expect.poll(() => count(original.id,requirement), { timeout: 30000 }).toBe(1);
    expect((await studio.api<BotGroupPost[]>("GET",url + "/posts"))).toHaveLength(1);
    await expect(card).toContainText("追加要求 · 已送达");
    await screenshot(app, "studio", "bot-group-work-card", page);

    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置" });
    await selectSettingsPage(settings,"功能开关");
    const toggle = settings.getByTestId("feature-botGroupWork");
    await expect(toggle).toBeChecked();
    await toggle.uncheck();
    await expect(card.getByRole("button",{name:"追加要求"})).toHaveCount(0);
    await expect(card.getByRole("button",{name:"查看任务"})).toHaveCount(1);
    await expect(studio.api("POST", url + "/work/preview", {})).rejects.toThrow("群聊交办已关闭");
    await screenshot(app, "studio", "bot-group-work-setting", page);
    await toggle.check();
    await expect(card.getByRole("button",{name:"追加要求"})).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(settings).toBeHidden();

    const topic = await studio.api<Topic>("POST", "/api/topics", { title: "战斗试验" });
    const old = await studio.api<{task:Task;session:Session}>("POST", "/api/tasks", {
      title: "原有战斗主控", topicId:topic.id, lead:true, leadMode:"local", workspaceId:w.id, leadWorktree:false,
      firstSession:{profileId:"codex-mock",text:"先检查现有战斗原型"},
    });
    await expect.poll(async () => (await snapshot(studio)).sessions.find(s => s.id === old.session.id)?.status).toBe("idle");
    await input.fill("@阿青 再讨论一次机枪反馈。");
    await input.press("Enter");
    await timeline.getByRole("button", { name: "更多回复操作" }).last().click({ timeout: 20000 });
    await start.click();
    await editor.getByRole("button", { name: "新建任务", exact:true }).click();
    await editor.getByRole("checkbox", { name: "本次只读" }).check();
    await editor.getByRole("button", { name: "追加到原任务", exact:true }).click();
    await expect(editor.getByRole("checkbox", { name: "本次只读" })).toHaveCount(0);
    await editor.getByRole("button", { name: /原有战斗主控/ }).click();
    const localText = "只把这条发给本地主控";
    await editor.getByLabel("本次要求").fill(localText);
    const appendRequest=page.waitForRequest(request=>request.method()==="POST" && request.url().endsWith(url+"/work/preview"));
    await editor.getByRole("button", { name: "预览交办" }).click();
    expect((await appendRequest).postDataJSON()).not.toHaveProperty("readOnly");
    await expect(preview.locator(".gw-review-pills")).not.toContainText("本次只读");
    await preview.getByRole("button", { name: "确认追加" }).click();
    await expect.poll(() => count(old.session.id, localText), { timeout: 30000 }).toBe(1);
    expect(await count(original.id, localText)).toBe(0);
    expect((await snapshot(studio)).tasks.filter(t => t.lead)).toHaveLength(2);
    await expect(timeline.locator(".gw-card")).toHaveCount(2);
    const localCard = timeline.getByRole("region", {name: "群内任务 · 原有战斗主控"});
    await expect(localCard.getByRole("button", {name:"暂停主控"})).toHaveCount(0);
    for (const title of ["制作战斗原型", "检查机枪反馈"]) {
      await studio.api("POST", "/api/tasks", { title, managerTaskId: old.task.id, topicId: topic.id, workspaceId: w.id });
    }
    const progress = localCard.locator(".gw-progress");
    await expect(progress.locator("summary")).toContainText("已验收 0/2");
    await expect(progress.locator("summary")).toContainText("执行进度");
    await expect(progress.getByText("检查机枪反馈")).toBeHidden();
    await progress.locator("summary").click();
    await expect(progress.getByText("检查机枪反馈")).toBeVisible();
    await expect(card.locator(".gw-progress")).toHaveCount(0);
    await localCard.scrollIntoViewIfNeeded();
    await screenshot(app, "studio", "bot-group-work-progress", page);

    // Lose the HTTP acknowledgement after the older task accepted a follow-up. A retry must not start another turn.
    const earlier = "只给较早的机枪原型补一张说明图";
    const endpoint = "**" + url + "/work/dispatch";
    let lost = false;
    await page.route(endpoint, async route => {
      const response = await route.fetch();
      lost = response.ok();
      await route.abort("failed");
    }, { times: 1 });
    await card.getByRole("button", { name: "追加要求" }).click();
    await append.getByRole("textbox").fill(earlier);
    await append.getByRole("button", { name: "发送追加要求" }).click();
    await expect(append.getByRole("alert")).toBeVisible();
    expect(lost).toBe(true);
    await expect(append.getByRole("textbox")).toHaveValue(earlier);
    await page.getByTestId("scope-all").click();
    await expect(room).toHaveCount(0);
    await page.getByTestId("bot-groups-nav").getByRole("button", { name: group.name, exact: true }).click();
    await card.getByRole("button", { name:"追加要求" }).click();
    await expect(append.getByRole("textbox")).toHaveValue(earlier);
    await append.getByRole("button", { name: "发送追加要求" }).click();
    await expect(append).toHaveCount(0);
    await expect.poll(() => count(original.id, earlier), { timeout: 30000 }).toBe(1);
    expect(await count(old.session.id, earlier)).toBe(0);
    expect((await studio.api<BotGroupPost[]>("GET",url + "/posts"))).toHaveLength(2);
    expect((await snapshot(studio)).tasks.filter(t => t.lead)).toHaveLength(2);
    await studio.api("PATCH", "/api/tasks/" + root.taskId + "/workflow/delivery-mode", { mode: "strict" });
    const submit = async (summary: string) => {
      await expect.poll(async () => (await snapshot(studio)).sessions.find(s => s.id === original.id)?.status).toBe("idle");
      const proof = { summary, verification: "隔离样例已核对", acceptanceChecks: [{ criterion: "战斗方案", status: "verified", detail: "已核对要求" }] };
      await submitMessage(studio, original.id, `[[mcp: task_submit_result ${JSON.stringify(proof)}]]`);
      const delivery = timeline.getByTestId("delivery-chat-card").filter({ hasText: summary });
      await expect(delivery).toBeVisible({ timeout: 25_000 });
      await delivery.getByRole("button", { name: "查看交付" }).click();
      const dialog = page.getByTestId("root-delivery-review-dialog");
      await expect(dialog).toContainText(summary);
      return dialog;
    };
    const review = await submit("近防炮调整完成");
    expect(await count(original.id, earlier)).toBe(1);
    await review.getByRole("button", { name: "继续修改" }).click();
    await review.getByTestId("root-delivery-modal-reason").fill("补充过热说明");
    await review.getByTestId("root-delivery-modal-return").click();
    await resultIn(studio, root.taskId, "returned", 10_000);
    const revised = await submit("已补充过热说明");
    await expect(timeline.getByTestId("delivery-chat-history")).toHaveCount(1);
    await revised.getByTestId("root-delivery-modal-accept").click();
    await resultIn(studio, root.taskId, "accepted", 10_000);
    const originalCommission = timeline.getByTestId("group-original-commission").filter({ hasText: title });
    await originalCommission.locator("summary").first().click();
    await expect(card).toContainText("验收通过");
    await originalCommission.locator("summary").first().click();
    await timeline.getByTestId("delivery-chat-history").click();
    const history = page.getByTestId("root-delivery-review-dialog");
    await expect(history).toContainText("近防炮调整完成");
    await expect(history.getByTestId("root-delivery-modal-accept")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(history).toHaveCount(0);
    await (await app.browserWindow(page)).evaluate(main => {
      main.setMinimumSize(540,480);
      main.setContentSize(780,720);
    });
    await expect(room.locator(".bot-group-overview")).toHaveCount(0);
    await expect(page.getByText("验收通过，任务已完成。", {exact: true})).toHaveCount(0, {timeout: 8000});
    await timeline.getByTestId("delivery-chat-card").scrollIntoViewIfNeeded();
    await screenshot(app, "studio", "bot-group-work-narrow", page);
    await timeline.getByRole("region", {name: "群内任务 · 原有战斗主控"}).getByRole("button",{name:"查看任务"}).click();
    await expect(room).toHaveCount(0);
    await expect(page.getByText(localText,{exact:false}).first()).toBeVisible({timeout:15_000});
  } finally { await studio.close(); }
});

test("manual read-only handoff follows the chosen permission and checkout, including the real execution session", async () => {
  const studio=await launchStudio({taskSidebar:false,mockScript:()=>({kind:"text",text:"已只读查看示例文件。"})});
  const {page,app}=studio;
  try {
    const w=await project(studio,"手动交办");
    const bot=await createBot(studio,w,"核对员");
    const group=await studio.api<BotGroup>("POST","/api/bot-groups",{name:"文件核对",memberIds:[bot.id],ownerId:bot.id});
    const url="/api/bot-groups/"+group.id;
    await studio.api("POST",url+"/posts",{id:"manual",text:"只读查看文件，不开工作树。",targetIds:[]});
    await page.getByTestId("bot-groups-nav").getByRole("button",{name:group.name,exact:true}).click();
    await page.getByRole("button",{name:"从这条消息交办"}).click();
    const edit=page.getByRole("dialog",{name:"按这个方案开工"});
    const review=page.getByRole("dialog",{name:"核对交办内容"});
    const limited=edit.getByRole("checkbox",{name:"本次只读"});
    const tree=edit.getByRole("checkbox",{name:/使用独立工作树/});
    const check=async(target:object,readOnly:boolean,location:string)=>{
      const request=page.waitForRequest(r=>r.method()==="POST" && r.url().endsWith(url+"/work/preview"));
      await edit.getByRole("button",{name:"预览交办"}).click();
      expect((await request).postDataJSON()).toMatchObject({target,readOnly});
      await expect(review.locator(".gw-review-pills")).toContainText(readOnly?"本次只读":"沿用已有权限");
      await expect(review.locator(".gw-review-pills")).toContainText(location);
    };
    await expect(limited).not.toBeChecked();
    await expect(tree).toBeChecked();
    await limited.check();
    await edit.getByLabel("本次要求").fill("查看 sample.txt，汇报内容。");
    await expect(limited).toBeChecked();
    await check({action:"lead",botId:bot.id,useWorktree:true},true,"独立工作树");
    await review.getByRole("button",{name:"返回修改"}).click();
    await edit.getByRole("button",{name:"本地主控",exact:true}).click();
    await edit.getByRole("button",{name:/Mock 模型/}).first().click();
    await tree.uncheck();
    await check({action:"local",useWorktree:false},true,"原项目目录");
    await review.getByRole("button",{name:"返回修改"}).click();
    await edit.getByRole("button",{name:"成员独立做",exact:true}).click();
    await expect(tree).toHaveCount(0);
    await limited.uncheck();
    await check({action:"execute",botId:bot.id},false,"独立工作树");
    await review.getByRole("button",{name:"返回修改"}).click();
    await limited.check();
    await screenshot(app,"studio","group-handoff-readonly",page);
    await check({action:"execute",botId:bot.id},true,"原项目目录");
    await screenshot(app,"studio","group-handoff-readonly-preview",page);
    const dispatch=page.waitForRequest(r=>r.method()==="POST" && r.url().endsWith(url+"/work/dispatch"));
    await review.getByRole("button",{name:"确认独立执行"}).click();
    expect((await dispatch).postDataJSON()).toMatchObject({readOnly:true,target:{action:"execute",botId:bot.id}});
    const cards=async()=>(await studio.api<GroupWorkBoard>("GET",url+"/work")).cards;
    await expect.poll(cards,{timeout:20000}).toMatchObject([{ownerId:bot.id,receipt:{action:"execute",state:"delivered"}}]);
    const session=await firstSession(studio,(await cards())[0]!.taskId);
    expect(session.cwd??w.path).toBe(w.path);
    expect(session.options.permission).toBe("read-only");
  } finally {await studio.close();}
});

test("two distinct selected replies can start independent work and a model-led task in the same group", async () => {
  const studio = await launchStudio({mockScript:()=>({kind:"text",text:"已有方案，可以单独执行。"})});
  const { page, app } = studio;
  try {
    const w=await project(studio,"演练分工");
    const first=await createBot(studio,w,"角色设计");
    const second=await createBot(studio,w,"环境设计");
    const group=await studio.api<BotGroup>("POST","/api/bot-groups",{name:"设计小组",memberIds:[first.id,second.id]});
    await page.getByTestId("bot-groups-nav").getByRole("button",{name:group.name,exact:true}).click();
    const room=page.getByRole("region",{name:"Bot 团队"});
    const input=room.getByRole("textbox",{name:"团队消息"});
    await room.getByRole("button",{name:"提及",exact:true}).click();
    await room.getByRole("listbox",{name:"提及"}).getByRole("option",{name:"everyone",exact:true}).click();
    await page.keyboard.insertText("分别提个建议");
    await expect(room.getByRole("status",{name:"本次收件人"})).toContainText("发送给全体 · 2 人");
    await input.press("Enter");
    const options=room.getByRole("button",{name:"更多回复操作"});
    await expect(options).toHaveCount(2,{timeout:30_000});
    const dialog=page.getByRole("dialog",{name:"按这个方案开工"});
    const confirm=page.getByRole("dialog",{name:"核对交办内容"});
    for (const [kind,title] of [["成员独立做","整理角色检查项"],["本地主控","组织场景设计"]] as const) {
      await options.first().click();
      await page.getByRole("menuitem",{name:"按这个方案开工"}).click();
      await dialog.getByLabel("本次要求").fill(title);
      await dialog.getByRole("button",{name:kind,exact:true}).click();
      await dialog.getByRole("button",{name:kind==="本地主控"?/Mock 模型/:/角色设计/}).first().click();
      await dialog.getByRole("button",{name:"预览交办"}).click();
      await expect(confirm.getByText("独立工作树", { exact: true })).toBeVisible();
      await confirm.getByRole("button",{name:kind==="本地主控"?"确认新建主控":"确认独立执行"}).click();
      const card=room.locator(".bot-group-timeline").getByRole("region",{name:"群内任务 · "+title});
      await expect(card).toBeVisible({timeout:30_000});
      await expect.poll(async () => (await studio.api<GroupWorkBoard>("GET", "/api/bot-groups/" + group.id + "/work"))
        .cards.find(c => c.title === title)?.receipt.state, { timeout: 30_000 }).toBe("delivered");
      await expect(card.locator(".gw-receipt-line")).toHaveCount(0);
    }
    const tasks=(await snapshot(studio)).tasks;
    expect(tasks.find(t=>t.title==="整理角色检查项")).toMatchObject({holderBot:{id:first.id}});
    expect(tasks.find(t=>t.title==="组织场景设计")).toMatchObject({lead:true,leadMode:"local"});
    await expect(page.locator(".toast-close")).toHaveCount(0,{timeout:12000});
    await screenshot(app,"studio","bot-group-work-dual",page);
  } finally {await studio.close();}
});

test("group cards distinguish one active owner from a team and respect reduced motion", async () => {
  const studio = await launchStudio();
  const { page, app } = studio;
  try {
    const w = await project(studio, "SuperCards");
    const lead = await createBot(studio, w, "小码");
    const reviewer = await createBot(studio, w, "小测");
    const group = await studio.api<BotGroup>("POST", "/api/bot-groups", { name: "界面设计", memberIds: [lead.id, reviewer.id] });
    const url = "**/api/bot-groups/" + group.id;
    const startedAt = new Date(Date.now() - 195000).toISOString();
    const post: BotGroupPost = { id: "ui", text: "重新设计游戏 UI，先调整主菜单布局。", createdAt: startedAt, targetIds: [], replies: [] };
    const card: GroupWorkBoard["cards"][number] = {
      taskId: "menu", title: "重新设计游戏 UI", workspaceId: w.id, ownerId: lead.id, recipientKey: "menu", sources: [{ postId: post.id }],
      leadControl: { termId: "t", generation: 1, paused: false }, receipt: { taskId: "menu", action: "lead", state: "delivered" },
      work: { taskId: "menu", title: "重新设计游戏 UI", workspaceId: w.id, project: w.name, column: "doing", formalReview: true,
        roles: [], activity: "waiting", status: "等待进展", updatedAt: startedAt },
      steps: [{ taskId: "layout", title: "调整主菜单按钮间距", ownerId: lead.id, activity: "running", status: "执行中",
        live: { sessionId: "live", startedAt, tool: { kind: "edit", status: "completed", file: "MainMenu.tsx", changes: { files: 1, added: 18, removed: 5 } } } }],
    };
    const team = { ...card, taskId: "team", title: "适配窄屏", work: { ...card.work, taskId: "team", title: "适配窄屏" },
      steps: [{ taskId: "css", title: "调整窄屏布局", ownerId: lead.id, activity: "accepted", status: "验收通过" },
        { taskId: "test", title: "检查不同分辨率", ownerId: reviewer.id, activity: "running", status: "执行中",
          live: { sessionId: "verify", startedAt, tool: { kind: "read", status: "running", file: "MainMenu.test.tsx" } } }] } satisfies typeof card;
    await page.route(url + "/posts", r => r.fulfill({ json: [post] }));
    await page.route(url + "/work*", r => r.fulfill({ json: { cards: [card, team], targets: [], projects: [] } }));
    await page.getByTestId("bot-groups-nav").getByRole("button", { name: group.name, exact: true }).click();
    const timeline = page.locator(".bot-group-timeline");
    const single = timeline.getByRole("region", { name: "群内任务 · 重新设计游戏 UI" });
    await expect(single.getByRole("status")).toHaveText("执行中");
    await expect(single.locator(".gw-progress")).toHaveCount(0);
    await expect(single.locator(".gw-single-step")).toContainText("调整主菜单按钮间距");
    await expect(single.locator(".work-live-file")).toContainText("MainMenu.tsx+18 −5");
    const shared = timeline.getByRole("region", { name: "群内任务 · 适配窄屏" });
    await expect(shared.getByRole("status")).toHaveText("协作中");
    await expect(shared.locator("summary")).toContainText("协作进度已验收 1/2");
    await expect(shared.locator(".work-live")).toBeVisible();
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const animation = () => single.locator(".work-levels i").first().evaluate(el => getComputedStyle(el).animationName);
    await expect.poll(animation).toBe("work-level");
    await screenshot(app, "studio", "bot-group-work-live", page);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect.poll(animation).toBe("none");
    await shared.locator("summary").click();
    await expect(shared.locator(".work-live")).toBeHidden();
    await single.getByRole("button",{name:"追加要求"}).click();
    const form=page.getByRole("form",{name:"给主控追加要求"});
    const follow=form.getByRole("textbox");
    const extra="仅检查界面。".repeat(1000)+"禁止发布。";
    await follow.fill(extra);
    await expect(follow).toHaveValue(extra);
    await expect(form.getByRole("alert")).toContainText("已超出 5 个字符");
    await expect(form.getByRole("button",{name:"发送追加要求"})).toBeDisabled();
    await follow.press("Control+End");
    await screenshot(app,"studio","group-handoff-append",page);
    await follow.fill("仅检查界面。禁止发布。");
    await expect(form.getByRole("button",{name:"发送追加要求"})).toBeEnabled();
    await form.getByRole("button",{name:"取消追加"}).click();
  } finally { await studio.close(); }
});

test("manual handoff keeps the same controls for any wording and preserves explicit choices", async () => {
  const studio = await launchStudio({ mockScript: req => ({kind:"text", text:req.lastUserText.includes("你是 阿青。") ?
    "候选方案 A，主要考察移动手感。" : "候选方案 B，主要考察武器手感。" }) });
  try {
    const { page } = studio;
    const w = await project(studio,"群里点名");
    const first = await createBot(studio,w,"阿青");
    const second = await createBot(studio,w,"小游");
    const group = await studio.api<BotGroup>("POST","/api/bot-groups",{name:"原型讨论", memberIds:[first.id, second.id]});
    await page.getByTestId("bot-groups-nav").getByRole("button",{ name:group.name, exact:true }).click();
    const room = page.getByRole("region",{ name:"Bot 团队" });
    const input = room.getByRole("textbox",{name:"团队消息"});
    await room.getByRole("button",{name:"提及",exact:true}).click();
    await room.getByRole("listbox",{name:"提及"}).getByRole("option",{name:"everyone",exact:true}).click();
    await page.keyboard.insertText("先讨论方案，先别开工。");
    await input.press("Enter");
    const adopt = room.getByRole("button",{ name:"更多回复操作" });
    await expect(adopt).toHaveCount(2,{timeout:30000});
    await expect(room.getByText("从这条消息交办")).toHaveCount(1);
    await adopt.first().click();
    await page.getByRole("menuitem",{name:"按这个方案开工"}).click();
    const edit = page.getByRole("dialog",{name:"按这个方案开工"});
    await expect(edit.getByRole("button",{name:/小游/})).toHaveAttribute("aria-pressed","false");
    await edit.getByRole("button",{name:"取消"}).click();
    const ask = "@小游 你来带队，采用第二个方案，先做一场试玩。";
    await input.fill(ask);
    await input.press("Enter");
    const message=room.getByTestId("bot-group-post").filter({hasText:"你来带队"});
    await message.getByRole("button",{name:"从这条消息交办"}).click();
    const member=edit.getByRole("button",{name:/小游/});
    await expect(member).toHaveAttribute("aria-pressed","false");
    await member.click();
    await expect(member).toHaveAttribute("aria-pressed","true");
    const tree=edit.getByRole("checkbox",{name:/使用独立工作树/});
    await expect(tree).toBeChecked();
    await edit.getByLabel("本次要求").fill("请在原项目目录工作，不开工作树。");
    await expect(tree).toBeChecked();
    await tree.uncheck();
    await edit.getByLabel("本次要求").fill(ask);
    await expect(tree).not.toBeChecked();
    await tree.check();
    await expect(edit.getByLabel("本次要求")).toHaveValue(ask);
    await edit.getByRole("button",{name:"选取回复"}).click();
    await edit.getByRole("button",{name:/候选方案 B/}).last().click();
    await page.evaluate(() => document.documentElement.setAttribute("data-theme","light"));
    await edit.getByRole("button",{name:"预览交办"}).click();
    const check = page.getByRole("dialog",{ name:"核对交办内容" });
    await expect(check.locator("pre")).toContainText(ask);
    expect((await check.locator("pre").innerText()).split(ask)).toHaveLength(2);
    await expect(check.locator("pre")).toContainText("候选方案 B");
    await expect(check.locator("pre")).not.toContainText("候选方案 A");
    await screenshot(studio.app,"studio","bot-group-work-named-light",page);
    await check.getByRole("button",{name:"返回修改"}).click();
    await expect(edit.getByLabel("本次要求")).toHaveValue(ask);
    await edit.getByRole("button",{name:"取消"}).click();
    expect((await snapshot(studio)).tasks.filter(t => t.lead)).toHaveLength(0);
  } finally { await studio.close(); }
});
