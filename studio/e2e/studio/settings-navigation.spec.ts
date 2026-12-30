import { selectSettingsPage } from "../support/settings.js";
import { expect, test } from "@playwright/test";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

test("subagent collaboration preference is searchable and survives reopening settings", async () => {
  studio = await launchStudio();
  const { page, app, api } = studio;
  const open = page.getByRole("button", { name: "设置", exact: true });
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  const group = dialog.getByRole("radiogroup", { name: "子代理协作" });
  await open.click();
  const search = dialog.getByLabel("搜索设置");
  await search.fill("SubAgent");
  await search.press("Enter");
  await expect(group.getByRole("radio", { name: "主动协作" })).toBeChecked();
  await expect(group.getByRole("radio", { name: "主动协作" })).toBeFocused();
  await expect(group).toBeInViewport();
  const limit = dialog.getByRole("combobox", { name: "只读助手上限" });
  const savedLimit = async () => (await api<{ subagentLimit: number }>("GET", "/api/settings")).subagentLimit;
  await expect(limit).toHaveValue("4");
  await expect(limit.locator("option")).toHaveText(Array.from({ length: 10 }, (_, i) => i === 3 ? "4 个（默认）" : `${i + 1} 个`));
  await expect.poll(savedLimit).toBe(4);
  await screenshot(app, "studio", "subagent-limit-default", page);
  for (const value of [1, 10]) {
    await limit.selectOption(String(value));
    await expect.poll(savedLimit).toBe(value);
    await expect(limit).toBeEnabled();
    await expect(limit).toHaveValue(String(value));
    await screenshot(app, "studio", "subagent-limit-" + value, page);
  }
  for (const [label, mode] of [["仅按要求", "manual"], ["主动协作", "proactive"]] as const) {
    const radio = group.getByRole("radio", { name: label });
    await radio.check();
    await expect.poll(async () => (await api<{ subagentMode: string }>("GET", "/api/settings")).subagentMode).toBe(mode);
    await dialog.getByRole("button", { name: "关闭设置" }).click();
    await open.click();
    await expect(radio).toBeChecked();
    await expect(limit).toBeEnabled({ enabled: mode === "proactive" });
    await expect(limit).toHaveValue("10");
    await expect.poll(savedLimit).toBe(10);
    await limit.scrollIntoViewIfNeeded();
    await screenshot(app, "studio", "subagent-limit-reopen-" + mode, page);
    await expect(dialog.getByRole("radio", { name: "智能规划" })).toBeChecked();
  }
});

test("execution checklist mode applies across channels and survives reopening settings", async () => {
  studio = await launchStudio();
  const { page, app, api } = studio;
  const open = async () => {
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await selectSettingsPage(page.getByRole("dialog", { name: "设置", exact: true }), "对话与快捷键");
  };
  const radio = (name: string) => page.getByRole("radio", { name, exact: true });
  await open();
  await radio("智能规划").scrollIntoViewIfNeeded();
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

test("settings groups default to preferences, allow independent collapse, remember state and restore after cross-group search", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  await studio.api("POST", "/api/prompt-templates", { title: "每日巡检", body: "检查近期改动，列出需要关注的问题。" });
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  const nav = dialog.getByRole("navigation", { name: "设置分类" });
  const group = (name: string) => nav.getByRole("button", { name, exact: true });

  await expect(nav.getByRole("button", { expanded: true })).toHaveCount(1);
  await expect(group("使用偏好")).toHaveAttribute("aria-expanded", "true");
  await expect(nav.getByRole("tab", { name: "对话与快捷键", exact: true })).toHaveAttribute("aria-selected", "true");

  // Capture redesigned 界面 page in dark and light themes.
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await screenshot(app, "studio", "settings-redesign-ui-dark", page);
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await screenshot(app, "studio", "settings-redesign-ui-light", page);

  // Switch across groups and capture 提示词模板 in dark and light themes.
  await selectSettingsPage(dialog, "提示词模板");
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
  await expect(dialog.locator(".settings-search-result")).toContainText("连接方式");
  await search.fill("猩球办公");
  await expect(dialog.locator(".settings-search-result").filter({ hasText: "平台接入" })).toBeVisible();
  await search.fill("维护");
  await expect(dialog.locator(".settings-search-result")).toHaveText(["环境与维护"]);
  await search.fill("没有这个设置xyz");
  await expect(dialog.getByRole("status")).toContainText("没有匹配的设置");
  await search.press("Escape");
  await expect(dialog).toBeVisible();
  await expect(group("模型与会话")).toHaveAttribute("aria-expanded", "true");
  await expect(nav.getByRole("tab", { name: "提示词模板", exact: true })).toHaveAttribute("aria-selected", "true");
  await search.fill("模型");
  await expect(nav.getByRole("tab")).toHaveCount(6);
  await expect(nav.getByRole("tab", { name: "执行清单", exact: true })).toHaveCount(0);
  await expect(nav.getByRole("tab", { name: "执行权限" })).toHaveCount(0);
  await expect(nav.getByRole("tab", { name: /专题记忆/ })).toBeVisible();
  await expect(nav.getByRole("tab", { name: /模型分工/ })).toBeVisible();
  await expect(nav.getByRole("tab", { name: "子会话", exact: true })).toHaveCount(0);
  await search.fill("子会话");
  await expect(nav.getByRole("tab", { name: "模型分工" })).toBeVisible();
  await expect(dialog.locator(".settings-search-result").filter({ hasText: "模型分工" })).toBeVisible();
  await screenshot(app, "studio", "settings-session-routing", page);
  await dialog.getByLabel("清空设置搜索").click();
  await expect(search).toBeFocused();
  await expect(dialog.getByTestId("prompt-manager")).toBeVisible();

  // Independent collapse persists across closing & reopening 设置.
  await group("模型与会话").click();
  await expect(group("模型与会话")).toHaveAttribute("aria-expanded", "false");
  await expect(group("使用偏好")).toHaveAttribute("aria-expanded", "true");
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
  await expect(group("使用偏好")).toBeFocused();
  await page.keyboard.press("End");
  await expect(group("系统与数据")).toBeFocused();

  // Narrow window snapshot (640x460).
  await nav.getByRole("tab", { name: "对话与快捷键", exact: true }).click();
  await dialog.getByRole("button", { name: "关闭设置" }).click();
  await page.evaluate(() => { localStorage.setItem("amo.settings.size", JSON.stringify({ w: 640, h: 460 })); });
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await screenshot(app, "studio", "settings-groups-small", page);
  await expect(nav.getByRole("tab", { name: "对话与快捷键", exact: true })).toBeVisible();
});

test("settings reopens the last page and exposes every group's pages", async () => {
  studio = await launchStudio();
  const { page } = studio;
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  const groups = [
    ["使用偏好", ["通知与侧边栏", "对话与快捷键", "外观皮肤", "便签"]],
    ["模型与会话", ["模型与渠道", "模型分工", "专题记忆", "提示词模板", "额度", "数据统计"]],
    ["项目与权限", ["项目与目录", "工作树管理", "操作确认", "Git 编辑器"]],
    ["工具与自动化", ["Unity 验收", "Bots", "技能展览", "MCP", "值守", "设备连接"]],
    ["系统与数据", ["网络", "功能开关", "测试功能", "数据管理"]],
  ] as const;
  for (const [name, children] of groups) {
    if (name !== "使用偏好") await dialog.getByRole("button", { name, exact: true }).click();
    const list = dialog.getByRole("tablist", { name, exact: true });
    await expect(list.getByRole("tab")).toHaveText([...children]);
  }
  const foot = dialog.locator(".settings-sidebar-foot");
  await expect(foot.getByRole("button")).toHaveText(["插件管理", "平台接入", "环境与维护"]);
  const platform = foot.getByRole("button", { name: "平台接入" });
  // Wait for the dialog's entry transform before comparing screen coordinates across frames.
  await dialog.evaluate(async (el) => { await Promise.all(el.getAnimations().map((a) => a.finished)); });
  const top = await platform.evaluate(el => el.getBoundingClientRect().top);
  await dialog.locator(".settings-nav").evaluate(el => el.scrollTop = el.scrollHeight);
  expect(await platform.evaluate(el => el.getBoundingClientRect().top)).toBe(top);
  await dialog.getByRole("button", { name: "系统与数据" }).click();
  await platform.click();
  await expect(platform).toHaveAttribute("aria-current", "page");
  await expect(dialog.getByRole("button", { name: "系统与数据" })).toHaveAttribute("aria-expanded", "false");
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
  const title = dialog.getByRole("heading", { name: "对话与快捷键", exact: true });
  const content = dialog.locator(".settings-page-content");
  const top = (await title.boundingBox())!.y;
  await content.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  expect(await content.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  expect((await title.boundingBox())!.y).toBe(top);

  const general = dialog.getByRole("button", { name: "使用偏好", exact: true });
  await general.focus();
  await general.press("ArrowLeft");
  await general.press("ArrowDown");
  const models = dialog.getByRole("button", { name: "模型与会话", exact: true });
  await expect(models).toBeFocused();
  await models.press("ArrowRight");
  await models.press("ArrowDown");
  await expect(dialog.getByRole("tab", { name: "模型与渠道", exact: true })).toBeFocused();
  await expect(dialog.getByRole("heading", { name: "模型与渠道", exact: true })).toBeVisible();
  expect(await dialog.evaluate((el) => el.getAnimations({ subtree: true }).filter((a) => a.effect?.getTiming().iterations !== Infinity).length)).toBe(0);
  await screenshot(app, "studio", "settings-workspace-compact-models", page);
});

test("search focuses live fields, persists changes and opens both plugin sources", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const open = page.getByRole("button", { name: "设置", exact: true });
  await open.click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  const search = dialog.getByLabel("搜索设置");
  for (const [term, label] of [["提示音", "提示音"], ["代理", "连接方式"], ["回车", "发送与开始快捷键"]] as const) {
    await search.fill(term);
    await search.press("Enter");
    await expect(dialog.getByLabel(label, { exact: true })).toBeFocused();
  }
  const send = dialog.getByLabel("发送与开始快捷键", { exact: true });
  const jump = dialog.getByTestId("scroll-on-send");
  for (const [value, checked] of [["newline-shift", false], ["send-shift", true]] as const) {
    await send.selectOption(value);
    await jump.setChecked(checked);
    await dialog.getByRole("button", { name: "关闭设置" }).click();
    await expect(dialog).toHaveCount(0);
    await open.click();
    await expect(send).toHaveValue(value);
    await expect(send.locator("option:checked")).toHaveText(checked ? "Enter 发送，Shift+Enter 换行" : "Ctrl+Enter 发送，Enter 或 Shift+Enter 换行");
    await expect(dialog.getByRole("region", { name: "输入", exact: true }).locator(".settings-icon-badge svg")).toHaveCount(3);
    await expect(jump).toBeChecked({ checked });
  }
  for (const checked of [false, true]) {
    for (const [name, label] of [["通知与侧边栏", "提示音"], ["操作确认", "归档确认"]] as const) {
      await selectSettingsPage(dialog, name);
      await dialog.getByLabel(label, { exact: true }).setChecked(checked);
      await selectSettingsPage(dialog, "对话与快捷键");
      await search.fill(label);
      await dialog.locator(".settings-search-result").click();
      await expect(dialog.getByLabel(label, { exact: true })).toBeChecked({ checked });
    }
  }
  const plugins = dialog.getByRole("button", { name: "插件管理", exact: true });
  await plugins.click();
  await expect(plugins).toHaveAttribute("aria-current", "page");
  await expect(dialog.getByTestId("internal-plugins-page")).toBeVisible();
  await expect(dialog.getByTestId("external-plugins-page")).toBeVisible();
  await expect(dialog.getByTestId("external-file")).toHaveCount(0);
  await screenshot(app, "studio", "settings-plugins-unified", page);
  for (const source of ["internal-plugins", "external-plugins"]) {
    await page.evaluate(id => window.dispatchEvent(new CustomEvent("amo:open-settings", { detail: id })), source);
    await expect(dialog.getByTestId(source + "-page")).toBeVisible();
    await expect(dialog.getByTestId((source === "internal-plugins" ? "external-plugins" : "internal-plugins") + "-page")).toHaveCount(0);
  }
});
