import { fileURLToPath } from "node:url";
import { HostError } from "../core/shared.js";
import { Feature, WorkspaceFeature } from "../core/feature.js";
import { FEATURES, installedFeatures, type HostFeature } from "../features/index.js";
import { moduleRoutes } from "../host-modules.js";
import { businessBuild, businessServices, type BusinessBuild } from "../restart-signature.js";
import type { HostService } from "../service.js";

const dist = fileURLToPath(new URL("../", import.meta.url));
const conflict = () => new HostError("conflict", "业务模块与当前执行服务不兼容，需在空闲后完整更新。");
type Routes = HostFeature["routes"];
type ServiceKey = typeof businessServices[number];
type BusinessService = HostService["business"][ServiceKey];

/** Studio also reuses two local Reviewer services. A replacement must keep the same direct base
 * and its only state must be this Host. A change to either contract needs a full handover. */
export function replacementService(host: HostService, previous: BusinessService, type: unknown): BusinessService {
  const base = Object.getPrototypeOf(previous.constructor);
  if ((base !== Feature && base !== WorkspaceFeature) || typeof type !== "function" || type.name !== previous.constructor.name ||
    Object.getPrototypeOf(type) !== base || !type.prototype || Object.getPrototypeOf(type.prototype) !== base.prototype) throw conflict();
  const next = new (type as new (host: HostService) => BusinessService)(host);
  if (Object.getPrototypeOf(next) !== type.prototype || Reflect.ownKeys(next).length !== 1 ||
    Object.getOwnPropertyDescriptor(next, "host")?.value !== host) throw conflict();
  return next;
}

export interface BusinessGeneration {
  build: BusinessBuild;
  services: HostService["business"];
  routes: Routes[];
}

export function initialBusiness(host: HostService, build: BusinessBuild): BusinessGeneration {
  return { build, services: host.business, routes: installedFeatures({ modules: host.configuredModules }).map((feature) => feature.routes) };
}

/** The control request carries only a digest. Resolve every module under the installed
 * package from a closed list. Stable dependencies (including Store and HostError) keep
 * their original module identities. A rollback resolves the exact previous exports. */
export async function prepareBusiness(host: HostService, previous: BusinessGeneration, expected: string): Promise<BusinessGeneration> {
  const build = businessBuild(dist);
  if (expected !== build.signature || Object.keys(previous.build.modules).join() !== Object.keys(build.modules).join()) throw conflict();
  const services = { ...previous.services };
  const routes = [...previous.routes];
  const installed = installedFeatures({ modules: host.configuredModules });
  for (const [path, digest] of Object.entries(build.modules)) {
    if (previous.build.modules[path] === digest) continue;
    const feature = path.split("/")[1]!;
    const index = installed.findIndex(entry => entry.name === feature);
    if (path.endsWith("/routes.js") && index < 0) {
      // A missing module is deliberate. An unrecognized route file still needs a full handover.
      if (FEATURES.some(entry => entry.name === feature && entry.requires)) continue;
      throw conflict();
    }
    const url = new URL("../" + path, import.meta.url);
    url.searchParams.set("generation", digest);
    const exports = await import(url.href) as Record<string, unknown>;
    if (path.endsWith("/routes.js")) {
      const registration = installed[index]!;
      const factory = exports[registration.routeExport ?? registration.routes.name];
      if (typeof factory !== "function") throw conflict();
      routes[index] = registration.requires ? moduleRoutes(registration.requires, feature, factory as Parameters<typeof moduleRoutes>[2]) : factory as Routes;
    } else {
      const key = businessServices.find((name) => name.toLowerCase() === feature);
      if (!key) throw conflict();
      const previousService = previous.services[key];
      const next = replacementService(host, previousService, exports[previousService.constructor.name]);
      Object.assign(services, { [key]: next });
    }
  }
  if (businessBuild(dist).signature !== expected) throw conflict();
  return { build, services, routes };
}
