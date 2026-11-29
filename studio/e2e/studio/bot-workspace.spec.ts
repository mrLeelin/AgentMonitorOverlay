import { expect, test } from "@playwright/test";
import type { PlaneBotJob, Session, SessionItem, StudioBot } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";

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
    await page.route(`**/api/team-board/plane/bots/${bot.id}/jobs*`, (route) => route.fulfill({ json: route.request().url().includes("unfinished=1") ? [] : jobs }));
    await page.getByRole("button", { name: "交付机器人 主聊天", exact: true }).click();
    const panel = page.getByRole("complementary", { name: "交付机器人 的 Bot 侧栏" });
    await panel.getByRole("button", { name: "工单", exact: true }).click();
    const tickets = panel.getByRole("region", { name: "Plane 工单" });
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
    const mainRow = page.getByTestId("bots-nav").getByRole("button", { name: `${bot.name} 主聊天`, exact: true });
    const panel = page.getByRole("complementary", { name: `${bot.name} 的 Bot 侧栏` });
    const tabs = panel.getByRole("navigation", { name: "Bot 页面" });
    await expect(mainRow).toHaveAttribute("aria-current", "true");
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
    await screenshot(app, "studio", "bot-lead-topics-dialog", page);
    await leadTopics.getByRole("button", { name: "让审核员带队" }).click();
    const appointment = page.getByTestId("lead-appointment");
    await expect(appointment.getByRole("heading", { name: "建立独立主控任务" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(appointment).toHaveCount(0);
    await expect(leadTopics).toBeVisible();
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
    await expect(mainRow).toHaveAttribute("aria-current", "true");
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
    await expect(chatList.getByText("MOCK: 检查项目的回归用例", { exact: true })).toBeVisible();
    const head = page.getByTestId("thread-head");
    const composer = page.getByRole("textbox", { name: "输入消息" });
    await expect(head).toHaveText(bot.name);
    await expect(head.locator(".bot-avatar")).toBeVisible();
    await expect(head.getByRole("button")).toHaveCount(0);
    await expect(options.getByTestId("switch-model")).toHaveCount(0);
    await expect(options.getByRole("button", { name: "更多选项" })).toHaveCount(0);
    await expect(page.getByTestId("sessions-expand")).toHaveCount(0);
    await screenshot(app, "studio", "bot-workspace-chats-dark", page);

    await page.getByRole("button", { name: "任务工具", exact: true }).click();
    await expect(head.getByTestId("thread-model")).toBeVisible();
    await expect(head.getByRole("button", { name: "会话的更多操作" })).toBeVisible();
    await page.getByRole("button", { name: "收起任务工具", exact: true }).click();
    await expect(head).toHaveText(bot.name);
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
    await page.route(`**/api/team-board/plane/bots/${bot.id}/jobs*`, (route) => route.fulfill({ json: route.request().url().includes("unfinished=1") ? jobs : [] }));
    await page.getByRole("button", { name: "深色模式", exact: true }).click();
    await page.getByRole("button", { name: "处理大师 主聊天", exact: true }).click();
    const bar = page.getByTestId("plane-bot-conversation");
    const toggle = bar.getByRole("button", { name: /^Plane 工单/ });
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
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    await expect(openJob).toBeFocused();

    jobs = [{ ...review, manualIntake: true }];
    await page.reload();
    await page.getByRole("button", { name: "处理大师 主聊天", exact: true }).click();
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
    await page.getByRole("button", { name: "处理大师 主聊天", exact: true }).click();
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
  } finally {
    await studio.close();
  }
});
