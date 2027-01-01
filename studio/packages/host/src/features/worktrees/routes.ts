import type { HostService } from "../../service.js";
import { obj, route, type Route } from "../../http/route.js";

export function worktreeRoutes(service: HostService): Route[] {
  return [
    route("GET /api/topics/:id/worktrees", ({ params, query }) => service.worktrees.forTopic(params.id!, query.get("detail"))),
    route("GET /api/worktrees", ({ query }) => service.worktrees.list(query.get("workspaceId") || undefined, query.get("measure") === "true")),
    route("GET /api/worktrees/sizes", () => service.worktrees.sizes.read()),
    route("GET /api/worktrees/removals", () => service.worktrees.removals()),
    route("POST /api/worktrees/cleanup", () => service.worktrees.runAutoCleanup("manual")),
    route("POST /api/worktrees/:id/sparse-preview", ({ params, body }) => service.worktrees.previewSparse(params.id, obj(body))),
    route("POST /api/worktrees/:id/sparse-expand", ({ params, body }) => service.worktrees.expandSparse(params.id, obj(body))),
    route("POST /api/worktrees/:id/sparse-search", ({ params, body }) => service.worktrees.searchSparse(params.id, obj(body))),
    route("DELETE /api/worktrees/:id", ({ params, query }) => {
      const force = query.get("force") === "true" ? { head: query.get("head") } : undefined;
      return force && query.get("background") === "true"
        ? service.worktrees.queueRemoval(params.id!, force)
        : service.worktrees.remove(params.id!, force);
    }),
  ];
}
