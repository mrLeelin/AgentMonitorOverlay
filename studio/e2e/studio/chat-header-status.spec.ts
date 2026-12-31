import { expect, test } from "@playwright/test";
import type { Task } from "@amo-studio/protocol";
import { createBot, project } from "../support/bot-lead-local.js";
import { applyDefaultSkin } from "../support/settings.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("task header switches the board column independently of the running session", async () => {
  const studio = await launchStudio({ taskSidebar: false, mockScript: () => ({ kind: "text", text: "已检查布局。", waitMs: 15000 }) });
  try {
    const { app, page } = studio;
    await page.emulateMedia({ colorScheme: "dark" });
    const ws = await project(studio, "桌面工具");
    const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", {
      title: "检查首页布局", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: "检查首页在窄窗口下的布局。" },
    });
    await page.getByTestId("task-card").filter({ hasText: task.title }).click();
    const head = page.getByTestId("thread-head");
    const picker = head.getByTestId("thread-task-status");
    const rail = page.getByTestId("task-status");
    const menu = page.getByTestId("status-menu");
    const checkStatus = async (column: string, label: string, token: string) => {
      await expect(picker).toHaveText(label);
      await expect(picker).toHaveAttribute("data-column", column);
      await expect(rail).toHaveAttribute("data-column", column);
      await expect(picker.locator("svg.lucide-chevron-down")).toBeVisible();
      const dot = picker.locator(".meta-dot");
      await expect(dot).toBeVisible();
      await expect(dot).toHaveAttribute("style", new RegExp(token));
      const expected = await rail.locator(".rail-status-dot").evaluate(el => getComputedStyle(el).backgroundColor);
      await expect(dot).toHaveCSS("background-color", expected);
    };
    await expect(picker).toHaveText("运行中", { timeout: 20000 });
    await checkStatus("doing", "运行中", "--running");
    await screenshot(app, "studio", "chat-status-after", page);
    await picker.click();
    await expect(menu.getByTestId("status-doing")).toHaveAttribute("aria-checked", "true");
    await screenshot(app, "studio", "chat-status-menu", page);
    await page.keyboard.press("ArrowDown");
    await expect(menu.getByTestId("status-review")).toBeFocused();
    await menu.getByTestId("status-review").click();
    await checkStatus("review", "待审阅", "--attention");
    await expect(head.locator(".capsule-session-state")).toHaveText("运行中");
    await page.mouse.move(10, 10);
    await screenshot(app, "studio", "chat-status-review", page);
    await picker.click();
    await expect(menu.getByTestId("status-review")).toHaveAttribute("aria-checked", "true");
    await picker.click();
    await expect(menu).toHaveCount(0);
    await picker.press("Enter");
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(picker).toBeFocused();
    await picker.press("Space");
    await page.keyboard.press("2");
    await checkStatus("doing", "运行中", "--running");
    await rail.click();
    await menu.getByTestId("status-review").click();
    await checkStatus("review", "待审阅", "--attention");
    await page.getByTestId("scope-all").click();
    await page.getByTestId("column-review").getByTestId("task-card").filter({ hasText: task.title }).click();
    await checkStatus("review", "待审阅", "--attention");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设置" });
    await applyDefaultSkin(dialog, "light");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await page.getByTestId("sidebar-toggle").click();
    await expect(rail).toHaveText("待审阅");
    await screenshot(app, "studio", "chat-status-light", page);
    await app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === url)!.setSize(960, 760), page.url());
    await screenshot(app, "studio", "chat-status-narrow", page);
    await expect(picker).toBeInViewport({ ratio: 1 });
    await expect(head.locator(".thread-model-effort")).toBeInViewport({ ratio: 1 });
    expect(await head.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await picker.click();
    await page.keyboard.press("1");
    await expect(picker).toHaveText("待办");
    await expect(rail).toHaveText("待办");
    await picker.click();
    await menu.getByTestId("status-done").click();
    await expect(picker).toHaveText("完成");
    await expect(rail).toHaveText("完成");
  } finally {
    await studio.close();
  }
});

test("bot chat header keeps chat actions separate from task status", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  try {
    const { app, page } = studio;
    await page.emulateMedia({ colorScheme: "dark" });
    const ws = await project(studio, "桌面工具");
    const bot = await createBot(studio, ws, "小禾");
    await studio.api("POST", "/api/bots/" + bot.id + "/home", {});
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    const head = page.getByTestId("thread-head");
    await expect(head.getByRole("button", { name: "新聊天" })).toBeVisible();
    await expect(head.locator(".bot-chat-state, .capsule-session-state, .thread-status-picker")).toHaveCount(0);
    await expect(head.getByTestId("responsibility-open")).toBeVisible();
    await screenshot(app, "studio", "bot-status-after", page);
    await head.getByRole("button", { name: "新聊天" }).click();
    await expect(head).toContainText("临时聊天");
    await expect(head.locator(".bot-chat-state, .capsule-session-state, .thread-status-picker")).toHaveCount(0);
  } finally {
    await studio.close();
  }
});
