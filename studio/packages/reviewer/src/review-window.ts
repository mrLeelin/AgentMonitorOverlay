import { BrowserWindow, ipcMain } from "electron";
import { opensInBackground, presentPreview } from "./viewer-rules.js";
import { sendMaximized } from "./window-controls.js";

// The Git Review windows (S11-D): one ordinary window per project or session worktree. Opening the same review again
// brings its window forward.
// A commit from the history (S13-B) opens in a window of its own, one per commit: #review?workspace=…&commit=….
// 2026-10-16: a commit's window can switch to another commit (picked in its 历史); it then counts as that commit's
// window, so opening that commit again brings it forward.

export interface ReviewWindowOptions {
  /** The UI's address (Host or dev server), once the Host is connected. */
  url(): string | null;
  preload: string;
  icon: string;
  testMode: boolean;
}

const ID = /^[\w-]{1,80}$/;
/** A commit, abbreviated or full. */
const COMMIT = /^[0-9a-f]{7,64}$/;
/** A full commit id: the base 外部打开 Review gives (2026-10-18). */
const FULL = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

let opened = 0;

/**
 * `#review?workspace=…&session=…` (or `&commit=…`) for a valid target, null otherwise; `key` names the window: the
 * project's, or the project's commit's. A commit that is not 7–64 hex digits makes the target invalid. Stage 13:
 * `file` (absolute, or relative to the project) selects that file (用 git diff 看), with a nonce `n` so asking for it
 * again still reaches the page.
 */
export function reviewHash(target: unknown): { key: string; hash: string } | null {
  const t = target as { workspaceId?: unknown; sessionId?: unknown; worktreeSessionId?: unknown; turnItemId?: unknown; sessionChanges?: unknown; commit?: unknown; file?: unknown; base?: unknown; baseLabel?: unknown; remote?: unknown; planeDelivery?: { taskId?: unknown; resultId?: unknown } } | null;
  if (typeof t?.workspaceId !== "string" || !ID.test(t.workspaceId)) return null;
  if (t.planeDelivery !== undefined) {
    const { taskId, resultId } = t.planeDelivery ?? {};
    if (typeof taskId !== "string" || !ID.test(taskId) || typeof resultId !== "string" || !ID.test(resultId) ||
        [t.sessionId, t.turnItemId, t.sessionChanges, t.commit, t.base, t.remote, t.worktreeSessionId].some((value) => value !== undefined)) return null;
    const q = new URLSearchParams({ workspace: t.workspaceId, planeTask: taskId, planeResult: resultId, n: String(++opened) });
    return { key: `${t.workspaceId}:plane:${taskId}:${resultId}`, hash: `#review?${q.toString()}` };
  }
  if (t.turnItemId !== undefined && (t.commit !== undefined || t.base !== undefined)) return null;
  if (t.sessionChanges !== undefined && (t.sessionChanges !== true || t.turnItemId !== undefined || t.commit !== undefined || t.base !== undefined || t.remote !== undefined || t.worktreeSessionId !== undefined)) return null;
  if (t.commit !== undefined && (typeof t.commit !== "string" || !COMMIT.test(t.commit))) return null;
  // 外部打开 Review: a base (full id) to compare with, and how the caller named it.
  if (t.base !== undefined && (typeof t.base !== "string" || !FULL.test(t.base))) return null;
  const base = typeof t.base === "string" ? t.base : null;
  const label = base && typeof t.baseLabel === "string" && t.baseLabel && t.baseLabel.length <= 100 && !/[\0\r\n]/.test(t.baseLabel) ? t.baseLabel : null;
  const commit = typeof t.commit === "string" ? t.commit : null;
  const file = typeof t.file === "string" && t.file && t.file.length <= 1000 && !/[\0\r\n]/.test(t.file) ? t.file : null;
  // 远程 Reviewer (2026-11-02): a remote task's project (the task's id), read from the computer it runs on — a window of its own.
  const remote = typeof t.remote === "string" && ID.test(t.remote) ? t.remote : null;
  const worktree = t.worktreeSessionId;
  if (worktree !== undefined && (typeof worktree !== "string" || !ID.test(worktree) || remote || t.turnItemId !== undefined)) return null;
  const scope = `${remote ? `${remote}:` : ""}${t.workspaceId}${worktree ? `:worktree:${worktree}` : ""}`;
  if (commit) {
    const q = new URLSearchParams({ workspace: t.workspaceId, commit });
    if (base) q.set("base", base);
    if (file) {
      q.set("file", file);
      q.set("n", String(++opened));
    }
    if (remote) q.set("remote", remote);
    if (worktree) q.set("worktree", worktree);
    return { key: `${scope}@${base ? `${base}..` : ""}${commit}`, hash: `#review?${q.toString()}` };
  }
  const session = typeof t.sessionId === "string" && ID.test(t.sessionId) ? t.sessionId : null;
  const turn = typeof t.turnItemId === "string" && t.turnItemId.length > 0 && t.turnItemId.length <= 500 && !/[\0\r\n]/.test(t.turnItemId) ? t.turnItemId : null;
  if (t.turnItemId !== undefined && (!turn || !session || base)) return null;
  if (t.sessionChanges && !session) return null;
  const q = new URLSearchParams({ workspace: t.workspaceId });
  if (session) q.set("session", session);
  if (turn) q.set("turnItem", turn);
  if (t.sessionChanges) q.set("sessionChanges", "1");
  if (base) q.set("base", base);
  if (label) q.set("label", label);
  q.set("n", String(++opened));
  if (file) {
    q.set("file", file);
  }
  if (remote) q.set("remote", remote);
  if (worktree) q.set("worktree", worktree);
  const key = turn ? `${scope}:turn:${session}:${turn}` : t.sessionChanges ? `${scope}:session:${session}` : scope;
  return { key, hash: `#review?${q.toString()}` };
}

/** Handles `amo:open-review` from the pages; returns what the main window needs to close the reviews with it. */
export function setupReviewWindows(options: ReviewWindowOptions): { closeAll(): void; open(target: unknown): void } {
  /** Each window and what it shows (its key). */
  const windows = new Map<BrowserWindow, string>();
  const find = (key: string) => [...windows].find(([w, k]) => k === key && !w.isDestroyed())?.[0];

  // Opened from a page (amo:open-review) or, in the AMO Reviewer program, by the main process itself (2026-10-23).
  const open = (target: unknown): void => {
    const t = reviewHash(target);
    const url = options.url();
    if (!t || !url) return;
    const existing = find(t.key);
    if (existing && !existing.isDestroyed()) {
      // Same project: the page follows the new hash (another session), and the window comes forward.
      void existing.webContents.executeJavaScript(`location.hash = ${JSON.stringify(t.hash)}`);
      presentPreview(existing, false, opensInBackground(target), options.testMode);
      return;
    }
    const win = createReviewWindow(`${url}${t.hash}`, options, opensInBackground(target));
    windows.set(win, t.key);
    win.on("closed", () => windows.delete(win));
  };
  ipcMain.handle("amo:open-review", (_event, target: unknown) => open(target));

  // A commit's window shows another commit of the same project instead.
  ipcMain.handle("amo:switch-review", (event, target: unknown) => {
    const t = reviewHash(target);
    const win = BrowserWindow.fromWebContents(event.sender);
    const was = win && windows.get(win);
    if (!t || !win || !was || !was.includes("@") || !t.key.includes("@") || was.split("@")[0] !== t.key.split("@")[0]) return;
    windows.set(win, t.key);
    void win.webContents.executeJavaScript(`location.hash = ${JSON.stringify(t.hash)}`);
  });

  return {
    open,
    closeAll: () => {
      for (const w of windows.keys()) if (!w.isDestroyed()) w.destroy();
      windows.clear();
    },
  };
}

function createReviewWindow(url: string, { preload, icon, testMode }: ReviewWindowOptions, background: boolean): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 800,
    minHeight: 500,
    // The page renames it after its project (document.title).
    title: "Git Review",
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
  const origin = new URL(url).origin;
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event, target) => {
    if (new URL(target).origin !== origin) event.preventDefault();
  });
  win.once("ready-to-show", () => presentPreview(win, true, background, testMode));
  void win.loadURL(url);
  return win;
}
