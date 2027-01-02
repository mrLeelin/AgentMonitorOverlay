import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect } from "@playwright/test";
import type { BotWorkBoard, OutcomePreview, OutcomeVersion, Session, SessionItem, StateSnapshot, StudioBot, Task, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";
import { project as fixtureProject } from "../support/bot-lead-local.js";
import { assign, composerModel } from "../support/bot-composer.js";

test("requested previews authorize one job and resumes work after completion with commissioned review turned off", async () => {
  const draft = "请修复登录按钮，使用原项目目录";
  const team = "请开发一套完整的商城系统";
  const checkout = "请修复结算图标";
  const studio = await launchStudio({ mockScript: composerModel(({ 本人 }) => {
    if (本人 === draft) return {...assign(本人, "修复登录按钮", { useWorktree: false }),confirmFirst:true};
    if (本人 === team) return {...assign(本人, "开发一套完整的商城系统", { kind: "lead" }),confirmFirst:true};
    if (本人 === checkout) return {...assign(本人, "修复结算图标", { useWorktree: false }),confirmFirst:true};
    return { action: "chat" };
  }) });
  const { app, page } = studio;
  try {
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("ShopStudio") });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", {
      name: "商城开发助手", purpose: "开发商城并修复问题", executionMode:"standard", memory: "", profileId: "codex-mock", workspaceId: ws.id, enabled: true,
    });
    await studio.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    const tasks = async () => (await studio.api<StateSnapshot>("GET", "/api/state")).tasks.filter(t => t.workspaceId === ws.id && !t.botId && !t.archivedAt);
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    const input = page.getByRole("textbox", { name: "输入消息", exact: true });
    const send = async (text: string) => { await input.fill(text); await input.press("Enter"); };
    await expect(input).toBeVisible();
    await expect(page.locator(".bot-home-work-bar")).toHaveCount(0);
    await expect(page.getByLabel("主聊天模式", { exact: true })).toHaveCount(0);
    await expect(page.getByLabel("开工项目", { exact: true })).toHaveCount(0);
    await input.fill("只讨论商城功能，不要建卡");
    await expect(page.locator(".bot-home-work-hint")).toHaveCount(0);
    await screenshot(app, "studio", "bot-home-content-only", page);
    await input.press("Enter");
    await expect(input).toHaveText("");
    await expect(page.getByText(/MOCK: 只讨论商城功能/).first()).toBeVisible();
    expect(await tasks()).toHaveLength(0);
    // This test turns commissioned review off. An isolated checkout must keep its adoption gate.
    await input.fill(draft);
    await expect(page.locator(".bot-home-work-bar")).toHaveCount(0);
    await screenshot(app, "studio", "bot-home-intent", page);
    await input.press("Enter");
    const confirm = page.locator(".bot-home-work-dialog");
    await expect(confirm).toContainText(draft);
    await expect(confirm).toContainText(ws.name);
    await screenshot(app, "studio", "bot-home-first", page);
    await confirm.getByText("取消", { exact: true }).click();
    await expect(input).toHaveText("");
    await expect(page.getByTestId("msg-user").filter({hasText:draft})).toHaveCount(1);
    expect(await tasks()).toHaveLength(0);
    await send(draft);
    await expect(confirm.getByText(/由它带队分工/)).toHaveCount(0);
    await confirm.getByText("创建并开始", { exact: true }).click();
    await expect.poll(async () => (await tasks()).length).toBe(1);
    const original = (await tasks())[0]!;
    expect(original.holderBot?.id).toBe(bot.id);
    expect(original.finalDelivery).toEqual({ mode: "auto" });
    // 新建独立任务默认需要正式交付。后半段验证关闭交付后的普通会话，明确切换这张测试卡。
    await studio.api("PATCH", `/api/tasks/${original.id}/workflow/commissioned-review`, { enabled: false });
    const ordinary = (await tasks())[0]!;
    expect(ordinary.commissionedReviewDisabled).toBe(true);
    expect(ordinary.finalDelivery).toBeUndefined();
    await expect(input).toHaveText("");
    await input.fill("请修复结算图标，使用原项目目录");
    await expect(page.locator(".bot-home-work-hint")).toHaveCount(0);
    await send(team);
    await expect(confirm.getByText(/由它带队分工/)).toBeVisible();
    await expect(confirm.getByText(/由它独立执行/)).toHaveCount(0);
    await expect(confirm.getByText("选择工作方式")).toHaveCount(0);
    await screenshot(app, "studio", "bot-home-lead-permission", page);
    await confirm.getByText("取消", { exact: true }).click();
    expect(await tasks()).toHaveLength(1);
    await page.getByRole("button", { name: "机器人设置", exact: true }).click();
    await page.getByRole("button", { name: "工作范围与自主工作" }).click();
    const revoke = page.getByRole("button", { name: /撤销授权 .*独立开工/ });
    await expect(revoke).toHaveCount(0);
    await page.keyboard.press("Escape");
    if (await page.getByTestId("bot-action").isVisible()) await page.keyboard.press("Escape");
    await expect(page.getByTestId("bot-action")).toHaveCount(0);
    await send(checkout);
    await expect(confirm.getByText(/由它独立执行/)).toBeVisible();
    await confirm.getByText("取消", { exact: true }).click();
    await expect.poll(async () => (await tasks())[0]?.column, { timeout: 20_000 }).toBe("review");
    await studio.api("PATCH", `/api/tasks/${original.id}`, { column: "done" });
    expect((await tasks())[0]?.column).toBe("done");
    await page.getByTestId("scope-all").click();
    await page.locator(`[data-testid="task-card"][data-task-id="${original.id}"]`).click();
    await expect(page.getByTestId("task-delivery-review-open")).toHaveCount(0);
    const status = page.getByTestId("task-status");
    const session = (await studio.api<StateSnapshot>("GET", "/api/state")).sessions.find(row => row.taskId === original.id)!;
    const items = () => studio.api<SessionItem[]>("GET", `/api/sessions/${session.id}/items`);
    for (const [index, message] of ["上次为什么会出错？", "方案确认，请继续修复登录按钮"].entries()) {
      if (index) await studio.api("PATCH", `/api/tasks/${original.id}`, { column: "done" });
      await expect(status).toHaveAttribute("data-column", "done");
      await expect(page.getByRole("button", { name: "继续修改", exact: true })).toHaveCount(0);
      if (!index) await screenshot(app, "studio", "bot-ordinary-complete", page);
      const turns = (await items()).filter(i => i.type === "turn").length;
      await send(message);
      await expect(status).toHaveAttribute("data-column", "doing");
      await expect.poll(async () => (await tasks()).map(t => [t.id, t.column])).toEqual([[original.id, "doing"]]);
      if (index) await screenshot(app, "studio", "bot-ordinary-resumed", page);
      await expect(status).toHaveAttribute("data-column", "review", { timeout: 20_000 });
      const history = await items();
      expect(history.filter(i => i.type === "user" && i.text === message)).toHaveLength(1);
      expect(history.filter(i => i.type === "turn").slice(turns)).toEqual([expect.objectContaining({ state: "completed", messagePurpose: "work" })]);
    }
  } finally { await studio.close(); }
});

const unclear = "你想改商城页面还是背包图标？";
const additions = ["再加一个限时折扣", "商品列表改成两列"];
// Slow only the worker. The main chat still receives immediate model decisions while it is running.
const slowWorker = (activity: string) => composerModel(({ 本人, 近期交办 }) => {
  if (本人 === "请开发商城页面") return assign(本人, "开发商城页面");
  if (本人 === "请修复背包图标") return assign(本人, "修复背包图标");
  if (本人 === "请修复登录按钮") return assign(本人, "修复登录按钮");
  if (本人 === "在 AmoStudio 项目里，整理一份项目目录结构说明，仅读取文件。")
    return assign(本人, "项目目录结构说明", { changesAllowed: false, useWorktree: false });
  if (additions.includes(本人)) return { action: "append", job: 近期交办.find(job => job.标题 === "开发商城页面")?.编号,
    changesAllowed: true, evidence: 本人 };
  if (本人 === "把界面改漂亮点" && 近期交办.length === 2) return { action: "clarify", question: unclear };
  return { action: "chat" };
}, () => ({ kind: "text", text: activity.repeat(100), chunks: 200, delayMs: 230 }));

test("home chat continues the adjacent task and asks before routing ambiguous changes", async () => {
  const studio = await launchStudio({mockScript:slowWorker("正在核对界面。")});
  const { app, page } = studio;
  try {
    const ws = await fixtureProject(studio, "ShopStudio");
    const bot = await studio.api<StudioBot>("POST", "/api/bots", {
      name: "商城开发助手", purpose: "开发商城并修复问题", executionMode:"standard", memory: "", profileId: "codex-mock", workspaceId: ws.id, enabled: true,
    });
    await studio.api("POST", `/api/bots/${bot.id}/home`, {});
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    const input = page.getByRole("textbox", { name: "输入消息", exact: true });
    const cards = async () => (await studio.api<StateSnapshot>("GET", "/api/state")).tasks.filter(t => t.holderBot?.id === bot.id);
    await input.fill("请开发商城页面");
    await input.press("Enter");
    await expect(page.locator(".turn-work-card")).toHaveCount(1,{timeout:15000});
    await expect(page.locator(".bot-home-work-dialog")).toHaveCount(0);
    await expect(input).toHaveText("");
    const hint = page.locator(".bot-home-work-hint");
    for (const draft of additions) {
      await input.fill(draft);
      await expect(hint).toHaveCount(0);
      await input.press("Enter");
      await expect(input).toHaveText("");
      const source = page.getByTestId("msg-user").filter({ hasText: draft });
      await expect(source).toHaveCount(1);
      const itemId = await source.getAttribute("data-item-id");
      await expect(page.locator('[data-testid="bot-conversation-reply"][data-source-item="'+itemId+'"]')).toContainText("开发商城页面");
      expect(await cards()).toHaveLength(1);
    }
    await input.fill("请修复背包图标");
    await input.press("Enter");
    await expect.poll(async () => (await cards()).length).toBe(2);
    await expect(input).toHaveText("");
    await input.fill("把界面改漂亮点");
    await input.press("Enter");
    await expect(page.getByTestId("msg-user").filter({hasText:"把界面改漂亮点"})).toHaveCount(1);
    await expect(page.getByTestId("msg-agent").last()).toContainText(unclear);
    await expect(page.locator(".bot-home-work-dialog")).toHaveCount(0);
    await expect(page.locator(".toast")).toHaveCount(0, { timeout: 20_000 });
    await screenshot(app, "studio", "bot-home-select-original", page);
    await expect(input).toHaveText("");
    expect(await cards()).toHaveLength(2);
  } finally { await studio.close(); }
});

test("chat work card distinguishes unconfirmed delivery from a running session and fits a narrow column", async () => {
  const studio = await launchStudio({mockScript:slowWorker("核对目录。")});
  const { page, app } = studio;
  try {
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("AmoStudio") });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", {
      name: "项目助手", purpose: "整理项目文档", memory: "", profileId: "codex-mock", workspaceId: ws.id, enabled: true,
    });
    const path = "/api/bots/" + bot.id;
    await studio.api("POST", path + "/home", {});
    // 仅模拟首条要求的送达状态，原文和执行会话仍由隔离 Host 提供。
    let checked = false;
    await page.route(url => url.pathname === path + "/work", async route => {
      const response = await route.fetch();
      const board: BotWorkBoard = await response.json();
      for (const card of board.cards) if (!checked && card.commission) card.commission.state = "unknown";
      await route.fulfill({ response, json: board });
    });
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    const input = page.getByRole("textbox", { name: "输入消息", exact: true });
    const request = "在 AmoStudio 项目里，整理一份项目目录结构说明，仅读取文件。";
    await input.fill(request);
    await input.press("Enter");
    await expect(page.locator(".turn-work-card")).toHaveCount(1,{timeout:15000});
    await expect(page.locator(".bot-home-work-dialog")).toHaveCount(0);
    const card = page.locator(".turn-work-card");
    const action = (name: string) => card.getByRole("button", { name, exact: true });
    const status = card.locator(".turn-work-status");
    await expect(action("停止执行")).toBeVisible();
    await expect(status).toHaveText("状态待核对");
    await expect(status).toHaveAttribute("data-tone", "waiting");
    await screenshot(app, "studio", "chat-work-context", page);
    await card.screenshot({ path: "screenshots/studio/chat-work-check.png" });
    await action("查看原委托").click();
    await expect(card.locator(".commission-original > div")).toContainText(request);
    await action("收起原委托").click();
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await card.evaluate(el => { el.style.maxWidth = "320px"; });
    const overflow = () => card.evaluate(el => el.scrollWidth - el.clientWidth);
    expect(await overflow()).toBe(0);
    expect(await card.locator(".employee-actions").evaluate(el => new Set(Array.from(el.querySelectorAll("button"), b => b.offsetTop)).size)).toBe(2);
    await card.screenshot({ path: "screenshots/studio/chat-work-narrow.png" });
    await expect(card).toContainText("原项目目录");
    expect(await overflow()).toBe(0);
    await card.evaluate(el => { el.style.removeProperty("max-width"); });
    checked = true;
    const retry = page.waitForRequest("**" + path + "/work/retry");
    await action("核对送达情况").click();
    expect((await retry).postDataJSON()).toMatchObject({ checkOnly: true });
    await expect(status).toHaveText("执行中");
    await expect(status).toHaveAttribute("data-tone", "running");
    await expect(page.locator(".toast")).toHaveCount(0, { timeout: 15_000 });
    await card.screenshot({ path: "screenshots/studio/chat-work-running.png" });
    await action("查看任务").click();
    await expect(page.getByTestId("task-title")).toContainText("项目目录结构");
  } finally { await studio.close(); }
});

test("stopping from the bot chat retains the card and never reports an interrupted turn as ready", async () => {
  const studio = await launchStudio({mockScript:slowWorker("检查登录按钮的点击事件。")});
  const { app, page } = studio;
  try {
    const ws = await fixtureProject(studio,"Login");
    const bot = await studio.api<StudioBot>("POST", "/api/bots", {
      name: "登录界面助手", purpose: "处理登录报错", executionMode:"standard", memory: "", profileId: "codex-mock", workspaceId: ws.id, enabled: true,
    });
    await studio.api("POST", `/api/bots/${bot.id}/home`, {});
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    const input = page.getByRole("textbox", { name: "输入消息", exact: true });
    await input.fill("请修复登录按钮");
    await input.press("Enter");
    await expect(page.locator(".turn-work-card")).toHaveCount(1,{timeout:15000});
    await expect(page.locator(".bot-home-work-dialog")).toHaveCount(0);
    const card = page.locator(".turn-work-card").filter({ hasText: "登录按钮" });
    await expect(card).toContainText("独立工作树");
    await screenshot(app, "studio", "private-running", page);
    await card.getByRole("button", { name: "停止执行" }).click();
    await expect(card).toContainText("已中断", { timeout: 12000 });
    await screenshot(app,"studio","private-stopped",page);
    // Wait beyond the Host's 4s settle timer so a transient idle state cannot mask a false receipt.
    await page.waitForTimeout(4500);
    await expect(card).toContainText("已中断");
    const original = (await studio.api<StateSnapshot>("GET", "/api/state")).tasks.filter(t => t.holderBot?.id === bot.id);
    expect(original).toHaveLength(1);
    expect(original[0]?.column).toBe("doing");
    await expect(card).not.toContainText("待审阅");
  } finally { await studio.close(); }
});

test("outcome browser reuses a window, reviews recorded edits and leaves the workbench draft intact", async () => {
  const patch = ["*** Begin Patch", "*** Update File: 首页设计说明.md", "@@", " # 首页设计说明", " ", " ## 设计目标",
    "-同时提供探索、收藏和分享。", "+首屏只保留探索路线。", "+收藏入口放在具体目的地上。", " ", " ## 尺寸适配",
    "-手机上沿用横向滚动。", "+手机上改为单列。", "*** Add File: DestinationCard.tsx", "+export const columns = 3;", "*** End Patch"].join("\n");
  const studio = await launchStudio({ mockScript: req => req.afterToolOutput
    ? { kind: "text", text: "已更新首页。[交互原型](home.html) [封面](cover.png)" }
    : { kind: "custom_tool_call", name: "apply_patch", input: patch } });
  const { page, app } = studio;
  try {
    const folder = studio.workspace("山野旅行");
    writeFileSync(join(folder, "首页设计说明.md"), "# 首页设计说明\n\n## 设计目标\n同时提供探索、收藏和分享。\n\n## 尺寸适配\n手机上沿用横向滚动。\n");
    writeFileSync(join(folder, "home.html"), '<link rel="stylesheet" href="./home.css"><h1>探索路线</h1><script>document.querySelector("h1").textContent="交互路线"</script>');
    writeFileSync(join(folder, "home.css"), "h1 { color: rgb(23, 79, 60); }");
    const image = await page.evaluate(() => {
      const canvas = document.createElement("canvas"), ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "#73a5bb"; ctx.fillRect(0, 0, 300, 150);
      ctx.fillStyle = "#ffe394"; ctx.beginPath(); ctx.arc(157, 68, 36, 0, 2 * Math.PI); ctx.fill();
      ctx.fillStyle = "#264d58"; ctx.fillRect(0, 83, 300, 67);
      return canvas.toDataURL();
    });
    writeFileSync(join(folder, "cover.png"), Buffer.from(image.split(",")[1]!, "base64"));
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: folder });
    await studio.api("POST", "/api/tasks", { title: "首页视觉改版", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: "调整首页设计说明。" } });
    await page.getByTestId("task-card").first().click();
    await expect.poll(async () => {
      const approve = page.getByTestId("approval").getByRole("button", { name: "批准", exact: true }).first();
      if (await approve.isVisible()) await approve.click();
      return page.getByTestId("msg-agent").filter({ hasText: "已更新首页" }).count();
    }, { timeout: 30000 }).toBeGreaterThan(0);
    const input = page.getByRole("textbox", { name: "输入消息", exact: true });
    await input.fill("保留这段未发送的意见");
    await expect(page.getByTestId("sidebar-outcomes")).toHaveAccessibleName("产出");
    await page.getByTestId("sidebar-outcomes").click();
    const side = page.getByRole("region", { name: "任务产出" });
    const pick = (name: string) => side.locator(".outcome-library-row").filter({ hasText: name }).first().click();
    const opened = app.waitForEvent("window");
    await pick("首页设计说明.md");
    const win = await opened;
    const checkDetail = async (title: string, kind: string, version: string) => {
      await expect(win).toHaveURL(/#outcome$/);
      await expect(win).toHaveTitle(title + " · 产出预览");
      const heading = win.getByRole("region", { name: "产出预览" }).locator(".outcome-heading");
      await expect(heading.locator("strong")).toHaveText(title);
      await expect(heading.locator(".outcome-kind")).toHaveAttribute("data-kind", kind);
      await expect(heading.locator("small")).toContainText(kind + " · " + version);
      await expect(heading.locator("small")).toContainText("首页视觉改版");
      await expect(side.locator('.outcome-library-row[aria-current="true"] b')).toHaveText(title);
      await expect(page.getByRole("dialog", { name: "产出预览" })).toHaveCount(0);
    };
    await checkDetail("首页设计说明.md", "文档", "会话记录 #");
    await expect(win.getByTestId("diff-lines")).toContainText("同时提供探索");
    await expect(win.getByTestId("diff-lines")).toContainText("首屏只保留");
    await expect(win.getByTestId("win-controls")).toBeVisible();
    await screenshot(app, "studio", "outcome-sidebar", page);
    await screenshot(app, "studio", "outcome-review", win, "outcome");
    await win.locator(".gr-line.add .gr-no").filter({ hasText: "4" }).first().click();
    const draft = win.getByTestId("comment-draft");
    await draft.getByRole("textbox").fill("确认主按钮文案");
    await draft.getByRole("button", { name: "保存" }).click();
    await win.keyboard.press("e");
    await expect(win.getByRole("button", { name: "左右对照" })).toHaveAttribute("aria-pressed", "true");
    await expect(win.locator(".gr-diff")).toContainText("确认主按钮文案");
    await win.getByText("Rider 对比").click();
    await expect(win.locator(".gr-rider")).toContainText("确认主按钮文案");
    await screenshot(app, "studio", "outcome-rider", win, "outcome");
    const switcher = win.getByRole("group", { name: "查看内容" });
    await switcher.getByRole("button", { name: "当前文件" }).click();
    await expect(win.locator(".fp-md")).toContainText("收藏入口放在");
    await expect(win.getByRole("group", { name: "显示方式" })).toHaveCount(0);
    await win.getByRole("button", { name: "源码", exact: true }).click();
    await expect(win.locator(".fp-md")).toHaveCount(0);
    await win.getByRole("button", { name: "阅读", exact: true }).click();
    await expect(win.locator(".fp-md")).toContainText("收藏入口放在");
    await screenshot(app, "studio", "outcome-current", win, "outcome");
    await switcher.getByRole("button", { name: "改动对比" }).click();
    await expect(win.getByTestId("diff-rider")).toContainText("确认主按钮文案");
    await win.getByRole("button", { name: "单栏", exact: true }).click();
    await pick("交互原型");
    await checkDetail("交互原型", "原型", "当前文件");
    await expect(win.frameLocator("iframe").locator("h1")).toHaveText("探索路线");
    await expect(win.frameLocator("iframe").locator("h1")).toHaveCSS("color", "rgb(23, 79, 60)");
    await win.getByRole("button", { name: "交互预览" }).click();
    await expect(win.frameLocator("iframe").locator("h1")).toHaveText("交互路线");
    await win.getByText("手机", { exact: true }).click();
    await expect(win.locator("iframe")).toHaveCSS("width", "390px");
    await pick("封面");
    await checkDetail("封面", "图片", "当前文件");
    await expect(side.locator(".outcome-thumb")).toBeVisible();
    await expect(win.locator(".iz-img")).toBeVisible();
    await win.getByRole("button", { name: "展开预览" }).click();
    await expect(win.getByText("引用到任务草稿")).toBeHidden();
    await win.keyboard.press("Escape");
    await expect(win.getByText("引用到任务草稿")).toBeVisible();
    await pick("首页设计说明.md");
    await expect(win.locator(".gr-diff")).toContainText("确认主按钮文案");
    await app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === url)!.setSize(470, 610), win.url());
    await expect.poll(() => win.evaluate(() => document.querySelector(".outcome-detail")!.scrollWidth <= innerWidth)).toBe(true);
    await screenshot(app, "studio", "outcome-review-narrow", win, "outcome");
    expect(app.windows().filter(p => p.url().endsWith("#outcome"))).toHaveLength(1);
    await expect(input).toContainText("保留这段未发送的意见");
    await side.getByLabel("搜索产出").fill("DestinationCard");
    await side.getByRole("group", { name: "产出类型" }).getByRole("button", { name: /^代码记录/ }).click();
    await side.getByText("项目产出库").click();
    const lib = page.getByRole("dialog", { name: "项目产出库" });
    const nav = lib.getByRole("navigation", { name: "产出类型导航" });
    await expect(nav).toBeVisible();
    await nav.getByRole("button", { name: /^文档与视觉/ }).click();
    await expect(lib.locator(".outcome-library-row").filter({ hasText: "DestinationCard.tsx" })).toHaveCount(0);
    await expect(lib.locator(".outcome-library-row").filter({ hasText: "首页设计说明.md" })).toHaveCount(1);
    await nav.getByRole("button", { name: /^全部产出/ }).click();
    await lib.getByLabel("全部中隐藏代码记录").check();
    await expect(lib.locator(".outcome-library-row").filter({ hasText: "DestinationCard.tsx" })).toHaveCount(0);
    await lib.getByLabel("全部中隐藏代码记录").uncheck();
    await expect(lib.locator(".outcome-library-row").filter({ hasText: "DestinationCard.tsx" })).toHaveCount(1);
    await lib.locator(".outcome-library-row").filter({ hasText: "首页设计说明.md" }).first().click();
    await lib.getByText("左右对照").click();
    await expect(lib.locator(".gr-diff")).toContainText("首屏只保留");
    await screenshot(app, "studio", "outcome-library-review-dark", page);
    await page.evaluate(() => document.documentElement.dataset.theme = "light");
    await screenshot(app, "studio", "outcome-library-review", page);
    await lib.locator(".outcome-library-row").filter({ hasText: "封面" }).first().click();
    await lib.getByRole("button", { name: "在独立窗口预览产出" }).click();
    await expect(win.locator(".iz-img")).toBeVisible();
    expect(app.windows().filter(p => p.url().endsWith("#outcome"))).toHaveLength(1);
    await win.getByRole("button", { name: "回到来源任务" }).click();
    await expect(lib).toHaveCount(0);
    await expect(side.getByLabel("搜索产出")).toHaveValue("DestinationCard");
    await expect(side.getByRole("group", { name: "产出类型" }).getByRole("button", { name: /^代码记录/ })).toHaveAttribute("aria-pressed", "true");
    await side.getByText("项目产出库").click();
    await lib.locator(".outcome-library-row").filter({ hasText: "交互原型" }).first().click();
    await expect(lib.frameLocator("iframe").locator("h1")).toHaveText("探索路线");
    await screenshot(app, "studio", "outcome-library-html", page);
    await win.getByRole("button", { name: "关闭", exact: true }).click();
    await expect.poll(() => app.windows().some(p => p.url().endsWith("#outcome"))).toBe(false);
    await lib.getByRole("button", { name: "关闭", exact: true }).click();
    await expect(side.getByLabel("搜索产出")).toHaveValue("DestinationCard");
    await expect(input).toContainText("保留这段未发送的意见");
    const again = app.waitForEvent("window");
    await pick("DestinationCard.tsx");
    const reopened = await again;
    await expect(reopened).toHaveTitle("DestinationCard.tsx · 产出预览");
    await expect(reopened.getByTestId("diff-lines")).toContainText("columns");
  } finally { await studio.close(); }
});

test("task outcomes and project library share a conclusion and reference it without sending or creating a task", async () => {
  const studio = await launchStudio();
  const { app, page } = studio;
  try {
    const makeProject = (name: string) => studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace(name) });
    const ws = await makeProject("商城项目"), other = await makeProject("另一个项目");
    const create = (title: string, workspaceId: string) => studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
      title, workspaceId, firstSession: { profileId: "codex-mock", text: "检查界面布局。" },
    });
    const original = await create("购买请求排查", ws.id);
    const next = await create("修正购买按钮", ws.id);
    await create("其他项目不能引用", other.id);
    await page.getByTestId("scope-all").click();
    await page.getByTestId("task-card").filter({ hasText: original.task.title }).click();
    await page.getByTestId("sidebar-outcomes").click();
    const side = page.getByRole("region", { name: "任务产出" });
    await side.getByText("保存结论", { exact: true }).click();
    const title = "重复购买的原因";
    await side.getByLabel("标题", { exact: true }).fill(title);
    await side.getByLabel("结论", { exact: true }).fill("重新打开商城时重复注册了回调。");
    await side.getByText("保存到产出", { exact: true }).click();
    await expect(side.locator(".outcome-library-row").filter({ hasText: title })).toHaveCount(1);
    await screenshot(app, "studio", "task-outcome-sidebar", page);
    await page.getByTestId("scope-all").click();
    await expect(page.locator(".board-outcomes")).toHaveCount(0);
    await page.getByTestId("scope-ws-" + ws.name).click();
    const toolbar = page.locator(".board-outcomes");
    await expect(toolbar.locator(".project-outcome-count")).toHaveText("1");
    await expect(toolbar.getByRole("button", { name: "最近产出" })).toBeVisible();
    await expect(page.locator(".toast-close")).toHaveCount(0, { timeout: 12000 });
    await screenshot(app, "studio", "outcome-board", page);
    await toolbar.getByRole("button", { name: "项目产出库" }).click();
    const boardLibrary = page.getByRole("dialog", { name: "项目产出库" });
    await expect(boardLibrary.locator(".outcome-library-row")).toContainText(title);
    await boardLibrary.getByLabel("项目", { exact: true }).selectOption(other.id);
    await expect(boardLibrary.getByText("还没有产出")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(boardLibrary).toHaveCount(0);
    await page.getByTestId("task-card").filter({ hasText: original.task.title }).click();
    await page.getByTestId("sidebar-outcomes").click();
    await side.getByText("项目产出库", { exact: true }).click();
    const lib = page.getByRole("dialog", { name: "项目产出库" });
    await lib.getByRole("navigation", { name: "产出类型导航" }).getByRole("button", { name: /^结论/ }).click();
    await lib.getByLabel("搜索产出").fill("重复购买");
    await expect(lib.locator(".outcome-library-row")).toHaveCount(1);
    await screenshot(app, "studio", "project-outcomes", page);
    await lib.locator(".outcome-library-row").first().click();
    const preview = lib.getByRole("region", { name: "产出预览" });
    await expect(page.getByRole("dialog", { name: "产出预览" })).toHaveCount(0);
    await expect(preview).toContainText("重复注册了回调");
    await preview.getByText("引用到任务草稿").click();
    await expect(preview.getByLabel("目标任务")).not.toContainText("其他项目不能引用");
    await preview.getByLabel("目标任务").selectOption(next.session.id);
    await screenshot(app, "studio", "project-outcome-cite", page);
    const messages = () => studio.api<unknown[]>("GET", `/api/sessions/${next.session.id}/items`);
    const before = await messages();
    await preview.getByText("放入草稿").click();
    await preview.getByText("打开草稿").click();
    await expect(page.getByRole("textbox", { name: "输入消息", exact: true })).toContainText("重复购买");
    expect((await messages()).length).toBe(before.length);
    expect((await studio.api<StateSnapshot>("GET", "/api/state")).tasks.filter(t => t.workspaceId === ws.id && !t.botId)).toHaveLength(2);
  } finally { await studio.close(); }
});

test("a cleared snapshot draft releases its version across reload, but a sent reference stays protected", async () => {
  const studio = await launchStudio();
  const { page, app } = studio;
  try {
    const folder = studio.workspace("DraftReference");
    writeFileSync(join(folder, "设计.md"), "草稿引用的固定版本");
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: folder });
    const create = (title: string) => studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
      title, workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: "请先阅读。" },
    });
    const source = await create("设计草稿");
    const target = await create("页面实现");
    const pending = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "未开始的实现", workspaceId: ws.id, column: "todo" });
    const file = await studio.api<OutcomePreview>("POST", "/api/outcomes/preview", {
      taskId: source.task.id, sessionId: source.session.id, path: "设计.md",
    });
    const freeze = async (reason: string) => studio.api<OutcomeVersion>("POST", "/api/outcomes/choose", {
      source: file.source, revision: file.revision, decision: "reject", reason, keep: "",
    });
    const first = await freeze("第一份");
    const cleanup = (id: string, revision?: string) => studio.api<{ blocked: boolean; revision: string }>("POST", "/api/outcomes/change", {
      taskId: source.task.id, versionId: id, action: "clean", revision,
    });
    const input = page.getByRole("textbox", { name: "输入消息", exact: true });
    const quote = async (targetId = target.session.id) => {
      await page.getByTestId("scope-all").click();
      await page.getByTestId("task-card").filter({ hasText: source.task.title }).first().click();
      await page.getByTestId("sidebar-outcomes").click();
      const side = page.getByRole("region", { name: "任务产出" });
      const opened = app.windows().find(p => p.url().endsWith("#outcome")) ?? app.waitForEvent("window");
      await side.locator(".outcome-library-row").filter({ hasText: "已否决" }).first().click();
      const preview = (await opened).getByRole("region", { name: "产出预览" });
      if (await preview.getByText("继续引用").isVisible()) await preview.getByText("继续引用").click();
      await preview.getByText("引用到任务草稿").click();
      await preview.getByLabel("目标任务").selectOption(targetId);
      await preview.getByText("放入草稿").click();
      await preview.getByText("打开草稿").click();
      if (targetId !== pending.task.id) await expect(input).toContainText("草稿引用的固定版本");
    };
    await quote(pending.task.id);
    const pendingDraft = page.locator(".task-outcome-pending");
    await expect(pendingDraft).toContainText("任务草稿已引用产出");
    await expect(page.locator(".toast-close")).toHaveCount(0, { timeout: 12000 });
    await screenshot(app, "studio", "outcome-clear-before-start", page);
    expect((await cleanup(first.id)).blocked).toBe(true);
    await pendingDraft.getByRole("button", { name: "清空任务草稿" }).click();
    await expect(pendingDraft).toHaveCount(0);
    await expect.poll(async () => (await cleanup(first.id)).blocked).toBe(false);
    expect((await studio.api<StateSnapshot>("GET", "/api/state")).sessions.some(s => s.taskId === pending.task.id)).toBe(false);
    await quote();
    await expect(input).toContainText(first.id);
    expect((await cleanup(first.id)).blocked).toBe(true);
    await page.reload();
    await expect(input).toContainText(first.id);
    await input.fill("");
    await expect.poll(async () => (await cleanup(first.id)).blocked).toBe(false);
    const clear = await cleanup(first.id);
    expect((await cleanup(first.id, clear.revision)).blocked).toBe(false);

    const second = await freeze("第二份");
    await quote();
    await expect(input).toContainText(second.id);
    await screenshot(app, "studio", "outcome-draft-reference", page);
    await input.press("Enter");
    await expect(input).toHaveText("");
    await expect.poll(async () => (await studio.api<Array<{ type: string; text?: string }>>("GET", `/api/sessions/${target.session.id}/items`))
      .some(i => i.type === "user" && i.text?.includes(second.id))).toBe(true);
    await expect.poll(() => page.evaluate(() => localStorage.getItem("amo.outcomeDraftPins"))).toBeNull();
    expect((await cleanup(second.id)).blocked).toBe(true);
  } finally { await studio.close(); }
});
