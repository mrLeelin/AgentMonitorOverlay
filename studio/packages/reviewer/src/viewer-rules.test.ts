import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { opensInBackground, presentPreview, viewerHash, viewerPreviewKey, ViewerSet } from "./viewer-rules.js";

const windows: FakeBrowserWindow[] = [];

class FakeBrowserWindow extends EventEmitter {
  destroyed = false;
  readonly webContents = {
    executeJavaScript: vi.fn(async (_script: string) => undefined),
    on: vi.fn(),
    setWindowOpenHandler: vi.fn(),
  };
  finishLoad!: () => void;
  failLoad!: (error: Error) => void;
  readonly loadURL = vi.fn((_url: string) => new Promise<void>((resolve, reject) => {
    this.finishLoad = resolve;
    this.failLoad = reject;
  }));
  readonly show = vi.fn();
  readonly showInactive = vi.fn();
  readonly focus = vi.fn();
  readonly restore = vi.fn();
  readonly isMinimized = () => false;
  readonly isDestroyed = () => this.destroyed;
  destroy() {
    this.destroyed = true;
    this.emit("closed");
  }
  constructor() {
    super();
    windows.push(this);
  }
}

vi.mock("electron", () => ({ BrowserWindow: FakeBrowserWindow, ipcMain: { handle: vi.fn() } }));

it("releases a failed loading slot, then honors a manual reopen while the replacement loads", async () => {
  const { setupViewerWindows } = await import("./viewer-window.js");
  const viewers = setupViewerWindows({ url: () => "http://127.0.0.1:1234/", preload: "", icon: "", testMode: false });
  const sessionId = "s-retry";
  viewers.open({ path: "failed.txt", sessionId, background: true });
  const failed = windows.at(-1)!;
  failed.failLoad(new Error("ERR_CONNECTION_REFUSED"));
  await Promise.resolve();
  expect(failed.isDestroyed()).toBe(true);

  viewers.open({ path: "retry.txt", sessionId, background: true });
  const retry = windows.at(-1)!;
  expect(retry).not.toBe(failed);
  expect(retry.loadURL).toHaveBeenCalledWith(expect.stringContaining("path=retry.txt&session=s-retry"));
  viewers.open({ path: "manual.txt", sessionId, background: false });
  viewers.open({ path: "latest.txt", sessionId, background: true });
  expect(windows.at(-1)).toBe(retry);
  expect(retry.show).not.toHaveBeenCalled();
  retry.finishLoad();
  retry.emit("ready-to-show");
  expect(retry.webContents.executeJavaScript).toHaveBeenCalledWith(expect.stringContaining("path=latest.txt&session=s-retry"));
  expect(retry.show).toHaveBeenCalledTimes(1);
  expect(retry.showInactive).not.toHaveBeenCalled();
  viewers.closeAll();
});

it("routes file and pack identities to the same session, including an isolated remote namespace", () => {
  const key = (target: unknown) => viewerPreviewKey(viewerHash(target, 1)!);
  expect(key({ path: "a.txt", sessionId: "s-a" })).toBe(key({ pack: "vp-a", sessionId: "s-a" }));
  expect(key({ pack: "vp-a", sessionId: "s-a", remote: "task-a" })).not.toBe(key({ path: "a.txt", sessionId: "s-a" }));
  expect(key({ pack: "vp-a", sessionId: "s-a", remote: "task-a" })).toBe(key({ path: "a.txt", sessionId: "s-a", remote: "task-a" }));
  expect(key({ pack: "vp-a", sessionId: "s-a", remote: "task-a" })).not.toBe(key({ pack: "vp-b", sessionId: "s-a", remote: "task-b" }));
  expect(key({ pack: "vp-a" })).toBe(key({ path: "a.txt", sessionId: "invalid id" }));
});

it("shows new AI windows inactive and leaves existing AI windows alone, while manual opens activate", () => {
  const calls: string[] = [];
  const win = {
    showInactive: () => calls.push("showInactive"),
    isMinimized: () => true,
    restore: () => calls.push("restore"),
    show: () => calls.push("show"),
    focus: () => calls.push("focus"),
  };
  for (const [created, background, testMode, expected] of [
    [true, true, false, ["showInactive"]],
    [false, true, false, []],
    [true, false, false, ["show"]],
    [false, false, false, ["restore", "show", "focus"]],
    [true, false, true, ["showInactive"]],
    [false, false, true, []],
  ] as const) {
    presentPreview(win, created, background, testMode);
    expect(calls.splice(0)).toEqual(expected);
  }
  expect(opensInBackground({ background: true })).toBe(true);
  expect(opensInBackground({ sessionId: "s-a" })).toBe(false);
  expect(opensInBackground({ background: "true" })).toBe(false);
});

describe("viewerHash", () => {
  it("opens a 查看包 by its id only", () => {
    expect(viewerHash({ pack: "vp-1", path: "ignored" }, 4)).toBe("#viewer?pack=vp-1&n=4");
    expect(viewerHash({ pack: "bad id!" }, 4)).toBeNull();
    expect(viewerHash({ pack: "vp-1", item: "vi-2" }, 5)).toBe("#viewer?pack=vp-1&item=vi-2&n=5");
    expect(viewerHash({ pack: "vp-1", item: "bad id!" }, 5)).toBe("#viewer?pack=vp-1&n=5");
    // 远程 Reviewer (2026-11-02): a remote task's pack.
    expect(viewerHash({ pack: "vp-1", remote: "task-9" }, 6)).toBe("#viewer?pack=vp-1&remote=task-9&n=6");
    expect(viewerHash({ pack: "vp-1", remote: "bad id!" }, 6)).toBe("#viewer?pack=vp-1&n=6");
  });

  it("carries the file, its project, the lines, the mode and a nonce", () => {
    const h = viewerHash({ path: "G:\\game\\src\\Drop.cs", workspaceId: "ws-1", line: 12, endLine: 20, mode: "changes", sessionId: "s-2" }, 3)!;
    const q = new URLSearchParams(h.slice("#viewer?".length));
    expect(h.startsWith("#viewer?")).toBe(true);
    expect(Object.fromEntries(q)).toEqual({ path: "G:\\game\\src\\Drop.cs", workspace: "ws-1", line: "12", end: "20", mode: "changes", session: "s-2", n: "3" });
  });

  it("drops what is not valid, and refuses a missing path", () => {
    const q = new URLSearchParams(viewerHash({ path: "a.md", workspaceId: "bad id!", line: 0, endLine: 5, mode: "x", sessionId: "s&x=1" }, 1)!.slice(8));
    expect(Object.fromEntries(q)).toEqual({ path: "a.md", n: "1" });
    expect(new URLSearchParams(viewerHash({ path: "a.md", line: 9, endLine: 4 }, 1)!.slice(8)).get("end")).toBeNull();
    for (const bad of [null, {}, { path: "" }, { path: 3 }, { path: "a\nb" }, { path: "x".repeat(1001) }]) expect(viewerHash(bad, 1)).toBeNull();
    // 远程 step 3: a remote task's file, with where its relative name starts.
    const remote = new URLSearchParams(viewerHash({ path: "docs/a.md", remote: "task-1", cwd: "任务文件夹\\docs" }, 2)!.slice(8));
    expect([remote.get("remote"), remote.get("cwd")]).toEqual(["task-1", "任务文件夹\\docs"]);
    expect(new URLSearchParams(viewerHash({ path: "a.md", remote: "bad id!", cwd: "x" }, 2)!.slice(8)).get("remote")).toBeNull();
  });
});

describe("ViewerSet", () => {
  it("pins and replaces one session preview without affecting the others", () => {
    const set = new ViewerSet<string>();
    set.created("a", "s-a");
    set.created("b", "s-b");
    expect(set.target("s-a")).toBe("a");
    expect(set.target("s-b")).toBe("b");
    expect(set.pin("a")).toBe(true);
    expect(set.target("s-a")).toBeNull();
    set.created("next-a", "s-a");
    set.closed("a");
    expect(set.target("s-a")).toBe("next-a");
    expect(set.all()).toEqual(["b", "next-a"]);
  });
  it("reuses one preview window until it is pinned", () => {
    const set = new ViewerSet<string>();
    expect(set.target()).toBeNull();
    set.created("a");
    expect(set.target()).toBe("a");
    expect(set.pin("a")).toBe(true);
    expect(set.isPinned("a")).toBe(true);
    // The next open makes a new preview; the pinned one stays.
    expect(set.target()).toBeNull();
    set.created("b");
    expect(set.target()).toBe("b");
    expect(set.all()).toEqual(["b", "a"]);
  });

  it("forgets closed windows and refuses to pin a stranger", () => {
    const set = new ViewerSet<string>();
    set.created("a");
    set.closed("a");
    expect(set.target()).toBeNull();
    expect(set.pin("z")).toBe(false);
    set.created("b");
    set.pin("b");
    expect(set.pin("b")).toBe(true); // pinning again is harmless
    set.closed("b");
    expect(set.isPinned("b")).toBe(false);
    expect(set.all()).toEqual([]);
  });
});
