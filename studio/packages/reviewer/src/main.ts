import { auxiliaryUpdates } from "@amo-studio/updates/electron";
import { app, BrowserWindow, clipboard, ClipboardItem, ipcMain, Menu, nativeTheme, shell } from "electron";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startReviewerHost, type RunningReviewerHost } from "@amo-studio/host/reviewer";
import type { HostEvent, ReviewOpenRequest } from "@amo-studio/protocol";
import { setupReviewWindows } from "./review-window.js";
import { setupViewerWindows } from "./viewer-window.js";
import { installWindowControls } from "./window-controls.js";

// AMO Reviewer (2026-10-23): Git Review, the viewer and 查看包 as a program of their own, for any tool or model, not
// only AMO Studio (plans/done/reviewer-standalone.md). It runs a Host of its own with no models — its own data dir, the same
// routes the review pages use — and opens the windows the Host is asked for: `amo-review <folder> --data <its data>`,
// or this program started with a folder. Comments are copied (复制注释); there is nothing to send them to. Bookmarks are
// Studio's and are not shown here. It ends with its last window.
// Env:
//   AMO_REVIEWER_HOME    its home (default %APPDATA%\AMO Reviewer); the Host's data is in its data\
//   AMO_REVIEWER_UI_DIR  the UI build (default packages/ui/dist)
//   AMO_REVIEWER_TEST=1  test mode: windows off-screen, never focused; copies recorded, not put on the clipboard
// Args: <folder> [--file <path>] [--line <n>] [--end-line <n>] [--mode file|changes] [--commit <ref>] [--base <ref>]

const here = dirname(fileURLToPath(import.meta.url));
const testMode = process.env.AMO_REVIEWER_TEST === "1";
const home = resolve(process.env.AMO_REVIEWER_HOME ?? join(app.getPath("appData"), "AMO Reviewer"));
const dataDir = join(home, "data");
const uiDir = resolve(process.env.AMO_REVIEWER_UI_DIR ?? join(here, "..", "..", "ui", "dist"));
const ICON = [join(here, "..", "assets", "icon.png"), join(here, "..", "..", "app", "assets", "icon.png")].find((p) => existsSync(p)) ?? "";
const preload = join(here, "preload.cjs");

app.setPath("userData", join(home, "electron"));
// Its own taskbar group, also when it runs from AMO Studio.exe.
if (process.platform === "win32") app.setAppUserModelId("AMO.Reviewer");

let host: RunningReviewerHost | null = null;
const pageUrl = () => (host ? `${host.info.url}/reviewer.html` : null);
const reviews = setupReviewWindows({ program: "reviewer", url: pageUrl, preload, icon: ICON, testMode });
const viewers = setupViewerWindows({ url: pageUrl, preload, icon: ICON, testMode });

/** What the command line asks to open: a folder (its changes, or a file of it), as `amo-review` takes it. */
export function parseArgs(argv: readonly string[]): ReviewOpenRequest | null {
  // `electron …/main.js <folder>` in development; the portable exe has no script argument: `AMO Reviewer.exe <folder>`.
  const script = argv.findIndex((a) => /main\.js$|[\\/]reviewer$/i.test(a));
  const args = argv.slice(script >= 0 ? script + 1 : 1).filter((a) => !a.startsWith("--inspect"));
  const out: ReviewOpenRequest = {};
  let folder: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const value = args[i + 1];
    if (a === "--file" && value) out.file = (i++, value);
    else if ((a === "--line" || a === "--end-line") && value) out[a === "--line" ? "line" : "endLine"] = (i++, Number(value));
    else if (a === "--mode" && value) {
      if (value !== "file" && value !== "changes") throw new Error("mode must be file or changes");
      out.mode = value;
      i++;
    }
    else if (a === "--commit" && value) out.commit = (i++, value);
    else if (a === "--base" && value) out.base = (i++, value);
    else if (!a.startsWith("--") && !folder) folder = a;
  }
  return folder ? { ...out, path: resolve(folder) } : null;
}

/** Asks the Host to open what the command line names; the Host's event opens the window. */
async function openFromArgs(argv: readonly string[]): Promise<void> {
  if (!host) return;
  let target: ReviewOpenRequest | null = null;
  try {
    target = parseArgs(argv);
    if (target) await host.openReview(target);
  } catch (err) {
    console.error(`AMO Reviewer: cannot open ${String(target?.path ?? "Review")}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The windows the Host is asked for (review_open, view_open, amo-review): as Studio's main window opens them. */
function onHostEvent(e: HostEvent): void {
  if (Date.now() - Date.parse((e as { at?: string }).at ?? "") > 60_000) return;
  if (e.type === "review.open") {
    const t = e.target;
    if (t.mode === "file" && t.file) viewers.open({ path: t.file, workspaceId: t.workspaceId, sessionId: t.sessionId, background: t.background, line: t.line, endLine: t.endLine });
    else reviews.open({ ...t, nonce: `ext-${e.seq}` });
  } else if (e.type === "viewpack.open") {
    viewers.open({ path: "", pack: e.packId, item: e.itemId, sessionId: e.sessionId, background: e.background });
  }
}

/**
 * 主题 (2026-10-29, the user: every tool both): the program's own (Studio's Reviewer windows follow Studio's), in
 * theme.json beside its data; set as the system colours of all its windows, which the pages follow. 浅色 unless chosen.
 */
type Theme = "light" | "dark" | "system";
const themeFile = join(home, "theme.json");
const isTheme = (t: unknown): t is Theme => t === "light" || t === "dark" || t === "system";
function readTheme(): Theme {
  try {
    const t = (JSON.parse(readFileSync(themeFile, "utf8")) as { theme?: unknown }).theme;
    return isTheme(t) ? t : "light";
  } catch {
    return "light";
  }
}

async function start(): Promise<void> {
  Menu.setApplicationMenu(null);
  mkdirSync(dataDir, { recursive: true });
  nativeTheme.themeSource = readTheme();
  ipcMain.handle("amo:theme", () => nativeTheme.themeSource);
  ipcMain.handle("amo:set-theme", (_event, t: unknown) => {
    if (!isTheme(t)) return;
    nativeTheme.themeSource = t;
    try {
      writeFileSync(themeFile, JSON.stringify({ theme: t }, null, 2));
    } catch {
      // still applies until it ends
    }
  });
  host = await startReviewerHost({ dataDir, uiDir, version: app.getVersion(), onEvent: onHostEvent });
  auxiliaryUpdates({ id: "reviewer", version: app.getVersion(), test: testMode }, () =>
    BrowserWindow.getAllWindows().filter(win => !!host && win.webContents.getURL().startsWith(host.info.url + "/reviewer.html")));

  ipcMain.handle("amo:host", () => (host ? { url: host.info.url, token: host.token } : null));
  ipcMain.handle("amo:copy", (_event, text: string) => {
    // Tests run side by side: they record what would be copied instead of taking the person's clipboard.
    if (testMode) ((globalThis as { __reviewerCopied?: string[] }).__reviewerCopied ??= []).push(String(text));
    else clipboard.writeText(String(text));
  });
  ipcMain.handle("amo:copy-message", async (_event, input: unknown) => {
    const value = input as { text?: unknown; html?: unknown; png?: unknown } | null;
    if (value?.text !== "" || value.html !== "" || !(value.png instanceof Uint8Array) || value.png.byteLength > 32 * 1024 * 1024) {
      throw new Error("Invalid image clipboard payload");
    }
    const png = new Uint8Array(value.png);
    const item = new ClipboardItem({ "image/png": new Blob([png], { type: "image/png" }) });
    if (testMode) {
      Object.assign(globalThis, { __reviewerCopiedImage: Buffer.from(await (await item.getType("image/png")).arrayBuffer()).toString("base64") });
      return;
    }
    await clipboard.write([item]);
  });
  ipcMain.handle("amo:open-external", (_event, url: string) => (/^https?:\/\//.test(String(url)) ? shell.openExternal(String(url)) : undefined));
  // The pages draw their own title bars and window buttons (2026-10-29).
  installWindowControls();
  const madeMin = new WeakMap<BrowserWindow, number[]>();
  ipcMain.on("amo:min-width", (event, px: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed() || typeof px !== "number" || !Number.isFinite(px) || px < 0) return;
    if (!madeMin.has(win)) madeMin.set(win, win.getMinimumSize());
    const [floorW, floorH] = madeMin.get(win)!;
    const [width, height] = win.getSize();
    const frame = width! - win.getContentSize()[0]!;
    const want = Math.max(floorW!, Math.min(1600, Math.ceil(px * event.sender.getZoomFactor()) + frame));
    win.setMinimumSize(want, floorH!);
    // Changing the resize limit alone does not expand an already open window on Windows.
    if (width! < want && !win.isMaximized() && !win.isFullScreen()) win.setSize(want, height!);
  });
  if (testMode) Object.assign(globalThis, { __reviewerHost: { url: host.info.url, token: host.token, dataDir } });

  if (!reviews.startReports()) await openFromArgs(process.argv);
}

const runningFile = join(home, "running.json");
function writeRunning(): void {
  try {
    mkdirSync(home, { recursive: true });
    writeFileSync(runningFile, JSON.stringify({ pid: process.pid, exe: process.execPath, startedAt: new Date().toISOString() }, null, 2));
  } catch {
    // Best-effort runtime record.
  }
}
function removeRunning(): void {
  try {
    if ((JSON.parse(readFileSync(runningFile, "utf8")) as { pid?: unknown }).pid === process.pid) rmSync(runningFile, { force: true });
  } catch {
    // not there, or another one's
  }
}

if (!app.requestSingleInstanceLock()) {
  // One runs already: it opens what this start asked for (second-instance) and this one ends.
  app.quit();
} else {
  writeRunning();
  app.on("will-quit", removeRunning);
  app.on("second-instance", (_event, argv) => {
    if (!reviews.reportArgs(argv)) void openFromArgs(argv);
  });
  // Started without a folder it waits for amo-review; it ends with its last window once one was opened.
  let hadWindow = false;
  app.on("browser-window-created", () => (hadWindow = true));
  app.on("window-all-closed", () => {
    if (hadWindow) app.quit();
  });
  // Electron does not await will-quit listeners. Finish releasing the local database and lock before exiting.
  let quitting = false;
  app.on("before-quit", (event) => {
    if (!host) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    void host.shutdown().catch(err => console.error("AMO Reviewer: shutdown failed", err)).finally(() => {
      host = null;
      app.quit();
    });
  });
  void app.whenReady().then(start).catch((err: unknown) => {
    console.error("AMO Reviewer: startup failed", err);
    app.quit();
  });
}
