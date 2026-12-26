import type { HostService } from "../../service.js";
import { route, type Route } from "../../http/route.js";

/** The HTTP routes of this feature (see protocol/src/api.ts for each route's request and response). */
export function statsRoutes(service: HostService): Route[] {
  return [
    route("GET /api/stats/tokens", ({ query }) => service.stats.tokens(query.has("from") || query.has("to")
      ? { from: query.get("from") ?? "", to: query.get("to") ?? "" } : undefined)),
    route("GET /api/stats/deliveries", ({ query }) => service.stats.deliveries(query.get("role") ?? "all", () => ({
      bots: service.bots.list().map(({ id, name, avatar }) => ({ id, name, avatar, rows: service.bots.stats.rows(id) })),
      routes: service.config.routingConfig().behaviors,
    }))),
  ];
}
