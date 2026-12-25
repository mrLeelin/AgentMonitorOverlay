import { expect, test } from "@playwright/test";
import type { StudioBot, Task, Topic, Workspace } from "@amo-studio/protocol";
import { appointment } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("board cards distinguish the current lead or executor from participating bots", async () => {
  const studio = await launchStudio({ mockScript: () => ({ kind: "text", text: "已核对" }) });
  try {
    const { page, app } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
    const topic = await studio.api<Topic>("POST", "/api/topics", { title: "界面验收", workspaceIds: [ws.id] });
    const create = (name: string, avatar: string) => studio.api<StudioBot>("POST", "/api/bots", {
      name, avatar, purpose: "核对界面", memory: "", profileId: "codex-mock", workspaceId: ws.id, enabled: true,
    });
    const mint = await create("薄荷", "mascot:B1");
    const plum = await create("小紫", "mascot:A1");
    const reviewer = await create("多语言界面与排版检查员", "mascot:D1");
    const orange = await create("橘子", "mascot:G1");
    const tea = await create("乌龙", "mascot:H1");
    const { receipt } = await appointment(studio, { operationId: "board-lead", source: { kind: "manual" }, intent: "create",
      title: "统筹首页改版", workspaceId: ws.id, topic: { topicId: topic.id }, botId: mint.id, start: false });
    const base = { workspaceId: ws.id, topicId: topic.id };
    const { task: worker } = await studio.api<{ task: Task }>("POST", "/api/tasks/execute-with-bot", {
      ...base, title: "核对按钮间距", executorBotId: plum.id, firstSession: { profileId: "codex-mock", text: "核对按钮间距" },
    });
    const { task: shared } = await studio.api<{ task: Task }>("POST", "/api/tasks/with-capabilities", {
      ...base, title: "检查亮色主题", capabilityBotIds: [mint.id, plum.id, reviewer.id],
    });
    const { task: plain } = await studio.api<{ task: Task }>("POST", "/api/tasks", { ...base, title: "整理反馈" });
    const change = (taskId: string, patch: { add: string } | { remove: string }) => studio.api("PATCH", `/api/tasks/${taskId}/capabilities`, patch);
    const card = (id: string) => page.locator(`[data-testid="task-card"][data-task-id="${id}"]`);
    const bots = (id: string) => card(id).getByTestId("card-bots");
    const helpers = (id: string) => card(id).getByTestId("card-participants");
    const roster = page.getByRole("region", { name: "任务机器人" });
    await page.getByTestId(`scope-topic-${topic.title}`).click();
    await expect(card(plain.id)).toBeVisible();
    await expect(bots(plain.id)).toHaveCount(0);
    await expect(bots(receipt.taskId)).toHaveText("薄荷");
    await expect(bots(worker.id)).toHaveText("小紫");
    await expect(bots(shared.id)).toHaveText("薄荷+2");
    await expect(bots(receipt.taskId).locator(".card-bot-role svg")).toHaveClass(/lucide-zap/);
    await expect(bots(worker.id).locator(".card-bot-role svg")).toHaveClass(/lucide-zap/);
    await expect(bots(shared.id).locator(".card-bot-role svg")).toHaveClass(/lucide-users/);
    await expect(helpers(shared.id)).toHaveCount(0);
    await expect(bots(shared.id)).toHaveAccessibleName(/协作：薄荷、小紫、多语言界面与排版检查员/);
    await bots(shared.id).press("Enter");
    await expect(roster.locator(".card-bot-row")).toHaveText(["薄荷协作", "小紫协作", "多语言界面与排版检查员协作"]);
    await page.keyboard.press("Escape");
    await expect(roster).toHaveCount(0);
    await page.getByTestId("column-todo").locator(".column-head").click();
    await change(receipt.taskId, { add: plum.id });
    await change(receipt.taskId, { add: reviewer.id });
    await change(worker.id, { add: mint.id });
    await expect(helpers(worker.id).locator("img")).toHaveCount(1);
    const ownerFits = () => bots(worker.id).locator(".card-bot-name").evaluate(el => el.scrollWidth <= el.clientWidth && el.clientWidth > 0);
    await expect(card(worker.id).getByTestId("card-review-unseen")).toBeVisible({ timeout: 25000 });
    await expect(page.getByTestId("toast")).toBeHidden({ timeout: 10000 });
    expect(await ownerFits()).toBe(true);
    await app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === url)!.setSize(2080, 900), page.url());
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await screenshot(app, "studio", "board-bots", page);
    const title = (await card(worker.id).locator(".card-title").boundingBox())!;
    const badge = (await bots(worker.id).boundingBox())!;
    expect(badge.y).toBeGreaterThan(title.y + title.height);
    await bots(receipt.taskId).hover();
    await expect(roster.locator(".card-bot-row")).toHaveText(["薄荷负责", "小紫协作", "多语言界面与排版检查员协作"]);
    await roster.hover();
    // 停留时间超过离开按钮后的收起延迟，确保鼠标可以进入浮层阅读。
    await page.waitForTimeout(350);
    await expect(roster).toBeVisible();
    await screenshot(app, "studio", "board-bots-hover", page);
    await card(plain.id).hover();
    await expect(roster).toHaveCount(0);
    await change(worker.id, { remove: mint.id });
    await expect(helpers(worker.id)).toHaveCount(0);
    for (const bot of [reviewer, mint, orange]) await change(worker.id, { add: bot.id });
    await change(receipt.taskId, { add: orange.id });
    await change(receipt.taskId, { add: tea.id });
    await expect(helpers(receipt.taskId)).toHaveText("+1");
    await expect(helpers(receipt.taskId).locator("img")).toHaveCount(3);
    await change(shared.id, { remove: mint.id });
    await change(shared.id, { remove: plum.id });
    await expect(bots(shared.id)).toHaveText("多语言界面与排版检查员");
    await expect(helpers(worker.id).locator("img")).toHaveCount(3);
    await studio.api("PATCH", `/api/tasks/${shared.id}`, { title: "核对窄窗口下的任务标题与多语言排版" });
    await app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === url)!.setSize(1000, 800), page.url());
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await screenshot(app, "studio", "board-bots-narrow", page);
    expect(await ownerFits()).toBe(true);
    expect(await page.getByTestId("task-card").evaluateAll(cards => cards.every(el => el.scrollWidth <= el.clientWidth))).toBe(true);
    await helpers(worker.id).hover();
    await expect(roster.locator(".card-bot-row")).toHaveText(["小紫负责", "多语言界面与排版检查员协作", "薄荷协作", "橘子协作"]);
    await expect(roster).toBeInViewport({ ratio: 1 });
    await helpers(worker.id).locator(".card-bot-role").click();
    await expect(roster).toBeVisible();
    await screenshot(app, "studio", "board-bots-roster", page);
    await helpers(worker.id).locator(".bot-avatar").nth(1).click();
    await expect(page.getByTestId("bot-action")).toHaveAccessibleName("机器人工位 · " + mint.name);
    await expect(roster).toBeHidden();
    await page.keyboard.press("Escape");
    await card(worker.id).locator(".card-title").click();
    await expect(page.getByTestId("task-title")).toContainText(worker.title);
  } finally { await studio.close(); }
});
