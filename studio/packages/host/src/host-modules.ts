import type { Id, SessionItem, StudioModules } from "@amo-studio/protocol";
import type { HostService } from "./service.js";
import { noRoutes, type HostFeature } from "./feature-registration.js";
import { teamTasksRoutes } from "./features/teamtasks/routes.js";
import { gorillaRoutes } from "./features/gorilla/routes.js";
import { gorillaTools } from "./features/gorilla/mcp.js";
import { unityTools } from "./features/unity/mcp.js";
import { teamTasksTools } from "./features/teamtasks/mcp.js";
import { planeBotChatTools } from "./features/teamtasks/plane-bot-chat.js";
import type { HostLifecycle } from "./core/lifecycle.js";
import { RetentionSchedule } from "./core/retention-schedule.js";
import { GorillaFeature } from "./features/gorilla/service.js";
import { TeamTasksFeature } from "./features/teamtasks/service.js";
import { UnityVerification } from "./features/unity/task-review.js";
import { queueHost } from "./features/verification/resource-queue.js";
import { UnityEditorSlots } from "./features/unity/editmode/unity-editor-slot.js";
import { unitySnapshotInputs } from "./features/unity/project.js";
import { testTreeSnapshot } from "./features/taskplans/worktrees.js";
import { WorkOrder, workOrder } from "./store/work-order.js";
import { HostError } from "./core/shared.js";
import type { DeliveryVerification } from "./features/orchestration/service.js";
import { TEAM_TASKS_ENABLED_KEY } from "./store/work-order-keys.js";
import { assertPlayModeEntry, assertPlayModeScope, pendingRunNotice } from "./features/unity/delivery.js";
import { independentChanges } from "./features/unity/layout.js";
import { isOrderOwnedTask, isOrderSession } from "./store/work-order-identity.js";
import { assertLocalMessage } from "./core/platform-messages.js";

/** The embedding application chooses the built-ins once. Only selected factories run. */
export interface ModuleHooks {
  register(): void;
  stop?(): void | Promise<void>;
  connect?(lifecycle: HostLifecycle): void;
  maintain?(lifecycle: HostLifecycle): void;
  prepare?(lifecycle: HostLifecycle): void;
  resume(): void;
  afterQueues?(): void;
}

type UnityHost = Parameters<typeof queueHost>[0] & Pick<HostService, "registerResourceQueue" | "worktrees">;
type PlatformHost = ConstructorParameters<typeof GorillaFeature>[0] & ConstructorParameters<typeof TeamTasksFeature>[0]
  & Pick<HostService, "collab" | "taskPlans" | "worktrees">;
type ModuleHost = UnityHost & PlatformHost & Pick<HostService, "modules">;

function unity(host: UnityHost) {
  const verification = new UnityVerification(host.store);
  const editor = new UnityEditorSlots(queueHost(host));
  const reviews = verification.reviews;
  return {
    verification, editor, snapshotInputs: unitySnapshotInputs,
    register() {
      host.worktrees.reviewCheckouts = () => reviews.worktreeCheckouts();
      editor.version = path => testTreeSnapshot(path, unitySnapshotInputs)?.version;
      editor.baseline = (path, files) => testTreeSnapshot(path, unitySnapshotInputs, files)?.version;
      host.registerResourceQueue(editor);
    },
    prepare(lifecycle: HostLifecycle) { lifecycle.onStop(() => reviews.stop()); },
    resume() { reviews.resume(); },
  };
}

type ModuleLinks = { readonly unity?: ReturnType<typeof unity> };

function teamPlatform(host: PlatformHost, available: ModuleLinks) {
  const chat = new GorillaFeature(host);
  const orders = new TeamTasksFeature(host, chat.board, available.unity?.verification.forOrders());
  const jobs = orders.planeBots;
  return {
    chat, orders,
    register() {
      host.orchestration.queuePlaneReturn = (id, result) => jobs.queueEngineeringReturn(id, result);
      jobs.reclaimExecution = (scope, result, eligible) => host.taskPlans.worktrees.reclaimPlaneExecution(new WorkOrder(host.store, scope), result, eligible);
      jobs.restoreExecution = (scope, result) => host.taskPlans.worktrees.restorePlaneExecution(new WorkOrder(host.store, scope), result);
      host.topics.restorePlaneWorktrees = id => jobs.restoreTopicWorktrees(id);
      host.data.retainedWorktreeTasks = id => jobs.retainedWorktreeTasks(id);
      host.worktrees.orderReclamation = id => {
        if (host.platformUnavailable(id)) return;
        const job = jobs.worktreeReclamation(id);
        return job && { order: new WorkOrder(host.store, job.scope), result: job.result, eligible: job.eligible, reclaimAt: job.reclaimAt };
      };
      host.taskPlans.workerItemIndex = (id, root) => orders.workerItemIndex(id, root);
      host.botLeads.holders.assignmentApproved = (key, taskId, botId) => chat.assignmentApproved(key, taskId, botId);
    },
    stop() { return orders.poller.shutdown(); },
    connect(lifecycle: HostLifecycle) { lifecycle.start("gorilla", () => chat.start(), () => chat.stop()); },
    maintain(lifecycle: HostLifecycle) { lifecycle.start("board-poller", () => orders.poller.start()); },
    prepare(lifecycle: HostLifecycle) {
      lifecycle.onStop(() => jobs.stopRecoveryRetries());
      host.collab.canAskPlaneRequester = decision => orders.planeQuestions.canAskRequester(decision);
    },
    resume() {
      jobs.watch();
      orders.planeQuestions.watch();
    },
    afterQueues() {
      orders.loadReplies();
      orders.planeAutoIntake.watch();
    },
  };
}

interface BuiltinModule {
  create(host: ModuleHost, available: ModuleLinks): ModuleHooks;
  features: readonly Omit<HostFeature, "requires" | "extraTools">[];
  extraTools?: Readonly<Record<string, NonNullable<HostFeature["tools"]>>>;
}

/** Order is intentional: shared verification is available to the team factory, never the reverse. */
const catalog = {
  unity: {
    create: unity,
    features: [{ name: "unity", routes: noRoutes, tools: unityTools }],
  },
  teamPlatform: {
    create: teamPlatform,
    features: [
      { name: "teamtasks", routes: teamTasksRoutes, tools: teamTasksTools },
      { name: "gorilla", routes: gorillaRoutes, tools: gorillaTools },
    ],
    extraTools: { bots: ctx => planeBotChatTools(ctx.service, ctx.caller) },
  },
} satisfies Record<keyof StudioModules, BuiltinModule>;

const moduleIds = Object.keys(catalog) as Array<keyof StudioModules>;
export type InstalledModules = { [K in keyof StudioModules]?: ReturnType<typeof catalog[K]["create"]> };

/** Keep optional entries in their old HTTP/MCP positions and under their owners' existing role filters. */
export function moduleFeatures(): HostFeature[] {
  return moduleIds.flatMap(requires => catalog[requires].features.map(feature => ({ ...feature, requires })));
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
