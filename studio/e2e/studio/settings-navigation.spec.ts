import { expect, test } from "@playwright/test";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

test("execution checklist mode applies across channels and survives reopening settings", async () => {
  studio = await launchStudio();
  const { page, app, api } = studio;
  const open = async () => {
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("tab", { name: "执行清单", exact: true }).click();
  };
  const radio = (name: string) => page.getByRole("radio", { name, exact: true });
  await open();
  await expect(radio("智能规划")).toBeChecked();
  await screenshot(app, "studio", "execution-plan-settings", page);
  for (const [label, mode] of [["不使用", "off"], ["强制规划", "required"], ["智能规划", "smart"]] as const) {
    await radio(label).check();
    await expect.poll(async () => (await api<{ executionPlanMode: string }>("GET", "/api/settings")).executionPlanMode).toBe(mode);
    await page.keyboard.press("Escape");
    await open();
    await expect(radio(label)).toBeChecked();
  }
});

test("设置关闭和连续跳转只取消一次，旧窗口的关闭动画不影响新页面", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  const events = await page.evaluateHandle(() => {
    const calls: string[] = [];
    window.dispatchEvent(new CustomEvent("amo:open-gorilla-settings", { detail: {
      section: "board", onCancel: () => calls.push("cancel"), onConnected: () => calls.push("connected"),
    } }));
    return calls;
  });
  await expect(dialog.getByRole("heading", { name: "平台接入" })).toBeVisible();
  // Close and navigate from another part of Studio in the very same event loop turn.
  const cancelled = await page.evaluate(calls => {
    document.querySelector<HTMLButtonElement>('button[aria-label="关闭设置"]')!.click();
    const count = calls.length;
    window.dispatchEvent(new CustomEvent("amo:open-settings", { detail: "features" }));
    return count;
  }, events);
  expect(cancelled).toBe(1);
  await expect(dialog.getByRole("heading", { name: "功能开关" })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("amo:open-settings", { detail: "unknown-page" })));
  await expect(dialog.getByTestId("shell-help")).toBeAttached();
  await dialog.getByRole("button", { name: "关闭设置" }).click();
  await expect(dialog).toBeHidden();
  expect(await events.jsonValue()).toEqual(["cancel"]);
  await events.dispose();
});

test("settings groups default expanded, allow independent collapse, remember state and restore after cross-group search", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  await studio.api("POST", "/api/prompt-templates", { title: "每日巡检", body: "检查近期改动，列出需要关注的问题。" });
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  const nav = dialog.getByRole("navigation", { name: "设置分类" });
  const group = (name: string) => nav.getByRole("button", { name, exact: true });

  // All 5 groups open by default so pages are immediately scannable without accordion hunting.
  await expect(nav.getByRole("button", { expanded: true })).toHaveCount(5);
  await expect(group("通用")).toHaveAttribute("aria-expanded", "true");
  await expect(nav.getByRole("tab", { name: "界面", exact: true })).toHaveAttribute("aria-selected", "true");

  // Capture redesigned 界面 page in dark and light themes.
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await screenshot(app, "studio", "settings-redesign-ui-dark", page);
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await screenshot(app, "studio", "settings-redesign-ui-light", page);

  // Switch across groups and capture 提示词模板 in dark and light themes.
  await nav.getByRole("tab", { name: "提示词模板", exact: true }).click();
  await expect(dialog.getByTestId("prompt-preview")).toContainText("检查近期改动");
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await screenshot(app, "studio", "settings-groups-dark", page);
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await screenshot(app, "studio", "settings-groups-light", page);

  // Ctrl+K focuses search; cross-group search filters tabs and restores original selection/expansion on clear.
  await page.keyboard.press("Control+k");
  const search = dialog.getByLabel("搜索设置");
  await expect(search).toBeFocused();
  await search.fill("代理");
  await expect(nav.getByRole("tab")).toHaveCount(1);
  await expect(nav.getByRole("tab", { name: "网络", exact: true })).toHaveAttribute("aria-selected", "true");
  await search.fill("猩球办公");
  await expect(dialog.getByRole("heading", { name: "平台接入" })).toBeVisible();
  await search.fill("维护");
  await expect(nav.getByRole("tab")).toHaveText(["数据管理", "工作树管理", "维护"]);
  await search.fill("没有这个设置xyz");
  await expect(dialog.getByRole("status")).toContainText("没有匹配的设置");
  await search.press("Escape");
  await expect(dialog).toBeVisible();
  await expect(group("模型与会话")).toHaveAttribute("aria-expanded", "true");
  await expect(nav.getByRole("tab", { name: "提示词模板", exact: true })).toHaveAttribute("aria-selected", "true");
  await search.fill("模型");
  await expect(nav.getByRole("tab")).toHaveCount(8);
  await expect(nav.getByRole("tab", { name: "执行清单", exact: true })).toBeVisible();
  await expect(nav.getByRole("tab", { name: "主控读写权限" })).toBeVisible();
  await expect(nav.getByRole("tab", { name: /专题记忆/ })).toBeVisible();
  await expect(nav.getByRole("tab", { name: /模型分工/ })).toBeVisible();
  await expect(nav.getByRole("tab", { name: "子会话", exact: true })).toHaveCount(0);
  await search.fill("子会话");
  await expect(nav.getByRole("tab", { name: "模型分工" })).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "模型分工" })).toBeVisible();
  await screenshot(app, "studio", "settings-session-routing", page);
  await dialog.getByLabel("清空设置搜索").click();
  await expect(search).toBeFocused();
  await expect(dialog.getByTestId("prompt-manager")).toBeVisible();

  // Independent collapse persists across closing & reopening 设置.
  await group("模型与会话").click();
  await expect(group("模型与会话")).toHaveAttribute("aria-expanded", "false");
  await expect(group("通用")).toHaveAttribute("aria-expanded", "true");
  await dialog.getByRole("button", { name: "关闭设置" }).click();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await expect(group("模型与会话")).toHaveAttribute("aria-expanded", "false");
  await expect(dialog.getByTestId("prompt-manager")).toBeVisible();

  // Keyboard navigation: ArrowLeft collapses current group, ArrowRight re-expands, ArrowDown selects tab, Home/End jump.
  await group("模型与会话").click();
  await nav.getByRole("tab", { name: "提示词模板", exact: true }).focus();
  await page.keyboard.press("ArrowLeft");
  await expect(group("模型与会话")).toBeFocused();
  await expect(group("模型与会话")).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("ArrowRight");
  await expect(group("模型与会话")).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("ArrowDown");
  await expect(nav.getByRole("tab", { name: "模型与渠道", exact: true })).toBeFocused();
  await expect(nav.getByRole("tab", { name: "模型与渠道", exact: true })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Home");
  await expect(group("通用")).toBeFocused();
  await page.keyboard.press("End");
  await expect(nav.getByRole("tab", { name: "维护", exact: true })).toBeFocused();

  // Narrow window snapshot (640x460).
  await nav.getByRole("tab", { name: "界面", exact: true }).click();
  await dialog.getByRole("button", { name: "关闭设置" }).click();
  await page.evaluate(() => { localStorage.setItem("amo.settings.size", JSON.stringify({ w: 640, h: 460 })); });
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await screenshot(app, "studio", "settings-groups-small", page);
  await expect(nav.getByRole("tab", { name: "界面", exact: true })).toBeVisible();
});

test("settings reopens the last page and exposes every group's pages", async () => {
  studio = await launchStudio();
  const { page } = studio;
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  const groups = [
    ["通用", ["界面", "外观皮肤", "项目与目录", "便签"]],
    ["模型与会话", ["模型与渠道", "执行清单", "专题记忆", "主控读写权限", "模型分工", "提示词模板", "额度", "用量统计"]],
    ["工具与自动化", ["MCP", "内部插件", "技能展览", "Bots", "Git 编辑器", "值守", "设备连接"]],
    ["高级设置", ["网络", "功能开关", "测试功能"]],
    ["数据与维护", ["数据管理", "工作树管理", "维护"]],
  ] as const;
  for (const [name, children] of groups) {
    const list = dialog.getByRole("tablist", { name, exact: true });
    await expect(list.getByRole("tab")).toHaveText([...children]);
  }
  const foot = dialog.locator(".settings-sidebar-foot");
  await expect(foot.getByRole("button")).toHaveText(["平台接入", "环境与维护"]);
  const platform = foot.getByRole("button", { name: "平台接入" });
  // Wait for the dialog's entry transform before comparing screen coordinates across frames.
  await dialog.evaluate(async (el) => { await Promise.all(el.getAnimations().map((a) => a.finished)); });
  const top = await platform.evaluate(el => el.getBoundingClientRect().top);
  await dialog.locator(".settings-nav").evaluate(el => el.scrollTop = el.scrollHeight);
  expect(await platform.evaluate(el => el.getBoundingClientRect().top)).toBe(top);
  await dialog.getByRole("button", { name: "数据与维护" }).click();
  await platform.click();
  await expect(platform).toHaveAttribute("aria-current", "page");
  await expect(dialog.getByRole("button", { name: "数据与维护" })).toHaveAttribute("aria-expanded", "false");
  await expect(dialog.locator(".settings-page-crumb")).toHaveCount(0);
  await screenshot(studio.app, "studio", "settings-platform-navigation", page);
  await dialog.getByRole("tab", { name: "MCP", exact: true }).click();
  await dialog.getByRole("button", { name: "关闭设置" }).click();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "工具与自动化", exact: true })).toHaveAttribute("aria-expanded", "true");
  await expect(dialog.getByRole("tab", { name: "MCP", exact: true })).toHaveAttribute("aria-selected", "true");
});

test("settings keeps the page title in view and respects reduced motion", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(() => { localStorage.setItem("amo.settings.size", JSON.stringify({ w: 640, h: 460 })); });
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  const title = dialog.getByRole("heading", { name: "界面", exact: true });
  const content = dialog.locator(".settings-page-content");
  const top = (await title.boundingBox())!.y;
  await content.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  expect(await content.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  expect((await title.boundingBox())!.y).toBe(top);

  const general = dialog.getByRole("button", { name: "通用", exact: true });
  await general.focus();
  await general.press("ArrowLeft");
  await general.press("ArrowDown");
  const models = dialog.getByRole("button", { name: "模型与会话", exact: true });
  await expect(models).toBeFocused();
  await models.press("ArrowDown");
  await expect(dialog.getByRole("tab", { name: "模型与渠道", exact: true })).toBeFocused();
  await expect(dialog.getByRole("heading", { name: "模型与渠道", exact: true })).toBeVisible();
  expect(await dialog.evaluate((el) => el.getAnimations({ subtree: true }).filter((a) => a.effect?.getTiming().iterations !== Infinity).length)).toBe(0);
  await screenshot(app, "studio", "settings-workspace-compact-models", page);
});
