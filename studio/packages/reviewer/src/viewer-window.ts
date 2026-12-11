import { BrowserWindow, ipcMain } from "electron";
import { opensInBackground, presentPreview, viewerHash, viewerPreviewKey, ViewerSet } from "./viewer-rules.js";
import { sendMaximized } from "./window-controls.js";

// Files and view packs from the same conversation share a preview window. 固定 keeps that window and frees
// the preview slot for the next open.

export interface ViewerWindowOptions {
  /** The UI's address (Host or dev server), once the Host is connected. */
  url(): string | null;
  preload: string;
  icon: string;
  testMode: boolean;
}

/** Handles `amo:open-viewer`, `amo:viewer-pin` and `amo:viewer-state`; returns what closes the viewers with the workbench. */
export function setupViewerWindows(options: ViewerWindowOptions): { closeAll(): void; open(target: unknown): void } {
  const set = new ViewerSet<BrowserWindow>();
  const loading = new Map<BrowserWindow, { hash: string; background: boolean }>();
  let opened = 0;

  // Opened from a page (amo:open-viewer) or, in the AMO Reviewer program, by the main process itself (2026-10-23).
  const open = (target: unknown): void => {
    const hash = viewerHash(target, ++opened);
    const url = options.url();
    if (!hash || !url) return;
    const key = viewerPreviewKey(hash);
    const background = opensInBackground(target);
    const reuse = set.target(key);
    if (reuse && !reuse.isDestroyed()) {
      const pending = loading.get(reuse);
      if (pending) {
        // A later agent update may change the content while the user's click is waiting to be shown.
        loading.set(reuse, { hash, background: pending.background && background });
        return;
      }
      updateHash(reuse, hash);
      presentPreview(reuse, false, background, options.testMode);
      return;
    }
    const win = createViewerWindow(options, new URL(url).origin);
    set.created(win, key);
    loading.set(win, { hash, background });
    win.once("ready-to-show", () => {
      const latest = loading.get(win);
      if (!latest) return;
      loading.delete(win);
      if (latest.hash !== hash) updateHash(win, latest.hash);
      presentPreview(win, true, latest.background, options.testMode);
    });
    win.on("closed", () => {
      loading.delete(win);
      set.closed(win);
    });
    void win.loadURL(`${url}${hash}`).catch(() => {
      loading.delete(win);
      set.closed(win);
      if (!win.isDestroyed()) win.destroy();
    });
  };
  ipcMain.handle("amo:open-viewer", (_event, target: unknown) => open(target));

  // 固定 from the page: this window is kept. Answers whether it is (now) pinned.
  ipcMain.handle("amo:viewer-pin", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return !!win && set.pin(win);
  });
  ipcMain.handle("amo:viewer-state", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return { pinned: !!win && set.isPinned(win) };
  });

  return {
    open,
    closeAll: () => {
      for (const w of set.all()) if (!w.isDestroyed()) w.destroy();
    },
  };
}

function updateHash(win: BrowserWindow, hash: string): void {
  // A window can close before Electron executes the hash update.
  void win.webContents.executeJavaScript(`location.hash = ${JSON.stringify(hash)}`).catch(() => undefined);
}

function createViewerWindow({ preload, icon, testMode }: ViewerWindowOptions, origin: string): BrowserWindow {
  const win = new BrowserWindow({
    // 1060 (was 1000): room in the head for 置顶 left of 最小化 (2026-10-31, 问题 #3), so 文件 mode's buttons still fit.
    width: 1060,
    height: 820,
    minWidth: 520,
    minHeight: 360,
    // The page renames it after the file (document.title).
    title: "查看器",
    icon,
    backgroundColor: "#f5f5f7",
    // No system title bar (2026-10-29): the page's head is the title bar, with its own window buttons.
    titleBarStyle: "hidden",
    // Tests: off-screen, out of the taskbar, never focused (LOOP_RULES red line 7), as the workbench.
    show: false,
    ...(testMode ? { x: -32000, y: -32000, skipTaskbar: true, focusable: false } : {}),
    paintWhenInitiallyHidden: true,
    webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: !testMode },
  });
  sendMaximized(win);
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event, target) => {
    if (new URL(target).origin !== origin) event.preventDefault();
  });
  return win;
}
