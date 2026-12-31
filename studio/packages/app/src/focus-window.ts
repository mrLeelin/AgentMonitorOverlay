import { BrowserWindow, screen, type WebContents } from "electron";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DragActivation, EatenClicks } from "./focus-clicks.js";
import { HTCLIENT, onWindowMessage, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEACTIVATE } from "./window-messages.js";
import { clampInto, placeFocus, placeMain, refitFocus, type DisplayInfo, type Point, type Rect, type Size } from "./placement.js";

// The Focus window: a small frameless, transparent, always-on-top panel in a corner of the screen that answers one
// question, "what needs me right now". It never takes focus. The window's shape is only what the page draws (panel,
// robot, settings — the page reports them); clicks anywhere else go to the windows below (2026-10-15: before, the
// whole window ignored the mouse until the page saw the pointer enter, which the title row's drag area never let it).

export const FOCUS_W = 380;
export const FOCUS_H = 560;

/** 界面大小 (2026-10-15): the zoom of every Studio page. Chromium zooms by origin, so Focus is zoomed too. */
export const UI_SCALES = [0.9, 1, 1.1, 1.25, 1.4] as const;
export function uiScaleOk(v: unknown): v is number {
  return typeof v === "number" && UI_SCALES.some((s) => Math.abs(s - v) < 0.001);
}

export interface FocusOptions {
  url: string;
  preload: string;
  testMode: boolean;
  /** 界面大小: the window grows with its zoomed page. */
  scale: number;
  /** Where the person last left it, if anywhere. */
  saved: Point | null;
}

export function displays(): DisplayInfo[] {
  return screen.getAllDisplays().map((d) => ({ id: d.id, workArea: d.workArea, scaleFactor: d.scaleFactor }));
}

export function createFocusWindow({ url, preload, testMode, scale, saved }: FocusOptions): BrowserWindow {
  const size = focusSize(scale);
  const pos = testMode ? { x: -32000, y: -32000 } : placeFocus(saved, size, displays(), screen.getPrimaryDisplay().id);
  const win = new BrowserWindow({
    ...pos,
    ...size,
    title: "AMO Focus",
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    // Clicking its buttons must not pull focus away from whatever the person is typing in.
    focusable: false,
    show: false,
    paintWhenInitiallyHidden: true,
    // Never throttled (stage 13): it is never focused, and its whole job is to change the moment something needs the
    // person. Its own work is a few small renders per Host event.
    webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
  });
  win.setAlwaysOnTop(true, "floating");
  // Until the page reports its parts: only a strip at the bottom, where the panel's head will be.
  win.setShape([{ x: 10, y: size.height - 60 * scale, width: size.width - 20 * scale, height: 50 * scale }].map(roundRect));
  const origin = new URL(url).origin;
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event, target) => {
    if (new URL(target).origin !== origin) event.preventDefault();
  });
  win.once("ready-to-show", () => win.showInactive());
  void win.loadURL(`${url}#focus`);
  return win;
}

/** The Focus window's size at a 界面大小: its page keeps the same layout, only bigger. */
export function focusSize(scale: number): Size {
  return { width: Math.round(FOCUS_W * scale), height: Math.round(FOCUS_H * scale) };
}

const roundRect = (r: { x: number; y: number; width: number; height: number }) => ({ x: Math.round(r.x), y: Math.round(r.y), width: Math.max(1, Math.round(r.width)), height: Math.max(1, Math.round(r.height)) });

/** A new 界面大小 for an open Focus window: resized with its bottom edge where it was (the panel sits at the bottom). */
export function rescaleFocusWindow(win: BrowserWindow, scale: number): void {
  const b = win.getBounds();
  const size = focusSize(scale);
  win.setBounds({ x: b.x, y: b.y + b.height - size.height, ...size });
  refitFocusWindow(win, scale);
}

/** Keeps a Focus window on screen when displays are unplugged, rearranged or rescaled. */
export function refitFocusWindow(win: BrowserWindow, scale?: number): void {
  const size = focusSize(scale ?? (win.webContents.getZoomFactor() || 1));
  const b = win.getBounds();
  const { x, y } = refitFocus({ x: b.x, y: b.y, ...size }, displays(), screen.getPrimaryDisplay().id);
  const [cx, cy] = win.getPosition();
  // Use setBounds with the fixed target size so Windows fractional DPI cannot grow the window via setPosition().
  if (x !== cx || y !== cy || b.width !== size.width || b.height !== size.height) win.setBounds({ x, y, ...size });
}

/** Bounds for the workbench window from what was remembered, pulled back on screen if needed. */
export function mainBounds(saved: Rect | null, defaultSize: Size): Rect {
  return placeMain(saved, defaultSize, displays(), screen.getPrimaryDisplay().id);
}

interface PrefsData {
  focus?: boolean;
  focusPos?: Point;
  main?: { bounds: Rect; maximized: boolean };
  dialogs?: Partial<Record<"gorillaCard" | "gorillaLogin", Rect>>;
  /** 界面大小 (2026-10-15): the zoom of every Studio page. */
  uiScale?: number;
  /** HDR 显示 (2026-12-15): pass --force-color-profile=scrgb-linear before app.whenReady() on Windows HDR monitors. */
  hdr?: boolean;
  /** 当前皮肤的主底色 (2026-12-15): used as BrowserWindow backgroundColor to prevent cold-start white flash. */
  windowBg?: string;
}

/** Shell preferences that belong to this machine's windows rather than to the Host: Focus on/off and window places. */
export class ShellPrefs {
  private readonly file: string;
  private data: PrefsData;

  constructor(dataDir: string) {
    this.file = join(dataDir, "shell-prefs.json");
    try {
      this.data = existsSync(this.file) ? (JSON.parse(readFileSync(this.file, "utf8")) as PrefsData) : {};
    } catch {
      this.data = {};
    }
  }

  focus(defaultValue: boolean): boolean {
    return this.data.focus ?? defaultValue;
  }

  setFocus(on: boolean): void {
    this.save({ focus: on });
  }

  focusPos(): Point | null {
    return this.data.focusPos ?? null;
  }

  setFocusPos(pos: Point): void {
    this.save({ focusPos: pos });
  }

  main(): PrefsData["main"] | null {
    return this.data.main ?? null;
  }

  setMain(main: NonNullable<PrefsData["main"]>): void {
    this.save({ main });
  }

  rememberDialog(win: BrowserWindow, key: keyof NonNullable<PrefsData["dialogs"]>, testMode: boolean): void {
    const saved = this.data.dialogs?.[key];
    if (saved && [saved.x, saved.y, saved.width, saved.height].every(Number.isSafeInteger) && saved.width > 0 && saved.height > 0) {
      // 验证窗口跟随隐藏的主窗口。正常使用时，显示器拔掉后也要能看到标题和关闭按钮。
      const bounds = { x: saved.x, y: saved.y, width: saved.width, height: saved.height };
      win.setBounds(testMode ? bounds : clampInto(bounds, screen.getDisplayMatching(bounds).workArea));
    }
    // 原单可由父窗口直接 destroy，届时没有 close 事件，也无法再从 closed 读取窗口尺寸。
    let latest: Rect | undefined;
    const track = () => {
      if (win.isVisible() && !win.isMinimized() && !win.isMaximized() && !win.isFullScreen()) latest = win.getBounds();
    };
    win.on("move", track);
    win.on("resize", track);
    win.once("closed", () => {
      if (latest) this.save({ dialogs: { ...this.data.dialogs, [key]: latest } });
    });
  }

  uiScale(): number {
    return uiScaleOk(this.data.uiScale) ? this.data.uiScale : 1;
  }

  setUiScale(scale: number): void {
    this.save({ uiScale: scale });
  }

  hdr(): boolean {
    return this.data.hdr === true;
  }

  setHdr(on: boolean): void {
    this.save({ hdr: on });
  }

  windowBg(): string {
    return typeof this.data.windowBg === "string" && /^#[0-9a-fA-F]{6}$/.test(this.data.windowBg) ? this.data.windowBg : "#040405";
  }

  setWindowBg(hex: string): void {
    if (/^#[0-9a-fA-F]{6}$/.test(hex) && this.data.windowBg !== hex) this.save({ windowBg: hex });
  }

  private save(patch: PrefsData): void {
    this.data = { ...this.data, ...patch };
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(this.data, null, 2));
  }
}

/** Each page's lost-click recovery, by its webContents: the page's pointerdowns reach it here. */
const lostClicks = new WeakMap<WebContents, EatenClicks>();

/** The page in `sender` saw a press (IPC amo:focus-pointer). */
export function pagePressed(sender: WebContents): void {
  lostClicks.get(sender)?.pagePressed();
}

function cursorPoint(testMode: boolean): Point {
  return (testMode && (globalThis as { __amoTestCursor?: Point }).__amoTestCursor) || screen.getCursorScreenPoint();
}

/**
 * Gives back the clicks Chromium drops on a window that never activates (Focus, the flying robot; focus-clicks.ts):
 * a left press that came with WM_MOUSEACTIVATE and that the page did not see is clicked into the page where it was
 * pressed. `note` hears each one given back. Tests drive it through `globalThis[testHook]`.
 */
export function recoverLostClicks(win: BrowserWindow, { testMode, note, testHook = "__amoFocusClicks" }: { testMode: boolean; note(at: Point): void; testHook?: string }): EatenClicks {
  const clicks = new EatenClicks({
    replay: (at) => {
      if (win.isDestroyed()) return;
      const wc = win.webContents;
      wc.sendInputEvent({ type: "mouseMove", x: at.x, y: at.y });
      wc.sendInputEvent({ type: "mouseDown", x: at.x, y: at.y, button: "left", clickCount: 1 });
      wc.sendInputEvent({ type: "mouseUp", x: at.x, y: at.y, button: "left", clickCount: 1 });
      note(at);
    },
  });
  // Where the pointer is in the window's content, in DIP (sendInputEvent's units; the page's zoom applies after).
  const pointer = (): Point => {
    const cursor = cursorPoint(testMode);
    const b = win.getContentBounds();
    return { x: Math.round(cursor.x - b.x), y: Math.round(cursor.y - b.y) };
  };
  onWindowMessage(win, WM_MOUSEACTIVATE, (_w, l) => {
    const hit = l.readUInt16LE(0);
    const message = l.readUInt16LE(2);
    clicks.activated(hit === HTCLIENT && message === WM_LBUTTONDOWN ? pointer() : null);
  });
  onWindowMessage(win, WM_LBUTTONUP, () => clicks.released());
  lostClicks.set(win.webContents, clicks);
  // Tests cannot make Windows send WM_MOUSEACTIVATE; they drive the recovery itself.
  if (testMode) (globalThis as Record<string, unknown>)[testHook] = { activated: (at: Point | null) => clicks.activated(at), released: () => clicks.released(), pointer };
  return clicks;
}

/** Moves Focus without Windows drawing a drag outline around its entire transparent window. */
export function trackFocusDrag(win: BrowserWindow, { testMode, onMoved }: { testMode: boolean; onMoved(pos: Point): void }) {
  let area: Rect[] = [];
  let grab: Point | null = null;
  let moved = false;
  const activation = new DragActivation({
    allow: (on) => {
      if (win.isDestroyed()) return;
      win.setFocusable(on);
      win.setSkipTaskbar(true);
      if (!on && win.isFocused()) win.blur();
    },
  });
  const zoom = () => win.webContents.getZoomFactor() || 1;
  const hit = ({ x, y }: Point) => {
    const contains = (r: Rect) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;
    const [handle, ...buttons] = area;
    return !!handle && contains(handle) && !buttons.some(contains);
  };
  const finish = () => {
    const save = moved;
    grab = null;
    moved = false;
    activation.finished();
    if (!save || win.isDestroyed()) return;
    const { x, y } = win.getBounds();
    onMoved({ x, y });
  };
  const preparePress = (cursor: Point) => {
    const b = win.getContentBounds();
    const z = zoom();
    if (hit({ x: (cursor.x - b.x) / z, y: (cursor.y - b.y) / z })) activation.pressed();
  };
  onWindowMessage(win, WM_MOUSEACTIVATE, (_w, l) => {
    if (l.readUInt16LE(0) === HTCLIENT && l.readUInt16LE(2) === WM_LBUTTONDOWN) preparePress(cursorPoint(testMode));
  });
  win.on("blur", finish);
  win.webContents.on("did-start-loading", () => {
    area = [];
    finish();
  });
  win.webContents.on("render-process-gone", finish);
  // Playwright's off-screen presses do not send WM_MOUSEACTIVATE.
  if (testMode) (globalThis as Record<string, unknown>).__amoFocusDragPress = () => preparePress(cursorPoint(true));
  return {
    setArea(rects: Rect[]) {
      area = rects;
      if (!rects.length) finish();
    },
    handle(step: unknown, point: Point | null) {
      if (step === "end") return finish();
      if (step === "start" && point && hit(point)) {
        const content = win.getContentBounds();
        const bounds = win.getBounds();
        const z = zoom();
        grab = { x: content.x - bounds.x + Math.round(point.x * z), y: content.y - bounds.y + Math.round(point.y * z) };
        activation.started();
      }
      if (step !== "move" || !grab) return;
      const cursor = cursorPoint(testMode);
      const { x, y } = win.getBounds();
      const nx = cursor.x - grab.x;
      const ny = cursor.y - grab.y;
      if (nx === x && ny === y) return;
      if (!moved && Math.hypot(nx - x, ny - y) < 3) return;
      moved = true;
      // setPosition drifts in size on Windows fractional DPI; always pass the intended size.
      win.setBounds({ x: nx, y: ny, ...focusSize(zoom()) });
    },
  };
}
