import { expect, test } from "@playwright/test";
import { DEFAULT_BOT_PREFERENCES, type BotWorkBoard, type StudioBot, type Task, type Topic, type Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";
import { legacyWatch } from "../support/legacy-watch.js";
import { composerModel } from "../support/bot-composer.js";

test("ownership, borrowed capabilities and reminders stay separate across chat, station and team", async () => {
  let interpretations = 0;
  const studio = await launchStudio({ mockScript: composerModel(() => {
    interpretations++;
    return { action: "chat" };
  }, () => ({ kind: "text", text: "核对商城界面布局，检查窄屏。".repeat(75), chunks: 200, delayMs: 220 })) });
  const { page, app } = studio;
  try {
    const project = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Shop") });
    const create = (name: string) => studio.api<StudioBot>("POST", "/api/bots", {
      name, purpose: "同步商城设计稿，检查界面布局和视觉效果。", memory: "", profileId: "codex-mock", workspaceId: project.id, enabled: true,
    });
    const a = await create("薄荷"), b = await create("云杉"), c = await create("小橘");
    const board = (bot: StudioBot) => studio.api<BotWorkBoard>("GET", `/api/bots/${bot.id}/work`);
    const { task } = await studio.api<{task:Task}>("POST", "/api/tasks/execute-with-bot", { workspaceId: project.id,
      title: "商城界面", executorBotId: a.id, firstSession: { profileId: "codex-mock", text: "实现商城首页" } });
    for (const member of [b, c]) await studio.api("PATCH", `/api/tasks/${task.id}/capabilities`, { add: member.id });
    await studio.api("POST", `/api/bots/${b.id}/work/follow`, { taskId: task.id, when: "review" });
    const { task: next } = await studio.api<{ task:Task }>("POST", "/api/tasks", { workspaceId: project.id, title: "明日设计稿", column:"todo" });
    await studio.api("POST", `/api/tasks/${next.id}/holder`, { botId: c.id, operationId: "scheduled-bot" });
    await expect.poll(async () => (await board(a)).load.running).toBe(1);
    expect((await board(b)).load).toEqual({ running:0, pending:0, waiting:0 });
    await expect.poll(async () => (await board(c)).load).toEqual({ running:0, pending:1, waiting:0 });
    const nav = page.getByTestId("bots-nav");
    await nav.getByRole("button", { name: b.name, exact:true }).click();
    await expect(page.getByTestId("bot-tab-chats")).toHaveAttribute("aria-current","page");
    const composer = page.getByRole("textbox", { name: "输入消息" });
    await composer.fill("先说说商城界面怎么改");
    await expect(page.getByRole("button", { name: /^(交办任务|让它带队)$/ })).toHaveCount(0);
    await screenshot(app,"studio","bot-simple-chat",page);
    await page.getByRole("button", { name: "添加", exact: true }).click();
    await expect(page.getByRole("menuitem", { name: /让它带队|开工单/ })).toHaveCount(0);
    await page.getByRole("menuitem", { name: /创建任务/ }).click();
    await page.getByRole("button", { name: "创建任务 · 选择专题或项目" }).click();
    await expect(page.getByRole("dialog", { name:"创建任务" })).toBeVisible();
    const dialog = page.getByRole("dialog", { name:"创建任务" });
    const search = dialog.getByRole("searchbox", { name: "搜索专题或项目" });
    await expect(search).toBeFocused();
    await expect(dialog.getByLabel("测试范围")).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: /^(取消|确认)$/ })).toHaveCount(0);
    await search.fill("没有的项目");
    await expect(dialog.getByRole("status")).toContainText("没有匹配");
    await search.fill("shop");
    await screenshot(app,"studio","bot-assign-search",page);
    await search.press("Escape");
    await expect(page.getByRole("button", { name: "发送并创建任务" })).toBeDisabled();
    await page.getByRole("button", { name: "取消创建任务" }).click();
    await expect(composer).toHaveText("先说说商城界面怎么改");
    expect(interpretations).toBe(0);
    await page.getByTestId("bot-tab-home").click();
    const list = page.getByRole("region", { name:"机器人工作清单" });
    await expect(list).toContainText("暂时没有负责的任务");
    await expect(list.locator(".employee-row")).toHaveCount(0);
    await list.getByText("提醒与自动工作").click();
    await expect(list).toContainText(task.title);
    await list.getByText(task.title).click();
    await list.getByText("取消提醒").click();
    await expect.poll(async () => (await board(b)).cards[0]?.roles).toEqual(["member"]);
    await page.getByTestId("bot-tab-memory").click();
    const history = page.getByTestId("bot-collaboration-history");
    await history.locator("summary").click();
    await expect(history).toContainText(task.title);
    await screenshot(app,"studio","bot-simple-profile",page);
    await nav.getByRole("button", { name: "查看团队总览" }).click();
    const dashboard = page.getByTestId("team-dashboard");
    await expect(dashboard.locator(".team-totals > div").nth(1)).toHaveText("工作中1");
    await expect(dashboard.getByRole("article", { name:b.name+"的工作" })).not.toContainText(task.title);
    await expect(dashboard.getByRole("article", { name:c.name+"的工作" })).toContainText(next.title);
    await screenshot(app,"studio","bot-simple-team",page);
    await dashboard.getByRole("article", { name:c.name+"的工作" }).getByText("查看工作", { exact:false }).click();
    await expect(list.locator(".employee-row")).toHaveCount(1);
    await expect(list.locator('[data-section="待开始"]')).toContainText(next.title);
    await expect(list.locator('[data-section="执行中"]')).toHaveCount(0);
    await screenshot(app,"studio","bot-simple-station",page);
    const {task: closed} = await studio.api<{task:Task}>("POST", "/api/tasks", {workspaceId:project.id, title:"已结束的设计任务", column:"todo"});
    await studio.api("POST", `/api/tasks/${closed.id}/holder`, {botId:c.id,operationId:"completed-bot"});
    await expect.poll(async () => (await board(c)).cards.find(row => row.taskId === closed.id)?.roles).toEqual(["execute"]);
    const completed = await studio.api<Task>("PATCH", `/api/tasks/${closed.id}`, {column:"done"});
    expect(completed).toMatchObject({column:"done",holderBot:{id:c.id}});
    await expect.poll(async () => (await board(c)).cards.find(row => row.taskId === closed.id)).toMatchObject({activity:"done",roles:["execute"]});
    await expect(list).toContainText(closed.title, {timeout:5000});
    const filter = list.getByLabel("工作状态筛选");
    await filter.selectOption("最近结束");
    await expect(list.getByText(closed.title)).toBeVisible();
    await expect(list.getByText(next.title)).toHaveCount(0);
    await filter.selectOption("待开始");
    await expect(list.getByText(next.title)).toBeVisible();
    await expect(list.getByText(closed.title)).toHaveCount(0);
    await filter.selectOption("");
    await expect(list.locator(".employee-row")).toHaveCount(2);
    await page.getByTestId("team-station").getByRole("button",{ name:"档案",exact:true }).click();
    await expect(page.getByTestId("team-station").getByText("管理共有和专用技能")).toBeVisible();
  } finally { await studio.close(); }
});

test("existing task reminders and local topic reminders can be cancelled independently without taking the task", async () => {
  const studio = await launchStudio();
  const {page,app} = studio;
  try {
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", {path: studio.workspace("Shop")});
    const bot = await studio.api<StudioBot>("POST", "/api/bots", {name:"小林",purpose:"跟踪变更",enabled:true,profileId:"codex-mock",memory:"",workspaceId:ws.id});
    const topic = await studio.api<Topic>("POST", "/api/topics", {title:"商城测试",workspaceIds:[ws.id]});
    const {task} = await studio.api<{task: Task}>("POST", "/api/tasks", {title:"充值记录",workspaceId:ws.id,topicId:topic.id,column:"todo"});
    const board = () => studio.api<BotWorkBoard>("GET", `/api/bots/${bot.id}/work`);
    const source = page.getByTestId("bots-nav").getByRole("button",{name:bot.name,exact:true});
    const nav = page.getByTestId("scope-topic-" + topic.title);
    await expect(source).toBeVisible();
    await legacyWatch(studio, bot.id, "topic", topic.id);
    await expect(source).toContainText("已设 1 项提醒");
    await nav.click();
    await page.getByTestId("task-card").filter({hasText:task.title}).click();
    const expand = page.getByTestId("sidebar-expand");
    if (await expand.isVisible()) await expand.click();
    await page.getByTestId("sidebar-lead").click();
    const reminder = page.getByTestId("task-reminder");
    await expect(reminder).toHaveCount(0);
    const existing = () => studio.api("POST", "/api/bots/" + bot.id + "/work/follow", { taskId: task.id, when: "done" });
    await existing();
    await reminder.locator("summary").click();
    await expect(reminder.getByLabel("提醒时间")).toHaveCount(0);
    await expect(reminder.getByRole("button",{ name:"设置提醒" })).toHaveCount(0);
    await expect(reminder.getByText("取消提醒")).toBeVisible();
    await expect(page.getByTestId("holder-tag")).toHaveCount(0);
    await screenshot(app,"studio","bot-task-reminder",page);
    await studio.api("PATCH", `/api/bots/${bot.id}`, {enabled:false});
    await expect(reminder).toContainText("已暂停");
    await expect(reminder.getByRole("button",{name:"取消提醒"})).toBeEnabled();
    await screenshot(app,"studio","bot-paused-reminder",page);
    await reminder.getByRole("button",{name:"取消提醒"}).click();
    await expect(reminder).toHaveCount(0);
    expect((await board()).cards).toHaveLength(0);
    await studio.api("PATCH", `/api/bots/${bot.id}`, {enabled:true});
    await existing();
    await reminder.locator("summary").click();
    await expect(reminder.getByText("取消提醒")).toBeVisible();
    await expect(source).toContainText("已设 2 项提醒");
    await source.click();
    await page.getByTestId("bot-tab-home").click();
    const list = page.getByRole("region", {name:"机器人工作清单"});
    await list.getByText(/提醒与自动工作.*2 项提醒/).click();
    await expect(source).toContainText("已设 2 项提醒");
    const local = list.getByTestId("bot-local-reminders");
    await expect(local).toContainText(topic.title);
    await list.getByText(task.title).click();
    await screenshot(app,"studio","bot-reminder-list",page);
    await local.getByText("关闭专题提醒").click();
    await expect(local).toHaveCount(0);
    expect((await board()).cards[0]?.follow?.state).toBe("watching");
    await list.getByText("取消提醒").click();
    await expect.poll(async () => (await board()).cards).toEqual([]);
    // Revocation must not turn a failed reminder into a successful notification when access returns.
    await studio.api("POST", `/api/bots/${bot.id}/work/follow`, { taskId:task.id, when:"done" });
    const scope = (workProjectIds: string[] | null) => studio.api("PUT", `/api/bots/${bot.id}`, {
      changes: {preferences: {...DEFAULT_BOT_PREFERENCES, ...bot.preferences, workProjectIds}},
    });
    await scope([]);
    await expect(list).toContainText("提醒已失效");
    await expect(list).not.toContainText(task.title);
    await scope(null);
    await expect(list.locator(".employee-row")).toContainText(task.title);
    await expect(list.locator(".employee-row")).toContainText("已失效");
    await expect(list.locator(".employee-row")).not.toContainText("已通知");
    await screenshot(app,"studio","bot-expired-reminder",page);
    expect(await studio.api("GET", "/api/bot-requests")).toEqual([]);
  } finally { await studio.close(); }
});

test("two reminder recipients get a single Focus row without additional work or acceptance", async () => {
  const studio = await launchStudio();
  const {page,app} = studio;
  try {
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", {path: studio.workspace("App")});
    const {task} = await studio.api<{task: Task}>("POST", "/api/tasks", { title: "窗口回归", column: "doing", workspaceId: ws.id });
    for (const name of ["小白","小青"]) {
      const bot = await studio.api<StudioBot>("POST", "/api/bots", { name, purpose:"记录工作", enabled:true, profileId:"codex-mock", memory:"",workspaceId:ws.id });
      await studio.api("POST", `/api/bots/${bot.id}/work/follow`, { taskId:task.id, when:"review" });
    }
    await page.getByRole("button", { name: "更多工具", exact: true }).click();
    const opening = app.waitForEvent("window");
    await page.getByRole("button", { name: /^Focus/ }).click();
    const focus = await opening;
    await studio.api("PATCH", `/api/tasks/${task.id}`, { column:"review" });
    const row = focus.getByTestId("focus-bot-reminder");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText(task.title);
    await expect(focus.getByTestId("focus-needs")).toContainText("没有待处理");
    await screenshot(app,"studio","bot-simple-focus",focus,"focus");
    await row.getByRole("button").click();
    await expect(page.getByTestId("task-title")).toContainText(task.title);
    await expect.poll(() => studio.api("GET","/api/bot-reminders")).toEqual([]);
    await expect(row).toHaveCount(0);

    // A reminder coinciding with an unread reply should leave with that reply, not appear a second time.
    const helper = await studio.api<StudioBot>("POST", "/api/bots", {name:"小林",purpose:"提醒我",enabled:true,profileId:"codex-mock",memory:"",workspaceId:ws.id});
    const { task: reply } = await studio.api<{task: Task}>("POST", "/api/tasks", { title:"窄屏布局", workspaceId:ws.id,
      firstSession:{profileId:"codex-mock", text:"核对窄屏布局"} });
    const entry = focus.getByTestId("focus-entry").filter({ hasText: reply.title });
    await expect(entry.getByTestId("focus-done")).toBeVisible();
    await studio.api("POST", `/api/bots/${helper.id}/work/follow`, { taskId:reply.id, when:"review" });
    await expect(focus.getByText(/提交待审阅时/)).toBeVisible();
    await expect(row).toHaveCount(0);
    await entry.getByTestId("focus-done").click();
    await expect.poll(() => studio.api("GET","/api/bot-reminders")).toEqual([]);
    await expect(row).toHaveCount(0);
  } finally { await studio.close(); }
});
