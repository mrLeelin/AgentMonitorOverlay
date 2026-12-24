import type { StudioModules } from "@amo-studio/protocol";

/** Shared by the Host and packager. A distribution can omit an entry, never supply a path. */
export const builtinEntries = Object.freeze({
  unity: { entry: "./modules/unity.js", features: ["unity"] },
  teamPlatform: { entry: "./modules/teamPlatform.js", features: ["teamtasks", "gorilla"] },
} as const satisfies Record<keyof StudioModules, { entry: string; features: readonly string[] }>);
export const moduleIds = Object.freeze(Object.keys(builtinEntries) as (keyof StudioModules)[]);

export function distributionModules(value: unknown): StudioModules | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== moduleIds.length ||
    moduleIds.some(id => !Object.hasOwn(value, id) || typeof Reflect.get(value, id) !== "boolean")) {
    throw new Error("Host 内置模块清单不完整。请检查程序包。");
  }
  return Object.freeze(value as StudioModules);
}
