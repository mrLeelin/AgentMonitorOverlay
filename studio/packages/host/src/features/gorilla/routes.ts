import { obj, route, type Route } from "../../http/route.js";
import type { ModuleRouteHost } from "../../module-ports.js";

export function gorillaRoutes(service: ModuleRouteHost<"gorilla">): Route[] {
  return [
    route("GET /api/team-board/gorilla/status", () => service.gorilla.board.status()),
    route("POST /api/team-board/gorilla/connect", ({ body }) => service.gorilla.board.connect(obj(body).key)),
    route("GET /api/team-board/gorilla/projects", () => service.gorilla.board.projects()),
    route("GET /api/team-board/gorilla/local/:id/reference", ({ params }) => service.gorilla.board.reference(params.id)),
    route("GET /api/gorilla/chat/attention", () => service.gorilla.attention()),
    route("GET /api/gorilla/chat", () => service.gorilla.status()),
    route("POST /api/gorilla/chat/pair", ({ body }) => service.gorilla.pair(obj(body).code)),
    route("PUT /api/gorilla/chat/policy", ({ body }) => service.gorilla.policy(body)),
    route("PUT /api/gorilla/chat/reception", ({ body }) => service.gorilla.reception(obj(body).enabled)),
    route("PUT /api/gorilla/chat/startup", ({ body }) => service.gorilla.startup(obj(body).startup)),
    route("PUT /api/gorilla/chat/binding", ({ body }) => service.gorilla.binding(obj(body).sessionId)),
    route("POST /api/gorilla/chat/decisions", ({ body }) => { const input = obj(body); return service.gorilla.decide(input.eventId, input.approve); }),
  ];
}
