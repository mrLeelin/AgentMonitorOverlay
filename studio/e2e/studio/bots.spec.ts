import { expect, test, type Locator, type Page } from "@playwright/test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultScript, MOCK_MODEL_CATALOG } from "@amo-studio/testkit";
import { DEFAULT_BOT_PREFERENCES, type BotGroup, type BotGroupPost, type BotLeadOperationReceipt, type BotLesson, type BotRequest, type DecisionRequest, type DutyState, type Session, type SessionItem, type StateSnapshot, type StudioBot, type Task, type Topic } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";
import { firstSession, project, resultIn, submitMessage } from "../support/bot-lead-local.js";

let studio: Studio | undefined;
async function pickMockModel(form: Locator) {
  await form.getByRole("button", { name: /^选择模型/ }).click();
  const drawer = form.getByTestId("model-drawer");
  await drawer.getByRole("tab", { name: "Mock 模型" }).click();
  await drawer.getByRole("group", { name: "Mock 模型", exact: true }).getByRole("button", { name: "Mock Model", exact: true }).click();
}
test.afterEach(async () => { await studio?.close(); studio = undefined; });

async function openBotsWorkbench(page: Page) {
  await page.getByRole("button", { name: "Bot 选项", exact: true }).click();
  await page.getByRole("menuitem", { name: "机器人团队总览" }).click();
}

test("collapsed rail avatars open the corresponding main chat below the merged toolbar", async () => {
  studio = await launchStudio();
  const { page, app, api } = studio;
  for (const [name, avatar] of [["小企鹅", "mascot:A1"], ["小助手", "mascot:B1"]]) {
    await api("POST", "/api/bots", { name, avatar, purpose: "侧栏测试", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
  }
  await page.getByTestId("nav-collapse").click();
  const rail = page.getByRole("group", { name: "机器人聊天" });
  await expect(rail.getByRole("button")).toHaveCount(2);
  await expect(page.locator(".topbar .view-tabs")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.getByRole("button", { name: "更多工具" }).click();
  await expect(page.getByTestId("topbar-marks")).toBeVisible();
  await expect(page.locator(".scope-nav.collapsed")).toHaveCSS("width", "48px");
  await screenshot(app, "studio", "merged-toolbar-rail", page);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("topbar-marks")).toBeHidden();
  const chat = page.getByTestId("thread-head").locator(".bot-chat-identity");
  for (const [name, mascot] of [["小助手", "B1"], ["小企鹅", "A1"], ["小助手", "B1"]] as const) {
    const row = rail.getByRole("button", { name, exact: true });
    await row.locator(".bot-avatar").click();
    await expect(row).toHaveAttribute("aria-current", "true");
    await expect(page.getByTestId("bot-workspace")).toBeVisible();
    await expect(chat).toHaveText(name);
    await expect(chat.locator("img")).toHaveAttribute("src", new RegExp(mascot + ".*\\.svg$"));
    await expect(page.locator(".bot-workspace-chat-row").filter({ hasText: /^主聊天/ })).toHaveAttribute("aria-current", "true");
    await expect(page.getByTestId("bot-action")).toHaveCount(0);
  }
});

test("collapsed rail opens Bot actions from avatars, Alt labels and drawer rows", async () => {
  studio = await launchStudio();
  const { page, app, api } = studio;
  for (const name of ["小企鹅", "小助手"]) {
    await api("POST", "/api/bots", { name, purpose: "侧栏测试", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
  }
  await page.getByTestId("nav-collapse").click();
  const rail = page.getByRole("group", { name: "机器人聊天" });
  const avatar = rail.getByRole("button", { name: "小助手" });
  const menu = page.getByRole("menu", { name: "Bot 操作" });
  await avatar.click({ button: "right" });
  await expect(menu.getByRole("menuitem", { name: "机器人设置…" })).toBeVisible();
  await expect(page.getByTestId("bot-workspace")).toBeHidden();
  await screenshot(app, "studio", "bots-rail-context", page);
  await page.keyboard.press("Escape");
  await expect(avatar).toBeFocused();

  await page.keyboard.down("Alt");
  await page.locator(".nav-rail-dock-pill.is-peek").filter({ hasText: "小助手" }).click({ button: "right" });
  await expect(page.locator(".nav-rail-dock-layer")).toBeHidden();
  await page.keyboard.up("Alt");
  await menu.getByRole("menuitem", { name: "重命名" }).click();
  const rename = page.getByRole("dialog", { name: "重命名 Bot" });
  await expect(rename.getByLabel("Bot 名称")).toHaveValue("小助手");
  await rename.getByLabel("Bot 名称").fill("小管家");
  await rename.getByRole("button", { name: "保存" }).click();
  const renamed = rail.getByRole("button", { name: "小管家" });
  await expect(renamed).toBeVisible();

  await page.evaluate(() => {
    const skin = { id: "test-drawer", base: "black", brand: "#5b7cfa", botStatus: { railName: "drawer" } };
    localStorage.setItem("amo.skin.custom", JSON.stringify([skin]));
    localStorage.setItem("amo.skin.active", skin.id);
    window.dispatchEvent(new StorageEvent("storage", { key: "amo.skin.active" }));
  });
  await expect(rail).toHaveAttribute("data-rail-name", "drawer");
  await renamed.hover();
  const drawer = page.getByRole("group", { name: "机器人快捷抽屉" });
  await drawer.locator(".nav-rail-drawer-row").filter({ hasText: "小管家" }).click({ button: "right" });
  await expect(drawer).toBeHidden();
  await menu.getByRole("menuitem", { name: "暂停 Bot" }).click();
  await expect(renamed).toHaveAttribute("data-paused", "true");
  await expect(rail.getByRole("button", { name: "小企鹅" })).not.toHaveAttribute("data-paused", "true");
});

test("Bot home shows the pending model handoff in the original conversation", async () => {
  const own = studio = await launchStudio();
  const bot = await own.api<StudioBot>("POST", "/api/bots", { name: "模型切换", purpose: "验证交接", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
  const home = await own.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
  await own.page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
  await expect(own.page.getByTestId("bot-workspace")).toBeVisible();
  const tabs = own.page.getByRole("navigation", { name: "Bot 页面" });
  await tabs.getByRole("button", { name: "聊天", exact: true }).click();
  const homeRow = own.page.getByRole("button", { name: /^主聊天/ });
  await expect(homeRow).toBeVisible();
  await homeRow.click();
  await own.api("PUT", `/api/bots/${bot.id}`, { changes: { profileId: "claude-mock", model: "mock-claude-b" } });
  const badge = own.page.getByTestId("pending-handoff-badge");
  await expect(badge).toBeVisible();
  await screenshot(own.app, "studio", "bot-home-model-handoff", own.page);
  await submitMessage(own, home.id, "继续");
  await expect(badge).toBeHidden();
});

test("Bot sidebar keeps a finished reply unread until its chat is opened", async () => {
  const own = studio = await launchStudio({ mockScript: () => ({ kind: "text", text: "这条回复已完成。", waitMs: 1800 }) });
  const bot = await own.api<StudioBot>("POST", "/api/bots", { name: "小企鹅", avatar: "mascot:A1", purpose: "验证聊天回复", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
  const nav = own.page.getByTestId("bots-nav");
  const row = nav.getByRole("button", { name: bot.name, exact: true });
  await expect(row).toHaveAccessibleDescription("空闲");
  const home = await own.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
  await row.click();
  await expect(own.page.getByTestId("bot-workspace")).toBeVisible();
  await expect(row).toHaveAccessibleDescription("空闲");
  await submitMessage(own, home.id, "请回复。");
  await expect(row).toHaveAccessibleDescription("工作中");
  await own.page.getByRole("button", { name: /全部任务/ }).click();
  await expect(row).toHaveAccessibleDescription("有新回复");
  await expect(own.page.locator("html")).toHaveAttribute("data-theme", "dark");
  await screenshot(own.app, "studio", "bots-unread-reply", own.page);
  const fold = nav.getByRole("button", { name: "Bots", exact: true });
  await fold.click();
  await expect(fold.getByTitle("有未读 Bot")).toBeVisible();
  await fold.click();
  await own.page.reload();
  await expect(row).toHaveAccessibleDescription("有新回复");
  await row.locator(".bot-avatar").click();
  await expect(own.page.getByTestId("msg-agent").getByText("这条回复已完成。", { exact: true })).toBeVisible();
  await expect(row).toHaveAccessibleDescription("空闲");
  await fold.click();
  await expect(fold.getByTitle("有未读 Bot")).toHaveCount(0);
});

test("Bot sidebar distinguishes active orders, human requests and submitted results", async () => {
  const own = studio = await launchStudio();
  const { page, app } = own;
  const workspace = await project(own, "bot-nav-status");
  const topic = await own.api<Topic>("POST", "/api/topics", { title: "机器人状态验证", workspaceIds: [workspace.id] });
  const create = (name: string, avatar: string, purpose: string) => own.api<StudioBot>("POST", "/api/bots", {
    name, avatar: `mascot:${avatar}`, purpose, memory: "", profileId: "codex-mock", workspaceId: workspace.id, enabled: true,
  });
  const crab = await create("小螃蟹", "J1", "协助整理界面问题");
  const penguin = await create("小企鹅", "A1", "正在核对界面问题清单");
  const turtle = await create("小海龟", "I1", "请确认这次只改侧栏，还是也改任务页");
  const octopus = await create("小章鱼", "G1", "已提交状态文案和配色");
  const nav = page.getByTestId("bots-nav");
  const row = (bot: StudioBot) => nav.getByRole("button", { name: bot.name, exact: true });
  const expectStatus = (bot: StudioBot, label: string) => expect(row(bot)).toHaveAccessibleDescription(label, { timeout: 25_000 });
  const appoint = (bot: StudioBot, key: string, firstMessage: string) => own.api<BotLeadOperationReceipt>("POST", "/api/bot-leads/appointments", {
    operationId: `bot-nav-${key}`, source: { kind: "manual" }, intent: "create", workspaceId: workspace.id,
    title: bot.purpose, topic: { topicId: topic.id }, botId: bot.id, firstMessage,
  });

  await expectStatus(crab, "空闲");
  await own.api("POST", `/api/bots/${crab.id}/home`, {});
  await row(crab).click();
  const working = await appoint(penguin, "work", "先等我补充清单，本轮暂不交付。");
  const waiting = await appoint(turtle, "help", '[[mcp: decision_request {"question":"只改侧栏吗？"}]]');
  const reviewed = await appoint(octopus, "review", '[[mcp: task_submit_result {"summary":"状态设计完成","verification":"已检查四种状态文案。","acceptanceChecks":[{"criterion":"状态设计","status":"verified","detail":"已检查四种状态文案。"}]}]]');
  const result = await resultIn(own, reviewed.taskId, "submitted", 25_000);
  await expectStatus(turtle, "需要你");
  await expectStatus(octopus, "待验收");
  await expectStatus(penguin, "等待中");
  await expectStatus(crab, "空闲");

  const resize = page.getByRole("separator", { name: "调整左栏宽度" });
  const setNavWidth = async (delta: number) => {
    const box = (await resize.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + delta, y);
    await page.mouse.up();
  };
  await setNavWidth(108);
  await expect(row(crab).locator("time")).toBeVisible();
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await screenshot(app, "studio", "bots-status-live-dark", page);
  await setNavWidth(-180);
  await expect(resize).toHaveAttribute("aria-valuenow", "180");
  await expect(row(crab).locator("time")).toBeHidden();
  expect(await nav.locator(".bot-nav-profile strong").evaluateAll((names) => names.every((name) => name.scrollWidth <= name.clientWidth))).toBe(true);
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
  await screenshot(app, "studio", "bots-status-live-light-compact", page);

  const workSession = await firstSession(own, working.taskId);
  await submitMessage(own, workSession.id, '[[mcp: decision_request {"question":"清单可以使用吗？"}]]');
  await expectStatus(penguin, "需要你");
  const alsoWaiting = await appoint(octopus, "help-and-review", '[[mcp: decision_request {"question":"另一个任务要继续吗？"}]]');
  await expectStatus(octopus, "需要你");
  const decisions = await own.api<DecisionRequest[]>("GET", "/api/decisions");
  const decision = decisions.find((item) => item.taskId === waiting.taskId)!;
  await own.api("POST", `/api/decisions/${decision.id}/answer`, { answer: "只改侧栏。" });
  await expectStatus(turtle, "等待中");
  const alsoDecision = decisions.find((item) => item.taskId === alsoWaiting.taskId)!;
  await own.api("POST", `/api/decisions/${alsoDecision.id}/answer`, { answer: "请继续。" });
  await expectStatus(octopus, "待验收");
  await own.api("POST", `/api/tasks/${reviewed.taskId}/workflow/user-review`, { resultId: result.id, accept: true, review: "四种状态均可辨认。" });
  await expectStatus(octopus, "等待中");
  await own.api("PATCH", `/api/bots/${crab.id}`, { enabled: false });
  await expectStatus(crab, "已暂停");
});

for (const profileId of ["claude-mock", "dsh-mock"]) {
  test(`Bot uses the selected ${profileId} model and delivers its answer`, async () => {
    studio = await launchStudio({ dsh: profileId === "dsh-mock" });
    const catalog = await studio.api<{ models: { id: string; efforts: string[] }[] }>("GET", `/api/profiles/${profileId}/choices`);
    const model = catalog.models.find((m) => m.efforts.length) ?? catalog.models[0]!;
    const effort = model.efforts.at(-1) ?? null;
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "模型验证", purpose: "检查文本", memory: "", profileId, model: model.id, effort, workspaceId: null, enabled: true });
    await studio.api("POST", `/api/bots/${bot.id}/requests`, { id: "verify-model", text: "请回复你好" });
    await expect.poll(async () => (await studio!.api<BotRequest[]>("GET", "/api/bot-requests"))[0]?.status, { timeout: 45_000 }).toBe("completed");
    const [chat] = await studio.api<Session[]>("GET", `/api/bots/${bot.id}/chats`);
    expect(chat).toMatchObject({ profileId, options: { model: model.id, ...(effort ? { effort } : {}), permission: profileId === "claude-mock" ? "plan" : "read-only" } });
    const changed = await studio.api<Session>("PATCH", `/api/sessions/${chat!.id}/options`, { permission: profileId === "claude-mock" ? "bypassPermissions" : "full-access" });
    expect(changed.options.permission).toBe(chat!.options.permission);
    expect((await studio.api<BotRequest[]>("GET", "/api/bot-requests"))[0]?.result).toBeTruthy();
    const permission = profileId === "claude-mock" ? "acceptEdits" : "workspace-write";
    await studio.api("PUT", `/api/bots/${bot.id}`, { ...bot, permission });
    await studio.api("POST", `/api/bots/${bot.id}/requests`, { id: "verify-permission", destination: "new", text: "介绍你的职责" });
    await expect.poll(async () => (await studio!.api<BotRequest[]>("GET", "/api/bot-requests")).find((r) => r.id === "verify-permission")?.status, { timeout: 45_000 }).toBe("completed");
    const chats = await studio.api<Session[]>("GET", `/api/bots/${bot.id}/chats`);
    expect(chats.find((s) => s.id === chat!.id)?.options.permission).toBe(chat!.options.permission);
    expect(chats.find((s) => s.id !== chat!.id)?.options.permission).toBe(permission);
    if (profileId === "dsh-mock") {
      const { page } = studio;
      await openBotsWorkbench(page);
      await page.getByRole("button", { name: "管理 Bots", exact: true }).click();
      const settings = page.getByTestId("studio-bots-settings");
      await settings.getByRole("group", { name: "Bot 列表" }).getByRole("button", { name: bot.name, exact: true }).click();
      await settings.getByRole("button", { name: "自动化", exact: true }).click();
      await expect(settings.getByText("切换到 Codex 或 Claude 渠道后可整理记忆。")).toBeVisible();
      await expect(settings.getByRole("button", { name: "运行一次", exact: true })).toHaveCount(0);
    }
  });
}

async function creationMenu(page: Page) {
  await page.getByRole("button", { name: "新建机器人", exact: true }).click();
  return page.getByRole("menu", { name: "新建机器人" });
}

test("reports every manual memory run even when there is still nothing new", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "记忆检查", purpose: "检查记忆整理。", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
  const itemId = `duty-bot-memory:${bot.id}`;
  // Disable the schedule so only clicks can add a run, regardless of the test's local time.
  await studio.api("PATCH", `/api/duty/items/${itemId}`, { enabled: false });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await openBotsWorkbench(page);
  await page.getByRole("button", { name: "管理 Bots", exact: true }).click();
  const settings = page.getByTestId("studio-bots-settings");
  await settings.getByRole("button", { name: bot.name, exact: true }).click();
  await settings.getByRole("button", { name: "自动化", exact: true }).click();
  const run = settings.getByRole("button", { name: "运行一次", exact: true });
  const summary = "没有新的直接聊天消息可整理。";
  const runs = async () => (await studio!.api<DutyState>("GET", "/api/duty")).runs.filter((entry) => entry.itemId === itemId && entry.endedAt);
  await run.click();
  await expect(settings.getByText(new RegExp(summary))).toBeVisible();
  expect(await runs()).toHaveLength(1);
  const receipt = page.getByRole("status").filter({ hasText: `记忆整理完成。${summary}` });
  await expect(receipt).toBeVisible();
  await receipt.getByRole("button", { name: "关闭提示" }).click();

  let releaseRun!: () => void;
  const heldRun = new Promise<void>((resolve) => { releaseRun = resolve; });
  await page.route("**/api/duty/items/*/run", async (route) => {
    await heldRun;
    await route.continue();
  }, { times: 1 });
  try {
    await run.click();
    await expect(settings.getByRole("button", { name: "运行中…", exact: true })).toBeDisabled();
  } finally {
    releaseRun();
  }
  await expect.poll(runs).toMatchObject([{ ok: true, skipped: true, summary }, { ok: true, skipped: true, summary }]);
  await expect(receipt).toBeVisible();
  await screenshot(app, "studio", "bots-memory-run-feedback", page);
  await expect(run).toBeEnabled();
});

test("automatically saves Bot settings across tabs, Bot switches and window sizes", async () => {
  const evidence = "每次看审查结果，我都先找影响范围，不然很难判断要不要处理。";
  const fact = "审查结论优先写影响范围。";
  studio = await launchStudio({ mockScript: (request) => request.lastUserText.startsWith('{"memory":')
    ? { kind: "text", text: JSON.stringify([{ source: 1, evidence, text: fact }]) }
    : defaultScript(request) });
  const { page, app } = studio;
  const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "审核员", purpose: "检查改动并报告需要处理的问题。", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
  await studio.api("POST", "/api/bots", { name: "审核员2", purpose: "复核改动。", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
  await openBotsWorkbench(page);
  await page.getByRole("button", { name: "管理 Bots", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  const settings = dialog.getByTestId("studio-bots-settings");
  const roster = settings.getByRole("group", { name: "Bot 列表" });
  const tabs = settings.getByRole("navigation", { name: "Bot 设置分区" });
  await roster.getByRole("button", { name: "审核员", exact: true }).click();
  await expect(settings.getByRole("button", { name: /工作范围与自主工作.*可见/ })).toBeVisible();
  await expect(settings.getByRole("button", { name: /^执行权限/ })).toHaveCount(0);
  await expect(roster.getByRole("button", { name: "审核员2", exact: true })).toBeInViewport();
  await screenshot(app, "studio", "bots-settings-layout-light", page);
  await settings.getByRole("button", { name: "长期记忆 MEMORY.md" }).click();
  const memory = settings.getByLabel("记忆", { exact: true });
  await memory.scrollIntoViewIfNeeded();
  const save = settings.getByRole("button", { name: "保存", exact: true });
  await expect(save).toHaveCount(0);
  let releaseSave!: () => void;
  let markSaveStarted!: () => void;
  const heldSave = new Promise<void>((resolve) => { releaseSave = resolve; });
  const saveStarted = new Promise<void>((resolve) => { markSaveStarted = resolve; });
  await page.route(`**/api/bots/${bot.id}`, async (route) => {
    markSaveStarted();
    await heldSave;
    await route.continue();
  }, { times: 1 });
  try {
    await memory.fill("初稿");
    await roster.getByRole("button", { name: "审核员2", exact: true }).click();
    await saveStarted;
    await roster.getByRole("button", { name: "审核员", exact: true }).click();
    await settings.getByRole("button", { name: "长期记忆 MEMORY.md" }).click();
    await expect(memory).toHaveValue("初稿");
    await memory.fill("先核对用户能感知的功能回归。");
  } finally {
    releaseSave();
  }
  await expect(memory).toHaveValue("先核对用户能感知的功能回归。");
  await expect(settings.getByRole("status")).toHaveText("已自动保存");
  expect((await studio.api<StudioBot[]>("GET", "/api/bots")).find(({ id }) => id === bot.id)?.memory).toBe("先核对用户能感知的功能回归。");
  await settings.getByRole("button", { name: "新建记忆文件" }).click();
  await settings.getByLabel("文件名").fill("审查笔记.md");
  await settings.getByLabel("记忆文件内容").fill("只为这个 Bot 保存。");
  await settings.getByRole("button", { name: "保存文件", exact: true }).click();
  await expect(settings.getByRole("button", { name: "审查笔记.md", exact: true })).toBeVisible();
  await tabs.getByRole("button", { name: "通知", exact: true }).click();
  await settings.getByRole("switch", { name: "收到回复", exact: true }).check();
  await expect.poll(async () => (await studio!.api<StudioBot[]>("GET", "/api/bots")).find(({ id }) => id === bot.id)?.preferences?.notifications.completed).toBe(true);
  await tabs.getByRole("button", { name: "自动化", exact: true }).click();
  await expect(settings.getByRole("switch", { name: "启用审核员 · 整理记忆", exact: true })).toBeChecked();
  await expect(settings.getByText("每天 03:00", { exact: true })).toBeVisible();
  await settings.getByRole("button", { name: "修改时间" }).click();
  await settings.getByLabel("每天运行时间").fill("04:30");
  await settings.getByRole("button", { name: "保存时间" }).click();
  await expect(settings.getByText("每天 04:30", { exact: true })).toBeVisible();
  const home = await studio.api<Session>("POST", `/api/bots/${bot.id}/home`);
  await studio.api("POST", `/api/sessions/${home.id}/messages`, { text: evidence });
  await expect.poll(async () => (await studio!.api<SessionItem[]>("GET", `/api/sessions/${home.id}/items`)).some((item) => item.type === "turn" && item.state === "completed")).toBe(true);
  await settings.getByRole("button", { name: "运行一次" }).click();
  await expect(settings.getByText(/已写入 1 条长期记忆/)).toBeVisible();
  const request = studio.mock?.requests.find((entry) => entry.lastUserText.startsWith('{"memory":'));
  expect(request?.lastUserText).toContain(evidence);
  expect(request?.tools.filter((name) => /mcp__|exec|shell|search|image|browser|agent/i.test(name))).toEqual([]);
  await screenshot(app, "studio", "bots-memory-automation", page);
  await tabs.getByRole("button", { name: "角色与记忆", exact: true }).click();
  await settings.getByRole("button", { name: "MEMORY.md", exact: true }).click();
  await expect(memory).toHaveValue(/先核对用户能感知的功能回归。.*审查结论优先写影响范围。/s);
  await dialog.getByRole("button", { name: "关闭设置" }).click();

  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.getByRole("button", { name: "管理 Bots", exact: true }).click();
  const first = roster.getByRole("button", { name: "审核员", exact: true });
  await first.click();
  await expect(settings.getByRole("button", { name: /工作范围与自主工作.*可见/ })).toBeVisible();
  await expect(settings.getByRole("button", { name: /^执行权限/ })).toHaveCount(0);
  await tabs.getByRole("button", { name: "运行配置", exact: true }).click();
  await screenshot(app, "studio", "bots-settings-autosave-dark", page);
  await tabs.getByRole("button", { name: "角色与记忆", exact: true }).click();
  await expect(settings.getByRole("button", { name: "审查笔记.md", exact: true })).toBeVisible();
  await screenshot(app, "studio", "bots-settings-memory-dark", page);
  await tabs.getByRole("button", { name: "概览", exact: true }).click();

  const grip = (await dialog.getByTestId("settings-grip").boundingBox())!;
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x - 194, grip.y - 190, { steps: 8 });
  await page.mouse.up();
  const back = settings.getByRole("button", { name: "返回 Bot 列表" });
  await expect(back).toBeInViewport();
  await expect(roster).toBeHidden();
  await expect(save).toHaveCount(0);
  await expect(settings.getByRole("button", { name: "打开主聊天" })).toBeInViewport({ ratio: 1 });
  await screenshot(app, "studio", "bots-settings-autosave-narrow", page);
  await back.click();
  await first.press("Enter");
  await expect(back).toBeFocused();
  await back.press("Enter");
  await expect(first).toBeFocused();
  await roster.getByRole("button", { name: "审核员2", exact: true }).click();
  await expect(settings.getByRole("form", { name: "配置 审核员2" })).toBeVisible();
  await tabs.getByRole("button", { name: "角色与记忆", exact: true }).click();
  await expect(settings.getByRole("button", { name: "审查笔记.md", exact: true })).toHaveCount(0);
});

test("Claude Bot organizes direct chat in a separate text-only model call", async () => {
  const evidence = "这些日报我总是从结论看起，再决定要不要展开。";
  const fact = "日报先写结论，再展开细节。";
  studio = await launchStudio({ claudeMockScript: ({ lastUserText }) => ({
    kind: "text",
    text: lastUserText.startsWith('{"memory":') ? JSON.stringify([{ source: 1, evidence, text: fact }]) : "明白，结论在前。",
  }) });
  const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "Claude 记忆", purpose: "整理日报", memory: "", profileId: "claude-mock", workspaceId: null, enabled: true });
  const home = await studio.api<Session>("POST", `/api/bots/${bot.id}/home`);
  await studio.api("POST", `/api/sessions/${home.id}/messages`, { text: evidence });
  await expect.poll(async () => (await studio!.api<SessionItem[]>("GET", `/api/sessions/${home.id}/items`)).some((item) => item.type === "turn" && item.state === "completed")).toBe(true);
  const state = await studio.api<DutyState>("POST", `/api/duty/items/duty-bot-memory:${bot.id}/run`);
  expect(state.runs[0]).toMatchObject({ ok: true, summary: "已写入 1 条长期记忆。" });
  expect(studio.claudeMock?.requests.find((request) => request.lastUserText.startsWith('{"memory":'))).toMatchObject({ tools: [], lastUserText: expect.stringContaining("明白，结论在前。") });
  expect((await studio.api<StudioBot[]>("GET", "/api/bots")).find(({ id }) => id === bot.id)?.memory).toContain(fact);
  expect(await studio.api<Session[]>("GET", `/api/bots/${bot.id}/chats`)).toHaveLength(1);
});

test("discarding a Codex memory turn that tries to edit a file leaves the chat available for retry", async () => {
  const evidence = "日报的结论要让我一眼看到。";
  let target = "";
  let proposeEdit = true;
  studio = await launchStudio({ mockScript: (request) => {
    if (!request.lastUserText.startsWith('{"memory":')) return defaultScript(request);
    if (proposeEdit && !request.afterToolOutput) {
      return { kind: "custom_tool_call", name: "apply_patch", input: `*** Begin Patch\n*** Add File: ${target}\n+unexpected\n*** End Patch` };
    }
    return { kind: "text", text: JSON.stringify([{ source: 1, evidence, text: evidence }]) };
  } });
  target = join(studio.workspace("记忆隔离"), "unexpected.txt");
  const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "隔离检查", purpose: "整理日报", memory: "", permission: "full-auto", profileId: "codex-mock", workspaceId: null, enabled: true });
  const home = await studio.api<Session>("POST", `/api/bots/${bot.id}/home`);
  await studio.api("POST", `/api/sessions/${home.id}/messages`, { text: evidence });
  await expect.poll(async () => (await studio!.api<SessionItem[]>("GET", `/api/sessions/${home.id}/items`)).some((item) => item.type === "turn" && item.state === "completed")).toBe(true);
  const url = `/api/duty/items/duty-bot-memory:${bot.id}/run`;
  const memory = async () => (await studio!.api<StudioBot[]>("GET", "/api/bots")).find(({ id }) => id === bot.id)?.memory;
  expect((await studio.api<DutyState>("POST", url)).runs[0]).toMatchObject({ ok: false, summary: expect.stringContaining("工具") });
  expect(existsSync(target)).toBe(false);
  expect(await memory()).toBe("");
  proposeEdit = false;
  expect((await studio.api<DutyState>("POST", url)).runs[0]).toMatchObject({ ok: true, summary: "已写入 1 条长期记忆。" });
  expect(await memory()).toContain(evidence);
});

test("Bot reception settings show and save message and Plane intake independently", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "工单助手", avatar: "mascot:G1", purpose: "协助跟进工单和答复消息。", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
  const savedReception = async () => {
    const saved = (await studio!.api<StudioBot[]>("GET", "/api/bots")).find(({ id }) => id === bot.id);
    return [saved?.preferences?.receiveMessages !== false, saved?.preferences?.allowPlaneIntake];
  };
  await openBotsWorkbench(page);
  await page.getByRole("button", { name: "管理 Bots", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  const settings = dialog.getByTestId("studio-bots-settings");
  const roster = settings.getByRole("group", { name: "Bot 列表" });
  await roster.getByRole("button", { name: bot.name, exact: true }).click();
  const status = settings.getByRole("button", { name: "接收设置", exact: true });
  const tabs = settings.getByRole("navigation", { name: "Bot 设置分区" });
  const reception = tabs.getByRole("button", { name: "接收与接单", exact: true });
  const messages = settings.getByRole("switch", { name: "接收 @、群聊和机器人提问", exact: true });
  const intake = settings.getByRole("switch", { name: "接收 猩球工单", exact: true });

  await expect(status).toContainText("消息开启");
  await expect(status).toContainText("接单开启");
  await status.click();
  await expect(reception).toHaveAttribute("aria-current", "page");
  await expect(messages).toBeChecked();
  await expect(intake).toBeChecked();
  const capacity = settings.getByRole("spinbutton", { name: "同时执行工单数" });
  await expect(capacity).toHaveValue("2");
  await capacity.fill("3");
  await capacity.press("Enter");
  await expect.poll(async () => (await studio!.api<StudioBot[]>("GET", "/api/bots")).find((row) => row.id === bot.id)?.preferences?.planeConcurrency).toBe(3);
  const center = settings.getByRole("button", { name: "配置自动接单", exact: true });
  await expect(center).toBeVisible();
  await expect(settings.getByRole("switch", { name: "自动接单", exact: true })).toHaveCount(0);
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
  await screenshot(app, "studio", "bots-reception-light", page);

  await intake.uncheck();
  await expect.poll(savedReception).toEqual([true, false]);
  await expect(status).toContainText("消息开启");
  await expect(status).toContainText("接单暂停");
  await tabs.getByRole("button", { name: "概览", exact: true }).click();
  await reception.click();
  await expect(intake).not.toBeChecked();
  await expect(capacity).toHaveValue("3");
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await screenshot(app, "studio", "bots-reception-dark", page);

  await messages.uncheck();
  await expect.poll(savedReception).toEqual([false, false]);
  await expect(status).toContainText("消息暂停");
  await intake.check();
  await expect.poll(savedReception).toEqual([false, true]);
  await expect(status).toContainText("接单开启");
  const running = settings.getByRole("switch", { name: "运行机器人", exact: true });
  await expect(running).toBeChecked();
  await running.uncheck();
  const botEnabled = async () => (await studio!.api<StudioBot[]>("GET", "/api/bots")).find(row => row.id === bot.id)?.enabled;
  await expect.poll(botEnabled).toBe(false);
  await expect(status).toContainText("接单暂停");
  await running.check();
  await expect.poll(botEnabled).toBe(true);
  await expect(messages).not.toBeChecked();
  await messages.check();
  await expect.poll(savedReception).toEqual([true, true]);
  await expect(status).toContainText("接单开启");

  const grip = (await dialog.getByTestId("settings-grip").boundingBox())!;
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x - 194, grip.y - 104, { steps: 8 });
  await page.mouse.up();
  await expect(roster).toBeHidden();
  await tabs.getByRole("button", { name: "概览", exact: true }).click();
  await status.click();
  await expect(reception).toBeInViewport({ ratio: 1 });
  await expect(messages).toBeInViewport({ ratio: 1 });
  await expect(intake).toBeInViewport({ ratio: 1 });
  await expect(center).toBeInViewport({ ratio: 1 });
  await screenshot(app, "studio", "bots-reception-narrow", page);

  await intake.uncheck();
  await expect.poll(savedReception).toEqual([true, false]);
  await dialog.getByRole("button", { name: "关闭设置" }).click();
  await page.getByRole("button", { name: "返回看板", exact: true }).click();
  await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
  const panel = page.getByRole("complementary", { name: `${bot.name} 的 Bot 侧栏` });
  await panel.getByRole("button", { name: "机器人设置", exact: true }).click();
  const station = page.getByTestId("bot-action");
  await station.getByRole("button", { name: "接收与接单", exact: true }).click();
  await expect(station.getByRole("switch", { name: "运行机器人" })).toBeChecked();
  await expect(station.getByRole("switch", { name: "接收 @、群聊和机器人提问", exact: true })).toBeChecked();
  await expect(station.getByRole("switch", { name: "接收 猩球工单", exact: true })).not.toBeChecked();
  await station.getByRole("button", { name: "工作", exact: true }).click();
  await expect(station.getByRole("button", { name: "团队工单", exact: true })).toHaveCount(0);
  await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
  await station.getByRole("button", { name: "团队工单", exact: true }).click();
  const orders = station.getByRole("region", { name: "接单配置" });
  const accept = orders.getByRole("switch", { name: "接收 猩球工单" });
  await expect(accept).not.toBeChecked();
  await expect(orders).not.toContainText("运行机器人");
  await expect(orders.getByRole("switch", { name: "运行机器人" })).toHaveCount(0);
  await expect(orders.getByRole("button", { name: "同时执行工单数" })).toContainText("3 单");
  await expect(orders.getByRole("button", { name: "连接器" })).toBeVisible();
  await screenshot(app, "studio", "bots-team-order-settings", page);
  await accept.check();
  await expect.poll(savedReception).toEqual([true, true]);
  await accept.uncheck();
  await expect.poll(savedReception).toEqual([true, false]);
  expect(await botEnabled()).toBe(true);
});

test("autosave preserves a Bot document updated outside Settings", async () => {
  studio = await launchStudio();
  const { page, dataDir } = studio;
  const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "审核员", purpose: "检查改动。", memory: "原始记忆", profileId: "codex-mock", workspaceId: null, enabled: true });
  await openBotsWorkbench(page);
  await page.getByRole("button", { name: "管理 Bots", exact: true }).click();
  const settings = page.getByTestId("studio-bots-settings");
  await settings.getByRole("group", { name: "Bot 列表" }).getByRole("button", { name: bot.name, exact: true }).click();
  await settings.getByRole("button", { name: "长期记忆 MEMORY.md" }).click();
  const memory = settings.getByLabel("记忆", { exact: true });
  await expect(memory).toHaveValue("原始记忆");
  const file = join(dataDir, "bots", bot.id, "MEMORY.md");
  writeFileSync(file, "外部更新\r\n", "utf8");
  await settings.getByRole("button", { name: "接收设置", exact: true }).click();
  await settings.getByRole("switch", { name: "接收 @、群聊和机器人提问" }).uncheck();
  await expect(settings.getByRole("status")).toHaveText("已自动保存");
  expect(readFileSync(file, "utf8")).toBe("外部更新\r\n");
  await settings.getByRole("navigation", { name: "Bot 设置分区" }).getByRole("button", { name: "角色与记忆", exact: true }).click();
  writeFileSync(file, "第二次外部更新", "utf8");
  await memory.fill("本次编辑");
  await expect(settings.getByRole("alert")).toContainText("MEMORY.md 已在其他地方修改");
  await expect(memory).toHaveValue("本次编辑");
  expect(readFileSync(file, "utf8")).toBe("第二次外部更新");
  await settings.getByRole("button", { name: "放弃未保存的改动" }).click();
  await expect(memory).toHaveValue("第二次外部更新");
  await memory.fill("重新编辑");
  await expect(settings.getByRole("status")).toHaveText("已自动保存");
  expect(readFileSync(file, "utf8")).toBe("重新编辑");

  // The input stays focused after its first save. A roster refresh can load a newer file while it still displays
  // the earlier draft. Continuing to type must check against the version that the user was actually editing.
  await expect(memory).toBeFocused();
  const appended = "重新编辑\n外部追加的长期约定";
  writeFileSync(file, appended, "utf8");
  await studio.api("PATCH", `/api/bots/${bot.id}`, { name: "审核员（已刷新）" });
  await expect(settings.getByRole("heading", { name: "审核员（已刷新）", exact: true })).toBeVisible();
  await expect(memory).toHaveValue("重新编辑");
  for (const text of ["重新编辑\n继续键入", "重新编辑\n继续键入第二次"]) {
    await memory.fill(text);
    await expect.poll(() => readFileSync(file, "utf8")).toBe(text + "\n外部追加的长期约定");
    await expect(settings.getByRole("status")).toHaveText("已自动保存");
    await expect(memory).toHaveValue(text);
  }
  // A replacement is still a conflict, even after the independent suffix was merged twice.
  writeFileSync(file, "替换了原有内容", "utf8");
  await memory.fill("继续编辑原文");
  await expect(settings.getByRole("alert")).toContainText("MEMORY.md 已在其他地方修改");
  expect(readFileSync(file, "utf8")).toBe("替换了原有内容");
  await settings.getByRole("button", { name: "放弃未保存的改动" }).click();
  await expect(memory).toHaveValue("替换了原有内容");
});

test("Bot uses GPT effort levels on a relay advertising only none", async () => {
  const catalog = JSON.parse(readFileSync(MOCK_MODEL_CATALOG, "utf8"));
  const model = "gpt-6.3-astra";
  const writeCatalog = (name: string, levels: string[], fallback: string) => {
    const path = test.info().outputPath(name).replaceAll("\\", "/");
    writeFileSync(path, JSON.stringify({ models: [{ ...catalog.models[0], slug: model, display_name: model, default_reasoning_level: fallback,
      supported_reasoning_levels: levels.map(effort => ({ effort, description: effort })) }] }));
    return path;
  };
  const builtin = writeCatalog("builtin.json", ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"], "medium");
  const relay = writeCatalog("relay.json", ["none"], "none");
  studio = await launchStudio({ env: { AMO_STUDIO_TEST_GPT_PROFILE: "1", AMO_STUDIO_TEST_CATALOG: builtin } });
  const { page, mock } = studio;
  const config = join(studio.root, "codex-home", "config.toml");
  writeFileSync(config, `model_catalog_json = ${JSON.stringify(relay)}\n${readFileSync(config, "utf8")}`);
  const channel = await studio.api<{ id: string }>("POST", "/api/channels", { kind: "codex", label: "测试中转", baseUrl: mock!.baseUrl, model, key: "mock-channel-key" });
  const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "中转验证", purpose: "检查文本", memory: "", profileId: channel.id, model, workspaceId: null, enabled: true });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await openBotsWorkbench(page);
  await page.getByRole("button", { name: "管理 Bots", exact: true }).click();
  const settings = page.getByTestId("studio-bots-settings");
  await settings.getByRole("button", { name: "中转验证", exact: true }).click();
  await settings.getByRole("navigation", { name: "Bot 设置分区" }).getByRole("button", { name: "运行配置" }).click();
  await settings.getByTestId("effort").click();
  const picker = page.getByRole("dialog", { name: "选择推理强度" });
  const slider = picker.getByRole("slider");
  // 持续模式有独立开关，普通滑轨只包含 low 到 ultra 六档。
  await expect(slider).toHaveAttribute("max", "5");
  await expect(slider).toHaveAttribute("aria-valuetext", "中");
  const bounds = (await slider.boundingBox())!;
  await slider.click({ position: { x: bounds.width * 3 / 5, y: bounds.height / 2 } });
  await expect(slider).toHaveAttribute("aria-valuetext", "超高");
  await picker.screenshot({ path: "screenshots/studio/bot-relay-gpt.png" });
  await expect.poll(async () => (await studio!.api<StudioBot[]>("GET", "/api/bots"))[0]).toMatchObject({ profileId: channel.id, model, effort: "xhigh" });
  await studio.api("POST", `/api/bots/${bot.id}/requests`, { id: "relay-effort", text: "请回复你好" });
  await expect.poll(() => mock!.requests.at(-1)?.body, { timeout: 12000 }).toMatchObject({ model, reasoning: { effort: "xhigh" } });
});

test("Bot settings explain a fixed effort and let the user choose another model", async () => {
  const catalog = JSON.parse(readFileSync(MOCK_MODEL_CATALOG, "utf8"));
  catalog.models.push({ ...catalog.models[0], slug: "fixed-model", display_name: "Fixed Model", default_reasoning_level: "none",
    supported_reasoning_levels: [{ effort: "none", description: "No reasoning" }] });
  const path = test.info().outputPath("fixed.json");
  writeFileSync(path, JSON.stringify(catalog));
  studio = await launchStudio({ env: { AMO_STUDIO_TEST_CATALOG: path.replaceAll("\\", "/") } });
  const { page } = studio;
  await studio.api("POST", "/api/bots", { name: "固定档位", purpose: "检查文本", memory: "", profileId: "codex-mock", model: "fixed-model", workspaceId: null, enabled: true });
  await openBotsWorkbench(page);
  await page.getByRole("button", { name: "管理 Bots", exact: true }).click();
  const settings = page.getByTestId("studio-bots-settings");
  await settings.getByRole("button", { name: "固定档位", exact: true }).click();
  await settings.getByRole("navigation", { name: "Bot 设置分区" }).getByRole("button", { name: "运行配置" }).click();
  await settings.getByTestId("effort").click();
  const picker = page.getByRole("dialog", { name: "选择推理强度" });
  await expect(picker.getByText("不思考", { exact: true })).toBeVisible();
  await expect(picker.getByText("此模型在当前渠道仅支持「不思考」")).toBeVisible();
  await expect(picker.getByRole("slider")).toHaveCount(0);
  await expect(settings.getByTestId("effort-label").evaluate(el => el.scrollWidth <= el.clientWidth)).resolves.toBe(true);
  await picker.screenshot({ path: "screenshots/studio/bot-fixed-effort.png" });
  await picker.getByRole("button", { name: "切换模型或渠道" }).click();
  await settings.getByTestId("model-drawer").getByRole("tab", { name: "Mock 模型" }).click();
  await settings.getByTestId("model-drawer").getByRole("button", { name: "Mock Model", exact: true }).click();
  await settings.getByTestId("effort").click();
  await expect(picker.getByRole("slider")).toBeEnabled();
});

test("new mascot choices persist in contacts and the collapsed rail after reload", async () => {
  studio = await launchStudio();
  const { page, app, api } = studio;
  await openBotsWorkbench(page);
  await page.getByRole("button", { name: "管理 Bots", exact: true }).click();
  const settings = page.getByTestId("studio-bots-settings");
  const inputs = [["小海獭", "检查排版", "M201"], ["芽芽号", "整理任务", "M209"]] as const;
  for (const [name, purpose, id] of inputs) {
    await settings.getByRole("button", { name: "新建机器人" }).click();
    const dialog = page.getByRole("dialog", { name: "新建机器人" });
    await dialog.getByLabel("名称", { exact: true }).fill(name);
    await dialog.getByLabel("职责", { exact: true }).fill(purpose);
    await dialog.getByRole("button", { name: "选择形象" }).click();
    await dialog.getByRole("radio", { name: "形象 " + id, exact: true }).click();
    await expect(dialog.getByTestId("bot-avatar-preview").locator("img")).toHaveAttribute("src", new RegExp(id + ".*\\.svg$"));
    await dialog.getByRole("button", { name: "创建", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(settings.getByRole("button", { name, exact: true }).locator("img")).toHaveAttribute("src", new RegExp(id + ".*\\.svg$"));
  }
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  await page.getByRole("button", { name: "返回看板", exact: true }).click();
  await page.getByTestId("nav-collapse").click();
  await page.reload();
  const saved = await api<StudioBot[]>("GET", "/api/bots");
  for (const [name, purpose, id] of inputs) {
    expect(saved.find(b => b.name === name)).toMatchObject({ avatar: "mascot:" + id, purpose });
    await expect(page.locator(".nav-rail-bots").getByRole("button", { name, exact: true }).locator("img")).toHaveAttribute("src", new RegExp(id + ".*\\.svg$"));
  }
  await page.getByTestId("nav-rail-contacts").click();
  const panel = page.getByRole("dialog", { name: "通讯录" });
  for (const [name, purpose, id] of inputs) {
    const row = panel.getByRole("button", { name, exact: true });
    await expect(row).toContainText(purpose);
    await expect(row.locator("img")).toHaveAttribute("src", new RegExp(id + ".*\\.svg$"));
  }
  await screenshot(app, "studio", "avatar-new-contacts", page);
});

test("settings reveals the created Bot even when the roster request fails", async () => {
  studio = await launchStudio();
  const { page, app, api } = studio;
  for (let i = 1; i <= 18; i++) {
    await api("POST", "/api/bots", { name: "成员" + String(i).padStart(2, "0"), purpose: "整理需求", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
  }
  await openBotsWorkbench(page);
  await page.getByRole("button", { name: "管理 Bots", exact: true }).click();
  const settings = page.getByTestId("studio-bots-settings");
  const rows = settings.locator(".bot-settings-bot");
  await expect(rows).toHaveCount(18);
  const inputs = [["资料整理", "整理项目笔记", "A1"], ["验收助手", "检查交付清单", "B1"]] as const;
  for (const [i, [name, purpose, avatar]] of inputs.entries()) {
    await settings.getByRole("button", { name: "新建机器人" }).click();
    const draft = page.getByRole("dialog", { name: "新建机器人" });
    await draft.getByLabel("名称", { exact: true }).fill(name);
    await draft.getByLabel("职责", { exact: true }).fill(purpose);
    const picker = draft.getByRole("button", { name: "选择形象" });
    await picker.click();
    await draft.getByRole("radio", { name: "形象 " + avatar, exact: true }).click();
    await picker.click();
    let failed = 0;
    if (i) await page.route("**/api/bots", route => {
      if (route.request().method() !== "GET") return route.continue();
      failed++;
      return route.abort();
    });
    await screenshot(app, "studio", "bot-create-form-" + i, page);
    await draft.getByRole("button", { name: "创建", exact: true }).click();
    await expect(draft).toBeHidden();
    if (i) await expect.poll(() => failed).toBeGreaterThan(0);
    await screenshot(app, "studio", "bot-create-list-" + i, page);
    await expect(rows).toHaveCount(19 + i);
    const selected = settings.getByRole("button", { name, exact: true });
    await expect(selected).toHaveAttribute("aria-pressed", "true");
    await expect(selected).toBeInViewport({ ratio: 0.95 });
    await expect(selected.locator("img")).toHaveAttribute("src", new RegExp(avatar + ".*\\.svg$"));
    await expect(selected.locator("small")).toHaveText("Mock 模型· 已启用");
    await settings.getByRole("button", { name: "角色与记忆", exact: true }).click();
    await settings.getByRole("button", { name: "SOUL.md", exact: true }).click();
    await expect(settings.getByLabel("职责", { exact: true })).toHaveValue(purpose);
    await page.unroute("**/api/bots");
  }
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  await page.getByRole("button", { name: "管理 Bots", exact: true }).click();
  await expect(rows).toHaveCount(20);
  for (const [name, purpose, avatar] of inputs) {
    const row = settings.getByRole("button", { name, exact: true });
    await expect(row.locator("img")).toHaveAttribute("src", new RegExp(avatar + ".*\\.svg$"));
    await row.click();
    await settings.getByRole("button", { name: "角色与记忆", exact: true }).click();
    await settings.getByRole("button", { name: "SOUL.md", exact: true }).click();
    await expect(settings.getByLabel("职责", { exact: true })).toHaveValue(purpose);
  }
});

test("creates a Bot from settings and routes a task mention to its own main chat", async () => {
  studio = await launchStudio({ taskSidebar: false, dsh: true });
  const { page, app } = studio;
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await openBotsWorkbench(page);
  await expect(page.getByLabel("机器人团队总览")).toBeVisible();
  await page.getByRole("button", { name: "管理 Bots", exact: true }).click();
  const settings = page.getByTestId("studio-bots-settings");
  await settings.getByRole("button", { name: "浏览模板" }).click();
  await page.getByRole("dialog", { name: "Bot 模板" }).getByRole("button", { name: "使用模板" }).click();
  const create = page.getByRole("dialog", { name: "新建机器人" });
  const avatarPreview = create.getByTestId("bot-avatar-preview");
  // 随机预填可能来自原有 SVG 或新增的 WebP 形象。
  await expect(avatarPreview.locator(".bot-avatar img")).toHaveAttribute("src", /\.(svg|webp)$/);
  await avatarPreview.getByRole("button", { name: "选择形象" }).click();
  const mascots = create.getByRole("radiogroup", { name: "形象" });
  await expect(mascots.getByRole("radio")).toHaveCount(65);
  for (let i = 0; i < 16; i++) {
    const id = "M" + (201 + i);
    const option = mascots.getByRole("radio").nth(i);
    await expect(option).toHaveAccessibleName("形象 " + id);
    await expect(option.locator("img")).toHaveAttribute("src", new RegExp(id + ".*\\.svg$"));
    await expect.poll(() => option.locator("img").evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight])).toEqual([128, 128]);
  }
  for (const id of ["M201", "M209", "M216"]) {
    const option = mascots.getByRole("radio", { name: "形象 " + id, exact: true });
    await option.click();
    await expect(option).toHaveAttribute("aria-checked", "true");
    await expect(avatarPreview.locator(".bot-avatar img")).toHaveAttribute("src", new RegExp(id + ".*\\.svg$"));
    if (id === "M209") await screenshot(app, "studio", "avatar-new-picker", page);
  }
  await mascots.getByRole("radio", { name: "形象 V101" }).click();
  await expect(avatarPreview.locator(".bot-avatar img")).toHaveAttribute("src", /V101.*\.webp$/);
  await expect.poll(() => avatarPreview.locator(".bot-avatar img").evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(0);
  await mascots.getByRole("radio", { name: "形象 B1" }).click();
  await expect(mascots.getByRole("radio", { name: "形象 B1" })).toHaveAttribute("aria-checked", "true");
  await expect(avatarPreview.locator(".bot-avatar img")).toHaveAttribute("src", /B1.*\.svg/);
  await expect.poll(() => avatarPreview.locator(".bot-avatar img").evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(0);
  await screenshot(app, "studio", "bot-mascot-picker", page);
  await avatarPreview.getByRole("button", { name: "换一个" }).click();
  await expect(mascots.getByRole("radio", { name: "形象 B1" })).toHaveAttribute("aria-checked", "false");
  await expect(mascots.getByRole("radio", { checked: true })).toHaveCount(1);
  const picture = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 160;
    canvas.height = 96;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#176d65";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.strokeStyle = "#e2fff1";
    context.lineWidth = 9;
    context.lineCap = context.lineJoin = "round";
    context.beginPath();
    context.moveTo(59, 49);
    context.lineTo(74, 64);
    context.lineTo(101, 35);
    context.stroke();
    return canvas.toDataURL("image/png").split(",")[1]!;
  });
  await create.getByLabel("上传头像图片").setInputFiles({ name: "avatar.png", mimeType: "image/png", buffer: Buffer.from(picture, "base64") });
  await expect.poll(() => avatarPreview.locator("img").evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(128);
  await pickMockModel(create);
  await create.getByTestId("effort").click();
  const picker = page.getByRole("dialog", { name: "选择推理强度", exact: true });
  const slider = picker.getByRole("slider");
  await slider.press("Home");
  await expect(slider).toHaveAttribute("aria-valuetext", "低");
  await slider.press("Escape");
  await expect(create.getByRole("group", { name: "权限", exact: true })).toHaveCount(0);
  await create.getByRole("button", { name: "创建", exact: true }).click();
  const tabs = settings.getByRole("navigation", { name: "Bot 设置分区" });
  await tabs.getByRole("button", { name: "角色与记忆", exact: true }).click();
  await settings.getByLabel("记忆", { exact: true }).fill("优先验证用户能感知的功能回归。");
  await tabs.getByRole("button", { name: "运行配置", exact: true }).click();
  const modelTrigger = settings.getByRole("button", { name: "选择模型：Mock Model", exact: true });
  await modelTrigger.click();
  const drawer = settings.getByTestId("model-drawer");
  await expect(drawer.getByRole("group", { name: "Mock 模型", exact: true }).getByRole("button", { name: "Mock Model", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(drawer.getByRole("tab", { name: "Mock DSH" })).toBeVisible();
  await expect(drawer.getByText("正在读取…")).toHaveCount(0);
  await screenshot(app, "studio", "bot-model-picker", page);
  await modelTrigger.press("Escape");
  await expect(drawer).toHaveCount(0);
  await expect(settings.getByTestId("effort-label")).toHaveText("低");
  const permissions = settings.getByRole("group", { name: "权限", exact: true });
  await expect(permissions).toHaveCount(0);
  await modelTrigger.click();
  await drawer.getByRole("tab", { name: "Mock Claude" }).click();
  await drawer.getByRole("group", { name: "Mock Claude", exact: true }).getByRole("button", { name: "mock-claude-b", exact: true }).click();
  await expect(settings.getByRole("button", { name: /选择模型：mock-claude-b/ })).toBeVisible();
  await expect(permissions).toHaveCount(0);
  await pickMockModel(settings);
  await expect(modelTrigger).toBeVisible();
  await expect(permissions).toHaveCount(0);
  await settings.getByTestId("effort").click();
  await slider.press("Home");
  await slider.press("ArrowRight");
  await expect(slider).toHaveAttribute("aria-valuetext", "高");
  await picker.getByRole("button", { name: "Fast 加速" }).click();
  await expect(picker.getByRole("button", { name: "Fast 加速" })).toHaveAttribute("aria-pressed", "true");
  await screenshot(app, "studio", "bot-effort-slider", page);
  await slider.press("Escape");
  await expect(settings.locator(".bot-assignment-policy, .bot-chat-permission")).toHaveCount(0);
  await screenshot(app, "studio/permissions-live-20261228-1350", "bot-runtime-model-only", page);
  await expect(settings.getByText("已自动保存")).toBeVisible();
  const [bot] = await studio.api<StudioBot[]>("GET", "/api/bots");
  expect(bot?.avatar).toMatch(/^data:image\/png;base64,/);
  expect(bot).toMatchObject({ model: "mock-model", effort: "high", fast: true, permission: "read-only" });
  await screenshot(app, "studio", "bots-settings", page);
  await page.getByRole("button", { name: "关闭设置" }).click();
  await expect(page.getByRole("region", { name: "机器人列表" }).locator(".bot-avatar img")).toBeVisible();
  await screenshot(app, "studio", "bots-workbench", page);
  await page.getByRole("button", { name: "返回看板", exact: true }).click();
  await page.getByRole("button", { name: "全部任务", exact: true }).click();

  const { task, session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "测试 Bot 审查", firstSession: { profileId: "codex-mock" } });
  await page.getByTestId("task-card").filter({ hasText: task.title }).click();
  const input = page.getByRole("textbox", { name: "输入消息" });
  await input.pressSequentially("@");
  await expect(page.getByRole("option", { name: /审核员/ }).locator(".bot-avatar img")).toBeVisible();
  await page.getByRole("option", { name: /审核员/ }).click();
  await input.pressSequentially("检查当前改动");
  const recipient = input.getByRole("button", { name: "审核员，发送设置" });
  await expect(recipient.locator("img")).toBeVisible();
  await expect(recipient).toHaveText("审核员");
  await expect(page.getByRole("menu", { name: "Bot 发送设置" })).toHaveCount(0);
  await screenshot(app, "studio", "bot-mention-composer", page);
  await recipient.click();
  await expect(page.getByLabel("目标聊天")).toHaveValue("home");
  await expect(page.getByLabel("由当前 AI 转交")).toBeChecked();
  await page.getByLabel("由当前 AI 转交").uncheck();
  await page.keyboard.press("Escape");
  await input.press("Enter");
  const result = page.getByTestId("bot-request");
  await expect(result).toContainText("已完成", { timeout: 45_000 });
  await expect(result).toContainText("检查当前改动");
  await expect(result.locator(".bot-avatar img")).toBeVisible();
  const [request] = await studio.api<BotRequest[]>("GET", `/api/bot-requests?sourceSessionId=${session.id}`);
  expect(request?.sessionId).toBeTruthy();
  const botChats = await studio.api<Session[]>("GET", `/api/bots/${request!.botId}/chats`);
  expect(botChats.find((s) => s.id === request!.sessionId)?.options).toMatchObject({ model: "mock-model", effort: "high", fast: true, permission: "read-only" });
  expect(request?.sessionId).not.toBe(session.id);
  await result.locator("summary").click();
  const nextHome = await studio.api<Session>("POST", `/api/bots/${bot!.id}/home`, { reset: true });
  expect(nextHome.id).not.toBe(request!.sessionId);
  await result.getByRole("button", { name: "追问 审核员" }).click();
  await result.getByRole("textbox", { name: "追问 审核员" }).fill("这条结论对应哪个文件？");
  await screenshot(app, "studio", "bots-request", page);
  await result.getByRole("button", { name: "发送追问" }).click();
  await expect(result).toHaveCount(2);
  const followUp = result.filter({ has: page.locator("summary").filter({ hasText: "这条结论对应哪个文件？" }) });
  await expect(followUp).toContainText("已完成", { timeout: 45_000 });
  const records = await studio.api<BotRequest[]>("GET", `/api/bot-requests?sourceSessionId=${session.id}`);
  expect(records).toHaveLength(2);
  expect(records.every((row) => row.sessionId === request!.sessionId)).toBe(true);
  await followUp.locator("summary").click();
  await followUp.getByRole("button", { name: /打开 Bot 会话/ }).click();
  await expect(page.getByText("来自「测试 Bot 审查」的请求", { exact: true }).first()).toBeVisible();
  const head = page.getByTestId("thread-head");
  await expect(page.getByTestId("bot-workspace")).toBeVisible();
  await expect(head.locator(".bot-chat-identity")).toHaveText("审核员");
  await expect(head.locator(".bot-chat-identity").getByRole("button")).toHaveCount(1);
  await expect(head.locator(".bot-chat-identity").getByRole("button")).toHaveAccessibleName("打开审核员的机器人工位");
  await expect(head.locator(".thread-island-right").getByTestId("responsibility-open")).toBeVisible();
  await expect(page.getByRole("button", { name: "任务工具", exact: true })).toHaveCount(0);
  await expect(page.locator(".bot-workspace-conversation").getByTestId("back")).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "输入消息" })).toBeVisible();
  await page.getByRole("button", { name: "全部任务", exact: true }).click();
  await expect(page.getByTestId("task-card").filter({ hasText: task.title })).toBeVisible();
  await page.getByTestId("bots-nav").getByRole("button", { name: "审核员", exact: true }).click();
  await expect(page.getByTestId("task-title")).toContainText("审核员");
  await expect(head.locator(".bot-chat-identity")).toHaveText("审核员");
  const avatar = head.locator(".bot-avatar img");
  await expect(avatar).toHaveAttribute("src", bot!.avatar!);
  await expect.poll(() => avatar.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await expect(head.locator(".bot-chat-identity").getByRole("button")).toHaveCount(1);
  await expect(head.locator(".bot-chat-identity").getByRole("button")).toHaveAccessibleName("打开审核员的机器人工位");
  await expect(head.locator(".thread-island-right").getByTestId("responsibility-open")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "输入消息" })).toBeVisible();
  await expect(page.getByText("这条结论对应哪个文件？", { exact: true })).toHaveCount(0);
  const chats = await studio.api<Session[]>("GET", `/api/bots/${bot!.id}/chats`);
  expect(chats).toHaveLength(2);
  await screenshot(app, "studio", "bot-home-header-dark", page);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await screenshot(app, "studio", "bot-home-header-light", page);
});

test("the project agent sends context through MCP, receives the Bot reply and answers in the origin", async () => {
  studio = await launchStudio({ taskSidebar: false, mockScript: (req) => {
    if (req.afterToolOutput && req.lastTool?.name.includes("bot_ask")) return { kind: "text", text: "已把第二个方案交给审核员检查。" };
    const mention = /mentionId 为 ([\w-]+)/.exec(req.lastUserText);
    if (mention) return defaultScript({ ...req, lastUserText: `[[mcp: bot_ask ${JSON.stringify({ mentionId: mention[1], text: "请审查第二个方案的重试逻辑" })}]]` });
    if (req.lastUserText.includes("【Bot 来信】")) return { kind: "text", text: "重试应沿用同一编号。" };
    if (req.lastUserText.includes("【Bot 回信】") && req.lastUserText.includes("重试应沿用同一编号")) return { kind: "text", text: "我已核对审核员的结论，第二个方案可以保留。" };
    return defaultScript(req);
  } });
  const { page, app } = studio;
  await studio.api("POST", "/api/bots", { name: "审核员", purpose: "审核代码", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
  await page.getByRole("button", { name: "更多工具", exact: true }).click();
  const openedFocus = app.waitForEvent("window");
  await page.getByRole("button", { name: /^Focus/ }).click();
  const focus = await openedFocus;
  await studio.api("POST", "/api/tasks", { title: "讨论方案", firstSession: { profileId: "codex-mock" } });
  await page.getByTestId("task-card").filter({ hasText: "讨论方案" }).click();
  const input = page.getByRole("textbox", { name: "输入消息" });
  await input.pressSequentially("@");
  await page.getByRole("option", { name: /审核员/ }).click();
  await input.pressSequentially("请审第二个方案，回来告诉我结论");
  await input.press("Enter");
  await expect(page.getByText("我已核对审核员的结论，第二个方案可以保留。", { exact: true })).toBeVisible({ timeout: 45000 });
  const reply = page.getByTestId("bot-request");
  await expect(reply).toHaveCount(1);
  const continuation = page.getByText("我已核对审核员的结论，第二个方案可以保留。", { exact: true });
  await expect(page.getByTestId("bots-nav").getByRole("button", { name: "审核员", exact: true })).toHaveAccessibleDescription("空闲");
  await expect(focus.getByTestId("focus-bot-replies")).toHaveCount(0);
  await expect(focus.getByText("有新回复")).toHaveCount(0);
  await screenshot(app, "studio", "focus-bot-reported", focus, "focus");
  expect(await reply.evaluate((el, answer) => !!(el.compareDocumentPosition(answer as Node) & Node.DOCUMENT_POSITION_FOLLOWING), await continuation.elementHandle())).toBe(true);
  await expect(reply.locator("summary")).toContainText("请审查第二个方案的重试逻辑");
  await expect(reply.locator(".bot-reply-body")).toBeHidden();
  await reply.locator("summary").click();
  await expect(reply.locator(".bot-reply-body")).toContainText("重试应沿用同一编号。");
  await reply.locator("summary").click();
  await input.fill("然后呢？");
  await input.press("Enter");
  const later = page.getByTestId("msg-user").filter({ hasText: "然后呢？" });
  await expect(later).toBeVisible();
  expect(await reply.evaluate((el, later) => !!(el.compareDocumentPosition(later as Node) & Node.DOCUMENT_POSITION_FOLLOWING), await later.elementHandle())).toBe(true);
  await expect(reply.locator(".bot-reply-body")).toBeHidden();
  await expect(page.getByTestId("msg-user").locator(".bot-mention-chip").filter({ hasText: "审核员" })).toBeVisible();
  await screenshot(app, "studio", "bot-agent-reply", page);
  await page.getByTestId("msg-user").locator(".bot-mention-chip").filter({ hasText: "审核员" }).click();
  await expect(page.getByTestId("bot-action")).toContainText("审核员");
  await expect(page.getByTestId("bot-action").getByRole("button", { name: "打开主聊天" })).toBeVisible();
});

test("two similarly named mentions share one source message and receive distinct replies", async () => {
  studio = await launchStudio({ taskSidebar: false, mockScript: (req) => {
    if (req.lastUserText.includes("【AMO Bot 提及】")) {
      const target = [...req.lastUserText.matchAll(/mentionId 为 ([\w-]+:\d+)/g)][req.toolOutputsSinceUser];
      if (target) return defaultScript({ ...req, afterToolOutput: false, lastUserText: `[[mcp: bot_ask ${JSON.stringify({ mentionId: target[1], text: "请介绍你的职责。" })}]]` });
      return { kind: "text", text: "已经分别询问两位审核员。" };
    }
    return { kind: "text", text: req.lastUserText.includes("【Bot 来信】") ? "我是负责审查的 Bot。" : "收到回信。" };
  } });
  const { page, app } = studio;
  const botNames = ["审核员", "审核员2"];
  for (const name of botNames) await studio.api("POST", "/api/bots", { name, purpose: "审核代码", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
  const { session } = await studio.api<{ session: Session }>("POST", "/api/tasks", { title: "两位审核员", firstSession: { profileId: "codex-mock" } });
  await page.getByTestId("task-card").filter({ hasText: "两位审核员" }).click();
  const input = page.getByRole("textbox", { name: "输入消息" });
  const pickBoth = async () => {
    for (const name of botNames) {
      await input.pressSequentially("@");
      await page.getByTitle(`给${name}发消息`, { exact: true }).click();
    }
    await input.pressSequentially("你俩分别是谁？");
    await expect(input.locator(".bot-mention-chip")).toHaveText(botNames);
    await expect(input.locator(".bot-mention-chip .bot-avatar")).toHaveCount(2);
  };
  await pickBoth();
  await screenshot(app, "studio", "bot-multiple-mentions", page);
  await input.locator(".bot-mention-chip .bot-avatar").last().click();
  await expect(page.getByTestId("bot-action")).toHaveAccessibleName("机器人工位 · 审核员2");
  await expect(page.getByTestId("bot-action").locator(".station-portrait strong")).toHaveText("审核员2");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("bot-action")).toHaveCount(0);
  await expect(input.locator(".bot-mention-chip")).toHaveText(botNames);
  await input.press("Enter");
  await expect(page.getByTestId("msg-user").locator(".bot-mention-chip")).toHaveText(botNames);
  const replies = page.getByTestId("bot-request");
  await expect(replies).toHaveCount(2, { timeout: 45000 });
  await expect.poll(async () => (await studio!.api<BotRequest[]>("GET", `/api/bot-requests?sourceSessionId=${session.id}`)).filter((r) => r.reported).length).toBe(2);
  await replies.first().locator("summary").click();
  await expect(replies.first().locator(".bot-reply-body")).toBeVisible();
  await expect(replies.last().locator(".bot-reply-body")).toBeHidden();
  await replies.first().locator("summary").evaluate((el) => el.scrollIntoView({ block: "center" }));
  await screenshot(app, "studio", "bot-multiple-replies", page);
  await pickBoth();
  await input.getByRole("button", { name: "审核员2，发送设置" }).click();
  await page.getByLabel("目标聊天").selectOption("new");
  await page.getByLabel("由当前 AI 转交").uncheck();
  await page.keyboard.press("Escape");
  await input.press("Enter");
  await expect(replies).toHaveCount(4, { timeout: 45000 });
  const rows = await studio.api<BotRequest[]>("GET", `/api/bot-requests?sourceSessionId=${session.id}`);
  const direct = rows.filter((r) => !r.reportToSource);
  expect(direct).toHaveLength(2);
  expect(direct.find((r) => r.botName === "审核员2")?.destination).toBe("new");
  expect(direct.find((r) => r.botName === "审核员")?.destination).toBe("home");
  await expect(input).toHaveText("");
  await input.press("ArrowUp");
  await expect(input.locator(".bot-mention-chip")).toHaveText(botNames);
  await input.getByRole("button", { name: "审核员2，发送设置" }).click();
  await expect(page.getByLabel("目标聊天")).toHaveValue("new");
  await expect(page.getByLabel("由当前 AI 转交")).not.toBeChecked();
  await page.keyboard.press("Escape");
  await input.press("Control+End");
  await input.press("ArrowUp");
  await input.getByRole("button", { name: "审核员2，发送设置" }).click();
  await expect(page.getByLabel("目标聊天")).toHaveValue("home");
  await expect(page.getByLabel("由当前 AI 转交")).toBeChecked();
  await expect(replies).toHaveCount(4);
});

test("group chat routes its default, explicit mentions and all-member replies independently", async () => {
  studio = await launchStudio({ taskSidebar: false, mockScript: (request) => {
    if (request.lastUserText.includes("[[slow]]")) return defaultScript(request);
    return { kind: "text", text: request.lastUserText.includes("你是 代码审核员。") ? "已检查改动，发现一处需要补充的空值处理。" : "已复核现有用例，可以补一条空输入测试。" };
  } });
  const { page, app } = studio;
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  const base = { memory: "", profileId: "codex-mock", workspaceId: null, enabled: true };
  const code = await studio.api<StudioBot>("POST", "/api/bots", { ...base, name: "代码审核员", purpose: "检查实现和改动风险。" });
  const regression = await studio.api<StudioBot>("POST", "/api/bots", { ...base, name: "回归审核员", purpose: "检查回归用例和覆盖范围。" });
  const teamNav = page.getByTestId("bot-groups-nav");
  const teamHeader = teamNav.getByRole("button", { name: "机器人团队", exact: true });
  await expect(teamHeader).toHaveText("机器人团队");
  await teamHeader.click();
  await expect(teamHeader).toHaveAttribute("aria-expanded", "false");
  await teamHeader.click();
  await expect(teamNav.getByRole("group", { name: "机器人团队列表" })).toBeVisible();
  await teamNav.getByRole("button", { name: "新建团队", exact: true }).click();
  const create = page.getByRole("dialog", { name: "新建团队" });
  const submit = create.getByRole("button", { name: "创建团队" });
  await create.getByLabel("团队名称").fill("复核小组");
  await create.getByRole("checkbox", { name: "代码审核员" }).check();
  await expect(submit).toBeDisabled();
  await create.getByRole("checkbox", { name: "回归审核员" }).check();
  await screenshot(app, "studio", "bots-sidebar-new-group", page);
  await submit.click();
  await expect(page.getByTestId("bot-groups-nav").getByRole("button", { name: "复核小组" })).toBeVisible();
  const group = page.getByRole("region", { name: "Bot 团队" });
  const input = group.getByRole("textbox", { name: "团队消息" });
  const send = group.getByRole("button", { name: "发送团队消息" });
  const posts = group.getByTestId("bot-group-post");
  const reply = (name: string) => group.getByRole("button", { name: `回复对象：${name}` });
  const menu = page.getByRole("menu", { name: "谁来回复" });
  await expect(group.getByText("@everyone", { exact: true })).toBeVisible();
  await expect(input).toHaveAttribute("aria-placeholder", "给团队发消息，@ 成员或引用项目、任务，支持粘贴图片");
  await expect(group.getByRole("heading", { name: "团队成员" })).toBeVisible();
  await group.getByRole("button", { name: "关闭团队信息" }).click();
  await expect(group.getByRole("heading", { name: "团队成员" })).toBeHidden();
  await group.getByRole("button", { name: "团队信息", exact: true }).click();
  await expect(group.getByRole("heading", { name: "团队成员" })).toBeVisible();
  await screenshot(app, "studio", "bots-group-empty", page);
  const rules=group.getByRole("region",{name:"协作设置"});
  await expect(rules).toContainText("先给我看方案");
  await expect(group.getByLabel("本次协作方式")).toHaveCount(0);
  // Switch explicitly to the old chat for the rest of this compatibility test.
  await rules.getByRole("button",{name:"调整设置"}).click();
  await rules.getByLabel("开工规则",{exact:true}).selectOption("plain");
  await rules.getByRole("button",{name:"保存设置"}).click();
  await expect(rules.locator("dd").last()).toHaveText("普通群聊");
  await reply("自动组织").click();
  await expect(menu.getByRole("menuitemradio", { name: "自动组织" })).toHaveAttribute("aria-checked", "true");
  await screenshot(app, "studio", "bots-group-reply-menu", page);
  await menu.getByRole("menuitemradio", { name: regression.name }).click();
  await input.fill("先检查回归用例。");
  await input.press("Enter");
  await expect(posts.nth(0).getByTestId("bot-request")).toHaveCount(1);
  await expect(posts.nth(0).getByText("已复核现有用例，可以补一条空输入测试。")).toBeVisible({ timeout: 45_000 });
  await expect(input).toHaveText("");

  await reply(regression.name).click();
  await menu.getByRole("menuitemradio", { name: "仅在被提及时" }).click();
  await input.fill("我先留一个备注。");
  await send.click();
  await expect(posts.nth(1)).toContainText("我先留一个备注。");
  await expect(posts.nth(1).getByTestId("bot-request")).toHaveCount(0);
  await expect(input).toHaveText("");
  await group.getByRole("button", { name: "提及", exact: true }).click();
  const picks = group.getByRole("listbox", { name: "提及" });
  await expect(picks.locator('[role="option"][data-kind="bot"]')).toHaveCount(3);
  await expect(picks.locator('[data-kind="session"]')).toContainText("先检查回归用例。");
  await expect(picks.locator('[data-kind="find"]')).toContainText("找文件");
  await screenshot(app, "studio", "bots-group-mentions", page);
  await picks.getByRole("option", { name: /everyone/ }).click();
  await page.keyboard.insertText("分别检查同一份改动。");
  await expect(input).toHaveText("@everyone 分别检查同一份改动。");
  await send.click();
  await expect(posts.nth(2).locator("[data-status=completed]")).toHaveCount(2, { timeout: 45_000 });
  await expect(posts.nth(2).locator("mark")).toHaveText("@everyone");
  await screenshot(app, "studio", "bots-group", page);

  await posts.nth(2).getByRole("button", { name: `回复 ${code.name}`, exact: true }).click();
  await expect(reply(code.name)).toBeVisible();
  await expect(input).toHaveText(`@${code.name} `);
  await input.fill("[[slow]]");
  await reply(code.name).click();
  await menu.getByRole("menuitemradio", { name: "所有 Bots" }).click();
  await send.click();
  const latest = posts.nth(3);
  await expect(latest.getByTestId("bot-request")).toHaveCount(2);
  await expect(latest.getByRole("region", { name: `${code.name}的回复` })).toHaveAttribute("data-status", "running");
  await latest.getByRole("button", { name: `停止 ${code.name} 的回复` }).click();
  await expect(latest.getByRole("region", { name: `${code.name}的回复` })).toHaveAttribute("data-status", "stopped", { timeout: 15_000 });
  await expect(latest.getByRole("region", { name: `${regression.name}的回复` })).toHaveAttribute("data-status", "completed", { timeout: 30_000 });

  const [created] = await studio.api<BotGroup[]>("GET", "/api/bot-groups");
  const history = await studio.api<BotGroupPost[]>("GET", `/api/bot-groups/${created!.id}/posts`);
  expect(history.find((post) => post.text === "我先留一个备注。")?.targetIds).toEqual([]);
  const shared = history.find((post) => post.text.startsWith("@everyone"))!;
  expect(shared.replies.map((item) => item.botId).sort()).toEqual([code.id, regression.id].sort());
  expect(new Set(shared.replies.map((item) => item.sessionId)).size).toBe(2);
  expect(shared.replies.find((item) => item.botId === regression.id)?.sessionId).toBe(history.at(-1)?.replies[0]?.sessionId);
  const groupRow = page.getByTestId("bot-groups-nav").getByRole("button", { name: "复核小组", exact: true });
  await groupRow.getByRole("button", { name: `打开${regression.name}的主聊天` }).click();
  await expect(page.getByTestId("thread-head").locator(".bot-chat-identity")).toHaveText(regression.name);
  await expect(page.getByTestId("bot-action")).toHaveCount(0);
  await groupRow.getByText("复核小组", { exact: true }).click();
  await expect(group).toBeVisible();
  await screenshot(app, "studio", "bot-groups-sidebar-dark", page);
  // 收起时从通讯录切到团队，成员仍在独立的机器人列表中。
  await page.getByRole("button", { name: "收起左栏" }).click();
  const railGroupsBtn = page.getByTestId("nav-rail-contacts");
  await expect(railGroupsBtn).toHaveAccessibleName("通讯录");
  await railGroupsBtn.click();
  const railPopover = page.getByRole("dialog", { name: "通讯录" });
  await railPopover.getByRole("button", { name: "团队", exact: true }).click();
  await expect(railPopover.getByText("团队 · 1", { exact: true })).toBeVisible();
  await expect(railPopover.getByRole("button", { name: "复核小组", exact: true })).toBeVisible();
  await screenshot(app, "studio", "bot-groups-rail-popover-dark", page);
  await page.keyboard.press("Escape");
  await expect(railPopover).toBeHidden();
  await page.getByTestId("nav-expand").click();
  await expect(page.getByTestId("bot-groups-nav")).toBeVisible();
});

test("group Bots see peer replies and ask another runtime to answer in the same group", async () => {
  const question = "你在吗？看到的话在群里回一声。";
  const earlier = "我是 Claude，可以帮忙复核。";
  const asked = "你问问他";
  const peek = "你能看到另一位吗？";
  const askBack = "请问审核员是否收到你的回复。";
  const returnQuestion = "审核员，收到我的回复了吗？";
  const current = "【本条用户消息】\n";
  const forwarded = "【来自 审核员 的群内提问】\n";
  let peerId = "";
  let reviewerId = "";
  studio = await launchStudio({ taskSidebar: false, mockScript: (req) => {
    if (req.lastUserText.includes(`${current}${peek}`)) {
      const knowsPeer = req.lastUserText.includes(JSON.stringify({ from: "Claude", text: earlier }));
      return { kind: "text", text: knowsPeer ? "能看到 Claude 刚才在群里发过消息。" : "看不到群聊记录。" };
    }
    if (req.lastUserText.includes(`${current}${asked}`)) {
      if (req.afterToolOutput && req.lastTool?.name.endsWith("bot_group_ask")) return { kind: "text", text: "已经问过 Claude，他会在群里回复。" };
      const requestId = /requestId 为 ([\da-f]{64})/.exec(req.lastUserText)?.[1];
      // “他”没有点名，当前消息只提供请求编号。先按该编号查询可转问的群成员。
      if (requestId && !req.afterToolOutput) {
        return defaultScript({ ...req, lastUserText: `[[mcp: bot_peers ${JSON.stringify({ requestId })}]]` });
      }
      if (requestId && req.lastTool?.name.endsWith("bot_peers") && req.lastTool.output.includes(peerId) && req.lastTool.output.includes("Claude")) {
        return defaultScript({ ...req, afterToolOutput: false, lastUserText: `[[mcp: bot_group_ask ${JSON.stringify({ requestId, botId: peerId, text: question })}]]` });
      }
    }
    if (req.lastUserText.includes(`【来自 Claude 的群内提问】\n${returnQuestion}`)) return { kind: "text", text: "收到了，谢谢。" };
    return { kind: "text", text: "已收到群消息。" };
  }, claudeMockScript: (req) => {
    if (req.lastUserText.includes(`${current}${askBack}`)) {
      if (req.afterToolOutput) return { kind: "text", text: "我已经询问审核员。" };
      const name = "mcp__amo__bot_group_ask";
      const requestId = /requestId 为 ([\da-f]{64})/.exec(req.lastUserText)?.[1];
      if (requestId && req.tools.includes(name)) return { kind: "tool_use", name, input: { requestId, botId: reviewerId, text: returnQuestion } };
    }
    return { kind: "text", text: req.lastUserText.includes(`${forwarded}${question}`) ? "我在，收到审核员的消息了。" : earlier };
  } });
  const { page, app } = studio;
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  const base = { memory: "", workspaceId: null, enabled: true };
  const reviewer = await studio.api<StudioBot>("POST", "/api/bots", { ...base, profileId: "codex-mock", name: "审核员", purpose: "审核并回答团队问题。" });
  const peer = await studio.api<StudioBot>("POST", "/api/bots", { ...base, profileId: "claude-mock", name: "Claude", purpose: "复核并回答团队问题。" });
  peerId = peer.id;
  reviewerId = reviewer.id;
  const group = await studio.api<BotGroup>("POST", "/api/bot-groups", { name: "审核", memberIds: [reviewer.id, peer.id] });
  const url = `/api/bot-groups/${group.id}/posts`;
  const first = await studio.api<BotGroupPost>("POST", url, { id: "introduce", text: "请介绍一下你自己。", targetIds: [peer.id] });
  await page.getByTestId("bot-groups-nav").getByRole("button", { name: "审核", exact: true }).click();
  const chat = page.getByRole("region", { name: "Bot 团队" });
  await expect(chat.getByText(earlier, { exact: true })).toBeVisible({ timeout: 45_000 });
  const input = chat.getByRole("textbox", { name: "团队消息" });
  for (const [text, reply] of [[peek, "能看到 Claude 刚才在群里发过消息。"], [asked, "已经问过 Claude，他会在群里回复。"]] as const) {
    await input.fill(text);
    await chat.getByRole("button", { name: "发送团队消息" }).click();
    await expect(chat.getByText(reply, { exact: true })).toBeVisible({ timeout: 45_000 });
  }
  const post = chat.getByTestId("bot-group-post").filter({ hasText: "审核员 向 Claude 提问" });
  await expect(post).toHaveCount(1);
  await expect(post.getByText(question, { exact: true })).toBeVisible();
  await expect(post.getByText("我在，收到审核员的消息了。", { exact: true })).toBeVisible({ timeout: 45_000 });
  const [latest] = await studio.api<BotGroupPost[]>("GET", url);
  expect(latest).toMatchObject({ author: { botId: reviewer.id, botName: reviewer.name }, targetIds: [peer.id] });
  expect(latest?.replies[0]?.sessionId).toBe(first.replies[0]?.sessionId);
  await screenshot(app, "studio", "bots-group-peer-question", page);

  await studio.api<BotGroupPost>("POST", url, { id: "ask-in-return", text: askBack, targetIds: [peer.id] });
  const returned = chat.getByTestId("bot-group-post").filter({ hasText: "Claude 向 审核员 提问" });
  await expect(returned.getByText(returnQuestion, { exact: true })).toBeVisible({ timeout: 25_000 });
  await expect(returned.getByText("收到了，谢谢。", { exact: true })).toBeVisible({ timeout: 25_000 });
});

test("Bots allow peer collaboration by default, follow group mentions and receive private peer replies", async () => {
  let developerId = "";
  const own = studio = await launchStudio({ mockScript: (req) => {
    if (req.lastUserText.includes("请安排缺陷修复") && !req.afterToolOutput) {
      return defaultScript({ ...req, lastUserText: `[[mcp: bot_contact ${JSON.stringify({ botId: developerId, kind: "question", text: "这个缺陷能复现吗？请给出证据" })}]]` });
    }
    if (req.lastUserText.includes("【Bot 协作提问】")) return { kind: "text", text: "已复核并修复，回归通过。" };
    if (req.lastUserText.includes("【Bot 回信】")) return { kind: "text", text: "已收到开发搭档的回归结果。" };
    if (req.lastUserText.includes("【来自 开发搭档 的群内提问】")) return { kind: "text", text: "收到 @开发搭档 的复核，已归档结果。" };
    if (req.lastUserText.includes("【来自 测试搭档 的群内提问】")) return { kind: "text", text: "@测试搭档 我已看过缺陷。" };
    if (req.lastUserText.includes("【本条用户消息】\n请在群里分派")) return { kind: "text", text: "请 @开发搭档 核对这个缺陷。\n\n`@其他搭档`" };
    return { kind: "text", text: "正在联系开发搭档。" };
  } });
  const { page, app } = own;
  const base = { memory: "", workspaceId: null, enabled: true, profileId: "codex-mock", purpose: "核对并处理缺陷",
    preferences: { ...DEFAULT_BOT_PREFERENCES, allowPeerCollaboration: true } };
  const tester = await own.api<StudioBot>("POST", "/api/bots", { ...base, name: "测试搭档", preferences: DEFAULT_BOT_PREFERENCES });
  const developer = await own.api<StudioBot>("POST", "/api/bots", { ...base, name: "开发搭档" });
  const other = await own.api<StudioBot>("POST", "/api/bots", { ...base, name: "其他搭档" });
  developerId = developer.id;
  await openBotsWorkbench(page);
  await page.getByRole("button", { name: "管理 Bots", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  const settings = dialog.getByTestId("studio-bots-settings");
  await settings.getByRole("group", { name: "Bot 列表" }).getByRole("button", { name: tester.name, exact: true }).click();
  await settings.getByRole("navigation", { name: "Bot 设置分区" }).getByRole("button", { name: "访问与技能", exact: true }).click();
  const peerSetting = settings.getByRole("switch", { name: "允许机器人主动联系同伴" });
  await expect(peerSetting).toBeChecked();
  await peerSetting.uncheck();
  await expect.poll(async () => (await own.api<StudioBot[]>("GET", "/api/bots")).find((bot) => bot.id === tester.id)?.preferences?.allowPeerCollaboration).toBe(false);
  await peerSetting.check();
  await expect.poll(async () => (await own.api<StudioBot[]>("GET", "/api/bots")).find((bot) => bot.id === tester.id)?.preferences?.allowPeerCollaboration).toBe(true);
  await screenshot(app, "studio", "bots-peer-collaboration-setting", page);
  await dialog.getByRole("button", { name: "关闭设置" }).click();
  await page.getByRole("button", { name: "返回看板", exact: true }).click();
  const group = await own.api<BotGroup>("POST", "/api/bot-groups", { name: "缺陷协作", memberIds: [tester.id, developer.id, other.id] });
  const home = await own.api<Session>("POST", `/api/bots/${tester.id}/home`, {});
  await submitMessage(own, home.id, "请安排缺陷修复");
  await expect.poll(async () => (await own.api<BotRequest[]>("GET", `/api/bot-requests?sourceSessionId=${home.id}`))[0]?.result)
    .toBe("已复核并修复，回归通过。");
  const nav = page.getByTestId("bots-nav");
  await nav.getByRole("button", { name: tester.name, exact: true }).click();
  await expect(page.getByText("已收到开发搭档的回归结果。", { exact: true })).toBeVisible();
  await screenshot(app, "studio", "bots-private-question", page);

  const posts = `/api/bot-groups/${group.id}/posts`;
  await own.api("POST", posts, { id: "peer-mentions", text: "请在群里分派", targetIds: [tester.id] });
  await page.getByTestId("bot-groups-nav").getByRole("button", { name: group.name, exact: true }).click();
  const chat = page.getByRole("region", { name: "Bot 团队" });
  await expect(chat.getByRole("region", { name: "开发搭档的回复" }).getByText("@测试搭档 我已看过缺陷。", { exact: true })).toBeVisible();
  await expect(chat.getByRole("region", { name: "测试搭档的回复" }).getByText("收到 @开发搭档 的复核，已归档结果。", { exact: true })).toBeVisible();
  const records = await own.api<BotGroupPost[]>("GET", posts);
  expect(records).toHaveLength(3);
  expect(records[0]).toMatchObject({ rootPostId: "peer-mentions", targetIds: [tester.id], author: { botId: developer.id } });
  expect(records[1]).toMatchObject({ rootPostId: "peer-mentions", targetIds: [developer.id], author: { botId: tester.id } });
  await screenshot(app, "studio", "bots-autonomous-group-mention", page);
});

test("the group and Bot context menus apply their actions in the sidebar and settings", async () => {
  studio = await launchStudio({ taskSidebar: false });
  const { page, app } = studio;
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  const base = { purpose: "检查改动。", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true };
  const code = await studio.api<StudioBot>("POST", "/api/bots", { ...base, name: "代码审核员" });
  const regression = await studio.api<StudioBot>("POST", "/api/bots", { ...base, name: "回归审核员" });
  const build = await studio.api<StudioBot>("POST", "/api/bots", { ...base, name: "构建审核员" });
  const group = await studio.api<BotGroup>("POST", "/api/bot-groups", { name: "审核", memberIds: [code.id, regression.id] });
  const nav = page.getByTestId("bots-nav");
  const row = (name: string) => nav.getByRole("button", { name, exact: true });
  const groupActions = page.getByRole("menu", { name: "团队操作" });
  const botActions = page.getByRole("menu", { name: "Bot 操作" });
  const teamRow = (name: string) => page.getByTestId("bot-groups-nav").getByRole("button", { name, exact: true });

  await teamRow(group.name).click({ button: "right" });
  await screenshot(app, "studio", "bots-group-context", page);
  await groupActions.getByRole("menuitem", { name: "重命名" }).click();
  const renameGroup = page.getByRole("dialog", { name: "重命名团队" });
  await renameGroup.getByLabel("团队名称").fill("验收小组");
  await renameGroup.getByRole("button", { name: "保存" }).click();
  const renamedGroup = teamRow("验收小组");
  await renamedGroup.click({ button: "right" });
  await groupActions.getByRole("menuitem", { name: /管理成员/ }).click();
  const members = page.getByRole("dialog", { name: "管理团队成员" });
  await members.getByRole("checkbox", { name: build.name }).check();
  await members.getByRole("checkbox", { name: regression.name }).uncheck();
  await members.getByRole("button", { name: "保存团队" }).click();
  await expect(renamedGroup).toContainText("代码审核员、构建审核员");
  await renamedGroup.click({ button: "right" });
  await groupActions.getByRole("menuitem", { name: "标记为未读" }).click();
  await expect(renamedGroup.getByRole("img", { name: "未读" })).toBeVisible();
  await page.reload();
  await expect(renamedGroup.getByRole("img", { name: "未读" })).toBeVisible();
  await renamedGroup.click();
  await expect(renamedGroup.getByRole("img", { name: "未读" })).toHaveCount(0);

  await row(code.name).click({ button: "right" });
  await expect(botActions.getByRole("menuitem", { name: "复制工作目录" })).toBeEnabled();
  await screenshot(app, "studio", "bots-bot-context", page);
  await botActions.getByRole("menuitem", { name: "重命名" }).click();
  const renameBot = page.getByRole("dialog", { name: "重命名 Bot" });
  await renameBot.getByLabel("Bot 名称").fill("首席审核员");
  await renameBot.getByRole("button", { name: "保存" }).click();
  const renamedBot = row("首席审核员");
  await renamedBot.click({ button: "right" });
  await botActions.getByRole("menuitem", { name: "机器人设置…" }).click();
  await expect(page.getByRole("form", { name: "配置 首席审核员" })).toBeVisible();
  await page.getByRole("button", { name: "关闭设置" }).click();
  await renamedBot.click({ button: "right" });
  await botActions.getByRole("menuitem", { name: "暂停 Bot" }).click();
  await expect(renamedBot).toContainText("已暂停");
  await renamedBot.click({ button: "right" });
  await botActions.getByRole("menuitem", { name: "继续 Bot" }).click();
  await expect(renamedBot).not.toContainText("已暂停");
  await renamedBot.click({ button: "right" });
  await botActions.getByRole("menuitem", { name: "标记为未读" }).click();
  await expect(renamedBot.getByRole("img", { name: "未读" })).toBeVisible();
  await renamedBot.click({ button: "right" });
  await botActions.getByRole("menuitem", { name: /删除 Bot/ }).click();
  const deleteBot = page.getByRole("alertdialog", { name: "删除 Bot" });
  await deleteBot.getByRole("button", { name: "取消" }).click();
  await expect(renamedBot).toBeVisible();
  await renamedBot.click({ button: "right" });
  await botActions.getByRole("menuitem", { name: /删除 Bot/ }).click();
  await deleteBot.getByRole("button", { name: "删除" }).click();
  await expect(renamedBot).toHaveCount(0);
  await expect(renamedGroup).toContainText(build.name);
  expect((await studio.api<BotGroup[]>("GET", "/api/bot-groups"))[0]?.memberIds).toEqual([build.id]);

  await renamedGroup.click({ button: "right" });
  await groupActions.getByRole("menuitem", { name: /删除团队/ }).click();
  await page.getByRole("alertdialog", { name: "删除团队" }).getByRole("button", { name: "删除" }).click();
  await expect(renamedGroup).toHaveCount(0);
  await page.getByRole("button", { name: "返回看板", exact: true }).click();
  await expect(row(build.name)).toBeVisible();
});

test("the Bots section folds independently and remembers sorting and filters", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const nav = page.getByTestId("bots-nav");
  const fold = nav.getByRole("button", { name: "Bots", exact: true });
  const base = { purpose: "检查给定项目的日志和变更。", memory: "", profileId: "codex-mock", workspaceId: null, executionMode: "read-only" };
  const live = await studio.api<StudioBot>("POST", "/api/bots", { ...base, name: "Alpha", enabled: true });
  await studio.api<StudioBot>("POST", "/api/bots", { ...base, name: "Zeta", enabled: false });
  const { task: worker } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "回归工作者" });
  await page.route("**/api/bots/sidebar", (route) => route.fulfill({ json: { previews: { [live.id]: "已核对构建日志" }, workers: [{ botId: live.id, taskId: worker.id }] } }));
  const home = await studio.api<Session>("POST", `/api/bots/${live.id}/home`, {});
  await expect(page.locator(".nav-top").getByTestId("bots-nav")).toHaveCount(0);
  await expect(page.getByTestId("task-card").filter({ hasText: "Alpha" })).toHaveCount(0);
  await expect(page.getByTestId("scope-all")).toContainText("1");
  await expect(nav.getByRole("button", { name: "Alpha", exact: true })).toBeVisible();
  await expect(nav.getByText("已核对构建日志")).toBeVisible();
  await expect(nav.getByRole("button", { name: "回归工作者" })).toBeVisible();
  await screenshot(app, "studio", "bots-sidebar-expanded", page);
  await fold.click();
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await expect(nav.locator(".bot-nav-avatars .bot-avatar")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "全部任务", exact: true })).toBeVisible();
  await screenshot(app, "studio", "bots-sidebar-collapsed", page);
  await page.reload();
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await fold.click();
  await expect(nav.getByRole("button", { name: "Zeta", exact: true })).toBeVisible();
  await nav.getByRole("button", { name: "Zeta", exact: true }).press("Alt+ArrowUp");
  await expect(nav.locator(".bot-nav-profile").first()).toHaveAccessibleName("Zeta");
  await nav.getByRole("button", { name: "搜索 Bots" }).click();
  await nav.getByRole("textbox", { name: "搜索 Bots" }).fill("alpha");
  await expect(nav.getByRole("button", { name: "Zeta", exact: true })).toHaveCount(0);
  await nav.getByRole("button", { name: "清空 Bot 搜索" }).click();
  await expect(nav.getByRole("button", { name: "Zeta", exact: true })).toBeVisible();
  const controls = nav.getByRole("button", { name: "Bot 选项" });
  await controls.click();
  const options = page.getByRole("menu", { name: "Bot 选项" });
  await options.getByRole("menuitemcheckbox", { name: "隐藏已暂停的 Bots" }).click();
  await options.getByRole("menuitemcheckbox", { name: "隐藏休眠的工作者" }).click();
  await expect(nav.getByRole("button", { name: "Zeta", exact: true })).toHaveCount(0);
  await expect(nav.getByRole("button", { name: "回归工作者" })).toHaveCount(0);
  await options.getByRole("menuitem", { name: /排序方式/ }).press("ArrowRight");
  const sort = page.getByRole("menu", { name: "排序方式" });
  await expect(sort.getByRole("menuitemradio", { name: "手动" })).toBeFocused();
  await screenshot(app, "studio", "bots-sidebar-options", page);
  await sort.getByRole("menuitemradio", { name: "最近" }).click();
  await controls.click();
  await expect(options.getByRole("menuitem", { name: /排序方式/ })).toContainText("最近");
  await controls.click();
  await expect(options).toHaveCount(0);
  await nav.getByRole("button", { name: "Alpha", exact: true }).click();
  await expect(page.getByTestId("task-title")).toContainText("Alpha");
  await expect(nav.getByRole("button", { name: "Alpha", exact: true })).toHaveAttribute("aria-current", "true");

  await controls.click();
  await options.getByRole("menuitem", { name: "Bots 设置" }).click();
  const settings = page.getByTestId("studio-bots-settings");
  await expect(settings.getByRole("switch", { name: "启用 Bots" })).toBeChecked();
  await screenshot(app, "studio", "bots-settings-overview", page);
  await settings.getByRole("button", { name: "Alpha", exact: true }).click();
  await settings.getByRole("button", { name: "新建主聊天" }).click();
  const confirm = page.getByRole("alertdialog", { name: "新建主聊天" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "取消" }).click();
  expect((await studio.api<StudioBot[]>("GET", "/api/bots")).find((bot) => bot.id === live.id)?.homeSessionId).toBe(home.id);
  await settings.getByRole("button", { name: "通用设置", exact: true }).click();
  const askBeforeReset = settings.getByRole("switch", { name: "开始新的主聊天前询问" });
  await askBeforeReset.click();
  await expect(askBeforeReset).not.toBeChecked();
  await expect(askBeforeReset).toBeEnabled();
  await settings.getByRole("button", { name: "Alpha", exact: true }).click();
  await settings.getByRole("navigation", { name: "Bot 设置分区" }).getByRole("button", { name: "运行配置" }).click();
  await expect(settings.getByRole("group", { name: "权限", exact: true })).toHaveCount(0);
  await settings.getByRole("button", { name: "新建主聊天" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(settings).toHaveCount(0);
  const chats = await studio.api<Session[]>("GET", `/api/bots/${live.id}/chats`);
  expect(chats).toHaveLength(2);
  expect(chats.find((chat) => chat.id === home.id)?.options.permission).toBe("read-only");
  expect(chats.find((chat) => chat.id !== home.id)?.options.permission).toBe("read-only");

  await controls.click();
  await options.getByRole("menuitem", { name: "Bots 设置" }).click();
  await settings.getByRole("switch", { name: "启用 Bots" }).click();
  await expect(nav).toHaveCount(0);
  await expect(studio.api("POST", `/api/bots/${live.id}/requests`, { id: "while-off", text: "不会运行" })).rejects.toThrow("Bots 已关闭");
  await settings.getByRole("switch", { name: "启用 Bots" }).click();
  await expect(nav.getByRole("button", { name: "Alpha", exact: true })).toBeVisible();
  await expect(nav.getByRole("button", { name: "Zeta", exact: true })).toHaveCount(0);
});

test("the sidebar creates a blank Bot and previews templates, links and imported Markdown", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  let menu = await creationMenu(page);
  await screenshot(app, "studio", "bots-sidebar-create-menu", page);
  await menu.getByRole("menuitem", { name: "新建机器人" }).click();
  const blank = page.getByRole("dialog", { name: "新建机器人" });
  await expect(blank.getByRole("button", { name: "创建", exact: true })).toBeDisabled();
  await blank.getByLabel("名称").fill("文档复核");
  await blank.getByLabel("职责").fill("检查文档与示例的一致性。");
  await pickMockModel(blank);
  await screenshot(app, "studio", "bots-sidebar-create-blank", page);
  await blank.getByLabel("名称").press("Control+Enter");
  await expect(page.getByTestId("team-station").getByRole("heading", { name: "文档复核", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "返回看板", exact: true }).click();
  await expect(page.getByTestId("bots-nav").getByRole("button", { name: "文档复核", exact: true })).toBeVisible();

  menu = await creationMenu(page);
  await menu.getByRole("menuitem", { name: "浏览模板" }).click();
  const templates = page.getByRole("dialog", { name: "Bot 模板" });
  await screenshot(app, "studio", "bots-sidebar-templates", page);
  await templates.getByRole("button", { name: "发布与 CI" }).click();
  await templates.getByLabel("搜索模板").fill("分诊");
  await expect(templates.getByLabel("Bot 模板列表").getByRole("button")).toHaveCount(1);
  await templates.getByRole("button", { name: "使用模板" }).click();
  await expect(blank.getByLabel("名称")).toHaveValue("构建助手");
  await expect(blank.getByLabel("职责")).toHaveValue(/最早的实质失败/);
  await blank.getByRole("button", { name: "取消" }).click();

  menu = await creationMenu(page);
  await menu.getByRole("menuitem", { name: /导入机器人/ }).click();
  const share = page.getByRole("dialog", { name: "导入机器人" });
  await expect(share.getByRole("button", { name: "继续" })).toBeDisabled();
  await screenshot(app, "studio", "bots-sidebar-create-link", page);
  await share.getByLabel("分享链接").fill("http://127.0.0.1/bots/share/example");
  await share.getByRole("button", { name: "继续" }).click();
  await expect(share.getByRole("alert")).toContainText("请粘贴 Orca");
  await page.route("**/api/bots/import-link", async (route) => {
    expect(route.request().postDataJSON()).toEqual({ url: "https://app.orca.dev/bots/share/example" });
    await route.fulfill({ json: { name: "共享审核员", purpose: "读取变更记录。", memory: "优先检查回归。" } });
  });
  await share.getByLabel("分享链接").fill("https://app.orca.dev/bots/share/example");
  await share.getByRole("button", { name: "继续" }).click();
  await expect(blank.getByLabel("名称")).toHaveValue("共享审核员");
  await expect(blank.getByLabel("记忆")).toHaveValue("优先检查回归。");
  expect(await studio.api<StudioBot[]>("GET", "/api/bots")).toHaveLength(1);
  await blank.getByRole("button", { name: "取消" }).click();

  menu = await creationMenu(page);
  await menu.getByRole("menuitem", { name: /导入机器人/ }).click();
  const imported = page.getByRole("dialog", { name: "导入机器人" });
  const purpose = { name: "SOUL.md", mimeType: "text/markdown", buffer: Buffer.from("复核发布说明。") };
  const memory = { name: "记忆.txt", mimeType: "text/plain", buffer: Buffer.from("先核对版本号。") };
  await imported.getByLabel("本机文件").setInputFiles([memory, purpose]);
  await expect(imported.getByLabel(memory.name)).toHaveValue("memory");
  await imported.getByLabel(memory.name).selectOption("purpose");
  await expect(imported.getByRole("button", { name: "继续" })).toBeDisabled();
  await imported.getByLabel(memory.name).selectOption("memory");
  await screenshot(app, "studio", "bot-import-markdown", page);
  await imported.getByRole("button", { name: "继续" }).click();
  await expect(blank.getByLabel("职责")).toHaveValue("复核发布说明。");
  await expect(blank.getByLabel("记忆")).toHaveValue("先核对版本号。");
  await blank.getByLabel("名称").fill("发布复核");
  await pickMockModel(blank);
  await blank.getByRole("button", { name: "创建", exact: true }).click();
  await expect(page.getByTestId("team-station").getByRole("heading", { name: "发布复核", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "返回看板", exact: true }).click();
  await expect(page.getByTestId("bots-nav").getByRole("button", { name: "发布复核", exact: true })).toBeVisible();
});

test("a patrol files suggestions with clues on the Bot home page, where they can be adopted into a new chat or dismissed", async () => {
  const titles = ["补写发布说明", "清理过期的调试日志"];
  const patrols: string[] = [];
  const own = studio = await launchStudio({ mockScript: (req) => {
    if (req.afterToolOutput) return { kind: "text", text: "已提交建议。" };
    const text = req.lastUserText;
    if (!text.includes("【巡视线索】")) return { kind: "text", text: "好的。" };
    const title = titles[patrols.length] ?? "多余的建议";
    patrols.push(text);
    return defaultScript({ ...req, lastUserText: `[[mcp: bot_suggest ${JSON.stringify({ title, reason: `巡视时发现：${title}。`, action: `请${title}，改完告诉我改了哪些文件。`, links: ["studio/CHANGELOG.md", "https://example.com/release"] })}]]` });
  } });
  const { page, app } = own;
  const workspace = await project(own, "巡视项目");
  writeFileSync(join(own.workspace("巡视项目"), "draft.txt"), "draft\n", "utf8");
  const bot = await own.api<StudioBot>("POST", "/api/bots", { name: "巡视助手", purpose: "定期检查项目", memory: "", profileId: "codex-mock", workspaceId: workspace.id, enabled: true });
  const duty = await own.api<DutyState>("POST", "/api/duty/items", { title: "巡视助手 · 巡视", enabled: false, schedule: { every: 4 * 3600 }, action: { kind: "bot", botId: bot.id, prompt: "巡视一下项目。" } });
  const patrol = duty.items.find((item) => item.action.kind === "bot" && item.action.botId === bot.id && item.action.job !== "memory")!;
  const suggestions = () => own.api<{ id: string; title: string }[]>("GET", `/api/bots/${bot.id}/suggestions`);
  const ended = async () => (await own.api<DutyState>("GET", "/api/duty")).runs.filter((entry) => entry.itemId === patrol.id && entry.endedAt).length;
  // A run ends when the Bot's turn does; the next one may only start after that.
  const runPatrol = async () => {
    const before = await ended();
    await own.api("POST", `/api/duty/items/${patrol.id}/run`);
    await expect.poll(ended).toBe(before + 1);
  };
  for (const count of [1, 2]) {
    await runPatrol();
    await expect.poll(async () => (await suggestions()).length).toBe(count);
  }
  // The patrol message carries the clues the Host already had: here the project's uncommitted file, fenced as data.
  expect(patrols[0]).toContain("巡视一下项目。");
  expect(patrols[0]).toContain("draft.txt");
  expect(patrols[0]).toContain("<<<线索开始>>>");
  // The second patrol knows what is already waiting, so it does not file the same thing under another title.
  expect(patrols[1]).toContain(`- ${titles[0]}`);

  await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
  const home = page.getByTestId("bot-workspace");
  const section = home.locator("details").filter({ has: page.locator("summary", { hasText: "建议" }) });
  const adoptedRow = section.getByRole("listitem", { name: titles[0] });
  const dismissedRow = section.getByRole("listitem", { name: titles[1] });
  await expect(adoptedRow).toBeVisible();
  await expect(dismissedRow).toBeVisible();

  // Clicking a compact title opens the anchored resizable popover with full reason, action and links.
  await adoptedRow.click();
  const dialog = home.getByRole("dialog", { name: titles[0] });
  await expect(dialog).toContainText("巡视时发现：补写发布说明。");
  await expect(dialog).toContainText("studio/CHANGELOG.md");
  await expect(dialog).toContainText("请补写发布说明，改完告诉我改了哪些文件。");
  await screenshot(app, "studio", "bots-suggestions", page);

  await dismissedRow.click();
  const dismissDialog = home.getByRole("dialog", { name: titles[1] });
  await dismissDialog.getByRole("button", { name: "忽略", exact: true }).click();
  await expect(dismissedRow).toHaveCount(0);

  // After dismissing one, the popover stays open on the remaining suggestion; adopting sends it directly in a new chat.
  await expect(dialog).toBeVisible();
  const adoptedId = (await suggestions()).find((entry) => entry.title === titles[0])!.id;
  await dialog.getByRole("button", { name: "发到新聊天", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(home.locator(".bot-workspace-conversation")).toContainText("请补写发布说明，改完告诉我改了哪些文件。");
  await expect(home.locator(".bot-workspace-conversation")).toContainText("studio/CHANGELOG.md");
  await expect(home.locator(".bot-workspace-conversation")).toContainText("好的。");
  await screenshot(app, "studio", "bots-suggestion-adopted", page);
  expect(await suggestions()).toEqual([]);
  // A second adopt (another window, a late click) is refused instead of prefilling it again.
  await expect(own.api("POST", `/api/bots/${bot.id}/suggestions/${adoptedId}/adopt`)).rejects.toThrow(/已经采纳过了/);
  // A suggestion the person handled is not filed again on the next patrol, and the patrol is told so.
  patrols.length = 0;
  await runPatrol();
  expect(patrols).toHaveLength(1);
  expect(patrols[0]).toContain("两周内采纳或忽略过");
  expect(await suggestions()).toEqual([]);
});

test("a Bot's items show on its home page by what it needs from the person, who answers, comments, closes and reopens them", async () => {
  // Each request carries one marker; the Bot turns it into one item tool call.
  const calls: Record<string, string> = {
    "【记事项一】": `bot_item_add ${JSON.stringify({ title: "选发布通道", doneMeans: "新版本发到用户选的通道", status: "working" })}`,
    "【问用户】": `bot_item_set ${JSON.stringify({ item: 1, status: "needs_you", ask: { question: "这次发测试通道还是正式通道？", options: ["测试", "正式"] } })}`,
    "【记事项二】": `bot_item_add ${JSON.stringify({ title: "等 CI 跑完", status: "working", links: ["https://example.com/ci/47"] })}`,
    "【等外部】": `bot_item_set ${JSON.stringify({ item: 2, status: "waiting", waitNote: "等 CI #47 跑完，值守会叫醒我" })}`,
    "【记事项三】": `bot_item_add ${JSON.stringify({ title: "清理旧分支", description: "合并过的本地分支都可以删。" })}`,
    "【三等外部】": `bot_item_set ${JSON.stringify({ item: 3, status: "waiting", waitNote: "等同事确认哪些分支能删" })}`,
  };
  const answers: string[] = [];
  const own = studio = await launchStudio({ mockScript: (req) => {
    if (req.afterToolOutput) return { kind: "text", text: "记下了。" };
    const text = req.lastUserText;
    if (text.includes("我的回答")) { answers.push(text); return { kind: "text", text: "好的，按测试通道发。" }; }
    const marker = Object.keys(calls).find((key) => text.includes(key));
    return marker ? defaultScript({ ...req, lastUserText: `[[mcp: ${calls[marker]}]]` }) : { kind: "text", text: "好的。" };
  } });
  const { page, app } = own;
  const workspace = await project(own, "事项项目");
  const bot = await own.api<StudioBot>("POST", "/api/bots", { name: "发布助手", purpose: "帮我发版本", memory: "", profileId: "codex-mock", workspaceId: workspace.id, enabled: true });
  const items = () => own.api<{ number: number; status: string; reason?: string; comments: { by: string; text: string }[] }[]>("GET", `/api/bots/${bot.id}/items`);
  const item = async (number: number) => (await items()).find((entry) => entry.number === number);
  const steps: [string, () => Promise<unknown>][] = [
    ["【记事项一】", async () => (await item(1))?.status], ["【问用户】", async () => (await item(1))?.status],
    ["【记事项二】", async () => (await item(2))?.status], ["【等外部】", async () => (await item(2))?.status],
    ["【记事项三】", async () => (await item(3))?.status],
  ];
  const expected = ["working", "needs_you", "working", "waiting", "planned"];
  for (const [index, [marker, read]] of steps.entries()) {
    await own.api("POST", `/api/bots/${bot.id}/requests`, { id: `item-step-${index}`, text: `${marker} 照做。` });
    await expect.poll(read).toBe(expected[index]);
  }

  await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
  const home = page.getByTestId("bot-workspace");
  await home.getByTestId("bot-tab-home").click();
  const asking = home.getByRole("group", { name: "等你决定", exact: true });
  const working = home.getByRole("group", { name: "进行中", exact: true });
  const waiting = home.getByRole("group", { name: "等外部", exact: true });
  const ask = asking.getByRole("article", { name: "#1 选发布通道" });
  await expect(ask).toContainText("这次发测试通道还是正式通道？");
  await expect(ask).toContainText("新版本发到用户选的通道");
  await expect(waiting.getByRole("article", { name: "#2 等 CI 跑完" })).toContainText("等 CI #47 跑完，值守会叫醒我");
  await expect(working.getByRole("article", { name: "#3 清理旧分支" })).toContainText("计划中");
  await screenshot(app, "studio", "bots-items", page);

  // Picking an option sends it to the item's chat as the person's message; the item then counts as in progress.
  await ask.getByRole("button", { name: "回答 #1：测试", exact: true }).click();
  await expect(asking).toHaveCount(0);
  const answered = working.getByRole("article", { name: "#1 选发布通道" });
  await expect(answered).toBeVisible();
  await expect.poll(() => answers.length).toBe(1);
  expect(answers[0]).toContain("回答：测试");
  expect((await item(1))?.comments).toEqual([expect.objectContaining({ by: "person", text: "测试" })]);
  await answered.locator("summary", { hasText: "详情" }).click();
  await expect(answered).toContainText("1 条记录");
  await screenshot(app, "studio", "bots-item-answered", page);

  // A comment stays on the item for the Bot to read next time.
  const ci = waiting.getByRole("article", { name: "#2 等 CI 跑完" });
  await ci.locator("summary", { hasText: "详情" }).click();
  await expect(ci).toContainText("https://example.com/ci/47");
  await ci.getByRole("textbox", { name: "给 #2 留言", exact: true }).fill("CI 挂了就先别发");
  await ci.getByRole("button", { name: "给 #2 留言", exact: true }).click();
  await expect(ci).toContainText("CI 挂了就先别发");
  expect((await item(2))?.comments.at(-1)).toMatchObject({ by: "person", text: "CI 挂了就先别发" });

  // When the Bot moves an item to another group meanwhile, what the person was writing on it moves along.
  const branches = working.getByRole("article", { name: "#3 清理旧分支" });
  await branches.locator("summary", { hasText: "详情" }).click();
  await branches.getByRole("textbox", { name: "给 #3 留言", exact: true }).fill("远端的也删掉");
  await own.api("POST", `/api/bots/${bot.id}/requests`, { id: "item-step-move", text: "【三等外部】 照做。" });
  await expect.poll(async () => (await item(3))?.status).toBe("waiting");
  const moved = waiting.getByRole("article", { name: "#3 清理旧分支" });
  await expect(moved).toContainText("等同事确认哪些分支能删");
  await expect(moved.getByRole("textbox", { name: "给 #3 留言", exact: true })).toHaveValue("远端的也删掉");

  // Canceling is confirmed first and may say why; done and canceled items fold into 最近结束, and reopening brings one back.
  await moved.getByRole("button", { name: "标完成 #3", exact: true }).click();
  await ci.getByRole("button", { name: "取消 #2", exact: true }).click();
  await ci.getByRole("textbox", { name: "取消 #2 的原因", exact: true }).fill("这版不等 CI 了");
  await ci.getByRole("button", { name: "确认取消 #2", exact: true }).click();
  await expect(waiting).toHaveCount(0);
  const closed = home.locator("details.bot-item-closed");
  await closed.locator("> summary").click();
  await expect(closed.getByRole("article", { name: "#2 等 CI 跑完" })).toContainText("你取消了这版不等 CI 了");
  await screenshot(app, "studio", "bots-items-closed", page);
  await closed.getByRole("article", { name: "#3 清理旧分支" }).getByRole("button", { name: "重开 #3", exact: true }).click();
  await expect(working.getByRole("article", { name: "#3 清理旧分支" })).toBeVisible();
  expect((await item(3))?.status).toBe("planned");
  expect(await item(2)).toMatchObject({ status: "canceled", reason: "这版不等 CI 了" });
});

// Bot 持卡 step 5a (2026-12-11): 编辑项目 picks which Bots may hold the project's cards; none ticked means every Bot may.
test("编辑项目 saves which Bots may hold the project's cards and drops deleted ones", async () => {
  const own = studio = await launchStudio();
  const { page, app } = own;
  const workspace = await project(own, "bot-allow");
  const create = (name: string, enabled: boolean) => own.api<StudioBot>("POST", "/api/bots", { name, purpose: "接这个项目的卡", memory: "", profileId: "codex-mock", workspaceId: null, enabled });
  const reviewer = await create("审核员", true);
  const resting = await create("休息中", false);
  const gone = await create("已离开", true);
  await own.api("PATCH", `/api/workspaces/${workspace.id}`, { allowedBotIds: [reviewer.id, gone.id] });
  await own.api("DELETE", `/api/bots/${gone.id}`);
  const allowed = async () => (await own.api<StateSnapshot>("GET", "/api/state")).workspaces.find((w) => w.id === workspace.id)?.allowedBotIds;

  const open = async () => {
    await page.getByTestId("scope-ws-bot-allow").click({ button: "right" });
    await page.getByTestId("edit-project-item").click();
    return page.getByTestId("edit-project");
  };
  let edit = await open();
  const bots = edit.getByTestId("edit-project-bots");
  const box = (name: string) => bots.getByRole("checkbox", { name: new RegExp(name) });
  await expect(box("审核员")).toBeChecked();
  await expect(box("休息中")).not.toBeChecked();
  await expect(bots.locator("label").filter({ hasText: "休息中" })).toContainText("已停用");
  await expect(bots.getByRole("checkbox")).toHaveCount(2);
  await expect(bots).toContainText("名单里有 1 个已删除的 Bot，保存时去掉。");
  await box("休息中").check();
  await screenshot(app, "studio", "edit-project-bots", page);
  await edit.getByTestId("edit-project-save").click();
  await expect(edit).toHaveCount(0);
  expect([...(await allowed()) ?? []].sort()).toEqual([reviewer.id, resting.id].sort());

  // Unticking every Bot clears the list: the project goes back to taking any Bot.
  edit = await open();
  await box("审核员").uncheck();
  await box("休息中").uncheck();
  await expect(bots).not.toContainText("已删除");
  await edit.getByTestId("edit-project-save").click();
  await expect(edit).toHaveCount(0);
  expect(await allowed()).toBeUndefined();
});

test("a Bot's 工程笔记 are written in 角色与记忆, read in 文件, and its 待确认经验 wait on the memory tab", async () => {
  const own = studio = await launchStudio();
  const { page, app } = own;
  const alpha = await project(own, "lesson-alpha");
  const beta = await project(own, "lesson-beta");
  const bot = await own.api<StudioBot>("POST", "/api/bots", { name: "持卡助手", purpose: "接项目里的卡", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });

  // A new note: pick a project without one, write, save; the note then opens under its project's name.
  await openBotsWorkbench(page);
  await page.getByRole("button", { name: "管理 Bots", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  const settings = dialog.getByTestId("studio-bots-settings");
  await settings.getByRole("group", { name: "Bot 列表" }).getByRole("button", { name: bot.name, exact: true }).click();
  await settings.getByRole("navigation", { name: "Bot 设置分区" }).getByRole("button", { name: "角色与记忆", exact: true }).click();
  const nav = settings.getByRole("navigation", { name: "Bot 资料文件" });
  await nav.getByRole("button", { name: "新建工程笔记", exact: true }).click();
  const save = settings.getByRole("button", { name: "保存工程笔记", exact: true });
  await expect(save).toBeDisabled();
  await settings.getByRole("combobox", { name: "工程", exact: true }).selectOption({ label: alpha.name });
  await settings.getByLabel("工程笔记内容").fill("- 发版前先跑 npm run verify");
  await save.click();
  await expect(nav.getByRole("button", { name: alpha.name, exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(settings.getByText(`projects/${alpha.id}.md`)).toBeVisible();
  expect(await own.api<{ text: string }>("GET", `/api/bots/${bot.id}/project-notes/${alpha.id}`)).toEqual({ text: "- 发版前先跑 npm run verify" });
  // The project that has a note is no longer offered for a new one.
  await nav.getByRole("button", { name: "新建工程笔记", exact: true }).click();
  const options = settings.getByRole("combobox", { name: "工程", exact: true }).getByRole("option");
  await expect(options.filter({ hasText: beta.name })).toHaveCount(1);
  await expect(options.filter({ hasText: alpha.name })).toHaveCount(0);
  await nav.getByRole("button", { name: alpha.name, exact: true }).click();
  // A change made elsewhere (an accepted delivery's append) shows in an untouched editor.
  await own.api("PUT", `/api/bots/${bot.id}/project-notes/${alpha.id}`, { text: "- 发版前先跑 npm run verify\n- 改界面要截图", expected: "- 发版前先跑 npm run verify" });
  await expect(settings.getByLabel("工程笔记内容")).toHaveValue("- 发版前先跑 npm run verify\n- 改界面要截图");
  await screenshot(app, "studio", "bots-project-notes", page);
  await dialog.getByRole("button", { name: "关闭设置" }).click();

  await page.getByRole("button", { name: "返回看板", exact: true }).click();
  // The lessons themselves come from accepted deliveries (host tests cover that); here the list is served as it would be.
  const at = new Date().toISOString();
  let lessons: BotLesson[] = [
    { id: "l1", botId: bot.id, kind: "general", text: "交付前先跑一遍完整测试。", taskId: "t1", taskTitle: "修复登录", resultId: "r1", status: "open", createdAt: at, updatedAt: at },
    { id: "l2", botId: bot.id, kind: "project", text: "发布脚本只在值守目录跑。", workspaceIds: [alpha.id], taskTitle: "发布", resultId: "r2", reason: "工程笔记已满，请先整理再写入。", status: "open", createdAt: at, updatedAt: at },
    { id: "l3", botId: bot.id, kind: "promote", text: "改界面要截图", workspaceIds: [alpha.id, beta.id], status: "open", createdAt: at, updatedAt: at },
  ];
  lessons[0]!.text = "交付前必须运行完整测试。";
  lessons[0]!.existingNotes = [{ number: 3, line: "- 交付前禁止运行完整测试", source: "「旧版发布」· 2026-12-11" }];
  const settled: string[] = [];
  await page.route(`**/api/bots/${bot.id}/lessons**`, async (route) => {
    const request = route.request();
    if (request.method() === "GET") return route.fulfill({ json: lessons });
    const [, lessonId, action] = new URL(request.url()).pathname.match(/lessons\/([^/]+)\/(adopt|dismiss)$/) ?? [];
    settled.push(`${lessonId}:${action}`);
    lessons = lessons.filter((lesson) => lesson.id !== lessonId);
    return route.fulfill({ json: {} });
  });
  await page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true }).click();
  const home = page.getByTestId("bot-workspace");
  await home.getByTestId("bot-tab-memory").click();
  const section = home.locator("details").filter({ has: page.locator("summary", { hasText: "待确认经验" }) });
  await expect(section.locator("summary")).toContainText("3");
  const general = section.getByRole("article", { name: "待确认经验：通用" });
  const local = section.getByRole("article", { name: `待确认经验：本工程 · ${alpha.name}` });
  const promote = section.getByRole("article", { name: "待确认经验：建议提为通用" });
  await expect(general).toContainText("来自卡「修复登录」的交付 · 已验收");
  await expect(local).toContainText("工程笔记已满，请先整理再写入。");
  await expect(promote).toContainText(`${alpha.name}、${beta.name} 的工程笔记里都出现过`);
  await general.getByRole("button", { name: "替换原规则" }).click();
  await expect(general.getByRole("button", { name: "确认替换" })).toBeDisabled();
  await general.getByLabel("要替换的原规则").selectOption("3");
  await expect(general.getByRole("button", { name: "确认替换" })).toBeEnabled();
  await screenshot(app, "studio", "bots-lessons", page);
  await general.getByRole("button", { name: "取消" }).click();
  expect(settled).toEqual([]);
  await local.getByRole("button", { name: "写入工程笔记", exact: true }).click();
  await expect(page.getByText("已写入工程笔记")).toBeVisible();
  await general.getByRole("button", { name: "忽略本次建议", exact: true }).click();
  await expect(general).toHaveCount(0);
  await promote.getByRole("button", { name: "写入通用经验", exact: true }).click();
  await expect(promote.getByRole("button", { name: "确认写入通用经验" })).toBeDisabled();
  await promote.getByRole("button", { name: "取消" }).click();
  expect(settled).toEqual(["l2:adopt", "l1:dismiss"]);
  await promote.getByRole("button", { name: "写入通用经验", exact: true }).click();
  await promote.getByLabel("通用内容").fill("改界面要截图");
  await promote.getByRole("button", { name: "确认写入通用经验" }).click();
  await expect(section).toHaveCount(0);
  expect(settled).toEqual(["l2:adopt", "l1:dismiss", "l3:adopt"]);
  await page.unroute(`**/api/bots/${bot.id}/lessons**`);

  // 文件 lists the notes under projects/, by project name, searchable by content.
  await home.getByTestId("bot-tab-memory").click();
  await home.getByText("资料文件", { exact: true }).click();
  const files = home.getByRole("region", { name: "Bot 文件" });
  await files.getByRole("button", { name: "projects", exact: true }).click();
  await files.getByRole("button", { name: alpha.name, exact: true }).click();
  await expect(files.getByRole("region", { name: "文件预览" })).toContainText("改界面要截图");
  const fileSearch = files.getByRole("searchbox", { name: "搜索文件名或内容" });
  await fileSearch.fill("值守目录");
  await expect(files.getByText("没有匹配的文件。")).toBeVisible();
  await fileSearch.fill(alpha.name);
  await expect(files.getByRole("button", { name: alpha.name, exact: true })).toBeVisible();
  await fileSearch.fill("npm run verify");
  await expect(files.getByRole("button", { name: alpha.name, exact: true })).toBeVisible();
  await screenshot(app, "studio", "bots-files-projects", page);
});
