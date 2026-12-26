import type { BrowserWindow, IpcMain, IpcMainEvent } from "electron";
import type { DesktopAssistantPlan } from "@amo-studio/protocol";
import type { DesktopAccess } from "./bot-desktop.js";
import type { HostConnection } from "./host-link.js";

/** The workbench signals revocation immediately. Only the authenticated Host can issue a plan. */
export function desktopAccess(main: BrowserWindow, ipc: IpcMain, host: () => HostConnection | null): DesktopAccess {
  let connection: HostConnection | null = null;
  let revision = -1;
  let active = false;
  let epoch = 0;
  let cancel: (() => void) | undefined;
  const enabled = () => active && connection === host() && !main.isDestroyed();
  const current = (version: number) => enabled() && version === epoch;
  function update(event: IpcMainEvent, url: unknown, next: unknown, allowed: unknown) {
    const server = host();
    if (!server || main.isDestroyed() || event.sender !== main.webContents || event.senderFrame !== event.sender.mainFrame ||
        url !== server.url || typeof next !== "number" || !Number.isSafeInteger(next) || next < 0 || typeof allowed !== "boolean") return;
    if (connection === server && (next < revision || next === revision && active === allowed)) return;
    // Invalidate even if two rapid toggles were coalesced into a single enabled snapshot.
    const revoke = active && (!allowed || connection === server && next !== revision);
    epoch++;
    connection = server;
    revision = next;
    active = allowed;
    if (revoke) cancel?.();
  }
  ipc.on("amo:desktop-access", update);
  main.once("closed", () => ipc.off("amo:desktop-access", update));
  return {
    enabled, current,
    onRevoke(callback) { cancel = callback; },
    async plan(action, capture) {
      const server = connection;
      const version = epoch;
      if (!server || !enabled()) throw new Error("桌面助手不可用，请在插件管理中检查。");
      const res = await fetch(server.url + "/api/desktop-assistant/plan", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(16000),
        headers: { authorization: "Bearer " + server.token, "content-type": "application/json" },
        body: JSON.stringify({ action, capture }),
      });
      if (!res.ok) throw new Error("桌面助手暂不可用，请在插件管理中检查。");
      const plan = await res.json() as DesktopAssistantPlan;
      if (!current(version) || plan.version !== revision) throw new Error("桌面助手授权已变化，请重试。");
      return { ...plan, version };
    },
  };
}
