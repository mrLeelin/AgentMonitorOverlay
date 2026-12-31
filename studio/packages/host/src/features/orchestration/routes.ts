import type { HostService } from "../../service.js";
import type { SubmissionInput } from "./service.js";
import { HostError } from "../../core/shared.js";
import { knownImageInput } from "../../runtime/deepseek/vision.js";
import { route, obj, type Route } from "../../http/route.js";
import { originalDeliveryReply } from "./delivery-body.js";

export function orchestrationRoutes(service: HostService): Route[] {
  const own = (taskId: string, input: Record<string, unknown>) => {
    const sessionId = String(input.sessionId ?? "");
    if (service.store.getSession(sessionId)?.taskId !== taskId) throw new HostError("bad_request", "会话不属于这个任务。");
    return sessionId;
  };
  return [
    route("GET /api/task-recovery", () => service.orchestration.recovery.snapshot()),
    route("POST /api/task-recovery", ({ body }) => service.orchestration.recovery.act(obj(body))),
    route("PATCH /api/tasks/:id/workflow/delivery-mode", ({ params, body }) => service.orchestration.setDeliveryMode(params.id!, obj(body).mode, obj(body).pendingResultId)),
    route("POST /api/tasks/:id/workflow/manual-complete", ({ params, body }) => service.orchestration.completeManuallyAsync(params.id!, obj(body).resultId)),
    route("POST /api/tasks/:id/workflow/confirm-delivered", ({ params, body }) => {
      const input = obj(body);
      if (input.contextExplanation !== undefined && typeof input.contextExplanation !== "string") throw new HostError("bad_request", "contextExplanation 必须是文字。");
      return service.orchestration.confirmDelivered(params.id!, String(input.resultId ?? ""), input.review, input.dependentIds, input.continuationIds, input.contextExplanation as string | undefined);
    }),
    route("PATCH /api/tasks/:id/workflow/commissioned-review", ({ params, body }) => {
      const input = obj(body);
      return service.orchestration.setCommissionedReview(params.id!, input.enabled, input.pendingResultId);
    }),
    route("GET /api/tasks/:id/workflow", async ({ params, query }) => {
      const workflow = service.orchestration.workflow(params.id!, query.get("view") === "current" ? "current" : "local");
      const staleResultIds = service.sharedContext.staleDeliveries(workflow.results);
      const results = await Promise.all(workflow.results.map(async (result) => {
        const report = result.planeBotVerification;
        if (!report?.documentId) return result;
        const checks = await service.orchestration.verifiedChecks?.(result.taskId, result.id, report.documentId);
        return checks ? { ...result, planeBotVerification: { ...report, acceptanceChecks: checks } } : result;
      }));
      if (query.get("view") === "delivery") {
        const task = service.requireTask(params.id!);
        const replies: Record<string, string> = {};
        for (const result of results) {
          if (result.taskId !== task.id || task.remote || task.managerTaskId || result.submissionBasis?.workspaceId !== task.workspaceId) continue;
          const text = originalDeliveryReply(service.store, result);
          if (text) replies[result.id] = text;
        }
        if (Object.keys(replies).length) workflow.submissionReplies = replies;
      }
      return { ...workflow, results, staleResultIds, rootReviewGate: service.orchestration.rootReviewGate(params.id!) };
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
      const checks = await service.orchestration.verifiedChecks?.(page.result.taskId, page.result.id, report.documentId);
      return checks ? { ...page, verifiedAcceptanceChecks: checks } : page;
    }),
    route("GET /api/tasks/:id/workflow/return-target/:resultId", ({ params }) => service.orchestration.returnTarget(params.id!, params.resultId!)),
    route("POST /api/tasks/:id/workflow/user-review", ({ params, body }) => {
      const input = obj(body);
      if (typeof input.accept !== "boolean") throw new HostError("bad_request", "accept 必须是布尔值。");
      if (input.contextExplanation !== undefined && typeof input.contextExplanation !== "string") throw new HostError("bad_request", "contextExplanation 必须是文字。");
      const taskId = params.id!, resultId = String(input.resultId ?? "");
      const check = input.accept && input.dependentIds !== undefined ? () => service.orchestration.assertDependentPreview(taskId, input.dependentIds) : undefined;
      let images;
      if (input.returnRevision !== undefined || input.attachments !== undefined) {
        const target = service.orchestration.returnTarget(taskId, resultId);
        if (input.accept || target.team || target.revision !== input.returnRevision)
          throw new HostError("conflict", "接收人、执行目录或交付已变化，请重新查看退回去向。");
        const ids = input.attachments ?? [];
        if (!Array.isArray(ids) || ids.length > 10 || new Set(ids).size !== ids.length ||
            ids.some(id => typeof id !== "string" || !service.bots.imageAvailable(id)))
          throw new HostError("bad_request", "请核对退回图片，最多 10 张。");
        if (ids.length) {
          const profile = service.requireProfile(target.model.profileId);
          if (knownImageInput(target.model.options.model || profile.model || "") === false) throw new HostError("bad_request", "当前执行模型无法接收图片。");
          images = { workspaceId: service.requireTask(taskId).workspaceId, ids };
        }
      }
      if (input.botDecision !== undefined) {
        if ((input.botDecision !== "adopt" && input.botDecision !== "discard") || input.accept !== (input.botDecision === "adopt") ||
            input.returnRevision !== undefined || input.attachments !== undefined) throw new HostError("bad_request", "请明确选择采用或放弃本次交付。");
        return service.orchestration.decideBotDelivery(taskId, resultId, input.botDecision, input.review, input.contextExplanation as string | undefined, input.continuationIds, input.dependentIds);
      }
      return service.orchestration.reviewByUserAsync(taskId, resultId, input.accept, input.review, input.contextExplanation as string | undefined, images, input.continuationIds, check);
    }),
    route("POST /api/tasks/:id/workflow/retry-notice", async ({ params, body }) => { await service.orchestration.retry(params.id!, String(obj(body).noticeId ?? "")); return { ok: true }; }),
    route("POST /api/tasks/:id/workflow/submit", ({ params, body }) => {
      const input = obj(body);
      return service.orchestration.submitAsync(own(params.id!, input), input.summary, input.verification, input as SubmissionInput,
        (task, session) => service.taskPlans.worktrees.prepareDelivery(task, session), "manual");
    }),
    route("POST /api/tasks/:id/workflow/review", ({ params, body }) => { const input = obj(body); if (typeof input.accept !== "boolean") throw new HostError("bad_request", "accept 必须是布尔值。"); if (input.contextExplanation !== undefined && typeof input.contextExplanation !== "string") throw new HostError("bad_request", "contextExplanation 必须是文字。"); return service.orchestration.reviewAsync(own(params.id!, input), String(input.resultId ?? ""), input.accept, input.review, input.contextExplanation as string | undefined); }),
  ];
}

function optionalInteger(query: URLSearchParams, key: string): number | undefined {
  const value = query.get(key);
  if (value === null) return undefined;
  if (!/^(?:0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value))) throw new HostError("bad_request", `${key} 必须是非负整数。`);
  return Number(value);
}
