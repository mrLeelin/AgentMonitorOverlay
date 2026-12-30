import { obj, route, type Route } from "../../http/route.js";
import type { HostService } from "../../service.js";
import { ResponsibilitySnapshot, respondAtEntry } from "./service.js";
import { followUp } from "./follow-up.js";
import { changed, requestHistory, responsibilitySignals } from "./requests.js";

export function responsibilityRoutes(service: HostService): Route[] {
  return [
    route("GET /api/responsibility/attention", () => responsibilitySignals(service.store)),
    route("GET /api/responsibility/collaboration/:id/decision", ({ params }) => service.releasePlans.decisionAtSource(params.id!)),
    route("GET /api/responsibility/:kind/:id/badge", ({ params }) => {
      const { chains } = new ResponsibilitySnapshot(service).view(params.kind, params.id, true);
      const rows = chains.flatMap(c => c.nodes);
      return { members: rows.map(row => row.id), pending: rows.reduce((n, row) => n + row.pending, 0) + chains.filter(c => c.outcome?.pendingReview || c.outcome?.supplement).length,
        issues: rows.filter(row => row.issue).length };
    }),
    route("GET /api/responsibility/:kind/:id", ({ params }) => new ResponsibilitySnapshot(service).view(params.kind, params.id)),
    route("GET /api/responsibility/:kind/:id/history/:rootId", ({ params }) => {
      const chain = new ResponsibilitySnapshot(service).view(params.kind, params.id).chains.find(c => c.rootId === params.rootId);
      if (!chain) throw changed();
      return requestHistory(service.store, chain.nodes.map(n => n.id));
    }),
    route("POST /api/responsibility/:kind/:id/follow-up", ({ params, body }) => followUp(service, params.kind, params.id, obj(body))),
    route("POST /api/responsibility/:kind/:id/respond", async ({ params, body }) => {
      const data = obj(body);
      if (data.collaborationNoticeId !== undefined) {
        const target = typeof data.collaborationNoticeId === "string" && service.releasePlans.decisionAtSource(data.collaborationNoticeId);
        if (!target || target.kind !== params.kind || target.id !== params.id || target.taskId !== data.taskId ||
            target.revision !== data.revision || obj(data.response).kind !== "decision") throw changed();
      }
      await respondAtEntry(service, params.kind, params.id, data.taskId, data.revision, obj(data.response));
      return { ok: true };
    }),
    route("POST /api/responsibility/:id/transfer", ({ params, body }) => service.transaction(() => {
      const data = obj(body);
      new ResponsibilitySnapshot(service).transfer(params.id, data.revision, obj(data.target), data.reason);
      return { ok: true as const };
    })),
  ];
}
