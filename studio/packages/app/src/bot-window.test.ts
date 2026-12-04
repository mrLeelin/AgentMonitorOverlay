import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Rect = { x: number; y: number; width: number; height: number };

const createdWindows: FakeWindow[] = [];

class FakeWindow {
  bounds: Rect;
  visible = false;
  destroyed = false;
  setPositionCalls: Array<[number, number]> = [];
  setBoundsCalls: Rect[] = [];
  sent: Array<[string, unknown]> = [];
  private listeners = new Map<string, Array<() => void>>();
  webContents = {
    setWindowOpenHandler: vi.fn(),
    send: (channel: string, payload: unknown) => {
      this.sent.push([channel, payload]);
    },
    getZoomFactor: () => 1,
  };

  constructor(opts: { x?: number; y?: number; width?: number; height?: number }) {
    this.bounds = { x: opts.x ?? 0, y: opts.y ?? 0, width: opts.width ?? 0, height: opts.height ?? 0 };
    createdWindows.push(this);
  }

  setAlwaysOnTop = vi.fn();
  setShape = vi.fn();
  loadURL = vi.fn(() => Promise.resolve());
  on(event: string, fn: () => void) {
    (this.listeners.get(event) ?? this.listeners.set(event, []).get(event)!).push(fn);
  }
  isDestroyed() {
    return this.destroyed;
  }
  isVisible() {
    return this.visible;
  }
  showInactive() {
    this.visible = true;
  }
  hide() {
    this.visible = false;
  }
  destroy() {
    this.destroyed = true;
    this.visible = false;
    for (const fn of this.listeners.get("closed") ?? []) fn();
  }
  getBounds(): Rect {
    // Simulate Windows 150% DPI rounding returning a slightly larger DIP box than requested.
    return { x: this.bounds.x, y: this.bounds.y, width: this.bounds.width + 1, height: this.bounds.height + 1 };
  }
  setPosition(x: number, y: number) {
    this.setPositionCalls.push([x, y]);
    const inflated = this.getBounds();
    this.bounds = { x, y, width: inflated.width, height: inflated.height };
  }
  setBounds(rect: Rect) {
    this.setBoundsCalls.push({ ...rect });
    this.bounds = { ...rect };
  }
}

vi.mock("electron", () => ({
  BrowserWindow: FakeWindow,
  screen: {
    getCursorScreenPoint: () => ({ x: 1200, y: 1200 }),
    getDisplayNearestPoint: () => ({ workArea: { x: 995, y: 1080, width: 1281, height: 752 } }),
  },
}));

vi.mock("./focus-window.js", () => ({
  recoverLostClicks: vi.fn(),
}));

const { BOT_H, BOT_W, botSize, setupBotFlight } = await import("./bot-window.js");

describe("bot window flight sizing and lock-screen pause", () => {
  beforeEach(() => {
    createdWindows.length = 0;
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T00:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("moves with fixed target setBounds and never calls setPosition or drifts across ticks", () => {
    let scale = 1;
    const notes: string[] = [];
    const bot = setupBotFlight({
      url: () => "http://127.0.0.1:47900/",
      preload: "preload.cjs",
      testMode: false,
      scale: () => scale,
      onCaught: vi.fn(),
      note: (what) => notes.push(what),
    });

    bot.fly("等你 5 分钟了！", { x: 1870, y: 1182, width: 380, height: 560 });
    expect(createdWindows).toHaveLength(1);
    const win = createdWindows[0]!;
    expect(win.visible).toBe(true);

    vi.advanceTimersByTime(33 * 60);

    expect(win.setPositionCalls).toEqual([]);
    expect(win.setBoundsCalls.length).toBeGreaterThan(20);
    for (const rect of win.setBoundsCalls) {
      expect(rect.width).toBe(BOT_W);
      expect(rect.height).toBe(BOT_H);
    }

    // Landing and taking off again after a UI scale change uses the new target size, not a drifted getBounds().
    bot.land();
    scale = 1.25;
    const expected = botSize(1.25);
    win.setBoundsCalls.length = 0;
    bot.fly("又等你 5 分钟了！", { x: 1870, y: 1182, width: 380, height: 560 });
    vi.advanceTimersByTime(33 * 10);
    expect(win.setPositionCalls).toEqual([]);
    expect(win.setBoundsCalls.length).toBeGreaterThan(5);
    for (const rect of win.setBoundsCalls) {
      expect(rect.width).toBe(expected.width);
      expect(rect.height).toBe(expected.height);
    }

    bot.destroy();
  });

  it("pauses the flight timer while locked/suspended and resumes cleanly on unlock", () => {
    const bot = setupBotFlight({
      url: () => "http://127.0.0.1:47900/",
      preload: "preload.cjs",
      testMode: false,
      scale: () => 1,
      onCaught: vi.fn(),
      note: vi.fn(),
    });

    bot.fly("等你 5 分钟了！", { x: 1870, y: 1182, width: 380, height: 560 });
    const win = createdWindows[0]!;
    vi.advanceTimersByTime(33 * 5);
    const beforePause = win.setBoundsCalls.length;
    expect(beforePause).toBeGreaterThan(1);

    bot.setPaused(true);
    vi.advanceTimersByTime(60_000);
    expect(win.setBoundsCalls.length).toBe(beforePause);

    bot.setPaused(false);
    vi.advanceTimersByTime(33 * 5);
    expect(win.setBoundsCalls.length).toBeGreaterThan(beforePause);
    for (const rect of win.setBoundsCalls) {
      expect(rect.width).toBe(BOT_W);
      expect(rect.height).toBe(BOT_H);
    }

    bot.destroy();
  });

  it("defers takeoff while paused and skips resume if landed before unlock", () => {
    const bot = setupBotFlight({
      url: () => "http://127.0.0.1:47900/",
      preload: "preload.cjs",
      testMode: false,
      scale: () => 1,
      onCaught: vi.fn(),
      note: vi.fn(),
    });

    bot.setPaused(true);
    bot.fly("锁屏期间满 5 分钟", { x: 1870, y: 1182, width: 380, height: 560 });
    vi.advanceTimersByTime(60_000);
    expect(createdWindows).toHaveLength(0);

    // If landed while still locked, unlocking must not take off.
    bot.land();
    bot.setPaused(false);
    vi.advanceTimersByTime(33 * 5);
    expect(createdWindows).toHaveLength(0);

    // If still wanting to fly when unlocked, it takes off immediately.
    bot.setPaused(true);
    bot.fly("解锁后起飞", { x: 1870, y: 1182, width: 380, height: 560 });
    expect(createdWindows).toHaveLength(0);
    bot.setPaused(false);
    expect(createdWindows).toHaveLength(1);
    expect(createdWindows[0]!.visible).toBe(true);
    vi.advanceTimersByTime(33 * 5);
    expect(createdWindows[0]!.setBoundsCalls.length).toBeGreaterThan(1);

    bot.destroy();
  });
});
