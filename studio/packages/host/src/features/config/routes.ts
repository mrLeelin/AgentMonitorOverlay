import type { HostService } from "../../service.js";
import { route, type Route, obj } from "../../http/route.js";
import { checkNetwork, testNetwork } from "../../runtime/network.js";
import { HostError } from "../../core/shared.js";
import { desktopPlan } from "../../plugins/desktop.js";
import { robotOfficeLayout } from "../../plugins/robot-office.js";
import { refsDrive } from "../../plugins/refs-drive.js";
import { refsStorage } from "../../plugins/refs-storage.js";
import { policyChangePlan, previewExecutionPolicyChange, saveExecutionPolicy } from "../../store/execution-policy.js";
import { expireLeadPatches } from "../../store/lead-patches.js";

/** The HTTP routes of this feature (see protocol/src/api.ts for each route's request and response). */
export function configRoutes(service: HostService): Route[] {
  return [
    route("GET /api/settings", () => service.config.settings()),
    route("POST /api/execution-policy/preview", ({ body }) => {
      const b = obj(body);
      return previewExecutionPolicyChange(service.store, b.value as never);
    }),
    route("PUT /api/execution-policy", async ({ body }) => {
      const b = obj(body);
      const { settings, targets, stoppedLeads } = service.transaction(() => {
        const { preview, targets, requirePreview, stoppedLeads } = policyChangePlan(service.store, b.value as never);
        if ((requirePreview || b.revision !== undefined) && b.revision !== preview.revision) {
          throw new HostError("conflict", "执行权限或受影响的工作已变化，请重新选择并核对。");
        }
        saveExecutionPolicy(service.store, b);
        for (const id of targets.keys()) {
          if (service.store.getTask(id)?.lead) for (const item of expireLeadPatches(service.store, id)) service.publish({ type: "item.updated", item });
        }
        const next = service.config.settings();
        service.publish({ type: "settings.updated", settings: next });
        return { settings: next, targets, stoppedLeads };
      });
      if (targets.size) {
        service.taskPlans.execution.recheckPending();
      }
      if (targets.size || stoppedLeads.size) await service.sessions.enforceTightening([...targets.keys(), ...new Set(stoppedLeads.values())], stoppedLeads);
      return settings;
    }),
    route("POST /api/desktop-assistant/plan", ({ body }) => desktopPlan(service.internalPlugins, body)),
    route("POST /api/internal-plugins/robot-office/layout", ({ body }) => robotOfficeLayout(service.internalPlugins, body)),
    route("POST /api/internal-plugins/refs-storage", ({ body }) => refsStorage(service.internalPlugins, service.store, body)),
    route("POST /api/internal-plugins/refs-drive", ({ body }) => refsDrive(service.internalPlugins, body,
      (letter, release, id) => service.worktrees.assertVolumeIdle(letter, release, id))),
    route("POST /api/external-plugins/preview", ({ body }) => service.externalPlugins.preview(body)),
    route("PUT /api/external-plugins/:id", async ({ params, body }) => {
      await service.externalPlugins.change(params.id!, body);
      return service.config.settings();
    }),
    route("POST /api/external-plugins/:id/invoke", ({ params, body }) => service.externalPlugins.invoke(params.id!, body)),
    route("POST /api/external-plugins/:id/confirm", ({ params, body }) => service.externalPlugins.confirm(params.id!, body)),
    route("PUT /api/internal-plugins/:id", async ({ params, body }) => {
      await service.internalPlugins.change(params.id, body);
      return service.config.settings();
    }),
    route("POST /api/settings/network/apply", () => service.config.applyNetwork()),
    route("POST /api/settings/network/test", ({ body }) => {
      let settings;
      try { settings = checkNetwork(body); } catch (err) { throw new HostError("bad_request", (err as Error).message); }
      return testNetwork(settings);
    }),
    route("GET /api/usage", ({ query }) => service.config.usage(query.get("refresh") === "1")),
    route("PUT /api/settings", ({ body }) => service.config.updateSettings(obj(body))),
    route("POST /api/routing/generate", ({ body }) => service.config.generateRouting(obj(body))),
    route("POST /api/skin/generate", ({ body }) => service.config.generateSkin(obj(body))),
    route("GET /api/profiles/:id/choices", ({ params, query }) => service.config.choices(params.id!, query.get("refresh") === "1")),
    route("GET /api/sessions/:id/choices", ({ params }) => service.config.sessionChoices(params.id!)),
    route("GET /api/credentials", () => service.config.credentials()),
    route("PUT /api/credentials/:id", ({ params, body }) => service.config.saveCredential(params.id!, obj(body).secret)),
    route("DELETE /api/credentials/:id", ({ params }) => service.config.removeCredential(params.id!)),
  ];
}
