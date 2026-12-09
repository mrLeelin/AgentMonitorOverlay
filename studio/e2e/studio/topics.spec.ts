import { expect, test } from "@playwright/test";
import type { CanvasDoc, StateSnapshot, Topic, Workspace } from "@amo-studio/protocol";
import { expectDraftTopic, pickDraftProject } from "../support/newtask.js";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

// Structure v2 (design/structure.md): a topic gathers tasks from several projects on its own canvas; a task moves
// between topics or out of them.

let studio: Studio | undefined;

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

test("新建专题 takes a name, a note and 常用项目, and can register a project on the way (2026-12-09)", async () => {
  studio = await launchStudio({ mockModel: false });
  const { page } = studio;
  await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });

  await page.getByTestId("new-topic").click();
  const dialog = page.getByRole("dialog", { name: "新建专题" });
  const name = dialog.getByRole("textbox", { name: "专题名称" });
  const create = dialog.getByRole("button", { name: "创建" });
  await expect(name).toBeFocused();
  await expect(create).toBeDisabled();
  await name.fill("掉落表重构");
  await dialog.getByRole("textbox", { name: "专题说明" }).fill("让中期掉落更平滑，改动先在测试服验证。");
  await dialog.getByRole("button", { name: "alpha" }).click();
  await expect(dialog.getByRole("button", { name: "alpha" })).toHaveAttribute("aria-pressed", "true");
  await screenshot(studio.app, "studio", "create-topic-dark", page);
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await screenshot(studio.app, "studio", "create-topic-light", page);

  // + 添加项目 opens 新建项目 over it; the project it registers comes back picked.
  await dialog.getByRole("button", { name: "+ 添加项目" }).click();
  const createProject = page.getByRole("dialog", { name: "新建项目" });
  await createProject.getByRole("button", { name: "关联电脑上的文件夹" }).click();
  const picker = page.getByRole("dialog", { name: "选择文件夹" });
  const path = picker.getByRole("textbox", { name: "路径" });
  // Wait for the picker's first listing, or it overwrites the typed path.
  await expect(picker.getByRole("button", { name: "选择这个文件夹" })).toBeEnabled();
  await path.fill(studio.workspace("beta"));
  await path.press("Enter");
  await expect(picker.getByRole("button", { name: "选择这个文件夹" })).toHaveAttribute("title", studio.workspace("beta"));
  await picker.getByRole("button", { name: "选择这个文件夹" }).click();
  await createProject.getByRole("button", { name: "保存" }).click();
  await expect(createProject).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "beta" })).toHaveAttribute("aria-pressed", "true");
  await expect(name).toHaveValue("掉落表重构");

  await create.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".brand")).toContainText("掉落表重构");
  const state = await studio.api<{ topics: Topic[]; workspaces: Workspace[] }>("GET", "/api/state");
  const topic = state.topics.find((t) => t.title === "掉落表重构")!;
  expect(topic.description).toBe("让中期掉落更平滑，改动先在测试服验证。");
  const named = (id: string) => state.workspaces.find((w) => w.id === id)?.name;
  expect(topic.workspaceIds.map(named).sort()).toEqual(["alpha", "beta"]);
});

test("a topic gathers tasks from two projects on its own canvas, and a task can leave it", async () => {
  studio = await launchStudio();
  const { page } = studio;
  for (const name of ["alpha", "beta"]) await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace(name) });

  // Make the topic in the left column; it becomes the scope.
  await page.getByTestId("new-topic").click();
  await page.getByLabel("专题名称").fill("掉落表重构");
  await page.getByRole("button", { name: "创建" }).click();
  await expect(page.locator(".brand")).toContainText("掉落表重构");

  // Two tasks from the new-task page: one started in alpha, one filed in beta. The topic is preselected.
  await page.getByRole("button", { name: "+ 新任务" }).click();
  await expectDraftTopic(page, "掉落表重构");
  await expect(page.getByRole("checkbox", { name: "显示在画布上" })).toHaveCount(0);
  await expect(page.getByTestId("draft-lead")).not.toBeChecked();
  await expect(page.getByText("正在读取这个模型的选项…")).toHaveCount(0);
  await screenshot(studio.app, "studio", "newtask-topic-without-canvas-option", page);
  await pickDraftProject(page, "alpha");
  await page.getByLabel("第一句话").fill("掉落表概率校验");
  await page.getByLabel("第一句话").press("Enter");
  await expect(page.getByTestId("msg-agent")).toContainText("MOCK: 掉落表概率校验", { timeout: 30_000 });
  await expect(page.getByTestId("task-project")).toContainText("alpha");
  await page.getByRole("button", { name: "+ 新任务" }).click();
  await pickDraftProject(page, "beta");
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
  await expectDraftTopic(page, "掉落表重构");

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
