import { BrowserWindow, type WebPreferences } from "electron";

// Keep the board mounted for its native routing, editors, attachment previews and comments.
// Only the original card fills the window. Its own header remains the title bar.
const cardStyle = `
  .bd-app > :is(.bd-main, .bd-aside) { display: none !important; }
  .bd-app > .bd-panel-scrim { position: fixed !important; inset: 0 !important; padding: 0 !important; }
  .bd-panel-scrim > .bd-panel {
    width: 100% !important; height: 100% !important; max-width: none !important; max-height: none !important;
    border: 0 !important; border-radius: 0 !important; animation: none !important;
  }
  .bd-panel-head { -webkit-app-region: drag; }
  .bd-panel-head :is(button, a, input, select, [role=button]) { -webkit-app-region: no-drag; }
`;

export function createGorillaCardWindow(owner: BrowserWindow, url: URL, webPreferences: WebPreferences, testMode: boolean) {
  const bounds = owner.getContentBounds();
  const width = Math.max(400, Math.min(820, bounds.width - 32)), height = Math.max(320, Math.round(bounds.height * 0.78));
  const win = new BrowserWindow({
    parent: owner, title: "猩球原单", frame: false, show: false, skipTaskbar: true, resizable: true, movable: true,
    width, height, minWidth: 400, minHeight: 320, minimizable: false,
    x: bounds.x + Math.round((bounds.width - width) / 2), y: bounds.y + Math.round((bounds.height - height) / 2),
    webPreferences: { ...webPreferences, backgroundThrottling: !testMode },
    ...(testMode ? { focusable: false } : {}),
  });
  const contents = win.webContents;
  const close = () => { if (!win.isDestroyed()) win.destroy(); };
  const matches = (href: string) => {
    const page = URL.parse(href);
    return page?.origin === url.origin && page.pathname === url.pathname &&
      page.searchParams.get("project") === url.searchParams.get("project") && page.searchParams.get("card") === url.searchParams.get("card");
  };
  owner.once("closed", close);
  owner.once("hide", close);
  owner.webContents.once("did-start-loading", close);
  win.once("closed", () => {
    owner.removeListener("closed", close);
    owner.removeListener("hide", close);
    owner.webContents.removeListener("did-start-loading", close);
  });
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", e => e.preventDefault());
  contents.on("will-redirect", e => { if (!matches(e.url)) e.preventDefault(); });
  contents.on("did-navigate-in-page", (_event, href, mainFrame) => { if (mainFrame && !matches(href)) close(); });
  contents.on("render-process-gone", close);
  const ready = async (world: number) => {
    await win.loadURL(url.href);
    if (win.isDestroyed() || !matches(contents.getURL())) return false;
    // A new document would no longer have the card-only layout.
    contents.on("did-start-navigation", event => {
      if (event.isMainFrame && !event.isSameDocument) close();
    });
    await contents.insertCSS(cardStyle, { cssOrigin: "user" });
    // The project page loads first. Wait for the actual detail content, not just a URL or a loading shell.
    const shown = await contents.executeJavaScriptInIsolatedWorld(world, [{ code: `new Promise(resolve => {
      const observer = new MutationObserver(check);
      const timer = setTimeout(() => finish(false), 12000);
      function finish(ok) { clearTimeout(timer); observer.disconnect(); resolve(ok); }
      function check() {
        const panel = document.querySelector(".bd-panel-scrim > .bd-panel");
        if (!panel?.querySelector(".bd-panel-head") || !panel.querySelector(".bd-panel-body")) return;
        const close = panel.querySelector('.bd-panel-head button[aria-label="关闭"]');
        if (!close) return;
        window.addEventListener("keydown", event => {
          if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing &&
              !document.querySelector('dialog[open], [role="dialog"]:not(.bd-panel), :popover-open')) close.click();
        });
        finish(true);
      }
      observer.observe(document.body, { subtree: true, childList: true });
      check();
    })` }]);
    if (!shown || win.isDestroyed() || !matches(contents.getURL())) return false;
    // Keep the selected value for completed cards. The board can rebuild the status
    // picker after a review, and column IDs differ by project.
    void contents.executeJavaScriptInIsolatedWorld(world, [{ code: `new Promise(resolve => {
      const observer = new MutationObserver(check);
      function check() {
        const panel = document.querySelector(".bd-panel-scrim > .bd-panel");
        // The native × can unmount the panel without changing the deep-link URL.
        if (!panel) {
          observer.disconnect();
          resolve(true);
          return;
        }
        for (const select of panel.querySelectorAll(".bd-panel-body select")) {
          const options = Array.from(select.options);
          const field = select.getAttribute("aria-label") || select.previousElementSibling?.textContent?.trim();
          if (field !== "状态" && !options.some(option => option.label.trim() === "待验收")) continue;
          for (const option of options) {
            if (option.label.trim() !== "完成") continue;
            if (!option.hidden) option.hidden = true;
            if (!option.disabled) option.disabled = true;
          }
        }
      }
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
      check();
    })` }]).then(close, close);
    if (testMode) win.showInactive();
    else win.show();
    return true;
  };
  return { win, ready, close };
}
