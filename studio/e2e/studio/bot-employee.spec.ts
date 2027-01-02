import { test, expect } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultScript } from "@amo-studio/testkit";
import type { BotWorkBoard, StudioBot, Task, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";
import { appointment, firstSession, items, project as gitProject, resultIn, submitMessage, workbench, workflow } from "../support/bot-lead-local.js";
import { submitLegacyCommission } from "../support/legacy-commission.js";
import { assign, composerModel } from "../support/bot-composer.js";

test("personal work links the original card and creates a topic task only on send", async () => {
  const studio = await launchStudio();
  const { page, app } = studio;
  try {
    const project = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Jellybean") });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "小白", purpose: "关注项目进展，及时告诉我需要决定的事情。", memory: "", profileId: "codex-mock", workspaceId: project.id, enabled: true });
    const create = async (title: string) => (await studio.api<{ task: Task }>("POST", "/api/tasks", { workspaceId: project.id, title, column: "doing" })).task;
    const task = await create("背包重构 · 客户端联调");
    const other = await create("邮件系统 · 验证旧存档");
    const board = () => studio.api<BotWorkBoard>("GET", `/api/bots/${bot.id}/work`);
    const report = page.getByRole("region", { name: "任务提醒" });
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    const composer = page.getByRole("textbox", { name: "输入消息" });
    await composer.fill("这条消息还没写完");
    await page.getByTestId("bot-tab-home").click();
    const work = page.getByRole("region", { name: "机器人工作清单" });
    await work.getByText("找任务").click();
    await work.getByRole("searchbox").fill("背包");
    await expect(work.getByText(other.title)).toHaveCount(0);
    await work.getByText(task.title).click();
    await expect(work.getByText("打开原任务", { exact: true })).toBeVisible();
    await expect(work.getByText("设置提醒")).toHaveCount(0);
    await expect(work.getByLabel("提醒时间")).toHaveCount(0);
    const legacyReminder = () => studio.api("POST", "/api/bots/" + bot.id + "/work/follow", { taskId: task.id, when: "review" });
    await legacyReminder();
    await expect(work.getByText("取消提醒")).toBeVisible();
    await work.getByText("取消提醒").click();
    await expect(work.getByText("取消提醒")).toHaveCount(0);
    await expect.poll(async () => (await board()).cards).toEqual([]);
    await work.getByLabel("返回工作清单").click();
    await work.getByText("找任务").click();
    await work.getByText(task.title).click();
    await legacyReminder();
    await expect(work.getByText("取消提醒")).toBeVisible();
    await studio.api("PATCH", `/api/tasks/${task.id}`, { column: "review" });
    await expect(report).toContainText(task.title);
    await expect(report).toContainText("待审阅");
    await expect(page.locator(".bot-bento-pill")).toContainText("1 条新提醒");
    await expect(page.getByTestId("bots-nav")).toContainText("1 条未读通知");
    await work.getByLabel("返回工作清单").click();
    await work.getByText("找任务").click();
    await report.getByRole("button", { name: "查看提醒" }).click();
    await expect(work.getByText("查找原任务")).toHaveCount(0);
    await expect(work.getByRole("button", { name: "标为已读", exact: true })).toBeEnabled();
    await expect(composer).toHaveText("这条消息还没写完");
    await screenshot(app, "studio", "bot-employee-report", page);
    await report.getByRole("button", { name: "标记提醒已读" }).click();
    await expect(report).toHaveCount(0);
    await expect(work.getByRole("button", { name: "标为已读", exact: true })).toHaveCount(0);
    await page.getByTestId("bot-tab-chats").click();
    await expect(page.locator(".bot-workspace-chat-row").first()).not.toContainText("关联工作");
    await expect(page.locator(".bot-workspace-chat-row").first()).not.toContainText("待审阅");
    await page.getByTestId("bot-tab-memory").click();
    await expect(page.getByText("编辑职责与记忆")).toBeVisible();
    await page.getByTestId("bot-tab-home").click();
    await expect(work.getByRole("button", { name: "交办任务" })).toHaveCount(0);
    await page.getByRole("button", { name: "添加", exact: true }).click();
    const topic = await studio.api<{ id: string }>("POST", "/api/topics", { title: "邮件联调", workspaceIds: [project.id] });
    await page.getByRole("menuitem", { name: /创建任务/ }).click();
    const picker = page.getByRole("dialog", { name: "创建任务" });
    const chip = page.getByRole("button", { name: "创建任务 · 选择专题或项目" });
    await expect(picker).toHaveCount(0);
    await expect(chip).toHaveAttribute("aria-invalid", "true");
    await expect(page.getByRole("button", { name: "发送并创建任务" })).toBeDisabled();
    await composer.press("Enter");
    await expect(composer).toHaveText("这条消息还没写完");
    await screenshot(app, "studio", "bot-assign-required", page);
    await chip.click();
    await picker.getByRole("button", { name: /^项目.*Jellybean/ }).click();
    await expect(picker).toHaveCount(0);
    const chosen = page.getByRole("button", { name: /创建任务 · 项目 · Jellybean/ });
    await chosen.click();
    await expect(picker.getByRole("button", { pressed: true })).toHaveCount(1);
    const popup = (await picker.boundingBox())!;
    expect(popup.y + popup.height).toBeLessThan((await chosen.boundingBox())!.y);
    await screenshot(app, "studio", "bot-assign-picker", page);
    await picker.getByRole("searchbox").fill("邮件");
    await picker.getByRole("button", { name: /邮件联调/ }).click();
    await expect(picker).toHaveCount(0);
    await expect(page.locator(".assign-chip")).toHaveText("专题 · 邮件联调 / " + project.name);
    await expect(composer).toHaveText("这条消息还没写完");
    await expect(work.getByLabel("工作标题")).toHaveCount(0);
    expect((await board()).cards.filter(c => c.origin === "assigned")).toHaveLength(0);
    await composer.fill("核对邮件协议\n只读检查客户端邮件消息，给我一份核对清单。");
    await page.locator(".bot-dispatch-bar").getByRole("checkbox", { name: "本次只读" }).check();
    await screenshot(app, "studio", "bot-assign-chip", page);
    await page.getByRole("button", { name: "发送并创建任务" }).click();
    await expect(work.getByText("核对邮件协议", { exact: true })).toBeVisible();
    await expect(page.locator(".assign-chip")).toHaveCount(0);
    await expect(composer).toHaveText("");
    await page.getByRole("button", { name: "添加", exact: true }).click();
    await page.getByRole("menuitem", { name: /创建任务/ }).click();
    await expect(page.locator(".assign-chip")).toHaveText("专题 · 邮件联调 / " + project.name);
    await expect(picker).toHaveCount(0);
    await screenshot(app, "studio", "bot-assign-remembered", page);
    await page.getByRole("button", { name: "取消创建任务" }).click();
    const rows = (await board()).cards;
    expect(rows.find(c => c.origin === "assigned")?.topic).toBe("邮件联调");
    expect(rows.find(c => c.taskId === task.id)).toMatchObject({ column: "review", follow: { state: "notified", seen: true } });
    expect(rows.filter(c => c.origin === "assigned")).toMatchObject([{ ownerId: bot.id, roles: ["execute"] }]);
    await app.evaluate(({ BrowserWindow }, url) => { BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === url)!.setSize(960, 740); }, page.url());
    await work.getByText("找任务").click();
    await work.getByText(other.title).click();
    await expect(work.getByLabel("提醒时间").locator('option[value="accepted"]')).toHaveCount(0);
    await expect(work.getByText("设置提醒")).toHaveCount(0);
    await expect(work.locator(".employee-row").filter({ hasText: "核对邮件协议" })).toContainText("尚未提交交付");
    await expect.poll(() => work.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await screenshot(app, "studio", "bot-employee-narrow", page);
  } finally { await studio.close(); }
});

test("a multi-project assignment keeps an explicit choice and preserves its draft on revocation", async () => {
  const studio = await launchStudio();
  const { page, app } = studio;
  try {
    const create = (name: string) => studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace(name) });
    const client = await create("Client"), server = await create("Server");
    const createBot = (name: string) => studio.api<StudioBot>("POST", "/api/bots", { name, purpose: "核对项目", memory: "", profileId: "codex-mock", workspaceId: server.id, enabled: true });
    const bot = await createBot("核对员"), other = await createBot("协作者");
    const topic = await studio.api<{ id: string }>("POST", "/api/topics", { title: "双端联调", workspaceIds: [server.id, client.id] });
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    await app.evaluate(({ BrowserWindow }, url) => { BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === url)!.setSize(960, 740); }, page.url());
    const draft = page.getByRole("textbox", { name: "输入消息", exact: true });
    await draft.fill("核对客户端布局");
    await page.getByRole("button", { name: "添加", exact: true }).click();
    await page.getByRole("menuitem", { name: /创建任务/ }).click();
    await page.getByRole("button", { name: "创建任务 · 选择专题或项目" }).click();
    const picker = page.getByRole("dialog", { name: "创建任务" });
    await expect(picker.getByRole("button", { name: /双端联调/ })).toHaveCount(2);
    await screenshot(app, "studio", "bot-assign-multi", page);
    await picker.getByRole("searchbox").fill("双端 client");
    await expect(picker.getByRole("button")).toHaveCount(1);
    await picker.getByRole("button", { name: /双端联调 \/ Client/ }).click();
    await expect(picker).toHaveCount(0);
    await studio.api("PATCH", "/api/topics/" + topic.id, { workspaceIds: [client.id, server.id] });
    await expect(page.locator(".assign-chip")).toHaveText("专题 · 双端联调 / Client");
    await page.getByRole("button", { name: "取消创建任务" }).click();
    await studio.api("PATCH", "/api/workspaces/" + client.id, { allowedBotIds: [other.id] });
    await page.getByRole("button", { name: "添加", exact: true }).click();
    await page.getByRole("menuitem", { name: /创建任务/ }).click();
    await expect(picker).toBeVisible();
    await expect(picker.getByRole("searchbox")).toBeFocused();
    await expect(picker.getByRole("button", { name: /Client/ })).toHaveCount(0);
    await expect(draft).toHaveText("核对客户端布局");
    await expect(page.getByRole("button", { name: "发送并创建任务" })).toBeDisabled();
    await studio.api("PATCH", "/api/workspaces/" + server.id, { allowedBotIds: [other.id] });
    await expect(picker.getByRole("button", { name: /双端联调/ })).toBeDisabled();
    expect((await studio.api<BotWorkBoard>("GET", "/api/bots/" + bot.id + "/work")).cards).toHaveLength(0);
    await screenshot(app, "studio", "bot-assign-revoked", page);
  } finally { await studio.close(); }
});

test("a new chat blocks unassigned messages and can create a project task without a topic", async () => {
  const studio = await launchStudio();
  const { page } = studio;
  try {
    const project = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Solo") });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "小蓝", purpose: "检查项目", memory: "", profileId: "codex-mock", workspaceId: project.id, enabled: true });
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    await page.getByTestId("bot-tab-chats").click();
    await page.getByRole("button", { name: "新建临时聊天", exact: true }).click();
    const chat = page.getByRole("textbox", { name: "聊天消息", exact: true });
    await chat.fill("/");
    await page.getByText("/创建任务", { exact: true }).click();
    await chat.fill("核对文件清单");
    await chat.press("Enter");
    await expect(chat).toHaveText("核对文件清单");
    const chip = page.getByRole("button", { name: "创建任务 · 选择专题或项目" });
    await chip.click();
    const picker = page.getByRole("dialog", { name: "创建任务" });
    await expect(picker.getByRole("searchbox")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(chip).toHaveAttribute("aria-invalid", "true");
    await chip.click();
    await expect(picker.getByLabel("测试范围")).toHaveCount(0);
    await picker.getByRole("button", { name: /Solo/ }).click();
    await expect(picker).toHaveCount(0);
    await page.getByRole("button", { name: "取消创建任务" }).click();
    await page.getByRole("button", { name: "添加", exact: true }).click();
    await page.getByRole("menuitem", { name: /创建任务/ }).click();
    await expect(page.locator(".assign-chip")).toHaveText("项目 · Solo");
    await expect(chat).toHaveText("核对文件清单");
    await page.getByRole("button", { name: "发送并创建任务" }).click();
    await expect.poll(async () => (await studio.api<BotWorkBoard>("GET", `/api/bots/${bot.id}/work`)).cards.map(c => [c.title, c.workspaceId, c.topic ?? null])).toEqual([["核对文件清单", project.id, null]]);
    expect((await studio.api<BotWorkBoard>("GET", `/api/bots/${bot.id}/work`)).cards[0]?.formalReview).toBe(true);
  } finally { await studio.close(); }
});

test("new independent work delivers in its original chat only after an explicit report", async () => {
  const studio = await launchStudio();
  const { page } = studio;
  try {
    const project = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Jellybean") });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "小陈", purpose: "核对文件清单", memory: "", profileId: "codex-mock", workspaceId: project.id, enabled: true });
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    await expect(page.getByRole("textbox", { name: "输入消息" })).toBeVisible();
    const home = await studio.api<{ id: string }>("POST", `/api/bots/${bot.id}/home`, {});
    const { taskId } = await studio.api<{ taskId: string }>("POST", `/api/bots/${bot.id}/work/start`, {
      workspaceId: project.id, sessionId: home.id, title: "核对文件清单", text: "检查三个文件的名称。", operationId: "ordinary-commission",
    });
    const work = async () => (await studio.api<BotWorkBoard>("GET", `/api/bots/${bot.id}/work`)).cards.find(c => c.taskId === taskId);
    await expect.poll(async () => (await work())?.status, { timeout: 30000 }).toBe("尚未提交交付");
    expect((await work())?.formalReview).toBe(true);
    const delivery = page.getByTestId("delivery-chat-card");
    await expect(delivery).toHaveCount(0);
    await expect(page.getByRole("region", { name: "工作汇报" })).toHaveCount(0);
    const session = await firstSession(studio, taskId);
    writeFileSync(join(project.path, "README.md"), "# 项目说明");
    const deliveryBody = [
      "## 项目目录结构说明", "项目分为桌面应用、常驻后台和界面三个部分。下表列出入口文件和适合从这里开始查找的功能。",
      "### 1. 工作区入口",
      "| 文件 | 用途 | 适用场景 |\n| --- | --- | --- |\n| [README.md](./README.md) | 项目说明 | 了解工程结构与启动步骤 |\n| `package.json` | 工作区与脚本 | 查找测试、构建和打包命令 |\n| `AGENTS.md` | 项目协作约定 | 确认提交和验收要求 |",
      "### 2. 各目录的用途",
      "| 目录 | 主要职责 | 代码入口 |\n| --- | --- | --- |\n| `packages/app/` | 启动桌面应用、创建窗口和连接后台 | `src/main.ts` |\n| `packages/host/` | 管理任务、会话和机器人调度 | `src/features/` |\n| `packages/ui/` | 显示看板、聊天和交付面板 | `src/App.tsx` |",
      ...Array.from({ length: 100 }, (_, i) => "**目录 " + (i + 1) + "**　包含该模块的业务实现、测试和使用说明，修改前先核对对应的接口与依赖。"),
      "完整报告结束。",
    ].join("\n\n");
    const payload = { summary: "**三个文件**均已核对", deliveryBody, verification: "检查文件名与用途",
      acceptanceChecks: [{ criterion: "文件清单", status: "verified", detail: "三个名称一致" }] };
    await submitMessage(studio, session.id, "[[mcp: task_submit_result " + JSON.stringify(payload) + "]]");
    const result = await resultIn(studio, taskId, "delivered", 30000);
    expect(result.userReview).toBeUndefined();
    expect(result.deliveryBody).toBe(deliveryBody);
    await expect(delivery).toHaveCount(1);
    await expect(delivery).toHaveAttribute("data-result-id", result.id);
    await expect(delivery).toContainText("已交付");
    await expect(delivery).toContainText("核对文件清单");
    await expect(delivery).toContainText("Jellybean");
    await expect(delivery).toContainText("第 1 版");
    await expect(delivery.locator(".dc-excerpt")).toHaveText("三个文件均已核对");
    await expect(delivery).not.toContainText(/完整报告结束|项目目录结构说明|用这版|组合选稿/);
    await expect(delivery.locator(".md, .root-review-artifacts")).toHaveCount(0);
    await expect(delivery).toContainText("已验证 1 / 1 项");
    await expect(page.locator(".employee-report")).toHaveCount(0);
    await expect(page.locator(".turn-work-card .bot-delivery-original")).toHaveCount(1);
    await screenshot(studio.app, "studio", "rc-1230/independent", page);
    await delivery.evaluate(el => { el.style.width = "310px"; });
    await expect.poll(() => delivery.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await delivery.screenshot({ path: "screenshots/studio/rc-1230/delivery-compact-narrow.png" });
    await delivery.evaluate(el => { el.style.removeProperty("width"); });
    await page.getByTestId("responsibility-open").click();
    const panel = page.getByTestId("responsibility-dialog");
    await expect(panel.getByTestId("responsibility-root")).toHaveCount(1);
    await expect(panel).toContainText("独立执行卡");
    await expect(panel).toContainText("原执行卡");
    await expect(panel.getByRole("button", { name: "进入主控系统" })).toHaveCount(0);
    await screenshot(studio.app, "studio", "rc-1230/independent-tree", page);
    await panel.getByRole("button", { name: "关闭责任链" }).click();
    await delivery.getByRole("button", { name: /查看交付/ }).click();
    const body = page.getByTestId("delivery-body");
    await expect(body.getByRole("table")).toHaveCount(2);
    await expect(body).toContainText("完整报告结束。");
    await expect(body.locator("a.file-link").first()).toHaveAttribute("data-path", /README.md$/);
    await screenshot(studio.app, "studio", "rc-1230/delivery-full-body", page);
    await body.getByText("查看交付摘要").click();
    await expect(body.locator("strong").filter({ hasText: "三个文件" })).toBeVisible();
    await expect(page.getByTestId("root-delivery-review-dialog")).toContainText("已交付");
    await expect(page.getByTestId("root-delivery-modal-accept")).toHaveCount(0);
  } finally { await studio.close(); }
});

test("a legacy commissioned bot submits one real mock delivery and follows the accepted version", async () => {
  const studio = await launchStudio();
  const { page, app } = studio;
  try {
    const project = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Jellybean") });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "小陈", purpose: "独立交付并验证", memory: "", profileId: "codex-mock", workspaceId: project.id, enabled: true });
    const monitor = await studio.api<StudioBot>("POST", "/api/bots", { name: "小白", purpose: "跟进正式验收", memory: "", profileId: "codex-mock", workspaceId: project.id, enabled: true });
    const member = (name: string) => page.getByTestId("bots-nav").getByRole("button", { name, exact: true });
    await member(monitor.name).click();
    await expect(page.getByRole("textbox", { name: "输入消息" })).toBeVisible();
    await member(bot.name).click();
    await expect(page.getByRole("textbox", { name: "输入消息" })).toBeVisible();
    const payload = { summary: "客户端联调完成", verification: "3 份旧存档通过", acceptanceChecks: [{ criterion: "打开背包", status: "verified", detail: "逐个打开旧存档检查" }] };
    const { taskId } = await studio.api<{ taskId: string }>("POST", `/api/bots/${bot.id}/work/start`, {
      workspaceId: project.id, title: "背包联调", text: "核对背包联调记录。", operationId: "test-delivery",
    });
    await submitLegacyCommission(studio, taskId, payload, true);
    await studio.api("POST", `/api/bots/${monitor.id}/work/follow`, { taskId, when: "accepted" });
    await resultIn(studio, taskId, "submitted", 30000);
    const report = page.getByTestId("delivery-chat-card");
    await expect(report).toContainText("背包联调", { timeout: 15000 });
    await expect(page.getByRole("region", { name: "工作汇报" })).toHaveCount(0);
    await page.getByRole("button", { name: "更多工具", exact: true }).click();
    const opening = app.waitForEvent("window");
    await page.getByRole("button", { name: /^Focus/ }).click();
    const focus = await opening;
    const waiting = focus.getByTestId("focus-lead-review");
    await expect(waiting).toHaveCount(1);
    await expect(waiting).toContainText("背包联调");
    await expect(waiting).toContainText("待验收");
    const observer = await studio.api<StudioBot>("POST", "/api/bots", { name: "小青", purpose: "提醒我查看新交付", memory: "", profileId: "codex-mock", workspaceId: project.id, enabled: true });
    await studio.api("POST", `/api/bots/${observer.id}/work/follow`, { taskId, when: "review" });
    await expect(waiting.getByTestId("focus-merged-reminder")).toContainText("提交交付时");
    await expect(focus.getByTestId("focus-bot-reminder")).toHaveCount(0);
    await screenshot(app, "studio", "bot-employee-focus", focus, "focus");
    await waiting.getByRole("button", { name: /背包联调.*待验收/ }).click();
    await expect.poll(() => studio.api("GET", "/api/bot-reminders")).toEqual([]);
    await expect(waiting).toHaveCount(1);
    await page.getByTestId("delivery-chat-card").getByRole("button", { name: /查看交付/ }).click({ timeout: 12000 });
    const delivery = page.getByRole("dialog", { name: "交付与验收" });
    await delivery.getByRole("tab", { name: /诊断与日志/ }).click();
    await expect(delivery.getByText("3 份旧存档通过", { exact: true })).toBeVisible();
    await screenshot(app, "studio", "bot-employee-delivery", page);
    await delivery.getByRole("button", { name: "确认完成", exact: true }).click();
    await resultIn(studio, taskId, "accepted", 15000);
    await expect(waiting).toHaveCount(0);
    await page.keyboard.press("Escape");
    await member(monitor.name).click();
    const reminder = page.getByRole("region", { name: "任务提醒" });
    await expect(reminder).toContainText("验收通过");
    await expect(reminder).toContainText("客户端联调完成");
    await page.getByRole("button", { name: "查看团队总览" }).click();
    const dashboard = page.getByTestId("team-dashboard");
    await expect(dashboard.locator(".team-totals div").last()).toHaveText("今日验收通过1");
    await expect(dashboard.locator(".employee-team button")).toHaveCount(1);
  } finally { await studio.close(); }
});

test("the station's work scope switches preserve other bot settings and limit the directory", async () => {
  const studio = await launchStudio();
  const { page, app } = studio;
  try {
    const first = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Jellybean") });
    await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Other") });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "小林", purpose: "检查提交结果", memory: "", profileId: "codex-mock", workspaceId: first.id, enabled: true });
    const load = () => studio.api<BotWorkBoard>("GET", `/api/bots/${bot.id}/work`);
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    const welcome = page.getByRole("region", { name: "主聊天工作入口" });
    await expect(welcome).toBeVisible();
    await screenshot(app, "studio", "bot-employee-welcome", page);
    await page.getByRole("button", { name: "收起 Bot 侧栏" }).click();
    await welcome.getByText("查找任务").click();
    await expect(page.getByRole("searchbox", { name: "搜索项目和任务" })).toBeVisible();
    await page.getByRole("textbox", { name: "输入消息" }).fill("/");
    await page.getByText("/创建任务", { exact: true }).click();
    const picker = page.getByRole("dialog", { name: "创建任务" });
    await page.getByRole("button", { name: "创建任务 · 选择专题或项目" }).click();
    await picker.getByRole("button", { name: /^项目.*Jellybean/ }).click();
    await expect(page.locator(".assign-chip")).toContainText("Jellybean");
    await page.getByRole("button", { name: "取消创建任务" }).click();
    await expect(page.locator(".assign-chip")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "发送并创建任务" })).toHaveCount(0);
    await welcome.getByRole("button", { name: "查看工作范围" }).click();
    await expect(page.getByLabel("只允许选中的项目")).toBeVisible();
    await expect(page.getByRole("switch", { name: "主聊天直接开工" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByLabel("主聊天模式", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "机器人设置", exact: true }).click();
    const scope = page.getByRole("button", { name: "工作范围与自主工作" });
    await scope.click();
    await expect.poll(async () => (await load()).projects.length).toBe(2);
    await page.getByLabel("只允许选中的项目").check();
    await expect.poll(async () => (await load()).projects.map(p => p.name)).toEqual(["Jellybean"]);
    await page.getByRole("switch", { name: "允许自主工作" }).uncheck();
    await expect.poll(async () => (await studio.api<StudioBot[]>("GET", "/api/bots")).find(b => b.id === bot.id)?.preferences)
      .toMatchObject({ workProjectIds: [first.id], autonomousWork: false });
    await screenshot(app, "studio", "bot-employee-access", page);
    await page.getByLabel("只允许选中的项目").uncheck();
    await expect.poll(async () => (await load()).projects.length).toBe(2);
  } finally { await studio.close(); }
});

test("a watcher continues the original task and the team counts it once", async () => {
  const studio = await launchStudio();
  const { page, app } = studio;
  try {
    const p = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Jellybean") });
    const create = (name: string) => studio.api<StudioBot>("POST", "/api/bots", { name, purpose: "跟进联调", memory: "", profileId: "codex-mock", workspaceId: p.id, enabled: true });
    const lead = await create("小林");
    const follow = await create("小白");
    const { receipt } = await appointment(studio, { source: { kind: "manual" }, intent: "create", operationId: "employee-lead",
      title: "背包重构", workspaceId: p.id, topic: { topicTitle: "客户端" }, botId: lead.id, useWorktree: false, firstMessage: "核对现有范围，先等我补充" });
    const leadSession = await firstSession(studio, receipt.taskId);
    await studio.api("PATCH", `/api/tasks/${receipt.taskId}/workflow/delivery-mode`, { mode: "strict" });
    await studio.api("POST", `/api/bots/${follow.id}/work/follow`, { taskId: receipt.taskId, when: "accepted" });
    await studio.api("POST", `/api/tasks/${receipt.taskId}/notes`, { text: "客户端正在核对兼容范围" });
    await page.getByTestId("bots-nav").getByRole("button", { name: follow.name, exact: true }).click();
    await page.getByTestId("bot-tab-home").click();
    const list = page.getByRole("region", { name: "机器人工作清单" });
    await list.getByText("提醒与自动工作").click();
    await list.getByText("背包重构").click();
    await expect(list).toContainText("客户端正在核对兼容范围");
    await expect(list.getByText("给主控追加要求")).toHaveCount(0);
    await screenshot(app, "studio", "bot-employee-lead", page);
    await list.getByRole("button", { name: "打开原任务" }).click();
    await expect(page.getByTestId("task-title")).toContainText("背包重构");
    const message = "请把旧存档兼容加入客户端验收条件。";
    const input = page.getByRole("textbox", { name: "输入消息", exact: true });
    await input.fill(message);
    await input.press("Enter");
    await expect.poll(async () => (await items(studio, leadSession.id)).some(i => i.type === "user" && i.text.includes(message))).toBe(true);
    await workbench(page);
    await page.locator(".employee-team summary").click();
    await expect(page.locator(".employee-team").getByText("背包重构")).toHaveCount(1);
    await screenshot(app, "studio", "bot-employee-team", page);
    const payload = { summary: "重构范围核对完毕", verification: "旧存档约束已核对",
      acceptanceChecks: [{ criterion: "旧存档兼容", status: "verified", detail: "已核对客户端验收条件" }] };
    await submitMessage(studio, leadSession.id, `[[mcp: task_submit_result ${JSON.stringify(payload)}]]`);
    await resultIn(studio, receipt.taskId, "submitted", 25000);
    await page.getByRole("button", { name: "看板", exact: true }).click();
    await page.getByTestId("scope-all").click();
    const card = page.getByTestId("task-card").filter({ hasText: "背包重构" });
    await card.getByText("验收交付", { exact: true }).click();
    const review = page.getByRole("dialog", { name: "交付与验收" });
    await expect(review).toContainText("总主控交付 · 第 1 版");
    for (const tab of [/看效果/, /查代码/, /诊断与日志/]) await expect(review.getByRole("tab", { name: tab })).toBeVisible();
    await expect(review.getByRole("button", { name: "继续修改", exact: true })).toBeEnabled();
    await expect(review.getByRole("button", { name: "确认完成", exact: true })).toBeEnabled();
  } finally { await studio.close(); }
});

test("a preauthorised follow-up starts only once after a formal acceptance and respects the autonomy switch", async () => {
  const studio = await launchStudio();
  const { page, app } = studio;
  try {
    const project = await gitProject(studio, "Jellybean");
    const create = (name: string) => studio.api<StudioBot>("POST", "/api/bots", { name, purpose: "独立交付", memory: "", profileId: "codex-mock", workspaceId: project.id, enabled: true, executionMode: "read-only", permission: "read-only" });
    const bot = await create("小陈");
    const assistant = await create("小白");
    const editor = await studio.api<StudioBot>("POST", "/api/bots", { name: "小青", purpose: "独立交付", memory: "", profileId: "codex-mock",
      workspaceId: project.id, enabled: true, executionMode: "standard", permission: "workspace-write" });
    const payload = { summary: "接口验收材料", verification: "协议已核对", acceptanceChecks: [{ criterion: "协议", status: "verified", detail: "消息字段齐全" }] };
    const { taskId } = await studio.api<{ taskId: string }>("POST", `/api/bots/${bot.id}/work/start`, {
      workspaceId: project.id, title: "联调接口", text: "核对客户端协议。", operationId: "prerequisite" });
    await submitLegacyCommission(studio, taskId, payload, true);
    const result = await resultIn(studio, taskId, "submitted", 25000);
    const list = page.getByRole("region", { name: "机器人工作清单" });
    const readOnly = list.getByRole("checkbox", { name: "本次只读" });
    const tree = list.getByRole("checkbox", { name: "创建独立工作树" });
    const openFollow = async (worker: StudioBot) => {
      await page.getByTestId("bots-nav").getByRole("button", { name: worker.name, exact: true }).click();
      await page.getByTestId("bot-tab-home").click();
      await list.getByText("找任务").click();
      await list.getByText("联调接口").click();
      await expect(list.getByLabel("提醒时间")).toHaveCount(0);
      await list.getByText("验收后自动开工").click();
      await expect(readOnly).toBeChecked();
      await expect(tree).not.toBeChecked();
    };
    await openFollow(editor);
    await list.getByPlaceholder("填写后续工作", { exact: false }).fill("检查独立工作树中的说明");
    await expect(tree).not.toBeChecked();
    await readOnly.uncheck();
    await expect(tree).toBeChecked();
    await expect(tree).toBeDisabled();
    await expect(list).toContainText("只在独立工作树中操作");
    await screenshot(app, "studio", "tmp-bot-employee-after-isolated", page);
    await readOnly.check();
    await expect(tree).not.toBeChecked();
    await readOnly.uncheck();
    await list.getByPlaceholder("填写后续工作", { exact: false }).fill("给说明补上“只读检查”这一节");
    const writing = page.waitForRequest("**/api/bots/" + editor.id + "/work/follow");
    await list.getByText("授权验收后开工").click();
    expect((await writing).postDataJSON()).toMatchObject({ taskId, when: "accepted", readOnly: false, useWorktree: true });
    await expect(list).toContainText("沿用项目权限 · 独立工作树");
    await openFollow(assistant);
    await expect(readOnly).toBeDisabled();
    await tree.check();
    await expect(list).toContainText("只查看当前提交");
    await list.getByPlaceholder("填写后续工作", { exact: false }).fill("已放弃的自动工作");
    await expect(list.getByText("授权验收后开工")).toBeVisible();
    await list.getByText("验收后自动开工").click();
    await expect(list.getByPlaceholder("填写后续工作", { exact: false })).not.toBeVisible();
    await expect(list.getByRole("button", {name:"设置提醒"})).toHaveCount(0);
    await studio.api("POST", "/api/bots/" + assistant.id + "/work/follow", { taskId, when: "accepted" });
    await expect(list.getByText("取消提醒", { exact:true })).toBeVisible();
    const reminderOnly = (await studio.api<BotWorkBoard>("GET", `/api/bots/${assistant.id}/work`)).cards.find(c => c.taskId === taskId)?.follow;
    expect(reminderOnly?.when).toBe("accepted");
    expect(reminderOnly?.afterAcceptance).toBeUndefined();
    await list.getByText("取消提醒", { exact:true }).click();
    await expect(list.getByText("取消提醒", { exact:true })).toHaveCount(0);
    await list.getByLabel("返回工作清单").click();
    await list.getByText("找任务").click();
    await list.getByText("联调接口").click();
    await list.getByText("验收后自动开工").click();
    await expect(list.getByPlaceholder("填写后续工作", { exact: false })).toHaveValue("");
    await expect(tree).not.toBeChecked();
    await expect(list).toContainText("只查看项目原目录");
    await list.getByPlaceholder("填写后续工作", { exact: false }).fill("根据接口整理客户端核对清单");
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await screenshot(app, "studio", "bot-employee-after", page);
    const request = page.waitForRequest("**/api/bots/" + assistant.id + "/work/follow");
    await list.getByText("授权验收后开工").click();
    expect((await request).postDataJSON()).toMatchObject({ taskId, when: "accepted", afterAcceptance: "根据接口整理客户端核对清单", readOnly: true, useWorktree: false });
    await expect(list.getByText("取消续办和提醒")).toBeVisible();
    await expect(list).toContainText("本次只读 · 项目原目录");
    const autonomous = (enabled: boolean) => studio.api<StudioBot>("PUT", `/api/bots/${assistant.id}`, { changes: { preferences: {
      allowGroupAsk: true, inactiveDays: 7, notifications: { approval: false, completed: false, failed: false }, autonomousWork: enabled,
    } } });
    const rows = async () => (await studio.api<BotWorkBoard>("GET", `/api/bots/${assistant.id}/work`)).cards;
    expect((await autonomous(false)).preferences?.autonomousWork).toBe(false);
    const gate = (await workflow(studio, taskId)).rootReviewGate;
    expect(gate?.nextTasks?.map(task => task.title)).toEqual(["给说明补上“只读检查”这一节"]);
    expect(gate?.continuationIds).toHaveLength(1);
    await studio.api("POST", `/api/tasks/${taskId}/workflow/user-review`, { resultId: result.id, accept: true, review: "同意", continuationIds: gate!.continuationIds });
    await expect(list).toContainText("自主工作已关闭");
    expect((await rows()).filter(c => c.origin === "autonomous")).toHaveLength(0);
    expect((await autonomous(true)).preferences?.autonomousWork).toBe(true);
    await expect.poll(async () => {
      const cards = await rows(), source = cards.find(c => c.taskId === taskId);
      return { successors: cards.filter(c => c.origin === "autonomous").length, activity: source?.activity, report: source?.follow?.report };
    }, { timeout: 15000 }).toEqual({ successors: 1, activity: "accepted", report: expect.stringContaining("已建立后续任务") });
    await expect(page.getByRole("region", { name: "任务提醒" })).toContainText("已建立后续任务");
    await expect(list.getByText("后续任务", { exact: true })).toBeVisible();
    await list.getByText("后续任务", { exact: true }).click();
    const card = (await rows()).find(c => c.origin === "autonomous")!;
    const successor = await firstSession(studio, card.taskId);
    expect(successor.options.permission).toBe("read-only");
    expect(successor.cwd ?? project.path).toBe(project.path);
    expect(card.ownerId).toBe(assistant.id);
    expect(card.prerequisite).toMatchObject({ taskId, title: "联调接口", resultId: result.id, current: true });
    const editorWork = async () => (await studio.api<BotWorkBoard>("GET", "/api/bots/" + editor.id + "/work")).cards.filter(c => c.origin === "autonomous");
    await expect.poll(editorWork, { timeout: 15_000 }).toHaveLength(1);
    const isolated = await firstSession(studio, (await editorWork())[0]!.taskId);
    expect(isolated.options.permission).toBe("workspace-write");
    expect(isolated.cwd).toBeTruthy();
    expect(isolated.cwd).not.toBe(project.path);
  } finally { await studio.close(); }
});

test("a real local home turn can discover and follow by name, then assign while the original chat stays open", async () => {
  let projectId = "";
  let original = "";
  const request = "请在 Jellybean 项目独立整理发布步骤";
  const outputs: string[] = [];
  const studio = await launchStudio({ mockScript: composerModel(({ 本人, 可用项目 }) => 本人 === request
    ? assign(本人, "整理发布步骤", { project: 可用项目.find(project => project.名称 === "Jellybean")?.编号, useWorktree: true })
    : { action: "chat" }, req => {
    if (req.afterToolOutput) {
      outputs.push(req.lastTool?.output ?? "");
      return { kind: "text", text: "本轮工具结果已收到" };
    }
    const tool = (name: string, args: unknown) => defaultScript({ ...req, lastUserText: `[[mcp: ${name} ${JSON.stringify(args)}]]` });
    if (req.lastUserText.includes("看看背包联调")) return tool("bot_work_find", { search: "背包联调" });
    if (req.lastUserText.includes("这张卡变动时告诉我")) return tool("bot_work_follow", { taskId: original, when: "change" });
    return { kind: "text", text: "```amo-plan\n✓ 核对发布分支\n→ 整理发布步骤\n○ 确认回退方案\n```" };
  }) });
  const { page } = studio;
  try {
    const target = await gitProject(studio, "Jellybean");
    projectId = target.id;
    const homeProject = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("HomeProject") });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "助理小青", purpose: "跟进项目", executionMode:"standard", memory: "", profileId: "codex-mock", workspaceId: homeProject.id, enabled: true,
      preferences: { directWork: true, inactiveDays: 7, allowGroupAsk: true, notifications: { approval: false, completed: false, failed: false } } });
    original = (await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "背包联调", workspaceId: projectId, column: "doing" })).task.id;
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    const input = page.getByRole("textbox", { name: "输入消息", exact: true });
    const send = async (message: string, n: number) => {
      await input.fill(message);
      await page.getByRole("button", { name: "发送", exact: true }).click();
      await expect(page.locator(".msg-agent").getByText("本轮工具结果已收到", { exact: true })).toHaveCount(n, { timeout: 15000 });
    };
    const cards = async () => (await studio.api<BotWorkBoard>("GET", `/api/bots/${bot.id}/work`)).cards;
    await expect(page.getByRole("region", { name: "主聊天工作入口" })).toContainText("直接说想问什么");
    await expect(page.locator(".bot-home-work-bar")).toHaveCount(0);
    await screenshot(studio.app, "studio", "bot-employee-direct-work", page);
    await send("帮我看看背包联调", 1);
    expect(outputs[0]).toContain(original);
    expect(await cards()).toHaveLength(0);
    await send("这张卡变动时告诉我", 2);
    expect(await cards()).toHaveLength(0);
    await studio.api("POST", "/api/bots/" + bot.id + "/work/follow", { taskId: original, when: "change" });
    expect(await cards()).toMatchObject([{ taskId: original, follow: { state: "watching" } }]);
    await input.fill(request);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(page.locator(".turn-work-card")).toContainText("Jellybean",{timeout:15000});
    await expect(page.locator(".turn-work-card")).toContainText("独立工作树");
    await expect(page.locator(".bot-home-work-dialog")).toHaveCount(0);
    await expect.poll(async () => (await cards()).filter(c => c.origin === "assigned").length).toBe(1);
    const assigned = (await cards()).filter(c => c.origin === "assigned");
    expect(assigned).toHaveLength(1);
    expect(assigned[0]?.sourceItemId).toBeTruthy();
    expect(assigned[0]?.workspaceId).toBe(projectId);
    const started = await firstSession(studio, assigned[0]!.taskId);
    expect(started.workspaceId).toBe(projectId);
    expect(started.cwd).toBeTruthy();
    expect(started.cwd).not.toBe(target.path);
    expect((await studio.api<StudioBot[]>("GET", "/api/bots")).find(b => b.id === bot.id)?.workspaceId).toBe(homeProject.id);
    await studio.api("POST", `/api/tasks/${original}/notes`, { text: "已完成接口核对，下一步验证旧存档。" });
    await expect(page.getByRole("region", { name: "任务提醒" })).toContainText("下一步验证旧存档");
    const assignment = page.getByRole("article", { name: "工作卡 · 整理发布步骤" });
    await expect(assignment).toBeVisible();
    await expect(assignment).toContainText("本轮步骤 1/3");
    await expect(page.locator(".turn-work-card")).toHaveCount(1);
    await expect(page.getByRole("article", { name: "工作卡 · 背包联调" })).toHaveCount(0);
    await expect(page.getByTestId("turn-fold").filter({ hasText: "已完成" })).toHaveCount(0);
    await expect(page.getByTestId("bots-nav").locator(".bot-nav-work")).toContainText("整理发布步骤");
    await expect(input).toBeEditable();
    await assignment.scrollIntoViewIfNeeded();
    await screenshot(studio.app, "studio", "bot-employee-chat", page);
    await expect.poll(async () => (await cards()).find(c => c.taskId === assigned[0]!.taskId)?.status).toBe("尚未提交交付");
    expect((await cards()).find(c => c.taskId === assigned[0]!.taskId)?.column).toBe("doing");
    await input.fill("不要覆盖这条草稿");
    await expect(assignment.getByRole("button", { name: "追加要求" })).toHaveCount(0);
    await expect(input).toHaveText("不要覆盖这条草稿");
    await assignment.getByRole("button", { name: "查看任务" }).click();
    await expect(page.getByTestId("task-title")).toContainText("整理发布步骤");
    const taskInput = page.getByRole("textbox", { name: "输入消息", exact: true });
    await taskInput.fill("补充检查发布版本");
    await taskInput.press("Enter");
    const originalSession = await firstSession(studio, assigned[0]!.taskId);
    await expect.poll(async () => (await items(studio, originalSession.id)).some(i => i.type === "user" && i.text.includes("补充检查发布版本"))).toBe(true);
  } finally { await studio.close(); }
});

test("running independent work shows a real clock and stops without interrupting the home chat", async () => {
  const studio = await launchStudio({ mockScript: req => req.lastUserText.includes("验证存档") ?
    { kind: "text", text: "核对旧存档数据，验证回退流程。".repeat(12), chunks: 90, delayMs: 210 } : defaultScript(req) });
  const { page, app } = studio;
  try {
    const project = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Jellybean") });
    const create = (name: string, purpose: string) => studio.api<StudioBot>("POST", "/api/bots", {
      name, purpose, memory: "", profileId: "codex-mock", workspaceId: project.id, enabled: true,
    });
    const bot = await create("小白", "客户端开发 · 存档与背包系统");
    const other = await create("小青", "验收跟进");
    const nav = page.getByTestId("bots-nav");
    await nav.getByRole("button", { name: bot.name, exact: true }).click();
    const draft = page.getByRole("textbox", { name: "输入消息", exact: true });
    await draft.fill("下一件事先讨论登录流程");
    const { taskId } = await studio.api<{ taskId: string }>("POST", `/api/bots/${bot.id}/work/start`, {
      workspaceId: project.id, title: "背包系统 · 旧存档兼容", text: "验证存档", operationId: "active-work",
    });
    await studio.api("POST", `/api/bots/${other.id}/work/follow`, { taskId, when: "review" });
    await studio.api("POST", `/api/tasks/${taskId}/notes`, { text: "已核对背包字段，接下来验证旧版存档。" });
    const row = nav.locator(".bot-nav-item").filter({ has: page.getByRole("button", { name: bot.name, exact: true }) });
    await expect(row.locator(".bot-nav-work")).toContainText("刚开始", { timeout: 12000 });
    await page.getByTestId("bot-tab-home").click();
    const list = page.getByRole("region", { name: "机器人工作清单" });
    await expect(list.getByText("已核对背包字段，接下来验证旧版存档。")).toBeVisible();
    await list.getByText("背包系统 · 旧存档兼容").click();
    await screenshot(app, "studio", "bot-employee-running", page);
    await list.getByText("停止执行", { exact: true }).click();
    await list.getByRole("button", { name: "确认", exact: true }).click();
    await expect(list.locator(".employee-row")).toContainText("已中断");
    await expect(draft).toHaveText("下一件事先讨论登录流程");
    await nav.getByRole("button", { name: "查看团队总览" }).click();
    const dashboard = page.getByTestId("team-dashboard");
    await expect(dashboard.locator(".team-attention button")).toHaveCount(1);
    await dashboard.getByRole("article", { name: "小白的工作" }).getByText("查看工作", { exact: false }).click();
    await expect(list).toContainText("背包系统 · 旧存档兼容");
    await page.getByRole("button", { name: "团队总览", exact: true }).click();
    await dashboard.getByRole("article", { name: "小青的工作" }).getByText("聊天").click();
    await expect(page.getByTestId("thread-head").locator(".bot-chat-identity")).toHaveText("小青");
  } finally { await studio.close(); }
});

test("two employees following one task surface a single background report and no extra team workload", async () => {
  const studio = await launchStudio();
  const { page, app } = studio;
  try {
    const p = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Jellybean") });
    const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "旧版兼容核对", workspaceId: p.id, column: "doing" });
    for (const name of ["小林", "小青"]) {
      const bot = await studio.api<StudioBot>("POST", "/api/bots", {
        name, purpose: "跟进客户端联调", memory: "", profileId: "codex-mock", workspaceId: p.id, enabled: true,
      });
      await studio.api("POST", `/api/bots/${bot.id}/work/follow`, { taskId: task.id, when: "review" });
    }
    await expect(page.locator(".bot-nav-work")).toHaveCount(0);
    await studio.api("PATCH", `/api/tasks/${task.id}`, { column: "review" });
    const toasts = page.locator(".toast").filter({ hasText: task.title });
    await expect(toasts).toHaveCount(1);
    await expect(toasts).toContainText("收到提醒");
    await page.getByRole("button", { name: "查看团队总览" }).click();
    const dashboard = page.getByTestId("team-dashboard");
    await expect(dashboard.locator(".team-attention button")).toHaveCount(1);
    await expect(dashboard.locator(".employee-team button")).toHaveCount(0);
    await expect(dashboard.locator(".team-person").first()).toContainText("1 条未读通知");
    await expect(dashboard).not.toContainText("有新回复");
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await app.evaluate(({ BrowserWindow }, url) => { BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === url)!.setSize(960, 720); }, page.url());
    await expect.poll(() => dashboard.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await screenshot(app, "studio", "bot-team-reports-narrow", page);
    await expect(dashboard.locator(".team-attention")).not.toContainText("汇报");
    await dashboard.getByText("查看提醒", { exact: true }).click();
    const list = page.getByRole("region", { name: "机器人工作清单" });
    await expect(list).toContainText(task.title);
    await expect(list.getByRole("button", { name: "标为已读", exact: true })).toBeEnabled();
  } finally { await studio.close(); }
});
