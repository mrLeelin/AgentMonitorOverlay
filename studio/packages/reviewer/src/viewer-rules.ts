// The viewer windows (查看器, stage 13) as pure logic, so it can be tested without Electron: what address a request
// opens, and which window it goes to. Each session shares a preview; 固定 (pin) keeps a window,
// and the next file opens in a new preview window.

const ID = /^[\w-]{1,80}$/;
const MAX_PATH = 1000;

const line = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null);

/** Use the validated hash so both file and pack opens use the same identity rules. */
export function viewerPreviewKey(hash: string): string {
  const q = new URLSearchParams(hash.slice("#viewer?".length));
  const session = q.get("session");
  return session ? `${q.get("remote") ?? "local"}:${session}` : "";
}

export function opensInBackground(target: unknown): boolean {
  return (target as { background?: unknown } | null)?.background === true;
}

/** Test windows remain inactive. A background refresh also leaves minimized windows alone. */
export function presentPreview(
  win: { showInactive(): void; show(): void; isMinimized(): boolean; restore(): void; focus(): void },
  created: boolean,
  background: boolean,
  testMode: boolean,
): void {
  if (testMode || background) {
    if (created) win.showInactive();
  } else if (created) {
    win.show();
  } else {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
}

/**
 * `#viewer?path=…&workspace=…&line=…&end=…&mode=…&session=…&n=…` for a valid request, null otherwise. `n` makes every open a hash
 * change, so the same file asked for twice still scrolls the window back to its line.
 */
export function viewerHash(target: unknown, nonce: number): string | null {
  const t = target as { path?: unknown; pack?: unknown; item?: unknown; workspaceId?: unknown; line?: unknown; endLine?: unknown; mode?: unknown; sessionId?: unknown; remote?: unknown; cwd?: unknown } | null;
  // 查看包 (2026-10-23): the window shows a pack by its id; it reads the pack itself.
  if (t && typeof t.pack === "string") {
    if (!ID.test(t.pack)) return null;
    // The item to show first (what the agent just added).
    const q = new URLSearchParams({ pack: t.pack });
    if (typeof t.item === "string" && ID.test(t.item)) q.set("item", t.item);
    if (typeof t.sessionId === "string" && ID.test(t.sessionId)) q.set("session", t.sessionId);
    // 远程 Reviewer (2026-11-02): a remote task's pack (its task's id), read from the computer it runs on.
    if (typeof t.remote === "string" && ID.test(t.remote)) q.set("remote", t.remote);
    q.set("n", String(nonce));
    return `#viewer?${q.toString()}`;
  }
  if (typeof t?.path !== "string" || !t.path || t.path.length > MAX_PATH || /[\0\r\n]/.test(t.path)) return null;
  const q = new URLSearchParams({ path: t.path });
  if (typeof t.workspaceId === "string" && ID.test(t.workspaceId)) q.set("workspace", t.workspaceId);
  const start = line(t.line);
  if (start) {
    q.set("line", String(start));
    const end = line(t.endLine);
    if (end && end > start) q.set("end", String(end));
  }
  if (t.mode === "changes") q.set("mode", "changes");
  // The conversation it was opened from (S14-A): comments written in the viewer go there by default.
  if (typeof t.sessionId === "string" && ID.test(t.sessionId)) q.set("session", t.sessionId);
  // 远程 step 3 (2026-10-29): a file of a remote task (its id), fetched from the computer it runs on first.
  if (typeof t.remote === "string" && ID.test(t.remote)) {
    q.set("remote", t.remote);
    if (typeof t.cwd === "string" && t.cwd && t.cwd.length <= MAX_PATH && !/[\0\r\n]/.test(t.cwd)) q.set("cwd", t.cwd);
  }
  q.set("n", String(nonce));
  return `#viewer?${q.toString()}`;
}

/**
 * Which windows are viewers and which one is the preview. `W` is the window type (BrowserWindow in the app, anything
 * in tests). Closing a window must be reported with `closed`.
 */
export class ViewerSet<W> {
  private readonly previews = new Map<string, W>();
  private readonly pinned = new Set<W>();

  /** Where an open request goes: the preview window to reuse, or null to create a new one (then call `created`). */
  target(key = ""): W | null {
    return this.previews.get(key) ?? null;
  }

  /** A new window became the preview. */
  created(win: W, key = ""): void {
    this.previews.set(key, win);
  }

  /** 固定: the window is kept; the next open makes a new preview. Returns whether `win` is a viewer at all. */
  pin(win: W): boolean {
    if (!this.removePreview(win) && !this.pinned.has(win)) return false;
    this.pinned.add(win);
    return true;
  }

  isPinned(win: W): boolean {
    return this.pinned.has(win);
  }

  closed(win: W): void {
    this.removePreview(win);
    this.pinned.delete(win);
  }

  all(): W[] {
    return [...this.previews.values(), ...this.pinned];
  }

  private removePreview(win: W): boolean {
    for (const [key, preview] of this.previews) {
      if (preview === win) return this.previews.delete(key);
    }
    return false;
  }
}
