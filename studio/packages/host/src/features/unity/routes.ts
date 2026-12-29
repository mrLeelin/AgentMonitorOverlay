import { HostError } from "../../core/shared.js";
import { FileReply, route, type Route } from "../../http/route.js";
import type { ModuleRouteHost } from "../../module-ports.js";
import { unityControlSchema, unitySettings } from "./acceptance-settings.js";
import { getUnityStorage } from "./plugin-storage.js";
import { unityVolumes } from "./refs-storage.js";

export function unityRoutes(service: ModuleRouteHost<"unity">): Route[] {
  const reviews = () => {
    if (!service.unity) throw new HostError("not_found", "未安装 Unity 验收。");
    return service.unity.reviews;
  };
  const state = () => {
    const view = reviews().consoleState();
    for (const row of service.editorSlots.consoleRuns()) {
      if (row.state === "ready" || row.state === "failed") view.history.push(row);
      else view.queue.push(row);
    }
    view.history.sort((a, b) => (b.finishedAt ?? b.startedAt ?? 0) - (a.finishedAt ?? a.startedAt ?? 0));
    return view;
  };
  return [
    route("GET /api/unity/summary", () => reviews().summary()),
    route("GET /api/unity/console", state),
    route("GET /api/unity/tasks/:taskId/runs", ({ params }) => reviews().consoleState(params.taskId).history),
    route("GET /api/unity/tasks/:taskId/runs/:runId", ({ params }) => reviews().details(params.taskId, params.runId)),
    route("GET /api/unity/tasks/:taskId/runs/:runId/:kind", ({ params }) => {
      const file = reviews().detailFile(params.taskId, params.runId, params.kind);
      return new FileReply(file.path, file.mime, { rangeSize: file.size, fresh: true });
    }, { queryToken: true }),
    route("GET /api/unity/storage", async ({ query }) => {
      const storage = await getUnityStorage(service.store, query.get("refresh") === "1");
      if (query.get("drives") === "1") {
        const current = unitySettings(service.store).refs;
        const scan = current ? await unityVolumes() : { volumes: [] };
        storage.refs = { ...scan, volumes: scan.volumes.filter(v => v.id === current?.id) };
      }
      return storage;
    }),
    route("POST /api/unity/control", async ({ body }) => {
      const result = unityControlSchema.safeParse(body);
      if (!result.success) throw new HostError("bad_request", "请核对验收方式、运行编号和操作。");
      if ((result.data.action === "relocate" || result.data.action === "remove-backup") && service.editorSlots.hasLiveTickets())
        throw new HostError("conflict", "原工程正在借用或等待验收，请稍后再处理验收工程。");
      if (result.data.action === "self-test" && service.editorSlots.hasLiveTickets()) throw new HostError("conflict", "原工程正在借用或等待验收，请稍后再自检。");
      await reviews().control(result.data);
      return state();
    }),
  ];
}
