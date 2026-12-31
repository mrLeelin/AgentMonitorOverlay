import { expect, test } from "@playwright/test";
import type { PlaneBotAttention, Session, StateSnapshot, StudioBot, Task, Topic } from "@amo-studio/protocol";
import { defaultScript } from "@amo-studio/testkit";
import { launchStudio, screenshot } from "../support/studio.js";

test("Focus shows unread Bot home replies and clears them when their chats are opened", async () => {
  const studio = await launchStudio({ mockScript: (request) => ({ kind: "text", text: `收到：${request.lastUserText}`, waitMs: 900 }) });
  try {
    const { page, app, api } = studio;
    await page.getByRole("button", { name: "更多工具", exact: true }).click();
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

    await focus.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await expect(focus.locator("html")).toHaveAttribute("data-theme", "dark");
    await screenshot(app, "studio", "focus-bot-unread-replies", focus, "focus");
    await focus.getByTestId("focus-compact").click();
    await expect(replies).toHaveCount(0);
    await expect(count).toBeVisible();
    await page.getByRole("button", { name: "更多工具", exact: true }).click();
    await page.getByTestId("topbar-duty").click();
    const duty = page.getByRole("dialog", { name: "值守", exact: true });
    await expect(duty).toBeVisible();
    await count.click();
    await expect(duty).toBeHidden();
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
    await page.getByRole("button", { name: "更多工具", exact: true }).click();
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
    await focus.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await expect(focus.locator("html")).toHaveAttribute("data-theme", "dark");
    await screenshot(app, "studio", "focus-bots-sorted", focus, "focus");
    await working.getByTestId("focus-working-entry").first().getByRole("button", { name: "置顶", exact: true }).click();
    await expect(focus.locator(".focus-list .focus-title").first()).toHaveText(unrelated.title);
    await focus.getByTestId("focus-pinned").getByRole("button", { name: "取消置顶", exact: true }).click();
    // The live question may arrive before the work item changes from executing to awaiting-user.
    notices.push({ ...notices[1]!, id: "lead-job", rootTaskId: root.id, state: "executing" });
    await focus.route("**/api/sessions/lead-session/items*", (route) => route.fulfill({ json: [{
      id: "q", sessionId: leadSession.id, seq: 1, createdAt: newestTime, type: "question", source: "claude-ask", state: "pending",
      questions: [{ id: "position", question: "第三张卡片要对齐哪一列？", options: [] }],
    }] }));
    state.sessions = state.sessions.map((session) => session.id === leadSession.id ? { ...session, status: "awaiting-answer" }
      : session.taskId === worker.id ? { ...session, status: "idle" } : session);
    await focus.reload();
    await expect(focus.getByTestId("focus-needs")).toHaveText("需要你 3");
    await expect(botGroup.getByTestId("focus-entry")).toContainText("等你回答");
    await expect(botGroup.getByTestId("focus-snippet")).toHaveText("第三张卡片要对齐哪一列？");
    await expect(row).toHaveCount(0);
    await screenshot(app, "studio", "focus-lead-question", focus, "focus");
    notices.pop();
    state.sessions = state.sessions.map((session) => session.id === leadSession.id ? { ...session, status: "running" } : session);
    await focus.reload();
    await expect(focus.getByTestId("focus-needs")).toHaveText("需要你 2");
    await row.getByTitle("在工作台打开专题", { exact: true }).click();
    await expect(page.getByRole("button", { name: "画布", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("banner")).toContainText(topic.title);
  } finally {
    await studio.close();
  }
});

test("Focus keeps Bot chat groups independent and refreshes titles, counts and avatars", async () => {
  const studio = await launchStudio();
  try {
    const { page, app, api } = studio;
    const create = async (name: string, avatar: string) => {
      const bot = await api<StudioBot>("POST", "/api/bots", {
        name, avatar, purpose: "检查界面", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true,
      });
      return api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    };
    const first = await create("设计助手", "mascot:B1");
    const second = await create("检查员", "mascot:A1");
    const state = await api<StateSnapshot>("GET", "/api/state");
    const running = (home: Session, minutes: number, title?: string): Session => ({
      ...home, ...(title ? { title, id: home.id + "-" + minutes } : {}), status: "running",
      updatedAt: new Date(Date.now() - minutes * 60_000).toISOString(),
    });
    state.sessions = [running(first, 4), running(second, 3), running(first, 2, "调整弹窗间距"), running(second, 1, "检查按钮"), running(first, 0, "核对头像")];
    await app.context().route("**/api/state", route => route.fulfill({ json: state }));
    await page.getByRole("button", { name: "更多工具", exact: true }).click();
    const opened = app.waitForEvent("window");
    await page.getByRole("button", { name: /^Focus/ }).click();
    const focus = await opened;
    const bots = focus.getByTestId("focus-bots");
    const groups = bots.getByTestId("focus-chat-group");
    const design = groups.filter({ hasText: "设计助手" });
    const check = groups.filter({ hasText: "检查员" });
    const designToggle = design.getByRole("button", { name: "设计助手 3 个对话", exact: true });
    const checkToggle = check.getByRole("button", { name: "检查员 2 个对话", exact: true });
    await expect(bots.locator(".focus-group-count")).toHaveText("2");
    await expect(focus.getByTestId("focus-panel")).toContainText("运行中 5");
    await expect(designToggle).toHaveAttribute("aria-expanded", "false");
    await expect(checkToggle).toHaveAttribute("aria-expanded", "false");
    await expect(design.locator(".bot-avatar img")).toHaveAttribute("src", /\/B1(?:-[\w-]+)?\.svg$/);
    await expect(check.locator(".bot-avatar img")).toHaveAttribute("src", /\/A1(?:-[\w-]+)?\.svg$/);
    await expect(groups.locator(".focus-avatar-badge.run")).toHaveCount(2);
    await focus.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await screenshot(app, "studio", "focus-chat-groups", focus, "focus");
    await designToggle.click();
    await expect(design.locator(".focus-chat-rows .focus-title")).toHaveText(["核对头像", "调整弹窗间距", "主聊天"]);
    await expect(design.locator(".focus-time")).toHaveText(["刚刚", "2 分钟前", "4 分钟前"]);
    await expect(design.locator(".focus-anchor.run")).toHaveCount(3);
    await expect(checkToggle).toHaveAttribute("aria-expanded", "false");
    await screenshot(app, "studio", "focus-chat-groups-open", focus, "focus");
    await checkToggle.click();
    await expect(check.locator(".focus-chat-rows .focus-title")).toHaveText(["检查按钮", "主聊天"]);
    await expect(check.locator(".focus-time")).toHaveText(["1 分钟前", "3 分钟前"]);
    await expect(check.locator(".focus-anchor.run")).toHaveCount(2);
    await expect(designToggle).toHaveAttribute("aria-expanded", "true");
    await designToggle.click();
    await expect(checkToggle).toHaveAttribute("aria-expanded", "true");
    state.sessions = [running(second, 0), running(first, 1, "更新颜色"), running(first, 2)];
    await focus.reload();
    await expect(groups).toHaveCount(1);
    await expect(bots.getByTestId("focus-working-entry").locator(".focus-title")).toHaveText("检查员 · 主聊天");
    await expect(bots.getByTestId("focus-working-entry").locator(".bot-avatar img")).toHaveAttribute("src", /\/A1(?:-[\w-]+)?\.svg$/);
    await design.getByRole("button", { name: "设计助手 2 个对话", exact: true }).click();
    await expect(design.locator(".focus-chat-rows .focus-title")).toHaveText(["更新颜色", "主聊天"]);
    await expect(design.locator(".focus-time")).toHaveText(["1 分钟前", "2 分钟前"]);
    await expect(design.locator(".bot-avatar img")).toHaveAttribute("src", /\/B1(?:-[\w-]+)?\.svg$/);
  } finally {
    await studio.close();
  }
});

test("Focus folds concurrent Bot chats under one avatar and opens the selected conversation", async () => {
  const homeText = "帮我核对发布说明";
  const otherText = "整理本周的回归用例";
  const studio = await launchStudio({
    mockScript: (request) => {
      // The Host can append a role reminder after the first message in the home chat.
      const message = [homeText, otherText].find(text => request.lastUserText.startsWith(text));
      return message ? { kind: "text", text: `已处理：${message}`, waitMs: 15_000 } : defaultScript(request);
    },
  });
  try {
    const { page, app, api } = studio;
    await page.getByRole("button", { name: "更多工具", exact: true }).click();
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
    const bots = focus.getByTestId("focus-bots");
    const group = bots.getByTestId("focus-chat-group");
    const toggle = group.getByRole("button", { name: "小鲸鱼 2 个对话", exact: true });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(bots.locator(".focus-group-count")).toHaveText("1");
    await expect(entries).toHaveCount(0);
    const avatar = group.locator(".bot-avatar img");
    await expect(avatar).toBeVisible();
    await expect(avatar).toHaveAttribute("src", /\/A1(?:-[\w-]+)?\.svg$/);
    await expect(group.locator(".focus-avatar-badge")).toHaveClass(/\brun\b/);
    const theme = focus.locator("html");
    await focus.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await expect(theme).toHaveAttribute("data-theme", "dark");
    await screenshot(app, "studio", "focus-bot-chats-folded", focus, "focus");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(group.getByTestId("focus-working-entry")).toHaveCount(2);
    await expect(group.locator(".bot-avatar")).toHaveCount(1);
    const homeRow = entries.getByRole("button", { name: /^主聊天/ });
    const otherRow = entries.getByRole("button", { name: otherText });
    await expect(homeRow).toBeVisible();
    await expect(otherRow).toBeVisible();
    await expect(entries.locator(".focus-anchor.run")).toHaveCount(2);
    await expect(entries.locator(".focus-time")).toHaveText(["刚刚", "刚刚"]);
    await screenshot(app, "studio", "focus-bot-chats-dark", focus, "focus");
    await toggle.press("Space");
    await expect(entries).toHaveCount(0);
    await toggle.press("Enter");
    await expect(entries).toHaveCount(2);
    await focus.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await expect(theme).toHaveAttribute("data-theme", "light");
    await screenshot(app, "studio", "focus-bot-chats-light", focus, "focus");

    const conversation = page.locator(".bot-workspace-conversation");
    await avatar.click();
    await expect(page.getByTestId("bot-action")).toHaveAccessibleName("机器人工位 · " + bot.name);
    await page.keyboard.press("Escape");
    await expect(conversation).toBeHidden();
    await homeRow.click();
    await expect(conversation.getByTestId("thread-head").locator(".bot-chat-identity")).toHaveText(bot.name);
    await expect(conversation.getByText(homeText, { exact: true })).toBeVisible();
    await otherRow.click();
    await expect(conversation.getByText(otherText, { exact: true })).toBeVisible();
    await expect(conversation.getByText(homeText, { exact: true })).toHaveCount(0);

    await entries.filter({ hasText: otherText }).getByRole("button", { name: "置顶", exact: true }).click();
    const pinned = focus.getByTestId("focus-pinned");
    await expect(pinned.locator(".bot-avatar img")).toBeVisible();
    await expect(group).toHaveCount(0);
    await pinned.getByRole("button", { name: "取消置顶", exact: true }).click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");

    await expect(conversation.getByText(`已处理：${otherText}`, { exact: true })).toBeVisible({ timeout: 25_000 });
    await expect(panel).toContainText("运行中 0", { timeout: 25_000 });
    await expect(entries).toHaveCount(0);
    // Focus 可处理已结束的回复，侧栏则区分未读聊天与需要人工验收的正式交付。
    await expect(needs).toHaveText("需要你 1");
    const reviewToggle = group.getByRole("button", { name: "小鲸鱼 待验收 2 个对话", exact: true });
    await expect(reviewToggle).toHaveAttribute("aria-expanded", "false");
    await expect(group.locator(".focus-avatar-badge")).toHaveClass(/\bdone\b/);
    await reviewToggle.click();
    await expect(group.getByTestId("focus-bot-reply")).toContainText("有新回复");
    const reviewEntry = group.getByTestId("focus-entry");
    await expect(reviewEntry).toHaveCount(1);
    await expect(reviewEntry).toHaveAttribute("data-review", "true");
    await expect(reviewEntry.locator(".focus-title")).toHaveText(otherText);
    await expect(avatar).toBeVisible();
    await expect(reviewEntry).toContainText("完成待审核");
    const botNav = page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true });
    await expect(botNav).toHaveAccessibleDescription("有新回复");
    await screenshot(app, "studio", "focus-bot-nonhome-review", focus, "focus");
    await reviewEntry.getByTestId("focus-done").click();
    await expect(reviewEntry).toHaveCount(0);
    await expect(group).toHaveCount(0);
    await expect(bots.getByTestId("focus-bot-reply").locator(".focus-title")).toHaveText("小鲸鱼 · 主聊天");
    await expect(bots.locator(".bot-avatar img")).toHaveAttribute("src", /\/A1(?:-[\w-]+)?\.svg$/);
    await expect(needs).toHaveText("没有待处理");
    await expect(botNav).toHaveAccessibleDescription("有新回复");
  } finally {
    await studio.close();
  }
});
