import { expect, type Locator, type Page } from "@playwright/test";

const ALIASES: Record<string, string> = { 界面: "对话与快捷键", 模型: "模型与渠道", 统计: "数据统计", 功能: "功能开关" };
const GROUPS: Record<string, string> = {
  设备连接: "工具与自动化", "Unity 验收": "工具与自动化", 操作确认: "项目与权限",
  外观皮肤: "使用偏好", 对话与快捷键: "使用偏好", 通知与侧边栏: "使用偏好", 项目与目录: "项目与权限", 便签: "使用偏好",
  主控读写权限: "项目与权限", 模型分工: "模型与会话", 执行清单: "模型与会话", 模型与渠道: "模型与会话", 子会话: "模型与会话", 专题记忆: "模型与会话", 提示词模板: "模型与会话", 额度: "模型与会话", 数据统计: "模型与会话",
  MCP: "工具与自动化", 技能展览: "工具与自动化", Bots: "工具与自动化", "Git 编辑器": "项目与权限", 值守: "工具与自动化",
  网络: "系统与数据", 功能开关: "系统与数据", 测试功能: "系统与数据",
  数据管理: "系统与数据", 工作树管理: "项目与权限",
};

/** Follow the same category → page path as the person, including after another page or a filtered search. */
export async function selectSettingsPage(dialog: Locator, name: string): Promise<void> {
  const label = ALIASES[name] ?? name;
  if (label === "内部插件" || label === "外部插件" || label === "维护") {
    await dialog.locator(".settings-sidebar-foot").getByRole("button", { name: label === "维护" ? "环境与维护" : "插件管理" }).click();
    if (label !== "维护") await dialog.getByRole("button", { name: label, exact: true }).click();
    return;
  }
  const groupName = GROUPS[label];
  if (!groupName) throw new Error(`Unknown settings page: ${name}`);
  const tab = dialog.getByRole("tab", { name: label, exact: true });
  if (!(await tab.isVisible())) {
    const search = dialog.getByLabel("搜索设置", { exact: true });
    if (await search.inputValue()) await search.fill("");
    const group = dialog.getByRole("button", { name: groupName, exact: true });
    if ((await group.getAttribute("aria-expanded")) !== "true") await group.click();
  }
  await expect(tab).toBeVisible();
  await tab.click();
}

export async function useWorkbenchSkin(page: Page, mode: "light" | "dark"): Promise<void> {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await applyDefaultSkin(dialog, mode);
  await dialog.getByRole("button", { name: "关闭设置" }).click();
  await expect(dialog).toHaveCount(0);
}

export async function applyDefaultSkin(dialog: Locator, mode: "light" | "dark"): Promise<void> {
  await selectSettingsPage(dialog, "外观皮肤");
  const card = dialog.getByTestId(mode === "light" ? "skin-card-default-light" : "skin-card-default");
  await card.click();
  await expect(card).toHaveAttribute("aria-pressed", "true");
  const save = dialog.getByTestId("skin-save");
  if (await save.isEnabled()) {
    await save.click();
    await expect(dialog.getByTestId("skin-status")).toContainText("已应用");
  }
  await expect(dialog.page().locator("html")).toHaveAttribute("data-theme", mode);
}

export async function applySkinOption(dialog: Locator, current: string, next: string): Promise<void> {
  await selectSettingsPage(dialog, "外观皮肤");
  await dialog.getByRole("tab", { name: "形态进阶" }).click();
  await expect(dialog.getByRole("radio", { name: current, exact: true })).toHaveAttribute("aria-checked", "true");
  await dialog.getByRole("radio", { name: next, exact: true }).click();
  await dialog.getByTestId("skin-save").click();
  await expect(dialog.getByTestId("skin-status")).toContainText("已保存并应用");
}
