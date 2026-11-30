import { expect, test } from "@playwright/test";
import type { BotRoutes, Session, SessionItem, StudioBot } from "@amo-studio/protocol";
import { TINY_PNG_BASE64 } from "@amo-studio/testkit";
import { launchStudio, screenshot } from "../support/studio.js";

test("Bot 新聊天识别网址并把添加的图片随首条消息发送", async () => {
  const studio = await launchStudio();
  try {
    const { app, page } = studio;
    const bot = await studio.api<StudioBot>("POST", "/api/bots", {
      name: "同步界面", purpose: "同步设计资源", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true,
    });
    const home = await studio.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    const chats = () => studio.api<Session[]>("GET", `/api/bots/${bot.id}/chats`);
    await page.getByRole("button", { name: "深色模式", exact: true }).click();
    const main = page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true });
    await main.click();
    const sidebar = page.getByRole("complementary", { name: `${bot.name} 的 Bot 侧栏` });
    await sidebar.getByRole("button", { name: "聊天", exact: true }).click();
    const newChat = sidebar.getByRole("button", { name: "新建聊天", exact: true });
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
