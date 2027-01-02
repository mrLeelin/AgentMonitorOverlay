import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { planeTicketChatId, type PlaneBotJob, type Session, type SessionItem, type StudioBot, type Workspace } from "@amo-studio/protocol";
import { workbench as openBotsWorkbench } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";
import { composerModel } from "../support/bot-composer.js";

test("Bot Git Diff opens the recorded patch even with a clean Git workspace", async () => {
  const studio = await launchStudio();
  try {
    const { app, page } = studio;
    const cwd = studio.workspace("clean-project");
    const git = (...args: string[]) => execFileSync("git", args, { cwd, windowsHide: true });
    git("init", "-q", "-b", "main");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "initial");
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: cwd });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", {
      name: "审核员", purpose: "核对项目改动", memory: "", profileId: "codex-mock", workspaceId: ws.id, enabled: true,
    });
    const home = await studio.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    const items: SessionItem[] = [{
      id: "edit", sessionId: home.id, seq: 1, createdAt: "2026-12-17T00:00:00Z",
      type: "tool", name: "edit", kind: "edit", summary: "recorded changes", status: "completed",
      files: [{ path: `${cwd}/src/main.ts`, change: "update", added: 1, removed: 1, diff: "@@ -1 +1 @@\n-oldValue\n+recordedValue" }],
    }];
    await app.context().route(`**/api/sessions/${home.id}/items*`, route => route.fulfill({ json: items }));
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    await page.getByTestId("bot-tab-changes").click();
    const panel = page.getByTestId("bot-changes-panel");
    await panel.getByTestId("bot-changes-scope-latest").click();
    const opened = app.waitForEvent("window");
    await panel.getByRole("button", { name: "Git Diff →" }).click();
    const review = await opened;
    await expect(review.getByTestId("turn-review").getByTestId("diff-lines")).toContainText("recordedValue");
    await screenshot(app, "studio", "bot-recorded-git-diff", review, "review");
  } finally {
    await studio.close();
  }
});

test("team station keeps memory edits with the selected Bot when filtering and switching avatars", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    const create = (name: string) => studio.api<StudioBot>("POST", "/api/bots", {
      name, purpose: "复核项目", memory: name + "的记忆", profileId: "codex-mock", workspaceId: null, enabled: true,
    });
    const a = await create("青柠");
    const b = await create("薄荷");
    await openBotsWorkbench(page);
    const station = page.getByTestId("team-station");
    const roster = page.getByRole("region", { name: "机器人列表" });
    await roster.getByRole("button", { name: a.name, exact: true }).click();
    await station.getByRole("button", { name: "记忆管理", exact: true }).click();
    const memory = station.getByRole("textbox", { name: "记忆", exact: true });
    await expect(memory).toHaveValue(a.memory);
    await memory.fill("青柠负责回归验收");
    await page.getByRole("searchbox", { name: "搜索机器人和团队" }).fill(b.name);
    await expect(memory).toHaveValue("青柠负责回归验收");
    await roster.getByRole("button", { name: b.name, exact: true }).click();
    await expect(memory).toHaveValue(b.memory);
    await expect.poll(async () => {
      const rows = await studio.api<StudioBot[]>("GET", "/api/bots");
      return [a,b].map(bot => rows.find(row => row.id === bot.id)?.memory);
    }).toEqual(["青柠负责回归验收", b.memory]);
    await page.getByRole("button", { name: "返回看板", exact: true }).click();
    await expect(page.getByTestId("bots-nav")).toBeVisible();
  } finally { await studio.close(); }
});

test("team overview searches groups and members, edits membership and keeps the station in context", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
    const roster = [
      ["薄荷", "负责界面设计、布局和交互验收", "B1"],
      ["小紫", "跟进发版工单并检查交付记录", "A1"],
      ["青柠", "核对工程改动和回归结果", "D1"],
      ["阿橙", "整理产品文档和示例", "E1"],
      ["小满", "分派问题，协调项目进度", "H1"],
      ["巡检员", "检查每日构建与运行日志", "V110"],
    ] as const;
    const bots: StudioBot[] = [];
    for (const [name, purpose, avatar] of roster) {
      bots.push(await studio.api<StudioBot>("POST", "/api/bots", {
        name, purpose, memory: "", profileId: bots.length % 2 ? "claude-mock" : "codex-mock", avatar: "mascot:" + avatar,
        workspaceId: null, enabled: name !== "巡检员",
      }));
    }
    const jobs: (PlaneBotJob & { id: string; botName: string })[] = [];
    for (const [i, state] of (["review", "executing", "awaiting-approval"] as const).entries()) {
      const bot = bots[i]!;
      const home = await studio.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
      jobs.push({ jobId: "job-" + i, id: "job-" + i, botId: bot.id, botName: bot.name, botTaskId: home.taskId, botSessionId: home.id, itemId: "item-" + i,
        item: { number: "QA-" + i, title: "核对发布记录" }, state, taskId: null, workspaceId: home.workspaceId });
    }
    await page.route("**/api/team-board/bot-attention", route => route.fulfill({ json: jobs }));
    await page.route("**/api/team-board/bots/*/jobs*", route => route.fulfill({ json: jobs.filter(job => route.request().url().includes(job.botId)) }));
    const group = (name: string, indices: number[]) => studio.api("POST", "/api/bot-groups", { name, memberIds: indices.map(i => bots[i]!.id) });
    await group("交付验收", [0, 1, 2]);
    await group("体验设计", [0, 3]);
    await page.reload();
    await openBotsWorkbench(page);
    const overview = page.getByRole("region", { name: "机器人团队总览" });
    const members = overview.getByRole("region", { name: "机器人列表" });
    const groups = overview.getByRole("region", { name: "协作团队" });
    const search = overview.getByRole("searchbox");
    const rows = members.locator(".bot-team-member");
    await expect(rows).toHaveCount(6);
    await expect(members.getByRole("combobox").locator("option")).toHaveText(["全部 (6)", "待处理 (2)", "进行中 (1)", "空闲 (2)", "已暂停 (1)"]);
    const dashboard = page.getByTestId("team-dashboard");
    await expect(dashboard.locator(".team-person")).toHaveCount(6);
    await expect(dashboard.locator(".team-attention button")).toHaveCount(2);
    await screenshot(app, "studio", "bot-team-dashboard", page);
    const station = page.getByTestId("team-station");
    await members.getByRole("button", { name: "薄荷", exact: true }).click();
    await expect(station.getByRole("heading", { name: "薄荷" })).toBeVisible();
    await expect(station.getByText("QA-0")).toBeVisible();
    await expect(page.getByTestId("bots-nav")).toBeHidden();
    await expect(page.getByTestId("bot-action")).toHaveCount(0);
    await screenshot(app, "studio", "bot-team-overview-dark", page);
    await station.getByRole("button", {name:"档案", exact:true}).click();
    await station.getByRole("button", {name:"成长", exact:true}).click();
    await members.getByRole("button", { name: "小紫", exact: true }).click();
    await expect(station.getByRole("heading", {name:"小紫", exact:true})).toBeVisible();
    await expect(station.locator(".bot-astro")).toBeVisible();
    await screenshot(app, "studio", "bot-team-growth-dark", page);
    await station.getByRole("button", {name:"聊天", exact:true}).click();
    await expect(station.getByText("QA-1")).toBeVisible();
    await expect(station.getByText("QA-0")).toHaveCount(0);
    await members.getByRole("button", {name:"薄荷", exact:true}).hover();
    await page.mouse.down();
    await members.getByRole("button", {name:"小紫", exact:true}).hover();
    await page.mouse.up();
    const duo = page.getByTestId("bot-action");
    await expect(duo.getByTestId("lab-relay")).toBeVisible();
    await expect(duo.getByLabel("小紫", { exact: true })).toBeChecked();
    await expect(duo.getByLabel("薄荷", { exact: true })).toHaveCount(0);
    await expect(duo.getByRole("button", { name: "分别发送给 1 位", exact: true })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(duo).toHaveCount(0);
    await expect(station.getByText("QA-1")).toBeVisible();
    await search.fill("体验设计");
    await expect(rows).toHaveCount(2);
    await expect(groups.getByText("交付验收")).toHaveCount(0);
    await search.fill("回归结果");
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("青柠");
    await search.fill("找不到的名字");
    await expect(overview.getByText("没有匹配的机器人或团队")).toBeVisible();
    await overview.getByRole("button", {name:"清除筛选"}).click();
    await groups.getByRole("button", {name:"管理成员 体验设计"}).click();
    const edit = page.getByRole("dialog", {name:"管理团队成员"});
    const groupName = edit.getByLabel("团队名称");
    await expect(groupName).toHaveValue("体验设计");
    await groupName.fill("交付验收");
    await edit.getByRole("checkbox", { name: "小满", exact: true }).check();
    await edit.getByRole("button", {name:"保存团队"}).click();
    await expect(edit.getByRole("alert")).toContainText("已有同名团队");
    await groupName.fill("交互设计");
    await screenshot(app, "studio", "bot-team-rename", page);
    await edit.getByRole("button", {name:"保存团队"}).click();
    await expect(groups.getByRole("button", {name:"打开群聊 交互设计"})).toContainText("小满");
    await groups.getByRole("button", {name:"管理成员 交互设计"}).click();
    await groupName.fill("体验设计");
    const renameOnly = page.waitForRequest(request => request.method() === "PATCH" && request.url().includes("/api/bot-groups/"));
    await edit.getByRole("button", {name:"保存团队"}).click();
    expect((await renameOnly).postDataJSON()).toEqual({name:"体验设计"});
    await expect(groups.getByRole("button", {name:"打开群聊 体验设计"})).toContainText("小满");
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await app.evaluate(({ BrowserWindow }, url) => { BrowserWindow.getAllWindows().find(win => win.webContents.getURL() === url)!.setSize(960, 680); }, page.url());
    await expect.poll(() => overview.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await screenshot(app, "studio", "bot-team-overview-light-narrow", page);
    const last = members.getByRole("button", { name: "巡检员", exact: true });
    await last.scrollIntoViewIfNeeded();
    const main = overview.locator(".bot-team-scroll");
    const top = await main.evaluate(el => el.scrollTop);
    await last.click();
    await expect(last).toHaveAttribute("aria-pressed", "true");
    await expect(station.getByRole("button", {name:"打开主聊天"})).toBeDisabled();
    await expect(last).toBeFocused();
    expect(await main.evaluate(el => el.scrollTop)).toBe(top);
    await groups.getByRole("button", {name:"新建团队"}).click();
    const create = page.getByRole("dialog", {name:"新建团队"});
    await create.getByLabel("团队名称").fill("回归小组");
    await create.getByRole("checkbox", { name: "薄荷", exact: true }).check();
    await create.getByRole("checkbox", { name: "青柠", exact: true }).check();
    const owner = create.getByRole("button", { name: "群主", exact: true });
    await expect(owner).toBeDisabled();
    await create.getByTitle("将「青柠」设为群主").click();
    await expect(create.getByTitle("将「薄荷」设为群主")).toBeEnabled();
    await create.getByRole("checkbox", { name: "青柠", exact: true }).uncheck();
    await expect(owner).toBeDisabled();
    await create.getByRole("checkbox", { name: "青柠", exact: true }).check();
    await expect(create.getByTitle("将「青柠」设为群主")).toBeEnabled();
    await create.getByRole("button", {name:"创建团队"}).click();
    await expect(page.getByRole("region", {name:"Bot 团队"})).toContainText("回归小组");
  } finally { await studio.close(); }
});

test("opens the team overview and a station without a Bots view tab", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    const createBot = (name: string) => studio.api<StudioBot>("POST", "/api/bots", {
      name, purpose: "核对项目改动", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true,
    });
    await createBot("Alpha");
    await createBot("审核员");
    const viewTabs = page.getByRole("navigation", { name: "视图", exact: true }).getByRole("button");
    await expect(viewTabs).toHaveText(["看板", "画布"]);
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await openBotsWorkbench(page);
    const workbench = page.getByRole("region", { name: "机器人团队总览" });
    const roster = workbench.getByRole("region", { name: "机器人列表" });
    const alpha = roster.getByRole("button", { name: "Alpha", exact: true });
    const reviewer = roster.getByRole("button", { name: "审核员", exact: true });
    await expect(alpha).toBeVisible();
    const station = page.getByTestId("team-station");
    await expect(page.getByTestId("team-dashboard")).toBeVisible();
    await expect(station).toHaveCount(0);
    await expect(workbench.getByText("聊天记录")).toHaveCount(0);
    const search = workbench.getByRole("searchbox");
    await search.fill("审核");
    await expect(alpha).toHaveCount(0);
    await reviewer.click();
    await expect(station).toHaveAccessibleName("机器人工位 · 审核员");
    await expect(reviewer).toBeFocused();
    await expect(search).toHaveValue("审核");
    await expect(alpha).toHaveCount(0);
    await reviewer.click();
    await station.getByRole("button", { name: "打开主聊天", exact: true }).click();
    const conversation = page.locator(".bot-workspace-conversation");
    await expect(conversation.getByTestId("thread-head").locator(".bot-chat-identity")).toHaveText("审核员");
    await expect(conversation.getByTestId("bot-chat-model")).toBeVisible();
    await expect(conversation.getByTestId("bot-chat-model").locator(".mark")).toBeVisible();
    await expect(conversation.getByTestId("back")).toHaveCount(0);
    await expect(conversation.getByRole("button", { name: "任务工具", exact: true })).toHaveCount(0);
    await expect(viewTabs).toHaveText(["看板", "画布"]);
    await screenshot(app, "studio", "bot-navigation-chat-dark", page);
    await page.getByTestId("nav-back").click();
    await expect(reviewer).toBeVisible();
    await expect(alpha).toBeVisible();
    await expect(station).toHaveAccessibleName("机器人工位 · 审核员");
    await screenshot(app, "studio", "bots-workbench-sidebar-dark", page);
  } finally {
    await studio.close();
  }
});

test("restores the original main chat when the Bot task is archived", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    const bot = await studio.api<StudioBot>("POST", "/api/bots", {
      name: "小鲸鱼", purpose: "处理工单", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true,
    });
    const home = await studio.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    const archive = () => studio.api("POST", `/api/tasks/${home.taskId}/archive`);
    const chats = () => studio.api<Session[]>("GET", `/api/bots/${bot.id}/chats`);
    const nav = page.getByTestId("bots-nav");
    const name = nav.getByRole("button", { name: bot.name, exact: true });
    const restored = async () => {
      await expect(name).toHaveAttribute("aria-current", "true");
      await expect(page.getByRole("textbox", { name: "输入消息" })).toBeVisible();
      expect(await chats()).toMatchObject([{ id: home.id, archivedAt: null }]);
    };

    await archive();
    await name.click();
    await expect(page.getByText("小鲸鱼的聊天任务已归档。", { exact: true })).toBeVisible({ timeout: 5_000 });
    const recovery = page.getByRole("button", { name: "恢复任务并打开主聊天", exact: true });
    await expect(recovery).toBeVisible({ timeout: 5_000 });
    expect((await chats())[0]?.archivedAt).toBeTruthy();
    await screenshot(app, "studio", "bot-main-chat-recovery", page);
    await recovery.click();
    await restored();

    await archive();
    await openBotsWorkbench(page);
    await page.getByRole("region", { name: "机器人团队总览" }).getByRole("button", { name: bot.name, exact: true }).click();
    await page.getByTestId("team-station").getByRole("button", { name: "恢复任务并打开主聊天", exact: true }).click();
    await restored();
  } finally {
    await studio.close();
  }
});

test("archives and restores a regular Bot chat from its context menu", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    const bot = await studio.api<StudioBot>("POST", "/api/bots", {
      name: "审核员", purpose: "核对项目改动", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true,
    });
    const home = await studio.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    const message = "核对项目中所有界面的运行结果和回归用例，检查设置、登录和多语言界面在不同窗口大小下的布局，记录发现的问题以及可以稳定复现的步骤";
    const chat = await studio.api<Session>("POST", `/api/bots/${bot.id}/chat`, { id: "archive-chat-test", text: message });
    const chats = () => studio.api<Session[]>("GET", `/api/bots/${bot.id}/chats`);
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await page.getByTestId("bots-nav").getByRole("button", { name: "审核员", exact: true }).click();
    const panel = page.getByRole("complementary", { name: "审核员 的 Bot 侧栏" });
    await panel.getByRole("button", { name: "聊天", exact: true }).click();
    const list = panel.getByRole("region", { name: "Bot 聊天列表" });
    const chatRow = list.getByRole("button", { name: new RegExp(`^${message.slice(0, 20)}`) });
    const mainRow = list.getByRole("button", { name: /^主聊天/ });
    const menu = page.getByRole("menu", { name: "聊天操作" });
    await expect(chatRow).toBeVisible();
    const quickArchive = list.getByRole("button", { name: /^归档聊天 · / });
    await chatRow.hover();
    await expect(quickArchive).toBeVisible();
    await screenshot(app, "studio", "bot-chat-quick-archive", page);
    await chatRow.click({ button: "right" });
    await menu.getByRole("menuitem", { name: "长期保留", exact: true }).click();
    await expect(chatRow).toContainText("长期保留");
    await chatRow.click({ button: "right" });
    await menu.getByRole("menuitem", { name: "取消长期保留" }).click();
    await expect(chatRow).not.toContainText("长期保留");
    await mainRow.click({ button: "right" });
    await expect(menu).toHaveCount(0);
    await chatRow.click();
    await expect(chatRow).toHaveAttribute("aria-current", "true");
    const reply = page.locator(".bot-workspace-conversation").getByText(`MOCK: ${message}`, { exact: true });
    await expect(reply).toBeVisible();
    await expect(list.getByText(`MOCK: ${message}`, { exact: true })).toHaveCount(0);
    const title = chatRow.locator("strong");
    await expect(title).toHaveCSS("text-overflow", "ellipsis");
    await expect(title).toHaveCSS("white-space", "nowrap");
    expect(await title.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
    await chatRow.click({ button: "right" });
    await expect(menu).toBeVisible();
    await chatRow.click({ position: { x: 10, y: 10 } });
    await expect(menu).toHaveCount(0);
    await chatRow.click({ button: "right" });
    const archive = menu.getByRole("menuitem", { name: "归档", exact: true });
    await expect(archive).toBeFocused();
    await screenshot(app, "studio", "bot-chat-archive-action", page);

    await archive.click();
    await expect.poll(async () => (await chats()).find((row) => row.id === chat.id)?.archivedAt).toBeTruthy();
    expect((await chats()).find((row) => row.id === home.id)?.archivedAt).toBeNull();
    await expect(chatRow).toBeHidden();
    await expect(reply).toBeVisible();
    await expect(page.getByText("已归档 · 只读", { exact: true })).toBeVisible();
    await expect(mainRow).toBeVisible();
    await list.locator("summary").filter({ hasText: "已归档" }).click();
    await expect(chatRow).toBeVisible();
    await expect(chatRow).toContainText("7 天后删除");
    await chatRow.press("Shift+F10");
    const restore = menu.getByRole("menuitem", { name: "恢复", exact: true });
    await expect(restore).toBeFocused();
    await screenshot(app, "studio", "bot-chat-archive-history", page);

    await restore.press("Enter");
    await expect.poll(async () => (await chats()).find((row) => row.id === chat.id)?.archivedAt).toBeNull();
    await expect(chatRow).toHaveAttribute("aria-current", "true");
    await expect(reply).toBeVisible();
    await expect(page.getByRole("textbox", { name: "输入消息" })).toBeVisible();
    await chatRow.hover();
    await quickArchive.click();
    await list.locator("details:not([open]) summary").click();
    await expect(chatRow).toContainText("7 天后删除");
    await chatRow.hover();
    await list.getByRole("button", { name: /^恢复聊天 · / }).click();
    await expect.poll(async () => (await chats()).find(row => row.id === chat.id)?.archivedAt).toBeNull();
  } finally {
    await studio.close();
  }
});

test("opens a homepage ticket in the station and preserves the conversation and ticket list", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "交付机器人", purpose: "处理工单", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
    const home = await studio.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    const review: PlaneBotJob = {
      jobId: "NONE-11", botId: bot.id, workspaceId: home.workspaceId, itemId: "NONE-11", botTaskId: home.taskId, botSessionId: home.id,
      item: { number: "NONE-11", title: "查看工程中未暂存的文件个数" }, state: "review", manualIntake: true, mode: "managed", taskId: null,
      rootTaskId: "root-task", useWorktree: false, planHash: "approved-plan", baseCommit: "a".repeat(40),
      project: { name: "示例工程", path: studio.workspace("sample") },
      delivery: { rootTaskId: "root-task", resultId: "submitted-result", state: "submitted", sessionId: null, worktrees: [],
        summary: "广义未暂存合计 44 个，其中已跟踪未暂存 32 个，未跟踪 12 个。统计前后 Git 状态一致。",
        verification: "已核对执行前后的 Git 状态。\n接单基准与执行时的 HEAD 一致。\n已检查已跟踪文件和未跟踪文件。\n未修改项目文件。" },
    };
    const jobs = Array.from({ length: 24 }, (_, index): PlaneBotJob => index === 20 ? review : {
      jobId: `other-${index}`, botId: bot.id, workspaceId: home.workspaceId, itemId: `other-${index}`, botTaskId: home.taskId, botSessionId: home.id,
      item: { number: `DEMO-${index}`, title: `执行工单 ${index}` }, state: "executing", taskId: null,
    });
    await page.route(`**/api/team-board/bots/${bot.id}/jobs*`, (route) => route.fulfill({ json: route.request().url().includes("unfinished=1") ? [] : jobs }));
    await page.getByTestId("bots-nav").getByRole("button", { name: "交付机器人", exact: true }).click();
    const panel = page.getByRole("complementary", { name: "交付机器人 的 Bot 侧栏" });
    await panel.getByTestId("bot-tab-home").click();
    const homeJobs = panel.getByRole("region", { name: "团队工单" });
    await expect(homeJobs.locator(".station-job")).toHaveCount(3);
    await expect(homeJobs.locator(".station-job").first()).toContainText("NONE-11");
    const composer = page.getByRole("textbox", { name: "输入消息" });
    await composer.fill("保留在主聊天的草稿");
    await screenshot(app, "studio", "station-home-tickets", page);
    await homeJobs.locator(".station-job").first().click();
    const station = page.getByTestId("bot-action");
    const tickets = station.getByRole("region", { name: "猩球工单" });
    await expect(tickets.getByRole("heading", { name: review.item.title })).toBeVisible();
    await screenshot(app, "studio", "station-ticket-open", page);
    await page.keyboard.press("Escape");
    await expect(station).toBeHidden();
    await expect(composer).toHaveText("保留在主聊天的草稿");
    await homeJobs.getByRole("button", { name: "查看全部" }).click();
    const row = tickets.getByRole("button", { name: /^NONE-11/ });
    const scroller = station.locator(".lab-content");
    await row.scrollIntoViewIfNeeded();
    await row.focus();
    const position = await scroller.evaluate((element) => element.scrollTop);
    expect(position).toBeGreaterThan(0);
    await expect(tickets.getByText("交付摘要", { exact: true })).toHaveCount(0);
    await screenshot(app, "studio", "plane-ticket-list-entry", page);
    await page.keyboard.press("Enter");

    const heading = tickets.getByRole("heading", { name: review.item.title });
    await expect(heading).toBeFocused();
    await expect(row).toBeHidden();
    await expect(composer).toHaveText("保留在主聊天的草稿");
    await expect(tickets.getByText(review.delivery!.summary)).toBeVisible();
    await expect(tickets.getByRole("button", { name: "打开专题 Review" })).toBeVisible();
    await expect(tickets.getByRole("button", { name: "查看项目差异" })).toBeVisible();
    expect(await tickets.locator(".plane-bot-delivery-card").evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length)).toBe(2);
    await screenshot(app, "studio", "plane-ticket-detail-wide", page);
    await tickets.getByText("验证记录", { exact: true }).click();
    await expect(tickets.getByText("未修改项目文件。", { exact: false })).toBeVisible();
    await tickets.getByRole("button", { name: "返回工单列表" }).click();
    await expect(row).toBeFocused();
    expect(await scroller.evaluate((element) => element.scrollTop)).toBe(position);
    await expect(page.getByRole("textbox", { name: "输入消息" })).toBeVisible();

    await page.keyboard.press("Escape");
    await app.evaluate(({ BrowserWindow }, url) => { BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url)!.setSize(960, 740); }, page.url());
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await homeJobs.locator(".station-job").first().click();
    await expect(tickets.getByRole("button", { name: "返回工单列表" })).toBeVisible();
    const grip = station.getByTestId("bot-action-resize-grip");
    for (let i = 0; i < 4; i++) await grip.press("Shift+ArrowLeft");
    expect(await tickets.locator(".plane-bot-delivery-card").evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length)).toBe(1);
    expect(await scroller.evaluate((element) => element.scrollWidth)).toBe(await scroller.evaluate((element) => element.clientWidth));
    await screenshot(app, "studio", "plane-ticket-detail-narrow", page);
    await page.keyboard.press("Escape");
    await homeJobs.locator(".station-job").nth(1).click();
    await expect(tickets.getByRole("heading", { name: "执行工单 0" })).toBeVisible();
    await expect(tickets.locator(".plane-bot-job-list")).toBeHidden();
    await station.getByRole("button", { name: "恢复默认大小" }).click();
    await expect(tickets.locator(".plane-bot-job-list")).toBeVisible();
    await tickets.getByRole("button", { name: /^DEMO-1 ·/ }).click();
    await expect(tickets.getByRole("heading", { name: "执行工单 1", exact: true })).toBeFocused();
    await screenshot(app, "studio", "station-jobs-split", page);
    await page.keyboard.press("Escape");
    await panel.getByRole("button", { name: "Bot 更多操作" }).click();
    await page.getByRole("menuitem", { name: "打开工位" }).click();
    await expect(station.locator(".station-job")).toHaveCount(3);
    await screenshot(app, "studio", "station-overview-tickets", page);
    await station.locator(".station-job").first().click();
    await expect(tickets.getByRole("heading", { name: review.item.title })).toBeVisible();
    await page.keyboard.press("Escape");
    await panel.getByTestId("bot-tab-memory").click();
    await panel.getByRole("button", { name: "成长与技能" }).click();
    await expect(station.getByTestId("bot-growth")).toBeVisible();
    await page.keyboard.press("Escape");
    await panel.getByRole("button", { name: /自动化/ }).click();
    await expect(station.getByRole("button", { name: "管理值守" })).toBeVisible();
    await station.getByRole("button", { name: "返回 Bot 设置" }).click();
    await expect(station.getByRole("button", { name: "机器人配置" })).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");
    await expect(composer).toHaveText("保留在主聊天的草稿");
    jobs.length = 0;
    await panel.getByTestId("bot-tab-chats").click();
    await panel.getByTestId("bot-tab-home").click();
    await expect(homeJobs).toContainText("暂无工单");
    await homeJobs.getByRole("button", { name: "接单设置" }).click();
    await expect(station.getByRole("switch", { name: "接收 猩球工单" })).toBeVisible();
  } finally {
    await studio.close();
  }
});

test("clearing the Bot home starts fresh and keeps the previous conversation accessible", async () => {
  const studio = await launchStudio({ mockScript: composerModel(() => ({ action: "chat" }), () => ({ kind: "text", text: "可以先核对首页的布局。", waitMs: 1300 })) });
  try {
    const { page, app } = studio;
    const bot = await studio.api<StudioBot>("POST", "/api/bots", {
      name: "小禾", purpose: "检查界面和交互", memory: "优先核对移动端", profileId: "codex-mock", workspaceId: null, enabled: true,
    });
    const path = "/api/bots/" + bot.id;
    const home = await studio.api<Session>("POST", path + "/home", {});
    const chats = () => studio.api<Session[]>("GET", path + "/chats");
    const current = async () => (await studio.api<StudioBot[]>("GET", "/api/bots")).find(b => b.id === bot.id)!;
    const header = page.getByTestId("thread-head");
    const clear = header.getByRole("button", { name: "清理主聊天" });
    const confirm = page.getByRole("alertdialog", { name: "清理主聊天？" });
    const list = page.getByRole("region", { name: "Bot 聊天列表" });
    const reply = page.locator(".bot-workspace-conversation").getByText("可以先核对首页的布局。", { exact: true });
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    await expect(clear).toBeDisabled();
    await expect(clear).toHaveAttribute("title", /已经是空的/);
    const input = page.getByRole("textbox", { name: "输入消息", exact: true });
    await input.fill("今天先看哪里？");
    await input.press("Enter");
    await expect(clear).toHaveAttribute("title", /待处理/);
    await expect(reply).toBeVisible({ timeout: 15000 });
    await expect(clear).toBeEnabled();
    await expect(clear.getByText("清理")).toBeVisible();
    await screenshot(app, "studio", "bot-home-clear", page);
    await clear.click();
    await expect(confirm).toContainText("原主聊天");
    await screenshot(app, "studio", "bot-home-clear-confirm", page);
    await confirm.getByRole("button", { name: "取消" }).click();
    expect((await current()).homeSessionId).toBe(home.id);
    expect(await chats()).toHaveLength(1);
    await clear.click();
    await confirm.getByRole("button", { name: "清理", exact: true }).click();
    await expect(page.getByTestId("bot-chat-empty")).toBeVisible();
    await expect(clear).toBeDisabled();
    await expect(clear).toHaveAttribute("title", /已经是空的/);
    await expect(reply).toHaveCount(0);
    const fresh = await current();
    expect(fresh.homeSessionId).not.toBe(home.id);
    expect(fresh.memory).toBe(bot.memory);
    const history = await chats();
    expect(history).toHaveLength(2);
    expect(history.find(chat => chat.id === fresh.homeSessionId)).toMatchObject({
      taskId: home.taskId, profileId: home.profileId, options: { permission: home.options.permission },
    });
    await expect(list.getByRole("button", { name: /^主聊天/ })).toHaveAttribute("aria-current", "true");
    await screenshot(app, "studio", "bot-home-cleared", page);
    await list.getByRole("button", { name: /^原主聊天/ }).click();
    await expect(reply).toBeVisible();
    await expect(header).toContainText("原主聊天");
    await expect(clear).toHaveCount(0);
    await list.getByRole("button", { name: /^主聊天/ }).click();
    await studio.api("PUT", "/api/settings", { confirmBotHomeReset: false });
    await studio.api("POST", "/api/sessions/" + fresh.homeSessionId + "/messages", { text: "再聊一次" });
    await expect(reply).toBeVisible({ timeout: 15000 });
    await clear.click();
    await expect(page.getByTestId("bot-chat-empty")).toBeVisible();
    await expect(confirm).toHaveCount(0);
    expect(await chats()).toHaveLength(3);
  } finally { await studio.close(); }
});

test("opens the main conversation and keeps Bot tools in the right panel", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    const bot = await studio.api<StudioBot>("POST", "/api/bots", {
      name: "审核员", purpose: "负责审核项目改动", memory: "先核对回归结果", profileId: "codex-mock", workspaceId: null, enabled: true,
    });
    const chats = () => studio.api<Session[]>("GET", `/api/bots/${bot.id}/chats`);
    const bots = () => studio.api<StudioBot[]>("GET", "/api/bots");
    const row = page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true });
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await row.click();
    const panel = page.getByRole("complementary", { name: `${bot.name} 的 Bot 侧栏` });
    const tabs = panel.getByRole("navigation", { name: "Bot 页面" });
    await expect(row).toHaveAttribute("aria-current", "true");
    // 机器人卡片一点下去就是选中态，主聊天要等 Host 建好；以前等的是「主聊天」行的选中态，那一行 2026-11-30 去掉了
    await expect.poll(async () => (await chats()).length).toBe(1);
    const [home] = await chats();
    expect(home?.id).toBe((await bots())[0]?.homeSessionId);
    await expect(page.getByTestId("thread-head").locator(".bot-chat-identity")).toHaveText(bot.name);
    await expect(page.getByTestId("bot-chat-model")).toBeVisible();
    await expect(page.getByRole("textbox", { name: "输入消息" })).toBeVisible();
    const options = page.getByTestId("session-options");
    await expect(options.getByRole("button", { name: "添加", exact: true })).toBeVisible();
    await expect(options.getByTestId("switch-model")).toHaveCount(0);
    await expect(options.getByTestId("switch-permission")).toHaveCount(0);
    await expect(options.getByRole("button", { name: "更多选项" })).toHaveCount(0);
    await options.getByRole("button", { name: "添加", exact: true }).click();
    await expect(page.getByRole("menuitem", { name: /文件和文件夹/ })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Alt+m");
    await page.keyboard.press("Alt+p");
    await expect(page.getByTestId("options-tray")).toHaveCount(0);
    await expect(page.getByText("开始与 审核员 聊天")).toBeVisible();
    await expect(panel.getByTestId("bot-tab-chats")).toHaveAttribute("aria-current","page");
    await expect(tabs.locator("[data-testid^=bot-tab-]")).toHaveText(["聊天","工作","档案"]);
    await expect(panel.getByRole("button", { name: /自动化/ })).toHaveCount(0);
    await screenshot(app, "studio", "bot-workspace-home-dark", page);
    await panel.getByTestId("bot-tab-memory").click();
    await expect(panel.getByRole("button", { name: /自动化/ })).toContainText("巡视未开启");
    await expect(panel.getByRole("button", { name: /自动化/ })).toContainText("记忆整理 每天 03:00");
    await panel.getByTestId("bot-tab-home").click();

    await expect(page.getByRole("button", { name: "让审核员带队" })).toHaveCount(0);
    await row.click({ button: "right" });
    const leadMenu = page.getByRole("menu", { name: "Bot 操作" });
    await screenshot(app, "studio", "bot-lead-topics-menu", page);
    await leadMenu.getByRole("menuitem", { name: "带队专题…", exact: true }).click();
    const leadTopics = page.getByRole("dialog", { name: "审核员 · 带队专题" });
    await expect(leadTopics.getByText("还没有负责的专题。")).toBeVisible();
    await expect(leadTopics.getByRole("button", { name: "让审核员带队" })).toHaveCount(0);
    await screenshot(app, "studio", "bot-lead-topics-dialog", page);
    await leadTopics.getByRole("button", { name: "关闭", exact: true }).click();
    await expect(row).toBeFocused();

    await panel.getByRole("button", { name: "Bot 更多操作" }).click();
    const menu = page.getByRole("menu", { name: "Bot 更多操作" });
    await screenshot(app, "studio", "bot-workspace-menu-dark", page);
    await menu.getByRole("menuitem", { name: "暂停机器人" }).click();
    await expect(row).toContainText("已暂停");
    await panel.getByRole("button", { name: "Bot 更多操作" }).click();
    await menu.getByRole("menuitem", { name: "继续机器人" }).click();
    await expect(row).not.toContainText("已暂停");

    await panel.getByRole("button", { name: "机器人设置", exact: true }).click();
    const station = page.getByTestId("bot-action");
    await expect(station.getByRole("button", { name: "工作范围与自主工作", exact: true })).toBeVisible();
    await expect(station.getByRole("button", { name: "权限", exact: true })).toHaveCount(0);
    await screenshot(app, "studio", "bot-workspace-settings-dark", page);
    await station.getByRole("combobox", { name: "多久算长期未活动" }).selectOption("7");
    await expect.poll(async () => (await bots())[0]?.preferences?.inactiveDays).toBe(7);

    await expect(station.getByRole("button", { name: "连接器" })).toBeVisible();
    await station.getByRole("button", { name: "档案", exact: true }).click();
    await station.getByRole("button", { name: "资料目录", exact: true }).click();
    const files = station.getByRole("region", { name: "Bot 文件" });
    await files.getByRole("button", { name: "SOUL.md", exact: true }).click();
    await expect(files.getByRole("region", { name: "文件预览" })).toContainText(bot.purpose);
    await files.getByRole("button", { name: "关闭预览" }).click();
    await screenshot(app, "studio", "bot-workspace-files-dark", page);
    const fileSearch = files.getByRole("searchbox", { name: "搜索文件名或内容" });
    await fileSearch.fill("soul.md");
    await expect(files.getByRole("button", { name: "MEMORY.md", exact: true })).toHaveCount(0);
    await fileSearch.fill("先核对回归结果");
    await expect(files.getByRole("button", { name: "MEMORY.md", exact: true })).toBeVisible();
    await expect(files.getByRole("button", { name: "SOUL.md", exact: true })).toHaveCount(0);

    await page.keyboard.press("Escape");
    await tabs.getByRole("button", { name: "聊天", exact: true }).click();
    const chatList = panel.getByRole("region", { name: "Bot 聊天列表" });
    await expect(chatList.getByRole("button", { name: /^主聊天/ })).toHaveAttribute("aria-current", "true");
    await chatList.getByRole("button", { name: "新建临时聊天" }).click();
    await expect(page.getByText("开始与 审核员 聊天")).toBeVisible();
    expect(await chats()).toHaveLength(1);
    await screenshot(app, "studio", "bot-workspace-new-chat-dark", page);
    await chatList.getByRole("button", { name: /^主聊天/ }).click();
    await expect(chatList.getByRole("button", { name: /^主聊天/ })).toHaveAttribute("aria-current", "true");
    expect(await chats()).toHaveLength(1);
    await chatList.getByRole("button", { name: "新建临时聊天" }).click();
    await page.getByRole("textbox", { name: "聊天消息" }).fill("检查项目的回归用例");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect.poll(async () => (await chats()).length).toBe(2);
    const conversation = (await chats()).find((session) => session.id !== home?.id)!;
    await expect.poll(async () => (await studio.api<SessionItem[]>("GET", `/api/sessions/${conversation.id}/items`))
      .some((item) => item.type === "user" && item.text.includes("检查项目的回归用例"))).toBe(true);
    expect((await bots())[0]?.homeSessionId).toBe(home?.id);
    const conversationPane = page.locator(".bot-workspace-conversation");
    await expect(conversationPane.getByText("MOCK: 检查项目的回归用例", { exact: true })).toBeVisible();
    const chatRow = chatList.getByRole("button", { name: /^检查项目的回归用例/ });
    await expect(chatList.getByRole("button", {name:"归档聊天 · 检查项目的回归用例",exact:true})).toHaveCount(1);
    await expect(chatRow).toHaveAttribute("aria-current", "true");
    const search = chatList.getByRole("searchbox", { name: "搜索聊天" });
    await expect(chatList.getByText("MOCK: 检查项目的回归用例", { exact: true })).toHaveCount(0);
    await search.fill("MOCK: 检查项目的回归用例");
    await expect(chatRow).toBeVisible();
    await expect(chatList.getByRole("button", { name: /^主聊天/ })).toHaveCount(0);
    await search.clear();
    const head = page.getByTestId("thread-head");
    const composer = page.getByRole("textbox", { name: "输入消息" });
    await expect(head.locator(".bot-chat-identity")).toHaveText(bot.name);
    await expect(head.getByTestId("bot-chat-model")).toBeVisible();
    await expect(head.locator(".bot-avatar")).toBeVisible();
    await expect(head.locator(".bot-chat-identity").getByRole("button")).toHaveCount(1);
    await expect(head.locator(".bot-chat-identity").getByRole("button")).toHaveAccessibleName(`打开${bot.name}的机器人工位`);
    await expect(head.locator(".thread-island-right").getByTestId("responsibility-open")).toBeVisible();
    await expect(options.getByTestId("switch-model")).toHaveCount(0);
    await expect(options.getByRole("button", { name: "更多选项" })).toHaveCount(0);
    await expect(page.getByTestId("sessions-expand")).toHaveCount(0);
    await screenshot(app, "studio", "bot-workspace-chats-dark", page);

    await composer.fill("只保存在普通聊天里的草稿");
    await chatList.getByRole("button", { name: /^主聊天/ }).click();
    await expect(head.locator(".bot-chat-identity")).toHaveText(bot.name);
    await expect(head.getByTestId("bot-chat-model")).toBeVisible();
    await expect(composer).toHaveText("");
    await expect(conversationPane.getByText("检查项目的回归用例", { exact: true })).toHaveCount(0);
    await chatRow.click();
    await expect(composer).toHaveText("只保存在普通聊天里的草稿");
    await composer.fill("只发送到普通聊天的追问");
    await composer.press("Enter");
    await expect(conversationPane.getByText("MOCK: 只发送到普通聊天的追问", { exact: true })).toBeVisible();
    expect((await studio.api<SessionItem[]>("GET", `/api/sessions/${home!.id}/items`))
      .some((item) => item.type === "user" && item.text.includes("普通聊天的追问"))).toBe(false);

    await panel.getByRole("button", { name: "收起 Bot 侧栏" }).click();
    await expect(panel).toHaveCount(0);
    await page.getByRole("button", { name: "展开 Bot 侧栏" }).click();
    await expect(tabs.getByRole("button", { name: "聊天", exact: true })).toHaveAttribute("aria-current", "page");
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await tabs.getByRole("button", { name: "工作", exact: true }).click();
    await screenshot(app, "studio", "bot-workspace-home-light", page);
    await page.setViewportSize({ width: 960, height: 740 });
    await panel.getByTestId("bot-tab-memory").click();
    await panel.getByText("资料文件", { exact: true }).click();
    await expect(panel.getByRole("button", { name: "SOUL.md", exact: true })).toBeVisible();
    await screenshot(app, "studio", "bot-workspace-files-narrow", page);
  } finally {
    await studio.close();
  }
});

test("opens a sidebar Plane job when the running Host lacks the job detail route", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "处理大师", purpose: "跟进团队工单", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
    const home = await studio.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    const job: PlaneBotJob = {
      jobId: "job-25", botId: bot.id, workspaceId: home.workspaceId, itemId: "item-25", botTaskId: home.taskId,
      botSessionId: home.id, taskId: null, item: { number: "TALUO-25", title: "第三张初始移动过来的位置还是不对" }, state: "executing", manualIntake: true,
    };
    await page.route("**/api/team-board/bot-attention", (route) => route.fulfill({
      json: [{ id: job.jobId, botName: bot.name, botTaskId: home.taskId, botSessionId: home.id, item: job.item, state: job.state, taskId: null }],
    }));
    const jobsPath = `/api/team-board/bots/${bot.id}/jobs`;
    const detailPath = `${jobsPath}/${job.jobId}`;
    await page.route(`**${detailPath}`, (route) => route.fulfill({
      status: 404, json: { error: { code: "not_found", message: `no route for GET ${detailPath}` } },
    }));
    await page.route(`**${jobsPath}?unfinished=1`, (route) => route.fulfill({
      json: [{ ...job, jobId: "other-job", item: { number: "TALUO-26", title: "另一张工单" } }, job],
    }));
    await page.reload();
    await page.getByRole("button", { name: /处理大师 · 1 张工单/ }).click();
    await page.getByRole("group", { name: "处理大师 的工单" }).getByRole("button", { name: /TALUO-25/ }).click();
    const dialog = page.getByRole("dialog", { name: "Bot 工单" });
    await expect(dialog.getByRole("heading", { level: 2 })).toHaveText("处理大师");
    await expect(dialog.getByText("TALUO-25", { exact: true })).toBeVisible();
    await expect(dialog.getByText(job.item.title, { exact: true })).toBeVisible();
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await screenshot(app, "studio", "plane-bot-sidebar-older-host", page);
  } finally {
    await studio.close();
  }
});

test("shows one Plane job above the Bot composer and prioritizes actionable jobs in a list", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "处理大师", purpose: "跟进团队工单", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true, avatar: "mascot:B1" });
    const home = await studio.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    const job = (number: string, title: string, state: PlaneBotJob["state"]): PlaneBotJob => ({
      jobId: number, botId: bot.id, workspaceId: home.workspaceId, itemId: number, botTaskId: home.taskId,
      botSessionId: home.id, taskId: null, item: { number, title }, state,
    });
    const executing = job("TALUO-13", "补齐 Plane Bot 接单说明", "executing");
    executing.activity = { startedAt: new Date(Date.now() - 4_200_000).toISOString(), consecutiveFailures: 3,
      workers: [{ taskId: "worker-review", stage: "reviewed", title: "核对验收结果", since: Date.now() - 600_000, calls: 82, compactions: 2 },
        { taskId: "worker-normal", stage: "observe", title: "检查工单详情", readOnly: true, since: Date.now() - 120_000, calls: 12, compactions: 0 }] };
    const plan = job("TALUO-12", "对照 AMO Studio 与 Orca 的机器人协作流程并汇总需要继续验证的事项", "awaiting-approval");
    const review = job("TALUO-11", "验证 Bot 请求重试不会重复派发", "review");
    let jobs: PlaneBotJob[] = [{ ...executing, manualIntake: true }];
    await page.route(`**/api/team-board/bots/${bot.id}/jobs*`, (route) => route.fulfill({ json: route.request().url().includes("unfinished=1") ? jobs : [] }));
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await page.getByTestId("bots-nav").getByRole("button", { name: "处理大师", exact: true }).click();
    const bar = page.getByTestId("plane-bot-conversation");
    const toggle = bar.getByRole("button", { name: /^猩球工单/ });
    const rows = bar.getByTestId("plane-bot-conversation-job");
    const composerDock = page.locator(".composer-dock");
    const composer = composerDock.locator(".composer-card");
    const expectAboveComposer = async () => {
      await expect(composerDock.getByTestId("plane-bot-conversation")).toBeVisible();
      const ticketBox = await bar.boundingBox();
      const composerBox = await composer.boundingBox();
      expect(ticketBox).not.toBeNull();
      expect(composerBox).not.toBeNull();
      expect(ticketBox!.y + ticketBox!.height).toBeLessThan(composerBox!.y);
      expect(ticketBox!.x).toBeCloseTo(composerBox!.x);
      expect(ticketBox!.width).toBeCloseTo(composerBox!.width);
    };
    await expect(toggle).toHaveCount(0);
    await expect(rows).toHaveCount(1);
    await expect(rows.getByRole("status")).toHaveText("机器人正在处理");
    await expect(rows.getByText(executing.item.title, { exact: true })).toBeVisible();
    await expect(rows.getByText("猩球 · TALUO-13", { exact: true }).locator("svg")).toBeVisible();
    await expect(rows.locator(".plane-bot-conversation-question")).toHaveCount(0);
    await expect(rows.getByRole("button", { name: "查看工单" }).locator("svg")).toHaveCount(0);
    await expectAboveComposer();
    await screenshot(app, "studio", "plane-bot-single-bottom-dark", page);
    const openJob = rows.first().getByRole("button", { name: "查看工单" });
    await openJob.click();
    const dialog = page.getByRole("dialog", { name: "Bot 工单" });
    await expect(dialog.getByRole("heading", { level: 2 })).toHaveText(bot.name);
    await expect(dialog.getByText(executing.item.number, { exact: true })).toBeVisible();
    await expect(dialog.getByText(executing.item.title, { exact: true })).toBeVisible();
    const activity = dialog.getByRole("region", { name: "工单执行情况" });
    await expect(activity).toContainText("连续 3 次验收失败");
    await expect(activity.locator('[data-stage="reviewed"]')).toHaveText("核对验收结果已提请主控复核10 分钟内未观察到文件修改");
    await expect(activity.locator('[data-stage="observe"]')).toHaveText("检查工单详情执行中只读任务已用 2 分钟");
    const counts = activity.locator(".plane-activity-counts");
    await expect(counts.first()).toBeHidden();
    await screenshot(app, "studio", "plane-worker-progress", page);
    await activity.getByText("技术详情").click();
    await expect(counts.first()).toBeVisible();
    await expect(counts).toHaveText(["核对验收结果工具调用 82 次上下文压缩 2 次", "检查工单详情工具调用 12 次上下文压缩 0 次"]);
    await screenshot(app, "studio", "plane-worker-progress-expanded", page);
    await dialog.getByLabel("关闭", { exact: true }).click();
    await expect(openJob).toBeFocused();

    jobs = [{ ...review, manualIntake: true }];
    await page.reload();
    await page.getByTestId("bots-nav").getByRole("button", { name: "处理大师", exact: true }).click();
    await expect(rows.getByRole("status")).toHaveText("请到工程中验收");
    await expect(toggle).toHaveCount(0);
    await expect(rows).toHaveAttribute("data-attention", "true");
    await expect(rows.getByRole("button", { name: "验收交付" })).toBeVisible();
    await expectAboveComposer();
    await screenshot(app, "studio", "plane-bot-single-review-dark", page);
    await app.evaluate(({ BrowserWindow }, url) => { BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url)!.setSize(960, 740); }, page.url());
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await expectAboveComposer();
    await screenshot(app, "studio", "plane-bot-single-review-light-narrow", page);

    executing.activity = { startedAt: new Date(Date.now() - 480_000).toISOString(), consecutiveFailures: 0,
      workers: [{ taskId: "worker-review", stage: "switching", title: "切换执行上下文" }] };
    jobs = [executing, plan, review];
    await page.reload();
    await page.getByTestId("bots-nav").getByRole("button", { name: "处理大师", exact: true }).click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(toggle).toContainText("2 项待处理");
    await expect(rows.getByRole("status")).toHaveText(["计划待确认", "等待人工验收", "Bot 已进入独立工作树"]);
    await expect(rows.first().getByRole("button", { name: "查看计划" })).toBeInViewport();
    await expect(rows.nth(1).getByRole("button", { name: "验收交付" })).toBeInViewport();
    await expect(rows.nth(2).getByRole("button", { name: "查看工单" })).toBeInViewport();
    await screenshot(app, "studio", "plane-bot-jobs-narrow", page);
    await rows.nth(2).getByRole("button", { name: "查看工单" }).click();
    await expect(activity).toHaveText("执行情况开工 8 分钟切换执行上下文交接中");
    await expect(activity.getByText("技术详情")).toHaveCount(0);
    await expect(activity.locator(".plane-activity-counts")).toHaveCount(0);
    await screenshot(app, "studio", "plane-worker-handoff-narrow", page);
    await dialog.getByLabel("关闭", { exact: true }).click();
    await toggle.click();
    await expect(rows.first()).toBeHidden();
    await expect(toggle).toContainText("2 项待处理");

    const question = "TALUO-25 的镜头修复已得到坐标对照，但独立 Unity 工程被基准已有的 Sirenix 编译错误挡住。你希望扩展本单范围，先补齐编辑器编译前置再完成 PlayMode，还是先审阅镜头修复与坐标证据，待编译前置就绪后补测？";
    jobs = [{ ...executing, item: { number: "TALUO-25", title: "第三张初始移动过来的位置还是不对" }, state: "awaiting-user", decisions: [{
      id: "decision-25", sessionId: home.id, taskId: home.taskId, question, options: [], state: "open", answer: null, createdAt: home.updatedAt, answeredAt: null,
    }] }];
    await page.reload();
    await page.getByTestId("bots-nav").getByRole("button", { name: "处理大师", exact: true }).click();
    const reply = rows.getByRole("button", { name: "答复 Bot" });
    const preview = rows.getByText(question, { exact: true });
    await expect(rows.getByRole("status")).toHaveText("需要你答复或授权");
    await expect(rows.getByText("第三张初始移动过来的位置还是不对", { exact: true })).toBeVisible();
    await expect(rows.getByText("猩球 · TALUO-25", { exact: true }).locator("svg")).toBeVisible();
    await expect(reply.locator("svg")).toBeVisible();
    // Reload restores the previous conversation before its updated job list arrives.
    await expect(reply).toBeVisible();
    await expectAboveComposer();
    for (const width of [960, 1440]) {
      await app.evaluate(({ BrowserWindow }, { url, width }) => { BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url)!.setSize(width, 740); }, { url: page.url(), width });
      await expect(reply).toBeInViewport();
      await expect.poll(() => preview.evaluate((element) => {
        const box = element.getBoundingClientRect();
        const row = element.closest("li")!.getBoundingClientRect();
        const actions = element.closest("li")!.querySelector(".plane-bot-conversation-actions")!.getBoundingClientRect();
        return box.top >= actions.bottom && box.left >= row.left && box.right <= row.right && box.right >= actions.right - 1 && element.scrollWidth <= element.clientWidth;
      })).toBe(true);
      await screenshot(app, "studio", `plane-bot-question-${width}`, page);
    }
    await reply.click();
    await expect(dialog.getByTestId("decision-card").getByText(question, { exact: true })).toBeVisible();
    await dialog.getByLabel("关闭", { exact: true }).click();
    await expect(reply).toBeFocused();

    const followUp = "工单 #256 已只读确认 Unity 6000.3.6f1。Studio 的常规交付要求启动 Unity，报告入口又拒绝了四项均已核实的交付。能否在本机将本单调整为允许纯只读报告交付？";
    const ticket = job("#256", "【测试】检查项目 Unity 版本", "awaiting-user");
    ticket.decisions = [{ id: "decision-256", sessionId: home.id, taskId: home.taskId, question: followUp, options: [], state: "open", answer: null, createdAt: home.updatedAt, answeredAt: null }];
    jobs = [ticket];
    await app.evaluate(({ BrowserWindow }, url) => { BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url)!.setSize(1920, 820); }, page.url());
    await page.evaluate(() => localStorage.setItem("amo.skin.active", "carbon-cyan"));
    await page.reload();
    await page.getByTestId("bots-nav").getByRole("button", { name: "处理大师", exact: true }).click();
    await expect(rows.getByText(ticket.item.title, { exact: true })).toBeVisible();
    await expect(rows.getByText("猩球 · #256", { exact: true }).locator("svg")).toBeVisible();
    await expect(reply.locator("svg")).toBeVisible();
    await expect(rows.getByRole("status")).toHaveText("需要你答复或授权");
    await expect(rows.getByText(followUp, { exact: true })).toBeVisible();
    await expect(preview).toHaveCount(0);
    await expectAboveComposer();
    await screenshot(app, "studio", "plane-bot-question-wide", page);
    await reply.click();
    await expect(dialog.getByTestId("decision-card").getByText(followUp, { exact: true })).toBeVisible();
    const answer = dialog.getByRole("button", { name: "回答", exact: true });
    await expect(answer).toBeDisabled();
    await screenshot(app, "studio", "plane-bot-question-open", page);
    await dialog.getByRole("textbox", { name: "决定" }).fill("请保留只读检查记录。");
    await expect(answer).toBeEnabled();
    await screenshot(app, "studio", "plane-bot-question-draft", page);
    await dialog.getByLabel("关闭", { exact: true }).click();
    await expect(reply).toBeFocused();
    await reply.click();
    await expect(dialog.getByTestId("decision-card").getByText(followUp, { exact: true })).toBeVisible();
  } finally {
    await studio.close();
  }
});

test("answers a manual work order with evidence and preset choices in Bot chat", async () => {
  const studio = await launchStudio();
  try {
    const { app, page } = studio;
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "工程助手", purpose: "跟进工单", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true, avatar: "mascot:B1" });
    const home = await studio.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    const question = "工单 #256 已只读确认 Unity 6000.3.6f1。Studio 的常规交付要求启动 Unity，报告入口又拒绝了四项均已核实的交付。能否在本机将本单调整为允许纯只读报告交付？";
    const options = ["调整为纯只读报告交付后重试", "保留当前限制，等待 Studio 支持只读交付"];
    const detail = "项目版本文件与编辑器版本一致。本次只读取了版本信息，没有启动编辑器。";
    const job: PlaneBotJob = {
      jobId: "job-256", botId: bot.id, workspaceId: home.workspaceId, itemId: "item-256", botTaskId: home.taskId,
      botSessionId: planeTicketChatId("job-256"), taskId: null, item: { number: "#256", title: "【测试】检查项目 Unity 版本" }, state: "awaiting-user",
      mode: "managed", planHash: "plan-256", baseCommit: "a".repeat(40), manualIntake: true, rootTaskId: "root-256", topicId: "topic-256",
      checkoutMode: "full", startBranch: "Project/DarkEvil", deliveryTarget: { branch: "Project/DarkEvil", mode: "auto" },
      decisions: [{ id: "choice-256", sessionId: home.id, taskId: home.taskId, question, options, detail, state: "open", answer: null, createdAt: home.updatedAt, answeredAt: null }],
    };
    const answers: string[] = [];
    await page.route(`**/api/team-board/bots/${bot.id}/jobs*`, route => route.fulfill({ json: route.request().url().includes("unfinished=1") ? [job] : [] }));
    await page.route("**/api/responsibility/order/job-256/badge*", route => route.fulfill({ json: { members: ["root-256"], pending: 1, requestKind: "decision", issues: 0 } }));
    await page.route("**/api/decisions/choice-256/answer", route => {
      answers.push(route.request().postDataJSON().answer);
      return route.fulfill({ json: { ok: true } });
    });
    await page.evaluate(() => localStorage.setItem("amo.skin.active", "carbon-cyan"));
    await page.reload();
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    const reply = page.getByTestId("plane-bot-conversation").getByRole("button", { name: "答复 Bot" });
    await reply.click();
    const dialog = page.getByRole("dialog", { name: "Bot 工单" });
    await expect(dialog.getByRole("status")).toHaveText("需要你答复或授权");
    await expect(dialog.getByText(question, { exact: true })).toBeVisible();
    await expect(dialog.getByTestId("responsibility-open")).toContainText("1 待决策");
    await expect(dialog.getByRole("button", { name: "打开工单聊天" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "查看执行画布" })).toBeVisible();
    await expect(dialog.getByRole("group", { name: "选项" }).getByRole("button")).toHaveText(options.map((option, i) => (i + 1) + option));
    await expect(dialog.locator(".plane-bot-meta-value")).toHaveText(["独立工作树 · 完整检出", "origin/Project/DarkEvil", "已锁定 · 自动核验"]);
    await expect(dialog.locator(".decision-option svg")).toHaveCount(2);
    await expect(dialog.getByText("点击选项直接发送")).toBeVisible();
    await expect(dialog.getByRole("textbox", { name: "决定" })).toHaveAttribute("placeholder", "或输入其他答复");
    await screenshot(app, "studio", "work-order-choice", page);
    await dialog.getByText("背景与证据").click();
    await expect(dialog.getByText(detail)).toBeVisible();
    await screenshot(app, "studio", "work-order-evidence", page);
    await dialog.getByText("背景与证据").click();
    await dialog.getByRole("button", { name: options[1] }).hover();
    await screenshot(app, "studio", "work-order-hover", page);
    await dialog.getByRole("button", { name: options[1] }).click();
    await expect.poll(() => answers).toEqual([options[1]]);
    await dialog.getByLabel("关闭", { exact: true }).click();
    await expect(reply).toBeFocused();
    await reply.click();
    const draft = "请先提供版本检查记录。";
    await dialog.getByRole("textbox", { name: "决定" }).fill(draft);
    await screenshot(app, "studio", "work-order-typed", page);
    await dialog.getByRole("button", { name: "回答", exact: true }).click();
    await expect.poll(() => answers).toEqual([options[1], draft]);
    await dialog.getByLabel("关闭", { exact: true }).click();
    job.item = { number: "#257", title: "核对资源清单" };
    job.useWorktree = false;
    job.startBranch = "release/long-branch-for-review-and-asset-checks";
    job.deliveryTarget = { branch: job.startBranch, mode: "manual" };
    const alternate = "需要将哪些资源列入复核范围？";
    const choices = ["仅列出本次修改的资源", "同时列出依赖这些资源的场景，并标注缺失的引用", "暂时跳过"];
    job.decisions = [{ ...job.decisions![0]!, question: alternate, options: choices, detail: undefined }];
    await page.evaluate(() => localStorage.setItem("amo.skin.active", "default-light"));
    await page.reload();
    await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
    await reply.click();
    await expect(dialog.getByText("#257", { exact: true })).toBeVisible();
    await expect(dialog.getByText(job.item.title)).toBeVisible();
    await expect(dialog.getByText(alternate)).toBeVisible();
    await expect(dialog.getByText(question)).toHaveCount(0);
    await expect(dialog.getByTestId("decision-detail")).toHaveCount(0);
    await expect(dialog.locator(".plane-bot-meta-value")).toHaveText(["项目原目录", `origin/${job.startBranch}`, "已锁定 · 人工验收"]);
    await expect(dialog.locator(".decision-option svg")).toHaveCount(3);
    await expect(dialog.getByRole("group", { name: "选项" }).getByRole("button")).toHaveText(choices.map((option, i) => (i + 1) + option));
    await expect(dialog.getByRole("textbox", { name: "决定" })).toHaveValue("");
    const bounds = (await dialog.boundingBox())!;
    await page.mouse.move(bounds.x + bounds.width - 5, bounds.y + bounds.height - 5);
    await page.mouse.down();
    await page.mouse.move(bounds.x + 395, bounds.y + 670, { steps: 12 });
    await page.mouse.up();
    await expect.poll(async () => (await dialog.boundingBox())!.width).toBeLessThan(420);
    expect(await dialog.locator(".plane-bot-review-body").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await screenshot(app, "studio", "work-order-light-narrow", page);
    await dialog.getByRole("button", { name: choices[0] }).focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => answers).toEqual([options[1], draft, choices[0]]);
  } finally {
    await studio.close();
  }
});

test("offers a next step when a manually accepted Plane job has a changed baseline", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "公司 Codex", purpose: "跟进团队工单", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
    const home = await studio.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    const baseCommit = "fe7a366ee57d568ca269258316bee6c4f77bbb57";
    const head = "06306d5491000000000000000000000000000000";
    const running: PlaneBotJob = {
      jobId: "job-changed-base", botId: bot.id, workspaceId: home.workspaceId, itemId: "item-27", botTaskId: home.taskId, botSessionId: home.id,
      item: { number: "TALUO-27", title: "第三张初始移动过来的位置还是不对" }, mode: "managed", taskId: null, rootTaskId: "root-27", topicId: "topic-27",
      state: "executing", manualIntake: true, useWorktree: false, baseCommit, planHash: "original-plan", baseDrift: { head, reason: "项目 Git 基准已变化。" },
    };
    let job = running;
    const jobsPath = `/api/team-board/bots/${bot.id}/jobs`;
    const detailPath = `${jobsPath}/${running.jobId}`;
    await page.route("**/api/team-board/bot-attention", (route) => route.fulfill({ json: [{ ...job, id: job.jobId, botName: bot.name }] }));
    await page.route(`**${detailPath}`, (route) => route.fulfill({ status: 404, json: { error: { code: "not_found", message: `no route for GET ${detailPath}` } } }));
    await page.route(`**${jobsPath}?unfinished=1`, (route) => route.fulfill({ json: [job] }));
    await page.route(`**${detailPath}/replan`, async (route) => {
      expect(route.request().postDataJSON()).toEqual({ planHash: "original-plan" });
      job = { ...running, state: "awaiting-approval", baseCommit: head, planHash: "revised-plan", baseDrift: undefined, plan: "在项目原目录复核已提交的镜头修复。",
        reapproval: { baseCommit, planHash: "original-plan", plan: "修复镜头过渡。", workspaceId: home.workspaceId, projectPath: "E:/Fixture/Project", remainingTasks: 0 } };
      await route.fulfill({ json: job });
    });
    await page.route(`**${detailPath}/decision`, async (route) => {
      expect(route.request().postDataJSON()).toMatchObject({ approve: true, planHash: "revised-plan", execution: { baseCommit: head, topic: { topicId: "topic-27" } } });
      job = { ...running, baseCommit: head, planHash: "revised-plan", baseDrift: undefined };
      await route.fulfill({ json: job });
    });
    await page.reload();
    await page.getByRole("button", { name: /公司 Codex · 1 张工单/ }).click();
    const ticket = page.getByRole("group", { name: "公司 Codex 的工单" }).getByRole("button", { name: /TALUO-27/ });
    await expect(ticket).toContainText("基准变化待处理");
    await ticket.click();
    const dialog = page.getByRole("dialog", { name: "Bot 工单" });
    await expect(dialog.getByText("项目基准已变化，需要重新分析", { exact: true })).toBeVisible();
    const replan = dialog.getByRole("button", { name: "按当前提交重新分析" });
    await expect(replan).toBeEnabled();
    await screenshot(app, "studio", "plane-bot-baseline-recovery", page);
    await replan.click();
    await expect(dialog.getByText("在项目原目录复核已提交的镜头修复。", { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "批准新版" }).click();
    await expect(dialog.getByText("机器人正在处理", { exact: true })).toBeVisible();
  } finally {
    await studio.close();
  }
});

test("shows team activity and opens long Markdown purpose and archived jobs only inside the station", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
    const longPurpose = [
      "# 接单小能手",
      "你是 AMO Studio 的「接单小能手」。你负责从接单跟到交付：读懂工单、安排合适的模型执行、处理卡点、验收成果。",
      "## 1. 按任务难度选模型和思考强度",
      "| 任务类型 | 默认安排 | 典型例子 |",
      "| --- | --- | --- |",
      "| 步骤明确、容易核对 | 轻量模型，低思考 | 汇总日志、跑指定测试 |",
      "| 需要跨模块推理 | 强模型，高思考 | 排查难复现故障、架构取舍 |",
    ].join("\n");
    const intake = await studio.api<StudioBot>("POST", "/api/bots", {
      name: "接单小能手", purpose: longPurpose, memory: "", profileId: "codex-mock", workspaceId: null, enabled: true,
    });
    const home = await studio.api<Session>("POST", `/api/bots/${intake.id}/home`, {});
    const jobs: PlaneBotJob[] = [
      {
        jobId: "job-active", botId: intake.id, workspaceId: home.workspaceId, itemId: "item-44", botTaskId: home.taskId, botSessionId: home.id,
        item: { number: "TALUO-44", title: "【AMO 全链路优化复测】装扮收藏三页签切换、货架解锁与重开复用" },
        state: "review", manualIntake: true, taskId: null,
      },
      ...Array.from({ length: 5 }, (_, index): PlaneBotJob => ({
        jobId: `job-arch-${index}`, botId: intake.id, workspaceId: home.workspaceId, itemId: `item-arch-${index}`, botTaskId: home.taskId, botSessionId: home.id,
        item: { number: `TALUO-${43 - index}`, title: `历史已归档复测工单 ${index + 1}` },
        state: "archived", manualIntake: true, taskId: null,
      })),
    ];
    await page.route("**/api/team-board/bot-attention", (route) => route.fulfill({
      json: [{ ...jobs[0]!, id: jobs[0]!.jobId, botName: intake.name }],
    }));
    await page.route(`**/api/team-board/bots/${intake.id}/jobs*`, (route) => route.fulfill({ json: jobs }));
    await page.reload();
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await openBotsWorkbench(page);
    const workbench = page.getByRole("region", { name: "机器人团队总览" });
    const member = workbench.getByRole("button", { name: intake.name, exact: true });
    await expect(member).toContainText("待验收");
    await expect(member).toContainText("1 张工单");
    const filter = workbench.getByLabel("按状态筛选");
    await filter.selectOption("待处理");
    await member.click();
    const station = page.getByTestId("team-station");
    await expect(station.getByText("TALUO-44")).toBeVisible();
    await station.getByRole("button", { name: "查看完整职责" }).click();
    const charterDoc = station.getByRole("region", { name: "完整职责说明" });
    await expect(charterDoc.locator("table")).toBeVisible();
    await expect(charterDoc.getByText("轻量模型，低思考")).toBeVisible();
    await screenshot(app, "studio", "bot-team-station-purpose", page);
    await station.getByRole("button", { name: "收起职责" }).click();
    await station.getByRole("button", { name: "查看全部" }).click();
    const planeJobs = station.getByRole("region", { name: "猩球工单" });
    await planeJobs.getByRole("button", { name: /未归档/ }).click();
    await expect(planeJobs.getByText(/TALUO-44/)).toBeVisible();
    await expect(planeJobs.getByText(/TALUO-43/)).toHaveCount(0);
    await planeJobs.getByRole("button", { name: /已归档工单（5 张）/ }).click();
    await expect(planeJobs.getByText(/TALUO-43/)).toBeVisible();
    await station.getByRole("button", { name: "聊天", exact: true }).click();
    await expect(filter).toHaveValue("待处理");
  } finally {
    await studio.close();
  }
});
