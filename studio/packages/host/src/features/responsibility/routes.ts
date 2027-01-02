import { obj, route, type Route } from "../../http/route.js";
import type { HostService } from "../../service.js";
import { personalChatContact } from "../../store/responsibility.js";
import { ResponsibilitySnapshot, respondAtEntry } from "./service.js";
import { followUp } from "./follow-up.js";
import { GroupWork } from "../botleads/group-work.js";
import { botsEnabled } from "../botdata/data.js";
import { focusRequests, changed, requestHistory, responsibilitySignals } from "./requests.js";

export function responsibilityRoutes(service: HostService): Route[] {
  return [
    route("GET /api/responsibility/focus", ({ query }) => {
      const requests = focusRequests(service.store);
      if (query.get("counts") === "1") return { requests, contacts: [], operations: [], conversations: [] };
      return {
        requests, contacts: new ResponsibilitySnapshot(service).focusContacts(requests),
        operations: service.releasePlans.focusOperations(),
        conversations: botsEnabled(service.store) ? service.bots.focusConversations() : [],
      };
    }),
    route("GET /api/responsibility/group-prompts", () => botsEnabled(service.store) && service.config.featureOn("botGroupWork")
      ? service.bots.groups().flatMap(g => new GroupWork(service, g.id).focusPrompt()) : []),
    route("GET /api/responsibility/attention", () => responsibilitySignals(service.store)),
    route("GET /api/responsibility/delivered", () => new ResponsibilitySnapshot(service).deliveredChats()),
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
      const owners = new Map(chains.flatMap(chain => chain.nodes.map(node => [node.id, chain] as const)));
      const records = nodes.size ? requestHistory(service.store, [...nodes.keys()]).flatMap(row => {
        const node = nodes.get(row.taskId);
        const chain = owners.get(row.taskId);
        if (!node || !chain || row.sessionId === session.id) return [];
        // Only echo predefined choices at the original personal contact. Never mirror free text or secrets.
        const item = row.kind === "question" && chain.origin.kind === "bot" && chain.origin.id === params.id &&
          chain.origin.sessionId === session.id ? service.store.getItem(row.id) : undefined;
        const answers = item?.type === "question" && item.state === "answered" ? item.answers ?? [] : [];
        const skipped = answers.length > 0 && answers.every(a => a.skipped);
        const answer = item?.type === "question" ? answers.flatMap(a => {
          const q = item.questions?.find(q => q.id === a.id);
          return q && !q.secret ? a.selected.filter(label => q.options.some(o => o.label === label)) : [];
        }).join("、").slice(0, 120) : "";
        return [{ ...row, rootId: chain.rootId, title: node.title, statusNow: node.status,
          ...(skipped ? { status: "已跳过" } : answer ? { answer } : {}) }];
      }) : [];
      const issues = chains.flatMap(c => c.nodes.filter(n => {
        if (!n.issue || n.pending || n.id === c.rootId && c.outcome) return false;
        // A manager's revision instructions belong on the worker card, not in the person's alert feed.
        const latest = n.parentId && service.tasks.latestDelivery(n.id);
        return !latest || latest.state!=="returned" || latest.reopened || latest.withdrawn || n.issue!==latest.review?.slice(0,280);
      }).map(node => ({ rootId: c.rootId, node })));
      return { work, records, issues };
    }),
    route("GET /api/responsibility/collaboration/:id/decision", ({ params }) => service.releasePlans.decisionAtSource(params.id!)),
    route("GET /api/responsibility/:kind/:id/badge", ({ params }) => new ResponsibilitySnapshot(service).badge(params.kind, params.id)),
    route("GET /api/responsibility/:kind/:id/deliveries", ({ params }) => new ResponsibilitySnapshot(service).deliveries(params.kind, params.id)),
    route("GET /api/responsibility/:kind/:id/deliveries/:resultId/images", ({ params }) =>
      new ResponsibilitySnapshot(service).deliveryImages(params.kind, params.id, params.resultId)),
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
