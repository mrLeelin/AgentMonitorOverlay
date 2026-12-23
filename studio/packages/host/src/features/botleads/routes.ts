import { route, type Route } from "../../http/route.js";
import type { HostService } from "../../service.js";

export function botLeadsRoutes(host: HostService): Route[] {
  return [
    route("POST /api/tasks/:id/lead-change", ({ params, body }) => host.botLeads.changeLocalLead(params.id, body)),
    route("GET /api/bot-leads/legacy-issues", () => host.botLeads.legacyIssues()),
    route("POST /api/bot-leads/appointments", ({ body }) => host.botLeads.appointFromUi(body)),
    // Bot 开专题提案 (Bot 持卡 step 7): agreeing appoints a lead, so it lives with the appointments.
    route("POST /api/bots/:id/topic-proposals/:proposalId/:action", ({ params }) => host.botLeads.settleTopicProposal(params.id!, params.proposalId!, params.action!)),
    route("GET /api/bot-leads/operations/:id", ({ params }) => host.botLeads.operation(params.id)),
    route("GET /api/tasks/:id/bot-lead", ({ params }) => host.botLeads.taskView(params.id)),
    route("GET /api/tasks/:id/bot-lead/terms/:termId", ({ params }) => host.botLeads.term(params.id, params.termId)),
    route("POST /api/tasks/:id/bot-lead/control", ({ params, body }) => host.botLeads.control(params.id, body)),
    route("POST /api/tasks/:id/bot-lead/legacy-bindings", ({ params, body }) => host.botLeads.bindLegacy(params.id, body)),
    // 换持卡人 on execution cards (Bot 持卡 step 2); lead cards keep the lead handover above.
    route("GET /api/tasks/:id/holder", ({ params }) => host.botLeads.holders.view(params.id)),
    route("POST /api/tasks/:id/holder", ({ params, body }) => host.botLeads.holders.request(params.id, body)),
    route("POST /api/tasks/:id/holder/cancel", ({ params, body }) => host.botLeads.holders.cancel(params.id, body)),
  ];
}
