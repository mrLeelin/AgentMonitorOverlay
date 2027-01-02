import { defaultScript } from "@amo-studio/testkit";
import { expect, test } from "@playwright/test";
import type { BotHomeWorkPreview, DeliveryTimelineEntry, Session, SessionItem, TaskResult } from "@amo-studio/protocol";
import { createBot, firstSession, project, snapshot, workflow } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("temporary chat header archives only the displayed conversation and allows restoring it", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  try {
    const { page, app } = studio;
    const bot = await createBot(studio, await project(studio, "工作台"), "设计助手");
    const path = "/api/bots/" + bot.id;
    const home = await studio.api<Session>("POST", path + "/home", {});
    const messages = ["核对聊天列表", "检查弹窗布局"] as const;
    const chats = await Promise.all(messages.map((text, i) => studio.api<Session>("POST", path + "/chat", { id: "header-archive-" + i, text })));
    const header = page.getByTestId("thread-head");
    const right = header.locator(".thread-island-right");
    const archive = right.getByRole("button", { name: "归档临时聊天", exact: true });
    await page.setViewportSize({ width: 1520, height: 900 });
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    await expect(header).toContainText("主聊天");
    await expect(archive).toHaveCount(0);
    const list = page.getByRole("region", { name: "Bot 聊天列表" });
    const archived = async () => {
      const sessions = await studio.api<Session[]>("GET", path + "/chats");
      return [home, ...chats].map(chat => sessions.find(s => s.id === chat.id)?.archivedAt);
    };
    for (const [i, text] of messages.entries()) {
      await list.locator(".bot-workspace-chat-row").filter({ hasText: text }).click();
      await expect(header).toContainText("临时聊天");
      const reply = page.getByTestId("msg-agent").getByText("MOCK: " + text, { exact: true });
      await expect(reply).toBeVisible();
      await page.getByRole("button", { name: "收起 Bot 侧栏" }).click();
      if (i === 1) {
        await page.setViewportSize({ width: 960, height: 740 });
        await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
      }
      await page.mouse.move(100, 200);
      await expect(right.getByRole("button", { name: "新聊天", exact: true })).toBeVisible();
      await expect(archive).toBeEnabled();
      await expect(archive.locator("svg.archive-icon")).toBeVisible();
      await expect(archive).toHaveText("归档");
      await expect(archive.locator(".bar-label")).toBeVisible({ visible: i === 0 });
      await expect.poll(() => header.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await screenshot(app, "studio", i ? "chat-header-archive-narrow" : "chat-header-archive-after", page);
      await archive.click();
      await expect.poll(archived).toEqual(i ? [null, null, expect.any(String)] : [null, expect.any(String), null]);
      await expect(archive).toHaveCount(0);
      await expect(page.getByTestId("session-archived-banner")).toContainText("已归档 · 只读");
      await expect(reply).toBeVisible();
      if (!i) await screenshot(app, "studio", "chat-header-archived", page);
      await page.getByTestId("session-unarchive").click();
      await expect.poll(archived).toEqual([null, null, null]);
      await expect(archive).toBeEnabled();
      await expect(reply).toBeVisible();
      await page.getByRole("button", { name: "展开 Bot 侧栏" }).click();
      await list.locator(".bot-workspace-chat-row").filter({ hasText: "主聊天" }).click();
      await expect(header).toContainText("主聊天");
      await expect(archive).toHaveCount(0);
    }
  } finally { await studio.close(); }
});

test("bot chat keeps the original delivery in the transcript and a separate inbox across drafts and conversations", async () => {
  const studio = await launchStudio({ taskSidebar: false, mockScript:r=>r.lastUserText.includes('"单聊意图":true') && JSON.parse(r.lastUserText).本人==="请开发一套完整的商城系统"
    ? {kind:"text",text:'{"action":"assign","kind":"lead","changesAllowed":true}'} : defaultScript(r) });
  try {
    const { app, page } = studio;
    const workspace = await project(studio, "桌面工具");
    const bot = await createBot(studio, workspace, "小禾");
    const path = "/api/bots/" + bot.id;
    const chats = () => studio.api<Session[]>("GET", path + "/chats");
    const home = await studio.api<Session>("POST", path + "/home", {});
    const input = { operationId: "capsules-work", sessionId: home.id, workspaceId: workspace.id, text: "请开发一套完整的商城系统" };
    const preview = await studio.api<BotHomeWorkPreview>("POST", path + "/home-work/resolve", input);
    expect(preview.kind).toBe("lead");
    const { taskId } = await studio.api<{ taskId: string }>("POST", path + "/home-work/dispatch", { ...input, conversationId:preview.conversationId, action: "lead", revision: preview.revision, confirm: true });
    const lead = await firstSession(studio, taskId);
    await expect.poll(async () => (await snapshot(studio)).sessions.find(s => s.id === lead.id)?.status, { timeout: 30000 }).toBe("idle");
    await studio.api("PATCH", "/api/tasks/" + taskId + "/workflow/delivery-mode", { mode: "strict" });
    const report = await studio.api<TaskResult>("POST", "/api/tasks/" + taskId + "/workflow/submit", {
      sessionId: lead.id, summary: "商城首页布局已复核", verification: "已检查各分辨率下的卡片和价格区域",
      acceptanceChecks: [{ criterion: "价格可见", status: "verified", detail: "所有价格均完整显示" }],
    });
    const nav = page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true });
    await nav.click();
    const header = page.getByTestId("thread-head");
    const left = header.locator(".thread-island-left"), right = header.locator(".thread-island-right");
    const inbox = right.getByTestId("delivery-inbox-trigger");
    const card = page.locator(`[data-testid="delivery-chat-card"][data-result-id="${report.id}"]`);
    await expect(left).toContainText("主聊天");
    await expect(left.getByTestId("bot-chat-model").locator(".mark")).toBeVisible();
    await expect(left.locator(".task-model-effort")).toBeVisible();
    await expect(left.getByRole("button", { name: "打开小禾的机器人工位" })).toBeVisible();
    await expect(right.getByTestId("responsibility-open")).toBeVisible();
    await expect(card).toBeVisible({ timeout: 15000 });
    await expect(card.locator(".dc-excerpt")).toHaveText(report.summary);
    await expect(card).toContainText("桌面工具");
    await expect(card).toContainText("商城系统");
    await expect(card).toContainText("待验收");
    await expect(card.getByTestId("root-delivery-quick-return")).toHaveCount(0);
    await expect(page.getByTestId("bot-chat-empty")).toHaveCount(0);
    await expect(inbox).toContainText("1");
    await expect(right.getByTestId("responsibility-open")).toHaveAccessibleName("责任链");
    const original = page.locator(".turn-work-card .bot-delivery-original");
    await expect(original).toHaveCount(1);
    await expect(page.locator(".employee-summary")).toHaveCount(0);
    await original.locator("summary").click();
    await expect(original.getByRole("button", { name: "工作详情" })).toBeVisible();
    await expect(original.getByRole("button", { name: "去验收" })).toHaveCount(0);
    await original.locator("summary").click();
    await screenshot(app, "studio", "bot-capsules-home", page);
    const dialog = page.getByTestId("root-delivery-review-dialog");
    await card.locator(".dc-info strong").click();
    await expect(dialog).toContainText(report.summary);
    const chapters = dialog.getByRole("navigation", { name: "交付章节" });
    await expect(chapters.getByText("核验结果")).toBeVisible();
    await expect(dialog.getByRole("tab", { name: /版本对照.*仅 1 版/ })).toBeDisabled();
    await dialog.getByRole("button",{ name:"增大字号" }).click();
    await expect(dialog.locator(".delivery-size output")).toHaveText("16");
    await screenshot(app,"studio","delivery-reader-chat-card",page);
    await dialog.getByRole("button", { name: "关闭", exact: true }).first().click();
    await expect(dialog).toHaveCount(0);

    const initial = await chats();
    await right.getByRole("button", { name: "新聊天", exact: true }).click();
    const draft = page.getByRole("textbox", { name: "聊天消息", exact: true });
    await draft.fill("请介绍一下配色。");
    await expect(left).toContainText("临时聊天");
    await expect(right.getByRole("button", { name: "归档临时聊天" })).toHaveCount(0);
    await expect(card).toHaveCount(0);
    await expect(inbox).toContainText("1");
    await inbox.click();
    const list = page.getByTestId("delivery-inbox-dialog");
    await list.getByRole("searchbox", { name: "搜索交付" }).fill("不存在的交付");
    await expect(list.getByTestId("delivery-inbox-item")).toHaveCount(0);
    await list.getByRole("searchbox", { name: "搜索交付" }).fill(bot.name);
    await list.getByRole("button", { name: "待验收", exact: true }).click();
    await expect(list.getByTestId("delivery-inbox-item")).toHaveCount(1);
    await screenshot(app, "studio", "bot-capsules-inbox", page);
    await list.getByTestId("delivery-inbox-item").click();
    await expect(dialog).toContainText(report.summary);
    await expect(chapters.getByText("核验结果")).toBeVisible();
    await expect(dialog.getByRole("button",{name:"增大字号"})).toBeVisible();
    await screenshot(app,"studio","delivery-reader-inbox",page);
    await dialog.getByRole("button", { name: "关闭", exact: true }).first().click();
    if (await list.isVisible()) await page.keyboard.press("Escape");
    await expect(draft).toHaveText("请介绍一下配色。");
    expect(await chats()).toHaveLength(initial.length);
    await screenshot(app, "studio", "bot-capsules-draft", page);
    await inbox.click();
    await list.getByTestId("delivery-inbox-locate").press("Enter");
    await expect(list).toHaveCount(0);
    await expect(left).toContainText("主聊天");
    await expect(card).toHaveClass(/md-flash/);
    await expect(card).toBeInViewport();
    await expect(dialog).toHaveCount(0);
    await right.getByRole("button", { name: "新聊天", exact: true }).click();
    await expect(draft).toHaveText("请介绍一下配色。");
    expect(await chats()).toHaveLength(initial.length);
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect.poll(async () => (await chats()).length).toBe(initial.length + 1);
    await expect(page.getByTestId("msg-agent").filter({ hasText: "请介绍一下配色。" }).first()).toBeVisible({ timeout: 20000 });
    await expect(left).toContainText("临时聊天");
    await expect(card).toHaveCount(0);
    await expect(inbox).toContainText("1");
    await page.setViewportSize({ width: 960, height: 740 });
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    await expect.poll(() => header.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await screenshot(app, "studio", "bot-capsules-temporary-light", page);
    await page.getByRole("button", { name: "收起 Bot 侧栏" }).click();
    await left.getByRole("button", { name: /切换聊天/ }).click();
    const sidebar = page.getByRole("region", { name: "Bot 聊天列表" });
    await expect(sidebar.getByRole("searchbox")).toBeFocused();
    await sidebar.getByRole("button", { name: /^主聊天/ }).click();
    await expect(left).toContainText("主聊天");
    await expect(card).toBeVisible();
    expect((await workflow(studio, taskId)).results.find(r => r.id === report.id)).toMatchObject({ state: "submitted" });
    await card.getByRole("button", { name: /查看交付/ }).press("Enter");
    await dialog.getByTestId("root-delivery-modal-accept").click();
    await expect.poll(async () => (await workflow(studio, taskId)).results.find(r => r.id === report.id)).toMatchObject({
      state: "accepted", reviewedBy: "user",
    });
    await expect(inbox).toHaveText("交付记录（1）");
    await expect(card).toContainText(report.botDelivery ? "已采用" : "已验收");
    await expect(card.getByRole("button", { name: "退回修改" })).toHaveCount(0);
    await expect(page.locator(".bot-workspace-panel")).not.toContainText("项待验收", { timeout: 12000 });
    await expect(nav).not.toContainText("待验收", { timeout: 12000 });
    await expect(page.getByTestId("toast").filter({ hasText: "验收通过，任务已完成。" })).toHaveCount(0, { timeout: 12000 });
    await screenshot(app, "studio", "bot-capsules-accepted-light", page);
  } finally { await studio.close(); }
});

test("delivery arrows reveal the exact card through paged chat history and stop following the end", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  const { app, page } = studio;
  try {
    const workspace = await project(studio, "卡牌项目");
    const bot = await createBot(studio, workspace, "小禾");
    const home = await studio.api<Session>("POST", "/api/bots/" + bot.id + "/home", {});
    const at = (n: number) => new Date(Date.parse(home.createdAt) + n * 1000).toISOString();
    const history: SessionItem[] = [];
    // 540 message rows exceed both the 500-item history page and the 400-row rendering budget.
    for (let i = 0; i < 270; ++i) {
      const turnId = "round-" + i;
      const base = { sessionId: home.id, createdAt: at(i * 2), raw: { runtime: "codex" as const, method: "event", turnId } };
      history.push({ ...base, seq: history.length + 1, id: "ask-" + i, type: "user", text: "核对第 " + (i + 1) + " 项功能" });
      history.push({ ...base, seq: history.length + 1, id: "reply-" + i, type: "agent", markdown: "第 " + (i + 1) + " 项已核对。", streaming: false });
    }
    const rows: DeliveryTimelineEntry[] = ["整理卡牌功能清单", "整理项目目录说明"].map((title, i) => ({
      id: "result-" + i, taskId: "work-" + i, sessionId: "worker-" + i, contactSessionId: home.id,
      createdAt: at(i ? 539 : 11), title, project: workspace.name, version: i + 1, bot: { id: bot.id, name: bot.name },
      state: "delivered", latest: true, summary: title, verified: 2, total: 2,
    }));
    await page.route("**/api/responsibility/bot/" + bot.id + "/deliveries", route => route.fulfill({ json: rows }));
    let olderReads = 0;
    await page.route("**/api/sessions/" + home.id + "/items*", route => {
      const params = new URL(route.request().url()).searchParams;
      if (!params.has("tail")) return route.continue();
      if (params.has("before")) ++olderReads;
      const end = Number(params.get("before") ?? history.length + 1);
      return route.fulfill({ json: history.filter(row => row.seq < end).slice(-Number(params.get("tail"))) });
    });
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    const inbox = page.getByTestId("delivery-inbox-trigger");
    const first = page.locator('[data-result-id="result-0"]');
    const last = page.locator('[data-result-id="result-1"]');
    await expect(page.getByTestId("turn-earlier")).toBeVisible();
    await expect(last).toBeInViewport();
    await expect(first).toHaveCount(0);
    await inbox.click();
    await expect(page.getByTestId("delivery-inbox-locate")).toHaveCount(2);
    await screenshot(app, "studio", "delivery-locate-list", page);
    await page.getByRole("button", { name: /在聊天中定位交付卡 · 整理卡牌功能清单/ }).click();
    await expect(first).toHaveClass(/md-flash/);
    await expect(first).toBeInViewport({ ratio: 1 });
    await expect(last).not.toBeInViewport();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await screenshot(app, "studio", "delivery-locate-card");
    await expect(first).not.toHaveClass(/md-flash/);
    await expect(first).toBeInViewport({ ratio: 1 });
    expect(olderReads).toBe(1);
    await inbox.click();
    await page.getByRole("button", { name: /在聊天中定位交付卡 · 整理项目目录说明/ }).click();
    await expect(last).toHaveClass(/md-flash/);
    await expect(last).toBeInViewport({ ratio: 1 });
    await expect(first).not.toBeInViewport();
    expect(olderReads).toBe(1);
  } finally { await studio.close(); }
});
