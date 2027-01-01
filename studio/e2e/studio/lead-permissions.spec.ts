import { expect, test } from "@playwright/test";
import type { Topic, Workspace } from "@amo-studio/protocol";
import { appointment, createBot, firstSession, items, snapshot } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("current Bot lead stays read-only across a denied permission change and further messages", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("lead-permission") });
    const topic = await studio.api<Topic>("POST", "/api/topics", { title: "主界面", workspaceIds: [ws.id] });
    const bot = await createBot(studio, ws, "工程负责人");
    const title = "主界面人物动效";
    const { receipt } = await appointment(studio, { operationId: "lead-permissions", source: { kind: "manual" }, intent: "create", title, workspaceId: ws.id, topic: { topicId: topic.id }, botId: bot.id, firstMessage: "检查首屏" });
    const lead = await firstSession(studio, receipt.taskId);
    const current = async () => (await snapshot(studio)).sessions.find(s => s.id === lead.id);
    await expect.poll(async () => (await current())?.status).toBe("idle");
    await page.getByTestId(`scope-topic-${topic.title}`).click();
    await page.getByTestId("task-card").filter({ hasText: title }).click();
    const change = page.getByTestId("switch-permission");
    await expect(change).toHaveText("主控 · 协调与验收");
    await expect(change).toHaveAttribute("title", /不直接修改项目文件/);
    await expect(page.getByRole("checkbox", { name: /本条继续工作/ })).toHaveCount(0);
    await change.click();
    await expect(page.getByTestId("options-tray")).toHaveCount(0);
    await screenshot(studio.app, "studio", "lead-permission", page);
    const readOnly = { id: lead.id, runtimeRef: lead.runtimeRef, options: { permission: "read-only" } };
    for (const permission of ["workspace-write", "full-auto"]) {
      await expect(studio.api("PATCH", `/api/sessions/${lead.id}/options`, { permission })).rejects.toThrow(/主控.*只读/);
      await expect.poll(current).toMatchObject(readOnly);
    }
    await screenshot(studio.app, "studio", "lead-work-turn", page);
    const input = page.getByLabel("输入消息");
    for (const text of ["核对验收文件", "进展如何"]) {
      await input.fill(text);
      await expect(page.getByTestId("send-inquiry")).toHaveCount(0);
      await expect(page.locator(".chat-send-actions").getByRole("button", { name: "发送", exact: true })).toHaveCount(1);
      await input.press("Enter");
      await expect.poll(async () => (await items(studio, lead.id)).find(i => i.type === "user" && i.text === text)).toMatchObject({ messagePurpose: "work" });
      await expect.poll(async () => (await current())?.status).toBe("idle");
      await expect(change).toHaveText("主控 · 协调与验收");
      await expect.poll(current).toMatchObject(readOnly);
    }
  } finally { await studio.close(); }
});
