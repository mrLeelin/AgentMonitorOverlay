import { launchFocusApproval } from "../support/focus-approval.js";
import { applySkinOption } from "../support/settings.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { BotRequest, Session, SessionItem, StateSnapshot, StudioBot, Task, Workspace } from "@amo-studio/protocol";
import { defaultScript } from "@amo-studio/testkit";
import { launchStudio, screenshot, windowState, type Studio } from "../support/studio.js";

let studio: Studio | undefined;

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

const focusIgnore = (s: Studio) => s.app.evaluate(() => (globalThis as { __amoFocusIgnore?: boolean }).__amoFocusIgnore);

test("Focus cycles running sessions on repeated clicks", async () => {
  studio = await launchStudio({ mockScript: () => ({ kind: "text", text: "完成", waitMs: 20000 }) });
  const { page, app, api } = studio;
  const ws = await api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const opened = app.waitForEvent("window");
  await page.getByRole("button", { name: "更多工具" }).click();
  await page.getByRole("button", { name: /^Focus/ }).click();
  const focus = await opened;
  const pill = focus.getByTestId("focus-running");
  for (const [i, title] of ["检查资源", "检查配置"].entries()) {
    await api("POST", "/api/tasks", { title, workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: title } });
    await expect(pill).toHaveText("运行中 " + (i + 1));
  }
  await screenshot(app, "studio", "focus-running-cycle", focus, "focus");
  const jump = async (title: string) => {
    await pill.click();
    await expect(page.getByTestId("task-title")).toHaveText(title);
  };
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(settings).toBeVisible();
  await jump("检查配置");
  await expect(settings).toBeHidden();
  await screenshot(app, "studio", "focus-jump-dismiss-settings", page);
  await page.keyboard.press("Control+n");
  const quick = page.getByRole("dialog", { name: "快速新任务" });
  await expect(quick).toBeVisible();
  await jump("检查资源");
  await expect(quick).toBeHidden();
  await jump("检查配置");
  await focus.waitForTimeout(3100);
  await jump("检查配置");
  await jump("检查资源");
});

test("Focus follows a drag without entering Windows' native window move", async () => {
  studio = await launchFocusApproval();
  const { app, page, dataDir } = studio;
  const opened = app.waitForEvent("window");
  await page.getByRole("button", { name: "更多工具" }).click();
  await page.getByRole("button", { name: /^Focus/ }).click();
  const focus = await opened;
  const fold = focus.getByTestId("focus-compact");
  await fold.click();
  const head = focus.locator(".focus-head");
  await expect(head).not.toHaveCSS("-webkit-app-region", "drag");

  const bounds = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("#focus"))!.getBounds());
  const cursor = (x: number, y: number) => app.evaluate((_electron, point) => {
    (globalThis as { __amoTestCursor?: { x: number; y: number } }).__amoTestCursor = point;
  }, { x, y });
  const activationPress = () => app.evaluate(() => (globalThis as { __amoFocusDragPress?: () => void }).__amoFocusDragPress?.());
  const savedPosition = () => JSON.parse(readFileSync(join(dataDir, "shell-prefs.json"), "utf8")).focusPos;
  const drag = async (x: number, y: number, name: string, moves = true) => {
    const before = await bounds();
    const savedBefore = savedPosition();
    await cursor(before.x + x, before.y + y);
    await activationPress();
    expect((await windowState(app, "focus")).focusable).toBe(moves);
    await focus.mouse.move(x, y);
    await focus.mouse.down();
    await expect.poll(bounds).toEqual(before);
    // The hidden window starts at the Windows lower coordinate limit under fractional DPI. Move towards zero.
    await cursor(before.x + x + 48, before.y + y + 72);
    await focus.mouse.move(x + 48, y + 72);
    const target = moves ? { x: before.x + 48, y: before.y + 72 } : { x: before.x, y: before.y };
    await expect.poll(bounds).toMatchObject(target);
    const expected = await bounds();
    // The first drag sets the intended 380×560 size, rounded to physical pixels.
    if (moves) {
      expect(Math.abs(expected.width - 380)).toBeLessThanOrEqual(1);
      expect(Math.abs(expected.height - 560)).toBeLessThanOrEqual(1);
    } else expect(expected).toEqual(before);
    expect(savedPosition()).toEqual(savedBefore);
    if (moves) await screenshot(app, "studio", name, focus, "focus");
    await focus.mouse.up();
    await cursor(before.x + x + 80, before.y + y - 80);
    await focus.mouse.move(x + 80, y - 80);
    await expect.poll(bounds).toEqual(expected);
    await expect.poll(savedPosition).toEqual(moves ? { x: expected.x, y: expected.y } : savedBefore);
    expect(await windowState(app, "focus")).toMatchObject({ focusable: false, anyFocused: false, onScreen: false });
  };

  const handlePoint = () => head.evaluate((el) => {
    const header = el.getBoundingClientRect();
    const spacer = el.querySelector(".spacer")!.getBoundingClientRect();
    return { x: Math.round(spacer.x + spacer.width / 2 - header.x), y: Math.round(header.height / 2) };
  });
  const dragHead = async (name: string, moves = true) => {
    const { x, y } = (await head.boundingBox())!;
    const point = await handlePoint();
    await drag(Math.round(x + point.x), Math.round(y + point.y), name, moves);
  };
  await dragHead("focus-drag-compact");
  await fold.click();
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  await studio.api("POST", "/api/tasks", {
    title: "测试 Focus 拖动",
    workspaceId: ws.id,
    firstSession: { profileId: "codex-mock", text: "[[shell: cmd /c echo drag]]" },
  });
  await expect(focus.getByTestId("focus-entry")).toBeVisible();
  await head.click({ button: "right", position: await handlePoint() });
  await focus.getByTestId("focus-menu-move").click();
  const move = focus.getByTestId("focus-move");
  await expect(move).not.toHaveCSS("-webkit-app-region", "drag");
  const frame = (await move.boundingBox())!;
  await drag(Math.round(frame.x + 10), Math.round(frame.y + 10), "focus-drag-move-mode");
  const done = (await focus.getByTestId("focus-move-done").boundingBox())!;
  const beforeDone = await bounds();
  await cursor(beforeDone.x + done.x + done.width / 2, beforeDone.y + done.y + done.height / 2);
  await activationPress();
  expect((await windowState(app, "focus")).focusable).toBe(false);
  await focus.getByTestId("focus-move-done").click();
  await expect(move).toHaveCount(0);

  await head.click({ button: "right", position: await handlePoint() });
  await focus.getByTestId("focus-menu-lock").click();
  await focus.getByTestId("focus-menu-close").click();
  await dragHead("", false);
});

test("Focus keeps a mention and the callback on the originating task", async () => {
  studio = await launchStudio({ mockScript: (req) => {
    if (req.afterToolOutput && req.lastTool?.name.includes("bot_ask")) return { kind: "text", text: "已发给小鲸鱼。" };
    const mention = /mentionId 为 ([\w-]+)/.exec(req.lastUserText);
    if (mention) return defaultScript({ ...req, lastUserText: `[[mcp: bot_ask ${JSON.stringify({ mentionId: mention[1], text: "你现在在做什么？" })}]]` });
    if (req.lastUserText.includes("【Bot 来信】")) return { kind: "text", text: "我现在空闲。", waitMs: 3500 };
    if (req.lastUserText.includes("【Bot 回信】")) return { kind: "text", text: "小鲸鱼说它现在空闲。", waitMs: 3500 };
    return defaultScript(req);
  } });
  const { page, app, api } = studio;
  const opened = app.waitForEvent("window");
  await page.getByRole("button", { name: "更多工具" }).click();
  await page.getByRole("button", { name: /^Focus/ }).click();
  const focus = await opened;
  const panel = focus.getByTestId("focus-panel");
  const needs = focus.getByTestId("focus-needs");
  const badge = () => app.evaluate(() => (globalThis as { __amoTaskbarBadge?: { count: number } }).__amoTaskbarBadge?.count);
  await expect(needs).toHaveText("没有待处理");
  const bot = await api<StudioBot>("POST", "/api/bots", { name: "小鲸鱼", purpose: "回答问题", memory: "", profileId: "codex-mock", workspaceId: null, enabled: true });
  const { task, session } = await api<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "和小鲸鱼聊天", firstSession: { profileId: "codex-mock" } });
  await api("PATCH", `/api/tasks/${task.id}`, { column: "doing" });
  const taskCard = page.locator('[data-column="doing"]').getByTestId("task-card").filter({ hasText: task.title });
  const source = async () => (await api<StateSnapshot>("GET", "/api/state")).sessions.find((s) => s.id === session.id);
  await api("POST", `/api/bots/${bot.id}/mentions`, { id: "focus-bot-mention", text: "你在干嘛？", sourceSessionId: session.id, destination: "home" });
  await expect.poll(async () => (await api<BotRequest[]>("GET", "/api/bot-requests"))[0]?.status, { timeout: 15_000 }).toBe("running");
  await expect.poll(source).toMatchObject({ status: "idle", botConversation: true });
  await expect(panel).toContainText("运行中 1");
  await expect(focus.getByTestId("focus-working-entry")).toHaveCount(1);
  await expect(focus.getByTestId("focus-working-entry")).toContainText(task.title);
  await expect(focus.getByTestId("focus-bots")).toHaveCount(0);
  await expect(needs).toHaveText("没有待处理");
  await expect.poll(source).toMatchObject({ status: "running", botConversation: true });
  await expect(taskCard).toContainText("运行中");
  await expect(focus.getByTestId("focus-working")).toContainText(task.title, { timeout: 2500 });
  await expect(panel).toContainText("运行中 1");
  await screenshot(app, "studio", "focus-bot-reply-running", focus, "focus");
  await expect.poll(source).toMatchObject({ status: "idle", botConversation: true });
  await expect(panel).toContainText("运行中 0");
  await expect(focus.getByTestId("focus-working")).toHaveCount(0);
  await expect.poll(async () => (await api<SessionItem[]>("GET", `/api/sessions/${session.id}/items`)).some((item) => item.type === "agent" && item.markdown === "小鲸鱼说它现在空闲。")).toBe(true);
  await focus.reload();
  await expect(needs).toHaveText("没有待处理");
  await expect(focus.getByTestId("focus-history-toggle")).toHaveCount(0);
  await expect.poll(badge).toBe(0);
  await screenshot(app, "studio", "focus-bot-chats", focus, "focus");

  await api("POST", `/api/sessions/${session.id}/messages`, { text: "继续检查普通任务 [[wait]]" });
  await expect(panel).toContainText("运行中 1");
  await expect(focus.getByTestId("focus-working")).toContainText("和小鲸鱼聊天");
  await expect(needs).toHaveText("需要你 1", { timeout: 15_000 });
  await expect(focus.getByTestId("focus-entry")).toHaveAttribute("data-review", "true");
  await expect.poll(badge).toBe(1);
});

test("Focus follows the active Studio skin and keeps its settings on right-click", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const opened = app.waitForEvent("window");
  await page.getByRole("button", { name: "更多工具" }).click();
  await page.getByRole("button", { name: /^Focus/ }).click();
  const focus = await opened;
  await expect(focus.getByTestId("focus-needs")).toHaveText("没有待处理");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  const menu = focus.getByTestId("focus-menu");
  // Focus's 2026-12-16 header removed the sun. Studio changes skins for both windows.
  await dialog.getByRole("tab", { name: "外观皮肤" }).click();
  for (const [skin, theme] of [["default-light", "light"], ["default", "dark"]] as const) {
    const option = dialog.getByTestId("skin-card-" + skin);
    await option.click();
    await expect(option).toHaveAttribute("aria-pressed", "true");
    await dialog.getByTestId("skin-save").click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(focus.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(menu).toHaveCount(0);
    await screenshot(app, "studio", "focus-theme-" + theme, focus, "focus");
    await focus.getByTestId("focus-compact").click({ button: "right" });
    await expect(menu.getByTestId("focus-menu-lock")).toBeVisible();
    await expect(focus.locator("html")).toHaveAttribute("data-theme", theme);
    await focus.getByTestId("focus-menu-close").click();
  }
  await focus.reload();
  await page.reload();
  await expect(focus.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(focus.getByTestId("focus-needs")).toHaveText("没有待处理");
});

test("Focus lists what needs me, approves in place and opens the workbench", async () => {
  studio = await launchFocusApproval();
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const { session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "掉落表校验",
    workspaceId: ws.id,
    firstSession: { profileId: "codex-mock", text: "[[shell: cmd /c echo focus-approved]]" },
  });

  // Tests start with Focus off; turn it on from the top bar.
  const toggle = page.getByTestId("focus-toggle");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  const opened = app.waitForEvent("window");
  await page.getByRole("button", { name: "更多工具" }).click();
  await toggle.click();
  const focus = await opened;
  await expect(toggle).toHaveAttribute("aria-pressed", "true");

  // Red line 7 and the window's nature: off-screen, never focused, not focusable, on top.
  await expect.poll(() => windowState(app, "focus")).toMatchObject({ visible: true, onScreen: false, anyFocused: false, focusable: false, alwaysOnTop: true });

  // The pending approval shows up, opened, with the command.
  await expect(focus.getByTestId("focus-needs")).toHaveText("需要你 1", { timeout: 30_000 });
  const entry = focus.getByTestId("focus-entry");
  await expect(entry).toHaveCount(1);
  await expect(entry).toContainText("掉落表校验");
  await expect(entry).toContainText("待批准");
  await expect(focus.getByTestId("focus-snippet")).toContainText("cmd /c echo focus-approved");

  // The whole panel takes clicks (the window's shape is the panel; the rest lets clicks through by itself).
  await focus.getByTestId("focus-panel").hover();
  await focus.mouse.move(5, 5);
  expect(await focusIgnore(studio)).toBe(false);
  await screenshot(app, "stage-3", "S3-07-focus", focus, "focus");

  // The header count opens the first pending session even while compact and passing other clicks through.
  await focus.getByTestId("focus-compact").click();
  await focus.getByTestId("focus-compact").click({ button: "right" });
  await focus.getByTestId("focus-menu-through").click();
  await focus.getByTestId("focus-menu-close").click();
  const needs = focus.getByRole("button", { name: "需要你 1", exact: true });
  await expect(needs).not.toHaveCSS("-webkit-app-region", "drag");
  await needs.hover();
  await expect.poll(() => focusIgnore(studio!)).toBe(false);
  await screenshot(app, "studio", "focus-needs-compact", focus, "focus");
  await needs.click();
  await expect(page.getByTestId("task-title")).toHaveText("掉落表校验");
  await expect(page.getByTestId("approval").first()).toHaveAttribute("data-state", "pending");

  // Approve in place.
  await focus.getByTestId("focus-compact").click();
  await focus.getByRole("button", { name: "批准", exact: true }).click();
  await expect(page.getByTestId("approval").first()).toHaveAttribute("data-state", "accepted");
  await expect(focus.getByTestId("focus-needs")).toHaveText("没有待处理", { timeout: 30_000 });
  await expect(focus.getByTestId("focus-entry")).toHaveCount(0);
  await expect
    .poll(async () => (await studio!.api<StateSnapshot>("GET", "/api/state")).sessions.find((s) => s.id === session.id)?.status, { timeout: 30_000 })
    .not.toBe("awaiting-approval");

  // Turning it off closes the window.
  const closed = focus.waitForEvent("close");
  await page.getByRole("button", { name: "更多工具" }).click();
  await toggle.click();
  await closed;
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  expect((await windowState(app)).anyFocused).toBe(false);
});

test("Focus shows a Codex async question at once, while the model is still working (stage 13)", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const opened = app.waitForEvent("window");
  await page.getByRole("button", { name: "更多工具" }).click();
  await page.getByRole("button", { name: /^Focus/ }).click();
  const focus = await opened;
  await expect(focus.getByTestId("focus-needs")).toHaveText("没有待处理", { timeout: 30_000 });

  // request_user_input_async: the model asks, then goes on for about three seconds ([[slow]]).
  const { session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "季节",
    workspaceId: ws.id,
    firstSession: { profileId: "codex-mock", text: "[[ask-async]] [[slow]] 问我一个" },
  });
  await expect(focus.getByTestId("focus-needs")).toHaveText("需要你 1", { timeout: 30_000 });
  await expect(focus.getByTestId("focus-snippet")).toContainText("你最喜欢哪个季节？");
  // Before stage 13 this waited for the end of the turn; now the turn is still running.
  const items = await studio.api<SessionItem[]>("GET", `/api/sessions/${session.id}/items`);
  expect(items.some((i) => i.type === "turn" && i.state === "running")).toBe(true);
  await screenshot(app, "stage-13", "S13-C-focus-async-question", focus, "focus");
  // When the turn ends the question is still open: still waiting for the person.
  await expect.poll(async () => (await studio!.api<SessionItem[]>("GET", `/api/sessions/${session.id}/items`)).some((i) => i.type === "turn" && i.state === "running"), { timeout: 30_000 }).toBe(false);
  await expect(focus.getByTestId("focus-needs")).toHaveText("需要你 1");
});

test("Focus: the robot dances until looked at; 「Focus 设置」 moves, locks, lets clicks through and hides it (S14-J/K)", async () => {
  studio = await launchFocusApproval();
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const toggle = page.getByTestId("focus-toggle");
  const opened = app.waitForEvent("window");
  await page.getByRole("button", { name: "更多工具" }).click();
  await toggle.click();
  const focus = await opened;
  await expect(focus.getByTestId("focus-needs")).toHaveText("没有待处理", { timeout: 30_000 });
  await expect(focus.getByTestId("focus-bot")).toHaveCount(0);

  // Something needs the person: the panel glows and the robot pops up above it.
  await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "机器人提醒",
    workspaceId: ws.id,
    firstSession: { profileId: "codex-mock", text: "[[shell: cmd /c echo bot]]" },
  });
  await expect(focus.getByTestId("focus-needs")).toHaveText("需要你 1", { timeout: 30_000 });
  const bot = focus.getByTestId("focus-bot");
  await expect(bot).toBeVisible();
  await expect(bot).toContainText("1 件事");
  await expect(bot).not.toContainText("完成待审核");
  await expect(bot).toHaveClass(/alert/);
  await expect(focus.getByTestId("focus-panel")).toHaveClass(/alerting/);
  await screenshot(app, "stage-14", "S14-J-focus-robot", focus, "focus");

  // The robot opens what needs the person, and leaves: it has been seen (it still needs them).
  await bot.click();
  await expect(page.getByTestId("task-title")).toHaveText("机器人提醒");
  await expect(bot).toHaveCount(0);
  await expect(focus.getByTestId("focus-panel")).not.toHaveClass(/alerting/);
  await expect(focus.getByTestId("focus-needs")).toHaveText("需要你 1");

  // The app's icon at the front brings the main window forward, where it is.
  const shown = () => app.evaluate(() => (globalThis as { __amoMainShown?: number }).__amoMainShown ?? 0);
  const before = await shown();
  await focus.getByTestId("focus-home").click();
  await expect.poll(shown).toBe(before + 1);
  await expect(page.getByTestId("task-title")).toHaveText("机器人提醒");
  // So does the name next to it: the two are one button (2026-10-19).
  await focus.getByTestId("focus-home").getByText("Focus", { exact: true }).click();
  await expect.poll(shown).toBe(before + 2);
  await focus.getByTestId("focus-home").hover();
  await screenshot(app, "stage-18", "S18-focus-home", focus, "focus");

  // The fold button says what it does.
  const fold = focus.getByTestId("focus-compact");
  await expect(fold).toHaveAccessibleName("收起成一行");
  await fold.click();
  await expect(fold).toHaveAccessibleName("展开会话列表");
  await expect(focus.getByTestId("focus-entry")).toHaveCount(0);
  await fold.click();

  // The window is only what Focus draws: its shape follows the panel.
  const shape = () => app.evaluate(() => (globalThis as { __amoFocusShape?: Array<{ x: number; y: number; width: number; height: number }> }).__amoFocusShape ?? []);
  await expect.poll(async () => (await shape()).length).toBeGreaterThan(0);
  const panelOnly = (await shape()).reduce((a, r) => a + r.width * r.height, 0);
  expect(panelOnly).toBeLessThan(380 * 560);
  expect(await focusIgnore(studio)).toBe(false);

  // Right-click: 「Focus 设置」, a box with ×; the window's shape grows to take it.
  await focus.getByTestId("focus-entry").click({ button: "right" });
  const menu = focus.getByTestId("focus-menu");
  await expect(menu).toBeVisible();
  await expect(menu.locator(".focus-pop-row")).toHaveCount(8);
  for (const label of ["移动位置", "锁定位置", "点击穿透", "收起成一行", "机器人动作测试", "打开 Studio 主窗口", "隐藏 Focus"]) await expect(menu).toContainText(label);
  await expect.poll(async () => (await shape()).reduce((a, r) => a + r.width * r.height, 0)).toBeGreaterThan(panelOnly);
  await screenshot(app, "stage-14", "S14-J-focus-menu", focus, "focus");
  await focus.getByTestId("focus-menu-close").click();
  await expect(menu).toHaveCount(0);

  // 移动位置: an action — the box closes and a drag frame covers the panel until 完成.
  await focus.getByTestId("focus-compact").click({ button: "right" });
  await focus.getByTestId("focus-menu-move").click();
  await expect(menu).toHaveCount(0);
  await expect(focus.getByTestId("focus-move")).toBeVisible();
  await expect.poll(() => windowState(app, "focus")).toMatchObject({ focusable: false });
  await screenshot(app, "stage-14", "S14-J-focus-move", focus, "focus");
  await focus.getByTestId("focus-move-done").click();
  await expect(focus.getByTestId("focus-move")).toHaveCount(0);
  await expect.poll(() => windowState(app, "focus")).toMatchObject({ focusable: false, anyFocused: false });

  // 锁定位置: a switch — the box stays open; shown in the head, moving is off; remembered after a reload.
  await focus.getByTestId("focus-compact").click({ button: "right" });
  await focus.getByTestId("focus-menu-lock").click();
  await expect(menu).toBeVisible();
  await expect(focus.getByTestId("focus-menu-lock")).toHaveAttribute("aria-checked", "true");
  await expect(focus.getByTestId("focus-menu-move")).toBeDisabled();
  await expect(focus.getByTestId("focus-panel")).toHaveAttribute("data-locked", "true");
  await expect(focus.getByTestId("focus-locked")).toBeVisible();
  await focus.reload();
  await expect(focus.getByTestId("focus-locked")).toBeVisible({ timeout: 30_000 });
  await focus.getByTestId("focus-compact").click({ button: "right" });
  await expect(focus.getByTestId("focus-menu-lock")).toHaveAttribute("aria-checked", "true");
  await focus.getByTestId("focus-menu-lock").click();
  await expect(focus.getByTestId("focus-locked")).toHaveCount(0);

  // 点击穿透: once the box closes, clicks fall through Focus except on its buttons.
  await focus.getByTestId("focus-menu-through").click();
  await expect(focus.getByTestId("focus-menu-through")).toHaveAttribute("aria-checked", "true");
  expect(await focusIgnore(studio)).toBe(false);
  await focus.getByTestId("focus-menu-close").click();
  await expect(focus.getByTestId("focus-passthrough")).toBeVisible();
  await expect.poll(() => focusIgnore(studio!)).toBe(true);
  await screenshot(app, "stage-14", "S14-K-focus-passthrough", focus, "focus");
  await focus.getByTestId("focus-compact").click({ button: "right" });
  await focus.getByTestId("focus-menu-through").click();
  await expect(focus.getByTestId("focus-passthrough")).toHaveCount(0);

  // 主窗口回到屏幕中央 (2026-10-19): the main window, at its size, in the middle of the display Focus is on (tests only
  // record where: their windows stay off-screen).
  await focus.getByTestId("focus-menu-center").click();
  const centred = await expect
    .poll(() => app.evaluate(() => (globalThis as { __amoMainCentered?: { x: number; y: number; width: number; height: number; display: { x: number; y: number; width: number; height: number } } }).__amoMainCentered ?? null))
    .not.toBeNull()
    .then(() => app.evaluate(() => (globalThis as { __amoMainCentered?: { x: number; y: number; width: number; height: number; display: { x: number; y: number; width: number; height: number } } }).__amoMainCentered!));
  expect(Math.abs(centred.x + centred.width / 2 - (centred.display.x + centred.display.width / 2))).toBeLessThanOrEqual(1);
  expect(Math.abs(centred.y + centred.height / 2 - (centred.display.y + centred.display.height / 2))).toBeLessThanOrEqual(1);
  expect(centred.width).toBeLessThanOrEqual(centred.display.width);
  await focus.getByTestId("focus-compact").click({ button: "right" });

  // 隐藏 Focus: the window goes, the top bar button follows.
  const closed = focus.waitForEvent("close");
  await focus.getByTestId("focus-menu-hide").click();
  await closed;
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  expect((await windowState(app)).anyFocused).toBe(false);
});

test("Focus: a click Chromium dropped (it came with WM_MOUSEACTIVATE, the page never saw it) is given back (2026-10-15)", async () => {
  studio = await launchFocusApproval();
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const opened = app.waitForEvent("window");
  await page.getByRole("button", { name: "更多工具" }).click();
  await page.getByRole("button", { name: /^Focus/ }).click();
  const focus = await opened;
  const created = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "丢掉的点击",
    workspaceId: ws.id,
    firstSession: { profileId: "codex-mock", text: "[[shell: cmd /c echo lost]]" },
  });
  const approve = focus.getByRole("button", { name: "批准", exact: true });
  await expect(approve).toBeVisible({ timeout: 30_000 });

  // Windows sent WM_MOUSEACTIVATE as the button went down over 批准 and Chromium dropped the press; it came up.
  const box = (await approve.boundingBox())!;
  const zoom = await focus.evaluate(() => window.outerWidth / window.innerWidth || 1);
  await app.evaluate(({ BrowserWindow }, at) => {
    const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes("#focus"))!;
    const b = win.getContentBounds();
    const g = globalThis as { __amoTestCursor?: { x: number; y: number }; __amoFocusClicks?: { activated(at: unknown): void; released(): void; pointer(): unknown } };
    g.__amoTestCursor = { x: b.x + at.x, y: b.y + at.y };
    g.__amoFocusClicks!.activated(g.__amoFocusClicks!.pointer());
    g.__amoFocusClicks!.released();
  }, { x: Math.round((box.x + box.width / 2) * zoom), y: Math.round((box.y + box.height / 2) * zoom) });
  await expect(approve).toHaveCount(0, { timeout: 15_000 });
  await expect.poll(async () => (await studio!.api<StateSnapshot>("GET", "/api/state")).sessions.find((s) => s.id === created.session.id)?.status, { timeout: 30_000 }).not.toBe("awaiting-approval");
});

test("Focus: 「机器人动作测试」 plays the robot's moods; the angry one flies in its own window until clicked (2026-10-15)", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const opened = app.waitForEvent("window");
  await page.getByRole("button", { name: "更多工具" }).click();
  await page.getByRole("button", { name: /^Focus/ }).click();
  const focus = await opened;
  await expect(focus.getByTestId("focus-needs")).toHaveText("没有待处理", { timeout: 30_000 });
  const flight = () => app.evaluate(() => (globalThis as { __amoBotFlight?: { flying: boolean; message: string } }).__amoBotFlight ?? { flying: false, message: "" });

  await focus.getByTestId("focus-compact").click({ button: "right" });
  await focus.getByTestId("focus-menu-bot").click();
  const bot = focus.getByTestId("focus-bot");
  await expect(bot).toHaveClass(/alert/);
  await expect(bot).toContainText("1 件事（测试）");
  await screenshot(app, "stage-14", "bot-light", focus, "focus");
  await expect(bot).toHaveClass(/calm/, { timeout: 5000 });
  // Angry: it leaves Focus and flies in a window of its own.
  const botWindow = app.waitForEvent("window");
  await expect(bot).toHaveCount(0, { timeout: 5000 });
  const flying = await botWindow;
  await expect.poll(flight).toEqual({ flying: true, message: "生气了！（测试，点我停下）" });
  const angry = flying.getByTestId("focus-bot");
  await expect(angry).toHaveClass(/angry/);
  await expect(angry).toContainText("生气了！");
  await screenshot(app, "stage-14", "bot-angry", flying, "focus");
  // Caught: it lands and the test ends.
  await angry.click();
  await expect.poll(flight).toMatchObject({ flying: false });
  await expect(focus.getByTestId("focus-bot")).toHaveCount(0);
});

test("Focus 桌宠: the robot by default; 「看书的 Claude 娘」 picked in 设置 → 外观皮肤 shows on Focus and flies (2026-10-15)", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const opened = app.waitForEvent("window");
  await page.getByRole("button", { name: "更多工具" }).click();
  await page.getByRole("button", { name: /^Focus/ }).click();
  const focus = await opened;
  await expect(focus.getByTestId("focus-needs")).toHaveText("没有待处理", { timeout: 30_000 });

  // The robot by default.
  await page.getByRole("button", { name: "设置" }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await applySkinOption(dialog, "像素机器人", "看书的 Claude 娘");
  await screenshot(app, "stage-14", "pet-skin-setting", page);
  await page.keyboard.press("Escape");

  // Focus follows at once: she pops up for 「机器人动作测试」, and she is the one who flies off angry.
  await focus.getByTestId("focus-compact").click({ button: "right" });
  await focus.getByTestId("focus-menu-bot").click();
  const bot = focus.getByTestId("focus-bot");
  await expect(bot).toHaveClass(/skin-reader/);
  await expect(bot.getByTestId("reader-art")).toBeVisible();
  await screenshot(app, "stage-14", "pet-reader-focus", focus, "focus");
  const flyingOpened = app.waitForEvent("window");
  await expect(bot).toHaveCount(0, { timeout: 8000 });
  const flying = await flyingOpened;
  const angry = flying.getByTestId("focus-bot");
  await expect(angry).toHaveClass(/skin-reader/);
  await expect(angry).toHaveClass(/angry/);
  // 2026-10-16: she looked cut off while flying. The window's shape leaves room round her for the shake and her shadow.
  const slot = await angry.locator(".pixel-bot-slot").boundingBox();
  const zoom = await flying.evaluate(() => window.outerWidth / window.innerWidth);
  await expect
    .poll(async () => {
      const shape = await app.evaluate(() => (globalThis as { __amoBotShape?: Array<{ x: number; y: number; width: number; height: number }> }).__amoBotShape ?? []);
      const s = { x: slot!.x * zoom, y: slot!.y * zoom, r: (slot!.x + slot!.width) * zoom, b: (slot!.y + slot!.height) * zoom };
      return shape.some((r) => r.x <= s.x - 12 && r.y <= s.y - 12 && r.x + r.width >= s.r + 12 && r.y + r.height >= s.b + 12);
    })
    .toBe(true);
  await screenshot(app, "stage-14", "pet-reader-angry", flying, "focus");
  await angry.click();
});

test("Focus 桌宠 「AMO 娘」: her faces on Focus, and the top-left and window icons are hers and follow the work; another pet puts them back (2026-10-26)", async () => {
  studio = await launchFocusApproval();
  const { page, app } = studio;
  const appIcon = () => app.evaluate(() => (globalThis as { __amoAppIcon?: string }).__amoAppIcon ?? "");
  const opened = app.waitForEvent("window");
  await page.getByRole("button", { name: "更多工具" }).click();
  await page.getByRole("button", { name: /^Focus/ }).click();
  const focus = await opened;
  await expect(focus.getByTestId("focus-needs")).toHaveText("没有待处理", { timeout: 30_000 });
  await page.getByRole("button", { name: "设置" }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await applySkinOption(dialog, "像素机器人", "AMO 娘");
  await screenshot(app, "stage-18", "S18-pet-mascot-setting", page);
  await page.keyboard.press("Escape");
  // Nothing going on: her icon.
  await expect(page.getByTestId("brand-mark")).toHaveAttribute("src", "./mascot/icon.png");
  await expect.poll(appIcon).toMatch(/mascot[\\/]icon\.png$/);

  // Waiting for approval: 待命, everywhere; the pet pops up on Focus with that face.
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "表情", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: "[[shell: cmd /c echo mascot]]" } });
  await expect(page.getByTestId("brand-mark")).toHaveAttribute("src", "./mascot/01-idle.png", { timeout: 30_000 });
  await expect.poll(appIcon).toMatch(/mascot[\\/]01-idle\.png$/);
  await expect(focus.getByTestId("focus-bot").getByTestId("mascot-art")).toHaveAttribute("src", "./mascot/01-idle.png");
  await screenshot(app, "stage-18", "S18-pet-mascot-focus", focus, "focus");

  // Approved, it finishes: only finished work to look at — 开心.
  await focus.getByTestId("focus-entry").getByRole("button", { name: "批准", exact: true }).click();
  await expect(page.getByTestId("brand-mark")).toHaveAttribute("src", "./mascot/02-happy.png", { timeout: 30_000 });
  await expect.poll(appIcon).toMatch(/mascot[\\/]02-happy\.png$/);

  // Another pet: the icons are the app's again.
  await page.getByRole("button", { name: "设置" }).click();
  await applySkinOption(dialog, "AMO 娘", "像素机器人");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("brand-mark")).toHaveAttribute("src", "./workbench-mark.svg");
  await expect.poll(appIcon).toMatch(/assets[\\/]icon\.png$/);
});

test("Focus: 「我知道了」 counts a 完成待审核 entry as reviewed without going back to the workbench (2026-10-17)", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const opened = app.waitForEvent("window");
  await page.getByRole("button", { name: "更多工具" }).click();
  await page.getByRole("button", { name: /^Focus/ }).click();
  const focus = await opened;
  await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "看一眼就行", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: "hello review" } });
  const entry = focus.getByTestId("focus-entry");
  await expect(entry).toHaveCount(1, { timeout: 30_000 });
  await expect(entry).toHaveAttribute("data-review", "true");
  await expect(entry).toContainText("完成待审核");
  // The newest entry opens by itself.
  const jump = entry.getByRole("button", { name: "在工作台打开" });
  await expect(jump).toBeInViewport({ ratio: 1 });
  await expect(entry.getByTestId("focus-snippet")).toHaveCount(0);
  // Its title only folds and opens it (2026-10-26): it is not reviewed by that, and stays.
  await entry.locator(".focus-row").click();
  await expect(jump).toHaveCount(0);
  await page.waitForTimeout(300);
  await expect(entry).toHaveCount(1);
  await entry.locator(".focus-row").click();
  await expect(jump).toBeInViewport({ ratio: 1 });
  await screenshot(app, "studio", "focus-review-actions", focus, "focus");
  await focus.getByTestId("focus-done").click();
  await expect(entry).toHaveCount(0);
  await expect(focus.getByTestId("focus-needs")).toHaveText("没有待处理");
  // The workbench stayed where it was.
  await expect(page.getByTestId("task-title")).toHaveCount(0);
  await page.waitForTimeout(500);
  await expect(entry).toHaveCount(0);
});

test("Focus: renaming an ended session or restoring its archived task does not list it as 完成待审核 again (2026-11-03)", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const opened = app.waitForEvent("window");
  await page.getByRole("button", { name: "更多工具" }).click();
  await page.getByRole("button", { name: /^Focus/ }).click();
  const focus = await opened;
  const { task, session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "做完归档了", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: "hello done" } });
  const entry = focus.getByTestId("focus-entry");
  await expect(entry).toHaveCount(1, { timeout: 30_000 });
  await focus.getByTestId("focus-done").click();
  await expect(entry).toHaveCount(0);
  // Renaming it is not a reply either (Session.endedAt, 2026-11-04).
  await studio.api("PATCH", `/api/sessions/${session.id}`, { title: "改个名字" });
  await page.waitForTimeout(800);
  await expect(entry).toHaveCount(0);
  await studio.api("POST", `/api/tasks/${task.id}/archive`);
  await studio.api("POST", `/api/tasks/${task.id}/unarchive`);
  // The Host stamps the restored session with the time of restoring; it is still not new finished work.
  await expect.poll(async () => (await studio!.api<StateSnapshot>("GET", "/api/state")).sessions.find((s) => s.id === session.id)?.archivedAt).toBeNull();
  await page.waitForTimeout(800);
  await expect(entry).toHaveCount(0);
  await expect(focus.getByTestId("focus-needs")).toHaveText("没有待处理");
});
