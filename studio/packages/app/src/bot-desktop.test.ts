import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BrowserWindow, desktopCapturer, globalShortcut, ipcMain } from "electron";
import { installBotDesktop, type DesktopAccess, type DesktopPlan } from "./bot-desktop.js";

const { handlers, review, windows } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(), review: vi.fn(), windows: [] as BrowserWindow[],
}));
vi.mock("./review-drag.js", () => ({ reviewDrag: () => ({ clear() {}, covered: () => false, drop: review }) }));
vi.mock("./outside-target.js", () => ({ inspectOutside: vi.fn(async () => ({ kind: "window", title: "测试" })) }));
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  class Window extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { mainFrame: {}, setWindowOpenHandler() {}, getZoomFactor: () => 1, send: vi.fn() });
    constructor() { super(); windows.push(this as unknown as BrowserWindow); }
    static fromWebContents(sender: unknown) { return windows.find(win => win.webContents === sender); }
    destroyed = false;
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.emit("closed"); }
    isVisible() { return true; }
    getContentBounds() { return { x: 0, y: 0, width: 100, height: 100 }; }
    hide = vi.fn();
    showInactive = vi.fn();
    setMenuBarVisibility() {}
    async loadURL() {}
  }
  return {
    ipcMain: Object.assign(new EventEmitter(), { handle: (key: string, fn: (...args: unknown[]) => unknown) => handlers.set(key, fn) }),
    BrowserWindow: Window, desktopCapturer: { getSources: vi.fn() }, globalShortcut: { register: vi.fn(() => true), unregister: vi.fn() },
    screen: { getCursorScreenPoint: () => ({ x: 120, y: 120 }), getAllDisplays: () => [{ bounds: { x: 0, y: 0, width: 200, height: 200 } }] },
  };
});

function fixture() {
  const main = new BrowserWindow();
  let version = 1, enabled = true;
  let revoke!: () => void;
  const plan = vi.fn<DesktopAccess["plan"]>(async (action, capture) => {
    if (!enabled) throw new Error("已停用");
    return { version, capture, hide: action === "point" || action === "region-hidden", timeoutMs: 240, maxBytes: 1024 };
  });
  installBotDesktop({
    url: "http://localhost:47900/", icon: "", preload: "", testMode: false, mainWindow: main,
    access: { plan, current: v => enabled && v === version, enabled: () => enabled, onRevoke: cb => { revoke = cb; } },
  });
  const owner = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  return {
    main, plan,
    disable: () => { enabled = false; version++; revoke(); },
    enable: () => { enabled = true; version++; },
    open: () => handlers.get("amo:open-bot-desktop")!(owner, "bot"),
    drop: (pick: boolean | "region" | "region-hidden") => handlers.get("outside:drop")!(owner, "bot", pick, "", true),
  };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  windows[0]?.destroy();
  windows.length = 0;
  handlers.clear();
  ipcMain.removeAllListeners();
  vi.clearAllMocks();
  vi.useRealTimers();
});

it("keeps Git Review drops available without opening a desktop picker or capturing an unrecognized target", async () => {
  const { disable, open, drop } = fixture();
  disable();
  const item = { kind: "file", title: "review" };
  review.mockResolvedValueOnce(item);
  expect(await drop(false)).toEqual(item);
  expect(await drop(false)).toBeUndefined();
  await expect(open()).rejects.toThrow("已停用");
  await expect(drop("region")).rejects.toThrow("已停用");
  expect(windows).toHaveLength(1);
  expect(desktopCapturer.getSources).not.toHaveBeenCalled();
});

it("does not resume an older plan after disable and re-enable", async () => {
  const { plan, disable, enable, drop, open } = fixture();
  let reply!: (value: DesktopPlan) => void;
  plan.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
  const pending = drop("region-hidden");
  expect(windows).toHaveLength(1);
  disable();
  enable();
  reply({ version: 1, capture: true, hide: true, timeoutMs: 100, maxBytes: 0 });
  await pending;
  expect(windows).toHaveLength(1);
  await open();
  expect(windows[1]?.isDestroyed()).toBe(false);
  disable();
  expect(windows[1]?.isDestroyed()).toBe(true);
});

it("releases the region picker, hidden workbench and shortcut on revoke and honors the next plan's deadline", async () => {
  const { main, disable, enable, drop } = fixture();
  const region = drop("region-hidden");
  await vi.advanceTimersByTimeAsync(1);
  expect(main.hide).toHaveBeenCalledOnce();
  disable();
  await region;
  expect(windows[1]?.isDestroyed()).toBe(true);
  expect(main.showInactive).toHaveBeenCalledOnce();
  expect(globalShortcut.unregister).toHaveBeenCalledWith("Escape");
  enable();
  const point = drop(true);
  await vi.advanceTimersByTimeAsync(239);
  expect(windows[2]?.isDestroyed()).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await point;
  expect(windows[2]?.isDestroyed()).toBe(true);
  expect(globalShortcut.unregister).toHaveBeenCalledTimes(2);
  expect(desktopCapturer.getSources).not.toHaveBeenCalled();
});
