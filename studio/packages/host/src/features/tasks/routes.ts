import type { HostService } from "../../service.js";
import type { NewTaskInput } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { route, type Route, obj, str } from "../../http/route.js";

/** The HTTP routes of this feature (see protocol/src/api.ts for each route's request and response). */
export function tasksRoutes(service: HostService): Route[] {
  return [
    route("GET /api/resource-queues", () => service.tasks.resourceQueues.flatMap(queue => queue.entries())),
    route("POST /api/resource-queues/:provider/cancel", ({ params, body }) => {
      const queue = service.tasks.resourceQueues.find(q => q.provider === params.provider);
      if (!queue) throw new HostError("bad_request", "找不到对应的资源队列。");
      service.tasks.onPendingWorkSettled(queue.cancelFailure(str(obj(body).failureId, "排队记录")));
      return { ok: true as const };
    }),
    route("POST /api/resource-queues/:provider/retry", ({ params, body }) => {
      const queue = service.tasks.resourceQueues.find(q => q.provider === params.provider);
      if (!queue) throw new HostError("bad_request", "找不到对应的资源队列。");
      queue.retry(str(obj(body).failureId, "排队记录"));
      return { ok: true as const };
    }),
    route("POST /api/sessions/:id/lead-operations/:itemId", ({ params, body }) => service.taskFiles.operation(params.id!, params.itemId!, body)),
    route("POST /api/sessions/:id/lead-patches/:itemId", ({ params, body }) => service.taskFiles.decide(params.id!, params.itemId!, body)),
    route("GET /api/tasks/:id/management", ({ params }) => service.tasks.management(params.id!)),
    route("GET /api/tasks/:id/execution-setting", ({ params }) => service.tasks.executionSetting(params.id!)),
    route("PUT /api/tasks/:id/execution-setting", async ({ params, body }) => {
      const { view, tightenedTaskIds } = service.tasks.updateExecutionSetting(params.id!, obj(body) as never);
      if (tightenedTaskIds.length) {
        service.taskPlans.execution.recheckPending();
        await service.sessions.enforceTightening(tightenedTaskIds);
      }
      return service.tasks.executionSetting(params.id!) ?? view;
    }),
    route("GET /api/tasks/:id/network-access", ({ params }) => service.tasks.networkAccess(params.id!)),
    route("PATCH /api/tasks/:id/network-access", ({ params, body }) => {
      const { enabled } = obj(body);
      if (typeof enabled !== "boolean") throw new HostError("bad_request", "请选择是否允许联网。");
      return service.tasks.setNetworkAccess(params.id!, enabled);
    }),
    route("POST /api/tasks", ({ body }) => service.tasks.createTask(obj(body) as never, undefined, undefined, true)),
    route("POST /api/tasks/from-note", ({ body }) => service.tasks.fileNote(obj(body))),
    // A distinct route prevents an older Host from silently dropping the references.
    route("POST /api/tasks/with-capabilities", ({ body }) => {
      const input = obj(body);
      if (!Array.isArray(input.capabilityBotIds) || !input.capabilityBotIds.length) throw new HostError("bad_request", "请选择要引用的机器人能力。");
      return service.tasks.createTask(input as NewTaskInput, undefined, undefined, true);
    }),
    route("PATCH /api/tasks/:id/capabilities", ({ params, body }) => service.tasks.changeCapability(params.id!, obj(body))),
    route("POST /api/tasks/execute-with-bot", ({ body }) => {
      const input = obj(body);
      if (typeof input.executorBotId !== "string") throw new HostError("bad_request", "请选择有效的机器人。");
      return service.tasks.createTask(input as NewTaskInput, undefined, undefined, true);
    }),
    route("GET /api/claude/outside-sessions", () => service.tasks.outsideSessions()),
    route("GET /api/claude/outside-sessions/:id/preview", ({ params }) => service.tasks.outsidePreview(params.id!)),
    // 远程副本 (remoteCopy, http/route.ts): a copy is renamed on A (2026-10-30; TasksFeature.updateTask refuses its other
    // changes), gets new sessions there, and archiving it deletes the copy.
    route("PATCH /api/tasks/:id", ({ params, body }) => service.tasks.patchTask(params.id!, obj(body) as never), { remoteCopy: "forward" }),
    // The person starting a task whose prerequisites are not finished confirms it first (2026-11-17, plans/done/task-dependencies.md).
    route("GET /api/prerequisites", () => service.taskPlans.waitingMap()),
    route("GET /api/tasks/:id/prerequisites", ({ params }) => service.taskPlans.waitingFor(params.id!)),
    route("POST /api/tasks/:id/sessions", async ({ params, body }) => {
      const input = obj(body);
      const waiting = service.taskPlans.checkPersonStart(params.id!, input.confirmed === true);
      const todo = input.todoStart;
      const record = (sessionId: string) => service.taskPlans.recordPersonEarlyStart(params.id!, sessionId, waiting);
      // The Bot inbox validates prerequisites on delivery, so record this confirmation before it runs.
      const mention = todo && typeof todo === "object" && "bodyLength" in todo && "recipients" in todo
        ? service.bots.prepareTodoMention(todo.recipients, input.text, record) : undefined;
      const session = await service.tasks.addSession(params.id!, input as never, undefined, waiting.map((task) => task.id), true, mention);
      if (!mention) record(session.id);
      return session;
    }, { remoteCopy: "forward" }),
    route("POST /api/tasks/:id/archive", ({ params }) => service.orchestration.archiveTaskByUser(params.id!), { remoteCopy: "forward" }),
    route("POST /api/tasks/:id/unarchive", ({ params }) => service.tasks.unarchiveTask(params.id!)),
  ];
}
