import { BrowserWindow, ipcMain, screen, type Size } from "electron";
import { placeBotDesktop } from "./placement.js";
import { installOutside } from "./outside.js";
import type { DesktopAssistantPlan, DesktopAssistantRequest } from "@amo-studio/protocol";

export type DesktopPlan = DesktopAssistantPlan;

export interface DesktopAccess {
  plan(action: DesktopAssistantRequest["action"], capture: boolean): Promise<DesktopPlan>;
  current(version: number): boolean;
  enabled(): boolean;
  onRevoke(cancel: () => void): void;
}

interface Options {
  url: string;
  preload: string;
  icon: string;
  testMode: boolean;
  mainWindow: BrowserWindow;
  access: DesktopAccess;
}

// One window per robot. Reopening it preserves any draft, including its in-memory picture previews.
export function installBotDesktop({ url, preload, icon, testMode, mainWindow, access }: Options) {
  const windows = new Map<string, BrowserWindow>();
  const expanded = new WeakMap<BrowserWindow, Size>();

  function resize(win: BrowserWindow, action: "fold" | "expand" | "left" | "right") {
    const b = win.getBounds();
    const area = screen.getDisplayMatching(b).workArea;
    const scale = win.webContents.getZoomFactor() || 1;
    const minWidth = Math.round(324 * scale), minHeight = Math.round(296 * scale);
    let { width, height } = b;
    if (action === "fold") {
      if (expanded.has(win)) return;
      expanded.set(win, { width, height });
      width = Math.round(248 * scale);
      height = Math.round(64 * scale);
      win.setMinimumSize(width, height);
      win.setResizable(false);
    } else if (action === "expand") {
      const original = expanded.get(win);
      if (!original) return;
      expanded.delete(win);
      win.setResizable(true);
      win.setMinimumSize(minWidth, minHeight);
      width = Math.max(minWidth, original.width);
      height = Math.max(minHeight, original.height);
    }
    const bounds = placeBotDesktop(b, { width, height }, area, action);
    win.setBounds(testMode ? { ...bounds, x: -32000, y: -32000 } : bounds);
  }

  ipcMain.handle("amo:open-bot-desktop", async (event, id: unknown) => {
    if (event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame || typeof id !== "string" || !/^[\w-]{1,80}$/u.test(id)) throw new Error("无法打开这个机器人。");
    const { version } = await access.plan("open", false);
    await openAssistant(id, version);
  });
  const owns = (win: BrowserWindow) => access.enabled() && !win.isDestroyed() && [...windows.values()].includes(win);
  const cancelOutside = installOutside(mainWindow, preload, testMode, openAssistant, owns, access);
  async function openAssistant(id: string, version: number) {
    const available = () => !mainWindow.isDestroyed() && access.current(version);
    if (!available()) throw new Error("桌面助手已停用或授权已变化。");
    const existing = windows.get(id);
    if (existing && !existing.isDestroyed()) {
      resize(existing, "expand");
      if (!testMode) {
        if (existing.isMinimized()) existing.restore();
        existing.show();
        existing.focus();
      }
      return existing;
    }
    const scale = mainWindow.webContents.getZoomFactor() || 1;
    const win = new BrowserWindow({
      width: Math.round(396 * scale), height: Math.round(458 * scale), minWidth: Math.round(324 * scale), minHeight: Math.round(296 * scale),
      title: "桌面助手", titleBarStyle: "hidden", alwaysOnTop: true, maximizable: false, fullscreenable: false,
      icon, show: false, paintWhenInitiallyHidden: true,
      ...(testMode ? { x: -32000, y: -32000, skipTaskbar: true, focusable: false } : {}),
      webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: !testMode },
    });
    windows.set(id, win);
    win.on("closed", () => { if (windows.get(id) === win) windows.delete(id); });
    win.setMenuBarVisibility(false);
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", event => event.preventDefault());
    win.once("ready-to-show", () => {
      if (available() && windows.get(id) === win && !win.isDestroyed()) win.showInactive();
    });
    try {
      await win.loadURL(url + "#bot-desktop?id=" + id);
      if (!available() || windows.get(id) !== win || win.isDestroyed()) throw new Error("桌面助手窗口已关闭。");
      return win;
    } catch (error) {
      if (!win.isDestroyed()) win.destroy();
      throw error;
    }
  }

  ipcMain.handle("amo:dock-bot-desktop", (event, action: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || !owns(win) || event.senderFrame !== win.webContents.mainFrame) return;
    if (action === "left" || action === "right" || action === "fold" || action === "expand") resize(win, action);
  });
  function closeAll() {
    cancelOutside();
    for (const win of windows.values()) if (!win.isDestroyed()) win.destroy();
    windows.clear();
  }
  access.onRevoke(closeAll);
  mainWindow.once("closed", closeAll);
}
