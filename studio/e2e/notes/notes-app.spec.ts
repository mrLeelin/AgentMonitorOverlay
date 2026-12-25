import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { removeTempDir } from "@amo-studio/testkit";
import { programLaunch } from "../support/packed.js";
import { launchStudio, screenshot, studioRoot } from "../support/studio.js";
import { submitLegacyCommission } from "../support/legacy-commission.js";
import { resultIn } from "../support/bot-lead-local.js";
import type { StateSnapshot, StudioBot, Workspace } from "@amo-studio/protocol";

// AMO 便签 as a program of its own (2026-10-23): its window in the final look, its keys, its files in its home, its
// settings window, and only one running at a time.

const MAIN = join(studioRoot, "packages", "notes", "dist", "main.js");
const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");

/** The environment without anything a developer's shell or a Studio session put there. */
function cleanEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(CLAUDE|ANTHROPIC_|AMO_)/.test(k)) env[k] = v;
  // AMO_HOME too (2026-11-01, 待办): never the person's real login, device or programs.
  return { ...env, AMO_NOTES_TEST: "1", AMO_NOTES_HOME: home, AMO_HOME: join(home, "amo-home") };
}

let app: ElectronApplication | undefined;
let home = "";

test.afterEach(async () => {
  await app?.close();
  app = undefined;
  if (home) removeTempDir(home);
});

async function launch(): Promise<{ app: ElectronApplication; pad: Page }> {
  home = mkdtempSync(join(tmpdir(), "amo-notes-e2e-"));
  app = await _electron.launch({ ...programLaunch("notes", MAIN), env: cleanEnv(home) });
  // The 便签启动中 bar comes first; the 便签 window is the one at #scratchpad.
  const pad = await windowAt(app, "#scratchpad");
  await expect(pad.locator(".pad-root")).toBeVisible();
  return { app, pad };
}

test("离线选区草稿在重载后经 Studio 核对一次交办，打开原卡成果并解除绑定", async () => {
  const { pad, app: notes } = await launch();
  const area = pad.getByLabel("便签内容");
  const selected = "核对便签中的选区文字";
  await area.fill("私有段落" + selected + "私有结尾");
  await area.evaluate((t: HTMLTextAreaElement, length) => t.setSelectionRange(4, 4 + length), selected.length);
  await pad.getByText("交办", { exact:true }).click();
  const panel = pad.locator(".nw-dialog");
  await panel.getByText("交给机器人", { exact: true }).click();
  await expect(panel.locator("pre")).toHaveText(selected);
  await panel.getByText("关闭").click();
  await area.fill("这是修改后的便签");
  await expect(pad.getByTestId("pad-status")).toContainText("已保存");
  await pad.reload();
  await pad.getByText("交办草稿").click();
  await expect(panel.locator("pre")).toHaveText(selected);
  await expect(panel).toContainText("离线");
  await screenshot(notes, "notes", "note-work-offline", pad, "scratchpad");
  const studio = await launchStudio({ env: { AMO_NOTES_HOME: home } });
  try {
    const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Jellybean") });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "选区助手", avatar: "mascot:A1", purpose: "检查选区", memory: "", profileId: "codex-mock", workspaceId: workspace.id, enabled: true });
    await studio.page.getByRole("button", { name: "更多工具" }).click();
    await studio.page.getByTestId("open-scratchpad").click();
    await expect(async () => {
      await panel.getByText("重新连接并核对").click();
      await expect(panel).toContainText("Studio 已连接", { timeout: 1200 });
    }).toPass({ timeout: 15000 });
    await panel.getByLabel("交办项目").selectOption(workspace.id);
    const recipient = panel.getByRole("button", { name: bot.name, exact: true });
    await expect(recipient.locator(".bot-avatar img")).toBeVisible();
    await recipient.locator(".bot-avatar").click();
    const station = studio.page.getByTestId("bot-action");
    await expect(station).toHaveAccessibleName("机器人工位 · " + bot.name);
    await studio.page.keyboard.press("Escape");
    await expect(station).toHaveCount(0);
    await expect(recipient).toHaveAttribute("aria-pressed", "false");
    await recipient.click();
    await panel.getByText("预览本次交办").click();
    await expect(panel.locator(".nw-preview")).toContainText("选区助手");
    await expect(panel.locator(".nw-preview .bot-avatar img")).toBeVisible();
    await screenshot(notes, "notes", "note-work-preview", pad, "scratchpad");
    await expect(panel).not.toContainText("私有");
    // Lose only the response after the Host created its card, then restart the renderer.
    await pad.route("**/api/notes/work", async route => {
      if (route.request().postDataJSON().action !== "confirm") return route.continue();
      const res = await route.fetch();
      expect(res.ok()).toBeTruthy();
      await route.abort("failed");
    });
    await panel.getByText("确认发送选区").click();
    await expect(panel.getByText("查证原操作 · 不重发")).toBeEnabled();
    await pad.reload();
    await pad.getByText("交办草稿").click();
    await panel.getByText("查证原操作 · 不重发").click();
    await expect(panel.getByText("打开产出")).toBeEnabled({ timeout: 20000 });
    await panel.getByText("打开产出").click();
    await expect(panel.locator("fieldset > pre")).toContainText("暂无正式交付");
    const state = await studio.api<StateSnapshot>("GET","/api/state");
    const created = state.tasks.filter(t => t.holderBot?.id === bot.id);
    expect(created).toHaveLength(1);
    expect(created[0]?.commissionedReviewDisabled).toBe(true);
    expect(JSON.stringify(created)).not.toContain("私有");
    await submitLegacyCommission(studio, created[0]!.id, { summary: "便签成果", verification: "已核对",
      acceptanceChecks: [{ criterion: "选区", status: "verified", detail: "已核对" }] });
    await resultIn(studio, created[0]!.id, "submitted", 30000);
    await expect(async () => {
      await panel.getByText("打开产出").click();
      await expect(panel.locator("fieldset > pre")).toContainText("便签成果", {timeout: 1000});
    }).toPass({timeout: 20000});
    await panel.locator("fieldset > pre").scrollIntoViewIfNeeded();
    await screenshot(notes, "notes", "note-work-bound", pad, "scratchpad");
    await panel.getByText(/解除绑定/).click();
    await expect(panel.getByText("打开产出")).toHaveCount(0);
    const s = state.sessions.find(s => s.taskId === created[0]!.id)!;
    const sent = await studio.api<{type:string;text:string}[]>("GET","/api/sessions/"+s.id+"/items");
    const messages = sent.filter(i => i.type === "user" && i.text.includes(selected));
    expect(messages).toHaveLength(1);
    expect(messages[0]!.text).not.toContain("私有");
    await panel.getByText("关闭").click();
    await area.selectText();
    await pad.getByText("交办", {exact:true}).click();
    await panel.getByText("绑定已有任务").click();
    await panel.getByLabel("交办项目").selectOption(workspace.id);
    await panel.getByLabel("绑定任务").selectOption(created[0]!.id);
    await panel.getByText("确认绑定").click();
    await expect(panel.getByText("打开任务")).toBeVisible();
  } finally { await studio.close(); }
});

test("普通任务只存选区与勾选图片，查证丢失的回执不重复建卡或启动会话", async () => {
  const { pad, app: notes } = await launch();
  const studio = await launchStudio({ env: { AMO_NOTES_HOME: home } });
  try {
    const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Notes") });
    await studio.page.getByRole("button", { name: "更多工具" }).click();
    await studio.page.getByTestId("open-scratchpad").click();
    const area = pad.getByLabel("便签内容");
    const selected = "核对文案\n保留原始排版";
    await area.fill("私有开头" + selected + "私有结尾");
    await pasteImage(pad, "插图");
    await expect(pad.getByTestId("pad-image")).toHaveCount(1);
    await pasteImage(pad, "私有图片");
    await expect(pad.getByTestId("pad-image")).toHaveCount(2);
    await area.evaluate((t: HTMLTextAreaElement, length) => t.setSelectionRange(4, 4 + length), selected.length);
    await pad.getByText("交办", { exact: true }).click();
    const panel = pad.locator(".nw-dialog");
    await expect(panel).toContainText("Studio 已连接");
    await screenshot(notes, "notes", "note-work-choices", pad, "scratchpad");
    await panel.getByText("新建普通任务").click();
    await panel.getByLabel("交办项目").selectOption(workspace.id);
    const picture = panel.getByRole("checkbox", { name: "图 1" });
    await picture.click();
    await expect(picture).toBeChecked();
    await panel.getByText("预览普通任务").click();
    await expect(panel.locator(".nw-preview")).toContainText("1 张图");
    await screenshot(notes, "notes", "note-work-task", pad, "scratchpad");
    const snapshot = () => studio.api<StateSnapshot>("GET", "/api/state");
    expect((await snapshot()).tasks.some(t => t.title === "核对文案")).toBe(false);
    await pad.route("**/api/notes/work", async route => {
      if (route.request().postDataJSON().action !== "confirm") return route.continue();
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.abort("failed");
    });
    await panel.getByText("确认存入待办").click();
    await expect(panel.getByText("查证原操作 · 不重发")).toBeEnabled();
    await pad.reload();
    await pad.getByText("交办草稿").click();
    await panel.getByText("查证原操作 · 不重发").click();
    await expect(panel.getByText("打开任务")).toBeEnabled();
    const state = await snapshot();
    const filed = state.tasks.filter(t => t.workspaceId === workspace.id);
    expect(filed).toHaveLength(1);
    const task = filed[0]!;
    expect(task).toMatchObject({ title: "核对文案", firstMessage: selected, column: "todo" });
    expect(task.firstMessageAttachments).toHaveLength(1);
    expect(task.holderBot).toBeFalsy();
    expect(state.sessions.some(s => s.taskId === task.id)).toBe(false);
  } finally { await studio.close(); }
});

/** The program's window whose address ends with `hash`, once it exists. */
async function windowAt(a: ElectronApplication, hash: string): Promise<Page> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const w = a.windows().find((p) => p.url().endsWith(hash));
    if (w) return w;
    if (Date.now() > deadline) throw new Error(`no window at ${hash}`);
    await a.waitForEvent("window", { timeout: 2000 }).catch(() => undefined);
  }
}
const running = () => JSON.parse(readFileSync(join(home, "running.json"), "utf8")) as { url: string; token: string; pid: number };
const copied = (a: ElectronApplication) => a.evaluate(() => (globalThis as { __notesCopied?: string[] }).__notesCopied?.at(-1) ?? null);
/** How many pictures the last 复制 put on the clipboard with the text (2026-10-30). */
const copiedImages = (a: ElectronApplication) => a.evaluate(() => (globalThis as { __notesCopiedImages?: number[] }).__notesCopiedImages?.at(-1) ?? null);
const padVisible = (a: ElectronApplication) => a.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("#scratchpad"))!.isVisible());

/** Pastes a small drawn PNG into the page, the way a screenshot from the clipboard arrives. */
async function pasteImage(pad: Page, label: string) {
  await pad.getByRole("textbox", { name: "便签内容" }).evaluate(async (el, text) => {
    const canvas = document.createElement("canvas");
    canvas.width = 160;
    canvas.height = 100;
    const g = canvas.getContext("2d")!;
    g.fillStyle = "#e4d6b8";
    g.fillRect(0, 0, 160, 100);
    g.fillStyle = "#22201c";
    g.font = "20px sans-serif";
    g.fillText(text, 16, 56);
    const blob = await new Promise<Blob>((r) => canvas.toBlob((b) => r(b!), "image/png"));
    const data = new DataTransfer();
    data.items.add(new File([blob], "shot.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, label);
}
async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const { url, token } = running();
  const res = await fetch(`${url}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return (await res.json()) as T;
}

test("the window: an empty page lists its keys, typing saves to the work folder, Ctrl+Enter copies and hides", async () => {
  const { app, pad } = await launch();
  // An empty page: the keys, with the show / hide shortcut as bound.
  const keys = pad.getByTestId("pad-keys");
  await expect(keys).toContainText("复制这一页并隐藏");
  await expect(keys).toContainText("Ctrl Shift F12 随时叫回来");
  await expect(pad.getByTestId("pad-status")).toContainText("空白页");
  await expect(pad.getByRole("button", { name: "复制", exact: true })).toBeDisabled();
  await screenshot(app, "notes", "N1-empty", pad, "scratchpad");

  await pad.getByLabel("便签内容").fill("回复要点：\n- 掉落表按权重\n- 周五发版");
  await expect(keys).toHaveCount(0);
  await expect(pad.getByTestId("pad-status")).toContainText("已保存");
  expect(JSON.parse(readFileSync(join(home, "data", "pages.json"), "utf8")).pages[0].text).toContain("周五发版");
  await expect(pad.locator(".pad-hint")).toHaveText("Alt 1–3");
  await expect(pad.getByRole("button", { name: "复制", exact: true }).locator("kbd")).toHaveText("Ctrl ↵");
  await screenshot(app, "notes", "N2-page", pad, "scratchpad");

  // Ctrl+Enter: the page on the clipboard (recorded in tests), the window hidden.
  await pad.getByLabel("便签内容").press("Control+Enter");
  await expect.poll(() => copied(app)).toBe("回复要点：\r\n- 掉落表按权重\r\n- 周五发版");
  await expect.poll(() => padVisible(app)).toBe(false);
  // The shortcut brings it back (tests press it through the program).
  await app.evaluate(() => (globalThis as { __notesToggle?: () => void }).__notesToggle?.());
  await expect.poll(() => padVisible(app)).toBe(true);
  expect(await app.evaluate(() => (globalThis as { __notesShortcut?: string }).__notesShortcut)).toBe("Ctrl+Shift+F12");

  // Its own 界面大小 (not Studio's): its windows zoom to it.
  await api("PATCH", "/api/notes/settings", { uiScale: 1.1 });
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("#scratchpad"))!.webContents.getZoomFactor())).toBeCloseTo(1.1);
});

test("Enter continues a numbered list and ends it on an empty item", async () => {
  const { app, pad } = await launch();
  const text = pad.getByLabel("便签内容");
  const first = "1. 确认数据表";
  const second = `${first}\n2. 核对配置`;
  await text.fill(first);
  await text.press("End");
  await text.press("Enter");
  await expect(text).toHaveValue(`${first}\n2. `);
  await pad.keyboard.insertText("核对配置");
  await text.press("Enter");
  await expect(text).toHaveValue(`${second}\n3. `);
  await screenshot(app, "notes", "N-numbered-list", pad, "scratchpad");

  await text.press("Control+Z");
  await expect(text).toHaveValue(second);
  await text.press("Control+Shift+Z");
  await expect(text).toHaveValue(`${second}\n3. `);
  await text.press("Enter");
  await expect(text).toHaveValue(`${second}\n`);
  await pad.keyboard.insertText("3.14 是小数");
  await text.press("Enter");
  await expect(text).toHaveValue(`${second}\n3.14 是小数\n`);
  await expect(pad.getByTestId("pad-status")).toContainText("已保存");
  expect(JSON.parse(readFileSync(join(home, "data", "pages.json"), "utf8")).pages[0].text).toBe(`${second}\n3.14 是小数\n`);

  await text.press("Control+Enter");
  await expect.poll(() => copied(app)).toBe(`${second.replaceAll("\n", "\r\n")}\r\n3.14 是小数`);
  await expect.poll(() => padVisible(app)).toBe(false);
});

test("starting shows 便签启动中 until the window is ready; the tray menu is AMO's, and opens the settings", async () => {
  const { app } = await launch();
  // The bar was shown while it started, and is gone now the window is there.
  expect(await app.evaluate(() => (globalThis as { __notesSplashes?: number }).__notesSplashes)).toBe(1);
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.webContents.getURL().startsWith("data:")).length)).toBe(0);
  // Shown again: at once, no bar.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("#scratchpad"))!.hide());
  await app.evaluate(() => (globalThis as { __notesToggle?: () => void }).__notesToggle?.());
  await expect.poll(() => padVisible(app)).toBe(true);
  expect(await app.evaluate(() => (globalThis as { __notesSplashes?: number }).__notesSplashes)).toBe(1);

  // The tray menu: its own small window in AMO's look, with the shortcut beside 显示便签.
  await app.evaluate(() => (globalThis as { __notesTrayMenu?: () => void }).__notesTrayMenu?.());
  const menu = await windowAt(app, "#notes-tray-menu");
  await expect(menu.getByRole("menuitem", { name: /显示便签/ })).toContainText("Ctrl+Shift+F12");
  await screenshot(app, "notes", "N5-tray-menu", menu, "main");
  const opened = app.waitForEvent("window");
  await menu.getByRole("menuitem", { name: "设置…" }).click();
  const settings = await opened;
  expect(settings.url()).toContain("#notes-settings");
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("#notes-tray-menu"))!.isVisible())).toBe(false);
});

test("one at a time: starting it again shows the running one and the second ends", async () => {
  const { app } = await launch();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("#scratchpad"))!.hide());
  const { executablePath, args } = programLaunch("notes", MAIN);
  const second = spawn(executablePath, args, { env: cleanEnv(home), stdio: "ignore", windowsHide: true });
  const code = await new Promise<number | null>((done) => second.on("exit", done));
  expect(code).toBe(0);
  await expect.poll(() => padVisible(app)).toBe(true);
  // Still the first one's server.
  expect(running().pid).toBe(await app.evaluate(() => process.pid));
});

test("concurrent saves survive cache cleanup and moving the notes folder", async () => {
  await launch();
  const img = await fetch(`${running().url}/api/attachments?type=image/png&name=a.png`, { method: "POST", headers: { authorization: `Bearer ${running().token}`, "content-type": "image/png" }, body: PNG }).then(r => r.json() as Promise<{ id: string }>);
  await Promise.all([
    api("PUT", "/api/scratchpad/pages/1", { text: "第一页" }),
    api("PUT", "/api/scratchpad/pages/1", { attachments: [img.id] }),
    api("PUT", "/api/scratchpad/pages/2", { text: "第二页" }),
    api("PATCH", "/api/scratchpad", { activePage: 1 }),
  ]);
  await api("POST", "/api/notes/cache/clear", {});
  const target = join(home, "moved");
  await api("POST", "/api/notes/folder", { path: target, move: true });
  const saved = JSON.parse(readFileSync(join(target, "pages.json"), "utf8"));
  expect(saved.activePage).toBe(1);
  expect(saved.pages[0]).toMatchObject({ text: "第一页", attachments: [img.id] });
  expect(saved.pages[1].text).toBe("第二页");
  expect(existsSync(join(target, "images", img.id + ".png"))).toBe(true);
});

test("the settings window: shortcut, start with Windows, the work folder, its size and cache", async () => {
  const { app, pad } = await launch();
  await pad.getByLabel("便签内容").fill("有一张图");
  await expect(pad.getByTestId("pad-status")).toContainText("已保存");
  // An image a page no longer holds is cache.
  const img = await fetch(`${running().url}/api/attachments?type=image/png&name=a.png`, { method: "POST", headers: { authorization: `Bearer ${running().token}`, "content-type": "image/png" }, body: PNG }).then((r) => r.json() as Promise<{ id: string }>);
  await api("PUT", "/api/scratchpad/pages/2", { attachments: [img.id] });
  await api("PUT", "/api/scratchpad/pages/2", { attachments: [] });

  const opened = app.waitForEvent("window");
  await app.evaluate(() => (globalThis as { __notesOpenSettings?: () => void }).__notesOpenSettings?.());
  const settings = await opened;
  await expect(settings.getByTestId("ns-folder")).toHaveText(join(home, "data"));
  await expect(settings.getByTestId("ns-cache")).not.toHaveText("0 B");
  await expect(settings.getByTestId("ns-shortcut-status")).toContainText("已生效：Ctrl + Shift + F12");

  // A new shortcut, pressed in the field.
  await settings.getByTestId("ns-shortcut").focus();
  await settings.getByTestId("ns-shortcut").press("Control+Alt+KeyN");
  await expect(settings.getByTestId("ns-shortcut-status")).toContainText("已生效：Ctrl + Alt + N");
  expect(await app.evaluate(() => (globalThis as { __notesShortcut?: string }).__notesShortcut)).toBe("Ctrl+Alt+N");
  // The empty page's list follows it.
  await pad.getByLabel("便签内容").fill("");
  await pad.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(pad.getByTestId("pad-keys")).toContainText("Ctrl Alt N 随时叫回来");

  // 界面大小 is set here, for the 便签 alone.
  await settings.getByTestId("ns-scale-1.25").click();
  await expect(settings.getByTestId("ns-scale-1.25")).toHaveAttribute("aria-checked", "true");
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("#scratchpad"))!.webContents.getZoomFactor())).toBeCloseTo(1.25);
  await settings.getByTestId("ns-scale-1").click();
  await expect(settings.getByTestId("ns-scale-1")).toHaveAttribute("aria-checked", "true");

  // Clear Playwright's media override so the window uses Electron's native colour scheme.
  await expect(settings.getByTestId("ns-theme-light")).toHaveAttribute("aria-checked", "true");
  await settings.emulateMedia({ colorScheme: null });
  const settingsBg = () => settings.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await expect.poll(settingsBg).toBe("rgb(251, 250, 247)");
  const lightBg = await settingsBg();
  await screenshot(app, "notes", "N3-settings", settings, "main");
  await settings.getByTestId("ns-theme-dark").click();
  await expect.poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe("dark");
  await expect.poll(settingsBg).not.toBe(lightBg);
  const darkBg = "rgb(24, 27, 31)";
  await expect.poll(settingsBg).toBe(darkBg);
  expect(JSON.parse(readFileSync(join(home, "settings.json"), "utf8"))).toMatchObject({ theme: "dark" });
  await screenshot(app, "notes", "N3-settings-dark", settings, "main");
  await settings.getByTestId("ns-theme-light").click();
  await expect.poll(settingsBg).toBe(lightBg);
  await settings.getByTestId("ns-theme-system").click();
  await expect(settings.getByTestId("ns-theme-system")).toHaveAttribute("aria-checked", "true");
  await expect.poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe("system");
  const systemDark = await app.evaluate(({ nativeTheme }) => nativeTheme.shouldUseDarkColors);
  await expect.poll(settingsBg).toBe(systemDark ? darkBg : lightBg);
  await settings.getByTestId("ns-theme-light").click();
  await expect(settings.getByTestId("ns-theme-light")).toHaveAttribute("aria-checked", "true");
  await expect.poll(settingsBg).toBe(lightBg);

  // The box shows what the 便签 program saved, so it turns on once its answer is back (check() looks at once after the click).
  await settings.getByTestId("ns-login").click();
  await expect(settings.getByTestId("ns-login")).toBeChecked();
  await expect.poll(() => app.evaluate(() => (globalThis as { __notesOpenAtLogin?: boolean }).__notesOpenAtLogin)).toBe(true);
  expect(JSON.parse(readFileSync(join(home, "settings.json"), "utf8"))).toMatchObject({ openAtLogin: true, shortcut: "Ctrl+Alt+N" });

  await settings.getByTestId("ns-clear-cache").click();
  await expect(settings.getByTestId("ns-cache")).toHaveText("0 B");
  await expect(settings.getByText(/清理了 /)).toBeVisible();

  // Moving the work folder (the picker is the system's; the route behind it here).
  const target = join(home, "elsewhere");
  mkdirSync(target);
  await api("POST", "/api/notes/folder", { path: target, move: true });
  await settings.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(settings.getByTestId("ns-folder")).toHaveText(target);
  expect(existsSync(join(target, "pages.json"))).toBe(true);
  expect(JSON.parse(readFileSync(join(home, "settings.json"), "utf8")).workFolder).toBe(target);
});

test("pages from Studio come over once, with a notice in the window until it is closed", async () => {
  const { pad } = await launch();
  const imgPath = join(home, "from-studio.png");
  writeFileSync(imgPath, PNG);
  const id = "att-22222222-2222-4222-8222-222222222222";
  const r = await api<{ pages: number; images: number }>("POST", "/api/notes/import", { pages: [{ text: "Studio 的第一页", attachments: [id] }, { text: "", attachments: [] }, { text: "", attachments: [] }], pageCount: 3, activePage: 0, images: [{ id, name: "x.png", mime: "image/png", path: imgPath }] });
  expect(r).toEqual({ pages: 1, images: 1 });
  await pad.reload();
  await expect(pad.getByLabel("便签内容")).toHaveValue("Studio 的第一页");
  await expect(pad.getByTestId("pad-imported")).toContainText("已从 AMO Studio 搬过来");
  await expect(pad.getByTestId("pad-image")).toHaveCount(1);
  await pad.getByTestId("pad-imported").getByRole("button", { name: "知道了" }).click();
  await expect(pad.getByTestId("pad-imported")).toHaveCount(0);
  await pad.reload();
  await expect(pad.getByLabel("便签内容")).toHaveValue("Studio 的第一页");
  await expect(pad.getByTestId("pad-imported")).toHaveCount(0);
});

// Moved from Studio's own 便签 window (S11-C, S14-B; scratchpad.spec.ts) with the window itself.
test("pages, pasted images, 复制's line breaks, and the page count in the settings", async () => {
  const { app, pad } = await launch();
  const text = pad.getByRole("textbox", { name: "便签内容" });
  await text.fill("回复要点：  \n- 掉落表按权重\n- 周五发版\n\n");
  await expect(pad.getByTestId("pad-status")).toContainText("已保存");

  // Another page, by its number; Alt+1 goes back.
  await pad.getByRole("button", { name: "第 2 页" }).click();
  await expect(text).toHaveValue("");
  await text.fill("第二页");
  await expect(pad.getByTestId("pad-status")).toContainText("已保存");
  await pad.keyboard.press("Alt+1");
  await expect(text).toHaveValue("回复要点：  \n- 掉落表按权重\n- 周五发版\n\n");
  await expect(pad.getByRole("button", { name: "第 2 页" })).toHaveAttribute("data-filled", "");
  expect((await api<{ activePage: number }>("GET", "/api/scratchpad")).activePage).toBe(0);

  // Pasted images join the page as thumbnails; the large view closes on Esc, not the window; × takes one off.
  await pasteImage(pad, "截图 1");
  await expect(pad.getByTestId("pad-image")).toHaveCount(1);
  await pasteImage(pad, "截图 2");
  await expect(pad.getByTestId("pad-image")).toHaveCount(2);
  await expect.poll(() => pad.getByTestId("pad-image").first().locator("img").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(160);
  await screenshot(app, "notes", "N4-images", pad, "scratchpad");
  await pad.getByRole("button", { name: "看大图 1" }).click();
  await expect(pad.getByTestId("pad-viewer")).toBeVisible();
  await pad.keyboard.press("Escape");
  await expect(pad.getByTestId("pad-viewer")).toHaveCount(0);
  expect(await padVisible(app)).toBe(true);
  await pad.getByTestId("pad-image").nth(1).hover();
  await pad.getByRole("button", { name: "移除图片 2" }).click();
  await expect(pad.getByTestId("pad-image")).toHaveCount(1);
  // One picture alone (for WeChat, which takes the text when a paste has both); the window stays.
  await pad.getByTestId("pad-image").first().hover();
  await pad.getByRole("button", { name: "复制图片 1" }).click();
  await expect.poll(() => copiedImages(app)).toBe(1);
  expect(await copied(app)).toBe("");
  await expect(pad.getByTestId("pad-status")).toContainText("已复制这张图片");
  expect(await padVisible(app)).toBe(true);
  await screenshot(app, "notes", "N-copy-image", pad, "scratchpad");

  // 关于便签 (2026-10-30): the title bar's right-click menu; its version; Esc puts it away, not the window.
  await app.evaluate(() => (globalThis as { __notesAbout?: () => void }).__notesAbout?.());
  const version = JSON.parse(readFileSync(join(studioRoot, "packages", "notes", "package.json"), "utf8")).version as string;
  await expect(pad.getByTestId("pad-about")).toContainText(`AMO 便签 版本 ${version}`);
  await screenshot(app, "notes", "N-about", pad, "scratchpad");
  await pad.keyboard.press("Escape");
  await expect(pad.getByTestId("pad-about")).toHaveCount(0);
  expect(await padVisible(app)).toBe(true);

  // 复制 keeps the lines by default (Windows line breaks, trailing spaces and blank lines dropped) and hides; the page's
  // picture goes along (2026-10-30).
  await pad.getByRole("button", { name: "复制", exact: true }).click();
  await expect.poll(() => copied(app)).toBe("回复要点：\r\n- 掉落表按权重\r\n- 周五发版");
  await expect.poll(() => copiedImages(app)).toBe(1);
  await expect.poll(() => padVisible(app)).toBe(false);

  // The settings: fewer pages hide the content beyond the count, more bring it back; 安全换行 copies one line.
  const opened = app.waitForEvent("window");
  await app.evaluate(() => (globalThis as { __notesOpenSettings?: () => void }).__notesOpenSettings?.());
  const settings = await opened;
  await expect(settings.getByTestId("ns-page-count")).toHaveText("3");
  for (const n of ["2", "1"]) {
    await settings.getByRole("button", { name: "减少一页" }).click();
    await expect(settings.getByTestId("ns-page-count")).toHaveText(n);
  }
  await expect(settings.getByText("第 2 页还有内容，现在藏着。")).toBeVisible();
  await expect(pad.getByTestId("pad-page")).toHaveCount(1);
  await settings.getByRole("button", { name: "增加一页" }).click();
  await expect(pad.getByTestId("pad-page")).toHaveCount(2);
  await settings.getByTestId("ns-newlines-safe").click();
  await expect(settings.getByTestId("ns-newlines-safe")).toHaveAttribute("aria-checked", "true");
  await app.evaluate(() => (globalThis as { __notesToggle?: () => void }).__notesToggle?.());
  await expect.poll(() => padVisible(app)).toBe(true);
  await pad.keyboard.press("Alt+1");
  await pad.getByRole("button", { name: "复制", exact: true }).click();
  await expect.poll(() => copied(app)).toBe("回复要点： - 掉落表按权重 - 周五发版");
});
