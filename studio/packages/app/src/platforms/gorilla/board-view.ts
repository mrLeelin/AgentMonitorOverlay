import { app, BrowserWindow, ipcMain, Menu, session, WebContentsView, type MenuItemConstructorOptions, type Rectangle } from "electron";
import { countGorillaBadge, GORILLA_BOARD_ORIGIN, GORILLA_BOARD_PATH, GORILLA_GUIDE_PATH, GORILLA_ITEM_ID_PATTERN, GORILLA_PROJECT_ID_PATTERN, gorillaCardIds, normalizeTeamBoardBadge, type GorillaBadgeQuery, type GorillaBadgeSummary, type GorillaBoardCardSnapshot, type GorillaBoardColumn, type GorillaBoardSnapshot, type GorillaCardBinding, type GorillaCardSelection } from "@amo-studio/protocol";
import { answerLinkedRead } from "./linked-read.js";
import { createGorillaCardWindow } from "./card-window.js";
import type { HostConnection } from "../../host-link.js";
import type { ShellPrefs } from "../../focus-window.js";

const officialOrigin = GORILLA_BOARD_ORIGIN;
const authOrigin = "https://oa-platform.dxx.cn";
const bridgeOrigin = "https://amo-studio.internal";
const projectPattern = GORILLA_PROJECT_ID_PATTERN;
const itemPattern = GORILLA_ITEM_ID_PATTERN;
const robotPattern = /^[a-z][a-z0-9_]{2,90}$/;
const boardWorld = 1842;
type Theme = "dark" | "light";
type ActiveCard = { projectId: string; itemId: string } | null;

const COLUMN_LABEL: Record<GorillaCardBinding["column"], string> = {
  todo: "待办",
  doing: "进行中",
  review: "待审阅",
  done: "已完成",
};

function bindingStatusLabel(binding: GorillaCardBinding): string {
  return binding.archivedAt ? "已归档" : (COLUMN_LABEL[binding.column] ?? binding.column);
}

function bindingMenuLabel(binding: GorillaCardBinding): string {
  const scope = binding.kind === "bot" && binding.botName ? `${binding.botName} · ${binding.scopeName}` : binding.scopeName;
  const status = bindingStatusLabel(binding);
  const prefix = binding.archivedAt ? "打开已归档任务" : "打开本地任务";
  return `${prefix} · ${scope}（${status}）`;
}

function parseActiveCard(rawUrl: string, origin: string): ActiveCard {
  const page = URL.parse(rawUrl);
  if (!page || page.origin !== origin || !page.pathname.startsWith(GORILLA_BOARD_PATH)) return null;
  return gorillaCardIds(page);
}

function applyBoardBindings(contents: Electron.WebContents, bindings: Record<string, GorillaCardBinding[]>) {
  const summary: Record<string, { count: number; label: string; status: string; tone: string }> = {};
  for (const [itemId, list] of Object.entries(bindings)) {
    const primary = list[0];
    if (!itemPattern.test(itemId) || !primary) continue;
    const scope = primary.kind === "bot" && primary.botName ? primary.botName : primary.scopeName;
    if (list.length === 1) {
      summary[itemId] = {
        count: 1,
        label: `AMO · ${scope}`,
        status: `${bindingStatusLabel(primary)} ↗`,
        tone: primary.archivedAt ? "archived" : primary.column,
      };
    } else {
      summary[itemId] = {
        count: list.length,
        label: `AMO · 已绑定 ${list.length} 个任务`,
        status: "选择跳转 ▾",
        tone: "multi",
      };
    }
  }
  return contents.executeJavaScriptInIsolatedWorld(boardWorld, [{ code: `(() => {
    const BRIDGE = ${JSON.stringify(bridgeOrigin)};
    if (!document.getElementById('amo-gorilla-binding-style')) {
      const style = document.createElement('style');
      style.id = 'amo-gorilla-binding-style';
      style.textContent = \`
        .amo-card-binding {
          display: flex; align-items: center; justify-content: space-between; gap: 6px;
          width: 100%; margin-top: 8px; padding: 4px 8px; border-radius: 6px;
          border: 1px solid rgba(59, 130, 246, 0.35); background: rgba(59, 130, 246, 0.10);
          color: #2563eb; font-size: 12px; line-height: 1.4; font-weight: 500;
          cursor: pointer; text-align: left; box-sizing: border-box; transition: background-color 140ms ease, border-color 140ms ease;
        }
        .amo-card-binding:hover { background: rgba(59, 130, 246, 0.18); border-color: rgba(59, 130, 246, 0.55); }
        .amo-card-binding[data-tone="review"] { border-color: rgba(217, 119, 6, 0.38); background: rgba(217, 119, 6, 0.10); color: #b45309; }
        .amo-card-binding[data-tone="done"] { border-color: rgba(22, 163, 74, 0.35); background: rgba(22, 163, 74, 0.10); color: #15803d; }
        .amo-card-binding[data-tone="archived"] { border-color: rgba(100, 116, 139, 0.32); background: rgba(100, 116, 139, 0.08); color: #64748b; }
        :root[data-theme="dark"] .amo-card-binding { border-color: rgba(96, 165, 250, 0.38); background: rgba(96, 165, 250, 0.14); color: #93c5fd; }
        :root[data-theme="dark"] .amo-card-binding:hover { background: rgba(96, 165, 250, 0.24); }
        :root[data-theme="dark"] .amo-card-binding[data-tone="review"] { border-color: rgba(251, 191, 36, 0.38); background: rgba(251, 191, 36, 0.14); color: #fcd34d; }
        :root[data-theme="dark"] .amo-card-binding[data-tone="done"] { border-color: rgba(74, 222, 128, 0.36); background: rgba(74, 222, 128, 0.14); color: #86efac; }
        :root[data-theme="dark"] .amo-card-binding[data-tone="archived"] { border-color: rgba(148, 163, 184, 0.32); background: rgba(148, 163, 184, 0.12); color: #94a3b8; }
        .amo-card-binding-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
        .amo-card-binding-status { flex: none; font-weight: 600; white-space: nowrap; }
      \`;
      (document.head || document.documentElement).appendChild(style);
    }
    if (!globalThis.amoSyncGorillaBindings) {
      let currentMap = {};
      let scheduled = false;
      const paint = () => {
        scheduled = false;
        document.querySelectorAll('[data-card]').forEach((card) => {
          const itemId = card.getAttribute('data-card');
          const info = itemId ? currentMap[itemId] : null;
          const existing = card.querySelector(':scope > .amo-card-binding');
          if (!info) { if (existing) existing.remove(); return; }
          let btn = existing;
          if (!btn) {
            btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'amo-card-binding';
            btn.addEventListener('click', (event) => {
              event.preventDefault();
              event.stopPropagation();
              const id = btn.getAttribute('data-amo-card');
              if (id) window.open(BRIDGE + '/open-binding?item=' + encodeURIComponent(id));
            });
            btn.addEventListener('mousedown', (event) => event.stopPropagation());
            btn.addEventListener('pointerdown', (event) => event.stopPropagation());
            const label = document.createElement('span');
            label.className = 'amo-card-binding-label';
            const status = document.createElement('span');
            status.className = 'amo-card-binding-status';
            btn.append(label, status);
            card.appendChild(btn);
          }
          btn.setAttribute('data-amo-card', itemId);
          btn.setAttribute('data-tone', info.tone);
          btn.title = info.count > 1 ? '点击选择要打开的 AMO 本地任务' : '点击直接跳转到绑定的 AMO 本地任务';
          const spans = btn.children;
          if (spans[0] && spans[0].textContent !== info.label) spans[0].textContent = info.label;
          if (spans[1] && spans[1].textContent !== info.status) spans[1].textContent = info.status;
        });
      };
      const schedule = () => { if (!scheduled) { scheduled = true; requestAnimationFrame(paint); } };
      new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
      globalThis.amoSyncGorillaBindings = (nextMap) => { currentMap = nextMap || {}; paint(); };
    }
    globalThis.amoSyncGorillaBindings(${JSON.stringify(summary)});
  })()` }]).catch(() => undefined);
}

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

export function installTeamGorillaView(mainWindow: () => BrowserWindow | null, host: () => HostConnection | null, prefs: ShellPrefs): void {
  const testMode = !app.isPackaged && process.env.AMO_STUDIO_TEST === "1";
  const testOrigin = testMode ? URL.parse(process.env.AMO_STUDIO_TEST_GORILLA_ORIGIN ?? "") : null;
  const origin = testOrigin?.hostname === "127.0.0.1" && testOrigin.protocol === "http:" ? testOrigin.origin : officialOrigin;
  let profile: Electron.Session | undefined;
  let guest: { view: WebContentsView; owner: BrowserWindow; url: string; id: string; theme: Theme; loaded: boolean; failed: boolean; lastActiveKey: string } | undefined;
  let login: BrowserWindow | undefined;
  let picked: { viewId: string; card: GorillaCardSelection } | undefined;
  let bindingsByItem: Record<string, GorillaCardBinding[]> = {};
  let selectionSeq = 0;

  function emitActiveCard(current: NonNullable<typeof guest>) {
    if (guest !== current || current.owner.isDestroyed() || current.view.webContents.isDestroyed()) return;
    const active = parseActiveCard(current.view.webContents.getURL(), origin);
    const key = active ? `${active.projectId}:${active.itemId}` : "";
    if (key === current.lastActiveKey) return;
    current.lastActiveKey = key;
    current.owner.webContents.send("amo:gorilla-active-card", current.id, active);
  }

  function triggerCardDispatch(current: NonNullable<typeof guest>, itemId: string, action: "dispatch" | "todo") {
    const viewId = current.id;
    picked = undefined;
    const seq = ++selectionSeq;
    void readCard(itemId).then((card) => {
      if (seq !== selectionSeq || guest !== current || current.id !== viewId) return;
      if (action === "dispatch") picked = { viewId, card };
      current.owner.webContents.send("amo:gorilla-card-dispatch", viewId, card, action);
    }, (error: unknown) => {
      if (seq === selectionSeq && guest === current && current.id === viewId) {
        current.owner.webContents.send("amo:gorilla-card-error", viewId, error instanceof Error ? error.message : "无法打开这张猩球原单。");
      }
    });
  }

  function openBindingOrMenu(current: NonNullable<typeof guest>, itemId: string) {
    const list = bindingsByItem[itemId] ?? [];
    const single = list.length === 1 ? list[0] : undefined;
    if (!list.length) return;
    if (single) {
      current.owner.webContents.send("amo:gorilla-open-task", current.id, single.taskId, single.projectId, itemId);
      return;
    }
    const items: MenuItemConstructorOptions[] = list.map((binding) => ({
      label: bindingMenuLabel(binding),
      click: () => {
        if (guest === current && !current.owner.isDestroyed()) {
          current.owner.webContents.send("amo:gorilla-open-task", current.id, binding.taskId, binding.projectId, itemId);
        }
      },
    }));
    Menu.buildFromTemplate(items).popup({ window: current.owner });
  }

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
    const { card } = await result.json() as { card?: Partial<GorillaCardSelection> & { id?: string } };
    if (card?.id !== itemId || typeof card.projectId !== "string" || !projectPattern.test(card.projectId) ||
      typeof card.title !== "string" || typeof card.key !== "string" || typeof card.role !== "string") throw new Error("猩球办公返回了无法识别的原单。");
    return { projectId: card.projectId, itemId, title: card.title, key: card.key, role: card.role, assignee: card.assignee ?? null,
      ...(typeof card.description === "string" ? { description: card.description } : {}) };
  }

  function extractId(value: unknown): string | null {
    if (!value || typeof value !== "object") return null;
    const id = (value as { id?: unknown }).id;
    return typeof id === "string" && id.trim() ? id.trim() : null;
  }

  function parseColumns(raw: unknown): GorillaBoardColumn[] {
    if (!Array.isArray(raw)) return [];
    const out: GorillaBoardColumn[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const entry = item as { id?: unknown; name?: unknown; title?: unknown; role?: unknown };
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      const name = typeof entry.name === "string" && entry.name.trim()
        ? entry.name.trim()
        : typeof entry.title === "string" && entry.title.trim()
          ? entry.title.trim()
          : "";
      if (!id || !name) continue;
      const role = typeof entry.role === "string" && entry.role.trim() ? entry.role.trim() : undefined;
      out.push({ id, name, ...(role ? { role } : {}) });
    }
    return out;
  }

  function parseCards(raw: unknown): GorillaBoardCardSnapshot[] {
    if (!Array.isArray(raw)) return [];
    const out: GorillaBoardCardSnapshot[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const entry = item as {
        id?: unknown; columnId?: unknown; role?: unknown; archived?: unknown;
        assignee?: { id?: unknown; kind?: unknown; name?: unknown } | null;
      };
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      if (!id) continue;
      const columnId = typeof entry.columnId === "string" && entry.columnId.trim() ? entry.columnId.trim() : undefined;
      const role = typeof entry.role === "string" && entry.role.trim() ? entry.role.trim() : undefined;
      const archived = entry.archived === true;
      const rawAssignee = entry.assignee;
      const assignee = rawAssignee && typeof rawAssignee === "object" && typeof rawAssignee.id === "string" && rawAssignee.id.trim()
        ? {
          id: rawAssignee.id.trim(),
          ...(typeof rawAssignee.kind === "string" ? { kind: rawAssignee.kind } : {}),
          ...(typeof rawAssignee.name === "string" ? { name: rawAssignee.name } : {}),
        }
        : null;
      out.push({ id, ...(columnId ? { columnId } : {}), ...(role ? { role } : {}), archived, assignee });
    }
    return out;
  }

  async function readBadgeSummary(rawQuery: unknown): Promise<GorillaBadgeSummary> {
    const query = rawQuery && typeof rawQuery === "object" ? (rawQuery as Partial<GorillaBadgeQuery>) : {};
    const settings = normalizeTeamBoardBadge(query.settings);
    const robotId = typeof query.robotId === "string" && robotPattern.test(query.robotId) ? query.robotId : null;
    const meRes = await profileOf().fetch(`${origin}/ai/api/board/me`, { credentials: "include", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(7000) });
    if (meRes.status === 401) return { status: "login", total: 0, mine: 0, robot: 0, projects: [] };
    if (!meRes.ok) return { status: "unavailable", total: 0, mine: 0, robot: 0, projects: [] };
    const meBody = await meRes.json().catch(() => null) as {
      me?: unknown; user?: unknown;
      projects?: Array<{ id?: unknown; name?: unknown }>;
    } | null;
    let meId = extractId(meBody?.me) ?? extractId(meBody?.user);
    const projectList = Array.isArray(meBody?.projects)
      ? meBody.projects.flatMap((p) => {
        if (!p || typeof p !== "object") return [];
        const id = typeof p.id === "string" ? p.id : "";
        const name = typeof p.name === "string" && p.name.trim() ? p.name.trim() : id;
        return projectPattern.test(id) ? [{ id, name }] : [];
      })
      : [];

    const boards: GorillaBoardSnapshot[] = [];
    let unauthorized = false;
    let failedCount = 0;
    const concurrency = 4;
    let cursor = 0;

    async function worker() {
      while (cursor < projectList.length && !unauthorized) {
        const index = cursor++;
        const project = projectList[index]!;
        try {
          const res = await profileOf().fetch(`${origin}/ai/api/board/projects/${encodeURIComponent(project.id)}`, {
            credentials: "include", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8000),
          });
          if (res.status === 401) { unauthorized = true; return; }
          if (!res.ok) { failedCount++; continue; }
          const data = await res.json().catch(() => null) as {
            me?: unknown;
            project?: { id?: unknown; name?: unknown; columns?: unknown };
            columns?: unknown;
            cards?: unknown;
            workshop?: { cards?: unknown } | null;
          } | null;
          if (!meId) meId = extractId(data?.me);
          const columns = parseColumns(data?.project?.columns ?? data?.columns);
          const cards = [...parseCards(data?.cards), ...parseCards(data?.workshop?.cards)];
          const name = typeof data?.project?.name === "string" && data.project.name.trim() ? data.project.name.trim() : project.name;
          boards[index] = { id: project.id, name, columns, cards };
        } catch {
          failedCount++;
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, projectList.length) }, () => worker()));
    if (unauthorized) return { status: "login", total: 0, mine: 0, robot: 0, projects: [] };
    const loaded = boards.filter((b): b is GorillaBoardSnapshot => !!b);
    if (projectList.length > 0 && loaded.length === 0 && failedCount > 0) {
      return { status: "unavailable", total: 0, mine: 0, robot: 0, projects: [] };
    }
    const counts = countGorillaBadge(loaded, { settings, meId, robotId });
    return {
      status: "ready",
      ...counts,
      projects: loaded.map(({ id, name, columns }) => ({ id, name, columns })),
    };
  }

  ipcMain.handle("amo:gorilla-badge-summary", async (event, rawQuery: unknown): Promise<GorillaBadgeSummary> => {
    if (!ownerOf(event) || (testMode && origin === officialOrigin)) return { status: "unavailable", total: 0, mine: 0, robot: 0, projects: [] };
    try { return await readBadgeSummary(rawQuery); }
    catch { return { status: "unavailable", total: 0, mine: 0, robot: 0, projects: [] }; }
  });

  ipcMain.on("amo:gorilla-read-linked", (event, requestId: unknown) => {
    const link = host();
    if (!ownerOf(event) || !link || (testMode && origin === officialOrigin) || typeof requestId !== "string" || !/^[a-f0-9-]{36}$/.test(requestId)) return;
    void answerLinkedRead(link, requestId, profileOf(), origin).catch(() => undefined);
  });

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
    prefs.rememberDialog(window, "gorillaLogin", testMode);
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

  let cardWindow: { id: string; close(): void } | undefined;
  ipcMain.handle("amo:gorilla-open-card", async (event, id: string, target: { projectId: string; itemId: string }, theme: Theme) => {
    const owner = ownerOf(event);
    if (!owner || (testMode && origin === officialOrigin) || typeof id !== "string" ||
      typeof target?.projectId !== "string" || typeof target?.itemId !== "string" ||
      !projectPattern.test(target.projectId) || !itemPattern.test(target.itemId)) return false;
    const url = new URL(GORILLA_BOARD_PATH, origin);
    url.searchParams.set("project", target.projectId);
    url.searchParams.set("card", target.itemId);
    cardWindow?.close();
    const child = createGorillaCardWindow(owner, url, webPreferences(), testMode);
    prefs.rememberDialog(child.win, "gorillaCard", testMode);
    cardWindow = { id, close: child.close };
    let opened = false;
    child.win.webContents.once("did-finish-load", () => void applyBoardTheme(child.win.webContents, theme === "dark" ? "dark" : "light"));
    child.win.once("closed", () => {
      if (cardWindow?.id === id) cardWindow = undefined;
      if (opened && !owner.isDestroyed()) owner.webContents.send("amo:gorilla-card-closed", id);
    });
    try {
      opened = await child.ready(boardWorld);
      return opened;
    } catch { return false; }
    finally { if (!opened) child.close(); }
  });
  ipcMain.on("amo:gorilla-close-card", (event, id: string) => {
    if (ownerOf(event) && cardWindow?.id === id) cardWindow.close();
  });

  ipcMain.handle("amo:gorilla-show", async (event, id: string, target: { projectId?: string; itemId?: string }, region: Rectangle, theme: Theme) => {
    const owner = ownerOf(event);
    const bounds = owner && boundsFor(owner, region);
    if (!owner || !bounds || typeof id !== "string" || !target || typeof target !== "object") return false;
    const selectedTheme = theme === "dark" ? "dark" : "light";
    if ((target.projectId !== undefined && !projectPattern.test(target.projectId)) || (target.itemId !== undefined && !itemPattern.test(target.itemId))) return false;
    const url = new URL(GORILLA_BOARD_PATH, origin);
    if (target.projectId) url.searchParams.set("project", target.projectId);
    if (target.itemId) url.searchParams.set("card", target.itemId);
    if (guest?.owner === owner && guest.url === url.href && guest.loaded && !guest.failed) {
      guest.id = id;
      guest.view.setBounds(bounds);
      guest.theme = selectedTheme;
      await applyBoardTheme(guest.view.webContents, selectedTheme);
      await applyBoardBindings(guest.view.webContents, bindingsByItem);
      guest.lastActiveKey = "\0";
      emitActiveCard(guest);
      return true;
    }
    close();
    const view = new WebContentsView({ webPreferences: webPreferences() });
    const current = { view, owner, url: url.href, id, theme: selectedTheme as Theme, loaded: false, failed: false, lastActiveKey: "\0" };
    guest = current;
    view.setBounds(bounds);
    view.setVisible(false);
    owner.contentView.addChildView(view);
    const dispose = () => { if (guest === current) close(); };
    owner.once("closed", dispose);
    owner.webContents.once("did-start-loading", dispose);
    const contents = view.webContents;
    // The guest has its own input stream. Only user navigation in the visible board belongs to Studio.
    const history = (event: Electron.Event, direction: -1 | 1, commit: boolean) => {
      if (guest !== current || owner.isDestroyed() || !view.getVisible()) return;
      event.preventDefault();
      if (commit) owner.webContents.send("amo:gorilla-history", direction);
    };
    contents.on("before-mouse-event", (event, mouse) => {
      if (mouse.type !== "mouseDown" && mouse.type !== "mouseUp") return;
      // Electron reports side buttons here even though MouseInputEvent only types the three primary buttons.
      const button: string | undefined = mouse.button;
      if (button === "back" || button === "forward") history(event, button === "back" ? -1 : 1, mouse.type === "mouseUp");
    });
    contents.on("before-input-event", (event, input) => {
      if (!input.alt || input.control || input.meta || input.shift) return;
      if (input.key === "ArrowLeft" || input.key === "ArrowRight") history(event, input.key === "ArrowLeft" ? -1 : 1, input.type === "keyDown" && !input.isAutoRepeat);
    });
    contents.once("destroyed", () => {
      owner.removeListener("closed", dispose);
      owner.webContents.removeListener("did-start-loading", dispose);
    });
    const navigationAllowed = (navigation: Electron.Event<Electron.WebContentsWillNavigateEventParams>) => {
      const page = URL.parse(navigation.url);
      if (page?.origin !== origin || !page.pathname.startsWith(GORILLA_BOARD_PATH)) navigation.preventDefault();
    };
    contents.on("will-navigate", navigationAllowed);
    contents.on("will-redirect", navigationAllowed);
    contents.setWindowOpenHandler(({ url }) => {
      const page = URL.parse(url);
      if (page?.origin === origin && page.pathname === GORILLA_GUIDE_PATH) {
        owner.webContents.send("amo:gorilla-help");
      } else if (page?.origin === bridgeOrigin && page.pathname === "/open-binding" && guest === current && view.getVisible()) {
        const itemId = page.searchParams.get("item") ?? "";
        if (itemPattern.test(itemId)) openBindingOrMenu(current, itemId);
      }
      return { action: "deny" };
    });
    contents.on("did-finish-load", () => {
      if (guest === current) {
        void applyBoardTheme(contents, current.theme);
        void applyBoardBindings(contents, bindingsByItem);
        emitActiveCard(current);
      }
    });
    contents.on("did-navigate-in-page", () => {
      if (guest === current) emitActiveCard(current);
    });
    contents.on("did-navigate", () => {
      if (guest === current) emitActiveCard(current);
    });
    contents.on("context-menu", async (_event, info) => {
      if (guest !== current || !view.getVisible() || URL.parse(contents.getURL())?.origin !== origin || info.isEditable) return;
      const point = JSON.stringify([info.x, info.y]);
      const itemId: unknown = await contents.executeJavaScriptInIsolatedWorld(boardWorld, [{ code:
        `document.elementFromPoint(...${point})?.closest('[data-card]')?.getAttribute('data-card') ?? null`,
      }]).catch(() => null);
      if (guest !== current || !view.getVisible() || typeof itemId !== "string" || !itemPattern.test(itemId)) return;
      const viewId = current.id;
      const select = (action: "dispatch" | "todo") => {
        if (guest !== current || current.id !== viewId || !view.getVisible()) return;
        triggerCardDispatch(current, itemId, action);
      };
      const bound = bindingsByItem[itemId] ?? [];
      const template: MenuItemConstructorOptions[] = [];
      if (bound.length > 0) {
        for (const binding of bound) {
          template.push({
            label: bindingMenuLabel(binding),
            click: () => {
              if (guest === current && current.id === viewId && !owner.isDestroyed()) {
                owner.webContents.send("amo:gorilla-open-task", viewId, binding.taskId, binding.projectId, itemId);
              }
            },
          });
        }
        template.push({ type: "separator" });
      }
      template.push(
        { label: "交给 AMO Bot…", click: () => select("dispatch") },
        { label: bound.length > 0 ? "再创建本地待办…" : "创建本地待办…", click: () => select("todo") },
      );
      Menu.buildFromTemplate(template).popup({ window: owner });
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
      await applyBoardBindings(contents, bindingsByItem);
      emitActiveCard(current);
      return guest === current;
    }
    catch { if (guest === current) close(); return false; }
  });

  // Keep the board visible behind Studio overlays without giving the remote page access to Studio.
  ipcMain.handle("amo:gorilla-preview", async (event, id: string) => {
    const current = guest;
    if (!current || current.owner !== ownerOf(event) || current.id !== id || !current.view.getVisible()) return;
    const image = await current.view.webContents.capturePage(undefined, { stayHidden: true });
    if (guest === current && current.id === id && !image.isEmpty()) return image.toDataURL();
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
  ipcMain.on("amo:gorilla-set-bindings", (event, id: string, bindings: Record<string, GorillaCardBinding[]>) => {
    if (!ownerOf(event) || !bindings || typeof bindings !== "object") return;
    bindingsByItem = bindings;
    if (guest?.id === id && guest.loaded && !guest.failed) {
      void applyBoardBindings(guest.view.webContents, bindingsByItem);
    }
  });
  ipcMain.on("amo:gorilla-dispatch-card", (event, id: string, itemId: string, action: "dispatch" | "todo") => {
    if (!ownerOf(event) || guest?.id !== id || !itemPattern.test(itemId) || (action !== "dispatch" && action !== "todo")) return;
    triggerCardDispatch(guest, itemId, action);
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
      if (location.origin !== ${JSON.stringify(origin)} || !location.pathname.startsWith(${JSON.stringify(GORILLA_BOARD_PATH)})) return false;
      const response = await fetch(${path}, { method: 'PATCH', credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(7000),
        headers: { 'x-ai-request': '1', 'content-type': 'application/json', accept: 'application/json' }, body: ${body} });
      return response.ok;
    })()` }]).catch(() => false);
    if (assigned !== true) throw new Error("猩球上未能更改负责人，请检查账号的派工权限。");
    const updated = await readCard(itemId);
    if (updated.assignee?.kind !== "robot" || updated.assignee.id !== robotId) throw new Error("猩球上尚未确认新的负责人，请重新查看原单。");
  });
}
