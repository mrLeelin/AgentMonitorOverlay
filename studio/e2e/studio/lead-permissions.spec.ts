import { expect, test } from "@playwright/test";
import type { Topic, Workspace } from "@amo-studio/protocol";
import { appointment, createBot, firstSession, items, snapshot } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("current Bot lead can change its work sandbox without losing the conversation", async () => {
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
    await expect(change).toContainText("只读");
    await expect(page.getByTestId("session-lead-role")).toHaveText("主控仅协调");
    await expect(page.getByRole("checkbox", { name: /本条继续工作/ })).toHaveCount(0);
    for (const [name, permission] of [["仅限工作目录", "workspace-write"], ["只读", "read-only"]] as const) {
      await change.click();
      const tray = page.getByTestId("options-tray");
      await tray.locator("summary").filter({ hasText: "主控自己的读写授权" }).click();
      await expect(tray.locator(".ptile")).toHaveCount(3);
      if (permission === "workspace-write") await screenshot(studio.app, "studio", "lead-permission", page);
      await tray.locator(".ptile").filter({ hasText: name }).click();
      await expect.poll(current).toMatchObject({ id: lead.id, runtimeRef: lead.runtimeRef, options: { permission } });
      await expect(change).toContainText(name);
      await expect(page.getByTestId("session-lead-role")).toHaveText(permission === "read-only" ? "主控仅协调" : "主控可写");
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
      await expect(change).toContainText("只读");
    }
  } finally { await studio.close(); }
});
