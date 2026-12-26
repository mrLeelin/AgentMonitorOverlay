import type { HostService } from "./service.js";
import type { HostLifecycle } from "./core/lifecycle.js";
import type { McpCaller } from "./mcp/tool-kit.js";
import type { CredentialStore } from "./runtime/credentials.js";
import type { OrderVerification } from "./features/verification/order-contract.js";
import { queueHost } from "./features/verification/resource-queue.js";
import { GORILLA_BOARD_CREDENTIAL, GORILLA_CHAT_CREDENTIAL } from "./store/work-order-keys.js";

// Read through to the current business generation. Methods must run on their original receiver.
function extend<T extends object, K extends keyof T, E extends object>(source: T, result: E, ...keys: K[]): Readonly<Pick<T, K> & E> {
  for (const key of keys) Object.defineProperty(result, key, { enumerable: true, get() {
    const value = source[key];
    return typeof value === "function" ? value.bind(source) : value;
  } });
  return Object.freeze(result) as Readonly<Pick<T, K> & E>;
}

function project<T extends object, K extends keyof T>(source: T, ...keys: K[]) {
  return extend(source, {}, ...keys);
}

export type ModuleLifecycle = Pick<HostLifecycle, "start" | "onStop">;
export function moduleLifecycle(id: string, lifecycle: ModuleLifecycle): ModuleLifecycle {
  return Object.freeze<ModuleLifecycle>({
    start: (name, start, stop) => lifecycle.start("module:" + id + ":" + name, start, stop),
    onStop: stop => lifecycle.onStop(stop),
  });
}

function platformCredentials(source: HostService["options"]["credentials"]): HostService["options"]["credentials"] {
  if (!source) return;
  const check = (key: string) => {
    if (key !== GORILLA_BOARD_CREDENTIAL && key !== GORILLA_CHAT_CREDENTIAL) throw new Error("平台模块不能访问此凭据。");
    return key;
  };
  const read = (key: string) => source.read(check(key));
  if (!("write" in source)) return Object.freeze({ read });
  return Object.freeze<CredentialStore>({
    read, write: (key, secret) => source.write(check(key), secret), remove: key => source.remove(check(key)),
  });
}

/** These are exceptions for two trusted integrations with existing tables and callbacks.
 * A new module gets no Host members by default. User settings never select a grant. */
export const factoryGrants = Object.freeze({
  unity(host: HostService) {
    return Object.freeze({
      queue: queueHost(host),
      registerQueue: host.registerResourceQueue.bind(host),
      setCheckouts(read: NonNullable<HostService["worktrees"]["reviewCheckouts"]>) { host.worktrees.reviewCheckouts = read; },
    });
  },
  teamPlatform(host: HostService, verification?: () => OrderVerification | undefined) {
    const common = ["store", "liveWindows", "publish", "requireWorkspace", "requireLiveWorkspace", "profiles", "stopping",
      "allProfiles", "commonWorkspace", "requireLiveTopic", "log", "transaction", "observe", "platformUnavailable",
      "assertPlatformAvailable", "teamTasksEnabled", "requireTeamTasks", "botLeads", "bots", "tasks", "topics", "sessions"] as const;
    const runtime = project(host.runtime, "replyOnly");
    const options = Object.freeze({ credentials: platformCredentials(host.options.credentials) });
    return extend(host, {
      chat: extend(host, { runtime, options }, ...common, "data"),
      orders: extend(host, { runtime, options: Object.freeze({}),
        reviewInquiry: (from: string, taskId: string, text: string) => host.relays.send(from, { taskId, text, purpose: "inquiry" }).id,
      }, ...common, "attachments", "topicDocs", "orchestration"),
      verification: verification?.(),
    }, "store", "platformUnavailable", "botLeads", "data", "topics", "orchestration", "taskPlans", "worktrees", "collab");
  },
});

export const routeGrants = Object.freeze({
  unity: (host: HostService) => project(host, "store", "unity", "editorSlots"),
  gorilla: (host: HostService) => project(host, "gorilla"),
  teamtasks: (host: HostService) => extend(host, { modules: host.configuredModules }, "teamTasks", "requireTeamTasks"),
});
export const toolGrants = Object.freeze({
  gorilla: routeGrants.gorilla,
  teamtasks: (host: HostService) => project(host, "store", "teamTasks", "requireTeamTasks", "teamTasksEnabled"),
  unity: (host: HostService) => project(host, "store", "unity", "editorSlots"),
});
export const extraGrants = Object.freeze({
  teamPlatform: (host: HostService) => project(host, "store", "bots", "teamTasks", "requireTeamTasks", "teamTasksEnabled"),
});

export type ModuleFactoryHost<K extends keyof typeof factoryGrants> = ReturnType<typeof factoryGrants[K]>;
export type ModuleRouteHost<K extends keyof typeof routeGrants> = ReturnType<typeof routeGrants[K]>;
export type ModuleToolContext<K extends keyof typeof toolGrants | keyof typeof extraGrants> = {
  readonly caller: McpCaller | null;
  readonly service: ReturnType<(typeof toolGrants & typeof extraGrants)[K]>;
};
