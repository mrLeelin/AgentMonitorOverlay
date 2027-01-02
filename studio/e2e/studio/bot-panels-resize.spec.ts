import { expect, test, type Page } from "@playwright/test";
import type { StudioBot, Task, Workspace } from "@amo-studio/protocol";
import { project, snapshot } from "../support/bot-lead-local.js";
import { assign, composerModel } from "../support/bot-composer.js";
import { launchStudio, screenshot } from "../support/studio.js";

async function dragBy(page: Page, locator: ReturnType<Page["locator"]>, dx: number, dy: number) {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  const cx = box!.x + box!.width / 2;
  const cy = box!.y + box!.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + dx, cy + dy, { steps: 6 });
  await page.mouse.up();
}

test("private commission shows a compact receipt instead of a dialog at narrow widths",async()=>{
  const studio=await launchStudio({taskSidebar:false,mockScript:composerModel(({本人})=>
    assign(本人,"项目目录结构说明",{changesAllowed:false,useWorktree:false}),
    ()=>({kind:"text",text:"正在阅读项目目录。".repeat(70),chunks:100,delayMs:200}))});
  try {
    const {page,app}=studio;
    const ws=await project(studio,"AmoStudio");
    const bot=await studio.api<StudioBot>("POST","/api/bots",{name:"项目助手",avatar:"mascot:A1",purpose:"整理项目文档",memory:"",
      profileId:"codex-mock",model:"mock-model",effort:"medium",workspaceId:ws.id,enabled:true});
    await studio.api("POST","/api/bots/"+bot.id+"/home",{});
    await page.getByTestId("bots-nav").getByRole("button",{name:bot.name,exact:true}).click();
    const input=page.getByRole("textbox",{name:"输入消息",exact:true});
    await input.fill("在 AmoStudio 项目里，整理一份项目目录结构说明，仅读取文件。");
    await input.press("Enter");
    const card=page.getByRole("article",{name:"工作卡 · 项目目录结构说明"});
    await expect(card).toContainText("原项目目录",{timeout:15000});
    await expect(card.getByRole("button",{name:"停止执行"})).toBeVisible();
    await expect(page.locator(".bot-home-work-dialog")).toHaveCount(0);
    const win=await app.browserWindow(page);
    await win.evaluate(main=>{main.setMinimumSize(320,280);main.setSize(700,526);});
    await expect.poll(()=>page.evaluate(()=>innerWidth)).toBeLessThan(750);
    await expect(page.getByRole("button",{name:"展开 Bot 侧栏"})).toBeVisible();
    await card.scrollIntoViewIfNeeded();
    await expect(card.getByRole("button",{name:"查看任务"})).toBeInViewport();
    await card.getByRole("button",{name:"停止执行"}).click({trial:true});
    expect(await card.evaluate(el=>el.scrollWidth-el.clientWidth)).toBe(0);
    await screenshot(app,"studio","private-auto-narrow",page);
  } finally {await studio.close();}
});

test("bot home confirmation keeps the chosen size and its actions within the window", async () => {
  const studio = await launchStudio({ taskSidebar: false, mockScript: composerModel(({ 本人 }) =>
    ({...assign(本人, "项目目录结构说明", { changesAllowed: false, useWorktree: false }),confirmFirst:true})) });
  try {
    const { page, app } = studio;
    const ws = await project(studio, "AmoStudio");
    const bot = await studio.api<StudioBot>("POST", "/api/bots", {
      name: "项目助手", avatar: "mascot:A1", purpose: "整理项目文档", memory: "", profileId: "codex-mock", model: "mock-model",
      effort: "medium", workspaceId: ws.id, enabled: true,
    });
    await studio.api("POST", "/api/bots/" + bot.id + "/home", {});
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    const input = page.getByRole("textbox", { name: "输入消息", exact: true });
    const dialog = page.getByRole("dialog", { name: "确认创建任务？" });
    const button = (name: string) => dialog.getByRole("button", { name, exact: true });
    const grip = button("调整任务确认弹窗大小");
    const bounds = () => dialog.evaluate(el => [el.clientWidth, el.clientHeight] as const);
    const prompt = "在 AmoStudio 项目里，整理一份项目目录结构说明，仅读取文件。";
    await input.fill(prompt);
    await input.press("Enter");
    await expect(button("取消")).toBeFocused();
    await expect(dialog).toContainText("只读审查");
    await expect(dialog.locator(".bot-home-work-branch")).toHaveText(/· [0-9a-f]{10}/);
    const initial = await bounds();
    const win = await app.browserWindow(page);
    const original = await win.evaluate(main => {
      const size = main.getSize();
      main.setMinimumSize(320, 280);
      main.setSize(700, 526);
      return size;
    });
    await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThan(750);
    expect(await dialog.locator("blockquote").evaluate(el => el.scrollHeight <= el.clientHeight)).toBe(true);
    await screenshot(app, "studio", "bot-home-requested-preview", page);
    const projectPath = dialog.locator(".bot-home-project code");
    await expect(projectPath).toBeHidden();
    await button("完整路径").click();
    await expect(projectPath).toBeVisible();
    await expect(projectPath).toHaveText(ws.path);
    await screenshot(app, "studio", "bot-home-confirm-path", page);
    await button("收起路径").click();
    await expect(projectPath).toBeHidden();
    await win.evaluate((main, [width, height]) => main.setSize(width!, height!), original);
    await expect.poll(() => page.evaluate(() => innerWidth)).toBeGreaterThan(900);

    await dragBy(page, grip, 55, 40);
    const larger = await bounds();
    expect(larger[0]).toBeGreaterThan(initial[0] + 90);
    expect(larger[1]).toBeGreaterThan(initial[1] + 60);
    await dragBy(page, dialog.locator(".bot-action-resize-w"), 32, 0);
    const resized = await bounds();
    expect(resized[0]).toBeLessThan(larger[0] - 50);
    expect(resized[1]).toBe(larger[1]);
    await button("最大化").click();
    expect((await bounds())[0]).toBeGreaterThan(resized[0]);
    await button("还原").click();
    expect(await bounds()).toEqual(resized);
    await page.keyboard.press("Escape");
    await expect(input).toHaveText("");
    await expect(page.getByTestId("msg-user").filter({hasText:prompt})).toHaveCount(1);
    await expect(input).toBeFocused();
    await input.fill(prompt);
    await input.press("Enter");
    await expect(dialog).toBeVisible();
    expect(await bounds()).toEqual(resized);
    await grip.press("ArrowLeft");
    expect(await bounds()).toEqual([resized[0] - 12, resized[1]]);
    await page.keyboard.press("Tab");
    await expect(button("恢复默认大小")).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(grip).toBeFocused();
    await grip.press("Enter");
    await expect.poll(bounds).toEqual(initial);
    await button("关闭").click();

    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    const sections = ["主进程", "后台服务", "界面", "共用协议", "自动化测试", "构建脚本"];
    await input.fill(prompt + "\n" + sections.map((section, i) => [
      `\n${i + 1}. ${section}`,
      "注明每个子目录的用途和入口文件。说明它依赖哪些模块，以及修改后需要运行哪些检查。",
      "列出一个常用功能的调用路径，方便新成员从界面找到对应实现。",
    ].join("\n")).join("\n"));
    await input.press("Enter");
    const message = dialog.locator("blockquote");
    await expect(message).toBeVisible();
    const previewHeight = await message.evaluate(el => el.clientHeight);
    await dragBy(page, grip, 60, 60);
    expect(await message.evaluate(el => el.clientHeight)).toBeGreaterThan(previewHeight + 60);
    await screenshot(app, "studio", "bot-home-confirm-expanded-light", page);
    await win.evaluate(main => main.setSize(375, 480));
    await page.setViewportSize({ width: 375, height: 480 });
    await expect.poll(() => page.evaluate(() => innerWidth)).toBe(375);
    const body = dialog.locator(".bot-home-work-body");
    await expect.poll(() => body.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    expect(await message.evaluate(el => el.clientHeight)).toBeGreaterThan(80);
    expect(await page.evaluate(() => document.documentElement.clientWidth)).toBe(375);
    const action = button("创建并开始");
    await expect(action).toBeInViewport({ ratio: 1 });
    const beforeScroll = await action.boundingBox();
    await screenshot(app, "studio", "bot-home-confirm-narrow-light", page);
    await body.evaluate(el => { el.scrollTop = el.scrollHeight; });
    expect(await body.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    expect(await action.boundingBox()).toEqual(beforeScroll);
    await screenshot(app, "studio", "bot-home-confirm-permissions-light", page);
    await button("恢复默认大小").click();
    await button("取消").click();
    await expect(input).toHaveText("");
    await expect(page.getByTestId("msg-user").last()).toContainText("注明每个子目录");
    expect((await snapshot(studio)).tasks.filter(t => t.workspaceId === ws.id && !t.botId)).toHaveLength(0);
  } finally { await studio.close(); }
});

test("bot station moves and shares its size across tabs and entry points in both themes", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  try {
    const { page, app } = studio;
    const mint = await studio.api<StudioBot>("POST", "/api/bots", {
      name: "薄荷",
      profileId: "codex-mock",
      purpose: "负责交互设计与体验走查，核对深浅主题对比度。",
      avatar: "mascot:B1",
      memory: "核对截图比例。",
      workspaceId: null,
      enabled: true,
    });
    await studio.api<StudioBot>("POST", "/api/bots", {
      name: "小紫",
      profileId: "claude-mock",
      purpose: "可用性复核与边界测试。",
      avatar: "mascot:A1",
      memory: "",
      workspaceId: null,
      enabled: true,
    });
    const project = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Garden") });
    await studio.api<{ task: Task }>("POST", "/api/tasks", {
      title: "核对登录按钮与键盘焦点",
      workspaceId: project.id,
      description: "检查明暗主题下的按钮与弹窗尺寸。",
      holderBotId: mint.id,
    });

    const panel = page.getByTestId("bot-action");
    const grip = page.getByTestId("bot-action-resize-grip");

    // 接口创建成功时，首屏可能还没挂载机器人入口。等头像可见再模拟 03 手势。
    await expect(page.getByTestId("bots-nav").getByRole("button", { name: mint.name, exact: true })).toBeVisible();
    await page.evaluate((id) => {
      window.dispatchEvent(new CustomEvent("amo:bot-action", { detail: { serial: 1, number: "03", ids: [id], items: [] } }));
    }, mint.id);
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("heading", { name: /机器人工位/ })).toBeVisible();
    const beforeOverview = await panel.boundingBox();
    expect(beforeOverview).not.toBeNull();
    await screenshot(app, "studio", "station-overview-dark", page);

    await dragBy(page, panel.locator(".bot-action-head h2"), 36, 20);
    expect((await panel.boundingBox())!.x).toBeGreaterThan(beforeOverview!.x + 25);
    await panel.getByRole("button", { name: "恢复默认大小" }).click();
    expect(Math.abs((await panel.boundingBox())!.x - beforeOverview!.x)).toBeLessThan(3);
    // 拖动右下角抓手调大工位
    await dragBy(page, grip, 90, 60);
    const afterOverview = await panel.boundingBox();
    expect(afterOverview!.width).toBeGreaterThan(beforeOverview!.width + 80);
    expect(afterOverview!.height).toBeGreaterThan(beforeOverview!.height + 50);
    await screenshot(app, "studio", "station-overview-resized-dark", page);

    // 切到浅色主题再拍一张
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await screenshot(app, "studio", "station-overview-resized-light", page);

    // 点击恢复默认大小
    await panel.getByRole("button", { name: "恢复默认大小" }).click();
    const resetOverview = await panel.boundingBox();
    expect(Math.abs(resetOverview!.width - beforeOverview!.width)).toBeLessThan(8);

    // 2. 切到成长工坊，验证共享尺寸并自由缩小/调大
    await panel.getByRole("button", { name: "档案", exact: true }).click();
    await panel.getByRole("button", { name: "成长", exact: true }).click();
    await expect(panel.getByTestId("bot-growth")).toBeVisible();
    const beforeGrowth = await panel.boundingBox();
    await dragBy(page, grip, -90, -55);
    const afterGrowth = await panel.boundingBox();
    expect(afterGrowth!.width).toBeLessThan(beforeGrowth!.width - 60);
    await screenshot(app, "studio", "bot-growth-resized-light", page);
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await screenshot(app, "studio", "bot-growth-resized-dark", page);

    // 切换页签保留尺寸。
    await panel.getByRole("button", { name: "工作", exact: true }).click();
    expect(Math.abs((await panel.boundingBox())!.width - afterGrowth!.width)).toBeLessThan(3);
    await expect(panel.getByRole("heading", { name: /机器人工位/ })).toBeVisible();
    const beforeLab = await panel.boundingBox();
    await dragBy(page, grip, 80, 50);
    const afterLab = await panel.boundingBox();
    expect(afterLab!.width).toBeGreaterThan(beforeLab!.width + 60);
    await screenshot(app, "studio", "bot-lab-resized-dark", page);
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await screenshot(app, "studio", "bot-lab-resized-light", page);

    // 换入口重开，验证工位位置和尺寸都已持久化。
    await dragBy(page, panel.locator(".bot-action-head h2"), -32, 16);
    const placed = (await panel.boundingBox())!;
    expect(placed.x).toBeCloseTo(afterLab!.x - 32, 0);
    expect(placed.y).toBeCloseTo(afterLab!.y + 16, 0);
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await page.evaluate((id) => {
      window.dispatchEvent(new CustomEvent("amo:bot-action", { detail: { serial: 2, number: "lab", ids: [id], items: [] } }));
    }, mint.id);
    await expect(panel).toBeVisible();
    await panel.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
    const reopenedLab = await panel.boundingBox();
    expect(reopenedLab).toEqual(placed);
    await screenshot(app, "studio", "dialog-station-reopened", page);
    expect(Math.abs(reopenedLab!.width - afterLab!.width)).toBeLessThan(6);
    expect(Math.abs(reopenedLab!.height - afterLab!.height)).toBeLessThan(6);
  } finally {
    await studio.close();
  }
});
