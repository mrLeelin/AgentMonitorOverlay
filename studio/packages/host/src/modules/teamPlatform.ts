import type { HostService } from "../service.js";
import type { HostLifecycle } from "../core/lifecycle.js";
import type { OrderVerification } from "../features/verification/order-contract.js";
import { WorkOrder } from "../store/work-order.js";
import { GorillaFeature } from "../features/gorilla/service.js";
import { TeamTasksFeature } from "../features/teamtasks/service.js";
import { teamTasksRoutes } from "../features/teamtasks/routes.js";
import { gorillaRoutes } from "../features/gorilla/routes.js";
import { gorillaTools } from "../features/gorilla/mcp.js";
import { teamTasksTools } from "../features/teamtasks/mcp.js";
export { planeBotChatTools } from "../features/teamtasks/plane-bot-chat.js";

export type { GorillaFeature, TeamTasksFeature };
export const features = {
  teamtasks: { routes: teamTasksRoutes, tools: teamTasksTools },
  gorilla: { routes: gorillaRoutes, tools: gorillaTools },
};

type PlatformHost = ConstructorParameters<typeof GorillaFeature>[0] & ConstructorParameters<typeof TeamTasksFeature>[0]
  & Pick<HostService, "collab" | "taskPlans" | "worktrees">;

export function create(host: PlatformHost, verification?: OrderVerification) {
  const chat = new GorillaFeature(host);
  const orders = new TeamTasksFeature(host, chat.board, verification);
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
