import { assignmentOf } from "../../store/task-dispatch-route.js";
import type { HostService } from "../../service.js";
import type { SubmissionInput } from "./service.js";
import { HostError } from "../../core/shared.js";
import { route, obj, type Route } from "../../http/route.js";

export function orchestrationRoutes(service: HostService): Route[] {
  const bots = service.hasTeamPlatform ? service.teamTasks.planeBots : undefined;
  const own = (taskId: string, input: Record<string, unknown>) => {
    const sessionId = String(input.sessionId ?? "");
    if (service.store.getSession(sessionId)?.taskId !== taskId) throw new HostError("bad_request", "会话不属于这个任务。");
    return sessionId;
  };
  return [
    route("GET /api/task-recovery", () => service.orchestration.recovery.snapshot()),
    route("POST /api/task-recovery", ({ body }) => service.orchestration.recovery.act(obj(body))),
    route("PATCH /api/tasks/:id/workflow/delivery-mode", ({ params, body }) => service.orchestration.setDeliveryMode(params.id!, obj(body).mode)),
    route("POST /api/tasks/:id/workflow/manual-complete", ({ params, body }) => service.orchestration.completeManually(params.id!, obj(body).resultId)),
    route("PATCH /api/tasks/:id/workflow/commissioned-review", ({ params, body }) => {
      const input = obj(body);
      return service.orchestration.setCommissionedReview(params.id!, input.enabled, input.pendingResultId);
    }),
    route("GET /api/tasks/:id/workflow", async ({ params }) => {
      const workflow = service.orchestration.workflow(params.id!);
      const staleResultIds = service.sharedContext.staleDeliveries(workflow.results);
      const results = await Promise.all(workflow.results.map(async (result) => {
        const report = result.planeBotVerification;
        if (!report?.documentId) return result;
        const checks = await bots?.verifiedUnityChecks(result.taskId, result.id, report.documentId);
        return checks ? { ...result, planeBotVerification: { ...report, acceptanceChecks: checks } } : result;
      }));
      const assignments: Record<string, string> = {};
      for (const id of new Set(results.map(result => result.taskId))) {
        const original = assignmentOf(service.store, id);
        if (original) assignments[id] = original;
      }
      return { ...workflow, assignments, results, staleResultIds, rootReviewGate: service.orchestration.rootReviewGate(params.id!) };
    }),
    route("GET /api/tasks/:id/workflow/summary", ({ params, query }) => service.orchestration.workflowSummaryPage(params.id!, { parentTaskId: query.get("parentTaskId") ?? undefined, cursor: query.get("cursor") ?? undefined, limit: optionalInteger(query, "limit") }, {
      waitingFor: (id) => service.taskPlans.waitingFor(id).map((task) => task.id),
      waitingForWorktree: (id) => service.taskPlans.worktreeIntegrations(id).waiting,
    })),
    route("GET /api/tasks/:id/workflow/results/:resultId", async ({ params, query }) => {
      const offset = optionalInteger(query, "offset") ?? 0;
      const page = service.orchestration.readResult(params.id!, params.resultId!, offset);
      const report = page.result.planeBotVerification;
      if (offset || !page.latest || !report?.documentId) return page;
      const checks = await bots?.verifiedUnityChecks(page.result.taskId, page.result.id, report.documentId);
      return checks ? { ...page, verifiedAcceptanceChecks: checks } : page;
    }),
    route("POST /api/tasks/:id/workflow/user-review", ({ params, body }) => {
      const input = obj(body);
      if (typeof input.accept !== "boolean") throw new HostError("bad_request", "accept 必须是布尔值。");
      if (input.contextExplanation !== undefined && typeof input.contextExplanation !== "string") throw new HostError("bad_request", "contextExplanation 必须是文字。");
      return service.orchestration.reviewByUser(params.id!, String(input.resultId ?? ""), input.accept, input.review, input.contextExplanation as string | undefined, undefined, input.continuationIds);
    }),
    route("POST /api/tasks/:id/workflow/retry-notice", async ({ params, body }) => { await service.orchestration.retry(params.id!, String(obj(body).noticeId ?? "")); return { ok: true }; }),
    route("POST /api/tasks/:id/workflow/submit", ({ params, body }) => { const input = obj(body); return service.orchestration.submit(own(params.id!, input), input.summary, input.verification, input as SubmissionInput); }),
    route("POST /api/tasks/:id/workflow/review", ({ params, body }) => { const input = obj(body); if (typeof input.accept !== "boolean") throw new HostError("bad_request", "accept 必须是布尔值。"); if (input.contextExplanation !== undefined && typeof input.contextExplanation !== "string") throw new HostError("bad_request", "contextExplanation 必须是文字。"); return service.orchestration.review(own(params.id!, input), String(input.resultId ?? ""), input.accept, input.review, input.contextExplanation as string | undefined); }),
  ];
}

function optionalInteger(query: URLSearchParams, key: string): number | undefined {
  const value = query.get(key);
  if (value === null) return undefined;
  if (!/^(?:0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value))) throw new HostError("bad_request", `${key} 必须是非负整数。`);
  return Number(value);
}
