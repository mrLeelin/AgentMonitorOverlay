import { expect, test } from "@playwright/test";
import type { Session, StateSnapshot, StudioBot, Task, Topic } from "@amo-studio/protocol";
import { defaultScript } from "@amo-studio/testkit";
import { launchStudio, screenshot } from "../support/studio.js";

test("Focus shows the Bot and topic once while its managed tasks are running", async () => {
  const studio = await launchStudio();
  try {
    const { page, app, api } = studio;
    const bot = await api<StudioBot>("POST", "/api/bots", {
      name: "处理大师", avatar: "mascot:B1", purpose: "处理工单", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true,
    });
    const home = await api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    const topic = await api<Topic>("POST", "/api/topics", { title: "TALUO-25 · 修复第三张卡片位置" });
    const { task: root } = await api<{ task: Task }>("POST", "/api/tasks", { title: "TALUO-25 主控", topicId: topic.id });
    const { task: worker } = await api<{ task: Task }>("POST", "/api/tasks", { title: "定位并修复第三张首次移动落点", topicId: topic.id });
    const { task: unrelated } = await api<{ task: Task }>("POST", "/api/tasks", { title: "独立任务" });
    const state = await api<StateSnapshot>("GET", "/api/state");
    const leadSession = { ...home, id: "lead-session", taskId: root.id, status: "idle" as const };
    state.tasks = state.tasks.map((task) => task.id === root.id ? {
      ...task, lead: true, botLead: { kind: "appointed", term: {
        termId: "focus-term", generation: 1, botId: bot.id, name: bot.name, avatar: bot.avatar, sessionId: leadSession.id, state: "active", runState: "idle",
      } },
    } : task.id === worker.id ? { ...task, managerTaskId: root.id } : task);
    state.sessions.push(leadSession,
      { ...home, id: "managed-session-one", taskId: worker.id, status: "running" },
      { ...home, id: "managed-session-two", taskId: worker.id, status: "running" },
      { ...home, id: "standalone-session", taskId: unrelated.id, status: "running" },
    );
    await app.context().route("**/api/state", (route) => route.fulfill({ json: state }));
    const opened = app.waitForEvent("window");
    await page.getByRole("button", { name: /^Focus/ }).click();
    const focus = await opened;
    await expect(focus.getByTestId("focus-panel")).toContainText("运行中 2");
    const working = focus.getByTestId("focus-working");
    await expect(working).toContainText("进行中 2");
    await expect(working).toContainText(unrelated.title);
    await expect(working).not.toContainText(worker.title);
    await expect(working).not.toContainText(root.title);
    const row = working.getByTestId("focus-bot-topic");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText(bot.name);
    await expect(row).toContainText(topic.title);
    await expect(row.locator(".bot-avatar img")).toBeVisible();
    await screenshot(app, "studio", "focus-bot-managed-topic", focus, "focus");
    await row.getByRole("button").click();
    await expect(page.getByRole("button", { name: "画布", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("banner")).toContainText(topic.title);
  } finally {
    await studio.close();
  }
});

test("Focus shows avatars for concurrent Bot chats and opens the selected conversation", async () => {
  const homeText = "帮我核对发布说明";
  const otherText = "整理本周的回归用例";
  const studio = await launchStudio({
    mockScript: (request) => [homeText, otherText].includes(request.lastUserText)
      ? { kind: "text", text: `已处理：${request.lastUserText}`, waitMs: 15_000 }
      : defaultScript(request),
  });
  try {
    const { page, app, api } = studio;
    const opened = app.waitForEvent("window");
    await page.getByRole("button", { name: /^Focus/ }).click();
    const focus = await opened;
    const panel = focus.getByTestId("focus-panel");
    const needs = focus.getByTestId("focus-needs");
    const entries = focus.getByTestId("focus-working-entry");
    await expect(needs).toHaveText("没有待处理");

    const bot = await api<StudioBot>("POST", "/api/bots", {
      name: "小鲸鱼", avatar: "mascot:A1", purpose: "整理项目说明", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true,
    });
    const home = await api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    await expect(panel).toContainText("运行中 0");
    await expect(entries).toHaveCount(0);
    const [, other] = await Promise.all([
      api("POST", `/api/sessions/${home.id}/messages`, { text: homeText }),
      api<Session>("POST", `/api/bots/${bot.id}/chat`, { id: "focus-second-chat", text: otherText }),
    ]);
    expect(other.taskId).toBe(home.taskId);
    expect(other.id).not.toBe(home.id);

    await expect(panel).toContainText("运行中 2", { timeout: 15_000 });
    await expect(focus.getByTestId("focus-working")).toContainText("进行中 2");
    await expect(entries).toHaveCount(2);
    const homeRow = entries.getByRole("button", { name: "小鲸鱼 · 主聊天" });
    const otherRow = entries.getByRole("button", { name: `小鲸鱼 · ${otherText}` });
    for (const row of [homeRow, otherRow]) {
      const avatar = row.locator(".bot-avatar img");
      await expect(avatar).toBeVisible();
      await expect(avatar).toHaveAttribute("src", /\/A1(?:-[\w-]+)?\.svg$/);
    }
    const theme = focus.locator("html");
    if (await theme.getAttribute("data-theme") !== "dark") await focus.getByTestId("focus-theme-toggle").click();
    await expect(theme).toHaveAttribute("data-theme", "dark");
    await screenshot(app, "studio", "focus-bot-chats-dark", focus, "focus");
    await focus.getByTestId("focus-theme-toggle").click();
    await expect(theme).toHaveAttribute("data-theme", "light");
    await screenshot(app, "studio", "focus-bot-chats-light", focus, "focus");

    const conversation = page.locator(".bot-workspace-conversation");
    await homeRow.click();
    await expect(conversation.getByTestId("thread-head")).toHaveText(bot.name);
    await expect(conversation.getByText(homeText, { exact: true })).toBeVisible();
    await otherRow.click();
    await expect(conversation.getByText(otherText, { exact: true })).toBeVisible();
    await expect(conversation.getByText(homeText, { exact: true })).toHaveCount(0);

    await entries.filter({ hasText: otherText }).getByRole("button", { name: "置顶", exact: true }).click();
    const pinned = focus.getByTestId("focus-pinned");
    await expect(pinned.locator(".bot-avatar img")).toBeVisible();
    await pinned.getByRole("button", { name: "取消置顶", exact: true }).click();

    await expect(conversation.getByText(`已处理：${otherText}`, { exact: true })).toBeVisible({ timeout: 25_000 });
    await expect(panel).toContainText("运行中 0", { timeout: 25_000 });
    await expect(entries).toHaveCount(0);
    await expect(needs).toHaveText("没有待处理");
    await expect(focus.getByTestId("focus-history-toggle")).toHaveCount(0);
  } finally {
    await studio.close();
  }
});
