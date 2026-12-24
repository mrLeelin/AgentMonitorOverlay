import { HostError } from "../core/shared.js";
import { HostPortInUseError, startDesktopServer, type HostServer } from "../desktop/server.js";
import { setTimeout as delay } from "node:timers/promises";
import { HostChild } from "./host-child.js";
import { obj, untypedRoute } from "./route.js";
import { HOST_BRIDGE_VERSION, type Binding } from "./runtime-bridge.js";
import { runtimeApi, type HostServerOptions } from "./server.js";
import { initialBusiness, prepareBusiness } from "./business.js";
import { checkedRoutes } from "../feature-registration.js";
import { watchDesktopExit } from "./desktop-idle.js";

export interface ResidentServer extends HostServer {
  readonly hostPid: number;
  readonly runtimePort: number;
}

/** The Runtime owns all provider processes and MCP. Only the desktop HTTP listener is
 * replaceable. The control route lives on the stable port and requires the desktop token. */
export async function startResidentServer(options: HostServerOptions, publish: (pid: number, businessSignature?: string) => void): Promise<ResidentServer> {
  let active: HostChild;
  let pid = 0;
  let closing = false;
  let switching = false;
  let candidate: HostChild | undefined;
  let recoveryTimer: NodeJS.Timeout | undefined;
  const failures: number[] = [];
  const api = runtimeApi(options, () => pid);
  let generation = options.businessBuild && initialBusiness(options.service, options.businessBuild);
  const descriptors = () => api.routes.map(({ method, path, rawBody, queryToken, open, pattern, keys }) => ({
    method, path, rawBody, queryToken, open, matcher: { source: pattern.source, flags: pattern.flags, keys },
  }));
  const state = () => ({ runtimePid: process.pid, hostPid: pid, bridge: HOST_BRIDGE_VERSION, businessSignature: generation?.build.signature });
  const restart = untypedRoute("POST", "/api/runtime/restart-host", async ({ body }) => {
    const input = obj(body);
    if (input.expectedRuntimePid !== process.pid || input.expectedPid !== pid || input.bridge !== HOST_BRIDGE_VERSION) {
      throw new HostError("conflict", "执行服务、Host 或协议已经变更，请重新检查。");
    }
    if (input.businessSignature !== undefined && (!generation || typeof input.businessSignature !== "string" || input.fromBusiness !== generation.build.signature)) {
      throw new HostError("conflict", "业务模块已换版，请重新检查。");
    }
    await replace(typeof input.businessSignature === "string" ? input.businessSignature : undefined);
    return state();
  });
  const control = await startDesktopServer({ token: options.token, mcpToken: options.mcpToken, avoidPort: options.port }, {
    routes: [restart, untypedRoute("GET", "/api/runtime", state, { open: true })],
    invoke: async (target, ctx) => target.handle(ctx),
    devUiDir: () => undefined, mcp: api.mcp, log: api.log,
  });
  const binding: Binding = {
    port: options.port, uiDir: options.uiDir, allowedOrigins: options.allowedOrigins,
    token: options.token, mcpToken: options.mcpToken, routes: descriptors(), mcpPort: control.port,
  };

  function recover(dead: HostChild) {
    if (closing || switching || api.stopping() || active !== dead || recoveryTimer) return;
    const now = Date.now();
    while (failures.length && failures[0]! < now - 600000) failures.shift();
    if (failures.length >= 5) {
      api.log("Host restart limit reached. Runtime and sessions remain available.");
      return;
    }
    failures.push(now);
    recoveryTimer = setTimeout(() => {
      recoveryTimer = undefined;
      if (active !== dead || switching || closing) return;
      void replace().catch((error) => api.log("Host recovery failed: " + error));
    }, 300);
  }

  async function replace(expected?: string) {
    if (closing || switching || api.stopping()) throw new HostError("conflict", "后台正在切换或关闭。");
    switching = true;
    const previous = active;
    const oldRoutes = api.routes;
    const oldServices = options.service.business;
    let paused = false;
    try {
      const next = expected && generation && expected !== generation.build.signature
        ? await prepareBusiness(options.service, generation, expected) : generation;
      // Validate imports and the wire format before giving up the original port. The old
      // process remains available to rebind until the candidate has actually started.
      candidate = new HostChild(api, recover);
      await candidate.ready;
      if (closing || api.stopping()) throw new HostError("conflict", "后台正在关闭。");
      if (previous.alive) {
        await previous.pause();
        paused = true;
      }
      if (next && next !== generation) {
        options.service.business = next.services;
        api.routes = checkedRoutes([...api.core, ...next.routes.flatMap((factory) => factory(options.service))]);
        // Routing, permissions and upload limits are part of the wire contract. Changing
        // those requires a full handover even if a factory's TypeScript signature is unchanged.
        if (JSON.stringify(descriptors()) !== JSON.stringify(binding.routes)) {
          throw new HostError("conflict", "路由或访问权限发生变化，需要完整更新。");
        }
      }
      await candidate.bind(binding);
      if (closing || api.stopping()) throw new HostError("conflict", "后台正在关闭。");
      publish(candidate.pid, next?.build.signature);
      generation = next;
      active = candidate;
      pid = active.pid;
      candidate = undefined;
      await previous.close();
      api.log("Host replaced; Runtime and provider connections preserved.");
    } catch (error) {
      api.routes = oldRoutes;
      binding.routes = descriptors();
      options.service.business = oldServices;
      await candidate?.close();
      candidate = undefined;
      if (paused && previous.alive && !closing && !api.stopping()) {
        try { await previous.bind(binding); }
        catch { await previous.close(); }
      }
      throw error;
    } finally {
      switching = false;
      if (!active.alive) recover(active);
    }
  }

  try {
    active = new HostChild(api, recover);
    pid = active.pid;
    // An unrelated short-lived local listener can take the port during migration.
    // Only the authenticated handover may wait for that exact original address.
    const deadline = process.env.AMO_STUDIO_EXPECT_RELAY ? Date.now() + 10000 : 0;
    for (;;) {
      try { binding.port = await active.bind(binding); break; }
      catch (error) {
        if (!(error instanceof HostPortInUseError) || !active.alive || Date.now() >= deadline) throw error;
        await delay(250);
      }
    }
  } catch (error) {
    closing = true;
    await active!?.close();
    await control.close();
    throw error;
  }
  const testIdle = process.env.AMO_STUDIO_TEST === "1" ? Number(process.env.AMO_STUDIO_TEST_IDLE_MS) : NaN;
  const cancelIdle = options.desktopDataDir && watchDesktopExit(options.desktopDataDir,
    () => !closing && !switching && active.alive && api.canStopWhenIdle(), api.stopWhenIdle,
    Number.isFinite(testIdle) && testIdle > 0 ? testIdle : undefined);
  return {
    url: "http://127.0.0.1:" + binding.port, port: binding.port,
    runtimePort: control.port, get hostPid() { return pid; },
    canDetach: () => !closing && !switching && !api.stopping(),
    async close() {
      closing = true;
      if (cancelIdle) cancelIdle();
      clearTimeout(recoveryTimer);
      await Promise.all([control.close(), candidate?.close(), active.close()]);
    },
  };
}
