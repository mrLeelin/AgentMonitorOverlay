import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { expect, it, vi } from "vitest";
import { installOutcomeWindow } from "./outcome-window.js";

const { handle, load } = vi.hoisted(() => ({ handle: vi.fn(), load: vi.fn() }));
vi.mock("@amo-studio/reviewer", () => ({ sendMaximized: vi.fn() }));
vi.mock("electron", () => ({
  ipcMain: { handle, on: vi.fn() },
  BrowserWindow: class {
    constructor(options: { title: string }) {
      const child = createWindow(options.title);
      windows.push(child);
      return child;
    }
  },
}));

function createWindow(title: string) {
  const win = Object.assign(new EventEmitter(), {
    title, webContents: Object.assign(new EventEmitter(), { mainFrame: {}, send: vi.fn(), setWindowOpenHandler: vi.fn() }),
    loadURL: load, isDestroyed: () => false, destroy: (): void => { win.emit("closed"); },
  });
  return win;
}
const windows: ReturnType<typeof createWindow>[] = [];

it("reuses the task preview, clears selection on close or load failure and accepts a retry", async () => {
  const main = createWindow("Studio");
  windows.push(main);
  installOutcomeWindow({ url: "https://studio.invalid/", preload: "", icon: "", testMode: true, mainWindow: main as unknown as BrowserWindow });
  const invoke = (name: string, value?: unknown) => handle.mock.calls.find(([key]) => key === name)![1](
    { sender: main.webContents, senderFrame: main.webContents.mainFrame }, value);
  const first = { workspaceId: "project", taskId: "one", entryId: "edit/a", orderedIds: ["edit/a", "file/b"] };
  const second = { workspaceId: "project", taskId: "two", entryId: "conclusion/c", orderedIds: ["conclusion/c"] };
  for (const target of [first, second]) {
    await invoke("amo:open-outcome", target);
    expect(windows).toHaveLength(2);
    expect(windows[1]!.title).toBe("产出预览");
    expect(windows[1]!.webContents.send).toHaveBeenLastCalledWith("amo:outcome-target", target);
    expect(invoke("amo:outcome-current")).toEqual(target);
  }
  expect(load).toHaveBeenCalledExactlyOnceWith("https://studio.invalid/#outcome");
  windows[1]!.destroy();
  expect(invoke("amo:outcome-current")).toBeNull();
  load.mockRejectedValueOnce(new Error("offline"));
  await expect(invoke("amo:open-outcome", first)).rejects.toThrow("无法加载产出预览窗口");
  expect(invoke("amo:outcome-current")).toBeNull();
  await invoke("amo:open-outcome", second);
  expect(windows).toHaveLength(4);
  expect(windows[3]!.webContents.send).toHaveBeenLastCalledWith("amo:outcome-target", second);
});
