import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { BotSkillRef, BotRequest, Session, StudioBot, StudioSettings, Task, Workspace } from "@amo-studio/protocol";
import { Store } from "../../packages/host/dist/store/store.js";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

async function prepare(studio: Studio) {
  const { page, app } = studio;
  const bot = (name: string, profileId: string, purpose: string, avatar: string) =>
    studio.api<StudioBot>("POST", "/api/bots", { name, profileId, purpose, avatar, memory: "", workspaceId: null, enabled: true });
  const mint = await bot("薄荷", "codex-mock", "交互设计", "mascot:B1");
  await bot("小紫", "codex-mock", "可用性检查", "mascot:A1");
  await bot("青柠", "claude-mock", "审查代码", "mascot:D1");
  const project = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Garden") });
  const task = async (title: string) => (await studio.api<{task:Task}>("POST", "/api/tasks", { title, workspaceId: project.id, description:"检查两种主题下的文字对比度" })).task;
  const first = await task("核对登录按钮"), second = await task("测试深色主题");
  const card = (t:Task) => page.getByTestId("task-card").filter({hasText:t.title});
  await expect(card(second)).toBeVisible();
  const source = page.getByTestId("bots-nav").getByRole("button",{name:mint.name,exact:true});
  const panel = page.getByTestId("bot-action");
  const shot = (name:string) => screenshot(app, "studio", "lab-" + name, page);
  const btn = (name: string | RegExp) => panel.getByRole("button",{name,exact:typeof name==="string"});
  const open = async () => {
    await source.click({button:"right"});
    await page.getByText("机器人工位…",{exact:true}).click();
    await expect(btn("聊天")).toBeVisible();
  };
  const close = async () => { await page.keyboard.press("Escape"); await expect(panel).toBeHidden(); };
  const requests = () => studio.api<BotRequest[]>("GET","/api/bot-requests");
  return { page, mint, project, panel, source, open, close, btn, shot, requests, card, first, second };
}

test("orbit station uses the same live settings on all pages and draws the current Bot's stars", async () => {
  test.setTimeout(120000);
  const studio = await launchStudio({ taskSidebar: false, mockScript: () => ({ kind: "text", text: "界面核对完毕。" }) });
  try {
    const { app, page } = studio;
    const project = async (folder: string) => studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace(folder) });
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
    const base = await project("Garden");
    await project("Orchard");
    await project("Studio");
    const common = { profileId: "codex-mock", purpose: "整理项目界面，检查布局和交互。", memory: "检查深浅主题和窄窗口。", enabled: true, workspaceId: base.id };
    const names = ["impeccable", "ui-ux-pro-max"];
    for (const name of names) {
      const dir = join(studio.dataDir, "test-skill-home", ".agents", "skills", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: 检查界面布局。\n---\n核对窗口尺寸。\n`, "utf8");
    }
    const catalog = await studio.api<{ skills: BotSkillRef[] }>("POST", "/api/bot-skills/catalog", { profileId: common.profileId, workspaceId: base.id });
    const skills = catalog.skills.filter(skill => names.includes(skill.name));
    expect(skills).toHaveLength(2);
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { ...common, name: "美化界面", avatar: "mascot:J1", model: "gpt-6.3-astra", effort: "high",
      skills });
    const other = await studio.api<StudioBot>("POST", "/api/bots", { ...common, name: "搭档", avatar: "mascot:B1" });
    for (const [i, text] of ["核对工位导航", "检查资料目录", "查看技能星图"].entries()) {
      await studio.api("POST", `/api/bots/${bot.id}/requests`, { id: "orbit-check-" + i, text, destination: "new" });
      await expect.poll(async () => (await studio.api<BotRequest[]>("GET", "/api/bot-requests")).filter(r => r.status === "completed").length, { timeout: 15000 }).toBe(i + 1);
    }
    const panel = page.getByTestId("bot-action");
    const btn = (name: string) => panel.getByRole("button", { name, exact: true });
    const shot = async (name: string) => {
      await expect.poll(() => panel.locator(".lab-content").evaluate(el => el.scrollWidth - el.clientWidth), { message: name }).toBeLessThanOrEqual(1);
      const profile = panel.locator(".station-profile");
      if (await profile.count()) {
        const margin = await profile.evaluate(el => {
          const area = el.closest(".lab-content")!.getBoundingClientRect(), box = el.getBoundingClientRect();
          return Math.max(box.left - area.left, area.right - box.right) / area.width;
        });
        expect(margin, name).toBeLessThan(.065);
      }
      await screenshot(app, "studio", "station-orbit-" + name, page);
    };
    const saved = async () => (await studio.api<StudioBot[]>("GET", "/api/bots")).find(row => row.id === bot.id);
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click({ button: "right" });
    await page.getByText("机器人工位…", { exact: true }).click();
    await btn("最大化").click();
    await expect(panel.locator(".orbit-map [data-orbit=active]")).toHaveCount(2);
    await expect(panel.locator(".meters")).toHaveText("0待开始0执行中0需要你");
    await expect(panel.locator(".orbit-mini")).toContainText("2 项生效");
    const model = panel.locator(".station-portrait .bot-model-summary");
    await expect(model).toContainText("gpt-6.3-astra");
    await expect(model.locator(".mark")).toBeVisible();
    await expect(model.locator(".effort-summary")).toHaveText("思考 高");
    await shot("00");
    await btn("技能星盘 · 进入成长工坊").click();
    await expect(panel.locator(".astro-star")).toHaveCount(2);
    await shot("20");
    await btn("全休眠").click();
    await expect.poll(async () => (await saved())?.skills?.length ?? 0).toBe(0);
    await btn("聊天").click();
    await expect(panel.locator(".orbit-mini")).toContainText("0 项生效 · 2 项休眠");
    await expect(panel.locator(".orbit-map [data-orbit=dormant]")).toHaveCount(2);
    await btn("档案").click(); await btn("成长").click();
    await btn("全激活").click();
    await expect.poll(async () => (await saved())?.skills?.length).toBe(2);
    await btn("聊天").click();
    await expect(panel.locator(".orbit-mini")).toContainText("2 项生效 · 0 项休眠");
    await btn("档案").click(); await btn("成长").click();
    for (const [i, label] of ["孵化","拜师","家谱"].entries()) {
      await btn(label).click();
      await expect(panel.locator(".bot-growth")).toBeVisible();
      await shot("2" + (i+1));
    }
    await btn("设置").click(); await btn("消息权限").click();
    await expect(panel.locator(".station-stats")).toContainText("并发上限 2 单");
    await expect(panel.getByText("3 个可见项目")).toBeVisible();
    await shot("40");
    const receive = panel.getByRole("switch", { name: "接收 @、群聊和机器人提问" });
    await receive.uncheck();
    await expect.poll(async () => (await saved())?.preferences?.receiveMessages).toBe(false);
    await expect(panel.locator(".station-stats")).toContainText("接收消息已关闭");
    await btn("全部设置").click();
    const search = panel.getByRole("searchbox", { name: "搜索机器人配置" });
    await search.fill("接收 @、群聊和机器人提问");
    await expect(receive).not.toBeChecked();
    await receive.check();
    await expect.poll(async () => (await saved())?.preferences?.receiveMessages).toBe(true);
    await search.fill("");
    await shot("50");
    await btn("接收与接单").click();
    await shot("51");
    await btn("工作").click();
    await panel.locator("summary").filter({ hasText: "备忘和问题" }).click();
    await panel.getByLabel("新待办").fill("核对新版导航");
    await panel.getByLabel("新待办").press("Enter");
    await expect(btn("标完成 #1")).toBeVisible();
    await shot("10");
    await btn("标完成 #1").click();
    await btn("已完成").click();
    await expect(btn("重开 #1")).toBeVisible();
    expect(await studio.api("GET", `/api/bots/${other.id}/items`)).toEqual([]);
    for (const [i, label] of ["执行记录","团队工单","请求记录","自动化"].entries()) {
      if (label === "请求记录") await btn("聊天").click();
      if (label === "自动化") await btn("设置").click();
      await btn(label).click();
      if (label === "请求记录") await expect(panel.getByTestId("bot-request")).toHaveCount(3);
      await shot("1" + (i+1));
    }
    await btn("档案").click(); await btn("资料目录").click();
    await expect(panel.getByRole("region", { name: "文件预览" })).toContainText(common.purpose);
    await shot("30");
    await btn("编辑文件").click();
    await expect(panel.getByRole("textbox", { name: "职责", exact: true })).toHaveValue(common.purpose);
    await shot("31");
    await btn("新建记忆文件").click();
    const note = panel.getByLabel("记忆文件内容");
    await note.fill("请保留这份草稿");
    await btn("名称和头像").click();
    await page.getByRole("dialog", { name: "名称和头像", exact: true }).getByRole("button", { name: "完成" }).click();
    await expect(note).toHaveValue("请保留这份草稿");
    await page.keyboard.press("Escape");
    await page.getByRole("alertdialog").getByRole("button", { name: "取消" }).click();
    await expect(note).toHaveValue("请保留这份草稿");
    await btn("资料收集").click();
    await page.getByRole("alertdialog").getByRole("button", { name: "放弃更改" }).click();
    await expect(panel.getByLabel("资料内容")).toBeVisible();
    await shot("32");
    await btn("聊天").click();
    await btn("分别发消息").click();
    await panel.getByLabel(other.name, { exact: true }).check();
    await panel.getByLabel("消息内容").fill("核对页面布局");
    await btn("保存草稿").click();
    await shot("41");
    await btn("群聊").click();
    await shot("42");
    await btn("分别发消息").click();
    await panel.getByRole("button", { name: /载入草稿/ }).click();
    await expect(panel.getByLabel("消息内容")).toHaveValue("核对页面布局");
    expect(await studio.api<BotRequest[]>("GET", "/api/bot-requests")).toHaveLength(3);
    await btn("还原").click();
    await btn("设置").click(); await btn("消息权限").click();
    for (const [width, height] of [[1418,940], [960,640], [580,760]] as const) {
      await panel.evaluate((el, [w,h]) => { el.style.width = w + "px"; el.style.height = h + "px"; }, [width,height]);
      const grid = panel.locator(".station-config-grid");
      const layout = await grid.evaluate(el => {
        const area = el.closest(".lab-content")!, box = area.getBoundingClientRect();
        return { gap: box.bottom - el.getBoundingClientRect().bottom, scroll: area.scrollHeight - area.clientHeight,
          columns: getComputedStyle(el).gridTemplateColumns.split(" ").length };
      });
      expect(layout.columns).toBe(width >= 840 ? 2 : 1);
      if (width >= 840) {
        expect(layout.gap, String(width)).toBeGreaterThanOrEqual(0);
        expect(layout.gap, String(width)).toBeLessThan(85);
        expect(layout.scroll, String(width)).toBeLessThanOrEqual(1);
        await expect(panel.locator(".station-switch-hint").first()).toBeVisible();
        await shot("40-" + width);
      } else {
        await expect(panel.locator(".station-switch-hint").first()).toBeHidden();
        await receive.scrollIntoViewIfNeeded();
        await expect(receive).toBeInViewport();
        await panel.locator(".lab-content").evaluate(el => el.scrollTop = 0);
      }
    }
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await shot("40-narrow");
    await btn("聊天").click();
    await shot("00-narrow");
  } finally { await studio.close(); }
});

test("station header pauses and resumes only the current Bot", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  try {
    const { page, mint, panel, open, btn, shot } = await prepare(studio);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await open();
    await btn("设置").click();
    const header = panel.locator(".station-profile");
    const enabled = async () => (await studio.api<StudioBot[]>("GET", "/api/bots")).filter(bot => !bot.enabled).map(bot => bot.id);
    const power = header.getByRole("switch", { name: "运行当前机器人" });
    await expect(power).toBeChecked();
    await expect(header).not.toContainText("待处理");
    await expect(header.getByRole("button", { name: "名称和头像" })).toBeVisible();
    await expect(header.getByRole("button", { name: "导出摘要" })).toBeVisible();
    const layout = await header.evaluate(el => {
      const box = el.getBoundingClientRect(), avatar = el.querySelector(".bot-avatar")!.getBoundingClientRect();
      return {
        offset: Math.abs(avatar.left + avatar.width / 2 - box.left - box.width / 2),
        left: el.querySelector("label")!.getBoundingClientRect().right < avatar.left,
        right: el.querySelector(".station-profile-actions")!.getBoundingClientRect().left > avatar.right,
      };
    });
    expect(layout.offset).toBeLessThan(1);
    expect(layout.left && layout.right).toBe(true);
    const skyAnimations = () => header.evaluate(el => el.getAnimations({ subtree: true })
      .filter((a): a is CSSAnimation => a instanceof CSSAnimation && a.animationName.startsWith("station-"))
      .map(a => a.animationName));
    await expect.poll(skyAnimations).toEqual(expect.arrayContaining(["station-twinkle", "station-moon", "station-meteor"]));
    await shot("power-active");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect.poll(skyAnimations).toEqual([]);
    await power.uncheck();
    await expect.poll(enabled).toEqual([mint.id]);
    await expect(header).toContainText("已暂停");
    await shot("power-paused");
    await power.check();
    await expect.poll(enabled).toEqual([]);
    await expect(header).toContainText("已启用");
  } finally { await studio.close(); }
});

test("station settings keep search and keyboard focus, save notifications and open the live skill sky", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  try {
    const { page, mint, project, panel, open, btn, shot } = await prepare(studio);
    const locked = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Lake") });
    const expected = (await studio.api<StudioSettings>("GET", "/api/settings")).executionPolicy!;
    await studio.api("PUT", "/api/execution-policy", { expected, value: { projects: [
      { workspaceId: project.id, path: project.path, mode: "standard" },
      { workspaceId: locked.id, path: locked.path, mode: "read-only" },
    ] } });
    const dialog = (name: string) => page.getByRole("dialog", { name, exact: true });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await open();
    await btn("设置").click();
    const search = panel.getByRole("searchbox", { name: "搜索机器人配置" });
    const grid = panel.locator(".station-config-grid");
    await expect(grid.locator("section")).toHaveCount(4);
    await expect.poll(() => grid.evaluate(el => getComputedStyle(el).gridTemplateColumns.split(" ").length)).toBe(2);
    await shot("station-settings");
    await search.fill("开发项目");
    await expect(btn("巡视")).toBeHidden();
    await expect(btn("权限")).toHaveCount(0);
    const scope = btn("工作范围与自主工作");
    await scope.click();
    const permission = dialog("工作范围与自主工作");
    const header = permission.locator(".station-detail-header");
    await expect(header).toContainText(mint.name);
    await expect(header.locator(".bot-avatar img")).toBeVisible();
    const list = permission.getByRole("group", { name: "可接开发任务的项目" });
    const garden = list.getByRole("checkbox", { name: "允许接开发任务 Garden" });
    const lake = list.getByRole("checkbox", { name: "允许接开发任务 Lake" });
    const policy = async () => (await studio.api<StudioBot[]>("GET", "/api/bots")).find(b => b.id === mint.id)?.assignmentPolicy;
    await expect(permission.locator(".bot-chat-permission, .ptile, .bot-assignment-policy select")).toHaveCount(0);
    await expect(list.locator("label").filter({ hasText: "Garden" })).toContainText("标准开发");
    await expect(list.locator("label").filter({ hasText: "Lake" })).toContainText("只读");
    await expect(lake).toBeDisabled();
    await expect(garden).not.toBeChecked();
    await expect.poll(() => permission.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return Math.max(Math.abs(rect.left + rect.width / 2 - innerWidth / 2), Math.abs(rect.top + rect.height / 2 - innerHeight / 2));
    })).toBeLessThan(2);
    await garden.click();
    const approval = page.getByRole("alertdialog", { name: "允许接开发任务？" });
    await expect(approval).toContainText("Garden");
    await expect(approval).toContainText("标准开发");
    await screenshot(studio.app, "studio/permissions-live-20261228-1350", "bot-scope-confirm", page);
    await approval.getByRole("button", { name: "取消" }).click();
    await expect(garden).not.toBeChecked();
    expect(await policy()).toBeUndefined();
    await garden.click();
    await approval.getByRole("button", { name: "授权此项目" }).click();
    await expect.poll(policy).toEqual({ mode: "project", workspaceIds: [project.id] });
    await page.keyboard.press("Escape");
    await expect(scope).toBeFocused();
    await scope.click();
    await expect(garden).toBeChecked();
    await expect(lake).not.toBeChecked();
    await expect(lake).toBeDisabled();
    await screenshot(studio.app, "studio/permissions-live-20261228-1350", "bot-scope-reopened", page);
    await garden.uncheck();
    await expect.poll(policy).toEqual({ mode: "project", workspaceIds: [] });
    const done = permission.getByRole("button", { name: "完成" });
    await done.focus();
    await page.keyboard.press("Tab");
    await expect(permission.getByRole("button", { name: "返回 Bot 设置" })).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(done).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(permission).toBeHidden();
    await expect(scope).toBeFocused();
    await expect(search).toHaveValue("开发项目");
    await search.fill("");
    await btn("工位通知").click();
    const notify = dialog("工位通知");
    const completed = notify.getByRole("switch", { name: "收到回复" });
    const next = !await completed.isChecked();
    await completed.click();
    await notify.getByRole("button", { name: "完成" }).click();
    await expect.poll(async () => (await studio.api<StudioBot[]>("GET", "/api/bots")).find(b => b.id === mint.id)?.preferences?.notifications.completed).toBe(next);
    await btn("记忆文件夹").click();
    const notes = dialog("记忆文件夹");
    await notes.getByRole("button", { name: "新建记忆文件" }).click();
    await notes.getByLabel("记忆文件内容").fill("保留草稿");
    await page.keyboard.press("Escape");
    const discard = page.getByRole("alertdialog", { name: "放弃未保存的更改？" });
    await discard.getByRole("button", { name: "取消" }).click();
    await expect(notes.getByLabel("记忆文件内容")).toHaveValue("保留草稿");
    await page.keyboard.press("Escape");
    await discard.getByRole("button", { name: "放弃更改" }).click();
    await expect(notes).toBeHidden();
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await panel.evaluate(el => { el.style.width = "580px"; });
    await expect.poll(() => grid.evaluate(el => getComputedStyle(el).gridTemplateColumns.split(" ").length)).toBe(1);
    await expect.poll(() => grid.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await search.scrollIntoViewIfNeeded();
    await shot("station-settings-narrow-light");
    await search.fill("星图");
    await btn("技能").click();
    await dialog("技能").getByRole("button", { name: "打开技能星盘" }).click();
    await expect(dialog("技能")).toBeHidden();
    const growth = panel.getByTestId("bot-growth");
    await expect(growth.getByTestId("bot-astrolabe-sky")).toBeVisible();
    const edition = growth.getByLabel("星盘外观");
    await edition.selectOption("constellation");
    await expect(growth).toHaveAttribute("data-edition", "constellation");
    await btn("暂停旋转").click();
    await expect(btn("继续旋转")).toHaveAttribute("aria-pressed", "true");
    await shot("station-sky-narrow-light");
    await btn("继续旋转").click();
    await edition.selectOption("");
    await expect(edition).toHaveValue("");
  } finally { await studio.close(); }
});

test("station model row and header show the channel and animate only the highest effort", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  try {
    const { page, panel, open, btn, shot } = await prepare(studio);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await open();
    await btn("设置").click();
    const row = btn("模型");
    const header = panel.locator(".station-portrait .bot-model-summary");
    await expect(header.locator(".effort-summary")).toHaveText("思考 高");
    await expect(row.locator(".mark")).toBeVisible();
    const icon = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 32;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "#3983ed";
      ctx.fillRect(0, 0, 32, 32);
      ctx.fillStyle = "white";
      ctx.font = "bold 24px sans-serif";
      ctx.fillText("✦", 4, 25);
      return canvas.toDataURL();
    });
    await studio.api("PUT", "/api/profiles/codex-mock/icon", { icon });
    await expect(row.locator("img")).toHaveAttribute("src", icon);
    await expect(header.locator("img")).toHaveAttribute("src", icon);
    for (const key of ["End", "Home"]) {
      await row.click();
      const detail = page.getByRole("dialog", { name: "模型", exact: true });
      await detail.getByTestId("effort").click();
      const slider = page.getByRole("slider");
      await slider.press(key);
      const label = await slider.getAttribute("aria-valuetext");
      await slider.press("Escape");
      await detail.getByRole("button", { name: "完成" }).click();
      const badge = row.locator(".effort-summary");
      await expect(badge).toHaveText("思考 " + label);
      await expect(header.locator(".effort-summary")).toHaveText("思考 " + label);
      await expect.poll(() => badge.evaluate(el => getComputedStyle(el, "::before").animationName)).toBe(key === "End" ? "effort-edge-drift" : "none");
      if (key === "End") await shot("station-model-highest");
    }
  } finally { await studio.close(); }
});

test("station profile opens every editor and keeps unsaved patrol instructions", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  try {
    const { page, panel, open, btn, shot } = await prepare(studio);
    await open();
    await btn("设置").click();
    for (const label of ["名称和头像", "模型", "电脑", "默认项目", "记忆整理", "角色职责", "记忆", "工作范围与自主工作", "谁可以提问", "技能", "巡视"]) {
      await btn(label).click();
      const detail = page.getByRole("dialog", { name: label, exact: true });
      await expect(detail).toBeVisible();
      if (label === "模型") {
        const trigger = detail.getByRole("button", { name: /^选择模型/ });
        await trigger.click();
        await expect(detail.getByRole("group", { name: "全部型号" })).toBeVisible();
        await shot("station-model");
        await trigger.press("Escape");
        await expect(trigger).toHaveAttribute("aria-expanded", "false");
      } else if (label === "角色职责") {
        await expect(detail.getByLabel("职责", { exact: true })).toHaveValue("交互设计");
        await shot("station-documents");
      } else if (label === "技能") {
        await detail.getByRole("button", { name: "添加技能" }).click();
        await expect(page.getByRole("searchbox", { name: "搜索技能" })).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(detail).toBeVisible();
      } else if (label === "巡视") {
        await detail.getByRole("button", { name: "新建巡视" }).click();
        await detail.getByLabel("巡视指令").fill("查看待办");
        await detail.getByRole("button", { name: "完成" }).click();
        await page.getByRole("alertdialog").getByRole("button", { name: "取消" }).click();
        await expect(detail.getByLabel("巡视指令")).toHaveValue("查看待办");
        await detail.getByRole("button", { name: "保存计划" }).click();
        await expect(detail.getByRole("button", { name: "新建巡视" })).toBeVisible();
      }
      const body = detail.locator(".bot-editor-scroll");
      await expect.poll(() => body.evaluate(el => el.scrollWidth - el.clientWidth), { message: label }).toBeLessThanOrEqual(1);
      await detail.getByRole("button", { name: "完成" }).click();
      await expect(detail).toBeHidden();
      await expect(btn(label)).toBeFocused();
    }
    const patrol = panel.getByRole("switch", { name: "启用巡视", exact: true });
    await expect(patrol).toBeChecked();
    await patrol.click();
    await expect(patrol).not.toBeChecked();
    await btn("档案").click();
    await btn("资料收集").click();
    await panel.getByLabel("资料内容").fill("需要核对的内容");
    await btn("加入资料收集").click();
    await expect(panel.getByText("已收集 · 1")).toBeVisible();
    await shot("station-collection");
  } finally { await studio.close(); }
});

test("station session list opens the selected conversation", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  try {
    const { page, mint, open, btn, panel, shot } = await prepare(studio);
    await studio.api("POST", "/api/bots/" + mint.id + "/home", {});
    const topics = ["核对登录按钮的明暗主题", "检查工作清单在窄窗口中的布局", "整理本周界面验收结果"];
    for (const [i, text] of topics.entries()) {
      await studio.api("POST", "/api/bots/" + mint.id + "/chat", { id: "desk-chat-" + i, text });
    }
    await open();
    await btn("工作").click();
    await btn("执行记录").click();
    const rows = panel.locator(".desk-session");
    await expect(rows).toHaveCount(4);
    await expect(panel.locator(".desk-parallel, .desk-failed")).toHaveCount(0);
    await shot("session-list");
    await rows.filter({ hasText: topics[1] }).click();
    await expect(panel).toBeHidden();
    await expect(page.getByText(topics[1]!, { exact: true }).first()).toBeVisible();
  } finally { await studio.close(); }
});

test("station session alerts show parallel work, shared edits and repeated failures only while relevant", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  try {
    const { page, mint, open, btn, panel, shot } = await prepare(studio);
    const home = await studio.api<Session>("POST", "/api/bots/" + mint.id + "/home", {});
    const store = new Store(join(studio.dataDir, "studio.db"));
    try {
      const create = (title: string, status: "running" | "error") => store.createSession({
        taskId: home.taskId, workspaceId: home.workspaceId, topicId: null, parentId: null, kind: "main",
        runtime: "codex", runtimeRef: null, writer: "workbench", profileId: "codex-mock", title, status,
      });
      const turn = (s: Session, id: string, state: "running" | "failed") => store.appendItem({
        sessionId: s.id, createdAt: s.createdAt, type: "turn", id, turnId: id, state, startedAt: s.createdAt,
      });
      const a = create("调整登录页按钮间距", "running"), b = create("适配登录页深色主题", "running");
      for (const s of [a, b]) {
        turn(s, s.id + "-turn", "running");
        store.appendItem({ sessionId: s.id, createdAt: s.createdAt, type: "tool", id: s.id + "-edit", name: "edit", status: "completed",
          summary: "修改样式", files: [{ path: "src/login/Button.css", added: 1, removed: 0, change: "update" }] });
      }
      const failed = create("运行登录流程回归测试", "error");
      turn(failed, "first", "failed");
      turn(failed, "second", "failed");
      const single = create("核对登录页文案", "error");
      turn(single, "single", "failed");
      const show = async () => {
        await page.reload();
        await open();
        await btn("工作").click();
        await btn("执行记录").click();
        await expect(panel.locator(".desk-session")).toHaveCount(5);
      };
      await show();
      const notice = panel.locator(".desk-parallel");
      await expect(notice.locator("summary")).toContainText("2 个会话在同一目录并行工作");
      await expect(notice.locator("summary")).toContainText("src/login/Button.css");
      await expect(panel.locator(".desk-failed")).toHaveText("连续失败 2 轮，查看报错");
      await shot("session-alerts");
      await notice.locator("summary").click();
      await expect(notice.locator(".desk-details strong")).toHaveText("src/login/Button.css");
      const desk = panel.getByTestId("bot-desk");
      await desk.evaluate(el => el.style.width = "340px");
      expect(await desk.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await notice.screenshot({ path: "screenshots/studio/lab-session-alerts-narrow.png" });
      store.updateSession(b.id, { status: "completed" });
      store.updateSession(failed.id, { status: "completed" });
      await show();
      await expect(panel.locator(".desk-parallel, .desk-failed")).toHaveCount(0);
    } finally { store.close(); }
  } finally { await studio.close(); }
});

test("merged station entries keep work, history, memory and growth features reachable", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  try {
    const { page, open, btn, panel, shot } = await prepare(studio);
    await open();

    const overview = panel.locator(".station-dialog-overview");
    await expect(overview.locator(":scope > .columns:first-child")).toBeVisible();
    await expect(btn("全部设置")).toHaveCount(0);
    const delivery = overview.getByRole("region", { name: "交付记录" });
    await expect(delivery).toContainText("验收通过 0 次");
    await expect(delivery).toContainText("退回修改 0 次");
    await expect(btn("最近产出")).toBeVisible();
    await expect(btn("复用流程")).toHaveCount(0);
    await shot("overview-cards");

    await btn("工作").click();
    for (const label of ["工作清单", "执行记录"]) await expect(btn(label)).toBeVisible();
    await btn("工作清单").click();
    await expect(panel.getByRole("region", { name: "机器人工作清单" })).toBeVisible();
    await shot("merged-work-entries");
    await btn("执行记录").click();
    await expect(panel.getByTestId("bot-desk")).toBeVisible();
    await expect(panel.getByText(/更多执行详情|工具脚印/)).toHaveCount(0);
    await expect(panel.getByText("暂无关联会话")).toBeVisible();
    await btn("聊天").click(); await btn("请求记录").click();
    await expect(panel.getByText("暂无请求记录")).toBeVisible();
    await btn("聊天").click();
    await expect(btn("记忆管理")).toBeVisible();
    await expect(btn("分别发消息")).toBeVisible();
    await btn("档案").click();
    for (const label of ["资料目录", "编辑职责与记忆", "资料收集"]) await expect(btn(label)).toBeVisible();
    await btn("聊天").click();
    for (const label of ["分别发消息", "群聊"]) await expect(btn(label)).toBeVisible();
    await expect(btn("带我看")).toHaveCount(0);
    await shot("merged-collaboration-entries");
    await btn("设置").click();
    for (const label of ["机器人配置", "接收与接单", "自动化", "消息权限"]) await expect(btn(label)).toBeVisible();
    await expect(btn("玩法开关")).toHaveCount(0);
    await btn("档案").click(); await btn("成长").click();
    const growth = panel.getByTestId("bot-growth");
    for (const label of ["装备", "孵化", "拜师", "家谱"]) await expect(growth.getByRole("button", { name: new RegExp(label) })).toBeVisible();
    await expect(panel).not.toContainText(/许愿池|体检|探索地图|合作伙伴/);
    await shot("merged-growth-entries");
  } finally { await studio.close(); }
});

test("62–64, 69–70, 74, 76, 85 classify and preview a meal, confirm text memory, switch off and restore", async () => {
  const s = await launchStudio();
  try {
    const { page, panel, source, open, close, btn, shot, requests, card, first, second } = await prepare(s);
    await source.hover(); await page.mouse.down(); await card(first).hover(); await page.keyboard.down("Shift");
    await expect(page.locator(".bot-drag-preview strong")).toContainText("背包 1");
    await card(second).hover(); await expect(page.locator(".bot-drag-preview strong")).toContainText("背包 2");
    await shot("gather");
    await page.keyboard.up("Shift"); await page.mouse.up();
    await panel.locator(".lab-meal button").first().click();
    await expect(panel.getByLabel("引用内容 1")).toBeVisible();
    await panel.getByLabel("资料用途 1").selectOption({label:"需要检查"});
    await panel.getByRole("button", { name: "更多设置" }).click();
    await panel.getByLabel("附上对象定位").check();
    await expect(panel.locator(".brief-tools b, .brief-cost b, .bot-action-code")).toHaveCount(0);
    await shot("meal");
    await panel.getByLabel("加入工作契约").check();
    await panel.getByLabel("核对范围").fill("仅检查登录页，不修改其他界面");
    await panel.getByLabel("验收标准").fill("提供两种主题下的截图");
    await panel.getByLabel("加入交付包").check();
    await panel.getByLabel("验证证据").fill("已核对按钮间距");
    await panel.getByLabel("遗留问题").fill("窄屏需复测");
    await panel.locator(".bot-brief-preview summary").click();
    await expect(panel.locator(".bot-brief-preview")).toContainText("窄屏需复测");
    await expect(panel.locator(".bot-brief-preview")).toContainText("需要检查");
    await panel.locator(".bot-brief-foot").scrollIntoViewIfNeeded(); await shot("contract"); await close();
    const feed = (type:string) => source.evaluate((el,t)=>{
      const dataTransfer = new DataTransfer(); dataTransfer.setData("text/plain","界面验收需要同时检查明暗主题。");
      el.dispatchEvent(new DragEvent(t,{dataTransfer,bubbles:true,cancelable:true}));
    },type);
    await feed("dragover"); await expect(page.locator(".robot-desktop-hint")).toContainText("松手把文字"); await shot("feed");
    await feed("drop"); await panel.locator(".bot-brief-doc summary").click();
    await panel.getByLabel("引用内容 1").fill("界面验收需要检查明暗主题与键盘焦点。");
    await shot("food"); await btn("更多设置").click(); await btn("存入记忆").click();
    await expect(panel.getByLabel("新增记忆")).toHaveValue("界面验收需要检查明暗主题与键盘焦点。");
    await btn("预览记忆").click(); await shot("vault"); await btn("确认追加记忆").click();
    await expect(panel).toContainText("已追加到长期记忆"); await close();
    await open(); await btn("设置").click(); await panel.getByText("拖拽与取材", { exact: true }).click();
    await panel.getByText("拖文字喂给机器人",{exact:false}).click(); await shot("switches"); await close();
    await feed("dragover"); await expect(page.locator(".robot-desktop-hint")).toHaveCount(0);
    await open(); await btn("设置").click(); await panel.getByText("拖拽与取材", { exact: true }).click();
    await expect(panel.getByRole("checkbox", { name: /拖文字喂给机器人/ })).toBeVisible();
    expect(await requests()).toHaveLength(0);
  } finally { await s.close(); }
});

test("retired wish, health, map and tour tools stay out of the station",async()=>{
  const s = await launchStudio();
  try {
    const { page, open, btn, panel, source, shot, requests } = await prepare(s);
    await open();
    await expect(panel).not.toContainText(/许愿池|保存愿望|开始体检|探索地图|带我看|记忆保险箱/);
    await btn("档案").click(); await btn("资料收集").click();
    await expect(panel.getByLabel("资料内容")).toBeVisible();
    await panel.getByLabel("资料名称").fill("本地验收笔记");
    await panel.getByLabel("资料内容").fill("先核对暗色主题，再检查键盘焦点。");
    await btn("加入资料收集").click();
    await expect(panel.getByText("本地验收笔记")).toBeVisible();
    await shot("materials");
    await btn("交办任务").click();
    const preview = page.getByRole("dialog", { name: "交办预览" });
    await expect(preview.getByLabel("任务标题")).toHaveValue("先核对暗色主题，再检查键盘焦点。");
    await expect(preview.getByRole("button", {name:"确认交办"})).toBeEnabled();
    await preview.getByRole("button", {name:"返回编辑"}).click();
    await expect(panel.getByText("本地验收笔记")).toBeVisible();
    expect(await requests()).toHaveLength(0);
    await btn("存入记忆").click();
    await expect(panel.getByLabel("新增记忆")).toHaveValue("先核对暗色主题，再检查键盘焦点。");
    await btn("预览记忆").click();
    await expect(panel.getByText(/保存后的全文/)).toBeVisible();
    await btn("确认追加记忆").click();
    await expect(panel).toContainText("已追加到长期记忆");
    await btn("档案").click(); await btn("资料收集").click();
    await btn("带入聊天").click();
    await expect(page.getByRole("textbox", { name: "聊天消息" })).toContainText("先核对暗色主题");
    expect(await requests()).toHaveLength(0);
  } finally { await s.close(); }
});

test("sends individual messages once and keeps the group view separate",async()=>{
  const s = await launchStudio({mockScript:()=>({kind:"text",text:"建议加测键盘焦点。"})});
  try {
    const { open, btn, panel, shot, requests } = await prepare(s);
    await open(); await btn("聊天").click(); await btn("分别发消息").click();
    await panel.getByLabel("消息内容").fill("请核对登录按钮的键盘焦点。");
    await panel.getByLabel("青柠", { exact: true }).check();
    const selected = panel.locator(".duo-roster label").filter({ hasText: "青柠" });
    await expect(selected.locator(".mark")).toBeVisible();
    await expect(selected).toContainText("思考");
    await panel.getByText("预览消息全文").click();
    await expect(panel.locator(".lab-relay details")).toContainText("来自「薄荷」的消息");
    await shot("invite"); expect(await requests()).toHaveLength(0);
    await btn("分别发送给 1 位").click();
    await expect(panel).toContainText("已发起 1 条消息");
    await expect(panel.locator(".duo-turn .bot-avatar")).toBeVisible();
    await expect.poll(async () => (await requests()).length).toBe(1);
    await shot("invite-sent");
    await btn("返回草稿").click();
    await btn("群聊").click();
    await expect(panel.getByLabel("团队名称")).toBeVisible();
    expect(await requests()).toHaveLength(1);
  } finally { await s.close(); }
});
