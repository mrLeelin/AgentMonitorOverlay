import { obj, route, type Route } from "../../http/route.js";
import type { HostService } from "../../service.js";
import { personalChatContact } from "../../store/responsibility.js";
import { ResponsibilitySnapshot, respondAtEntry } from "./service.js";
import { followUp } from "./follow-up.js";
import { changed, requestHistory, responsibilitySignals } from "./requests.js";

export function responsibilityRoutes(service: HostService): Route[] {
  return [
    route("GET /api/responsibility/attention", () => responsibilitySignals(service.store)),
    route("GET /api/responsibility/bot/:id/inbox/:sessionId", ({ params }) => {
      // A contact routes private requests to one chat. Never copy a question into a group or another temporary conversation.
      const session = service.store.getSession(params.sessionId!);
      if (!session || session.archivedAt || session.holderRetired || session.writer !== "workbench" ||
          personalChatContact(service.store, session.id)?.id !== params.id || !service.bots.localPeerTask(session.taskId))
        return { work: [], records: [], issues: [] };
      const chains = new ResponsibilitySnapshot(service).view("bot", params.id).chains.filter(c =>
        c.contact.kind === "bot" && c.contact.id === params.id && c.contact.sessionId === session.id && !c.contact.unavailable);
      const nodes = new Map(chains.flatMap(c => c.nodes.map(n => [n.id, n] as const)));
      const work = chains.flatMap(c => c.actions.flatMap(action => {
        const request = action.request;
        const source = request.kind === "decision" ? request.decision.sessionId : request.item.sessionId;
        if (source === session.id) return [];
        return [{ root: c.nodes[0]!, node: nodes.get(action.taskId)!, action }];
      }));
      const records = nodes.size ? requestHistory(service.store, [...nodes.keys()]).flatMap(row => {
        const node = nodes.get(row.taskId);
        return node && row.sessionId !== session.id ? [{ ...row, title: node.title, statusNow: node.status }] : [];
      }) : [];
      const issues = chains.flatMap(c => c.nodes.filter(n => n.issue && !n.pending && !(n.id === c.rootId && c.outcome)).map(node => ({ rootId: c.rootId, node })));
      return { work, records, issues };
    }),
    route("GET /api/responsibility/collaboration/:id/decision", ({ params }) => service.releasePlans.decisionAtSource(params.id!)),
    route("GET /api/responsibility/:kind/:id/badge", ({ params }) => new ResponsibilitySnapshot(service).badge(params.kind, params.id)),
    route("GET /api/responsibility/:kind/:id/deliveries", ({ params }) => new ResponsibilitySnapshot(service).deliveries(params.kind, params.id)),
    route("GET /api/responsibility/:kind/:id", ({ params, query }) => {
      const view = new ResponsibilitySnapshot(service).view(params.kind, params.id);
      if (query.get("interactions") === "1") view.interactions = service.bots.responsibilityInteractions(params.kind, params.id,
        query.get("sessionId"), new Set(view.chains.map(chain => chain.rootId)));
      return view;
    }),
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
