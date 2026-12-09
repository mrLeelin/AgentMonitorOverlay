import type { HostService } from "../../service.js";
import type { NewTaskInput } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { route, type Route, obj } from "../../http/route.js";

/** The HTTP routes of this feature (see protocol/src/api.ts for each route's request and response). */
export function tasksRoutes(service: HostService): Route[] {
  return [
    route("GET /api/tasks/:id/management", ({ params }) => service.tasks.management(params.id!)),
    route("GET /api/tasks/:id/network-access", ({ params }) => service.tasks.networkAccess(params.id!)),
    route("PATCH /api/tasks/:id/network-access", ({ params, body }) => {
      const { enabled } = obj(body);
      if (typeof enabled !== "boolean") throw new HostError("bad_request", "请选择是否允许联网。");
      return service.tasks.setNetworkAccess(params.id!, enabled);
    }),
    route("POST /api/tasks", ({ body }) => service.tasks.createTask(obj(body) as never)),
    route("POST /api/tasks/execute-with-bot", ({ body }) => {
      const input = obj(body);
      if (typeof input.executorBotId !== "string") throw new HostError("bad_request", "请选择有效的机器人。");
      return service.tasks.createTask(input as NewTaskInput);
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
      const session = await service.tasks.addSession(params.id!, input as never, undefined, waiting.map((task) => task.id));
      service.taskPlans.recordPersonEarlyStart(params.id!, session.id, waiting);
      return session;
    }, { remoteCopy: "forward" }),
    route("POST /api/tasks/:id/archive", ({ params }) => service.orchestration.archiveTaskByUser(params.id!), { remoteCopy: "forward" }),
    route("POST /api/tasks/:id/unarchive", ({ params }) => service.tasks.unarchiveTask(params.id!)),
  ];
}
