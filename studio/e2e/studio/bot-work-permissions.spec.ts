import { expect, test } from "@playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StudioBot, Workspace } from "@amo-studio/protocol";
import { firstSession, project, snapshot } from "../support/bot-lead-local.js";
import { assign, composerModel } from "../support/bot-composer.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("bot chat can isolate read-only work or keep the source directory on each launch", async () => {
  const reviewFolder = "在 SuperCards 项目里，整理一份项目目录结构说明，仅读取文件。";
  const startup = "请整理启动流程，仅读取文件。";
  const inventory = "请在独立工作树里整理工程清单，仅读取文件。";
  const team = "你带队审查对决入场动画，仅读取文件。";
  const decisions = new Map([
    [reviewFolder, assign(reviewFolder, "项目目录结构说明", { changesAllowed: false, useWorktree: false })],
    [startup, assign(startup, "整理启动流程", { changesAllowed: false, useWorktree: false })],
    [inventory, assign(inventory, "整理工程清单", { changesAllowed: false, useWorktree: true })],
    [team, assign(team, "审查对决入场动画", { kind: "lead", changesAllowed: false, useWorktree: false })],
  ]);
  const studio = await launchStudio({ mockScript: composerModel(({ 本人 }) => decisions.get(本人) ?? { action: "chat" }) });
  try {
    const { page, app } = studio;
    const ws = await project(studio, "SuperCards");
    writeFileSync(join(ws.path, "sample.txt"), "本地未提交");
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "检查助手", purpose: "检查界面", memory: "",
      profileId: "codex-mock", workspaceId: ws.id, enabled: true, executionMode: "read-only", permission: "read-only" });
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    const input = page.getByRole("textbox", { name: "输入消息", exact: true });
    const dialog = page.locator(".bot-home-work-dialog");
    const tree = dialog.getByRole("checkbox", { name: "创建独立工作树" });
    const cards = async () => (await snapshot(studio)).tasks.filter(t => t.holderBot?.id === bot.id);
    const send = async (text: string) => { await input.fill(text); await input.press("Enter"); };
    const verify = async (count: number, title: string, isolated: boolean) => {
      await dialog.getByRole("button", { name: "创建并开始" }).click();
      await expect(dialog).toHaveCount(0, { timeout: 15000 });
      await expect.poll(async () => (await cards()).length).toBe(count);
      const card = (await cards()).find(t => t.title.includes(title))!;
      const session = await firstSession(studio, card.id);
      expect(session.options.permission).toBe("read-only");
      const dir = session.cwd ?? ws.path;
      expect(dir !== ws.path).toBe(isolated);
      expect(readFileSync(join(dir, "sample.txt"), "utf8").trim().replaceAll("\r\n", "\n")).toBe(isolated ? "lark\ntern" : "本地未提交");
    };
    await send(reviewFolder);
    await expect(tree).not.toBeChecked();
    await tree.check();
    await expect(dialog).toContainText("不包含未提交改动");
    await expect(dialog).toContainText("只读审查");
    await screenshot(app, "studio", "bot-home-isolated", page);
    await verify(1, "目录结构", true);
    await send(startup);
    await expect(tree).not.toBeChecked();
    await verify(2, "启动流程", false);
    await send(inventory);
    await expect(tree).toBeChecked();
    await tree.uncheck();
    await expect(dialog).toContainText("包含当前未提交的改动");
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
    await expect(input).toHaveText(inventory);
    await send(team);
    await expect(tree).not.toBeChecked();
    await tree.check();
    await expect(dialog).toContainText("不包含未提交改动");
    await verify(3, "对决入场", true);
    expect(readFileSync(join(ws.path, "sample.txt"), "utf8")).toBe("本地未提交");
  } finally { await studio.close(); }
});

test("bot home remembers independent work and leadership separately and reuses the original card", async () => {
  test.setTimeout(150_000);
  const denied = "在PrivateDesk项目修复支付按钮";
  const check = "在GuideBook项目排查目录缺页";
  const decisions = new Map([
    ["请修复登录按钮", assign("请修复登录按钮", "修复登录按钮")],
    ["请修复结算图标", assign("请修复结算图标", "修复结算图标")],
    ["请修复商品详情页", assign("请修复商品详情页", "修复商品详情页")],
    ["请开发一套完整的商城系统", assign("请开发一套完整的商城系统", "开发一套完整的商城系统", { kind: "lead" })],
    ["请开发一套完整的仓储系统", assign("请开发一套完整的仓储系统", "开发一套完整的仓储系统", { kind: "lead" })],
    ["请开发一套完整的物流系统", assign("请开发一套完整的物流系统", "开发一套完整的物流系统", { kind: "lead" })],
  ]);
  let visibleProjects: string[] = [];
  const studio = await launchStudio({ mockScript: composerModel(({ 本人, 可用项目 }) => {
    visibleProjects = 可用项目.map(p => p.名称);
    if (本人 === denied) return assign(本人, "修复支付按钮", { project: 999 });
    if (本人 === check) return assign(本人, "排查目录缺页", { project: 可用项目.find(p => p.名称 === "GuideBook")?.编号, changesAllowed: false });
    return decisions.get(本人) ?? { action: "chat" };
  }) });
  try {
    const { page, app } = studio;
    const shop = await project(studio, "ShopStudio");
    const docs = await project(studio, "GuideBook");
    const create = (name: string, avatar: string, effort: string) => studio.api<StudioBot>("POST", "/api/bots", {
      name, avatar, effort, purpose: "检查页面与修复问题", memory: "", profileId: "codex-mock", model: "mock-model",
      workspaceId: shop.id, enabled: true, executionMode: "standard", permission: "workspace-write", assignmentPolicy: { mode: "project", workspaceIds: [shop.id] },
    });
    const alice = await create("青柠", "mascot:B1", "high");
    const bob = await create("小紫", "mascot:A1", "low");
    for (const bot of [alice, bob]) await studio.api("POST", "/api/bots/" + bot.id + "/home", {});
    const outside = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("PrivateDesk") });
    await studio.api("PATCH", "/api/workspaces/" + outside.id, { allowedBotIds: [bob.id] });
    const cards = async () => (await snapshot(studio)).tasks.filter(t => !t.botId && [shop.id, docs.id, outside.id].includes(t.workspaceId));
    const grants = (bot: StudioBot) => studio.api<{ workspaceId: string; kind: string }[]>("GET", "/api/bots/" + bot.id + "/home-work/grants");
    const shot = async (name: string) => {
      await expect(page.locator(".toast")).toHaveCount(0, { timeout: 20_000 });
      return screenshot(app, "studio/permissions-live-20261228-1350", "bot-" + name, page);
    };
    const input = page.getByRole("textbox", { name: "输入消息", exact: true });
    const prompt = page.locator(".bot-home-work-dialog");
    const hint = page.locator(".bot-home-work-hint");
    const open = async (bot: StudioBot) => {
      const row = page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true });
      await row.click();
      await expect(row).toHaveAttribute("aria-current", "true");
      await expect(input).toBeEditable();
      await expect(row.locator(".bot-avatar img")).toBeVisible();
      return row.locator(".bot-avatar img").getAttribute("src");
    };
    const send = async (text: string) => { await input.fill(text); await input.press("Enter"); };
    const identity = async (bot: StudioBot, src: string | null, effort: string, ws: Workspace, text: string) => {
      const who = prompt.locator(".bot-home-work-identity");
      await expect(who.locator("strong")).toHaveText(bot.name);
      await expect(who.locator(".bot-avatar img")).toHaveAttribute("src", src!);
      await expect.poll(() => who.locator(".bot-avatar img").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
      await expect(who.locator(".bot-model-summary .mark")).toBeVisible();
      await expect(who.locator(".bot-model-summary")).toContainText("mock-model");
      await expect(who.locator(".effort-summary")).toHaveText("思考 " + effort);
      await expect(prompt).toContainText("开工项目 " + ws.name);
      await expect(prompt.locator("blockquote")).toHaveText(text);
      await expect(prompt).toContainText("接单不会扩大文件权限");
    };
    const cancel = async (draft: string, count: number) => {
      await prompt.getByRole("button", { name: "取消", exact: true }).click();
      await expect(prompt).toHaveCount(0);
      await expect(input).toHaveText(draft);
      expect(await cards()).toHaveLength(count);
    };
    const confirm = async (lead: boolean) => {
      await expect(prompt).toContainText(lead ? "由它带队分工" : "由它独立执行");
      await expect(prompt.getByRole("heading")).toHaveText("确认创建任务？");
      await prompt.getByRole("button", { name: "创建并开始" }).click();
      await expect(prompt).toHaveCount(0);
      await expect(input).toHaveText("");
    };
    const created = async (count: number, ws: Workspace, lead: boolean, title: string) => {
      await expect.poll(async () => (await cards()).length).toBe(count);
      const matches = (await cards()).filter(t => t.workspaceId === ws.id && t.title === title);
      expect(matches).toHaveLength(1);
      const card = matches[0]!;
      expect(card.holderBot?.id).toBe(alice.id);
      expect(!!card.lead).toBe(lead);
      const session = await firstSession(studio, card.id);
      expect(session.options.permission).toBe(lead || ws === docs ? "read-only" : "workspace-write");
      if (!lead) expect(session.options.executionMode).toBe(ws === docs ? "read-only" : "standard");
      return card;
    };
    const auto = async (text: string, lead: boolean) => {
      await input.fill(text);
      await expect(hint).toHaveCount(0);
      await input.press("Enter");
      await expect(input).toHaveText("");
      await expect(prompt).toHaveCount(0);
      await shot(lead ? "lead-remembered" : "execute-remembered");
    };

    const avatar = await open(alice);
    await send(denied);
    await expect(prompt).toContainText("超出工作范围");
    expect(visibleProjects).not.toContain("PrivateDesk");
    await expect(prompt.getByRole("button", { name: /创建并开始/ })).toHaveCount(0);
    await shot("outside-scope");
    await cancel(denied, 0);
    const repair = "请修复登录按钮";
    await send(repair);
    await identity(alice, avatar, "高", shop, repair);
    await expect(prompt).toContainText("需要审批");
    await shot("execute-first");
    await cancel(repair, 0);
    expect(await grants(alice)).toEqual([]);
    await shot("execute-cancelled");
    await input.press("Enter");
    await confirm(false);
    const original = await created(1, shop, false, "修复登录按钮");
    await send(repair);
    await expect(prompt).toContainText("核对原任务");
    const candidate = prompt.getByRole("button", { name: new RegExp(original.title) });
    await expect(candidate).toHaveAttribute("aria-pressed", "false");
    await candidate.click();
    await expect(candidate).toHaveAttribute("aria-pressed", "true");
    await expect(prompt.getByRole("button", { name: /创建并开始/ })).toHaveCount(0);
    await shot("reuse-original");
    await prompt.getByRole("button", { name: "打开原任务" }).click();
    await expect(page.getByTestId("task-title")).toContainText(original.title);
    expect((await cards()).map(t => t.id)).toEqual([original.id]);
    await open(alice);
    await auto("请修复结算图标", false);
    await created(2, shop, false, "修复结算图标");

    await send(check);
    await identity(alice, avatar, "高", docs, check);
    await expect(prompt).toContainText("只读");
    await expect(prompt).toContainText("不能修改文件");
    await shot("readonly-project");
    await confirm(false);
    await created(3, docs, false, "排查目录缺页");

    const team = "请开发一套完整的商城系统";
    await send(team);
    await identity(alice, avatar, "高", shop, team);
    await expect(prompt).toContainText("主控只负责管理与验收");
    await expect(prompt).toContainText("下级按各自的权限执行");
    await shot("lead-first");
    await cancel(team, 3);
    expect((await grants(alice)).map(g => g.kind)).toEqual(["execute", "execute"]);
    await input.press("Enter");
    await confirm(true);
    await created(4, shop, true, "开发一套完整的商城系统");
    await auto("请开发一套完整的仓储系统", true);
    await created(5, shop, true, "开发一套完整的仓储系统");

    const other = await open(bob);
    expect(other).not.toBe(avatar);
    const next = "请修复商品详情页";
    await send(next);
    await identity(bob, other, "低", shop, next);
    await expect(prompt).toContainText("需要审批");
    await shot("other-bot-first");
    await cancel(next, 5);
    expect(await grants(bob)).toEqual([]);
    await open(alice);
    const scope = async () => {
      await page.getByRole("button", { name: "机器人设置", exact: true }).click();
      await page.getByRole("button", { name: "工作范围与自主工作", exact: true }).click();
    };
    const close = async () => {
      await page.keyboard.press("Escape");
      if (await page.getByTestId("bot-action").isVisible()) await page.keyboard.press("Escape");
      await expect(page.getByTestId("bot-action")).toHaveCount(0);
    };
    const revoke = (ws: Workspace, kind: string) => page.getByRole("button", { name: "撤销授权 " + ws.name + " · " + kind, exact: true });
    await scope();
    await expect(revoke(shop, "带队")).toBeVisible();
    await revoke(shop, "独立开工").scrollIntoViewIfNeeded();
    await shot("separate-grants");
    await revoke(shop, "独立开工").click();
    await expect(revoke(shop, "独立开工")).toHaveCount(0);
    await close();
    expect(await grants(alice)).toContainEqual({ workspaceId: shop.id, kind: "lead" });
    await scope();
    await expect(revoke(docs, "独立开工")).toBeVisible();
    await expect(revoke(shop, "独立开工")).toHaveCount(0);
    await revoke(shop, "带队").click();
    await expect(revoke(shop, "带队")).toHaveCount(0);
    expect(await grants(alice)).toEqual([{ workspaceId: docs.id, kind: "execute" }]);
    await close();
    await send(next);
    await expect(prompt.getByRole("button", { name: "创建并开始" })).toBeVisible();
    await cancel(next, 5);
    const nextTeam = "请开发一套完整的物流系统";
    await send(nextTeam);
    await expect(prompt.getByRole("button", { name: "创建并开始" })).toBeVisible();
    await cancel(nextTeam, 5);
  } finally { await studio.close(); }
});
