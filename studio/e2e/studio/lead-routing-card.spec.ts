import { expect, test } from "@playwright/test";
import type { BotLeadOperationReceipt, RoutingGroup, StudioBot, Task, Topic, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";

test("任务名片实时显示主控当前生效的派工组", async () => {
  const studio = await launchStudio();
  const { app, page } = studio;
  try {
    const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("lead-routing-card") });
    const topic = await studio.api<Topic>("POST", "/api/topics", { title: "Steal 全链路中断恢复与结算一致性验收专题", workspaceIds: [workspace.id] });
    const lanes = [{ id: "fallback", profileId: "codex-mock", model: null, isFallback: true, behaviorIds: [] }];
    const groups: RoutingGroup[] = [
      { id: "task-group", name: "Unity 验收派工组", lanes },
      { id: "bot-group", name: "机器人开发组", lanes },
      { id: "default-group", name: "团队默认组", lanes },
    ];
    const configure = (rows: RoutingGroup[], defaultGroupId: string | null) =>
      studio.api("PUT", "/api/settings", { routingConfig: { groups: rows, behaviors: [], defaultGroupId } });
    await configure(groups, "default-group");
    const bot = await studio.api<StudioBot>("POST", "/api/bots", {
      name: "测试主控", profileId: "codex-mock", purpose: "开发协调", memory: "", workspaceId: workspace.id, routingGroupId: "bot-group", enabled: true,
    });
    const title = "TALUO-50 · 【JellybeanUnity】 Steal 全链路中断恢复与结算一致性验收";
    const root = await studio.api<BotLeadOperationReceipt>("POST", "/api/bot-leads/appointments", {
      operationId: "routing-card", intent: "create", source: { kind: "manual" }, workspaceId: workspace.id,
      title, topic: { topicId: topic.id }, botId: bot.id, start: false, useWorktree: false,
    });
    const setTaskGroup = (routingGroupId: string | null) => studio.api("PATCH", `/api/tasks/${root.taskId}`, { routingGroupId });
    const card = (name: string) => page.getByTestId("task-card").filter({ hasText: name });
    const badge = page.getByTestId("task-routing-group");
    const group = badge.locator("strong");
    await card(title).click();
    await expect(badge).toBeVisible();
    await expect(group).toHaveText("机器人开发组");

    // Manual switching from the task hub card: open menu, switch to another group, and restore default.
    await badge.click();
    const menu = page.getByTestId("routing-menu");
    await expect(menu).toBeVisible();
    await expect(page.getByTestId("routing-option-default")).toHaveAttribute("aria-checked", "true");
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await screenshot(app, "studio", "lead-routing-card-menu-dark", page);
    await page.getByTestId("routing-option-task-group").click();
    await expect(menu).toHaveCount(0);
    await expect(group).toHaveText("Unity 验收派工组");

    await badge.click();
    await expect(page.getByTestId("routing-option-task-group")).toHaveAttribute("aria-checked", "true");
    await page.getByTestId("routing-option-default").click();
    await expect(group).toHaveText("机器人开发组");

    await setTaskGroup("Unity 验收派工组");
    await expect(group).toHaveText("Unity 验收派工组");
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await screenshot(app, "studio", "lead-routing-card-dark", page);
    await page.getByTestId("task-hub-compact").click();
    await expect(badge).toBeVisible();
    await expect(group).toHaveText("Unity 验收派工组");
    await badge.click();
    await page.getByTestId("routing-option-default-group").click();
    await expect(group).toHaveText("团队默认组");

    const longName = "Unity 工单全链路恢复、结算一致性与共享工作树回归的主控派工组";
    await setTaskGroup("task-group");
    await configure(groups.map((row) => row.id === "task-group" ? { ...row, name: longName } : row), "default-group");
    await expect(group).toHaveText(longName);
    await expect(badge).toHaveAttribute("title", `主控派工组：${longName}`);
    expect(await group.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await screenshot(app, "studio", "lead-routing-card-light", page);

    await configure(groups.filter((row) => row.id !== "task-group"), "default-group");
    await expect(group).toHaveText("机器人开发组");
    await configure(groups.filter((row) => row.id === "default-group"), "default-group");
    await expect(group).toHaveText("团队默认组");
    await configure([], null);
    await expect(group).toHaveText("未配置");
    await expect(badge).toBeDisabled();

    await configure(groups, "default-group");
    const worker = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "普通执行任务", workspaceId: workspace.id });
    await page.getByRole("button", { name: "返回看板" }).click();
    await card(worker.task.title).click();
    await expect(page.getByTestId("task-title")).toContainText(worker.task.title);
    await expect(badge).toHaveCount(0);
  } finally {
    await studio.close();
  }
});
