import { test, expect } from "@playwright/test";
import type { StudioBot, Task, Topic } from "@amo-studio/protocol";
import { project, snapshot } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("transfer one assignment before removing a Bot and keep its topic lead available for replacement", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  try {
    const { page, app } = studio;
    const ws = await project(studio, "handover");
    const add = (name: string) => studio.api<StudioBot>("POST", "/api/bots", {
      name, purpose: "审核项目", memory: "", profileId: "codex-mock", workspaceId: ws.id, enabled: true,
    });
    const bot = await add("文档审核员"), next = await add("交付审核员");
    const topic = await studio.api<Topic>("POST", "/api/topics", { title: "发布准备", workspaceIds: [ws.id] });
    const { taskId } = await studio.api<{ taskId: string }>("POST", "/api/bot-leads/appointments", {
      operationId: "handover-root", source: { kind: "manual" }, intent: "create", title: "整理使用说明", workspaceId: ws.id,
      firstMessage: "核对使用说明", topic: { topicId: topic.id }, botId: bot.id, start: false, useWorktree: false,
    });
    const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks/execute-with-bot", {
      title: "核对变更清单", workspaceId: ws.id, topicId: topic.id, executorBotId: bot.id,
      firstSession: { profileId: "codex-mock", text: "开始审核" },
    });
    await expect.poll(async () => (await snapshot(studio)).sessions.find(s => s.taskId === task.id)?.status).toBe("idle");
    await studio.api("PATCH", "/api/tasks/" + task.id, { column: "doing" });
    const row = page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true });
    const open = async () => {
      const notice = page.locator(".toast").filter({ hasText: task.title }).getByRole("button", { name: "关闭提示" });
      while (await notice.count()) await notice.first().click();
      await row.click({ button: "right" });
      await page.getByRole("menu", { name: "Bot 操作" }).getByRole("menuitem", { name: /删除 Bot/ }).click();
    };
    await open();
    const dialog = page.getByRole("alertdialog", { name: "删除 Bot" });
    await expect(dialog).toContainText("保留 2 张未完成任务卡");
    await expect(dialog).toContainText("发布准备 · 主控 · 删除后待接手");
    await expect(dialog).toContainText("发布准备 · 执行 · 删除后待接手");
    await expect(dialog).toContainText(bot.name);
    await expect(dialog.locator(".bot-avatar")).toBeVisible();
    await screenshot(app, "studio", "bot-removal-preview", page);
    await dialog.getByRole("button", { name: "换任" }).click();
    await page.getByRole("dialog", { name: "更换负责机器人" }).getByRole("button", { name: "取消" }).click();
    await dialog.getByRole("button", { name: "转交" }).click();
    const handover = page.getByTestId("holder-dialog");
    await handover.getByRole("radio", { name: new RegExp(next.name) }).check();
    await handover.getByRole("button", { name: "确认交接" }).click();
    await expect(dialog).toContainText("保留 1 张未完成任务卡");
    await expect(dialog).not.toContainText(task.title);
    await dialog.getByRole("button", { name: "取消" }).click();
    await open();
    await expect(dialog).toContainText("保留 1 张未完成任务卡");
    await expect(dialog).toContainText("整理使用说明");
    await expect(dialog.locator(".bot-avatar")).toBeVisible();
    await expect(dialog).toContainText(bot.name);
    const remove = dialog.getByRole("button", { name: "保留任务并删除" });
    await expect(remove).toBeEnabled();
    await screenshot(app, "studio", "bot-removal-handover", page);
    await remove.click();
    await expect(row).toHaveCount(0);
    const state = await snapshot(studio);
    expect(state.tasks.find(t => t.id === task.id)?.holderBot?.id).toBe(next.id);
    expect(state.tasks.find(t => t.id === taskId)).toMatchObject({ holderRemoved: true, topicId: topic.id, archivedAt: null });
    await page.getByTestId("scope-topic-" + topic.title).click();
    await expect(page.locator(".card-status").filter({ hasText: "待接手" })).toBeVisible();
    await screenshot(app, "studio", "bot-removal-topic", page);
    await page.getByRole("button", { name: "画布", exact: true }).click();
    const lead = page.getByTestId("canvas-card").filter({ hasText: "整理使用说明" });
    await expect(lead).toContainText("待接手");
    await screenshot(app, "studio", "bot-removal-canvas", page);
    await lead.click();
    await page.getByRole("button", { name: "打开任务", exact: true }).click();
    await page.getByTestId("sidebar-expand").click();
    const tag = page.getByTestId("holder-tag");
    await expect(tag).toContainText("待接手");
    await tag.click();
    const replace = page.getByRole("dialog", { name: "更换负责机器人" });
    await replace.getByLabel("接任机器人").selectOption(next.id);
    await replace.getByRole("button", { name: "确认换任" }).click();
    await expect(tag).toContainText(next.name);
    await expect(tag).not.toContainText("待接手");
    await expect(tag).not.toContainText(bot.name);
    expect((await snapshot(studio)).tasks.find(t => t.id === taskId)?.holderRemoved).toBeUndefined();
    await screenshot(app, "studio", "bot-removal-successor", page);
  } finally { await studio.close(); }
});
