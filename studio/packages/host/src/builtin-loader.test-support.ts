/// <reference types="vite/client" />
import { studioCatalog, type StudioModuleId } from "@amo-studio/protocol";
import type { Builtins } from "./builtin-loader.js";

// Vite runs source in its own module graph. Native loading is covered by the isolated package checks.
const entries = import.meta.glob(["./modules/*.ts", "!./modules/*.test*.ts"], { eager: true });
export function loadBuiltin<K extends StudioModuleId>(id: K): Builtins[K] {
  const path = studioCatalog.entries[id].entry.replace(/\.js$/, ".ts");
  if (!Object.hasOwn(entries, path)) throw new Error("缺少内置模块 " + id);
  return entries[path] as Builtins[K];
}
