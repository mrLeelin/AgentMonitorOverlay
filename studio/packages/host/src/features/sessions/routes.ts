import type { HostService } from "../../service.js";
import { EncodedJsonReply, route, type Route, str, obj } from "../../http/route.js";
import { boundedText, HostError, sessionOptions } from "../../core/shared.js";
import { publicMessagePurpose } from "../../core/public-message-purpose.js";
import { leadFixedKey } from "../../store/execution-policy.js";

/** The HTTP routes of this feature (see protocol/src/api.ts for each route's request and response). */
export function sessionsRoutes(service: HostService): Route[] {
  return [
    route("GET /api/tasks/:id/session-replies", ({ params }) => service.sessions.latestReplies(params.id!)),
    route("GET /api/tasks/:id/archive-children", ({ params }) => service.sessions.finishedChildren(params.id!)),
    route("POST /api/tasks/:id/archive-children", ({ params, body }) => service.sessions.archiveChildren(params.id!, obj(body))),
    route("POST /api/tasks/:id/restore-children", ({ params, body }) => service.sessions.restoreChildren(params.id!, obj(body))),
    route("PATCH /api/sessions/:id/card-execution", ({ params, body }) => {
      const session = service.requireSession(params.id!);
      service.taskPlans.execution.setCardMode(session, obj(body));
      return service.taskFiles.status(session.id);
    }),
    route("GET /api/sessions/:id/lead-file-status", ({ params }) => service.taskFiles.status(params.id!)),
    route("PATCH /api/sessions/:id/lead-file-status", ({ params, body }) => {
      const session = service.requireSession(params.id!);
      const { fixed } = obj(body);
      if (typeof fixed !== "boolean" || session.archivedAt || session.runtime !== "codex" || !session.taskId || !service.requireTask(session.taskId).lead ||
          session.writer !== "workbench" || session.options.permission !== "read-only" || session.status !== "idle" || session.goal?.status === "active" ||
          service.runtime.hasPendingDispatch?.(session.id)) throw new HostError("conflict", "请先结束本轮工作并切回主控基础权限。");
      service.botLeads.assertSessionOptions(session.id, session.options);
      if (fixed) service.store.setKv(leadFixedKey(session.id), "1");
      else service.store.deleteKv(leadFixedKey(session.id));
      service.publish({ type: "session.upserted", session: service.store.updateSession(session.id, {}) });
      return service.taskFiles.status(session.id);
    }),
    route("GET /api/sessions/:id/goal", ({ params }) => service.sessions.getGoal(params.id!)),
    route("PUT /api/sessions/:id/goal", ({ params, body }) => service.sessions.setGoal(params.id!, body)),
    route("DELETE /api/sessions/:id/goal", ({ params }) => service.sessions.clearGoal(params.id!)),
    route("GET /api/sessions/:id/context-usage", ({ params }) => service.sessions.contextUsage(params.id!)),
    route("PATCH /api/sessions/:id/options", ({ params, body }) => service.sessions.updateSessionOptions(params.id!, body)),
    // 远程副本 (remoteCopy, http/route.ts): renamed on A (RemoteCopies.renameSession, 2026-10-30); its options are A's.
    route("PATCH /api/sessions/:id", ({ params, body }) => service.sessions.renameSession(params.id!, obj(body).title), { remoteCopy: "forward" }),
    route("GET /api/sessions/:id/work-alerts", ({ params }) => service.sessions.workAlerts(params.id!)),
    route("GET /api/sessions/:id/items", ({ params, query }) => {
      if (query.has("edits")) {
        if (query.get("edits") !== "1" || query.has("before") || query.has("tail") || query.has("after")) throw new HostError("bad_request", "请单独使用 edits=1 查询文件改动。");
        return service.sessions.editItems(params.id!, query.get("first") === "1");
      }
      const after = Number(query.get("after") ?? 0) || 0;
      const tail = Number(query.get("tail") ?? 0) || 0;
      if (query.has("before")) {
        const before = Number(query.get("before"));
        if (query.has("after") || !Number.isSafeInteger(before) || before < 1 || !Number.isSafeInteger(tail) || tail < 1 || tail > 1000) {
          throw new HostError("bad_request", "向前翻页需要正整数 before 和 1 至 1000 之间的整数 tail，不能同时指定 after。");
        }
        return service.sessions.itemsBefore(params.id!, before, tail);
      }
      return tail > 0 ? service.sessions.items(params.id!, after, tail, query.get("includePlan") === "1") : new EncodedJsonReply(service.sessions.itemsJson(params.id!, after));
    }),
    route("POST /api/sessions/:id/messages", ({ params, body }) => {
      const b = obj(body);
      const attachments = b.attachments ?? [];
      if (!Array.isArray(attachments) || attachments.some((a) => typeof a !== "string")) throw new HostError("bad_request", "attachments must be a list of ids");
      const annotations = b.annotations ?? [];
      if (!Array.isArray(annotations) || annotations.some((a) => typeof a !== "string")) throw new HostError("bad_request", "annotations must be a list of ids");
      if (b.now !== undefined && typeof b.now !== "boolean") throw new HostError("bad_request", "now must be true or false");
      if (b.afterTurn !== undefined && typeof b.afterTurn !== "boolean" || b.afterTurn === true && b.now === true) throw new HostError("bad_request", "请选择排队或立即发送。");
      const purpose = publicMessagePurpose(b.purpose);
      if (!attachments.length && !annotations.length && typeof b.text === "string" && (!purpose || purpose === "work") &&
          !b.restartClaudeRef && service.bots.rememberAtHome(params.id!, b.text)) return { mode: "memory" as const };
      return service.sessions.sendMessage(params.id!, b.text === undefined && (attachments.length || annotations.length) ? "" : str(b.text, "text"), attachments as string[], annotations as string[], { fromPerson: true, desktopInput: true, now: b.now === true, afterTurn: b.afterTurn === true, ...(purpose ? { purpose } : {}), ...(b.restartClaudeRef !== undefined ? { restartClaudeRef: str(b.restartClaudeRef, "restartClaudeRef") } : {}) });
    }, { remoteCopy: "forward" }),
    // 立即发送 / 重新发送 (2026-11-02): on a copy, done on A, like a message.
    route("POST /api/sessions/:id/items/:itemId/send-now", async ({ params }) => (await service.sessions.sendNow(params.id!, params.itemId!), { ok: true }), { remoteCopy: "forward" }),
    route("PATCH /api/sessions/:id/queue", ({ params, body }) => {
      const { original, order } = obj(body);
      if (!Array.isArray(original) || !Array.isArray(order)) throw new HostError("bad_request", "请提供排队消息的原顺序和新顺序。");
      service.sessions.inbox.reorderQueued(params.id!, original, order);
      return { ok: true };
    }),
    route("PATCH /api/sessions/:id/items/:itemId/queued", ({ params, body }) => { const b = obj(body); service.sessions.inbox.changeQueued(params.id!, params.itemId!, { text: str(b.text, "text"), originalText: str(b.originalText, "originalText") }); return { ok: true }; }),
    route("DELETE /api/sessions/:id/items/:itemId/queued", ({ params, query }) => {
      if (query.get("retain") === "lead-handoff") service.sessions.inbox.retainForLeadHandoff(params.id!, params.itemId!);
      else service.sessions.inbox.changeQueued(params.id!, params.itemId!);
      return { ok: true };
    }),
    route("POST /api/sessions/:id/items/:itemId/resend", ({ params }) => service.sessions.resend(params.id!, params.itemId!), { remoteCopy: "forward" }),
    route("POST /api/sessions/:id/wake", ({ params, body }) => service.sessions.setWakeChoice(params.id!, body)),
    route("POST /api/sessions/:id/interrupt", async ({ params }) => (await service.sessions.interrupt(params.id!), { ok: true }), { remoteCopy: "forward" }),
    route("GET /api/sessions/:id/fork-options", ({ params }) => service.sessions.forkOptions(params.id!)),
    route("POST /api/sessions/:id/fork", ({ params, body }) => {
      const { profileId, turnItemId, newWorktree, branch, title, placement, options } = obj(body);
      if (turnItemId !== undefined && (typeof turnItemId !== "string" || !turnItemId)
        || profileId !== undefined && (typeof profileId !== "string" || !profileId)
        || placement !== undefined && placement !== "sibling" && placement !== "child"
        || (title !== undefined || placement !== undefined || options !== undefined) && turnItemId === undefined
        || newWorktree !== undefined && typeof newWorktree !== "boolean"
        || branch !== undefined && (typeof branch !== "string" || !branch)
        || branch !== undefined && newWorktree !== true
        || newWorktree === true && turnItemId === undefined) {
        throw new HostError("bad_request", "分支设置有误，请重新选择。");
      }
      if (options !== undefined && (!options || typeof options !== "object" || Array.isArray(options) ||
          Object.entries(options).some(([key, value]) => key === "fast" ? typeof value !== "boolean" : !["model", "permission", "effort"].includes(key) || typeof value !== "string" || !value.trim()))) {
        throw new HostError("bad_request", "分支的型号、思考强度、权限或 Fast 设置有误。");
      }
      return service.sessions.fork(params.id!, typeof profileId === "string" ? profileId : undefined, typeof turnItemId === "string" ? {
        turnItemId, ...(placement ? { placement } : {}), ...(title !== undefined ? { title: boundedText(title, "分支标题", 100) } : {}),
        ...(options ? { options: sessionOptions(options) } : {}),
        ...(newWorktree === true ? { newWorktree, ...(typeof branch === "string" ? { branch } : {}) } : {}),
      } : undefined);
    }),
    route("POST /api/sessions/:id/switch-profile", ({ params, body }) => {
      const b = obj(body);
      const profileId = str(b.profileId, "profileId");
      if (b.model !== undefined && typeof b.model !== "string") throw new HostError("bad_request", "model must be a string");
      if (b.note !== undefined && typeof b.note !== "string") throw new HostError("bad_request", "note must be a string");
      return service.sessions.switchProfile(params.id!, {
        profileId,
        ...(b.model ? { model: b.model } : {}),
        ...(b.note?.trim() ? { note: b.note.trim() } : {}),
      });
    }),
    // 归档 / 恢复 one session of a copy (2026-10-30): done on A (RemoteCopies.archive); archiving the task deletes the copy.
    route("POST /api/sessions/:id/archive", ({ params }) => service.sessions.archive(params.id!), { remoteCopy: "forward" }),
    route("POST /api/sessions/:id/unarchive", ({ params }) => service.sessions.unarchive(params.id!), { remoteCopy: "forward" }),
    route("POST /api/sessions/:id/terminal", ({ params, body }) => service.sessions.terminal(params.id!, obj(body).launch === true)),
    route("POST /api/sessions/:id/reclaim", ({ params }) => service.sessions.reclaim(params.id!)),
    route("POST /api/sessions/:id/questions/:itemId/answer", async ({ params, body }) => (await service.sessions.answerQuestion(params.id!, params.itemId!, body), { ok: true }), { remoteCopy: "forward" }),
    route("POST /api/approvals/:approvalId", async ({ params, body }) => {
      const b = obj(body);
      await service.sessions.respondApproval(str(b.sessionId, "sessionId"), params.approvalId!, b.decision as never);
      return { ok: true };
    }),
  ];
}
