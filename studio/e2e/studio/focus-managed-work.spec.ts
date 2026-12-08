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
    if (await theme.getAttribute("data-theme") !== "dark") await focus.getByTestId("focus-theme-toggle").click();
    await expect(theme).toHaveAttribute("data-theme", "dark");
    await screenshot(app, "studio", "focus-managed-collapsed", focus, "focus");
    await toggle.focus();
    await toggle.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(card.getByTestId("focus-working-entry")).toHaveCount(3);
    await screenshot(app, "studio", "focus-managed-expanded", focus, "focus");
    await focus.getByTestId("focus-theme-toggle").click();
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
  } finally {
    await studio.close();
  }
});
