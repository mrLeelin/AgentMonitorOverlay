import { obj, route, type Route } from "../../http/route.js";
import type { ModuleRouteHost } from "../../module-ports.js";

export function gorillaRoutes({ gorilla }: ModuleRouteHost<"gorilla">): Route[] {
  return [
    route("GET /api/team-board/gorilla/status", () => gorilla.board.status()),
    route("POST /api/team-board/gorilla/connect", ({ body }) => gorilla.board.connect(obj(body).key)),
    route("GET /api/team-board/gorilla/projects", () => gorilla.board.projects()),
    route("GET /api/team-board/gorilla/local/:id/reference", ({ params }) => gorilla.board.reference(params.id)),
    route("GET /api/gorilla/chat/attention", () => gorilla.attention()),
    route("GET /api/gorilla/chat", () => gorilla.status()),
    route("POST /api/gorilla/chat/pair", ({ body }) => gorilla.pair(obj(body).code)),
    route("PUT /api/gorilla/chat/policy", ({ body }) => gorilla.policy(body)),
    route("PUT /api/gorilla/chat/reception", ({ body }) => gorilla.reception(obj(body).enabled)),
    route("PUT /api/gorilla/chat/startup", ({ body }) => gorilla.startup(obj(body).startup)),
    route("PUT /api/gorilla/chat/binding", ({ body }) => gorilla.binding(obj(body).sessionId)),
    route("POST /api/gorilla/chat/decisions", ({ body }) => { const input = obj(body); return gorilla.decide(input.eventId, input.approve); }),
  ];
}
