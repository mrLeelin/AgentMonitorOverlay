import { route, type Route, obj } from "../../http/route.js";
import type { LocalGitReview } from "./local.js";
import { visualBoard, type BoardHost } from "./visual.js";

/** All operations here work without a session, task or orchestrator. */
export function localReviewRoutes(service: BoardHost & { gitReview: LocalGitReview }): Route[] {
  return [
    route("POST /api/workspaces/:id/visual-review", ({ params, body }) => visualBoard(service, params.id!, obj(body))),
    route("GET /api/workspaces/:id/git/status", ({ params, query }) => service.gitReview.status(params.id!, query.get("worktree"))),
    route("GET /api/workspaces/:id/git/branches", ({ params, query }) => service.gitReview.branches(params.id!, query.get("worktree"))),
    route("GET /api/workspaces/:id/git/changes", ({ params, query }) =>
      service.gitReview.changes(params.id!, query.get("range"), query.get("base"), query.get("label"), query.get("worktree"), query.get("baseRef"), query.get("baseMode")),
    ),
    route("GET /api/workspaces/:id/git/diff", ({ params, query }) =>
      service.gitReview.diff(
        params.id!,
        query.get("range"),
        query.get("path"),
        query.get("oldPath"),
        { base: query.get("base"), untracked: query.get("untracked"), expectedRoot: query.get("expectedRoot") },
        query.get("worktree"),
      ),
    ),
    route("GET /api/workspaces/:id/git/log", ({ params, query }) => service.gitReview.log(params.id!, query.get("limit"), query.get("worktree"))),
    route("GET /api/workspaces/:id/git/commit", ({ params, query }) => service.gitReview.commit(params.id!, query.get("sha"), query.get("base"), query.get("worktree"))),
    route("POST /api/review/open", ({ body }) => service.gitReview.openReview(obj(body) as never)),
    route("GET /api/workspaces/:id/git/commit-diff", ({ params, query }) =>
      service.gitReview.commitDiff(params.id!, query.get("sha"), query.get("base"), query.get("path"), query.get("oldPath"), query.get("worktree")),
    ),
    route("GET /api/workspaces/:id/review-comments", ({ params, query }) => service.gitReview.comments(params.id!, query.get("worktree"))),
    route("POST /api/workspaces/:id/review-comments/copy", ({ params, query, body }) => service.gitReview.copy(params.id!, obj(body).ids, query.get("worktree"))),
    route("POST /api/workspaces/:id/review-comments", ({ params, query, body }) => service.gitReview.addComment(params.id!, obj(body) as never, query.get("worktree"))),
    route("PATCH /api/review-comments/:id", ({ params, body }) => service.gitReview.updateComment(params.id!, obj(body).note)),
    route("DELETE /api/review-comments/:id", ({ params }) => (service.gitReview.deleteComment(params.id!), { ok: true })),
  ];
}
