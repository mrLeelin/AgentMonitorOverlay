import { fileURLToPath } from "node:url";
import { HostError } from "../core/shared.js";
import { Feature } from "../core/feature.js";
import { featureInstalled, installedFeatures, type HostFeature } from "../features/index.js";
import { businessBuild, businessServices, type BusinessBuild } from "../restart-signature.js";
import type { HostService } from "../service.js";

const dist = fileURLToPath(new URL("../", import.meta.url));
const conflict = () => new HostError("conflict", "业务模块与当前执行服务不兼容，需在空闲后完整更新。");
type Routes = HostFeature["routes"];
type ServiceKey = typeof businessServices[number];

export interface BusinessGeneration {
  build: BusinessBuild;
  services: HostService["business"];
  routes: Routes[];
}

export function initialBusiness(host: HostService, build: BusinessBuild): BusinessGeneration {
  return { build, services: host.business, routes: installedFeatures(host).map((feature) => feature.routes) };
}

/** The control request carries only a digest. Resolve every module under the installed
 * package from a closed list. Stable dependencies (including Store and HostError) keep
 * their original module identities. A rollback resolves the exact previous exports. */
export async function prepareBusiness(host: HostService, previous: BusinessGeneration, expected: string): Promise<BusinessGeneration> {
  const build = businessBuild(dist);
  if (expected !== build.signature || Object.keys(previous.build.modules).join() !== Object.keys(build.modules).join()) throw conflict();
  const services = { ...previous.services };
  const routes = [...previous.routes];
  for (const [path, digest] of Object.entries(build.modules)) {
    if (previous.build.modules[path] === digest) continue;
    const feature = path.split("/")[1]!;
    if (path.endsWith("/routes.js") && !featureInstalled(host, feature)) continue;
    const url = new URL("../" + path, import.meta.url);
    url.searchParams.set("generation", digest);
    const exports = await import(url.href) as Record<string, unknown>;
    if (path.endsWith("/routes.js")) {
      const index = installedFeatures(host).findIndex((entry) => entry.name === feature);
      const factory = index < 0 ? null : exports[installedFeatures(host)[index]!.routes.name];
      if (typeof factory !== "function") throw conflict();
      routes[index] = factory as Routes;
    } else {
      const key = businessServices.find((name) => name.toLowerCase() === feature);
      if (!key) throw conflict();
      const type = exports[previous.services[key].constructor.name];
      if (typeof type !== "function" || !(type.prototype instanceof Feature)) throw conflict();
      const next = new (type as new (service: HostService) => HostService["business"][ServiceKey])(host);
      if (Reflect.ownKeys(next).some((name) => name !== "host")) throw conflict();
      Object.assign(services, { [key]: next });
    }
  }
  if (businessBuild(dist).signature !== expected) throw conflict();
  return { build, services, routes };
}
