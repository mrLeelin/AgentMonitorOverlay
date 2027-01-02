import { expect, test } from "@playwright/test";
import type { Session, StateSnapshot, Task, Topic } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";

test("Focus folds working tasks under their direct lead, including an idle lead", async () => {
  const studio = await launchStudio();
  try {
    const { page, app, api } = studio;
    const topic = await api<Topic>("POST", "/api/topics", { title: "MergeGame" });
    const createTask = async (title: string) => {
      const { task } = await api<{ task: Task }>("POST", "/api/tasks", { title, topicId: topic.id });
      const session = await api<Session>("POST", `/api/tasks/${task.id}/sessions`, { profileId: "codex-mock" });
      return { task, session };
    };
    const lead = await createTask("先读取一下案子。");
    const first = await createTask("合成小棋盘｜首页自动触发正式过场");
    const second = await createTask("合成小棋盘｜独立 Cell Prefab");
    const independent = await createTask("同专题独立任务");
    const state = await api<StateSnapshot>("GET", "/api/state");
    state.tasks = state.tasks.map((task) => task.id === lead.task.id ? { ...task, lead: true }
      : task.id === first.task.id || task.id === second.task.id ? { ...task, managerTaskId: lead.task.id } : task);
    state.sessions = state.sessions.map((session) => ({ ...session, status: "running" }));
    await app.context().route("**/api/state", (route) => route.fulfill({ json: state }));

    await page.getByRole("button", { name: "更多工具", exact: true }).click();
    const opened = app.waitForEvent("window");
    await page.getByRole("button", { name: /^Focus/ }).click();
    const focus = await opened;
    const working = focus.getByTestId("focus-working");
    const card = working.getByTestId("focus-working-lead");
    const toggle = card.getByRole("button", { name: "2 项进行中", exact: true });
    await expect(working).toContainText("进行中 2");
    await expect(working.getByText(independent.task.title)).toBeVisible();
    await expect(card.getByText("总主控", { exact: true })).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(working.getByText(first.task.title)).toHaveCount(0);
    await expect(working.getByText(second.task.title)).toHaveCount(0);

    const theme = focus.locator("html");
    await focus.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await expect(theme).toHaveAttribute("data-theme", "dark");
    await screenshot(app, "studio", "focus-managed-collapsed", focus, "focus");
    await toggle.focus();
    await toggle.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(card.getByTestId("focus-working-entry")).toHaveCount(3);
    await screenshot(app, "studio", "focus-managed-expanded", focus, "focus");
    await focus.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await expect(theme).toHaveAttribute("data-theme", "light");
    await screenshot(app, "studio", "focus-managed-light", focus, "focus");

    const secondRow = card.getByTestId("focus-working-entry").filter({ hasText: second.task.title });
    await secondRow.getByRole("button", { name: "置顶", exact: true }).click();
    const pinned = focus.getByTestId("focus-pinned");
    await expect(pinned).toContainText(second.task.title);
    await expect(secondRow).toHaveCount(0);
    await expect(card.getByRole("button", { name: "1 项进行中", exact: true })).toBeVisible();
    await pinned.getByRole("button", { name: "取消置顶", exact: true }).click();
    await expect(secondRow).toBeVisible();

    state.sessions = state.sessions.map((session) => session.id === lead.session.id ? { ...session, status: "idle" } : session);
    await focus.reload();
    await expect(card.getByRole("button", { name: /先读取一下案子.*总主控/ })).toBeVisible();
    await expect(card.getByTestId("focus-status-word")).toHaveCount(0);
    await toggle.click();
    await card.getByRole("button", { name: new RegExp(second.task.title) }).click();
    await expect(page.getByTestId("task-title")).toHaveText(second.task.title);

    // An ordinary final reply carries no native question or decision event.
    state.tasks = state.tasks.map((task) => task.id === lead.task.id ? { ...task, column: "doing" } : task);
    state.sessions = state.sessions.map((session) => ({ ...session, status: "idle" }));
    const reply = { id: "choice", sessionId: lead.session.id, type: "agent", seq: 1, createdAt: new Date().toISOString(), streaming: false, markdown: "已更新页面示例。请确认继续吗？" };
    const question = { id: "native", sessionId: lead.session.id, type: "question", seq: 2, createdAt: reply.createdAt, source: "codex-input", state: "pending",
      questions: [{ id: "transition", question: "默认播放的过场方案", options: [], multiSelect: false }] };
    let asking = false;
    await focus.route(`**/api/sessions/${lead.session.id}/items*`, (route) => route.fulfill({ json: asking ? [reply, question] : [reply] }));
    await focus.reload();
    const prompt = focus.getByTestId("focus-entry").filter({ hasText: lead.task.title });
    await expect(focus.getByTestId("focus-needs")).toBeVisible();
    await expect(prompt).toHaveCount(0);
    asking = true;
    state.sessions = state.sessions.map(s => s.id === lead.session.id ? { ...s, status: "awaiting-answer" } : s);
    await focus.reload();
    await expect(prompt).toContainText("等你回答");
    await expect(prompt).toContainText(question.questions[0]!.question);
    await expect(prompt.getByRole("button", { name: "我知道了" })).toHaveCount(0);
    await screenshot(app, "studio", "focus-lead-chat-question", focus, "focus");
    await prompt.getByRole("button", { name: "在工作台打开" }).click();
    await expect(page.getByTestId("task-title")).toHaveText(lead.task.title);
    await focus.reload();
    await expect(prompt).toContainText(question.questions[0]!.question);
    asking = false;
    state.sessions = state.sessions.map(s => s.id === lead.session.id ? { ...s, status: "completed" } : s);
    await focus.route("**/api/decisions?state=open", route => route.fulfill({ json: [{
      id: "approval", sessionId: lead.session.id, taskId: lead.task.id, state: "open", question: "过场选择的业务决定", options: [], createdAt: reply.createdAt,
    }] }));
    await focus.reload();
    await expect(focus.getByTestId("focus-decision")).toContainText("过场选择的业务决定");
    await expect(prompt).toHaveCount(0);
  } finally {
    await studio.close();
  }
});
