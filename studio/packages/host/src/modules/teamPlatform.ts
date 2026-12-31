import type { ModuleFactoryHost, ModuleLifecycle, ModuleToolContext } from "../module-ports.js";
import { WorkOrder } from "../store/work-order.js";
import { pluginEnabled, withPluginWork } from "../plugins/ports.js";
import type { PluginBinding } from "../feature-registration.js";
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

export const bindings = {
  teamtasks: {
    owner: "orders",
    routeOwners: path => path.includes("/unity-review") ? ["orders", "unity"] : ["orders"],
    toolOwners: name => name === "team_unity_verification" ? ["orders", "unity"] : ["orders"],
  },
  gorilla: {
    owner: "chat",
    routeOwners: path => path.startsWith("/api/gorilla/chat") ? ["chat"] :
      path.startsWith("/api/team-board/gorilla/local/") ? ["orders"] : ["gorilla"],
  },
  bots: { owner: "orders" },
} satisfies Record<string, PluginBinding>;

export function create(host: ModuleFactoryHost<"teamPlatform">) {
  const { verification } = host;
  const chat = new GorillaFeature(host.chat);
  const orders = new TeamTasksFeature(host.orders, chat.board, verification);
  const jobs = orders.planeBots;
  jobs.reviewInquiry = host.orders.reviewInquiry;
  const orderActive = () => pluginEnabled(host.store, "orders");
  const chatActive = () => pluginEnabled(host.store, "chat");
  let workflows = false, connected = false;
  const watchOrders = () => {
    jobs.watch();
    orders.planeQuestions.watch();
  };
  const afterQueues = () => {
    orders.loadReplies();
    orders.planeAutoIntake.watch();
  };
  return {
    chat, orders,
    plugins: {
      orders: {
        busy: () => orders.pluginBusy() || !!verification?.pendingOrders?.(),
        pause: () => orders.pausePlugin(),
        resume() {
          if (workflows) { watchOrders(); afterQueues(); }
          orders.resumePlugin();
          if (workflows) verification?.resumeOrders?.();
        },
      },
      chat: {
        busy: () => chat.pluginBusy(),
        pause: () => chat.pausePlugin(),
        resume() { chat.resumePlugin(connected); },
      },
    },
    keepsHostAlive: () => (chatActive() && chat.keepsHostAlive) || (orderActive() && orders.keepsHostAlive),
    register() {
      if (verification) host.orchestration.verifiedChecks = async (task, result, doc) => {
        if (!orderActive() || !pluginEnabled(host.store, "unity")) return;
        return withPluginWork(host.store, "orders", () => withPluginWork(host.store, "unity", () => jobs.verifiedUnityChecks(task, result, doc)));
      };
      host.orchestration.queuePlaneReturn = (id, result) => orderActive() && jobs.queueEngineeringReturn(id, result);
      host.orchestration.beginOrderUnity = (result, method, file) => orderActive() ? jobs.beginOrderUnity(result, method, file) : undefined;
      jobs.prepareOrderDelivery = (task, session) => host.taskPlans.worktrees.prepareDelivery(task, session);
      jobs.reclaimExecution = (scope, result, eligible) => host.taskPlans.worktrees.reclaimPlaneExecution(new WorkOrder(host.store, scope), result, eligible);
      jobs.restoreExecution = (scope, result) => host.taskPlans.worktrees.restorePlaneExecution(new WorkOrder(host.store, scope), result);
      host.topics.restorePlaneWorktrees = async id => {
        if (orderActive()) await withPluginWork(host.store, "orders", () => jobs.restoreTopicWorktrees(id));
      };
      host.data.retainedWorktreeTasks = id => jobs.retainedWorktreeTasks(id);
      host.worktrees.orderReclamation = id => {
        if (!orderActive() || host.platformUnavailable(id)) return;
        const job = jobs.worktreeReclamation(id);
        return job && { order: new WorkOrder(host.store, job.scope), result: job.result, eligible: job.eligible, reclaimAt: job.reclaimAt };
      };
      host.taskPlans.workerItemIndex = (id, root) => orderActive() ? orders.workerItemIndex(id, root) : "";
      host.botLeads.holders.assignmentApproved = (key, taskId, botId) => chatActive() && chat.assignmentApproved(key, taskId, botId);
    },
    stop() { return orders.poller.shutdown(); },
    connect(lifecycle: ModuleLifecycle) {
      lifecycle.start("gorilla", () => { connected = true; if (chatActive()) chat.start(); }, () => chat.stop());
    },
    maintain(lifecycle: ModuleLifecycle) { lifecycle.start("board-poller", () => { if (orderActive()) orders.poller.start(); }); },
    prepare(lifecycle: ModuleLifecycle) {
      lifecycle.onStop(() => jobs.shutdownReviews());
      host.collab.canAskPlaneRequester = decision => orderActive() && orders.planeQuestions.canAskRequester(decision);
    },
    resume() {
      workflows = true;
      if (orderActive()) watchOrders();
    },
    afterQueues() {
      if (orderActive()) afterQueues();
    },
  };
}
