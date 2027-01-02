import { app, BrowserWindow, clipboard, ClipboardItem, desktopCapturer, dialog, ipcMain, Menu, nativeImage, nativeTheme, powerMonitor, screen, shell, Tray } from "electron";
import { installTeamGorillaView } from "./platforms/gorilla/board-view.js";
import { basename, dirname, join, resolve } from "node:path";
import { copySourceFile } from "./copy-source.js";
import { fileURLToPath } from "node:url";
import { connectHost, HostStartError, keepHostAlive, putHostJson, readHostJson, requestShutdown, stopHost, waitForExit, type HostConnection, type HostLinkOptions } from "./host-link.js";
import { createFocusWindow, displays, mainBounds, pagePressed, recoverLostClicks, refitFocusWindow, rescaleFocusWindow, ShellPrefs, trackFocusDrag, UI_SCALES, uiScaleOk } from "./focus-window.js";
import { centreIn, displayFor } from "./placement.js";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolveDataDir, writePortableConfig } from "./paths.js";
import { runSetup, SETUP_TEMP_PROFILE } from "./setup.js";
import { installNotesLink } from "./notes-link.js";
import { installWindowControls, manageReportLinks, reportOptOut, sendMaximized, setupReviewWindows, setupViewerWindows } from "@amo-studio/reviewer";
import type { StudioSettings } from "@amo-studio/protocol";
import { TrayMenu, menuHeight, menuHtml, type MenuEntry } from "@amo-studio/traymenu";
import { installMarksWindow } from "./marks-window.js";
import { installOutcomeWindow } from "./outcome-window.js";
import { installCanvasWindow } from "./canvas-window.js";
import { installBotDesktop } from "./bot-desktop.js";
import { desktopAccess } from "./desktop-access.js";
import { ResizeTrace } from "./resize-trace.js";
import { setupBotFlight } from "./bot-window.js";
import { installFolderIpc } from "./folders.js";
import { readJsonFile, writeJsonFile } from "@amo-studio/updates";
import { desktopUpdates } from "@amo-studio/updates/electron";
import { pendingUpdates } from "./tool-versions.js";
import { checkRelease, releaseCatalog, VersionJobs, type Run } from "./version-jobs.js";
import type { UpdateAction, ReleaseRequest, VersionView } from "./version-view.js";

// Electron main process: single instance, connects to (or starts) the resident Host, and opens the workbench window.
// Env:
//   AMO_STUDIO_DATA_DIR   data dir (default: studio/.data in development; the portable build's saved choice or
//                         data/ next to the exe, see paths.ts)
//   AMO_STUDIO_PORTABLE_DIR  tests: behave as the portable build installed in this folder
//   AMO_STUDIO_DEV_URL    load the UI from the Vite dev server instead of the Host
//   AMO_STUDIO_TEST=1     test mode: hidden window that never takes focus, Host stops with the app, no tray icon (its
//                         menu is reached through globals instead)
//   AMO_STUDIO_PORT       Host port (tests use 0)
// The tray (2026-10-29, the user): × on the workbench only hides it; Studio and the Host stay, sessions go on. The tray
// icon brings it back. 退出 Studio closes the desktop only. 停止后台并退出 explicitly stops the Runtime too.

const here = dirname(fileURLToPath(import.meta.url));
const studioRoot = resolve(here, "..", "..", "..");
const testMode = process.env.AMO_STUDIO_TEST === "1";
// A blocking error dialog here would prevent the restart script from reopening the previous build.
const managedRestart = process.env.AMO_STUDIO_RESTART === "1";
delete process.env.AMO_STUDIO_RESTART;
/** Window and taskbar icon (the exe's own icon is set when packaging). */
const APP_ICON = join(here, "..", "assets", "icon.png");
/** Studio's version, handed to the Host it starts; "dev" from the sources. */
const STUDIO_VERSION = app.isPackaged ? app.getVersion() : "dev";
// The portable build is Electron itself with Studio in resources/app; the exe's folder is the portable root.
const portableDir = process.env.AMO_STUDIO_PORTABLE_DIR ?? (app.isPackaged ? dirname(process.execPath) : null);
const standalone = app.isPackaged && readJsonFile<{ amoBuild?: { mode: string } }>(join(app.getAppPath(), "package.json"))?.amoBuild?.mode === "standalone";
const dataChoice = resolveDataDir({ env: process.env, portableDir, studioRoot, standalone });
const dataDir = dataChoice.dataDir;

// Experiments for the resize flicker (2026-10-15; off unless set when starting the app): use the GPU even when
// Chromium's blocklist says not to, and the system title bar instead of the page-drawn one.
if (process.env.AMO_STUDIO_GPU === "ignore-blocklist") app.commandLine.appendSwitch("ignore-gpu-blocklist");
// Pages build no accessibility tree (2026-10-20). When a program reads a window through UI Automation (word pickers,
// translators, some input methods), its page sends this process its whole tree and every change to it, and this
// process handles them on its main thread: opening a 2879-line prefab in the viewer (33k elements) held it up for 18 s,
// freezing every window, Focus on top of all others included. Screen readers and such tools then see no text in
// Studio; AMO_STUDIO_A11Y=1 turns it back on.
if (process.env.AMO_STUDIO_A11Y !== "1") app.commandLine.appendSwitch("disable-renderer-accessibility");
const nativeFrame = process.env.AMO_STUDIO_NATIVE_FRAME === "1";
/** The main window's smallest size, and whether the window itself keeps it (the old way; see createMainWindow). */
const MAIN_MIN = { width: 960, height: 600 };
const windowMinSize = process.env.AMO_STUDIO_WINDOW_MIN === "1";

// Chromium's profile (localStorage, caches) and the single-instance lock live in userData. Without this it is the
// generic %APPDATA%\Electron, shared by every run: tests saw each other's remembered model, and a test run could
// collide with a Studio the person has open. Keep it with the data dir instead (set before the lock is taken).
// First run of the portable build: the data dir is not chosen yet, so the setup window gets a throwaway profile.
app.setPath("userData", dataChoice.firstRun ? SETUP_TEMP_PROFILE(tmpdir()) : join(dataDir, "electron"));

let host: HostConnection | null = null;
let stopKeepAlive: (() => void) | null = null;
let mainWindow: BrowserWindow | null = null;
let focusWindow: BrowserWindow | null = null;
let focusDrag: ReturnType<typeof trackFocusDrag> | null = null;
let tray: Tray | null = null;
/** The app is quitting: the workbench window really closes (otherwise × only hides it). */
let appQuitting = false;
let leaveRunning = false;
/** An explicit request to stop the backend is in progress. */
let quittingCompletely = false;
/** Resize trace (logs/resize-trace.log), made once the app is ready. */
let trace: ResizeTrace | null = null;
/** Whether the Focus window lets clicks through right now (点击穿透), for the trace. */
let focusIgnoring = false;
/** What each Focus page last asked for (a new Focus window starts over). */
const focusMouseSet = new WeakMap<Electron.WebContents, boolean>();
/** 界面大小 one step (Ctrl + = / - / 0), set up with the IPC handlers. */
let stepUiScaleRef: (dir: 1 | -1 | 0) => void = () => undefined;
const prefs = new ShellPrefs(dataDir);
// HDR 显示 (2026-12-15): must be appended before app.whenReady(). Off by default so SDR monitors never wash out.
const hdrActive = process.env.AMO_STUDIO_HDR === "1" || (process.env.AMO_STUDIO_HDR !== "0" && prefs.hdr());
if (hdrActive) app.commandLine.appendSwitch("force-color-profile", "scrgb-linear");
const reviews = setupReviewWindows({ program: "studio", url: () => (host ? (process.env.AMO_STUDIO_DEV_URL ?? `${host.url}/`) : null), preload: join(here, "preload.cjs"), icon: APP_ICON, testMode });
// The angry robot that flies about the screen when something waited too long (2026-10-15 evening).
const bot = setupBotFlight({
  url: () => (host ? (process.env.AMO_STUDIO_DEV_URL ?? `${host.url}/`) : null),
  preload: join(here, "preload.cjs"),
  testMode,
  scale: () => prefs.uiScale(),
  onCaught: () => focusWindow?.webContents.send("amo:bot-caught"),
  note: (what) => trace?.note("bot", what),
});
const viewers = setupViewerWindows({ url: () => (host ? (process.env.AMO_STUDIO_DEV_URL ?? `${host.url}/`) : null), preload: join(here, "preload.cjs"), icon: APP_ICON, testMode });

/** Focus is on by default for people and off in tests unless a test turns it on. */
function setFocusVisible(on: boolean): void {
  prefs.setFocus(on);
  if (on && !focusWindow && host) {
    focusWindow = createFocusWindow({
      url: process.env.AMO_STUDIO_DEV_URL ?? `${host.url}/`,
      preload: join(here, "preload.cjs"),
      testMode,
      scale: prefs.uiScale(),
      saved: prefs.focusPos(),
    });
    focusWindow.on("closed", () => {
      focusWindow = null;
      focusDrag = null;
      bot.land();
    });
    // Every mouse message of Focus, written on the main thread: only when asked for (2026-10-15 click investigation).
    if (process.env.AMO_STUDIO_TRACE_INPUT === "1") trace?.watchInput(focusWindow, "focus");
    recoverLostClicks(focusWindow, { testMode, note: (at) => trace?.note("focus", "click given back", `at ${at.x},${at.y}`) });
    focusDrag = trackFocusDrag(focusWindow, { testMode, onMoved: (pos) => prefs.setFocusPos(pos) });
  } else if (!on && focusWindow) {
    focusWindow.destroy();
    focusWindow = null;
    bot.land();
  }
  mainWindow?.webContents.send("amo:focus-changed", on);
}

/**
 * Brings the workbench window to the front (Focus's 打开主窗口, 在工作台打开, the robot). Focus never activates, and when
 * Windows dropped the press on it (MA_NOACTIVATEANDEAT; focus-clicks.ts gives the click back) Studio has no right to
 * take the foreground: focus() alone then only flashes the taskbar button and the window stays behind (2026-10-19:
 * in the trace every 打开主窗口 that did nothing was a click given back). Topmost for a moment raises it anyway; if it
 * still did not get the keyboard, the taskbar button stops flashing (the window is already in front).
 */
function bringForward(win: BrowserWindow): void {
  if (win.isMinimized()) win.restore();
  win.show();
  if (!win.isAlwaysOnTop()) {
    win.setAlwaysOnTop(true);
    win.setAlwaysOnTop(false);
  }
  win.focus();
  setTimeout(() => {
    if (win.isDestroyed()) return;
    const focused = win.isFocused();
    if (!focused) win.flashFrame(false);
    trace?.note("main", "bring forward", focused ? "focused" : "raised, not focused");
  }, 300);
}

/** The workbench window back from the tray (or from behind other windows). Tests only show it, without activating. */
function showMain(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (testMode) {
    mainWindow.showInactive();
    const g = globalThis as { __amoMainShown?: number };
    g.__amoMainShown = (g.__amoMainShown ?? 0) + 1;
    return;
  }
  bringForward(mainWindow);
}

/** Native confirmation, recorded in tests and answered from __amoQuitAnswers (default: 取消). */
async function ask(options: { message: string; detail: string; yes: string }): Promise<boolean> {
  if (testMode) {
    const g = globalThis as { __amoQuitAsked?: Array<{ message: string; detail: string; yes: string }>; __amoQuitAnswers?: boolean[] };
    (g.__amoQuitAsked ??= []).push(options);
    return g.__amoQuitAnswers?.shift() ?? false;
  }
  const r = await dialog.showMessageBox({ type: "warning", title: "停止后台并退出", message: options.message, detail: options.detail, buttons: [options.yes, "取消"], defaultId: 1, cancelId: 1, noLink: true });
  return r.response === 0;
}

/** Only this explicit action may interrupt a session. If the count changes from
 * idle to busy, the first shutdown is refused and the person must confirm again. */
async function quitCompletely(): Promise<void> {
  if (quittingCompletely || appQuitting) return;
  const conn = host;
  if (!conn) {
    appQuitting = true;
    app.quit();
    return;
  }
  quittingCompletely = true;
  try {
    const status = await readHostJson<{ running: number }>(conn, "/api/health");
    const confirmInterrupt = (n: number) => ask({
      message: `有 ${n} 个会话或后台任务正在运行，停止后台会中断当前工作。`,
      detail: "如果希望会话继续，请取消并选择「退出 Studio（会话继续）」。重新打开 Studio 后可查看回复、处理审批。",
      yes: "中断工作并退出",
    });
    const running = status?.running ?? 0;
    const confirmed = running > 0 ? await confirmInterrupt(running) : await ask({
      message: "停止后台并退出 Studio？",
      detail: "停止后，值守和自动接单等后台服务会暂停，直到下次启动 Studio。",
      yes: "停止后台并退出",
    });
    if (!confirmed || host !== conn || appQuitting) return;
    let answer = await requestShutdown(conn, running > 0);
    if (!answer.ok && answer.reason === "running") {
      // Work admitted after the idle confirmation has not yet been approved for interruption.
      if (running > 0 || !await confirmInterrupt(answer.running) || host !== conn || appQuitting) return;
      answer = await requestShutdown(conn, true);
    }
    if (!answer.ok) {
      if (answer.reason === "running") return; // more came up while asking: the person asks again
      const pid = conn.pid ? `（进程 ${conn.pid}）` : "";
      const why = answer.reason === "unsupported" ? `Studio 的后台${pid}是更早的版本启动的，不能从这里关掉。` : `Studio 的后台${pid}没有回应，没能让它关掉：${answer.message}`;
      const yes = await ask({ message: why, detail: "可以先退出窗口和托盘，保留后台。重新打开 Studio 后可再次尝试停止后台。", yes: "只退出窗口和托盘" });
      if (!yes) return;
      leaveRunning = true;
      trace?.note("host", `完全退出: the Host was left running (${answer.reason})`);
    } else {
      // Stopping: nothing to start again; out of sight while the Host finishes (closing sessions takes a moment).
      stopKeepAlive?.();
      mainWindow?.hide();
      focusWindow?.hide();
      tray?.setToolTip("AMO Studio · 正在退出…");
      trace?.note("host", `完全退出: the Host is stopping${answer.running ? ` (${answer.running} sessions interrupted)` : ""}`);
      const owner = conn.runtimePid ?? conn.pid;
      if (owner && !(await waitForExit(owner, 30_000))) trace?.note("host", "完全退出: the Runtime still runs after 30 s; quitting anyway");
    }
    appQuitting = true;
    app.quit();
  } finally {
    quittingCompletely = false;
  }
}

function exitDesktop() {
  if (!host || appQuitting || quittingCompletely) return;
  leaveRunning = true;
  appQuitting = true;
  app.quit();
}

function restartDesktop() {
  if (testMode || !host || appQuitting || quittingCompletely) return;
  const restart = join(studioRoot, "..", "restart-amo.bat");
  if (!app.isPackaged && !portableDir && resolve(dataDir).toLowerCase() === join(studioRoot, ".data").toLowerCase() && existsSync(restart)) {
    // The source coordinator owns this restart, including its cancelable build
    // and rollback. A custom data directory must never touch the default one.
    void shell.openPath(restart).then(error => { if (error) dialog.showErrorBox("未能重启 Studio", error); });
    return;
  }
  appQuitting = true;
  app.relaunch({ args: [...process.argv.slice(1).filter((arg) => !arg.startsWith("--amo-expect-host=")), "--amo-expect-host=" + host.pid] });
  app.quit();
}

function trayItems(devUi = false): Array<{ label: string; click: () => void } | { type: "separator" }> {
  return [
    { label: "打开 Studio", click: showMain },
    { label: "重启 Studio", click: restartDesktop },
    ...(devUi ? [{ label: "恢复安装版界面", click: () => void leaveDevUi() }] : []),
    { type: "separator" },
    { label: "退出 Studio（会话继续）", click: exitDesktop },
    { label: "停止后台并退出", click: () => void quitCompletely() },
  ];
}

/**
 * 设置 → 测试功能 → 开发界面目录 (2026-11-05): the windows' UI comes from a worktree's build; when that build does not
 * even draw the window (so its own 恢复安装版 cannot be clicked), the tray puts the installed one back and reloads.
 */
async function devUiOn(): Promise<boolean> {
  const conn = host;
  if (!conn) return false;
  const s = await readHostJson<{ devUiDir?: string | null }>(conn, "/api/settings", 800);
  return !!s?.devUiDir;
}
async function leaveDevUi(): Promise<void> {
  const conn = host;
  if (!conn || !(await putHostJson(conn, "/api/settings", { devUiDir: null }))) return;
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed() && w.webContents.getURL().startsWith(conn.url)) w.webContents.reload();
}

/** The menu on a right-click (2026-10-29, the user: like 便签's, not Windows' own; @amo-studio/traymenu). */
const trayStyle = { label: "AMO Studio 菜单", width: 208 };
const trayWindow = new TrayMenu(trayStyle);
function trayEntries(devUi: boolean): MenuEntry[] {
  const entries: MenuEntry[] = [{ kind: "title", label: "AMO Studio" }];
  for (const i of trayItems(devUi)) entries.push("label" in i ? { kind: "item", label: i.label, strong: i.click === showMain, run: i.click } : { kind: "rule" });
  return entries;
}
async function openTrayMenu(): Promise<void> {
  trayWindow.open(trayEntries(await devUiOn()));
}

/** The tray icon at each scale Windows may ask for: assets/icon-16…32.png (scripts/make-icons.mjs), else the window icon shrunk. */
function trayImage(): Electron.NativeImage {
  const image = nativeImage.createEmpty();
  for (const [size, scaleFactor] of [
    [16, 1],
    [20, 1.25],
    [24, 1.5],
    [32, 2],
  ] as const) {
    const file = join(here, "..", "assets", `icon-${size}.png`);
    if (existsSync(file)) image.addRepresentation({ scaleFactor, buffer: readFileSync(file) });
  }
  return image.isEmpty() ? nativeImage.createFromPath(APP_ICON).resize({ width: 16, height: 16 }) : image;
}

function createTray(): void {
  tray = new Tray(trayImage());
  tray.setToolTip("AMO Studio");
  tray.on("click", showMain);
  tray.on("right-click", () => void openTrayMenu());
}

/** The running Studio for this data directory. */
const shellFile = join(dataDir, "shell.json");
const backgroundFile = join(dataDir, "desktop-exit.json");
const startedAt = new Date().toISOString();
function writeShellFile(ready = false): void {
  try {
    const temp = shellFile + "." + process.pid + ".tmp";
    writeFileSync(temp, JSON.stringify({ pid: process.pid, hostPid: host?.pid, ready, exe: process.execPath, desktopRestart: !testMode, version: STUDIO_VERSION, startedAt }, null, 2));
    renameSync(temp, shellFile);
  } catch {
    // Diagnostic only.
  }
}
function removeShellFile(): void {
  try {
    const was = JSON.parse(readFileSync(shellFile, "utf8")) as { pid?: unknown };
    if (was.pid === process.pid) rmSync(shellFile, { force: true });
  } catch {
    // not there, or another shell's
  }
}

/** A version change is always user initiated. The Host also checks for a racing new session. */
async function prepareUpdateRestart() {
  if (!host || quittingCompletely) throw new Error("正在启动或退出，请稍后重试。");
  const conn = host;
  const health = await readHostJson<{ running?: number }>(conn, "/api/health");
  if (!health || health.running !== 0) throw new Error("请等会话全部结束后再重启 Studio。");
  const reply = await requestShutdown(conn, false);
  if (!reply.ok) throw new Error(reply.reason === "running" ? "还有会话正在运行，暂不重启。" : "后台没有正常退出，请稍后重试。");
  stopKeepAlive?.();
  const owner = conn.runtimePid ?? conn.pid;
  if (owner && !(await waitForExit(owner, 30_000))) throw new Error("后台还没有退出，未打开新版本。");
}

function installVersionIpc() {
  const source = !app.isPackaged && !portableDir && existsSync(join(studioRoot, "..", ".git")) && existsSync(join(studioRoot, "scripts", "release.mjs")) && existsSync(join(studioRoot, "scripts", "amo-tools.mjs"));
  const test = globalThis as { __amoReleaseConfirmed?: boolean; __amoReleaseRun?: Run };
  // An isolated test shell may supply a fake runner, never run the publisher or gh.
  const runner: Run | undefined = testMode ? async (...args) => {
    if (args[1].includes("--dry-run")) {
      if (process.env.AMO_STUDIO_TEST_RELEASE_ERROR) throw new Error(process.env.AMO_STUDIO_TEST_RELEASE_ERROR);
      return;
    }
    if (!test.__amoReleaseRun) throw new Error("测试窗口禁止发布。");
    await test.__amoReleaseRun(...args);
  } : undefined;
  const jobs = source ? new VersionJobs(studioRoot, runner, join(dataDir, "logs", "releases")) : null;
  const packageVersion = (name: string) => readJsonFile<{ version: string }>(join(studioRoot, "packages", name, "package.json"))?.version;
  // When electron is launched with dist/main.js directly, getVersion() reports the Electron runtime.
  const version = app.isPackaged ? app.getVersion() : packageVersion("app") ?? "dev";
  const bundled = Object.entries({ reviewer: "Reviewer", notes: "便签" }).flatMap(([pkg, name]) => {
    const version = packageVersion(pkg);
    return version ? [{ name, version }] : [];
  });
  const { updater, mode } = desktopUpdates({ id: "studio", version, test: testMode, sourceRoot: source ? studioRoot : undefined,
    beforeRestart: async () => {
      if (jobs?.current?.state === "running") throw new Error("请等打包完成后再重启。");
      await prepareUpdateRestart();
    } });
  updater?.subscribe(() => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("amo:versions-changed");
  });
  const workbench = (event: Electron.IpcMainInvokeEvent) => {
    const win = mainWindow;
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame || !host ||
      new URL(event.senderFrame.url).origin !== new URL(process.env.AMO_STUDIO_DEV_URL ?? host.url).origin) throw new Error("只允许在 Studio 主窗口操作工具版本");
    return win;
  };
  ipcMain.handle("amo:versions", (event) => {
    workbench(event);
    const view: VersionView = { mode, version, bundled, updates: updater?.view() ?? null, job: jobs?.current ?? null };
    return { ...view, pending: pendingUpdates(view) };
  });
  ipcMain.handle("amo:versions-update", (event, action: UpdateAction) => {
    workbench(event);
    if (!updater) throw new Error("缺少可信的 GitHub 更新来源。");
    return updater.run(action);
  });
  // The packaged shell registers no publishing endpoints, including for direct IPC calls.
  if (!jobs) return;
  ipcMain.handle("amo:versions-history", (event) => {
    workbench(event);
    return jobs.logs.history();
  });
  ipcMain.handle("amo:versions-log", (event, id: string, offset: number) => {
    workbench(event);
    return jobs.logs.read(id, offset);
  });
  ipcMain.handle("amo:versions-catalog", (event) => {
    workbench(event);
    return releaseCatalog(studioRoot);
  });
  ipcMain.handle("amo:versions-prepare", async (event, request: ReleaseRequest) => {
    workbench(event);
    const catalog = await releaseCatalog(studioRoot);
    await checkRelease(studioRoot, catalog, request, runner, jobs.logs);
    return jobs.prepare(catalog, request);
  });
  ipcMain.handle("amo:versions-cancel", (event, token: string) => {
    workbench(event);
    jobs.cancel(token);
  });
  ipcMain.handle("amo:versions-start", async (event, token: string) => {
    workbench(event);
    if (testMode) test.__amoReleaseConfirmed = true;
    if (testMode && !test.__amoReleaseRun) {
      jobs.cancel(token);
      return;
    }
    jobs.start(await releaseCatalog(studioRoot), token);
  });
}

const quitAsked = (argv: readonly string[]) => argv.includes("--amo-quit");
const detachAsked = (argv: readonly string[]) => argv.some((arg) => arg.startsWith("--amo-detach-desktop="));

if (!app.requestSingleInstanceLock() || quitAsked(process.argv) || detachAsked(process.argv)) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    if (reviews.reportArgs(argv)) return;
    // The restart script owns relaunch and rollback. A delayed signal cannot close its replacement.
    if (detachAsked(argv)) {
      if (host && (!testMode || !host.child) && !quittingCompletely && argv.includes("--amo-detach-desktop=" + process.pid)) app.quit();
      return;
    }
    if (quitAsked(argv)) return void quitCompletely();
    // A user launched Studio again: bring the existing window forward, also out of the tray (never happens in tests).
    if (mainWindow && !testMode) bringForward(mainWindow);
  });

  ipcMain.handle("amo:host", () => (host ? { url: host.url, token: host.token } : null));
  ipcMain.handle("amo:restart", (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame || !host) return;
    if (testMode) {
      (globalThis as { __amoRestartCount?: number }).__amoRestartCount = ((globalThis as { __amoRestartCount?: number }).__amoRestartCount ?? 0) + 1;
      return;
    }
    restartDesktop();
  });
  ipcMain.on("amo:workbench-ready", (event, url: unknown) => {
    if (!appQuitting && host && host.url === url && mainWindow?.webContents === event.sender && event.senderFrame === event.sender.mainFrame) writeShellFile(true);
  });
  installVersionIpc();
  ipcMain.handle("amo:report-links", async (event, action: unknown) => {
    if (!host || mainWindow?.webContents !== event.sender || event.senderFrame !== event.sender.mainFrame ||
        process.platform !== "win32" || (action !== "status" && action !== "enable" && action !== "disable")) return "unavailable";
    const settings = await readHostJson<StudioSettings>(host, "/api/settings");
    const orders = settings?.internalPlugins?.find(p => p.id === "orders");
    if (!orders?.installed || !orders.enabled || orders.stopping || !orders.permissions.includes("orders.manage") ||
        mainWindow?.webContents !== event.sender || event.senderFrame !== event.sender.mainFrame) return "unavailable";
    // Tests supply their own protocol adapter. Never fall through to the user's associations.
    const protocols = testMode ? (globalThis as { __amoReportProtocols?: Parameters<typeof manageReportLinks>[0] }).__amoReportProtocols : app;
    if (!protocols) return "unavailable";
    const entry = app.isPackaged ? null : join(studioRoot, "scripts", "open-report.mjs");
    if (entry && !existsSync(entry)) return "unavailable";
    const state = manageReportLinks(protocols, process.execPath, entry, action);
    if (!testMode && app.isPackaged && state !== "other") {
      if (action === "disable") writeJsonFile(reportOptOut(), { disabled: true });
      if (action === "enable") rmSync(reportOptOut(), { force: true });
    }
    return state;
  });
  installTeamGorillaView(() => mainWindow, () => host, prefs);
  // The pages draw the title bar and its window buttons (minimise, maximise / restore, close), each for its own window
  // (2026-10-29: 书签, the 画布小窗, Git Review, the viewer and the setup too). The workbench's × only hides it: its
  // close handler (createMainWindow) does that.
  installWindowControls();
  // Copy through the main process: navigator.clipboard needs a focused document, which is not always the case.
  // Tests never touch the user's clipboard; they read the recorded text instead.
  // A page's top bar needs this much width (CSS px, lib/fitWidth.ts): the window keeps at least that, never less than
  // the minimum it was made with (2026-10-23: Review's buttons from 历史 to 刷新 always on one line).
  const madeMin = new WeakMap<BrowserWindow, number[]>();
  ipcMain.on("amo:min-width", (event, px: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed() || typeof px !== "number" || !Number.isFinite(px) || px < 0 || px > 10_000) return;
    if (!madeMin.has(win)) madeMin.set(win, win.getMinimumSize());
    const [floorW, floorH] = madeMin.get(win)!;
    const frame = win.getSize()[0]! - win.getContentSize()[0]!;
    const want = Math.max(floorW!, Math.ceil(px * event.sender.getZoomFactor()) + frame);
    win.setMinimumSize(want, floorH!);
    const [w, h] = win.getSize();
    if (w! < want && !win.isMaximized() && !win.isFullScreen()) win.setSize(want, h!);
  });
  // 「AMO 娘」 (2026-10-26): while she is the 桌宠, the workbench's window icon (title bar, taskbar) is hers and shows
  // her face for the work (ui/src/focus/mascot.ts); the app's icon otherwise. Pinned to the taskbar, Windows shows the
  // shortcut's icon instead (not tried).
  ipcMain.on("amo:app-icon", (event, face: unknown) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return;
    const file = typeof face === "string" && /^(0\d-[a-z]+|icon)$/.test(face) ? join(here, "..", "assets", "mascot", `${face}.png`) : APP_ICON;
    const icon = existsSync(file) ? file : APP_ICON;
    if (testMode) (globalThis as { __amoAppIcon?: string }).__amoAppIcon = icon;
    mainWindow.setIcon(icon);
  });
  ipcMain.on("amo:taskbar-badge", (event, count: unknown, image: unknown) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return;
    if (image !== null && (typeof image !== "string" || image.length > 32_768 || !image.startsWith("data:image/png;base64,"))) return;
    const overlay = count > 0 && typeof image === "string" ? nativeImage.createFromDataURL(image) : null;
    if (count > 0 && (!overlay || overlay.isEmpty() || overlay.getSize().width !== 32 || overlay.getSize().height !== 32)) return;
    // A native overlay also works for pinned taskbar shortcuts; setIcon alone cannot update those.
    if (process.platform === "win32") mainWindow.setOverlayIcon(overlay, count ? `${count} 项待处理` : "");
    else app.setBadgeCount(count);
    if (testMode) (globalThis as { __amoTaskbarBadge?: unknown }).__amoTaskbarBadge = { count, image: overlay?.toDataURL() ?? null };
  });
  ipcMain.handle("amo:copy-file", async (event, path: unknown) => {
    if (!host || !mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame ||
      new URL(event.sender.getURL()).origin !== new URL(process.env.AMO_STUDIO_DEV_URL ?? host.url).origin) throw new Error("只能在 Studio 主窗口复制文件");
    const file = await copySourceFile(path, testMode).catch(() => { throw new Error("无法复制本机文件"); });
    if (testMode) (globalThis as { __amoCopiedFile?: string }).__amoCopiedFile = file;
  });
  ipcMain.handle("amo:copy", (_event, text: unknown) => {
    if (typeof text !== "string") return;
    if (testMode) ((globalThis as { __amoCopied?: string[] }).__amoCopied ??= []).push(text);
    else clipboard.writeText(text);
  });
  ipcMain.handle("amo:copy-message", async (_event, input: unknown) => {
    const value = input as { text?: unknown; html?: unknown; png?: unknown } | null;
    if (typeof value?.text !== "string" || typeof value.html !== "string") throw new Error("Invalid message clipboard formats");
    const { text, html, png } = value;
    const item = new ClipboardItem({
      ...(text ? { "text/plain": text } : {}),
      "text/html": html,
      ...(png instanceof Uint8Array ? { "image/png": new Blob([new Uint8Array(png)], { type: "image/png" }) } : {}),
    });
    if (testMode) {
      // Exercise the same formats in the hidden test shell without replacing the user's clipboard.
      (globalThis as { __amoCopiedMessage?: unknown }).__amoCopiedMessage = {
        text: text ? await (await item.getType("text/plain")).text() : "",
        html: await (await item.getType("text/html")).text(),
        png: item.types.includes("image/png") ? Buffer.from(await (await item.getType("image/png")).arrayBuffer()).toString("base64") : null,
      };
      return;
    }
    await clipboard.write([item]);
  });
  // Links in replies open in the system browser; only http(s) is allowed through.
  ipcMain.handle("amo:open-external", async (_event, url: unknown) => {
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return;
    // Automated tests record the URL. An interactive demo explicitly opts in to opening the browser.
    if (testMode) {
      ((globalThis as { __amoOpenedUrls?: string[] }).__amoOpenedUrls ??= []).push(url);
      if (process.env.AMO_STUDIO_TEST_EXTERNAL_LINKS !== "1") return;
    }
    await shell.openExternal(url);
  });
  // 界面大小 (2026-10-15): one zoom for every Studio page, kept for the next start. Chromium zooms by origin, so
  // setting it on one page sets it on all of them; each page gets it again when it loads.
  const setUiScale = (scale: number) => {
    prefs.setUiScale(scale);
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.setZoomFactor(scale);
    if (focusWindow) rescaleFocusWindow(focusWindow, scale);
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send("amo:ui-scale-changed", scale);
  };
  app.on("web-contents-created", (_e, contents) => {
    contents.on("did-finish-load", () => contents.setZoomFactor(prefs.uiScale()));
  });
  ipcMain.handle("amo:ui-scale-get", () => prefs.uiScale());
  ipcMain.handle("amo:hdr-get", () => ({ enabled: prefs.hdr(), active: hdrActive }));
  ipcMain.handle("amo:hdr-set", (_event, on: unknown) => {
    prefs.setHdr(on === true);
  });
  ipcMain.on("amo:window-bg", (_event, hex: unknown) => {
    if (typeof hex === "string") prefs.setWindowBg(hex);
  });
  ipcMain.handle("amo:ui-scale-set", (_event, scale: unknown) => {
    if (uiScaleOk(scale)) setUiScale(scale);
  });
  /** Ctrl + = / - / 0 in a Studio page: one step bigger, smaller, back to 100%. */
  const stepUiScale = (dir: 1 | -1 | 0) => {
    const cur = UI_SCALES.findIndex((s) => Math.abs(s - prefs.uiScale()) < 0.001);
    const next = dir === 0 ? 1 : UI_SCALES[Math.max(0, Math.min(UI_SCALES.length - 1, cur + dir))]!;
    if (Math.abs(next - prefs.uiScale()) > 0.001) setUiScale(next);
  };
  stepUiScaleRef = stepUiScale;
  ipcMain.handle("amo:focus-get", () => focusWindow !== null);
  ipcMain.handle("amo:focus-set", (_event, on: unknown) => setFocusVisible(on === true));
  // Only the Focus window may set its own shape and click-through.
  ipcMain.on("amo:focus-shape", (event, rects: unknown, dragRects: unknown) => {
    if (!focusWindow || event.sender !== focusWindow.webContents || !Array.isArray(rects)) return;
    const isRect = (r: unknown): r is { x: number; y: number; width: number; height: number } => !!r && ["x", "y", "width", "height"].every((k) => Number.isFinite((r as Record<string, unknown>)[k]));
    focusDrag?.setArea(Array.isArray(dragRects) && isRect(dragRects[0]) ? dragRects.slice(0, 12).filter(isRect) : []);
    const ok = rects
      .slice(0, 8)
      .filter(isRect)
      .map((r) => ({ x: Math.round(r.x), y: Math.round(r.y), width: Math.max(1, Math.round(r.width)), height: Math.max(1, Math.round(r.height)) }));
    if (!ok.length) return;
    // The page reports its own (zoomed) CSS pixels; the window's shape is in screen points.
    const z = focusWindow.webContents.getZoomFactor() || 1;
    focusWindow.setShape(z === 1 ? ok : ok.map((r) => ({ x: Math.round(r.x * z), y: Math.round(r.y * z), width: Math.max(1, Math.round(r.width * z)), height: Math.max(1, Math.round(r.height * z)) })));
    trace?.note("focus", "focus-shape", ok.map((r) => `${r.width}×${r.height}@${r.x},${r.y}`).join(" ") + (z === 1 ? "" : ` zoom=${z}`));
    if (testMode) (globalThis as { __amoFocusShape?: unknown }).__amoFocusShape = ok;
  });
  ipcMain.on("amo:focus-pointer", (event) => pagePressed(event.sender));
  // Focus sends its robot flying, or calls it back; the robot's own page asks what to say and says it was caught.
  ipcMain.on("amo:bot-fly", (event, message: unknown) => {
    if (focusWindow && event.sender === focusWindow.webContents && typeof message === "string") bot.fly(message.slice(0, 120), focusWindow.getBounds());
  });
  ipcMain.on("amo:bot-land", (event) => {
    if (focusWindow && event.sender === focusWindow.webContents) bot.land();
  });
  ipcMain.handle("amo:bot-message", () => bot.message());
  ipcMain.on("amo:bot-shape", (event, rects: unknown) => {
    if (Array.isArray(rects)) bot.setShape(event.sender, rects as Array<{ x: number; y: number; width: number; height: number }>);
  });
  ipcMain.on("amo:bot-caught", (event) => bot.caught(event.sender));
  ipcMain.on("amo:focus-mouse", (event, ignore: unknown) => {
    if (!focusWindow || event.sender !== focusWindow.webContents) return;
    // Only changes reach Windows (2026-10-20): ignoring with `forward` installs a system-wide mouse hook that runs on
    // this thread, so every desktop mouse event waits on it; re-setting it on each pointerover churned it needlessly.
    if (focusMouseSet.get(event.sender) === (ignore === true)) return;
    focusMouseSet.set(event.sender, ignore === true);
    if (ignore === true !== focusIgnoring) trace?.note("focus", ignore === true ? "ignore-mouse on" : "ignore-mouse off");
    focusIgnoring = ignore === true;
    focusWindow.setIgnoreMouseEvents(ignore === true, { forward: true });
    if (testMode) (globalThis as { __amoFocusIgnore?: boolean }).__amoFocusIgnore = ignore === true;
  });
  ipcMain.on("amo:focus-drag", (event, step: unknown, point?: { x?: unknown; y?: unknown }) => {
    if (!focusWindow || event.sender !== focusWindow.webContents) return;
    const x = point?.x;
    const y = point?.y;
    focusDrag?.handle(step, typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null);
  });
  // "在工作台打开" from Focus: the workbench shows that task and session (and comes forward, except in tests).
  ipcMain.handle("amo:open-in-workbench", (_event, target: unknown) => {
    const t = target as { taskId?: unknown; sessionId?: unknown; show?: unknown; passage?: unknown; topicId?: unknown; calloutId?: unknown; settings?: unknown; botId?: unknown; responsibility?: unknown; requestId?: unknown } | null;
    // No (or an empty) taskId opens the board: scheduler proposals, and topic sessions from Focus. `show`: only bring
    // the window forward, where it is (Focus's icon, 2026-10-15).
    if (!mainWindow) return;
    if (t?.show !== true) {
      const taskId = typeof t?.taskId === "string" ? t.taskId : "";
      const passage = taskId && typeof t?.sessionId === "string" ? passageOf(t.passage) : null;
      // 画布审阅 (2026-10-27): a topic's canvas, with a question there to open.
      const topic = !taskId && typeof t?.topicId === "string" && t.topicId ? { topicId: t.topicId, ...(typeof t.calloutId === "string" && t.calloutId ? { calloutId: t.calloutId } : {}) } : {};
      const station = !taskId && !t?.topicId && typeof t?.botId === "string" && t.botId ? { botId: t.botId } : {};
      mainWindow.webContents.send("amo:navigate", { taskId, ...(taskId && t?.responsibility === true ? { responsibility: true, ...(typeof t.requestId === "string" ? { requestId: t.requestId } : {}) } : {}), ...(taskId && typeof t?.sessionId === "string" ? { sessionId: t.sessionId } : {}), ...(passage ? { passage } : {}), ...topic, ...station });
    }
    if (testMode) {
      const g = globalThis as { __amoMainShown?: number };
      g.__amoMainShown = (g.__amoMainShown ?? 0) + 1;
      return;
    }
    bringForward(mainWindow);
  });
  // 主窗口回到屏幕中央 (Focus's menu, 2026-10-19): the workbench, at its size, in the middle of the display Focus is on
  // (where the person is looking), and in front — for a window dragged off every screen. Tests only record where.
  // Only locally selected windows are eligible. The phone never sees the picker or window names.
  ipcMain.handle("amo:mobile-window",async(event,id?:string,ticket?:string)=>{
    const sender=event.sender;
    const server = host;
    if (!server || !ticket || sender !== mainWindow?.webContents || event.senderFrame !== sender.mainFrame ||
        new URL(sender.getURL()).origin !== new URL(process.env.AMO_STUDIO_DEV_URL ?? server.url).origin) throw new Error("无法读取窗口");
    const verify = async () => {
      const state = await readHostJson<import("@amo-studio/protocol").DeviceState>(server, "/api/devices");
      if (server !== host || !state?.address || !state.screenRequests?.some(r => r.ticket === ticket &&
          state.trusted.some(p => p.id === r.peer && p.rights.includes("screen")))) throw new Error("远程截图请求已失效。");
    };
    await verify();
    const sources=await desktopCapturer.getSources({types:["window"],thumbnailSize:id?{width:1600,height:1050}:{width:0,height:0}});
    await verify();
    if(!id)return sources.map(s=>({id:s.id,name:s.name}));
    const shot=sources.find(s=>s.id===id)?.thumbnail;
    if(!shot||shot.isEmpty())throw new Error("请重新选择未最小化的窗口");
    return "data:image/jpeg;base64,"+shot.toJPEG(78).toString("base64");
  });
  // Only Studio's trusted top frame can capture a portion of its own content. Never capture the desktop.
  ipcMain.handle("amo:outcome-frame", async (event, rect: Electron.Rectangle) => {
    const sender = event.sender;
    if (!host || event.senderFrame !== sender.mainFrame || new URL(sender.getURL()).origin !== new URL(process.env.AMO_STUDIO_DEV_URL ?? host.url).origin ||
        !rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) throw new Error("无法读取当前画面。");
    const scale = sender.getZoomFactor();
    const shot = await sender.capturePage({ x: Math.round(rect.x * scale), y: Math.round(rect.y * scale),
      width: Math.round(rect.width * scale), height: Math.round(rect.height * scale) });
    if (shot.isEmpty()) throw new Error("画面为空，请重新打开页面。");
    return shot.toDataURL();
  });
  ipcMain.handle("amo:main-center", () => {
    if (!mainWindow) return;
    const all = displays();
    const display = focusWindow ? displayFor(focusWindow.getBounds(), all) : (all.find((d) => d.id === screen.getPrimaryDisplay().id) ?? all[0]);
    if (!display) return;
    const next = centreIn(mainWindow.isMaximized() || mainWindow.isMinimized() ? mainWindow.getNormalBounds() : mainWindow.getBounds(), display.workArea);
    trace?.note("main", "center", `${next.width}×${next.height}@${next.x},${next.y}`);
    if (testMode) {
      (globalThis as { __amoMainCentered?: unknown }).__amoMainCentered = { ...next, display: display.workArea };
      return;
    }
    if (mainWindow.isFullScreen()) mainWindow.setFullScreen(false);
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    mainWindow.setBounds(next);
    bringForward(mainWindow);
  });
  // Studio's own folder picker lists, makes and renames folders through these (folders.ts, 2026-10-25).
  installFolderIpc();
  ipcMain.handle("amo:pick-git-editor", async () => {
    if (testMode) return (globalThis as { __amoPickGitEditor?: string | null }).__amoPickGitEditor ?? null;
    const result = await dialog.showOpenDialog({ title: "选择 Git 编辑器", properties: ["openFile"], filters: [{ name: "程序", extensions: ["exe"] }] });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
  // The system dialog: only where Studio's own picker is not (every picker before 2026-10-25). From 设置 → 项目与目录 → 默认路径
  // (2026-10-17) when set. Tests read what it would start at and pick for it.
  ipcMain.handle("amo:pick-directory", async (_e, start?: unknown) => {
    const defaultPath = typeof start === "string" && start.trim() && existsSync(start.trim()) ? start.trim() : undefined;
    if (testMode) {
      const g = globalThis as { __amoPickDirectory?: { started: Array<string | null>; answer: string | null } };
      g.__amoPickDirectory ??= { started: [], answer: null };
      g.__amoPickDirectory.started.push(defaultPath ?? null);
      return g.__amoPickDirectory.answer;
    }
    const options = { title: "选择工作区文件夹", properties: ["openDirectory" as const], ...(defaultPath ? { defaultPath } : {}) };
    // Not modal to the main window: when an Explorer extension hangs the dialog, Studio stays usable (2026-10-25).
    const result = await dialog.showOpenDialog(options);
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });

  app
    .whenReady()
    .then(async () => {
      if (dataChoice.firstRun) {
        const chosen = await runSetup({ portableDir: portableDir!, configPath: dataChoice.configPath!, defaultDir: dataDir, preload: join(here, "preload.cjs"), icon: APP_ICON, testMode });
        // Start again with the saved choice (data dir, profile and lock all follow it). Tests just end here: a relaunched
        // process would escape the test harness.
        if (chosen && !testMode) app.relaunch();
        app.exit(0);
        return;
      }
      // Every window's resizes, with what its page saw (the main window flickered when dragged, 2026-10-15).
      trace = new ResizeTrace(dataDir, process.env.AMO_STUDIO_TRACE_RESIZE === "1" || (!testMode && process.env.AMO_STUDIO_TRACE_RESIZE !== "0"));
      trace.watchStalls();
      if (trace.on) {
        const nameOf = (w: BrowserWindow) => (w === mainWindow ? "main" : w === focusWindow ? "focus" : (new URL(w.webContents.getURL() || "about:blank").hash.slice(1).split("?")[0] || "window"));
        app.on("browser-window-created", (_e, w) => trace!.attach(w, () => nameOf(w)));
        ipcMain.on("amo:trace", (event, summary: unknown) => {
          const w = BrowserWindow.fromWebContents(event.sender);
          trace!.page(w ? nameOf(w) : "?", summary);
        });
      }
      // Throwaway profiles of earlier first-run setups (they cannot be removed while their process runs). Off the main
      // thread, and a file still held (EBUSY) no longer ends the start (2026-10-20).
      for (const name of safeList(tmpdir())) if (/^amo-studio-setup-\d+$/.test(name)) void rm(join(tmpdir(), name), { recursive: true, force: true }).catch(() => undefined);
      const link: HostLinkOptions = {
        dataDir,
        hostBin: join(studioRoot, "packages", "host", "dist", "bin.js"),
        uiDir: join(studioRoot, "packages", "ui", "dist"),
        ...(process.env.AMO_STUDIO_PORT !== undefined ? { port: Number(process.env.AMO_STUDIO_PORT) } : {}),
        attached: testMode && process.env.AMO_STUDIO_TEST_DETACHED !== "1",
        version: STUDIO_VERSION,
      };
      const expectedPid = process.env.AMO_STUDIO_EXPECT_HOST ?? process.argv.find((arg) => arg.startsWith("--amo-expect-host="))?.split("=")[1];
      delete process.env.AMO_STUDIO_EXPECT_HOST;
      // Cancel the prior desktop's idle exit before the very first health probe.
      try { rmSync(backgroundFile, { force: true }); }
      catch { console.warn("Could not remove the desktop exit marker. The live window also prevents idle shutdown."); }
      host = await connectHost(expectedPid ? { ...link, expectedPid: Number(expectedPid) } : link);
      if (dataChoice.source === "previous" && dataChoice.configPath) writePortableConfig(dataChoice.configPath, { dataDir });
      writeShellFile();
      // The Host crashed or was killed: start it again; the windows reconnect and say what happened.
      stopKeepAlive = keepHostAlive({
        link,
        current: () => host!,
        onRestarted: (conn) => {
          const retained = !!conn.runtimePid && host?.runtimePid === conn.runtimePid;
          host = conn;
          writeShellFile();
          for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send("amo:host-restarted", retained);
        },
        // Also into logs/resize-trace.log (2026-10-27): the shell runs detached, so its console went nowhere.
        log: (line) => {
          console.error(`[${new Date().toISOString()}] ${line}`);
          trace?.note("host", line);
        },
        ...(process.env.AMO_STUDIO_KEEPALIVE_MS ? { intervalMs: Number(process.env.AMO_STUDIO_KEEPALIVE_MS) } : {}),
        // Asked to stop (完全退出 from another window): this shell goes with it (2026-10-29).
        onStopped: () => {
          trace?.mark("host", "the Host was asked to stop; quitting with it");
          appQuitting = true;
          app.quit();
        },
      });
      mainWindow = createMainWindow(host);
      reviews.startReports();
      mainWindow.on("closed", () => {
        mainWindow = null;
        // Focus, the review and the viewer windows live with the workbench window.
        focusWindow?.destroy();
        bot.destroy();
        reviews.closeAll();
        viewers.closeAll();
      });
      if (prefs.focus(!testMode)) setFocusVisible(true);
      // The tray (2026-10-29). Tests make no icon: they reach its menu through these.
      if (!testMode) createTray();
      else
        Object.assign(globalThis, {
          __studioTray: () => trayItems().map((i) => ("label" in i ? i.label : "—")),
          __studioTrayPreview: () => {
            const entries = trayEntries(false);
            return { html: menuHtml(entries, trayStyle.label), height: menuHeight(entries), width: trayStyle.width };
          },
          __studioTrayClick: (label: string) => {
            const item = trayItems().find((i) => "label" in i && i.label === label);
            if (item && "click" in item) item.click();
          },
        });
      // 便签 is a program of its own (packages/notes, 2026-10-23): started with Studio, brought up from the title bar.
      installNotesLink({
        studioRoot,
        dataDir,
        host,
        testMode,
        log: (line) => console.error(`[${new Date().toISOString()}] ${line}`),
        // A 待办's tag (问题 #10): as 在工作台打开 from Focus does.
        openTask: (t) => {
          if (!mainWindow) return;
          mainWindow.webContents.send("amo:navigate", t);
          if (testMode) {
            const g = globalThis as { __amoMainShown?: number; __amoTodoOpened?: unknown[] };
            g.__amoMainShown = (g.__amoMainShown ?? 0) + 1;
            (g.__amoTodoOpened ??= []).push(t);
            return;
          }
          bringForward(mainWindow);
        },
      });
      // The file marks window (文件标记).
      installMarksWindow({ url: process.env.AMO_STUDIO_DEV_URL ?? `${host.url}/`, preload: join(here, "preload.cjs"), icon: APP_ICON, testMode, mainWindow });
      installOutcomeWindow({ url: process.env.AMO_STUDIO_DEV_URL ?? `${host.url}/`, preload: join(here, "preload.cjs"), icon: APP_ICON, testMode, mainWindow });
      installCanvasWindow({ url: process.env.AMO_STUDIO_DEV_URL ?? `${host.url}/`, preload: join(here, "preload.cjs"), icon: APP_ICON, testMode, mainWindow });
      installBotDesktop({ url: process.env.AMO_STUDIO_DEV_URL ?? `${host.url}/`, preload: join(here, "preload.cjs"), icon: APP_ICON, testMode, mainWindow,
        access: desktopAccess(mainWindow, ipcMain, () => host) });
      if (!testMode) {
        // Displays unplugged, rearranged or rescaled: keep both windows reachable.
        const refit = () => {
          if (focusWindow) refitFocusWindow(focusWindow, prefs.uiScale());
          if (mainWindow && !mainWindow.isMaximized() && !mainWindow.isFullScreen()) {
            const current = mainWindow.getBounds();
            const next = mainBounds(current, current);
            const moved = next.x !== current.x || next.y !== current.y || next.width !== current.width || next.height !== current.height;
            trace?.note("main", moved ? "display-refit-setBounds" : "display-refit");
            if (moved) mainWindow.setBounds(next);
          }
        };
        // Once a burst of display changes settles (docking, DPI, the taskbar moving send several at once).
        let refitTimer: ReturnType<typeof setTimeout> | undefined;
        const refitSoon = () => {
          clearTimeout(refitTimer);
          refitTimer = setTimeout(refit, 200);
        };
        screen.on("display-added", refitSoon);
        screen.on("display-removed", refitSoon);
        screen.on("display-metrics-changed", refitSoon);
        powerMonitor.on("lock-screen", () => bot.setPaused(true));
        powerMonitor.on("suspend", () => bot.setPaused(true));
        powerMonitor.on("unlock-screen", () => bot.setPaused(false));
        powerMonitor.on("resume", () => bot.setPaused(false));
      }
    })
    .catch((err: unknown) => {
      console.error("AMO Studio failed to start:", err);
      // Said to the person, not only logged (2026-10-28): the shell runs detached, and without a window it just
      // vanished. A Host that said why in words (data of a newer Studio) is shown as it is. Tests only log.
      if (!testMode && !managedRestart) {
        const detail = err instanceof Error ? err.message : String(err);
        const text = err instanceof HostStartError ? (err.forPerson ?? `Studio 的后台（Host）没能启动：${detail}\n\n记录在 ${join(dataDir, "host.log")}。`) : `启动时出错：${detail}`;
        dialog.showErrorBox("AMO Studio 没能启动", text);
      }
      app.exit(1);
    });

  app.on("window-all-closed", () => {
    trace?.mark("quit", "every window closed");
    app.quit();
  });

  // Each step of quitting, written at once (2026-11-05): Studio 0.9.36 once hung after 重启 — windows
  // and helper processes gone, the process left — with nothing in the log after "quitting with it".
  app.on("quit", (_event, code) => trace?.mark("quit", `quit (exit code ${code})`));
  process.once("exit", (code) => trace?.mark("quit", `process exit ${code}`));

  let quitting = false;
  app.on("before-quit", (event) => {
    trace?.mark("quit", "before-quit");
    // Now the workbench window really closes (× only hides it).
    appQuitting = true;
    // Quitting stops (in tests) or leaves the Host; it is not to be restarted.
    stopKeepAlive?.();
    // The Host is resident; only a Host this shell attached (tests) stops with the app.
    if (quitting || !host?.child || !testMode || leaveRunning) return;
    event.preventDefault();
    quitting = true;
    void stopHost(host).finally(() => app.quit());
  });
  app.on("will-quit", () => {
    trace?.mark("quit", "will-quit");
    if (leaveRunning && host?.runtimePid) {
      try { writeFileSync(backgroundFile, JSON.stringify({ runtimePid: host.runtimePid, desktopPid: process.pid })); }
      catch { console.warn("Could not arm idle shutdown. The Runtime is still running."); }
    }
    removeShellFile();
    tray?.destroy();
    tray = null;
    // Still here well after will-quit (the hang above, if JavaScript still runs then): end the process. The Host is
    // its own process and the windows are gone; nothing is lost. Unref'd: it never keeps a quitting process alive.
    setTimeout(() => {
      trace?.mark("quit", "still running 10 s after will-quit: ending the process");
      app.exit(0);
    }, 10_000).unref();
  });

  // A window's page process crashed (or ran out of memory): load it again; the Host and the sessions never stopped.
  // A page that keeps crashing is left alone after three tries in a minute.
  const crashes = new WeakMap<Electron.WebContents, number[]>();
  app.on("render-process-gone", (_event, contents, details) => {
    if (details.reason === "clean-exit" || contents.isDestroyed()) return;
    const now = Date.now();
    const recent = (crashes.get(contents) ?? []).filter((t) => now - t < 60_000);
    recent.push(now);
    crashes.set(contents, recent);
    console.error(`[${new Date().toISOString()}] a window's page process stopped (${details.reason}, exit ${details.exitCode})${recent.length > 3 ? "; not reloading it again" : "; reloading"}`);
    if (recent.length <= 3) contents.reload();
  });
}

function safeList(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function createMainWindow(conn: HostConnection): BrowserWindow {
  // No menu bar (File / Edit / View…): everything lives in the page. Reload and DevTools stay on their keys below.
  Menu.setApplicationMenu(null);
  // Remembered bounds, pulled back onto a display if that display is gone (tests always sit off-screen).
  const saved = testMode ? null : prefs.main();
  const bounds = testMode ? { width: 1440, height: 900 } : mainBounds(saved?.bounds ?? null, { width: 1440, height: 900 });
  const win = new BrowserWindow({
    ...bounds,
    // The smallest size: kept by the resize handler below, not by the window (2026-10-15 flicker; see there).
    ...(windowMinSize ? { minWidth: MAIN_MIN.width, minHeight: MAIN_MIN.height } : {}),
    title: "AMO Studio",
    icon: APP_ICON,
    // Before the page paints: the light (editorial) theme is the default.
    backgroundColor: prefs.windowBg(),
    // No system title bar: the page's top bar is the title bar and draws the window buttons in its own style
    // (AMO_STUDIO_NATIVE_FRAME=1 keeps the system's, to compare the resize flicker).
    ...(nativeFrame ? {} : { titleBarStyle: "hidden" as const }),
    // Test windows sit off-screen, out of the taskbar, and are shown without activation so they keep painting for
    // capturePage but never take focus (LOOP_RULES red line 7).
    show: false,
    ...(testMode ? { x: -32000, y: -32000, skipTaskbar: true, focusable: false } : {}),
    paintWhenInitiallyHidden: true,
    // No 置顶 for the workbench any more (2026-10-31, 问题 #4): one left on in shell-prefs.json is no longer applied,
    // since there is no button left to turn it off.
    webPreferences: {
      preload: join(here, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: !testMode,
    },
  });
  // The smallest size (2026-10-15): growing the window by its corner, every other resize briefly set it to exactly its
  // minimum, 960×600 (the flicker; with the system title bar too), without any will-resize asking for it — the
  // window's own minimum constraint snapping it there. So the window has no minimum and a drag below it is refused here
  // instead. AMO_STUDIO_WINDOW_MIN=1 puts the window's own minimum back, to compare.
  if (!windowMinSize)
    win.on("will-resize", (event, next) => {
      if (next.width >= MAIN_MIN.width && next.height >= MAIN_MIN.height) return;
      event.preventDefault();
      trace?.note("main", `min-refused ${next.width}×${next.height}`);
    });
  // × (the page's, Alt+F4) only hides the window (2026-10-29, the user): Studio and the Host stay, in the tray, and the
  // sessions go on. Quitting (完全退出, Windows shutting down) closes it for real.
  win.on("close", (event) => {
    if (appQuitting) return;
    event.preventDefault();
    win.hide();
    trace?.note("main", "hidden (×): Studio stays in the tray");
  });
  win.on("session-end", () => {
    appQuitting = true;
  });
  sendMaximized(win);
  // Without a menu, the usual keys: F5 / Ctrl+R reload, F12 / Ctrl+Shift+I DevTools.
  win.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    const key = input.key.toLowerCase();
    if (key === "f5" || (input.control && !input.shift && key === "r")) {
      event.preventDefault();
      win.webContents.reload();
    } else if (key === "f12" || (input.control && input.shift && key === "i")) {
      event.preventDefault();
      win.webContents.toggleDevTools();
    } else if (input.control && !input.alt && (key === "=" || key === "+" || key === "-" || key === "0")) {
      event.preventDefault();
      stepUiScaleRef(key === "0" ? 0 : key === "-" ? -1 : 1);
    }
  });
  // The workbench never opens other windows or navigates away from the Host / dev server origin.
  const allowedOrigin = new URL(process.env.AMO_STUDIO_DEV_URL ?? conn.url).origin;
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event, url) => {
    if (new URL(url).origin !== allowedOrigin) event.preventDefault();
  });
  win.once("ready-to-show", () => {
    if (testMode) win.showInactive();
    else {
      if (saved?.maximized) win.maximize();
      win.show();
    }
  });
  if (!testMode) {
    // Where the window is, kept as it changes (2026-10-19): a Studio that is killed (a restart, the task manager) never
    // gets its close, so remembering only then lost every resize. Written once the window has been still a moment.
    let soon: NodeJS.Timeout | null = null;
    const remember = () => {
      if (soon) clearTimeout(soon);
      soon = null;
      if (win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
      prefs.setMain({ bounds: win.getNormalBounds(), maximized: win.isMaximized() });
    };
    const later = () => {
      if (soon) clearTimeout(soon);
      soon = setTimeout(remember, 500);
    };
    win.on("resize", later);
    win.on("move", later);
    win.on("maximize", later);
    win.on("unmaximize", later);
    win.on("close", remember);
  }
  void win.loadURL(process.env.AMO_STUDIO_DEV_URL ?? `${conn.url}/`);
  return win;
}

/** A bookmarked passage to flash in the workbench (书签, 2026-10-19), or null when the value is not one. */
function passageOf(v: unknown): { itemId: string; start: number; end: number; quote: string } | null {
  const p = v as { itemId?: unknown; start?: unknown; end?: unknown; quote?: unknown } | null;
  if (!p || typeof p.itemId !== "string" || typeof p.quote !== "string" || !Number.isInteger(p.start) || !Number.isInteger(p.end)) return null;
  return { itemId: p.itemId, start: p.start as number, end: p.end as number, quote: p.quote.slice(0, 8000) };
}
