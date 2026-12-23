import type { HostService } from "../../service.js";
import { route, type Route, obj } from "../../http/route.js";
import { localReviewRoutes } from "./local-routes.js";
import { visualReturn } from "./visual.js";
import { selection } from "./selection.js";

/** The HTTP routes of this feature (see protocol/src/api.ts for each route's request and response). */
export function gitReviewRoutes(service: HostService): Route[] {
  return [
    ...localReviewRoutes(service),
    route("POST /api/workspaces/:id/git/selection", ({ params, body }) => selection(service, params.id!, obj(body))),
    route("GET /api/workspaces/:id/git/rehearsal", ({ params, query }) => service.gitReview.rehearsal(params.id!, query.get("task") ?? "", query.get("worktree"))),
    route("GET /api/sessions/:id/changes", ({ params, query }) => service.gitReview.sessionChanges(params.id!, query.get("scope"), query.get("gitRange"))),
    route("POST /api/workspaces/:id/visual-return", ({ params, body }) => visualReturn(service, params.id!, obj(body))),
    route("POST /api/workspaces/:id/review-comments/send", ({ params, body }) => service.gitReview.send(params.id!, obj(body).sessionId, obj(body).ids)),
  ];
}
