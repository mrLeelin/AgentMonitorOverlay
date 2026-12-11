import { expect, test } from "@playwright/test";
import type { PlaneBotJob, Session, SessionItem, StudioBot } from "@amo-studio/protocol";
import { workbench as openBotsWorkbench } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("opens the Bots workbench from the sidebar without a Bots view tab", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    const createBot = (name: string) => studio.api<StudioBot>("POST", "/api/bots", {
      name, purpose: "核对项目改动", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true,
    });
    await createBot("Alpha");
    await createBot("审核员");
    const viewTabs = page.getByRole("navigation", { name: "视图", exact: true }).getByRole("button");
    await expect(viewTabs).toHaveText(["看板", "画布"]);
    await page.getByRole("button", { name: "深色模式", exact: true }).click();
    await openBotsWorkbench(page);
    const workbench = page.getByRole("region", { name: "Bots 工作台" });
    const roster = workbench.getByRole("complementary", { name: "Bot 列表" });
    const alpha = roster.getByRole("button", { name: "Alpha", exact: true });
    const reviewer = roster.getByRole("button", { name: "审核员", exact: true });
    await expect(alpha).toHaveAttribute("aria-pressed", "true");
    await reviewer.click();
    await workbench.getByRole("button", { name: "打开主聊天", exact: true }).click();
    const conversation = page.locator(".bot-workspace-conversation");
    await expect(conversation.getByTestId("thread-head")).toHaveText("审核员");
    await expect(conversation.getByTestId("back")).toHaveCount(0);
    await expect(conversation.getByRole("button", { name: "任务工具", exact: true })).toHaveCount(0);
    await expect(viewTabs).toHaveText(["看板", "画布"]);
    await screenshot(app, "studio", "bot-navigation-chat-dark", page);
    await page.getByTestId("nav-back").click();
    await expect(reviewer).toHaveAttribute("aria-pressed", "true");
    await expect(alpha).toHaveAttribute("aria-pressed", "false");
    await screenshot(app, "studio", "bots-workbench-sidebar-dark", page);
  } finally {
    await studio.close();
  }
});

test("restores the original main chat when the Bot task is archived", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    const bot = await studio.api<StudioBot>("POST", "/api/bots", {
      name: "小鲸鱼", purpose: "处理工单", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true,
    });
    const home = await studio.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    const archive = () => studio.api("POST", `/api/tasks/${home.taskId}/archive`);
    const chats = () => studio.api<Session[]>("GET", `/api/bots/${bot.id}/chats`);
    const nav = page.getByTestId("bots-nav");
    const name = nav.getByRole("button", { name: bot.name, exact: true });
    const restored = async () => {
      await expect(name).toHaveAttribute("aria-current", "true");
      await expect(page.getByRole("textbox", { name: "输入消息" })).toBeVisible();
      expect(await chats()).toMatchObject([{ id: home.id, archivedAt: null }]);
    };

    await archive();
    await name.click();
    await expect(page.getByText("小鲸鱼的聊天任务已归档。", { exact: true })).toBeVisible({ timeout: 5_000 });
    const recovery = page.getByRole("button", { name: "恢复任务并打开主聊天", exact: true });
    await expect(recovery).toBeVisible({ timeout: 5_000 });
    expect((await chats())[0]?.archivedAt).toBeTruthy();
    await screenshot(app, "studio", "bot-main-chat-recovery", page);
    await recovery.click();
    await restored();

    await archive();
    await openBotsWorkbench(page);
    await page.getByRole("region", { name: "Bots 工作台" }).getByRole("button", { name: "恢复任务并打开主聊天", exact: true }).click();
    await restored();
  } finally {
    await studio.close();
  }
});

test("archives and restores a regular Bot chat from its context menu", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    const bot = await studio.api<StudioBot>("POST", "/api/bots", {
      name: "审核员", purpose: "核对项目改动", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true,
    });
    const home = await studio.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    const message = "核对项目中所有界面的运行结果和回归用例，检查设置、登录和多语言界面在不同窗口大小下的布局，记录发现的问题以及可以稳定复现的步骤";
    const chat = await studio.api<Session>("POST", `/api/bots/${bot.id}/chat`, { id: "archive-chat-test", text: message });
    const chats = () => studio.api<Session[]>("GET", `/api/bots/${bot.id}/chats`);
    await page.getByRole("button", { name: "深色模式", exact: true }).click();
    await page.getByTestId("bots-nav").getByRole("button", { name: "审核员", exact: true }).click();
    const panel = page.getByRole("complementary", { name: "审核员 的 Bot 侧栏" });
    await panel.getByRole("button", { name: "聊天", exact: true }).click();
    const list = panel.getByRole("region", { name: "Bot 聊天列表" });
    const chatRow = list.getByRole("button", { name: new RegExp(`^${message.slice(0, 20)}`) });
    const mainRow = list.getByRole("button", { name: /^主聊天/ });
    const menu = page.getByRole("menu", { name: "聊天操作" });
    await expect(chatRow).toBeVisible();
    await expect(list.getByRole("button", { name: "归档聊天", exact: true })).toHaveCount(0);
    await mainRow.click({ button: "right" });
    await expect(menu).toHaveCount(0);
    await chatRow.click();
    await expect(chatRow).toHaveAttribute("aria-current", "true");
    const reply = page.locator(".bot-workspace-conversation").getByText(`MOCK: ${message}`, { exact: true });
    await expect(reply).toBeVisible();
    await expect(list.getByText(`MOCK: ${message}`, { exact: true })).toHaveCount(0);
    const title = chatRow.locator("strong");
    await expect(title).toHaveCSS("text-overflow", "ellipsis");
    await expect(title).toHaveCSS("white-space", "nowrap");
    expect(await title.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
    await chatRow.click({ button: "right" });
    await expect(menu).toBeVisible();
    await chatRow.click({ position: { x: 10, y: 10 } });
    await expect(menu).toHaveCount(0);
    await chatRow.click({ button: "right" });
    const archive = menu.getByRole("menuitem", { name: "归档", exact: true });
    await expect(archive).toBeFocused();
    await screenshot(app, "studio", "bot-chat-archive-action", page);

    await archive.click();
    await expect.poll(async () => (await chats()).find((row) => row.id === chat.id)?.archivedAt).toBeTruthy();
    expect((await chats()).find((row) => row.id === home.id)?.archivedAt).toBeNull();
    await expect(chatRow).toBeHidden();
    await expect(reply).toBeVisible();
    await expect(page.getByText("已归档 · 只读", { exact: true })).toBeVisible();
    await expect(mainRow).toBeVisible();
    await list.getByText("已归档", { exact: true }).click();
    await expect(chatRow).toBeVisible();
    await chatRow.press("Shift+F10");
    const restore = menu.getByRole("menuitem", { name: "恢复", exact: true });
    await expect(restore).toBeFocused();
    await screenshot(app, "studio", "bot-chat-archive-history", page);

    await restore.press("Enter");
    await expect.poll(async () => (await chats()).find((row) => row.id === chat.id)?.archivedAt).toBeNull();
    await expect(chatRow).toHaveAttribute("aria-current", "true");
    await expect(reply).toBeVisible();
    await expect(page.getByRole("textbox", { name: "输入消息" })).toBeVisible();
  } finally {
    await studio.close();
  }
});

test("opens a Plane ticket row in a dedicated page and restores the ticket list", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "交付机器人", purpose: "处理工单", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
    const home = await studio.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    const review: PlaneBotJob = {
      jobId: "NONE-11", botId: bot.id, workspaceId: home.workspaceId, itemId: "NONE-11", botTaskId: home.taskId, botSessionId: home.id,
      item: { number: "NONE-11", title: "查看工程中未暂存的文件个数" }, state: "review", manualIntake: true, mode: "managed", taskId: null,
      rootTaskId: "root-task", useWorktree: false, planHash: "approved-plan", baseCommit: "a".repeat(40),
      project: { name: "示例工程", path: studio.workspace("sample") },
      delivery: { rootTaskId: "root-task", resultId: "submitted-result", state: "submitted", sessionId: null, worktrees: [],
        summary: "广义未暂存合计 44 个，其中已跟踪未暂存 32 个，未跟踪 12 个。统计前后 Git 状态一致。",
        verification: "已核对执行前后的 Git 状态。\n接单基准与执行时的 HEAD 一致。\n已检查已跟踪文件和未跟踪文件。\n未修改项目文件。" },
    };
    const jobs = Array.from({ length: 24 }, (_, index): PlaneBotJob => index === 20 ? review : {
      jobId: `other-${index}`, botId: bot.id, workspaceId: home.workspaceId, itemId: `other-${index}`, botTaskId: home.taskId, botSessionId: home.id,
      item: { number: `DEMO-${index}`, title: `执行工单 ${index}` }, state: "executing", taskId: null,
    });
    await page.route(`**/api/team-board/bots/${bot.id}/jobs*`, (route) => route.fulfill({ json: route.request().url().includes("unfinished=1") ? [] : jobs }));
    await page.getByTestId("bots-nav").getByRole("button", { name: "交付机器人", exact: true }).click();
    const panel = page.getByRole("complementary", { name: "交付机器人 的 Bot 侧栏" });
    await panel.getByRole("button", { name: "工单", exact: true }).click();
    const tickets = panel.getByRole("region", { name: "猩球工单" });
    const row = tickets.getByRole("button", { name: /^NONE-11/ });
    const scroller = panel.locator(".bot-workspace-page");
    await row.scrollIntoViewIfNeeded();
    await row.focus();
    const position = await scroller.evaluate((element) => element.scrollTop);
    expect(position).toBeGreaterThan(0);
    await expect(tickets.getByText("交付摘要", { exact: true })).toHaveCount(0);
    await screenshot(app, "studio", "plane-ticket-list-entry", page);
    await page.keyboard.press("Enter");

    const heading = tickets.getByRole("heading", { name: review.item.title });
    await expect(heading).toBeFocused();
    await expect(row).toBeHidden();
    await expect(page.getByRole("textbox", { name: "输入消息" })).toBeHidden();
    await expect(tickets.getByText(review.delivery!.summary)).toBeVisible();
    await expect(tickets.getByRole("button", { name: "打开专题 Review" })).toBeVisible();
    await expect(tickets.getByRole("button", { name: "查看项目差异" })).toBeVisible();
    expect(await tickets.locator(".plane-bot-delivery-card").evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length)).toBe(2);
    await screenshot(app, "studio", "plane-ticket-detail-wide", page);
    await tickets.getByText("验证记录", { exact: true }).click();
    await expect(tickets.getByText("未修改项目文件。", { exact: false })).toBeVisible();
    await tickets.getByRole("button", { name: "返回工单列表" }).click();
    await expect(row).toBeFocused();
    expect(await scroller.evaluate((element) => element.scrollTop)).toBe(position);
    await expect(page.getByRole("textbox", { name: "输入消息" })).toBeVisible();

    await app.evaluate(({ BrowserWindow }, url) => { BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url)!.setSize(960, 740); }, page.url());
    // 苹果方向 (2026-12-11): under 1000px the left column folds to its icons; opened by hand it stays.
    await page.getByTestId("nav-expand").click();
    await page.getByRole("button", { name: "深色模式", exact: true }).click();
    await row.click();
    await expect(tickets.getByRole("button", { name: "返回工单列表" })).toBeVisible();
    expect(await tickets.locator(".plane-bot-delivery-card").evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length)).toBe(1);
    expect(await scroller.evaluate((element) => element.scrollWidth)).toBe(await scroller.evaluate((element) => element.clientWidth));
    await screenshot(app, "studio", "plane-ticket-detail-narrow", page);
  } finally {
    await studio.close();
  }
});

test("opens the main conversation and keeps Bot tools in the right panel", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    const bot = await studio.api<StudioBot>("POST", "/api/bots", {
      name: "审核员", purpose: "负责审核项目改动", memory: "先核对回归结果", profileId: "codex-mock", workspaceId: null, enabled: true,
    });
    const chats = () => studio.api<Session[]>("GET", `/api/bots/${bot.id}/chats`);
    const bots = () => studio.api<StudioBot[]>("GET", "/api/bots");
    const row = page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true });
    await page.getByRole("button", { name: "深色模式", exact: true }).click();
    await row.click();
    const panel = page.getByRole("complementary", { name: `${bot.name} 的 Bot 侧栏` });
    const tabs = panel.getByRole("navigation", { name: "Bot 页面" });
    await expect(row).toHaveAttribute("aria-current", "true");
    // 机器人卡片一点下去就是选中态，主聊天要等 Host 建好；以前等的是「主聊天」行的选中态，那一行 2026-11-30 去掉了
    await expect.poll(async () => (await chats()).length).toBe(1);
    const [home] = await chats();
    expect(home?.id).toBe((await bots())[0]?.homeSessionId);
    await expect(page.getByTestId("thread-head")).toHaveText(bot.name);
    await expect(page.getByRole("textbox", { name: "输入消息" })).toBeVisible();
    const options = page.getByTestId("session-options");
    await expect(options.getByRole("button", { name: "添加", exact: true })).toBeVisible();
    await expect(options.getByTestId("switch-model")).toHaveCount(0);
    await expect(options.getByTestId("switch-permission")).toHaveCount(0);
    await expect(options.getByRole("button", { name: "更多选项" })).toHaveCount(0);
    await options.getByRole("button", { name: "添加", exact: true }).click();
    await expect(page.getByRole("menuitem", { name: /文件和文件夹/ })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Alt+m");
    await page.keyboard.press("Alt+p");
    await expect(page.getByTestId("options-tray")).toHaveCount(0);
    await expect(page.getByText("开始与 审核员 聊天")).toBeVisible();
    await expect(panel.getByText("还没有事项")).toBeVisible();
    await expect(panel.getByRole("button", { name: /^巡视/ })).toContainText("未启用");
    await expect(panel.getByRole("button", { name: /^整理记忆/ })).toContainText("每天 03:00");
    await screenshot(app, "studio", "bot-workspace-home-dark", page);

    await expect(page.getByRole("button", { name: "让审核员带队" })).toHaveCount(0);
    await row.click({ button: "right" });
    const leadMenu = page.getByRole("menu", { name: "Bot 操作" });
    await screenshot(app, "studio", "bot-lead-topics-menu", page);
    await leadMenu.getByRole("menuitem", { name: "带队专题…", exact: true }).click();
    const leadTopics = page.getByRole("dialog", { name: "审核员 · 带队专题" });
    await expect(leadTopics.getByText("还没有负责的专题。")).toBeVisible();
    await expect(leadTopics.getByRole("button", { name: "让审核员带队" })).toHaveCount(0);
    await screenshot(app, "studio", "bot-lead-topics-dialog", page);
    await leadTopics.getByRole("button", { name: "关闭", exact: true }).click();
    await expect(row).toBeFocused();

    await panel.getByRole("button", { name: "Bot 更多操作" }).click();
    const menu = page.getByRole("menu", { name: "Bot 更多操作" });
    await screenshot(app, "studio", "bot-workspace-menu-dark", page);
    await menu.getByRole("menuitem", { name: "暂停 Bot" }).click();
    await expect(row).toContainText("已暂停");
    await panel.getByRole("button", { name: "Bot 更多操作" }).click();
    await menu.getByRole("menuitem", { name: "继续 Bot" }).click();
    await expect(row).not.toContainText("已暂停");

    await panel.getByRole("button", { name: "Bot 设置", exact: true }).click();
    await expect(panel.getByRole("button", { name: "权限", exact: true })).toBeVisible();
    await screenshot(app, "studio", "bot-workspace-settings-dark", page);
    await panel.getByRole("combobox", { name: "多久算长期未活动" }).selectOption("7");
    await expect.poll(async () => (await bots())[0]?.preferences?.inactiveDays).toBe(7);

    await tabs.getByRole("button", { name: "连接器" }).click();
    await expect(panel.getByText("Webhook 接单")).toBeVisible();
    await tabs.getByRole("button", { name: "文件" }).click();
    const files = panel.getByRole("region", { name: "Bot 文件" });
    await files.getByRole("button", { name: "SOUL.md", exact: true }).click();
    await expect(files.getByRole("region", { name: "文件预览" })).toContainText(bot.purpose);
    await files.getByRole("button", { name: "关闭预览" }).click();
    await screenshot(app, "studio", "bot-workspace-files-dark", page);
    await files.getByRole("button", { name: "内容", exact: true }).click();
    await files.getByRole("searchbox", { name: "搜索文件内容" }).fill("先核对回归结果");
    await expect(files.getByRole("button", { name: "MEMORY.md", exact: true })).toBeVisible();
    await expect(files.getByRole("button", { name: "SOUL.md", exact: true })).toHaveCount(0);

    await tabs.getByRole("button", { name: "聊天", exact: true }).click();
    const chatList = panel.getByRole("region", { name: "Bot 聊天列表" });
    await expect(chatList.getByRole("button", { name: /^主聊天/ })).toHaveAttribute("aria-current", "true");
    await chatList.getByRole("button", { name: "新建聊天" }).click();
    await expect(page.getByText("开始与 审核员 聊天")).toBeVisible();
    expect(await chats()).toHaveLength(1);
    await screenshot(app, "studio", "bot-workspace-new-chat-dark", page);
    await chatList.getByRole("button", { name: /^主聊天/ }).click();
    await expect(chatList.getByRole("button", { name: /^主聊天/ })).toHaveAttribute("aria-current", "true");
    expect(await chats()).toHaveLength(1);
    await chatList.getByRole("button", { name: "新建聊天" }).click();
    await page.getByRole("textbox", { name: "聊天消息" }).fill("检查项目的回归用例");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect.poll(async () => (await chats()).length).toBe(2);
    const conversation = (await chats()).find((session) => session.id !== home?.id)!;
    await expect.poll(async () => (await studio.api<SessionItem[]>("GET", `/api/sessions/${conversation.id}/items`))
      .some((item) => item.type === "user" && item.text.includes("检查项目的回归用例"))).toBe(true);
    expect((await bots())[0]?.homeSessionId).toBe(home?.id);
    const conversationPane = page.locator(".bot-workspace-conversation");
    await expect(conversationPane.getByText("MOCK: 检查项目的回归用例", { exact: true })).toBeVisible();
    const chatRow = chatList.getByRole("button", { name: /检查项目的回归用例/ });
    await expect(chatRow).toHaveAttribute("aria-current", "true");
    const search = chatList.getByRole("searchbox", { name: "搜索聊天和工作者" });
    await expect(chatList.getByText("MOCK: 检查项目的回归用例", { exact: true })).toHaveCount(0);
    await search.fill("MOCK: 检查项目的回归用例");
    await expect(chatRow).toBeVisible();
    await expect(chatList.getByRole("button", { name: /^主聊天/ })).toHaveCount(0);
    await search.clear();
    const head = page.getByTestId("thread-head");
    const composer = page.getByRole("textbox", { name: "输入消息" });
    await expect(head).toHaveText(bot.name);
    await expect(head.locator(".bot-avatar")).toBeVisible();
    await expect(head.getByRole("button")).toHaveCount(0);
    await expect(options.getByTestId("switch-model")).toHaveCount(0);
    await expect(options.getByRole("button", { name: "更多选项" })).toHaveCount(0);
    await expect(page.getByTestId("sessions-expand")).toHaveCount(0);
    await screenshot(app, "studio", "bot-workspace-chats-dark", page);

    await composer.fill("只保存在普通聊天里的草稿");
    await chatList.getByRole("button", { name: /^主聊天/ }).click();
    await expect(head).toHaveText(bot.name);
    await expect(composer).toHaveText("");
    await expect(conversationPane.getByText("检查项目的回归用例", { exact: true })).toHaveCount(0);
    await chatRow.click();
    await expect(composer).toHaveText("只保存在普通聊天里的草稿");
    await composer.fill("只发送到普通聊天的追问");
    await composer.press("Enter");
    await expect(conversationPane.getByText("MOCK: 只发送到普通聊天的追问", { exact: true })).toBeVisible();
    expect((await studio.api<SessionItem[]>("GET", `/api/sessions/${home!.id}/items`))
      .some((item) => item.type === "user" && item.text.includes("普通聊天的追问"))).toBe(false);

    await panel.getByRole("button", { name: "收起 Bot 侧栏" }).click();
    await expect(panel).toHaveCount(0);
    await page.getByRole("button", { name: "展开 Bot 侧栏" }).click();
    await expect(tabs.getByRole("button", { name: "聊天", exact: true })).toHaveAttribute("aria-current", "page");
    await page.getByRole("button", { name: "深色模式", exact: true }).click();
    await tabs.getByRole("button", { name: "主页" }).click();
    await screenshot(app, "studio", "bot-workspace-home-light", page);
    await page.setViewportSize({ width: 960, height: 740 });
    await tabs.getByRole("button", { name: "文件" }).click();
    await expect(files.getByRole("button", { name: "SOUL.md", exact: true })).toBeVisible();
    await screenshot(app, "studio", "bot-workspace-files-narrow", page);
  } finally {
    await studio.close();
  }
});

test("opens a sidebar Plane job when the running Host lacks the job detail route", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "处理大师", purpose: "跟进团队工单", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
    const home = await studio.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    const job: PlaneBotJob = {
      jobId: "job-25", botId: bot.id, workspaceId: home.workspaceId, itemId: "item-25", botTaskId: home.taskId,
      botSessionId: home.id, taskId: null, item: { number: "TALUO-25", title: "第三张初始移动过来的位置还是不对" }, state: "executing", manualIntake: true,
    };
    await page.route("**/api/team-board/bot-attention", (route) => route.fulfill({
      json: [{ id: job.jobId, botName: bot.name, botTaskId: home.taskId, botSessionId: home.id, item: job.item, state: job.state, taskId: null }],
    }));
    const jobsPath = `/api/team-board/bots/${bot.id}/jobs`;
    const detailPath = `${jobsPath}/${job.jobId}`;
    await page.route(`**${detailPath}`, (route) => route.fulfill({
      status: 404, json: { error: { code: "not_found", message: `no route for GET ${detailPath}` } },
    }));
    await page.route(`**${jobsPath}?unfinished=1`, (route) => route.fulfill({
      json: [{ ...job, jobId: "other-job", item: { number: "TALUO-26", title: "另一张工单" } }, job],
    }));
    await page.reload();
    await page.getByRole("button", { name: /处理大师 · 1 张工单/ }).click();
    await page.getByRole("group", { name: "处理大师 的工单" }).getByRole("button", { name: /TALUO-25/ }).click();
    const dialog = page.getByRole("dialog", { name: "Bot 工单" });
    await expect(dialog.getByRole("heading", { level: 2 })).toHaveText("处理大师 · TALUO-25");
    await expect(dialog.getByText(job.item.title, { exact: true })).toBeVisible();
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await screenshot(app, "studio", "plane-bot-sidebar-older-host", page);
  } finally {
    await studio.close();
  }
});

test("shows one Plane job above the Bot composer and prioritizes actionable jobs in a list", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "处理大师", purpose: "跟进团队工单", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true, avatar: "mascot:B1" });
    const home = await studio.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    const job = (number: string, title: string, state: PlaneBotJob["state"]): PlaneBotJob => ({
      jobId: number, botId: bot.id, workspaceId: home.workspaceId, itemId: number, botTaskId: home.taskId,
      botSessionId: home.id, taskId: null, item: { number, title }, state,
    });
    const executing = job("TALUO-13", "补齐 Plane Bot 接单说明", "executing");
    const plan = job("TALUO-12", "对照 AMO Studio 与 Orca 的机器人协作流程并汇总需要继续验证的事项", "awaiting-approval");
    const review = job("TALUO-11", "验证 Bot 请求重试不会重复派发", "review");
    let jobs: PlaneBotJob[] = [{ ...executing, manualIntake: true }];
    await page.route(`**/api/team-board/bots/${bot.id}/jobs*`, (route) => route.fulfill({ json: route.request().url().includes("unfinished=1") ? jobs : [] }));
    await page.getByRole("button", { name: "深色模式", exact: true }).click();
    await page.getByTestId("bots-nav").getByRole("button", { name: "处理大师", exact: true }).click();
    const bar = page.getByTestId("plane-bot-conversation");
    const toggle = bar.getByRole("button", { name: /^猩球工单/ });
    const rows = bar.getByTestId("plane-bot-conversation-job");
    const composerDock = page.locator(".composer-dock");
    const composer = composerDock.locator(".composer-card");
    const expectAboveComposer = async () => {
      await expect(composerDock.getByTestId("plane-bot-conversation")).toBeVisible();
      const ticketBox = await bar.boundingBox();
      const composerBox = await composer.boundingBox();
      expect(ticketBox).not.toBeNull();
      expect(composerBox).not.toBeNull();
      expect(ticketBox!.y + ticketBox!.height).toBeLessThan(composerBox!.y);
      expect(ticketBox!.x).toBeCloseTo(composerBox!.x);
      expect(ticketBox!.width).toBeCloseTo(composerBox!.width);
    };
    await expect(toggle).toHaveCount(0);
    await expect(rows).toHaveCount(1);
    await expect(rows.getByRole("status")).toHaveText("机器人正在处理");
    await expectAboveComposer();
    await screenshot(app, "studio", "plane-bot-single-bottom-dark", page);
    const openJob = rows.first().getByRole("button", { name: "查看工单" });
    await openJob.click();
    const dialog = page.getByRole("dialog", { name: "Bot 工单" });
    await expect(dialog.getByRole("heading", { level: 2 })).toHaveText(`${bot.name} · ${executing.item.number}`);
    await expect(dialog.getByText(executing.item.title, { exact: true })).toBeVisible();
    await dialog.getByLabel("关闭", { exact: true }).click();
    await expect(openJob).toBeFocused();

    jobs = [{ ...review, manualIntake: true }];
    await page.reload();
    await page.getByTestId("bots-nav").getByRole("button", { name: "处理大师", exact: true }).click();
    await expect(rows.getByRole("status")).toHaveText("请到工程中验收");
    await expect(toggle).toHaveCount(0);
    await expect(rows).toHaveAttribute("data-attention", "true");
    await expect(rows.getByRole("button", { name: "验收交付" })).toBeVisible();
    await expectAboveComposer();
    await screenshot(app, "studio", "plane-bot-single-review-dark", page);
    await app.evaluate(({ BrowserWindow }, url) => { BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url)!.setSize(960, 740); }, page.url());
    await page.getByRole("button", { name: "深色模式", exact: true }).click();
    await expectAboveComposer();
    await screenshot(app, "studio", "plane-bot-single-review-light-narrow", page);

    jobs = [executing, plan, review];
    await page.reload();
    // 苹果方向 (2026-12-11): under 1000px the left column folds to its icons; opened by hand it stays.
    await page.getByTestId("nav-expand").click();
    await page.getByTestId("bots-nav").getByRole("button", { name: "处理大师", exact: true }).click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(toggle).toContainText("2 项待处理");
    await expect(rows.getByRole("status")).toHaveText(["计划待确认", "等待人工验收", "Bot 已进入独立工作树"]);
    await expect(rows.first().getByRole("button", { name: "查看计划" })).toBeInViewport();
    await expect(rows.nth(1).getByRole("button", { name: "验收交付" })).toBeInViewport();
    await expect(rows.nth(2).getByRole("button", { name: "查看工单" })).toBeInViewport();
    await screenshot(app, "studio", "plane-bot-jobs-narrow", page);
    await toggle.click();
    await expect(rows.first()).toBeHidden();
    await expect(toggle).toContainText("2 项待处理");

    const question = "TALUO-25 的镜头修复已得到坐标对照，但独立 Unity 工程被基准已有的 Sirenix 编译错误挡住。你希望扩展本单范围，先补齐编辑器编译前置再完成 PlayMode，还是先审阅镜头修复与坐标证据，待编译前置就绪后补测？";
    jobs = [{ ...executing, item: { number: "TALUO-25", title: "第三张初始移动过来的位置还是不对" }, state: "awaiting-user", decisions: [{
      id: "decision-25", sessionId: home.id, taskId: home.taskId, question, options: [], state: "open", answer: null, createdAt: home.updatedAt, answeredAt: null,
    }] }];
    await page.reload();
    await page.getByTestId("nav-expand").click();
    await page.getByTestId("bots-nav").getByRole("button", { name: "处理大师", exact: true }).click();
    const reply = rows.getByRole("button", { name: "答复 Bot" });
    const preview = rows.getByText(question, { exact: true });
    await expectAboveComposer();
    await expect(rows.getByRole("status")).toHaveText("需要你答复或授权");
    for (const width of [960, 1440]) {
      await app.evaluate(({ BrowserWindow }, { url, width }) => { BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url)!.setSize(width, 740); }, { url: page.url(), width });
      await expect(reply).toBeInViewport();
      await expect.poll(() => preview.evaluate((element) => {
        const box = element.getBoundingClientRect();
        const row = element.closest("li")!.getBoundingClientRect();
        return box.left >= row.left && box.right <= row.right && element.scrollWidth <= element.clientWidth;
      })).toBe(true);
      await screenshot(app, "studio", `plane-bot-question-${width}`, page);
    }
    await reply.click();
    await expect(dialog.getByTestId("decision-card").getByText(question, { exact: true })).toBeVisible();
  } finally {
    await studio.close();
  }
});

test("offers a next step when a manually accepted Plane job has a changed baseline", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "公司 Codex", purpose: "跟进团队工单", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
    const home = await studio.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    const baseCommit = "fe7a366ee57d568ca269258316bee6c4f77bbb57";
    const head = "06306d5491000000000000000000000000000000";
    const running: PlaneBotJob = {
      jobId: "job-changed-base", botId: bot.id, workspaceId: home.workspaceId, itemId: "item-27", botTaskId: home.taskId, botSessionId: home.id,
      item: { number: "TALUO-27", title: "第三张初始移动过来的位置还是不对" }, mode: "managed", taskId: null, rootTaskId: "root-27", topicId: "topic-27",
      state: "executing", manualIntake: true, useWorktree: false, baseCommit, planHash: "original-plan", baseDrift: { head, reason: "项目 Git 基准已变化。" },
    };
    let job = running;
    const jobsPath = `/api/team-board/bots/${bot.id}/jobs`;
    const detailPath = `${jobsPath}/${running.jobId}`;
    await page.route("**/api/team-board/bot-attention", (route) => route.fulfill({ json: [{ ...job, id: job.jobId, botName: bot.name }] }));
    await page.route(`**${detailPath}`, (route) => route.fulfill({ status: 404, json: { error: { code: "not_found", message: `no route for GET ${detailPath}` } } }));
    await page.route(`**${jobsPath}?unfinished=1`, (route) => route.fulfill({ json: [job] }));
    await page.route(`**${detailPath}/replan`, async (route) => {
      expect(route.request().postDataJSON()).toEqual({ planHash: "original-plan" });
      job = { ...running, state: "awaiting-approval", baseCommit: head, planHash: "revised-plan", baseDrift: undefined, plan: "在项目原目录复核已提交的镜头修复。",
        reapproval: { baseCommit, planHash: "original-plan", plan: "修复镜头过渡。", workspaceId: home.workspaceId, projectPath: "E:/Fixture/Project", remainingTasks: 0 } };
      await route.fulfill({ json: job });
    });
    await page.route(`**${detailPath}/decision`, async (route) => {
      expect(route.request().postDataJSON()).toMatchObject({ approve: true, planHash: "revised-plan", execution: { baseCommit: head, topic: { topicId: "topic-27" } } });
      job = { ...running, baseCommit: head, planHash: "revised-plan", baseDrift: undefined };
      await route.fulfill({ json: job });
    });
    await page.reload();
    await page.getByRole("button", { name: /公司 Codex · 1 张工单/ }).click();
    const ticket = page.getByRole("group", { name: "公司 Codex 的工单" }).getByRole("button", { name: /TALUO-27/ });
    await expect(ticket).toContainText("基准变化待处理");
    await ticket.click();
    const dialog = page.getByRole("dialog", { name: "Bot 工单" });
    await expect(dialog.getByText("项目基准已变化，需要重新分析", { exact: true })).toBeVisible();
    const replan = dialog.getByRole("button", { name: "按当前提交重新分析" });
    await expect(replan).toBeEnabled();
    await screenshot(app, "studio", "plane-bot-baseline-recovery", page);
    await replan.click();
    await expect(dialog.getByText("在项目原目录复核已提交的镜头修复。", { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "批准新版" }).click();
    await expect(dialog.getByText("机器人正在处理", { exact: true })).toBeVisible();
  } finally {
    await studio.close();
  }
});

test("folds long Markdown purpose and archived Plane jobs in the Bots workbench", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
    const longPurpose = [
      "# 接单小能手",
      "你是 AMO Studio 的「接单小能手」。你负责从接单跟到交付：读懂工单、安排合适的模型执行、处理卡点、验收成果。",
      "## 1. 按任务难度选模型和思考强度",
      "| 任务类型 | 默认安排 | 典型例子 |",
      "| --- | --- | --- |",
      "| 步骤明确、容易核对 | 轻量模型，低思考 | 汇总日志、跑指定测试 |",
      "| 需要跨模块推理 | 强模型，高思考 | 排查难复现故障、架构取舍 |",
    ].join("\n");
    const intake = await studio.api<StudioBot>("POST", "/api/bots", {
      name: "接单小能手", purpose: longPurpose, memory: "", profileId: "codex-mock", workspaceId: null, enabled: true,
    });
    const home = await studio.api<Session>("POST", `/api/bots/${intake.id}/home`, {});
    const jobs: PlaneBotJob[] = [
      {
        jobId: "job-active", botId: intake.id, workspaceId: home.workspaceId, itemId: "item-44", botTaskId: home.taskId, botSessionId: home.id,
        item: { number: "TALUO-44", title: "【AMO 全链路优化复测】装扮收藏三页签切换、货架解锁与重开复用" },
        state: "review", manualIntake: true, taskId: null,
      },
      ...Array.from({ length: 5 }, (_, index): PlaneBotJob => ({
        jobId: `job-arch-${index}`, botId: intake.id, workspaceId: home.workspaceId, itemId: `item-arch-${index}`, botTaskId: home.taskId, botSessionId: home.id,
        item: { number: `TALUO-${43 - index}`, title: `历史已归档复测工单 ${index + 1}` },
        state: "archived", manualIntake: true, taskId: null,
      })),
    ];
    await page.route("**/api/team-board/bot-attention", (route) => route.fulfill({
      json: [{ ...jobs[0]!, id: jobs[0]!.jobId, botName: intake.name }],
    }));
    await page.route(`**/api/team-board/bots/${intake.id}/jobs*`, (route) => route.fulfill({ json: jobs }));
    await page.reload();
    await page.getByRole("button", { name: "深色模式", exact: true }).click();
    await openBotsWorkbench(page);
    const workbench = page.getByRole("region", { name: "Bots 工作台" });
    await workbench.getByRole("complementary", { name: "Bot 列表" }).getByRole("button", { name: "接单小能手", exact: true }).click();

    await expect(workbench.locator(".bots-wb-hero").getByText("待验收", { exact: true })).toBeVisible();
    await expect(workbench.locator(".bots-roster-status-tag[data-state='review']")).toHaveText("待验收");

    const planeJobs = workbench.getByRole("region", { name: "猩球工单" });
    await expect(planeJobs.getByText(/TALUO-44/)).toBeVisible();
    await expect(planeJobs.getByText(/TALUO-43/)).toHaveCount(0);
    await expect(planeJobs.getByRole("button", { name: /已归档工单（5 张）/ })).toBeVisible();
    await screenshot(app, "studio", "bots-workbench-v1-rich", page);

    await planeJobs.getByRole("button", { name: /已归档工单（5 张）/ }).click();
    await expect(planeJobs.getByText(/TALUO-43/)).toBeVisible();

    const expandCharter = workbench.getByRole("button", { name: /^展开完整职责/ });
    await expect(expandCharter).toBeVisible();
    await expandCharter.click();
    const charterDoc = workbench.getByRole("region", { name: "完整职责说明" });
    await expect(charterDoc.locator("table")).toBeVisible();
    await expect(charterDoc.getByText("轻量模型，低思考")).toBeVisible();
    await screenshot(app, "studio", "bots-workbench-v1-charter-open", page);

    await charterDoc.getByRole("button", { name: "全高侧栏阅读", exact: true }).click();
    const sheet = page.getByRole("dialog", { name: "接单小能手 完整职责说明" });
    await expect(sheet.locator("table")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
  } finally {
    await studio.close();
  }
});
