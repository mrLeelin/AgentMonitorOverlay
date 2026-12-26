import { readFileSync } from "node:fs";
import { studioCatalog, studioModules, type ModuleDeclaration, type Id, type SessionItem, type StudioModules } from "@amo-studio/protocol";
import type { HostService } from "./service.js";
import { noRoutes, type HostFeature, type PluginBinding } from "./feature-registration.js";
import { loadBuiltin, type Builtins } from "./builtin-loader.js";
import type { PluginLifecycle } from "./plugins/sdk.js";
import { pluginEnabled } from "./plugins/ports.js";
import { fail } from "./mcp/tool-kit.js";
import type { GorillaFeature, TeamTasksFeature } from "./modules/teamPlatform.js";
import type { UnityVerification, UnityEditorSlots } from "./modules/unity.js";
import { factoryGrants, routeGrants, toolGrants, extraGrants, moduleLifecycle, type ModuleLifecycle } from "./module-ports.js";
import type { AmoTool, McpCaller, ToolContext } from "./mcp/tool-kit.js";
import type { Route } from "./http/route.js";
import { openModuleState, type ModuleUpgrade, type ModuleState } from "./store/module-state.js";
import { RetentionSchedule } from "./core/retention-schedule.js";
import { testTreeSnapshot } from "./features/checkout/snapshot.js";
import { WorkOrder, workOrder } from "./store/work-order.js";
import { HostError } from "./core/shared.js";
import type { DeliveryVerification } from "./features/orchestration/service.js";
import { TEAM_TASKS_ENABLED_KEY } from "./store/work-order-keys.js";
import { assertPlayModeEntry, assertPlayModeScope, pendingRunNotice } from "./features/orchestration/playmode.js";
import { independentChanges } from "./features/unityproject/unity-layout.js";
import { isOrderOwnedTask, isOrderSession } from "./store/work-order-identity.js";
import { assertLocalMessage, GROUP_MENTION } from "./core/platform-messages.js";

const { ids: moduleIds, entries: builtinEntries, distribution: distributionModules } = studioCatalog;

/** The embedding application chooses the built-ins once. Only selected factories run. */
export interface ModuleHooks {
  plugins?: Readonly<Record<string, PluginLifecycle>>;
  keepsHostAlive?(): boolean;
  register(): void;
  stop?(): void | Promise<void>;
  connect?: (lifecycle: ModuleLifecycle) => void;
  maintain?: (lifecycle: ModuleLifecycle) => void;
  prepare?: (lifecycle: ModuleLifecycle) => void;
  resume(): void;
  afterQueues?(): void;
}

export interface ModuleContext {
  readonly id: string;
  readonly state?: ModuleState;
}
const contexts = new WeakMap<HostService, ReadonlyMap<keyof StudioModules, ModuleContext>>();
function context(host: HostService, id: keyof StudioModules) {
  const scope = contexts.get(host)?.get(id);
  if (!scope) throw new Error("模块未装配 " + id);
  return scope;
}
type Access<T, K> = K extends keyof T ? T[K] extends (...args: never[]) => infer R ? R : never : object;
type ToolInput<S> = { readonly caller: McpCaller | null; readonly service: S };
type Contract<K extends keyof StudioModules> = {
  upgrades?: readonly ModuleUpgrade[];
  create: (access: Access<typeof factoryGrants, K>, scope: ModuleContext) => ModuleHooks;
  features: { [N in typeof builtinEntries[K]["features"][number]]: {
    routes: (access: Access<typeof routeGrants, N>, scope: ModuleContext) => Route[];
    tools?: (ctx: ToolInput<Access<typeof toolGrants, N>>, scope: ModuleContext) => AmoTool[];
  } };
  extraTools?: Readonly<Record<string, (ctx: ToolInput<Access<typeof extraGrants, K>>, scope: ModuleContext) => AmoTool[]>>;
};
// Prove each export accepts exactly the grant available under its key before erasing keys for iteration.
type Checked<T extends { [K in keyof StudioModules]: Contract<K> }> = T;
type Registered = Checked<Builtins>;
const empty = Object.freeze({});
type Grants<A extends unknown[] = []> = Readonly<Record<string, (service: HostService, ...args: A) => object>>;
function grant<A extends unknown[]>(table: Grants<A>, key: string, host: HostService, ...args: A) {
  return Object.hasOwn(table, key) ? table[key]!(host, ...args) : empty;
}

function toolAccess(ctx: ToolContext, table: Grants, key: string) {
  const caller = ctx.caller && Object.freeze({ sessionId: ctx.caller.sessionId });
  return Object.freeze({ service: grant(table, key, ctx.service), caller });
}

export function moduleRoutes(id: keyof StudioModules, name: string, factory: (access: object, scope: ModuleContext) => Route[]): HostFeature["routes"] {
  if (factory === noRoutes) return noRoutes;
  return host => factory(grant(routeGrants, name, host), context(host, id)).map(route => {
    const binding = entry(id).bindings?.[name];
    if (!binding) return route;
    const owners = binding.routeOwners?.(route.path) ?? [binding.owner];
    if (!owners.length) throw new Error("路由未声明内部插件归属 " + route.path);
    return { ...route, handle: input => {
      if (!owners.every(owner => host.internalPlugins.enabled(owner))) throw new HostError("not_found", "对应的内部插件未启用。");
      return host.internalPlugins.work(owners, () => route.handle(input));
    } };
  });
}

function protectedTools(ctx: ToolContext, binding: PluginBinding | undefined, create: () => AmoTool[]): AmoTool[] {
  if (!binding) return create();
  const manager = ctx.service.internalPlugins;
  if (!manager.enabled(binding.owner)) return [];
  return create().flatMap(tool => {
    const ids = binding.toolOwners?.(tool.name) ?? [binding.owner];
    if (!ids.includes(binding.owner)) throw new Error("工具未声明内部插件归属 " + tool.name);
    if (!ids.every(id => manager.enabled(id))) return [];
    const current = manager.guard(ids);
    return [{ ...tool, run: (args: Record<string, unknown>) => current()
      ? manager.work(ids, () => tool.run(args))
      : fail("插件已停用或已重新装配，请刷新工具列表。") }];
  });
}

interface Endpoints {
  routes(access: object, scope: ModuleContext): Route[];
  tools?(ctx: ToolInput<object>, scope: ModuleContext): AmoTool[];
}
interface BuiltinModule {
  bindings?: Readonly<Record<string, PluginBinding>>;
  upgrades?: readonly ModuleUpgrade[];
  create(access: object, scope: ModuleContext): ModuleHooks;
  features: Readonly<Record<string, Endpoints>>;
  extraTools?: Readonly<Record<string, NonNullable<Endpoints["tools"]>>>;
}

const loaded = new Map<keyof StudioModules, BuiltinModule>();
function entry(id: keyof StudioModules): BuiltinModule {
  const definitions = loadBuiltin(id);
  if (loaded.get(id) !== definitions) {
    const spec: ModuleDeclaration = builtinEntries[id];
    const implementation: BuiltinModule = definitions;
    if (typeof definitions.create !== "function" ||
      Object.keys(implementation.features).length !== spec.features.length ||
      spec.features.some(name => !Object.hasOwn(implementation.features, name) || typeof implementation.features[name]?.routes !== "function" ||
        implementation.features[name]?.tools !== undefined && typeof implementation.features[name]?.tools !== "function") ||
      Object.keys(implementation.extraTools ?? {}).length !== (spec.toolsFor?.length ?? 0) ||
      spec.toolsFor?.some(owner => !Object.hasOwn(implementation.extraTools ?? {}, owner) || typeof implementation.extraTools?.[owner] !== "function")) {
      throw new Error("内置模块的入口与声明不一致 " + id);
    }
    loaded.set(id, definitions);
  }
  return definitions;
}

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const shipped = distributionModules(manifest.amoHostModules) ?? Object.freeze(Object.fromEntries(moduleIds.map(id => [id, true])) as StudioModules);

export function hostModules(requested: Partial<StudioModules>, available = shipped): StudioModules {
  const selected = { ...studioModules(requested) };
  for (const id of moduleIds) {
    if (available[id]) continue;
    if (requested[id] === true) throw new Error(`此安装包未包含 Host 模块 ${id}。`);
    selected[id] = false;
  }
  return Object.freeze(selected);
}

export type InstalledModules = { [K in keyof StudioModules]?: ReturnType<Registered[K]["create"]> };

/** Keep optional entries in their old HTTP/MCP positions and under their owners' existing role filters. */
export function moduleFeatures(): HostFeature[] {
  // Enumerating names for hot replacement and packaging must not resolve disabled providers.
  return moduleIds.flatMap(requires => builtinEntries[requires].features.map(name => {
    const resolve = () => {
      const entries: BuiltinModule["features"] = entry(requires).features;
      return entries[name]!;
    };
    return {
      name, requires,
      get routeExport() { return resolve().routes.name; },
      get routes() { return moduleRoutes(requires, name, resolve().routes); },
      get tools() {
        const tools = resolve().tools;
        return tools && ((ctx: ToolContext) => protectedTools(ctx, entry(requires).bindings?.[name], () =>
          tools(toolAccess(ctx, toolGrants, name), context(ctx.service, requires))));
      },
    };
  }));
}

export function attachModuleTools(features: readonly HostFeature[]): readonly HostFeature[] {
  const entries = new Map(features.map(feature => [feature.name, feature]));
  if (new Set(features.map(f => f.name.toLowerCase())).size !== features.length) throw new Error("Host 功能名称重复。");
  for (const requires of moduleIds) {
    const spec: ModuleDeclaration = builtinEntries[requires];
    for (const owner of spec.toolsFor ?? []) {
      const tools: NonNullable<HostFeature["tools"]> = ctx => {
        const impl: BuiltinModule = entry(requires);
        return protectedTools(ctx, impl.bindings?.[owner], () =>
          impl.extraTools![owner]!(toolAccess(ctx, extraGrants, requires), context(ctx.service, requires)));
      };
      const feature = entries.get(owner);
      if (!feature || feature.requires) throw new Error(`模块 ${requires} 指定的常驻工具入口 ${owner} 未注册。`);
      entries.set(owner, { ...feature, extraTools: [...feature.extraTools ?? [], { requires, tools }] });
    }
  }
  return [...entries.values()];
}

export function installModules(host: HostService, installed: InstalledModules): readonly ModuleHooks[] {
  const active = moduleIds.filter(id => host.configuredModules[id]).map(id => [id, entry(id)] as const);
  // Upgrade all selected documents before starting any producer. Disabled providers are never resolved.
  const scopes = host.store.transaction(() => new Map(active.map(([id, implementation]) => {
    const state = openModuleState(host.store, id, builtinEntries[id].dataVersion, implementation.upgrades);
    return [id, Object.freeze({ id, state })] as const;
  })));
  contexts.set(host, scopes);
  const hooks: ModuleHooks[] = [];
  const verification = () => installed.unity?.verification.forOrders();
  for (const [id, implementation] of active) {
    const access = grant(factoryGrants, id, host, verification);
    const instance = implementation.create(access, context(host, id));
    if (typeof instance?.register !== "function" || typeof instance.resume !== "function") throw new Error("模块缺少启动入口 " + id);
    Object.assign(installed, { [id]: instance });
    for (const [plugin, lifecycle] of Object.entries(instance.plugins ?? {})) host.internalPlugins.attach(plugin, lifecycle);
    hooks.push({
      register: () => instance.register(), resume: () => instance.resume(),
      keepsHostAlive: () => instance.keepsHostAlive?.() ?? false,
      stop: instance.stop && (() => instance.stop!()),
      connect: life => instance.connect?.(moduleLifecycle(id, life)),
      maintain: life => instance.maintain?.(moduleLifecycle(id, life)),
      prepare: life => instance.prepare?.(moduleLifecycle(id, life)),
      afterQueues: () => instance.afterQueues?.(),
    });
  }
  Object.freeze(installed);
  return Object.freeze(hooks);
}

export type { GorillaFeature, TeamTasksFeature, UnityVerification, UnityEditorSlots };

/** The Studio API keeps its existing getters. Only this adapter interprets optional services and legacy data. */
export class ModuleAccess {
  readonly installed: InstalledModules = {};
  constructor(private readonly host: Pick<HostService, "store" | "modules">) {}

  private get store() { return this.host.store; }
  private get chatPlatform() { return pluginEnabled(this.store, "chat") ? this.installed.teamPlatform?.chat : undefined; }
  private get ordersPlatform() { return this.hasTeamPlatform ? this.installed.teamPlatform?.orders : undefined; }
  get hasTeamPlatform() { return pluginEnabled(this.store, "orders"); }
  get gorilla(): GorillaFeature {
    if (!this.installed.teamPlatform || !this.host.modules.teamPlatform) throw new HostError("read_only", "当前工作台未装配或未启用猩球办公。");
    return this.installed.teamPlatform.chat;
  }
  get teamTasks(): TeamTasksFeature {
    if (!this.installed.teamPlatform || !this.hasTeamPlatform) throw new HostError("read_only", "当前工作台未装配或未启用团队工单。");
    return this.installed.teamPlatform.orders;
  }

  originalTaskContext(id: Id): string {
    return this.ordersPlatform?.board.contextInstruction(id) ?? "";
  }
  get unity(): UnityVerification | undefined { return this.host.modules.unity ? this.installed.unity?.verification : undefined; }
  private get editorQueue() { return this.host.modules.unity ? this.installed.unity?.editor : undefined; }
  get editorSlots(): UnityEditorSlots {
    if (!this.editorQueue) throw new HostError("read_only", "当前工作台未装配 Unity 编辑器。");
    return this.editorQueue;
  }

  platformUnavailable(taskId?: Id | null, sessionId?: Id): boolean {
    if (!this.hasTeamPlatform && (isOrderOwnedTask(this.store, taskId) || !!sessionId && isOrderSession(this.store, sessionId))) return true;
    if (this.unity) return false;
    const id = taskId ?? (sessionId && this.store.getSession(sessionId)?.taskId);
    return !!id && !!workOrder(this.store, id)?.sharedVerification;
  }

  assertPlatformAvailable(taskId?: Id | null, sessionId?: Id): void {
    if (this.platformUnavailable(taskId, sessionId)) {
      throw new HostError("read_only", this.hasTeamPlatform ? "此工单需要在装配 Unity 的工作台执行。" : "这项操作需要在装配团队工单的工作台执行。");
    }
  }

  teamTasksEnabled(): boolean {
    if (!this.ordersPlatform) return false;
    const choice = this.store.getKv(TEAM_TASKS_ENABLED_KEY)?.value;
    return choice === undefined ? this.teamTasks.board.configured() : choice === "1";
  }

  requireTeamTasks(): void {
    if (!this.teamTasksEnabled()) throw new HostError("read_only", "团队任务已关闭。可在「设置 → 平台接入 → 猩球办公 → 团队任务」重新开启。");
  }

  // Keep validation of historical scopes and evidence even if this process cannot execute a new run.
  readonly delivery: DeliveryVerification = {
    assertEntry: (entry, checks) => {
      if (!this.unity && entry !== undefined) throw new HostError("read_only", "当前工作台未装配 Unity 验收。");
      if (this.unity) assertPlayModeEntry(entry, checks);
    },
    assertScope: assertPlayModeScope, pendingRunNotice, independent: independentChanges,
    assertFinal: (id, result) => {
      if (this.ordersPlatform) this.ordersPlatform.planeBots.assertSharedUnityAcceptance(id, result);
      else if (isOrderOwnedTask(this.store, id) || result.planeBotVerification) throw new HostError("read_only", "请在装配团队工单的工作台确认这次交付。");
    },
  };

  canAutoDispatch(id: Id) { return this.ordersPlatform?.planeQuestions.canAutoDispatch(id) ?? true; }

  validateProducer(item: SessionItem) {
    const mention = item.type === "user" && item.id.startsWith(GROUP_MENTION);
    if (mention && !this.chatPlatform) assertLocalMessage(item);
    if (!this.hasTeamPlatform) {
      if (!mention) assertLocalMessage(item);
      if (isOrderSession(this.store, item.sessionId)) throw new HostError("read_only", "当前工作台未装配团队工单。");
    }
    if (!this.unity && item.type === "user" && ["i-unity-editor-slot-", "plane-unity-notice:", "plane-unity-repair-paths:"].some(prefix => item.id.startsWith(prefix))) {
      throw new HostError("read_only", "当前工作台未装配 Unity 编辑器。");
    }
    this.chatPlatform?.groupSessions.validate(item);
  }

  validateContinuation(item: SessionItem) {
    this.ordersPlatform?.planeBots.validateContinuation(item);
  }

  snapshot(path: string, describe = false) { return testTreeSnapshot(path, this.unity ? this.installed.unity?.snapshotInputs : undefined, [], describe); }
  get snapshotWorker() { return this.unity ? this.installed.unity?.snapshotWorker : undefined; }
}

export function moduleRetention(host: Pick<HostService, "log" | "internalPlugins">, installed: InstalledModules) {
  const reviews = installed.unity?.verification.reviews;
  const orders = installed.teamPlatform?.orders;
  const log = (message: string) => host.log(message);
  return new RetentionSchedule(log,
    reviews && (async (at, stopping) => {
      if (!host.internalPlugins.enabled("unity")) return;
      const includeOrders = host.internalPlugins.enabled("orders");
      await host.internalPlugins.work(includeOrders ? ["unity", "orders"] : ["unity"], () => reviews.reclaimStorage(at, stopping, log, includeOrders));
    }),
    orders && (async (at, stopping) => {
      if (host.internalPlugins.enabled("orders")) await host.internalPlugins.work(["orders"], () => orders.planeBots.reclaimArchivedWorktrees(at, stopping));
    }));
}
