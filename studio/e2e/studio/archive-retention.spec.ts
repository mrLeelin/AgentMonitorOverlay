import { expect, test } from "@playwright/test";
import type { Task, Workspace } from "@amo-studio/protocol";
import { selectSettingsPage } from "../support/settings.js";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

test("归档任务和临时聊天自动删除默认为七天，所有保留选项均可保存并在重开设置后保留", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "归档任务自动清理示例", workspaceId: workspace.id });
  await studio.api("POST", `/api/tasks/${task.id}/archive`);
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await selectSettingsPage(settings, "数据管理");
  const retention = settings.getByRole("combobox", { name: "归档任务和临时聊天自动删除", exact: true });
  await expect(retention).toBeEnabled();
  await expect(retention).toHaveValue("7");
  await expect(retention.locator("option")).toHaveText(["1 天后自动删除", "3 天后自动删除", "5 天后自动删除", "7 天后自动删除", "不自动删除"]);
  for (const value of ["1", "3", "5", "7", "never"]) {
    await retention.selectOption(value);
    await expect(settings.getByTestId("data-message")).toHaveText(value === "never" ? "已关闭归档任务和临时聊天自动删除" : `已设置归档任务和临时聊天 ${value} 天后自动删除`);
    await expect(retention).toBeEnabled();
    expect(await studio.api("GET", "/api/data/retention")).toEqual({ taskRetentionDays: value === "never" ? null : Number(value) });
    await settings.getByRole("button", { name: "关闭设置", exact: true }).click();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await expect(retention).toBeEnabled();
    await expect(retention).toHaveValue(value);
  }
  await retention.selectOption("7");
  await expect(retention).toBeEnabled();
  await expect(retention).toHaveValue("7");
  await expect(settings.getByTestId("data-row")).toContainText("归档任务自动清理示例");
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await screenshot(app, "studio", "archive-retention-dark", page);
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await screenshot(app, "studio", "archive-retention-light", page);
  await settings.getByRole("button", { name: "关闭设置", exact: true }).click();
  await page.evaluate(() => { localStorage.setItem("amo.settings.size", JSON.stringify({ w: 640, h: 460 })); });
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await expect(retention).toBeVisible();
  await expect(retention).toBeEnabled();
  await screenshot(app, "studio", "archive-retention-small", page);
});

test("工单工作树回收独立于归档任务删除，可更改期限和关闭", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await selectSettingsPage(settings, "数据管理");
  const task = settings.getByRole("combobox", { name: "归档任务和临时聊天自动删除", exact: true });
  await expect(task).toHaveValue("7");
  await expect(settings.getByRole("button", { name: "回收设置", exact: true })).toHaveCount(0);
  await selectSettingsPage(settings, "工作树管理");
  await expect(task).toHaveCount(0);
  const policy = settings.getByTestId("worktree-reclaim-panel");
  const worktree = policy.getByRole("combobox", { name: "工单归档后多久回收", exact: true });
  const open = () => settings.getByRole("tab", { name: "回收设置", exact: true }).click();
  await open();
  await expect(worktree).toHaveValue("");
  await expect(worktree.locator("option")).toHaveText(["关闭自动回收", "归档后 1 天", "归档后 3 天", "归档后 7 天", "归档后 14 天", "归档后 30 天", "归档后 90 天"]);
  for (const value of ["7", "14", ""]) {
    await worktree.selectOption(value);
    await expect.poll(async () => (await studio!.api<{ planeWorktreeRetentionDays: number | null }>("GET", "/api/settings")).planeWorktreeRetentionDays).toBe(value ? Number(value) : null);
    await expect(worktree).toBeEnabled();
    await settings.getByRole("button", { name: "关闭设置", exact: true }).click();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await open();
    await expect(worktree).toHaveValue(value);
    expect(await studio.api("GET", "/api/data/retention")).toEqual({ taskRetentionDays: 7 });
  }
  await worktree.selectOption("7");
  await expect.poll(() => studio!.api("GET", "/api/settings")).toMatchObject({ planeWorktreeRetentionDays: 7 });
  await expect(worktree).toHaveValue("7");
  await worktree.scrollIntoViewIfNeeded();
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await screenshot(app, "studio", "plane-worktree-retention-dark", page);
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await screenshot(app, "studio", "plane-worktree-retention-light", page);
  await settings.getByRole("button", { name: "关闭设置", exact: true }).click();
  await page.evaluate(() => { localStorage.setItem("amo.settings.size", JSON.stringify({ w: 640, h: 460 })); });
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await open();
  await expect(worktree).toHaveValue("7");
  await worktree.scrollIntoViewIfNeeded();
  await expect(worktree).toBeInViewport();
  await screenshot(app, "studio", "plane-worktree-retention-small", page);
});
