import { expect, test } from "@playwright/test";
import type { BotSidebarData, Session, StudioBot } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";

test("temporary chat deadlines follow the Host across the list, header and archive", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    const bot = await studio.api<StudioBot>("POST", "/api/bots", {
      name: "界面设计师", purpose: "检查界面布局与交互细节", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true,
    });
    await studio.api("POST", `/api/bots/${bot.id}/home`, {});
    const message = "检查聊天列表在窄窗口下的显示效果";
    const chat = await studio.api<Session>("POST", `/api/bots/${bot.id}/chat`, { id: "chat-retention", text: message });
    const read = async () => (await studio.api<BotSidebarData>("GET", `/api/bots/sidebar?botId=${bot.id}`)).chatRetention![chat.id]!;
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    const row = page.locator(".bot-workspace-chat-row").filter({ hasText: message });
    await row.click();
    await expect(page.getByTestId("msg-agent").getByText(`MOCK: ${message}`, { exact: true })).toBeVisible();
    await page.mouse.move(100, 150);
    await expect.poll(async () => (await read()).archiveAt).toBeTruthy();
    const date = (stamp: number | string) => new Date(stamp).toLocaleString("zh-CN", {
      year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
    }).replace(/\s+/g, " ");
    const current = async () => (await studio.api<Session[]>("GET", `/api/bots/${bot.id}/chats`)).find(c => c.id === chat.id)!;
    const head = page.locator(".bot-chat-deadline");
    const tip = page.getByRole("tooltip");
    const home = page.locator(".bot-workspace-chat-row").filter({ hasText: "主聊天" });
    const shot = (name: string) => screenshot(app, "studio", "retention-" + name, page);
    await expect(head).toHaveText("7 天后归档");
    await expect(row.locator("time")).toBeVisible();
    await row.hover();
    const deadline = (await read()).archiveAt!;
    await expect(tip.locator("dd")).toHaveText([date((await current()).updatedAt), date(deadline), /^(6 天 23 小时|7 天)$/]);
    await expect(tip).toContainText("右键设为长期保留");
    await shot("after");
    await page.keyboard.press("Escape");
    await expect(tip).toHaveCount(0);
    await head.hover();
    await expect(tip).toContainText(date(deadline));
    await expect(tip).toContainText("点击设为长期保留");
    await shot("header");
    await head.click();
    await expect(head).toHaveText("长期保留");
    await expect(row).toContainText("长期保留");
    await expect(row.locator("svg.lucide-pin")).toBeVisible();
    await expect(head.locator("svg.lucide-pin")).toBeVisible();
    expect(await read()).toEqual({ kept: true });
    await page.getByTestId("toast").getByRole("button", { name: "关闭提示" }).click();
    await shot("kept");
    await home.click();
    await expect(head).toHaveCount(0);
    await row.click();
    await expect(head).toHaveText("长期保留");
    await head.click();
    await expect(head).toHaveText("7 天后归档");
    await page.getByTestId("toast").getByRole("button", { name: "关闭提示" }).click();
    await expect(row.locator("svg.lucide-pin")).toHaveCount(0);
    expect((await read()).archiveAt).toBeGreaterThan(deadline);
    await row.hover();
    await page.getByRole("button", { name: /^归档聊天 · / }).click();
    await page.locator(".bot-workspace-chats summary").filter({ hasText: "已归档" }).click();
    await expect(row).toContainText("7 天后删除");
    await expect(page.getByTestId("session-archived-banner").locator(".bot-chat-deadline")).toHaveText("7 天后自动删除");
    await studio.api("PUT", "/api/data/retention", { taskRetentionDays: 3 });
    await expect(head).toHaveText("3 天后自动删除");
    await expect(row).toContainText("3 天后删除");
    await head.hover();
    await expect(tip.locator("dd")).toHaveText([date((await current()).archivedAt!), date((await read()).deleteAt!), /^(2 天 23 小时|3 天)$/]);
    await shot("archive");
    await studio.api("PUT", "/api/data/retention", { taskRetentionDays: null });
    await expect(head).toHaveText("不自动删除");
    await expect(row).toContainText("不自动删除");
    await page.getByTestId("session-unarchive").click();
    await expect(head).toHaveText("7 天后归档");
    await expect(row.locator("time")).toBeVisible();
    // Only the isolated renderer clock moves. No real chat or Host cleanup timer is advanced.
    const due = (await read()).archiveAt!;
    for (const [hours, label, tone] of [[36, "2 天后归档", "soon"], [3, "3 小时后归档", "urgent"]] as const) {
      await home.click();
      await page.clock.setFixedTime(new Date(due - hours * 3600_000));
      await row.click();
      await expect(head).toHaveText(label);
      await expect(head).toHaveAttribute("data-retention", tone);
      await expect(row.locator("[data-retention]")).toHaveText(label);
      await expect(row.locator("[data-retention]")).toHaveAttribute("data-retention", tone);
      await page.mouse.move(100, 150);
      await row.hover();
      await expect(tip).toContainText(date(due));
      await shot(tone);
    }
    await page.mouse.move(100, 150);
    await app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === url)!.setSize(960, 740), page.url());
    await expect(head).toBeInViewport();
    await expect.poll(() => page.locator(".bot-chat-islands .thread-island-left").evaluate(e => e.scrollWidth <= e.clientWidth)).toBe(true);
    await shot("narrow");
  } finally {
    await studio.close();
  }
});

test("a minute tick updates only the due chat and never invents an archive result", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    const bot = await studio.api<StudioBot>("POST", "/api/bots", {
      name: "排版助手", purpose: "检查排版", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true,
    });
    await studio.api("POST", `/api/bots/${bot.id}/home`, {});
    const create = (text: string) => studio.api<Session>("POST", `/api/bots/${bot.id}/chat`, { id: crypto.randomUUID(), text });
    const due = await create("检查间距");
    const kept = await create("检查字号");
    await studio.api("PUT", `/api/bots/${bot.id}/chats/${kept.id}/keep`, { keep: true });
    await expect.poll(async () => (await studio.api<Session[]>("GET", `/api/bots/${bot.id}/chats`))
      .filter(chat => [due.id, kept.id].includes(chat.id)).every(chat => chat.status !== "running")).toBe(true);
    const data = await studio.api<BotSidebarData>("GET", `/api/bots/sidebar?botId=${bot.id}`);
    await page.clock.install({ time: new Date(data.chatRetention![due.id]!.archiveAt! - 110_000) });
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    const rows = page.locator(".bot-workspace-chat-row");
    const first = rows.filter({ hasText: "检查间距" });
    const second = rows.filter({ hasText: "检查字号" });
    const header = page.locator(".bot-chat-deadline");
    await second.click();
    await expect(header).toHaveText("长期保留");
    await first.click();
    for (const label of ["2 分钟后归档", "1 分钟后归档", "待归档"]) {
      if (label !== "2 分钟后归档") await page.clock.fastForward(60_000);
      await expect(header).toHaveText(label);
      await expect(first.locator(".employee-activity")).toHaveText(label);
      await expect(first.locator("svg.lucide-pin")).toHaveCount(0);
      await expect(second.locator(".employee-activity")).toHaveText("长期保留");
      await expect(second.locator("svg.lucide-pin")).toBeVisible();
    }
    await page.mouse.move(100, 150);
    await first.hover();
    await expect(page.getByRole("tooltip")).toContainText("已到期，等待后台处理");
    await expect(page.getByTestId("session-archived-banner")).toHaveCount(0);
  } finally {
    await studio.close();
  }
});
