import { createRequire } from "node:module";
import { studioCatalog, type StudioModuleId } from "@amo-studio/protocol";

// Each compiled-in module declares its own export type by augmenting this interface.
export interface Builtins {}

// HostService is constructed synchronously. Only the compiled-in registry supplies a path.
const load = createRequire(import.meta.url);
export function loadBuiltin<K extends StudioModuleId>(id: K): Builtins[K] {
  if (!Object.hasOwn(studioCatalog.entries, id)) throw new Error("未知的 Host 模块。");
  return load(studioCatalog.entries[id].entry);
}
