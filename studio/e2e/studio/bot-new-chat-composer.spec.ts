import { expect, test } from "@playwright/test";
import type { BotRoutes, Session, SessionItem, StudioBot } from "@amo-studio/protocol";
import { TINY_PNG_BASE64 } from "@amo-studio/testkit";
import { launchStudio, screenshot } from "../support/studio.js";
import { project } from "../support/bot-lead-local.js";

test("Bot 新聊天收起长职责，首条消息支持提及、搜索文件和插入模板", async () => {
  const studio = await launchStudio();
  try {
    const { app, page } = studio;
    const workspace = await project(studio, "design-demo");
    const purpose = ["# 接单小能手", "跟进工单从接收到交付的全过程，协调执行、处理卡点，并整理验收结果。",
      "## 接单时确认范围", "- 读工单和附件，确认项目、影响范围、交付物与验收标准。", "- 检查已有任务，避免重复安排。",
      "## 拆分与执行", "- 按交付物拆分任务，写清负责人、工作范围和依赖。", "- 可以独立完成的工作并行处理。",
      "## 验收与交付", "复查改动和测试结果，列出还需要人工确认的事项。"].join("\n\n");
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "项目助理", purpose, memory: "", profileId: "codex-mock", workspaceId: workspace.id, enabled: true });
    await studio.api("POST", "/api/prompt-templates", { title: "界面验收", body: "检查窄窗口排版", workspaceId: workspace.id });
    const main = page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true });
    await main.click();
    const sidebar = page.getByRole("complementary", { name: `${bot.name} 的 Bot 侧栏` });
    await sidebar.getByRole("button", { name: "聊天", exact: true }).click();
    const newChat = sidebar.getByRole("button", { name: "新建临时聊天", exact: true });
    await newChat.click();
    const input = page.getByRole("textbox", { name: "聊天消息", exact: true });
    const welcome = page.getByTestId("bot-chat-empty");
    await expect(welcome).toContainText("临时聊天闲置 7 天后自动归档");
    await expect(welcome).not.toContainText("##");
    await expect(welcome).toContainText("跟进工单从接收到交付的全过程");
    await expect(welcome).not.toContainText("复查改动");
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    await screenshot(app, "studio", "bot-chat-start-light", page);
    await welcome.getByRole("button", { name: "查看完整职责" }).click();
    const doc = welcome.getByRole("region", { name: "完整职责说明" });
    await expect(doc.locator(".md-h2")).toHaveCount(3);
    await expect(doc.locator("li")).toHaveCount(4);
    await expect(doc).toHaveCSS("text-align", "left");
    await expect(input).toBeInViewport();
    await screenshot(app, "studio", "bot-chat-purpose-light", page);
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    const resize = (width: number, height: number) => app.evaluate(({ BrowserWindow }, { url, width, height }) => {
      BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url)!.setSize(width, height);
    }, { url: page.url(), width, height });
    await resize(960, 700);
    await expect.poll(() => doc.evaluate((el) => el.clientWidth)).toBeLessThan(460);
    await expect(input).toBeInViewport();
    expect(await doc.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await screenshot(app, "studio", "bot-chat-purpose-dark-narrow", page);
    await welcome.getByRole("button", { name: "收起职责" }).click();
    await screenshot(app, "studio", "bot-chat-start-dark-narrow", page);
    await resize(1440, 900);
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));

    const add = page.getByRole("button", { name: "添加", exact: true });
    await add.click();
    const menu = page.getByRole("menu", { name: "添加", exact: true });
    await expect(menu.getByRole("menuitem", { name: /开工单|让它带队/ })).toHaveCount(0);
    await expect(menu.getByRole("menuitem", { name: /创建任务/ })).toBeEnabled();
    await expect(menu.getByRole("menuitem", { name: /目标模式/ })).toBeDisabled();
    await screenshot(app, "studio", "bot-chat-add-light", page);
    await menu.getByRole("menuitem", { name: /提示词模板/ }).click();
    await page.getByRole("option", { name: /界面验收/ }).click();
    await page.getByRole("button", { name: "粘进输入框" }).click();
    await expect(input).toHaveText("检查窄窗口排版");
    await page.getByRole("button", { name: "提及", exact: true }).click();
    const list = page.getByRole("listbox", { name: "提及" });
    await list.getByRole("option", { name: /design-demo/ }).first().click();
    await expect(input.locator(".mention-token")).toHaveText("@design-demo");
    await main.click();
    await newChat.click();
    await expect(input.locator(".mention-token")).toHaveText("@design-demo");
    await add.click();
    await menu.getByRole("menuitem", { name: /找项目文件/ }).click();
    await page.getByTestId("file-row").filter({ hasText: "sample.txt" }).click();
    await expect(input.locator(".resource-file")).toContainText("sample.txt");
    const post = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/chat"));
    await input.press("Enter");
    const payload = (await post).postDataJSON();
    expect(payload.text).toContain(workspace.id);
    expect(payload.text).toContain("sample.txt");
    expect(payload.text).not.toContain("[[amo:");
    await expect(page.getByRole("textbox", { name: "输入消息", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "提及", exact: true })).toBeVisible();
  } finally { await studio.close(); }
});

test("Bot 新聊天输入 @ 可直接选择另一位 Bot 的目标聊天，不创建空会话", async () => {
  const studio = await launchStudio();
  try {
    const { app, page } = studio;
    const create = (name: string, purpose: string) => studio.api<StudioBot>("POST", "/api/bots", { name, purpose, memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
    const bot = await create("项目助理", "协调任务和跟进交付");
    const reviewer = await create("界面审核员", "检查布局和可读性");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    const sidebar = page.getByRole("complementary", { name: "项目助理 的 Bot 侧栏" });
    await sidebar.getByRole("button", { name: "聊天", exact: true }).click();
    await sidebar.getByRole("button", { name: "新建临时聊天", exact: true }).click();
    const input = page.getByRole("textbox", { name: "聊天消息", exact: true });
    await input.pressSequentially("@");
    await expect(page.getByRole("option", { name: /界面审核员/ })).toBeVisible();
    await screenshot(app, "studio", "bot-chat-mentions-dark", page);
    await input.press("Enter");
    await input.pressSequentially("请审核新布局");
    await input.getByRole("button", { name: "界面审核员，发送设置" }).click();
    await page.getByLabel("目标聊天").selectOption("new");
    await page.keyboard.press("Escape");
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    await sidebar.getByRole("button", { name: "新建临时聊天", exact: true }).click();
    await input.getByRole("button", { name: "界面审核员，发送设置" }).click();
    await expect(page.getByLabel("目标聊天")).toHaveValue("new");
    await page.keyboard.press("Escape");
    await input.press("Enter");
    await expect(page.getByTestId("thread-head").locator(".bot-chat-identity")).toHaveText(reviewer.name);
    expect(await studio.api<Session[]>("GET", "/api/bots/" + bot.id + "/chats")).toHaveLength(1);
    const chats = await studio.api<Session[]>("GET", "/api/bots/" + reviewer.id + "/chats");
    expect(chats).toHaveLength(1);
    expect(chats[0]?.title).toContain("请审核新布局");
  } finally { await studio.close(); }
});

test("Bot 新聊天识别网址并把添加的图片随首条消息发送", async () => {
  const studio = await launchStudio();
  try {
    const { app, page } = studio;
    const bot = await studio.api<StudioBot>("POST", "/api/bots", {
      name: "同步界面", purpose: "同步设计资源", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true,
    });
    const home = await studio.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    const chats = () => studio.api<Session[]>("GET", `/api/bots/${bot.id}/chats`);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    const main = page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true });
    await main.click();
    const sidebar = page.getByRole("complementary", { name: `${bot.name} 的 Bot 侧栏` });
    await sidebar.getByRole("button", { name: "聊天", exact: true }).click();
    const newChat = sidebar.getByRole("button", { name: "新建临时聊天", exact: true });
    await newChat.click();
    const input = page.getByRole("textbox", { name: "聊天消息", exact: true });
    const add = page.getByRole("button", { name: "添加", exact: true });
    const url = "https://example.com/design?node=1";
    await input.fill("参考 ");
    await input.press("End");
    await input.evaluate((el, url) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", url);
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    }, url);
    const link = input.locator(".resource-url");
    await expect.soft(add).toBeVisible({ timeout: 2500 });
    await expect(link).toHaveAttribute("title", url, { timeout: 2500 });

    await add.click();
    const menu = page.getByRole("menu", { name: "添加", exact: true });
    await expect(menu.getByRole("menuitem", { name: /绘图/ })).toBeEnabled();
    await menu.getByRole("menuitem", { name: "文件和文件夹" }).click();
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("menuitem", { name: "选择文件…" }).click();
    await (await chooser).setFiles({ name: "参考图.png", mimeType: "image/png", buffer: Buffer.from(TINY_PNG_BASE64, "base64") });
    const image = input.locator(".resource-image");
    await expect(image).toHaveAttribute("data-state", "ready");
    expect((await chats()).map((session) => session.id)).toEqual([home.id]);

    await main.click();
    await newChat.click();
    await expect(link).toHaveAttribute("title", url);
    await expect(image).toHaveAttribute("data-state", "ready");
    await screenshot(app, "studio", "bot-new-chat-composer-dark", page);

    const posted = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith(`/api/bots/${bot.id}/chat`));
    await input.press("Enter");
    const payload = (await posted).postDataJSON() as BotRoutes["POST /api/bots/:id/chat"]["req"];
    expect(payload.text).toContain(url);
    expect(payload.text).not.toContain("[[amo:");
    expect(payload.attachments).toHaveLength(1);
    await expect(page.getByRole("textbox", { name: "输入消息", exact: true })).toBeVisible();
    const session = (await chats()).find((session) => session.id !== home.id)!;
    const items = () => studio.api<SessionItem[]>("GET", `/api/sessions/${session.id}/items`);
    await expect.poll(async () => (await items()).filter((item) => item.type === "user")).toMatchObject([
      { text: expect.stringContaining(url), images: [{ id: payload.attachments?.[0] }] },
    ]);
    await expect.poll(() => studio.mock!.requests.filter((request) => request.lastUserText.includes(url))).toMatchObject([
      { images: 1 },
    ]);
    const replay = await studio.api<Session>("POST", `/api/bots/${bot.id}/chat`, payload);
    expect(replay.id).toBe(session.id);
    await expect(studio.api("POST", `/api/bots/${bot.id}/chat`, { ...payload, attachments: [] })).rejects.toThrow("请求编号已用于另一条 Bot 消息");
    expect(await chats()).toHaveLength(2);
    expect((await items()).filter((item) => item.type === "user")).toHaveLength(1);
  } finally {
    await studio.close();
  }
});
