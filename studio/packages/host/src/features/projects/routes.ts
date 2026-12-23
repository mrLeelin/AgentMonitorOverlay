import type { HostService } from "../../service.js";
import { route, type Route, str, obj } from "../../http/route.js";

export function workspaceRegistrationRoute(register: HostService["projects"]["addWorkspace"]): Route {
  return route("POST /api/workspaces", ({ body }) => {
    const b = obj(body);
    return register({ path: str(b.path, "path"), ...(typeof b.name === "string" ? { name: b.name } : {}) });
  });
}

/** The HTTP routes of this feature (see protocol/src/api.ts for each route's request and response). */
export function projectsRoutes(service: HostService): Route[] {
  return [
    workspaceRegistrationRoute(input => service.projects.addWorkspace(input)),
    route("DELETE /api/workspaces/:id", ({ params }) => (service.projects.removeWorkspace(params.id!), { ok: true })),
    route("GET /api/workspaces/:id/git-options", ({ params }) => service.projects.gitOptions(params.id!)),
    route("PATCH /api/workspaces/:id", ({ params, body }) => service.projects.updateWorkspace(params.id!, obj(body))),
    route("POST /api/workspaces/:id/archive", ({ params }) => service.projects.archiveWorkspace(params.id!)),
    route("POST /api/workspaces/:id/unarchive", ({ params }) => service.projects.unarchiveWorkspace(params.id!)),
  ];
}
