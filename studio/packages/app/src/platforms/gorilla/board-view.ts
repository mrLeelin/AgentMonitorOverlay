import { app, BrowserWindow, ipcMain, Menu, session, WebContentsView, type Rectangle } from "electron";
import { GORILLA_BOARD_ORIGIN, GORILLA_ITEM_ID_PATTERN, GORILLA_PROJECT_ID_PATTERN, type GorillaCardSelection } from "@amo-studio/protocol";

const officialOrigin = GORILLA_BOARD_ORIGIN;
const authOrigin = "https://oa-platform.dxx.cn";
const projectPattern = GORILLA_PROJECT_ID_PATTERN;
const itemPattern = GORILLA_ITEM_ID_PATTERN;
const robotPattern = /^[a-z][a-z0-9_]{2,90}$/;
const boardWorld = 1842;
type Theme = "dark" | "light";

function applyBoardTheme(contents: Electron.WebContents, theme: Theme) {
  return contents.executeJavaScriptInIsolatedWorld(boardWorld, [{ code: `(() => {
    const root = document.documentElement;
    if (!globalThis.amoSetGorillaTheme) {
      let current;
      const sync = () => { if (current && root.dataset.theme !== current) root.dataset.theme = current; };
      globalThis.amoSetGorillaTheme = (theme) => { current = theme; sync(); };
      new MutationObserver(sync).observe(root, { attributes: true, attributeFilter: ['data-theme'] });
    }
    globalThis.amoSetGorillaTheme(${JSON.stringify(theme)});
  })()` }]).catch(() => undefined);
}

export function installTeamGorillaView(mainWindow: () => BrowserWindow | null): void {
  const testMode = !app.isPackaged && process.env.AMO_STUDIO_TEST === "1";
  const testOrigin = testMode ? URL.parse(process.env.AMO_STUDIO_TEST_GORILLA_ORIGIN ?? "") : null;
  const origin = testOrigin?.hostname === "127.0.0.1" && testOrigin.protocol === "http:" ? testOrigin.origin : officialOrigin;
  let profile: Electron.Session | undefined;
  let guest: { view: WebContentsView; owner: BrowserWindow; url: string; id: string; theme: Theme; loaded: boolean; failed: boolean } | undefined;
  let login: BrowserWindow | undefined;
  let picked: { viewId: string; card: GorillaCardSelection } | undefined;

  function profileOf(): Electron.Session {
    if (profile) return profile;
    const created = session.fromPartition("persist:amo-gorilla-board");
    created.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    created.setPermissionCheckHandler(() => false);
    profile = created;
    return created;
  }

  function webPreferences(): Electron.WebPreferences {
    return { session: profileOf(), sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false };
  }

  function ownerOf(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) {
    const owner = mainWindow();
    return owner && !owner.isDestroyed() && event.sender === owner.webContents && event.senderFrame === owner.webContents.mainFrame ? owner : null;
  }

  function close() {
    const current = guest;
    guest = undefined;
    picked = undefined;
    if (!current) return;
    if (!current.owner.isDestroyed()) current.owner.contentView.removeChildView(current.view);
    if (!current.view.webContents.isDestroyed()) current.view.webContents.close();
  }
  app.on("before-quit", close);

  function boundsFor(owner: BrowserWindow, region: Rectangle): Rectangle | null {
    if (!region || ![region.x, region.y, region.width, region.height].every(Number.isFinite)) return null;
    const zoom = owner.webContents.getZoomFactor();
    const viewport = owner.getContentBounds();
    const x = Math.max(0, Math.ceil(region.x * zoom)), y = Math.max(0, Math.ceil(region.y * zoom));
    return { x, y, width: Math.max(0, Math.min(viewport.width - x, Math.floor(region.width * zoom))), height: Math.max(0, Math.min(viewport.height - y, Math.floor(region.height * zoom))) };
  }

  async function signedIn(): Promise<boolean> {
    const response = await profileOf().fetch(`${origin}/ai/api/board/me`, { credentials: "include", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(7000) });
    if (response.status === 401) return false;
    if (!response.ok) throw new Error("无法读取猩球办公登录状态。");
    return true;
  }

  async function readCard(itemId: string): Promise<GorillaCardSelection> {
    const result = await profileOf().fetch(`${origin}/ai/api/board/cards/${itemId}`, { credentials: "include", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(7000) });
    if (!result.ok) throw new Error("无法读取这张猩球原单，请刷新并确认登录状态。");
    const { card } = await result.json() as { card?: { id?: string; projectId?: string; key?: string; title?: string; role?: string; assignee?: GorillaCardSelection["assignee"] } };
    if (card?.id !== itemId || typeof card.projectId !== "string" || !projectPattern.test(card.projectId) ||
      typeof card.title !== "string" || typeof card.key !== "string" || typeof card.role !== "string") throw new Error("猩球办公返回了无法识别的原单。");
    return { projectId: card.projectId, itemId, title: card.title, key: card.key, role: card.role, assignee: card.assignee ?? null };
  }

  ipcMain.handle("amo:gorilla-check-session", async (event) => {
    if (!ownerOf(event) || (testMode && origin === officialOrigin)) return "unavailable";
    try {
      if (await signedIn()) return "ready";
      close();
      return "login";
    }
    catch { return "unavailable"; }
  });

  ipcMain.handle("amo:gorilla-sign-in", (event) => {
    const owner = ownerOf(event);
    if (!owner || (testMode && origin === officialOrigin)) return;
    if (login && !login.isDestroyed()) { login.focus(); return; }
    const window = new BrowserWindow({ parent: owner, modal: true, width: 880, height: 720, title: "登录猩球办公", show: false, webPreferences: webPreferences() });
    login = window;
    const allowed = (navigation: Electron.Event<Electron.WebContentsWillNavigateEventParams>) => {
      const target = URL.parse(navigation.url)?.origin;
      if (target !== origin && target !== authOrigin) navigation.preventDefault();
    };
    window.webContents.on("will-navigate", allowed);
    window.webContents.on("will-redirect", allowed);
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    if (!testMode) window.once("ready-to-show", () => window.show());
    window.on("closed", () => {
      if (login === window) login = undefined;
      if (!owner.isDestroyed()) owner.webContents.send("amo:gorilla-sign-in-closed");
    });
    window.webContents.on("did-finish-load", () => {
      if (URL.parse(window.webContents.getURL())?.origin !== origin) return;
      void signedIn().then((ready) => { if (ready && !window.isDestroyed()) window.close(); }, () => undefined);
    });
    void window.loadURL(`${origin}/api/v1/auth/login`).catch(() => { if (!window.isDestroyed()) window.close(); });
  });

  ipcMain.handle("amo:gorilla-show", async (event, id: string, target: { projectId?: string; itemId?: string }, region: Rectangle, theme: Theme) => {
    const owner = ownerOf(event);
    const bounds = owner && boundsFor(owner, region);
    if (!owner || !bounds || typeof id !== "string" || !target || typeof target !== "object") return false;
    const selectedTheme = theme === "dark" ? "dark" : "light";
    if ((target.projectId !== undefined && !projectPattern.test(target.projectId)) || (target.itemId !== undefined && !itemPattern.test(target.itemId))) return false;
    const url = new URL("/ai/board/", origin);
    if (target.projectId) url.searchParams.set("project", target.projectId);
    if (target.itemId) url.searchParams.set("card", target.itemId);
    if (guest?.owner === owner && guest.url === url.href && guest.loaded && !guest.failed) {
      guest.id = id;
      guest.view.setBounds(bounds);
      guest.theme = selectedTheme;
      await applyBoardTheme(guest.view.webContents, selectedTheme);
      return true;
    }
    close();
    const view = new WebContentsView({ webPreferences: webPreferences() });
    const current = { view, owner, url: url.href, id, theme: selectedTheme as Theme, loaded: false, failed: false };
    guest = current;
    view.setBounds(bounds);
    view.setVisible(false);
    owner.contentView.addChildView(view);
    const dispose = () => { if (guest === current) close(); };
    owner.once("closed", dispose);
    owner.webContents.once("did-start-loading", dispose);
    const contents = view.webContents;
    contents.once("destroyed", () => {
      owner.removeListener("closed", dispose);
      owner.webContents.removeListener("did-start-loading", dispose);
    });
    const navigationAllowed = (navigation: Electron.Event<Electron.WebContentsWillNavigateEventParams>) => {
      const page = URL.parse(navigation.url);
      if (page?.origin !== origin || !page.pathname.startsWith("/ai/board/")) navigation.preventDefault();
    };
    contents.on("will-navigate", navigationAllowed);
    contents.on("will-redirect", navigationAllowed);
    contents.setWindowOpenHandler(({ url }) => {
      const page = URL.parse(url);
      if (page?.origin === origin && page.pathname === "/ai/api/board/files/BOARD.md") {
        owner.webContents.send("amo:gorilla-help");
      }
      return { action: "deny" };
    });
    contents.on("did-finish-load", () => {
      if (guest === current) void applyBoardTheme(contents, current.theme);
    });
    contents.on("context-menu", async (_event, info) => {
      if (guest !== current || !view.getVisible() || URL.parse(contents.getURL())?.origin !== origin || info.isEditable) return;
      const point = JSON.stringify([info.x, info.y]);
      const itemId: unknown = await contents.executeJavaScriptInIsolatedWorld(boardWorld, [{ code:
        `document.elementFromPoint(...${point})?.closest('[data-card]')?.getAttribute('data-card') ?? null`,
      }]).catch(() => null);
      if (guest !== current || !view.getVisible() || typeof itemId !== "string" || !itemPattern.test(itemId)) return;
      Menu.buildFromTemplate([{ label: "交给 AMO Bot…", click: () => {
        if (guest !== current || !view.getVisible()) return;
        const viewId = current.id;
        void readCard(itemId).then((card) => {
          if (guest !== current || current.id !== viewId || !view.getVisible()) return;
          picked = { viewId, card };
          owner.webContents.send("amo:gorilla-card-dispatch", viewId, card);
        }, (error: unknown) => {
          if (guest === current) owner.webContents.send("amo:gorilla-card-error", current.id, error instanceof Error ? error.message : "无法打开这张猩球原单。");
        });
      } }]).popup({ window: owner });
    });
    contents.on("render-process-gone", () => {
      if (guest !== current) return;
      current.failed = true;
      close();
      owner.webContents.send("amo:gorilla-view-error", current.id);
    });
    contents.on("did-fail-load", (_event, code, _description, _url, mainFrame) => {
      if (guest !== current || !mainFrame || code === -3) return;
      close();
      owner.webContents.send("amo:gorilla-view-error", current.id);
    });
    try {
      await contents.loadURL(url.href);
      if (guest !== current) return false;
      current.loaded = true;
      await applyBoardTheme(contents, current.theme);
      return guest === current;
    }
    catch { if (guest === current) close(); return false; }
  });

  ipcMain.on("amo:gorilla-position", (event, id: string, region: Rectangle, visible: boolean, theme: Theme) => {
    const owner = ownerOf(event);
    if (!owner || guest?.id !== id || guest.owner !== owner) return;
    const bounds = boundsFor(owner, region);
    if (!bounds) return;
    if ((theme === "dark" || theme === "light") && guest.theme !== theme) {
      guest.theme = theme;
      void applyBoardTheme(guest.view.webContents, theme);
    }
    guest.view.setBounds(bounds);
    guest.view.setVisible(visible && bounds.width > 0 && bounds.height > 0);
  });
  ipcMain.on("amo:gorilla-hide", (event, id: string) => {
    if (ownerOf(event) && guest?.id === id) {
      guest.view.setVisible(false);
      if (picked?.viewId === id) picked = undefined;
    }
  });
  ipcMain.on("amo:gorilla-clear-card", (event, id: string) => {
    if (ownerOf(event) && picked?.viewId === id) picked = undefined;
  });
  ipcMain.on("amo:gorilla-reload", (event, id: string) => {
    if (ownerOf(event) && guest?.id === id) guest.view.webContents.reload();
  });

  ipcMain.handle("amo:gorilla-assign-card", async (event, itemId: string, robotId: string) => {
    const owner = ownerOf(event);
    const selection = picked;
    const current = guest;
    if (!owner || !selection || current?.id !== selection.viewId || itemId !== selection.card.itemId || !robotPattern.test(robotId)) throw new Error("请从猩球卡片的右键菜单重新打开派工。");
    const fresh = await readCard(itemId);
    if (picked !== selection || guest !== current || current.id !== selection.viewId || fresh.projectId !== selection.card.projectId) throw new Error("猩球原单已变化，请重新打开派工。");
    if (fresh.assignee?.kind === "robot" && fresh.assignee.id === robotId) return;
    if (fresh.role !== "todo" || fresh.assignee?.id !== selection.card.assignee?.id || fresh.assignee?.kind !== selection.card.assignee?.kind) {
      throw new Error("原单状态或负责人已变化，请刷新卡片后重新派工。");
    }
    // Send the same browser-context request as the page's own assignee control so the server's origin and cookie checks still apply.
    const path = JSON.stringify(`/ai/api/board/cards/${itemId}`);
    const body = JSON.stringify(JSON.stringify({ assignee: { kind: "robot", id: robotId } }));
    const assigned: unknown = await current.view.webContents.executeJavaScriptInIsolatedWorld(boardWorld, [{ code: `(async () => {
      if (location.origin !== ${JSON.stringify(origin)} || !location.pathname.startsWith('/ai/board/')) return false;
      const response = await fetch(${path}, { method: 'PATCH', credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(7000),
        headers: { 'x-ai-request': '1', 'content-type': 'application/json', accept: 'application/json' }, body: ${body} });
      return response.ok;
    })()` }]).catch(() => false);
    if (assigned !== true) throw new Error("猩球上未能更改负责人，请检查账号的派工权限。");
    const updated = await readCard(itemId);
    if (updated.assignee?.kind !== "robot" || updated.assignee.id !== robotId) throw new Error("猩球上尚未确认新的负责人，请重新查看原单。");
  });
}
