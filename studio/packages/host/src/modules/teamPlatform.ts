import type { ModuleFactoryHost, ModuleLifecycle, ModuleToolContext } from "../module-ports.js";
import { WorkOrder } from "../store/work-order.js";
import { GorillaFeature } from "../features/gorilla/service.js";
import { TeamTasksFeature } from "../features/teamtasks/service.js";
import { teamTasksRoutes } from "../features/teamtasks/routes.js";
import { gorillaRoutes } from "../features/gorilla/routes.js";
import { gorillaTools } from "../features/gorilla/mcp.js";
import { teamTasksTools } from "../features/teamtasks/mcp.js";
import { planeBotChatTools } from "../features/teamtasks/plane-bot-chat.js";

declare module "../builtin-loader.js" {
  interface Builtins { teamPlatform: typeof import("./teamPlatform.js"); }
}

export type { GorillaFeature, TeamTasksFeature };
export const features = {
  teamtasks: { routes: teamTasksRoutes, tools: teamTasksTools },
  gorilla: { routes: gorillaRoutes, tools: gorillaTools },
};

export const extraTools = {
  bots: ({ service, caller }: ModuleToolContext<"teamPlatform">) => planeBotChatTools(service, caller),
};

export function create(host: ModuleFactoryHost<"teamPlatform">) {
  const { verification } = host;
  const chat = new GorillaFeature(host.chat);
  const orders = new TeamTasksFeature(host.orders, chat.board, verification);
  const jobs = orders.planeBots;
  return {
    chat, orders,
    keepsHostAlive: () => chat.keepsHostAlive || orders.keepsHostAlive,
    register() {
      if (verification) host.orchestration.verifiedChecks = (task, result, doc) => jobs.verifiedUnityChecks(task, result, doc);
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
    connect(lifecycle: ModuleLifecycle) { lifecycle.start("gorilla", () => chat.start(), () => chat.stop()); },
    maintain(lifecycle: ModuleLifecycle) { lifecycle.start("board-poller", () => orders.poller.start()); },
    prepare(lifecycle: ModuleLifecycle) {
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
