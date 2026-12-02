import { expect, test } from "@playwright/test";
import type { CanvasDoc, StateSnapshot, Topic, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

// Structure v2 (design/structure.md): a topic gathers tasks from several projects on its own canvas; a task moves
// between topics or out of them.

let studio: Studio | undefined;

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

test("a topic gathers tasks from two projects on its own canvas, and a task can leave it", async () => {
  studio = await launchStudio();
  const { page } = studio;
  for (const name of ["alpha", "beta"]) await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace(name) });

  // Make the topic in the left column; it becomes the scope.
  await page.getByTestId("new-topic").click();
  await page.getByLabel("专题名称").fill("掉落表重构");
  await page.getByRole("button", { name: "建立" }).click();
  await expect(page.locator(".brand")).toContainText("掉落表重构");

  // Two tasks from the new-task page: one started in alpha, one filed in beta. The topic is preselected.
  await page.getByRole("button", { name: "+ 新任务" }).click();
  await expect(page.getByRole("group", { name: "专题" }).getByRole("button", { name: "掉落表重构" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("checkbox", { name: "显示在画布上" })).toHaveCount(0);
  await expect(page.getByTestId("draft-lead")).not.toBeChecked();
  await expect(page.getByText("正在读取这个模型的选项…")).toHaveCount(0);
  await screenshot(studio.app, "studio", "newtask-topic-without-canvas-option", page);
  await page.getByRole("group", { name: "项目" }).getByRole("button", { name: "alpha" }).click();
  await page.getByLabel("第一句话").fill("掉落表概率校验");
  await page.getByLabel("第一句话").press("Enter");
  await expect(page.getByTestId("msg-agent")).toContainText("MOCK: 掉落表概率校验", { timeout: 30_000 });
  await expect(page.locator(".page-head")).toContainText("alpha");
  await page.getByRole("button", { name: "+ 新任务" }).click();
  await page.getByRole("group", { name: "项目" }).getByRole("button", { name: "beta" }).click();
  await page.getByLabel("第一句话").fill("Elite 表补测试");
  await page.getByRole("button", { name: "放进待办" }).click();
  await expect(page.getByTestId("task-card")).toHaveCount(2);

  // Only the task already started gets a card.
  await page.getByRole("button", { name: "画布", exact: true }).click();
  const cards = page.getByTestId("canvas-card");
  await expect(cards).toHaveCount(1);
  await expect(cards.filter({ hasText: "掉落表概率校验" })).toContainText("alpha");
  await expect(cards.filter({ hasText: "Elite 表补测试" })).toHaveCount(0);
  await screenshot(studio.app, "studio", "topic-canvas-started-task", page);

  await page.getByRole("button", { name: "看板", exact: true }).click();
  await page.getByTestId("task-card").filter({ hasText: "Elite 表补测试" }).click();
  await page.getByTestId("new-session-toggle").click();
  await page.getByRole("button", { name: "开始新会话" }).click();
  await expect(page.getByLabel("输入消息")).toHaveText("Elite 表补测试");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByTestId("msg-agent")).toContainText("MOCK: Elite 表补测试", { timeout: 30_000 });
  await page.getByRole("button", { name: "画布", exact: true }).click();
  await expect(cards).toHaveCount(2);
  await expect(cards.filter({ hasText: "Elite 表补测试" })).toContainText("beta");
  await page.getByRole("tab", { name: "agent 视角" }).click();
  await expect(page.getByTestId("agent-view")).toContainText("Elite 表补测试");
  await screenshot(studio.app, "stage-10", "S10-topic-canvas", page);

  // The canvas has its own way into the draft page, with the topic picked.
  await page.getByRole("button", { name: "+ 在专题里新建任务" }).click();
  await expect(page.getByRole("group", { name: "专题" }).getByRole("button", { name: "掉落表重构" })).toHaveAttribute("aria-pressed", "true");

  // Transfer: the filed task leaves the topic from its task page, and leaves the canvas with it.
  await page.getByRole("button", { name: "看板", exact: true }).click();
  await page.getByTestId("task-card").filter({ hasText: "Elite 表补测试" }).click();
  await page.getByTestId("task-topic").click();
  await page.getByTestId("topic-picker").getByTestId("topic-option").filter({ hasText: "不放进专题" }).click();
  await expect(page.getByTestId("task-topic")).toHaveText("—");
  await page.getByRole("button", { name: "画布", exact: true }).click();
  await expect(page.getByTestId("canvas-card")).toHaveCount(1);
  const state = await studio.api<StateSnapshot>("GET", "/api/state");
  expect(state.tasks.find((t) => t.title === "Elite 表补测试")?.topicId).toBeNull();
});

test("QuickStart leaves a filed topic task off the canvas", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "3.2版本" });
  await page.keyboard.press("Control+N");
  const quick = page.getByRole("dialog", { name: "快速新任务" });
  await quick.getByTestId("quick-topic").click();
  await page.getByTestId("choice-picker").getByRole("option", { name: "3.2版本" }).click();
  await expect(quick.getByRole("checkbox", { name: "显示在画布上" })).toHaveCount(0);
  await quick.getByLabel("快速新任务").fill("核对版本清单");
  await quick.getByRole("button", { name: "放进待办" }).click();
  await expect(quick).toHaveCount(0);
  const state = await studio.api<StateSnapshot>("GET", "/api/state");
  const task = state.tasks.find((item) => item.title === "核对版本清单");
  expect(task).toMatchObject({ topicId: topic.id, column: "todo" });
  expect(task?.lead).toBeFalsy();
  const canvas = await studio.api<CanvasDoc>("GET", `/api/topics/${topic.id}/canvas`);
  expect(canvas.nodes).toEqual([]);
});
