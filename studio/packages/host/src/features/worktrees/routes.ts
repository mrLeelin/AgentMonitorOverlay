import type { HostService } from "../../service.js";
import { route, type Route } from "../../http/route.js";

export function worktreeRoutes(service: HostService): Route[] {
  return [
    route("GET /api/worktrees", ({ query }) => service.worktrees.list(query.get("workspaceId") || undefined)),
    route("GET /api/worktrees/removals", () => service.worktrees.removals()),
    route("POST /api/worktrees/cleanup", () => service.worktrees.runAutoCleanup("manual")),
    route("DELETE /api/worktrees/:id", ({ params, query }) => {
      const force = query.get("force") === "true" ? { head: query.get("head") } : undefined;
      return force && query.get("background") === "true"
        ? service.worktrees.queueRemoval(params.id!, force)
        : service.worktrees.remove(params.id!, force);
    }),
  ];
}
