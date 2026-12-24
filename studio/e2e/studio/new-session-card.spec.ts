import { expect, test } from "@playwright/test";
import type { StateSnapshot, Task, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

test("猩球本地待办只有标题时，首次开始新会话自动开工，另开会话不重复发送", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("local-todo") });
  await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
  const { taskId } = await studio.api<{ taskId: string }>("POST", "/api/team-board/gorilla/cards/cd_fixtureone/todo", {
    projectId: "pj_fixture", key: "DEMO-3", title: "核对承接说明", workspaceId: ws.id,
  });
  await page.getByTestId("column-todo").getByTestId("task-card").filter({ hasText: "核对承接说明" }).click();
  const start = page.getByRole("button", { name: "开始新会话" });
  const preview = page.getByTestId("task-first-message").locator(".new-session-brief");
  await expect(preview).toContainText("开始处理");
  await expect(page.getByTestId("new-session-card").getByLabel("权限")).toBeVisible();
  await screenshot(app, "studio", "local-todo-start", page);
  const check = page.waitForRequest(r => r.url().endsWith(`/tasks/${taskId}/prerequisites`));
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  await page.route(`**/tasks/${taskId}/prerequisites`, async route => { await gate; await route.continue(); });
  const posted = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith(`/tasks/${taskId}/sessions`));
  const expected = await preview.innerText();
  try {
    await start.click();
    await check;
    await expect(start).toBeDisabled();
  } finally {
    resume();
  }
  const { text } = (await posted).postDataJSON();
  expect(text).toBe(expected);
  await expect(page.getByTestId("msg-agent")).toContainText(`MOCK: ${text}`, { timeout: 30_000 });
  await expect(page.getByTestId("msg-user")).toHaveCount(1);
  await expect(page.getByTestId("msg-user")).toContainText("team_task_get");
  const state = await studio.api<StateSnapshot>("GET", "/api/state");
  expect(["doing", "review"]).toContain(state.tasks.find(t => t.id === taskId)?.column);
  expect(state.sessions.filter(s => s.taskId === taskId)).toHaveLength(1);
  await screenshot(app, "studio", "local-todo-started", page);

  await studio.api("PATCH", `/api/tasks/${taskId}`, { column: "todo" });
  await page.getByTestId("new-session-toggle").click();
  const again = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith(`/tasks/${taskId}/sessions`));
  await start.click();
  expect((await again).postDataJSON().text).toBeUndefined();
  await expect(page.getByTestId("session-row")).toHaveCount(2);
});

for (const [name, original, extra] of [
  ["short", "核对任务标题", "先列出差异"],
  ["multiline", "核对原图和说明", "保留附件顺序\n给出复核结果"],
] as const) test(`待办补充指令随任务恢复并只发送一次 ${name}`, async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("todo-extra") });
  const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { workspaceId: ws.id, firstMessage: original });
  const card = page.locator(`[data-testid="task-card"][data-task-id="${task.id}"]`);
  await card.click();
  const input = page.getByRole("textbox", { name: "补充指令" });
  await input.fill(extra);
  await expect(input).toHaveText(extra, { useInnerText: true });
  await page.reload();
  await expect(card.or(input).first()).toBeVisible();
  if (!await input.isVisible()) await card.click();
  await expect(input).toHaveText(extra, { useInnerText: true });
  await expect(page.locator(".new-session-brief")).toHaveText(original);
  await screenshot(app, "studio", "todo-supplement-" + name, page);
  const posted = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith(`/tasks/${task.id}/sessions`));
  await page.getByRole("button", { name: "开始新会话" }).click();
  const text = original + "\n\n" + extra;
  expect((await posted).postDataJSON().text).toBe(text);
  await expect(page.getByTestId("msg-user")).toHaveCount(1);
  await expect(page.getByTestId("msg-user")).toContainText(text);
  // The reply renders separate Markdown paragraphs. innerText preserves their visible line breaks.
  await expect(page.getByTestId("msg-agent").last()).toContainText(text, { useInnerText: true, timeout: 30_000 });
  const state = await studio.api<StateSnapshot>("GET", "/api/state");
  expect(state.tasks.find(t => t.id === task.id)?.firstMessage).toBeUndefined();
  expect(state.sessions.filter(s => s.taskId === task.id)).toHaveLength(1);
  await page.getByTestId("new-session-toggle").click();
  await expect(input).toHaveCount(0);
  const again = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith(`/tasks/${task.id}/sessions`));
  await page.getByRole("button", { name: "开始新会话" }).click();
  expect((await again).postDataJSON().text).toBeUndefined();
});

test("wide new-session card centers in empty tasks and pops beside sidebar when sessions exist", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("new-session-card") });
  const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "新会话布局验收", workspaceId: ws.id, firstMessage: "整理右侧栏新建会话卡片的排版与视觉层次" });

  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await page.locator(`[data-testid="task-card"][data-task-id="${task.id}"]`).click();

  // Empty task (会话 0): wide card centered in main thread area with NewTaskPage controls.
  const stageCard = page.getByTestId("new-session-card");
  await expect(stageCard).toBeVisible();
  const stageBox = await stageCard.boundingBox();
  expect(stageBox?.width ?? 0).toBeGreaterThanOrEqual(420);
  await expect(stageCard.getByTestId("all-models")).toBeVisible();
  await expect(stageCard.getByLabel("权限")).toBeVisible();
  await screenshot(app, "studio", "new-session-empty-stage", page);

  // Open model drawer inside stage card.
  await stageCard.getByTestId("all-models").click();
  await expect(stageCard.getByTestId("model-drawer")).toBeVisible();
  await screenshot(app, "studio", "new-session-empty-drawer", page);
  await stageCard.getByTestId("all-models").click();

  // Start first session.
  await stageCard.getByRole("button", { name: "开始新会话" }).click();
  await expect(page.getByTestId("session-row")).toHaveCount(1);
  await expect(page.getByTestId("new-session-card")).toHaveCount(0);

  // With an existing session: clicking + 新会话 opens wide popover beside the right sidebar.
  await page.getByTestId("new-session-toggle").click();
  const popover = page.getByTestId("new-session-popover");
  await expect(popover).toBeVisible();
  const popBox = await popover.boundingBox();
  expect(popBox?.width ?? 0).toBeGreaterThanOrEqual(450);
  await expect(popover.getByTestId("all-models")).toBeVisible();
  await expect(popover.getByLabel("权限")).toBeVisible();
  await screenshot(app, "studio", "new-session-popover", page);

  // Open model drawer inside popover.
  await popover.getByTestId("all-models").click();
  await expect(popover.getByTestId("model-drawer")).toBeVisible();
  await screenshot(app, "studio", "new-session-popover-drawer", page);

  // Clicking toggle again closes it cleanly.
  await page.getByTestId("new-session-toggle").click();
  await expect(popover).toHaveCount(0);

  // Reopen and start a second session.
  await page.getByTestId("new-session-toggle").click();
  await popover.getByRole("button", { name: "开始新会话" }).click();
  await expect(page.getByTestId("session-row")).toHaveCount(2);
  await expect(popover).toHaveCount(0);
});
