import { MAX_ATTACHMENT_BYTES, type GorillaCardIntakeCheck, type PlaneBotApproval, type PlaneBotDecision, type PlaneBotIntake, type PlaneBotPlanChoice, type PlaneBotReplan, type PlaneOriginalReviewAction, type PlaneUnityReviewInput } from "@amo-studio/protocol";
import type { PlaneReportDecision } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { bytes, FileReply, obj, route, type Route } from "../../http/route.js";
import type { ModuleRouteHost } from "../../module-ports.js";

export function teamTasksRoutes(service: ModuleRouteHost<"teamtasks">): Route[] {
  const board = () => service.teamTasks.board;
  const bots = () => service.teamTasks.planeBots;
  return [
    route("GET /api/team-board/gorilla/reads/:id", ({ params }) => board().desktop.target(params.id)),
    route("POST /api/team-board/gorilla/reads/:id", ({ params, body, query }) => board().desktop.finish(params.id, bytes(body), query.get("failed") === "1"), { rawBody: MAX_ATTACHMENT_BYTES }),
    route("GET /api/team-board/gorilla/links", ({ query }) => board().gorillaLinks({ projectId: query.get("projectId"), itemId: query.get("itemId") })),
    route("POST /api/team-board/gorilla/cards/:itemId/todo", ({ params, body }) => board().createTodo(params.itemId, body)),
    route("POST /api/team-board/gorilla/cards/:itemId/validate", ({ params, body }) => bots().validateGorillaIntake(params.itemId, obj(body) as unknown as GorillaCardIntakeCheck)),
    route("GET /api/team-board/gorilla/cards/:id/bot", ({ params, query }) => bots().forItem(params.id, query.get("source") ?? undefined)),
    route("POST /api/team-board/gorilla/cards/:id/bot", ({ params, body }) => bots().intake(params.id, body as PlaneBotIntake)),
    route("POST /api/team-board/gorilla/cards/:id/bot/approve", ({ params, body }) => bots().approve(params.id, body as PlaneBotApproval)),
    route("POST /api/team-board/gorilla/cards/:id/bot/decline", ({ params, body }) => bots().decline(params.id, body as PlaneBotDecision)),
    route("GET /api/team-board/reply-settings", () => board().replySettings),
    route("PUT /api/team-board/reply-settings", ({ body }) => service.teamTasks.saveReplies(body)),
    route("GET /api/team-board/intake-center", () => service.teamTasks.planeAutoIntake.view()),
    route("PUT /api/team-board/intake-center", ({ body }) => service.teamTasks.planeAutoIntake.save(body)),
    route("POST /api/team-board/intake-center/assign", ({ body }) => service.teamTasks.planeAutoIntake.assign(body)),
    route("GET /api/team-board/bots/:id/auto-intake", ({ params }) => service.teamTasks.planeAutoIntake.status(params.id)),
    route("GET /api/team-board/bots/:id/jobs", ({ params, query }) => bots().forBot(params.id, query.get("unfinished") === "1")),
    route("GET /api/team-board/bots/:id/jobs/:jobId", ({ params }) => bots().forBotJob(params.id, params.jobId)),
    route("POST /api/team-board/bots/:id/jobs/:jobId/decision", ({ params, body }) => bots().decideForBot(params.id, params.jobId, body as PlaneBotPlanChoice)),
    route("POST /api/team-board/bots/:id/jobs/:jobId/retry", ({ params }) => bots().retryForBot(params.id, params.jobId)),
    route("POST /api/team-board/bots/:id/jobs/:jobId/replan", ({ params, body }) => bots().replan(params.id, params.jobId, body as PlaneBotReplan)),
    route("POST /api/team-board/bots/:id/jobs/:jobId/feedback", async ({ params, body }) => {
      const input = obj(body);
      const root = await service.teamTasks.planeFeedback.submit(params.id, params.jobId, input.resultId, input.text);
      const job = await bots().forTask(root);
      if (!job) throw new HostError("not_found", "工单已归档，请刷新。");
      return job;
    }),
    route("POST /api/team-board/bots/:id/jobs/:jobId/archive", async ({ params, body }) => {
      const { resultId, scope } = obj(body);
      if (scope === "failed" && resultId === undefined) await bots().archiveFailed(params.id, params.jobId);
      else if (scope === "topic" || scope === undefined) await bots().archiveTopic(params.id, params.jobId, resultId);
      else throw new HostError("bad_request", "无法识别工单归档范围。");
      return { ok: true };
    }),
    route("GET /api/team-board/bot-attention", () => { service.teamTasks.planeFeedback.refresh(); return bots().attention(); }),
    route("GET /api/team-board/local/:id/bot", ({ params }) => bots().forTask(params.id)),
    route("POST /api/team-board/local/:id/bot/retry", ({ params }) => bots().retry(params.id)),
    route("POST /api/team-board/local/:id/bot/check", ({ params, body }) => bots().check(params.id, obj(body).resultId)),
    route("POST /api/team-board/local/:id/bot/report-decision", ({ params, body }) => bots().decideReport(params.id, obj(body) as PlaneReportDecision)),
    route("POST /api/team-board/local/:id/bot/original-review", ({ params, body }) => bots().originalReview(params.id, obj(body) as PlaneOriginalReviewAction)),
    ...(service.modules.unity ? unityRoutes(service) : []),
    route("GET /api/team-board/local/:id/bot/review-files/:resultId", ({ params, query }) => bots().reviewFiles(params.id, params.resultId, query.get("workspace"))),
    route("GET /api/team-board/local/references", () => board().localReferences()),
    route("GET /api/team-board/local/:id/reference", ({ params }) => board().reference(params.id)),
    route("DELETE /api/team-board/local/:id/reference", ({ params }) => board().detach(params.id)),
  ].map((entry) => ({ ...entry, handle: (context) => {
    service.requireTeamTasks();
    return entry.handle(context);
  } }));
}

function unityRoutes(service: ModuleRouteHost<"teamtasks">): Route[] {
  const bots = () => service.teamTasks.planeBots;
  return [
    route("POST /api/team-board/local/:id/bot/unity-review", ({ params, body }) => bots().unityReview(params.id, obj(body) as PlaneUnityReviewInput)),
    route("POST /api/team-board/local/:id/bot/unity-review/:runId/record", async ({ params }) => {
      service.requireTeamTasks();
      await bots().unityReviews.record(params.id, params.runId);
      return bots().forTask(params.id);
    }),
    route("GET /api/team-board/local/:id/bot/unity-review/:runId/:kind", ({ params }) => {
      service.requireTeamTasks();
      if (params.kind !== "image" && params.kind !== "video" && params.kind !== "log" && params.kind !== "capture" && params.kind !== "nunit" && params.kind !== "frame-index" && params.kind !== "observations")
        throw new HostError("not_found", "找不到运行证据。");
      const media = bots().unityReviews.media(params.id, params.runId, params.kind);
      const mime = params.kind === "image" ? media.path.endsWith(".gif") ? "image/gif" : "image/png"
        : params.kind === "video" ? "video/mp4" : "text/plain; charset=utf-8";
      return new FileReply(media.path, mime, { rangeSize: media.size, fresh: true });
    }, { queryToken: true }),
  ];
}
