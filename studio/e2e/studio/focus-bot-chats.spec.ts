import { expect, test } from "@playwright/test";
import type { PlaneBotAttention, Session, StateSnapshot, StudioBot, Task, Topic } from "@amo-studio/protocol";
import { defaultScript } from "@amo-studio/testkit";
import { launchStudio, screenshot } from "../support/studio.js";

test("Focus shows unread Bot home replies and clears them when their chats are opened", async () => {
  const studio = await launchStudio({ mockScript: (request) => ({ kind: "text", text: `收到：${request.lastUserText}`, waitMs: 900 }) });
  try {
    const { page, app, api } = studio;
    const opened = app.waitForEvent("window");
    await page.getByRole("button", { name: /^Focus/ }).click();
    const focus = await opened;
    const count = focus.getByTestId("focus-bot-replies");
    const replies = focus.getByTestId("focus-bot-reply");
    const needs = focus.getByTestId("focus-needs");
    const sidebar = page.getByTestId("bots-nav");
    const create = (name: string, avatar: string) => api<StudioBot>("POST", "/api/bots", {
      name, avatar: `mascot:${avatar}`, purpose: "检查项目进度", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true,
    });
    const whale = await create("小鲸鱼", "B1");
    const penguin = await create("小企鹅", "A1");
    const whaleHome = await api<Session>("POST", `/api/bots/${whale.id}/home`, {});
    const penguinHome = await api<Session>("POST", `/api/bots/${penguin.id}/home`, {});
    const whaleNav = sidebar.getByRole("button", { name: whale.name, exact: true });
    const penguinNav = sidebar.getByRole("button", { name: penguin.name, exact: true });
    await expect(count).toHaveCount(0);
    await expect(needs).toHaveText("没有待处理");

    await api("POST", `/api/sessions/${whaleHome.id}/messages`, { text: "检查发布说明" });
    await expect(count).toHaveAccessibleName("有新回复 1", { timeout: 15_000 });
    await api("POST", `/api/sessions/${penguinHome.id}/messages`, { text: "核对回归用例" });
    await expect(count).toHaveAccessibleName("有新回复 2", { timeout: 15_000 });
    await expect(replies.locator(".focus-title")).toHaveText(["小企鹅 · 主聊天", "小鲸鱼 · 主聊天"]);
    await expect(replies.getByText("有新回复", { exact: true })).toHaveCount(2);
    await expect(whaleNav).toHaveAccessibleDescription("有新回复");
    await expect(penguinNav).toHaveAccessibleDescription("有新回复");
    await expect(needs).toHaveText("没有待处理");

    if (await focus.locator("html").getAttribute("data-theme") !== "dark") await focus.getByTestId("focus-theme-toggle").click();
    await expect(focus.locator("html")).toHaveAttribute("data-theme", "dark");
    await screenshot(app, "studio", "focus-bot-unread-replies", focus, "focus");
    await focus.getByTestId("focus-compact").click();
    await expect(replies).toHaveCount(0);
    await expect(count).toBeVisible();
    await count.click();
    await expect(page.getByTestId("msg-agent").getByText("收到：核对回归用例", { exact: true })).toBeVisible();
    await expect(count).toHaveAccessibleName("有新回复 1");
    await expect(penguinNav).toHaveAccessibleDescription("空闲");

    await focus.getByTestId("focus-compact").click();
    await expect(replies).toHaveCount(1);
    await whaleNav.click();
    await expect(page.getByTestId("msg-agent").getByText("收到：检查发布说明", { exact: true })).toBeVisible();
    await expect(count).toHaveCount(0);
    await expect(replies).toHaveCount(0);
    await expect(whaleNav).toHaveAccessibleDescription("空闲");
  } finally {
    await studio.close();
  }
});

test("Focus groups each Bot's running topic, chat and Plane notices above ordinary work", async () => {
  const studio = await launchStudio();
  try {
    const { page, app, api } = studio;
    const bot = await api<StudioBot>("POST", "/api/bots", {
      name: "小鲸鱼", avatar: "mascot:B1", purpose: "处理工单", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true,
    });
    const home = await api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    const other = await api<StudioBot>("POST", "/api/bots", {
      name: "检查员", avatar: "mascot:A1", purpose: "检查用例", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true,
    });
    const otherHome = await api<Session>("POST", `/api/bots/${other.id}/home`, {});
    const topic = await api<Topic>("POST", "/api/topics", { title: "TALUO-25 · 修复第三张卡片位置" });
    const { task: root } = await api<{ task: Task }>("POST", "/api/tasks", { title: "TALUO-25 主控", topicId: topic.id });
    const { task: worker } = await api<{ task: Task }>("POST", "/api/tasks", { title: "定位并修复第三张首次移动落点", topicId: topic.id });
    const { task: unrelated } = await api<{ task: Task }>("POST", "/api/tasks", { title: "独立任务" });
    const { task: older } = await api<{ task: Task }>("POST", "/api/tasks", { title: "较早的独立任务" });
    await api("PUT", "/api/settings", { teamTasksEnabled: true });
    const state = await api<StateSnapshot>("GET", "/api/state");
    const [olderTime, chatTime, otherTime, newestTime] = [4, 3, 2, 1].map((minute) => new Date(Date.now() - minute * 60_000).toISOString());
    const leadSession = { ...home, id: "lead-session", taskId: root.id, status: "idle" as const };
    state.tasks = state.tasks.map((task) => task.id === root.id ? {
      ...task, lead: true, botLead: { kind: "appointed", term: {
        termId: "focus-term", generation: 1, botId: bot.id, name: bot.name, avatar: bot.avatar, sessionId: leadSession.id, state: "active", runState: "idle",
      } },
    } : task.id === worker.id ? { ...task, managerTaskId: root.id } : task);
    state.sessions = state.sessions.map((session) => session.id === home.id ? { ...session, status: "running", updatedAt: chatTime! }
      : session.id === otherHome.id ? { ...session, status: "running", updatedAt: otherTime! } : session);
    state.sessions.push(leadSession,
      { ...home, id: "managed-session-one", taskId: worker.id, status: "running" },
      { ...home, id: "managed-session-two", taskId: worker.id, status: "running" },
      { ...home, id: "older-session", taskId: older.id, status: "running", updatedAt: olderTime! },
      { ...home, id: "standalone-session", taskId: unrelated.id, status: "running", updatedAt: newestTime! },
    );
    const notices: PlaneBotAttention[] = [
      { id: "other-notice", state: "awaiting-approval", taskId: null, item: { number: "TALUO-23", title: "检查回归用例" }, botTaskId: otherHome.taskId!, botSessionId: otherHome.id, botName: other.name, botAvatar: other.avatar ?? null },
      { id: "whale-notice", state: "review", taskId: null, item: { number: "TALUO-24", title: "验收卡片样式" }, botTaskId: home.taskId!, botSessionId: home.id, botName: bot.name, botAvatar: bot.avatar ?? null },
    ];
    await app.context().route("**/api/state", (route) => route.fulfill({ json: state }));
    await app.context().route("**/api/team-board/bot-attention", (route) => route.fulfill({ json: notices }));
    const opened = app.waitForEvent("window");
    await page.getByRole("button", { name: /^Focus/ }).click();
    const focus = await opened;
    await expect(focus.getByTestId("focus-panel")).toContainText("运行中 5");
    const working = focus.getByTestId("focus-working");
    const botGroup = focus.getByTestId("focus-bots");
    await expect(working).toContainText("进行中 2");
    await expect(focus.locator(".focus-list .focus-title")).toHaveText([
      bot.name, "小鲸鱼 · 主聊天", "小鲸鱼 · TALUO-24", "检查员 · 主聊天", "检查员 · TALUO-23", unrelated.title, older.title,
    ]);
    await expect(focus.getByTestId("focus-needs")).toHaveText("需要你 2");
    const row = botGroup.getByTestId("focus-bot-topic");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText(bot.name);
    await expect(row).toContainText(topic.title);
    await expect(row.locator(".bot-avatar img")).toBeVisible();
    if (await focus.locator("html").getAttribute("data-theme") !== "dark") await focus.getByTestId("focus-theme-toggle").click();
    await expect(focus.locator("html")).toHaveAttribute("data-theme", "dark");
    await screenshot(app, "studio", "focus-bots-sorted", focus, "focus");
    await working.getByTestId("focus-working-entry").first().getByRole("button", { name: "置顶", exact: true }).click();
    await expect(focus.locator(".focus-list .focus-title").first()).toHaveText(unrelated.title);
    await focus.getByTestId("focus-pinned").getByRole("button", { name: "取消置顶", exact: true }).click();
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
    await expect(focus.getByTestId("focus-bots").getByTestId("focus-working-entry")).toHaveCount(2);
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
