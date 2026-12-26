import { finished } from "node:stream/promises";
import { eventFeed } from "./event-feed.js";
import type { HostService } from "../service.js";
import { handleMcpRequest } from "../mcp/amo-mcp.js";
import { installedFeatures } from "../features/index.js";
import { checkedRoutes } from "../feature-registration.js";
import { HostError, isRemoteCopy, sessionMoving } from "../core/shared.js";
import { timeSync } from "../core/stalls.js";
import { JsonReply, obj, route, type Route } from "./route.js";
import { startDesktopServer, type DesktopApi, type DesktopOptions, type HostServer } from "../desktop/server.js";
import type { McpIdentities } from "../mcp/identity.js";
import type { BusinessBuild } from "../restart-signature.js";

export type { RouteContext } from "./route.js";
export { HostPortInUseError, NOT_MATCHED, type HostServer, type RouteHandler } from "../desktop/server.js";

export interface HostServerOptions extends DesktopOptions {
  desktopDataDir?: string;
  service: HostService;
  mcpIdentities?: McpIdentities;
  version?: string;
  businessBuild?: BusinessBuild;
  park?: (request: Record<string, unknown>, fence: (held: boolean) => boolean) => Promise<boolean>;
  onShutdown?: (running: number, keepServers?: boolean) => void;
}

export async function startHostServer(options: HostServerOptions): Promise<HostServer> {
  return startDesktopServer(options, runtimeApi(options, () => process.pid));
}

/** Keep one owner of workflow state, MCP identities, approvals and SQLite across Host changes. */
export function runtimeApi(options: HostServerOptions, hostPid: () => number) {
  const { service } = options;

  // A remote task's copies (runtime "remote") run on the other computer: stopping this Host cuts none of them, so they
  // do not hold back 完全退出 or the platform's 重启 Studio (2026-10-29).
  const runningCount = () => service.store.listSessions().filter((s) => !isRemoteCopy(s) &&
    (sessionMoving(s) || service.runtime.hasPendingDispatch?.(s.id) || service.runtime.hasBackgroundWork?.(s.id, s.runtime))).length +
    (service.runtime.pendingStarts?.() ?? 0);
  let shuttingDown = false;
  let parking = false;
  let fenced = false;
  let writes = 0;
  // The Codex relay can move live sessions. It cannot transfer a Git checkout in preparation,
  // an Editor, or an active result assessment. Recheck at the relay's final admission cut.
  const unityFence = (held: boolean) => service.unity?.reviews.fenceRestart(held) ?? true;
  function stop(running: number, kept: boolean) {
    shuttingDown = true;
    service.runtime.beginShutdown?.();
    // Let the shutdown receipt reach the caller before closing sockets.
    setTimeout(() => options.onShutdown!(running, kept), 100);
  }
  const routes: Route[] = [
    route("GET /api/state", () => service.snapshot()),
    // The shell's keepalive asks this (2026-10-27): it answers at once, without building the whole state. 2026-10-28: also
    // without the token, with how many sessions are at work (counted as the board's 进行中, sessionMoving), so the AMO
    // platform can ask before it updates Studio. A number only: no titles or other content. 2026-10-29: and the version
    // of the Studio that started it, so the platform can tell a Host older than the Studio it has installed.
    route("GET /api/health", () => shuttingDown ? new JsonReply(503, { ok: false, pid: hostPid() })
      : { ok: true, pid: hostPid(), running: runningCount(), version: options.version ?? "dev" }, { open: true }),
    // 完全退出 / 重启 Studio (2026-10-29): stops the Host, with the token (POST is never open). Sessions at work are not cut
    // unless the caller says so ({ interrupt: true }, after asking the person): otherwise 409 with how many there are.
    // The platform never sends it (AGENTS.md, constraint 6).
    ...(options.onShutdown
      ? [
          route("POST /api/shutdown", async (ctx) => {
            const expected = obj(ctx.body).expectedPid;
            if (expected !== undefined && expected !== hostPid()) return new JsonReply(409, { ok: false, error: { code: "conflict", message: "后台进程已变更，未关闭。" } });
            const running = runningCount();
            if (writes && obj(ctx.body).interrupt !== true) return new JsonReply(409, { ok: false, running, error: { code: "conflict", message: "后台还有请求正在处理，没有关闭后台。" } });
            if (parking || shuttingDown) return new JsonReply(409, { ok: false, running, error: { code: "conflict", message: "执行服务正在交接或关闭。" } });
            const busyUnity = () => new JsonReply(409, { ok: false, running, error: { code: "conflict", message: "后台 Unity 正在验收，请等待本轮结束或在插件中停止本轮。" } });
            let kept = false;
            if (running > 0 && obj(ctx.body).interrupt !== true) {
              if (options.park && obj(ctx.body).relay !== undefined) {
                parking = true;
                let blockedByUnity = false;
                try {
                  // The daemon may already have forwarded an MCP write. Keep serving
                  // until its front is paused, then check admission one final time.
                  kept = await options.park(obj(ctx.body), (held) => {
                    if (held && writes) return false;
                    if (!unityFence(held)) { blockedByUnity = true; return false; }
                    fenced = held;
                    return true;
                  });
                } finally {
                  if (!kept && fenced) unityFence(false);
                  parking = false;
                  fenced = false;
                }
                if (!kept && blockedByUnity) return busyUnity();
              }
              if (!kept) return new JsonReply(409, { ok: false, running, error: { code: "conflict", message: `${running} 个会话正在进行，没有关闭后台` } });
            }
            if (!kept && obj(ctx.body).interrupt !== true && !unityFence(true)) return busyUnity();
            stop(running, kept);
            return { ok: true, running, ...(kept ? { kept } : {}) };
          }),
        ]
      : []),
  ];

  return {
    // Descriptor positions are fixed for the resident listener. Module handlers check live grants on each call.
    routes: checkedRoutes([...routes, ...installedFeatures({ modules: service.configuredModules }).flatMap((f) => f.routes(service))]),
    core: routes,
    stopping: () => shuttingDown || parking,
    canStopWhenIdle: () => !!options.onShutdown && !shuttingDown && !parking && !writes && !service.liveWindows &&
      !service.duty.keepsHostAlive && !service.modulesBusy &&
      !service.taskPlans.keepsHostAlive && !service.releasePlans.keepsHostAlive && !service.sessions.inbox.keepsHostAlive && !service.topicMemory.keepsHostAlive &&
      !service.retention.running && !service.worktrees.keepsHostAlive && runningCount() === 0,
    stopWhenIdle: () => { if (unityFence(true)) stop(0, false); },
    log: (line) => service.log(line),
    devUiDir: () => service.config.devUiDir(),
    subscribe: eventFeed(service),
    async mcp(req, res, body) {
      if (shuttingDown || fenced) throw new HostError("conflict", "后台正在关闭，请在重启完成后重试。");
      writes++;
      try {
        await handleMcpRequest(service, req, res, body, options.mcpIdentities);
        if (req.method === "POST" && !res.writableFinished && !res.destroyed) await finished(res, { cleanup: true });
      } finally { writes--; }
    },
    async invoke(target, context) {
      const write = context.method !== "GET" && target.path !== "/api/shutdown";
      if (write && (shuttingDown || parking)) throw new HostError("conflict", "后台正在关闭，请在重启完成后重试。");
      if (write) writes++;
      try {
        const id = context.params.id;
        if (id && write) {
          const taskId = target.path.startsWith("/api/tasks/:id") ? id : target.path.startsWith("/api/sessions/:id") ? service.store.getSession(id)?.taskId : null;
          if (taskId && service.store.getTask(taskId)?.remote) throw new HostError("read_only", "旧远程任务仅保留本地历史，不能再发送或修改。");
        }
        return await timeSync(`HTTP ${target.method} ${target.path}`, () => target.handle(context));
      } finally { if (write) writes--; }
    },
  } satisfies DesktopApi & { core: Route[]; stopping(): boolean; canStopWhenIdle(): boolean; stopWhenIdle(): void };
}
