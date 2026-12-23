import type { HostService } from "../service.js";
import type { Route } from "../http/route.js";
import type { AmoTool, ToolContext } from "../mcp/tool-kit.js";
import { projectsRoutes } from "./projects/routes.js";
import { projectsTools } from "./projects/mcp.js";
import { configRoutes } from "./config/routes.js";
import { claudeAccountsRoutes } from "./claudeaccounts/routes.js";
import { tasksRoutes } from "./tasks/routes.js";
import { tasksTools } from "./tasks/mcp.js";
import { topicsRoutes } from "./topics/routes.js";
import { topicsTools } from "./topics/mcp.js";
import { sessionsRoutes } from "./sessions/routes.js";
import { sessionsTools } from "./sessions/mcp.js";
import { planningRoutes } from "./planning/routes.js";
import { planningTools } from "./planning/mcp.js";
import { collabRoutes } from "./collab/routes.js";
import { collabTools } from "./collab/mcp.js";
import { canvasRoutes } from "./canvas/routes.js";
import { canvasTools } from "./canvas/mcp.js";
import { canvasReviewRoutes } from "./canvasreview/routes.js";
import { canvasReviewTools } from "./canvasreview/mcp.js";
import { reviewRoutes } from "./review/routes.js";
import { promptTemplatesRoutes } from "./prompttemplates/routes.js";
import { promptTemplatesTools } from "./prompttemplates/mcp.js";
import { mcpRoutes } from "./mcp/routes.js";
import { mcpTools } from "./mcp/mcp.js";
import { attachmentsRoutes } from "./attachments/routes.js";
import { scratchpadRoutes } from "./scratchpad/routes.js";
import { gitReviewRoutes } from "./gitreview/routes.js";
import { gitReviewTools } from "./gitreview/mcp.js";
import { viewPacksRoutes } from "./viewpacks/routes.js";
import { viewPacksTools } from "./viewpacks/mcp.js";
import { filesRoutes } from "./files/routes.js";
import { openInRoutes } from "./openin/routes.js";
import { marksRoutes } from "./marks/routes.js";
import { marksTools } from "./marks/mcp.js";
import { topicMemoryRoutes } from "./topicmemory/routes.js";
import { topicMemoryTools } from "./topicmemory/mcp.js";
import { topicDocsRoutes } from "./topicdocs/routes.js";
import { topicDocsTools } from "./topicdocs/mcp.js";
import { guideTools } from "./guide/mcp.js";
import { taskPlansRoutes } from "./taskplans/routes.js";
import { taskPlansTools } from "./taskplans/mcp.js";
import { orchestrationRoutes } from "./orchestration/routes.js";
import { orchestrationTools } from "./orchestration/mcp.js";
import { sharedContextRoutes } from "./sharedcontext/routes.js";
import { sharedContextTools } from "./sharedcontext/mcp.js";
import { relaysRoutes } from "./relays/routes.js";
import { relaysTools } from "./relays/mcp.js";
import { chatFilesRoutes } from "./chatfiles/routes.js";
import { cliRoutes } from "./cli/routes.js";
import { dataRoutes } from "./datamgmt/routes.js";
import { worktreeRoutes } from "./worktrees/routes.js";
import { channelsRoutes } from "./channels/routes.js";
import { dshRoutes } from "./dsh/routes.js";
import { dshTools } from "./dsh/mcp.js";
import { maintenanceRoutes } from "./maintenance/routes.js";
import { deviceRoutes } from "./devices/routes.js";
import { statsRoutes } from "./stats/routes.js";
import { teamTasksRoutes } from "./teamtasks/routes.js";
import { gorillaRoutes } from "./gorilla/routes.js";
import { gorillaTools } from "./gorilla/mcp.js";
import { unityTools } from "./unity/mcp.js";
import { teamTasksTools } from "./teamtasks/mcp.js";
import { dutyRoutes } from "./duty/routes.js";
import { dutyTools } from "./duty/mcp.js";
import { botsRoutes } from "./bots/routes.js";
import { planeBotChatTools } from "./teamtasks/plane-bot-chat.js";
import { botsTools } from "./bots/mcp.js";
import { botLeadsRoutes } from "./botleads/routes.js";

/**
 * Every Host feature (features/<name>/): its service class lives on HostService, its routes and MCP tools are listed
 * here. Adding a feature is a new folder plus a line here; removing one is the reverse (its tables stay: migrations
 * are never undone).
 */
export interface HostFeature {
  name: string;
  routes(service: HostService): Route[];
  /** Its tools for agents (mcp/tools.ts gathers them). */
  tools?(ctx: ToolContext): AmoTool[];
}

export const FEATURES: readonly HostFeature[] = [
  { name: "projects", routes: projectsRoutes, tools: projectsTools },
  { name: "config", routes: configRoutes },
  { name: "claudeaccounts", routes: claudeAccountsRoutes },
  { name: "channels", routes: channelsRoutes },
  { name: "dsh", routes: dshRoutes, tools: dshTools },
  { name: "tasks", routes: tasksRoutes, tools: tasksTools },
  { name: "topics", routes: topicsRoutes, tools: topicsTools },
  { name: "sessions", routes: sessionsRoutes, tools: sessionsTools },
  { name: "planning", routes: planningRoutes, tools: planningTools },
  { name: "collab", routes: collabRoutes, tools: collabTools },
  { name: "canvas", routes: canvasRoutes, tools: canvasTools },
  { name: "canvasreview", routes: canvasReviewRoutes, tools: canvasReviewTools },
  { name: "review", routes: reviewRoutes },
  { name: "prompttemplates", routes: promptTemplatesRoutes, tools: promptTemplatesTools },
  { name: "mcp", routes: mcpRoutes, tools: mcpTools },
  { name: "attachments", routes: attachmentsRoutes },
  { name: "scratchpad", routes: scratchpadRoutes },
  { name: "gitreview", routes: gitReviewRoutes, tools: gitReviewTools },
  { name: "viewpacks", routes: viewPacksRoutes, tools: viewPacksTools },
  { name: "files", routes: filesRoutes },
  { name: "openin", routes: openInRoutes },
  { name: "marks", routes: marksRoutes, tools: marksTools },
  { name: "topicmemory", routes: topicMemoryRoutes, tools: topicMemoryTools },
  { name: "topicdocs", routes: topicDocsRoutes, tools: topicDocsTools },
  { name: "guide", routes: () => [], tools: guideTools },
  { name: "taskplans", routes: taskPlansRoutes, tools: taskPlansTools },
  { name: "orchestration", routes: orchestrationRoutes, tools: orchestrationTools },
  { name: "sharedcontext", routes: sharedContextRoutes, tools: sharedContextTools },
  { name: "relays", routes: relaysRoutes, tools: relaysTools },
  { name: "chatfiles", routes: chatFilesRoutes },
  { name: "cli", routes: cliRoutes },
  { name: "datamgmt", routes: dataRoutes },
  { name: "worktrees", routes: worktreeRoutes },
  { name: "maintenance", routes: maintenanceRoutes },
  { name: "devices", routes: deviceRoutes },
  { name: "stats", routes: statsRoutes },
  { name: "unity", routes: () => [], tools: unityTools },
  { name: "teamtasks", routes: teamTasksRoutes, tools: teamTasksTools },
  { name: "gorilla", routes: gorillaRoutes, tools: gorillaTools },
  { name: "duty", routes: dutyRoutes, tools: dutyTools },
  { name: "bots", routes: botsRoutes, tools: ctx => ctx.service.hasTeamPlatform ? [...botsTools(ctx), ...planeBotChatTools(ctx.service, ctx.caller)] : botsTools(ctx) },
  { name: "botleads", routes: botLeadsRoutes },
];

export function featureInstalled(host: HostService, name: string): boolean {
  if (name === "unity") return !!host.unity;
  return host.hasTeamPlatform || name !== "gorilla" && name !== "teamtasks";
}

/** Both HTTP generations and MCP use the same set. Disabling a page is a separate preference. */
export function installedFeatures(host: HostService): readonly HostFeature[] {
  return FEATURES.filter(({ name }) => featureInstalled(host, name));
}
