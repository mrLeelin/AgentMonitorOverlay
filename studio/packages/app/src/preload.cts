// Sandboxed preload (CommonJS). Exposes only what the UI needs to reach the Host; the token never appears in
// command-line arguments or URLs.
import electron = require("electron");
import type { OutcomeReferenceRequest, OutcomeWindowTarget } from "@amo-studio/protocol";
import type { GorillaCardSelection } from "@amo-studio/protocol";

/** A bookmarked passage of a reply (书签, 2026-10-19): the workbench scrolls to it and flashes it. */
type Passage = { itemId: string; start: number; end: number; quote: string };
type TeamBoardRegion = { x: number; y: number; width: number; height: number };
type TeamBoardTheme = "light" | "dark";
type GorillaTarget = { projectId?: string; itemId?: string };

function onDesktopEvent<T extends unknown[]>(channel: string, cb: (...args: T) => void): () => void {
  const listener = (_event: unknown, ...args: T) => cb(...args);
  electron.ipcRenderer.on(channel, listener);
  return () => electron.ipcRenderer.removeListener(channel, listener);
}

electron.contextBridge.exposeInMainWorld("amo", {
  host: (): Promise<{ url: string; token: string } | null> => electron.ipcRenderer.invoke("amo:host"),
  restart: (): Promise<void> => electron.ipcRenderer.invoke("amo:restart"),
  workbenchReady: (url: string) => electron.ipcRenderer.send("amo:workbench-ready", url),
  desktopAccess: (url: string, revision: number, enabled: boolean) => electron.ipcRenderer.send("amo:desktop-access", url, revision, enabled),
  openOutcome: (target: OutcomeWindowTarget) => electron.ipcRenderer.invoke("amo:open-outcome", target),
  currentOutcome: () => electron.ipcRenderer.invoke("amo:outcome-current"),
  onOutcome: (cb: (target: OutcomeWindowTarget | null) => void) => onDesktopEvent("amo:outcome-target", cb),
  referenceOutcome: (req: OutcomeReferenceRequest) => electron.ipcRenderer.invoke("amo:outcome-reference", req),
  onOutcomeAppend: (cb: (id: number, req: OutcomeReferenceRequest) => void) => onDesktopEvent("amo:outcome-append", cb),
  outcomeReply: (id: number, error?: string) => electron.ipcRenderer.send("amo:outcome-reply", id, error),
  versions: {
    status: () => electron.ipcRenderer.invoke("amo:versions"),
    update: (action: unknown) => electron.ipcRenderer.invoke("amo:versions-update", action),
    onChange: (cb: () => void) => onDesktopEvent("amo:versions-changed", cb),
    catalog: () => electron.ipcRenderer.invoke("amo:versions-catalog"),
    history: () => electron.ipcRenderer.invoke("amo:versions-history"),
    log: (id: string, offset: number) => electron.ipcRenderer.invoke("amo:versions-log", id, offset),
    prepare: (request: unknown) => electron.ipcRenderer.invoke("amo:versions-prepare", request),
    cancel: (token: string) => electron.ipcRenderer.invoke("amo:versions-cancel", token),
    start: (token: string) => electron.ipcRenderer.invoke("amo:versions-start", token),
  },
  teamGorilla: {
    onHistory: (cb: (direction: -1 | 1) => void) => onDesktopEvent("amo:gorilla-history", cb),
    readLinkedCard: (requestId: string): void => electron.ipcRenderer.send("amo:gorilla-read-linked", requestId),
    checkSession: (): Promise<"ready" | "login" | "unavailable"> => electron.ipcRenderer.invoke("amo:gorilla-check-session"),
    badgeSummary: (query: unknown): Promise<unknown> => electron.ipcRenderer.invoke("amo:gorilla-badge-summary", query),
    signIn: (): Promise<void> => electron.ipcRenderer.invoke("amo:gorilla-sign-in"),
    openCard: (id: string, target: Required<GorillaTarget>, theme: TeamBoardTheme): Promise<boolean> => electron.ipcRenderer.invoke("amo:gorilla-open-card", id, target, theme),
    closeCard: (id: string): void => electron.ipcRenderer.send("amo:gorilla-close-card", id),
    onCardClosed: (cb: (id: string) => void): (() => void) => onDesktopEvent("amo:gorilla-card-closed", cb),
    show: (id: string, target: GorillaTarget, region: TeamBoardRegion, theme: TeamBoardTheme): Promise<boolean> => electron.ipcRenderer.invoke("amo:gorilla-show", id, target, region, theme),
    preview: (id: string): Promise<string | undefined> => electron.ipcRenderer.invoke("amo:gorilla-preview", id),
    position: (id: string, region: TeamBoardRegion, visible: boolean, theme: TeamBoardTheme): void => electron.ipcRenderer.send("amo:gorilla-position", id, region, visible, theme),
    reload: (id: string): void => electron.ipcRenderer.send("amo:gorilla-reload", id),
    hide: (id: string): void => electron.ipcRenderer.send("amo:gorilla-hide", id),
    clearCard: (id: string): void => electron.ipcRenderer.send("amo:gorilla-clear-card", id),
    setBindings: (id: string, bindings: Record<string, unknown>): void => electron.ipcRenderer.send("amo:gorilla-set-bindings", id, bindings),
    dispatchCard: (id: string, itemId: string, action: "dispatch" | "todo"): void => electron.ipcRenderer.send("amo:gorilla-dispatch-card", id, itemId, action),
    onSignInClosed: (cb: () => void): (() => void) => onDesktopEvent("amo:gorilla-sign-in-closed", cb),
    onViewError: (cb: (id: string) => void): (() => void) => onDesktopEvent("amo:gorilla-view-error", cb),
    onHelp: (cb: () => void): (() => void) => onDesktopEvent("amo:gorilla-help", cb),
    onCardDispatch: (cb: (id: string, card: GorillaCardSelection, action: "dispatch" | "todo") => void): (() => void) => onDesktopEvent("amo:gorilla-card-dispatch", cb),
    onCardError: (cb: (id: string, error: string) => void): (() => void) => onDesktopEvent("amo:gorilla-card-error", cb),
    onOpenTask: (cb: (id: string, taskId: string, projectId: string, itemId: string) => void): (() => void) => onDesktopEvent("amo:gorilla-open-task", cb),
    onActiveCard: (cb: (id: string, active: { projectId: string; itemId: string } | null) => void): (() => void) => onDesktopEvent("amo:gorilla-active-card", cb),
    assignCard: (itemId: string, robotId: string): Promise<void> => electron.ipcRenderer.invoke("amo:gorilla-assign-card", itemId, robotId),
  },
  setTaskbarBadge: (count: number, image: string | null): void => electron.ipcRenderer.send("amo:taskbar-badge", count, image),
  pickDirectory: (start?: string | null): Promise<string | null> => electron.ipcRenderer.invoke("amo:pick-directory", start ?? undefined),
  pickGitEditor: (): Promise<string | null> => electron.ipcRenderer.invoke("amo:pick-git-editor"),
  /** Studio's own folder picker (2026-10-25): this machine's disks only; each call answers { ok, value } or { ok, error }. */
  folders: {
    drives: (refresh?: boolean): Promise<unknown> => electron.ipcRenderer.invoke("amo:folders-drives", refresh === true),
    list: (path: string): Promise<unknown> => electron.ipcRenderer.invoke("amo:folders-list", path),
    create: (parent: string, name: string): Promise<unknown> => electron.ipcRenderer.invoke("amo:folders-create", parent, name),
    rename: (path: string, name: string): Promise<unknown> => electron.ipcRenderer.invoke("amo:folders-rename", path, name),
  },
  openExternal: (url: string): Promise<void> => electron.ipcRenderer.invoke("amo:open-external", url),
  /** 「AMO 娘」 (2026-10-26): the workbench window's icon shows one of her faces (its file name), or the app's (null). */
  setAppIcon: (face: string | null): void => electron.ipcRenderer.send("amo:app-icon", face),
  /** The page's summary of one window drag (lib/resizeTrace.ts), for logs/resize-trace.log. */
  trace: (summary: unknown): void => electron.ipcRenderer.send("amo:trace", summary),
  copyFile: async (path: string): Promise<void> => {
    const browser = globalThis as { navigator?: { userActivation?: { isActive: boolean } } };
    if (!browser.navigator?.userActivation?.isActive) throw new Error("请手动复制文件");
    await electron.ipcRenderer.invoke("amo:copy-file", path);
  },
  copyText: (text: string): Promise<void> => electron.ipcRenderer.invoke("amo:copy", text),
  copyMessage: (input: { text: string; html: string; png?: Uint8Array }): Promise<void> => electron.ipcRenderer.invoke("amo:copy-message", input),
  /** The width (CSS px) the page's top bar needs: the window is not made narrower (2026-10-23). */
  setMinWidth: (px: number): void => electron.ipcRenderer.send("amo:min-width", px),
  /** The workbench window's own title bar buttons. */
  windowControls: {
    minimize: (): void => electron.ipcRenderer.send("amo:window", "minimize"),
    toggleMaximize: (): void => electron.ipcRenderer.send("amo:window", "maximize"),
    close: (): void => electron.ipcRenderer.send("amo:window", "close"),
    isMaximized: (): Promise<boolean> => electron.ipcRenderer.invoke("amo:window-maximized"),
    /** 置顶 (问题 #3): on top of other windows or not; without a value, whether it is (the viewer and Git Review). */
    onTop: (on?: boolean): Promise<boolean> => electron.ipcRenderer.invoke("amo:window-top", on),
    onMaximized: (cb: (maximized: boolean) => void): (() => void) => {
      const listener = (_event: unknown, maximized: boolean) => cb(maximized);
      electron.ipcRenderer.on("amo:window-maximized", listener);
      return () => electron.ipcRenderer.removeListener("amo:window-maximized", listener);
    },
  },
  /** 界面大小 (2026-10-15): the zoom of every Studio page. */
  uiScale: {
    get: (): Promise<number> => electron.ipcRenderer.invoke("amo:ui-scale-get"),
    set: (scale: number): Promise<void> => electron.ipcRenderer.invoke("amo:ui-scale-set", scale),
    onChange: (cb: (scale: number) => void): (() => void) => {
      const listener = (_event: unknown, scale: number) => cb(scale);
      electron.ipcRenderer.on("amo:ui-scale-changed", listener);
      return () => electron.ipcRenderer.removeListener("amo:ui-scale-changed", listener);
    },
  },
  /** HDR 显示 (2026-12-15): scRGB linear color profile for Windows HDR displays; takes effect after restart. */
  hdr: {
    get: (): Promise<{ enabled: boolean; active: boolean }> => electron.ipcRenderer.invoke("amo:hdr-get"),
    set: (on: boolean): Promise<void> => electron.ipcRenderer.invoke("amo:hdr-set", on),
  },
  /** Syncs the active skin's solid background colour for flicker-free BrowserWindow startup. */
  setWindowBg: (hex: string): void => electron.ipcRenderer.send("amo:window-bg", hex),
  /** First-run setup window of the portable build only (the handlers exist only while it is open). */
  setup: {
    info: (): Promise<unknown> => electron.ipcRenderer.invoke("amo:setup-info"),
    pick: (): Promise<string | null> => electron.ipcRenderer.invoke("amo:setup-pick"),
    done: (dataDir: string): Promise<unknown> => electron.ipcRenderer.invoke("amo:setup-done", dataDir),
  },
  focus: {
    get: (): Promise<boolean> => electron.ipcRenderer.invoke("amo:focus-get"),
    set: (on: boolean): Promise<void> => electron.ipcRenderer.invoke("amo:focus-set", on),
    onChange: (cb: (on: boolean) => void): (() => void) => {
      const listener = (_event: unknown, on: boolean) => cb(on);
      electron.ipcRenderer.on("amo:focus-changed", listener);
      return () => electron.ipcRenderer.removeListener("amo:focus-changed", listener);
    },
    /** Focus window only: let clicks through (true) or catch them (false); used by 点击穿透. */
    setIgnoreMouse: (ignore: boolean): void => electron.ipcRenderer.send("amo:focus-mouse", ignore),
    drag: (phase: "start" | "move" | "end", point?: { x: number; y: number }): void => electron.ipcRenderer.send("amo:focus-drag", phase, point),
    /** Focus window only: the visible regions, and the drag handle and any buttons inside it. */
    setShape: (rects: TeamBoardRegion[], dragRects: TeamBoardRegion[]): void => electron.ipcRenderer.send("amo:focus-shape", rects, dragRects),
    /** Focus window only: the page saw a press (a click Chromium dropped is given back otherwise; focus-clicks.ts). */
    pressed: (): void => electron.ipcRenderer.send("amo:focus-pointer"),
    /** Focus window only: the robot leaves Focus and flies about the screen saying `message` (or says it, flying). */
    fly: (message: string): void => electron.ipcRenderer.send("amo:bot-fly", message),
    /** Focus window only: the flying robot comes back. */
    land: (): void => electron.ipcRenderer.send("amo:bot-land"),
    /** 主窗口回到屏幕中央 (2026-10-19): the main window in the middle of the display Focus is on, in front. */
    centerMain: (): Promise<void> => electron.ipcRenderer.invoke("amo:main-center"),
    /** Focus window only: the flying robot was clicked (it has landed). */
    onBotCaught: (cb: () => void): (() => void) => {
      const listener = () => cb();
      electron.ipcRenderer.on("amo:bot-caught", listener);
      return () => electron.ipcRenderer.removeListener("amo:bot-caught", listener);
    },
  },
  /** The flying robot's own window (#bot). */
  bot: {
    message: (): Promise<string> => electron.ipcRenderer.invoke("amo:bot-message"),
    onSay: (cb: (message: string) => void): (() => void) => {
      const listener = (_event: unknown, message: string) => cb(message);
      electron.ipcRenderer.on("amo:bot-say", listener);
      return () => electron.ipcRenderer.removeListener("amo:bot-say", listener);
    },
    setShape: (rects: Array<{ x: number; y: number; width: number; height: number }>): void => electron.ipcRenderer.send("amo:bot-shape", rects),
    pressed: (): void => electron.ipcRenderer.send("amo:focus-pointer"),
    caught: (): void => electron.ipcRenderer.send("amo:bot-caught"),
  },
  /** 便签, a program of its own since 2026-10-23 (packages/notes): bring it up (starting it), its state, its settings. */
  scratchpad: {
    open: (): Promise<void> => electron.ipcRenderer.invoke("amo:scratchpad-open"),
    notesStatus: (): Promise<unknown> => electron.ipcRenderer.invoke("amo:notes-status"),
    startNotes: (): Promise<unknown> => electron.ipcRenderer.invoke("amo:notes-start"),
    openNotesSettings: (): Promise<void> => electron.ipcRenderer.invoke("amo:notes-settings"),
    /** 待办 bound to tasks (问题 #10): the program's 待办 (starting it), and binding one of its items (null: unbinding). */
    todo: (): Promise<unknown> => electron.ipcRenderer.invoke("amo:notes-todo"),
    bindTodo: (id: string, link: unknown): Promise<unknown> => electron.ipcRenderer.invoke("amo:notes-todo-link", { id, link }),
  },
  /**
   * The project's Git Review window (one per project), at a file when `file` is given (stage 13: 用 git diff 看), or a
   * commit's (one per commit, S13-B).
   */
  openReport: (html: string, index: number) => electron.ipcRenderer.invoke("amo:open-report", html, index),
  readReport: () => electron.ipcRenderer.invoke("amo:read-report"),
  reportLinks: (action: "status" | "enable" | "disable") => electron.ipcRenderer.invoke("amo:report-links", action),
  openReview: (target: { workspaceId: string; sessionId?: string; file?: string; commit?: string }): Promise<void> =>
    electron.ipcRenderer.invoke("amo:open-review", target),
  /** A commit's review window only: show another commit of the same project here. */
  switchReview: (target: { workspaceId: string; commit: string }): Promise<void> => electron.ipcRenderer.invoke("amo:switch-review", target),
  /** The viewer (查看器, stage 13): a file in the preview window (reused until 固定), at a line or range; or a 查看包. */
  openViewer: (target: { path: string; pack?: string; item?: string; workspaceId?: string; line?: number; endLine?: number; mode?: "file" | "changes"; sessionId?: string; remote?: string; cwd?: string }): Promise<void> =>
    electron.ipcRenderer.invoke("amo:open-viewer", target),
  /** Viewer windows only: 固定 this window (the next file opens another), and whether it is. */
  mobileWindow: (id?:string, ticket?:string) => electron.ipcRenderer.invoke("amo:mobile-window",id,ticket),
  captureOutcome: (rect: Electron.Rectangle): Promise<string> => electron.ipcRenderer.invoke("amo:outcome-frame", rect),
  pinViewer: (): Promise<boolean> => electron.ipcRenderer.invoke("amo:viewer-pin"),
  viewerState: (): Promise<{ pinned: boolean }> => electron.ipcRenderer.invoke("amo:viewer-state"),
  /** 画布小窗 (2026-10-27): a topic's canvas in the small window on top; and, there, whether it stays on top. */
  openCanvasMini: (target: { topicId?: string }): Promise<void> => electron.ipcRenderer.invoke("amo:open-canvas-mini", target),
  canvasMiniTop: (on?: boolean): Promise<boolean> => electron.ipcRenderer.invoke("amo:canvas-mini-top", on),
  openBotDesktop: (id: string): Promise<void> => electron.ipcRenderer.invoke("amo:open-bot-desktop", id),
  outsideGhost: (icon: string | null, name?: string, style?: string) => electron.ipcRenderer.send("outside:ghost",icon,name,style),
  onReviewDrag: (cb: (drag: import("./outside-view.js").ReviewDrag | null) => void) => onDesktopEvent("outside:review", cb),
  finishReviewDrop: (ticket: string, item: unknown) => electron.ipcRenderer.send("outside:review-result",ticket,item),
  outsideDrop: (id:string,pick:import("./outside-view.js").OutsidePick,icon:string,capture:boolean) => electron.ipcRenderer.invoke("outside:drop",id,pick,icon,capture),
  outsideTake: () => electron.ipcRenderer.invoke("outside:take"),
  outsideMedia: (token:string) => electron.ipcRenderer.invoke("outside:media",token),
  onOutside: (cb:()=>void) => {
    const listen = () => cb();
    electron.ipcRenderer.on("outside:available",listen);
    return () => electron.ipcRenderer.removeListener("outside:available",listen);
  },
  dockBotDesktop: (action: "left" | "right" | "fold" | "expand"): Promise<void> => electron.ipcRenderer.invoke("amo:dock-bot-desktop", action),
  openInWorkbench: (target: { taskId?: string; sessionId?: string; show?: boolean; passage?: Passage; topicId?: string; calloutId?: string; botId?: string; responsibility?: boolean; requestId?: string }): Promise<void> =>
    electron.ipcRenderer.invoke("amo:open-in-workbench", target),
  onNavigate: (cb: (target: { taskId: string; sessionId?: string; passage?: Passage; topicId?: string; calloutId?: string; botId?: string; responsibility?: boolean; requestId?: string }) => void): (() => void) => {
    const listener = (_event: unknown, target: { taskId: string; sessionId?: string; passage?: Passage; topicId?: string; calloutId?: string; botId?: string; responsibility?: boolean; requestId?: string }) => cb(target);
    electron.ipcRenderer.on("amo:navigate", listener);
    return () => electron.ipcRenderer.removeListener("amo:navigate", listener);
  },
  /** The real path of a dropped or picked file (File.path is gone in recent Electron); "" for in-memory files. */
  pathForFile: (file: File): string => electron.webUtils.getPathForFile(file),
  /** The Host stopped unexpectedly and the shell started it again. */
  onHostRestarted: (cb: (retained: boolean) => void): (() => void) => {
    const listener = (_event: unknown, retained: boolean) => cb(retained);
    electron.ipcRenderer.on("amo:host-restarted", listener);
    return () => electron.ipcRenderer.removeListener("amo:host-restarted", listener);
  },
  /** The file marks window (文件标记, one for all projects), showing a project first, or one mark (its note in focus). */
  openMarks: (target: { topicId?: string; workspaceId?: string; taskId?: string; markId?: string; edit?: boolean }): Promise<void> => electron.ipcRenderer.invoke("amo:open-marks", target),
});
