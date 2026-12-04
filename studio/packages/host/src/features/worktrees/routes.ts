import type { HostService } from "../../service.js";
import { route, type Route } from "../../http/route.js";

export function worktreeRoutes(service: HostService): Route[] {
  return [
    route("GET /api/worktrees", () => service.worktrees.list()),
    route("DELETE /api/worktrees/:id", ({ params }) => service.worktrees.remove(params.id!)),
  ];
}
