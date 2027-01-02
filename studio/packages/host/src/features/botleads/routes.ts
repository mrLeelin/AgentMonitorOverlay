import { obj, route, type Route } from "../../http/route.js";
import { HostError } from "../../core/shared.js";
import { GroupWork } from "./group-work.js";
import type { HostService } from "../../service.js";

export function botLeadsRoutes(host: HostService): Route[] {
  const groupAction = (id: string) => {
    if (!host.config.featureOn("botGroupWork")) throw new HostError("read_only", "群聊交办已关闭，可在设置的功能开关里恢复。");
    return new GroupWork(host, id);
  };
  return [
    route("GET /api/bot-groups/:id/work", ({ params, query }) => new GroupWork(host, params.id!).board(query.get("picker") === "1" && host.config.featureOn("botGroupWork"))),
    route("POST /api/bot-groups/:id/work/preview", ({ params, body }) => groupAction(params.id!).preview(obj(body))),
    route("POST /api/bot-groups/:id/work/dispatch", ({ params, body }) => groupAction(params.id!).submit(obj(body))),
    route("POST /api/tasks/:id/lead-change", ({ params, body }) => host.botLeads.changeLocalLead(params.id, body)),
    route("GET /api/bot-leads/legacy-issues", () => host.botLeads.legacyIssues()),
    route("POST /api/bot-leads/appointments", ({ body }) => host.botLeads.appointFromUi(body)),
    // Bot 开专题提案 (Bot 持卡 step 7): agreeing appoints a lead, so it lives with the appointments.
    route("POST /api/bots/:id/topic-proposals/:proposalId/:action", ({ params }) => host.botLeads.settleTopicProposal(params.id!, params.proposalId!, params.action!)),
    route("GET /api/bot-leads/operations/:id", ({ params }) => host.botLeads.operation(params.id)),
    route("GET /api/tasks/:id/bot-lead", ({ params }) => host.botLeads.taskView(params.id)),
    route("GET /api/tasks/:id/bot-lead/terms/:termId", ({ params }) => host.botLeads.term(params.id, params.termId)),
    route("POST /api/tasks/:id/bot-lead/control", ({ params, body }) => host.botLeads.control(params.id, body)),
    route("POST /api/tasks/:id/bot-lead/stop-tree", ({ params, body }) => host.botLeads.stopTree(params.id!,body)),
    route("POST /api/tasks/:id/bot-lead/legacy-bindings", ({ params, body }) => host.botLeads.bindLegacy(params.id, body)),
    // 换持卡人 on execution cards (Bot 持卡 step 2); lead cards keep the lead handover above.
    route("GET /api/tasks/:id/holder", ({ params }) => host.botLeads.holders.view(params.id)),
    route("POST /api/tasks/:id/holder", ({ params, body }) => host.botLeads.holders.request(params.id, body)),
    route("POST /api/tasks/:id/holder/cancel", ({ params, body }) => host.botLeads.holders.cancel(params.id, body)),
  ];
}
