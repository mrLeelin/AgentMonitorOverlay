import { expect, test } from "@playwright/test";
import type { StateSnapshot, Topic, TopicDoc } from "@amo-studio/protocol";
import { appointment, createBot, project } from "../support/bot-lead-local.js";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

test("an existing lead is shown on the task and canvas with its topic documents", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const ws = await project(studio, "alpha");
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "迁移", workspaceIds: [ws.id] });
  const bot = await createBot(studio, ws, "迁移负责人");
  const title = "拆一下迁移的任务";
  const { receipt } = await appointment(studio, { operationId: "docs-root", source: { kind: "manual" }, intent: "create", title, workspaceId: ws.id, topic: { topicId: topic.id }, botId: bot.id, start: false });
  await page.getByTestId(`scope-topic-${topic.title}`).click();
  await page.getByTestId("task-card").filter({ hasText: title }).click();
  await expect(page.getByTestId("task-lead")).toHaveText("总主控");
  await screenshot(studio.app, "stage-16", "S16-C-lead", page);

  await page.getByRole("button", { name: "在专题画布定位", exact: true }).click();
  await expect(page.getByTestId("canvas-card").getByTestId("canvas-management-summary")).toContainText(`总主控 · ${bot.name}`);
  await page.getByRole("tab", { name: "文档" }).click();
  await page.getByTestId("doc-new").click();
  await page.getByLabel("文档标题").fill("迁移计划");
  await page.getByLabel("文档内容").fill("## 顺序\n\n1. 装甲车\n2. 弹射闪电");
  await page.getByTestId("doc-save").click();
  const view = page.getByTestId("doc-view");
  await expect(view.getByRole("listitem")).toHaveText(["装甲车", "弹射闪电"]);
  await expect(view).toContainText("弹射闪电");
  await screenshot(studio.app, "stage-16", "S16-C-topic-docs", page);
  await page.getByRole("button", { name: "编辑" }).click();
  await page.getByLabel("文档内容").fill("## 顺序\n\n1. 装甲车（已完成）\n2. 弹射闪电");
  await page.getByTestId("doc-save").click();
  await expect(view).toContainText("已完成");
  const docs = await studio.api<TopicDoc[]>("GET", `/api/topics/${topic.id}/docs`);
  expect(docs).toMatchObject([{ title: "迁移计划", body: expect.stringContaining("已完成") }]);
  // An agent's write shows here at once.
  await studio.api("PATCH", `/api/topic-docs/${docs[0]!.id}`, { title: "迁移计划 v2" });
  await page.getByRole("button", { name: "‹ 全部文档" }).click();
  await expect(page.getByTestId("doc-row")).toHaveCount(1);
  await expect(page.getByTestId("doc-row")).toContainText("迁移计划 v2");
  expect((await studio.api<StateSnapshot>("GET", "/api/state")).tasks.filter((t) => t.lead).map((t) => t.id)).toEqual([receipt.taskId]);
});
