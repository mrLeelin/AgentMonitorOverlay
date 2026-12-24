import { createRequire } from "node:module";
import type { HostFeature } from "./feature-registration.js";
import { builtinEntries } from "./module-distribution.js";

type Entry<K extends keyof typeof builtinEntries, T extends { features: Record<typeof builtinEntries[K]["features"][number], Pick<HostFeature, "routes" | "tools">> }> = T;
export type Builtins = {
  unity: Entry<"unity", typeof import("./modules/unity.js")>;
  teamPlatform: Entry<"teamPlatform", typeof import("./modules/teamPlatform.js")>;
};

// HostService is also constructed synchronously by embedders. Node loads the selected ESM entry on first use.
const load = createRequire(import.meta.url);
export function loadBuiltin<K extends keyof typeof builtinEntries>(id: K): Builtins[K] {
  if (!Object.hasOwn(builtinEntries, id)) throw new Error("未知的 Host 模块。");
  return load(builtinEntries[id].entry);
}
