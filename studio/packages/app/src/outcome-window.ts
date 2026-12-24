import { BrowserWindow, ipcMain } from "electron";
import type { OutcomeReferenceRequest, OutcomeWindowTarget } from "@amo-studio/protocol";
import { sendMaximized } from "@amo-studio/reviewer";
import type { MarksWindowOptions } from "./marks-window.js";

export function installOutcomeWindow({ url, preload, icon, testMode, mainWindow }: MarksWindowOptions) {
  let win: BrowserWindow | null = null;
  let target: OutcomeWindowTarget | null = null;
  let next = 0;
  const pending = new Map<number, (error?: string) => void>();
  function publish() {
    if (!mainWindow.isDestroyed()) mainWindow.webContents.send("amo:outcome-target", target);
    win?.webContents.send("amo:outcome-target", target);
  }
  ipcMain.handle("amo:outcome-current", event =>
    event.sender === win?.webContents || event.sender === mainWindow.webContents ? target : null);
  ipcMain.handle("amo:open-outcome", async (event, value: OutcomeWindowTarget) => {
    if (event.senderFrame !== event.sender.mainFrame || (event.sender !== mainWindow.webContents && event.sender !== win?.webContents)) throw new Error("无法从此窗口打开产出。");
    const valid = (id: unknown) => typeof id === "string" && !!id && id.length <= 200;
    if (!value || !valid(value.workspaceId) || !valid(value.taskId) || !valid(value.entryId) ||
      !Array.isArray(value.orderedIds) || value.orderedIds.length > 40 || !value.orderedIds.every(valid) || !value.orderedIds.includes(value.entryId))
      throw new Error("产出选择无效。");
    target = value;
    if (!win) {
      const child = new BrowserWindow({
        width: 1060, height: 820, minWidth: 460, minHeight: 390, title: "产出预览", icon, titleBarStyle: "hidden",
        show: false, ...(testMode ? { x: -32000, y: -32000, skipTaskbar: true, focusable: false } : {}),
        webPreferences: { preload, contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: !testMode },
      });
      win = child;
      sendMaximized(child);
      child.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      child.webContents.on("will-navigate", e => e.preventDefault());
      child.once("ready-to-show", () => testMode ? child.showInactive() : child.show());
      child.once("closed", () => {
        win = null;
        target = null;
        publish();
      });
      try {
        await child.loadURL(url + "#outcome");
      } catch {
        if (child.isDestroyed()) return;
        child.destroy();
        throw new Error("无法加载产出预览窗口，请重试。");
      }
    } else if (!testMode) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
    publish();
  });

  // Only the workbench owns the live composer and its unsaved text. Forward a selection,
  // never arbitrary draft text. The Host checks both tasks and the revision there.
  ipcMain.handle("amo:outcome-reference", (event, req: OutcomeReferenceRequest) => {
    if (!target || event.sender !== win?.webContents || event.senderFrame !== event.sender.mainFrame ||
        req?.taskId !== target.taskId || req.workspaceId !== target.workspaceId || req.entryId !== target.entryId)
      throw new Error("产出已切换，请重新选择。");
    return new Promise<void>((resolve, reject) => {
      const id = ++next;
      const timer = setTimeout(() => pending.get(id)?.("未收到工作台确认，请先检查目标草稿。"), 30000);
      pending.set(id, error => {
        clearTimeout(timer);
        pending.delete(id);
        if (error) reject(new Error(error)); else resolve();
      });
      mainWindow.webContents.send("amo:outcome-append", id, req);
    });
  });
  ipcMain.on("amo:outcome-reply", (event, id: number, error?: string) => {
    if (event.sender === mainWindow.webContents) pending.get(id)?.(error);
  });
  mainWindow.once("closed", () => {
    for (const finish of pending.values()) finish("工作台已关闭。");
    win?.destroy();
  });
}
