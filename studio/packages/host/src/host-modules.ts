import { readFileSync } from "node:fs";
import { builtinEntries, distributionModules, moduleIds } from "./module-distribution.js";
import { studioModules, type Id, type SessionItem, type StudioModules } from "@amo-studio/protocol";
import type { HostService } from "./service.js";
import type { HostFeature } from "./feature-registration.js";
import { loadBuiltin, type Builtins } from "./builtin-loader.js";
import type { GorillaFeature, TeamTasksFeature } from "./modules/teamPlatform.js";
import type { UnityVerification, UnityEditorSlots } from "./modules/unity.js";
import type { HostLifecycle } from "./core/lifecycle.js";
import { RetentionSchedule } from "./core/retention-schedule.js";
import { testTreeSnapshot } from "./features/checkout/snapshot.js";
import { WorkOrder, workOrder } from "./store/work-order.js";
import { HostError } from "./core/shared.js";
import type { DeliveryVerification } from "./features/orchestration/service.js";
import { TEAM_TASKS_ENABLED_KEY } from "./store/work-order-keys.js";
import { assertPlayModeEntry, assertPlayModeScope, pendingRunNotice } from "./features/orchestration/playmode.js";
import { independentChanges } from "./features/unityproject/unity-layout.js";
import { isOrderOwnedTask, isOrderSession } from "./store/work-order-identity.js";
import { assertLocalMessage } from "./core/platform-messages.js";

/** The embedding application chooses the built-ins once. Only selected factories run. */
export interface ModuleHooks {
  keepsHostAlive?(): boolean;
  register(): void;
  stop?(): void | Promise<void>;
  connect?(lifecycle: HostLifecycle): void;
  maintain?(lifecycle: HostLifecycle): void;
  prepare?(lifecycle: HostLifecycle): void;
  resume(): void;
  afterQueues?(): void;
}

type BuiltinFeatures = Readonly<Record<string, Pick<HostFeature, "routes" | "tools">>>;
type ModuleHost = Parameters<Builtins["unity"]["create"]>[0] & Parameters<Builtins["teamPlatform"]["create"]>[0]
  & Pick<HostService, "modules">;
type ModuleLinks = { readonly unity?: ReturnType<Builtins["unity"]["create"]> };

interface BuiltinModule {
  create(host: ModuleHost, available: ModuleLinks): ModuleHooks;
  extraTools?: Readonly<Record<string, NonNullable<HostFeature["tools"]>>>;
}

/** Order is intentional: shared verification is available to the team factory, never the reverse. */
const catalog = {
  unity: {
    create: (host: ModuleHost) => loadBuiltin("unity").create(host),
  },
  teamPlatform: {
    create: (host: ModuleHost, available: ModuleLinks) => loadBuiltin("teamPlatform").create(host, available.unity?.verification.forOrders()),
    extraTools: { bots: ctx => loadBuiltin("teamPlatform").planeBotChatTools(ctx.service, ctx.caller) },
  },
} satisfies Record<keyof StudioModules, BuiltinModule>;

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const shipped = studioModules(distributionModules(manifest.amoHostModules));

export function hostModules(requested: Partial<StudioModules>, available = shipped): StudioModules {
  const selected = { ...studioModules(requested) };
  for (const id of moduleIds) {
    if (available[id]) continue;
    if (requested[id] === true) throw new Error(`此安装包未包含 Host 模块 ${id}。`);
    selected[id] = false;
  }
  return Object.freeze(selected);
}

export type InstalledModules = { [K in keyof StudioModules]?: ReturnType<typeof catalog[K]["create"]> };

/** Keep optional entries in their old HTTP/MCP positions and under their owners' existing role filters. */
export function moduleFeatures(): HostFeature[] {
  // Enumerating names for hot replacement and packaging must not resolve disabled providers.
  return moduleIds.flatMap(requires => builtinEntries[requires].features.map(name => {
    const resolve = () => {
      const entries: BuiltinFeatures = loadBuiltin(requires).features;
      return entries[name]!;
    };
    return { name, requires, get routes() { return resolve().routes; }, get tools() { return resolve().tools; } };
  }));
}

export function attachModuleTools(features: readonly HostFeature[]): readonly HostFeature[] {
  const entries = new Map(features.map(feature => [feature.name, feature]));
  if (entries.size !== features.length) throw new Error("Host 功能名称重复。");
  for (const requires of moduleIds) {
    const entry: BuiltinModule = catalog[requires];
    for (const [owner, tools] of Object.entries(entry.extraTools ?? {})) {
      const feature = entries.get(owner);
      if (!feature) throw new Error(`模块 ${requires} 指定的工具入口 ${owner} 未注册。`);
      entries.set(owner, { ...feature, extraTools: [...feature.extraTools ?? [], { requires, tools }] });
    }
  }
  return [...entries.values()];
}

/** Construct the engine first. The order provider only receives its optional verification capability. */
export function installModules(host: ModuleHost, installed: InstalledModules): readonly ModuleHooks[] {
  // Iterate only over compiled-in factories, never over caller-supplied keys.
  for (const id of moduleIds) {
    if (host.modules[id]) Object.assign(installed, { [id]: catalog[id].create(host, installed) });
  }
  Object.freeze(installed);
  return Object.freeze(Object.values(installed));
}

export type { GorillaFeature, TeamTasksFeature, UnityVerification, UnityEditorSlots };

/** The Studio API keeps its existing getters. Only this adapter interprets optional services and legacy data. */
export class ModuleAccess {
  readonly installed: InstalledModules = {};
  constructor(private readonly host: Pick<HostService, "store" | "modules">) {}

  private get store() { return this.host.store; }
  private get chatPlatform() { return this.installed.teamPlatform?.chat; }
  private get ordersPlatform() { return this.installed.teamPlatform?.orders; }
  get hasTeamPlatform() { return this.host.modules.teamPlatform; }
  get gorilla(): GorillaFeature {
    if (!this.chatPlatform) throw new HostError("read_only", "当前工作台未装配猩球办公。");
    return this.chatPlatform;
  }
  get teamTasks(): TeamTasksFeature {
    if (!this.ordersPlatform) throw new HostError("read_only", "当前工作台未装配团队工单。");
    return this.ordersPlatform;
  }

  originalTaskContext(id: Id): string {
    return this.ordersPlatform?.board.contextInstruction(id) ?? "";
  }
  get unity(): UnityVerification | undefined { return this.installed.unity?.verification; }
  private get editorQueue() { return this.installed.unity?.editor; }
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
    if (!this.hasTeamPlatform) {
      assertLocalMessage(item);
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

  snapshot(path: string) { return testTreeSnapshot(path, this.installed.unity?.snapshotInputs); }
}

export function moduleRetention(host: Pick<HostService, "log">, installed: InstalledModules) {
  const reviews = installed.unity?.verification.reviews;
  const orders = installed.teamPlatform?.orders;
  const log = (message: string) => host.log(message);
  return new RetentionSchedule(log,
    reviews && ((at, stopping) => reviews.reclaimStorage(at, stopping, log, !!orders)),
    orders && ((at, stopping) => orders.planeBots.reclaimArchivedWorktrees(at, stopping)));
}
