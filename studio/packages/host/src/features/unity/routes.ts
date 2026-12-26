import { HostError } from "../../core/shared.js";
import { route, type Route } from "../../http/route.js";
import type { ModuleRouteHost } from "../../module-ports.js";
import { unityControlSchema } from "./acceptance-settings.js";
import { getUnityStorage } from "./plugin-storage.js";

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
    route("GET /api/unity/storage", ({ query }) => getUnityStorage(service.store, query.get("refresh") === "1")),
    route("POST /api/unity/control", async ({ body }) => {
      const result = unityControlSchema.safeParse(body);
      if (!result.success) throw new HostError("bad_request", "请核对验收方式、运行编号和操作。");
      await reviews().control(result.data);
      return state();
    }),
  ];
}
