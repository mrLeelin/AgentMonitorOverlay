import { INTERNAL_PLUGIN_API, type HostEvent, type InternalPluginPermission } from "@amo-studio/protocol";
import type { z } from "zod";
import type { Operation, Output, PluginRegistration, RefreshEvent } from "./sdk.js";
import { usageOperations, usagePlugin } from "./usage.js";
import { automationOperations, automationPlugin } from "./automation.js";
import { memoryOperations, memoryPlugin } from "./memory.js";
import { remoteOperations, remotePlugin } from "./remote.js";
import { desktopOperations, desktopPlugin } from "./desktop.js";
import { robotOfficeOperations, robotOfficePlugin } from "./robot-office.js";
import { refsDriveOperations, refsDrivePlugin } from "./refs-drive.js";
import { unityOperations, unityPlugin } from "./unity.js";
import { gorillaOperations, gorillaPlugin } from "./gorilla.js";
import { ordersOperations, ordersPlugin } from "./orders.js";
import { chatOperations, chatPlugin } from "./chat.js";

// Grants and result validation live on the Host. The worker cannot register more capabilities.
type Grant<K extends Operation> = { permission: InternalPluginPermission; reply: z.ZodType<Output<K>> } &
  (K extends RefreshEvent ? { kind: "event"; matches(event: HostEvent): boolean } : { kind: "request" | "tool" });
export const operations = Object.freeze({
  ...usageOperations, ...automationOperations, ...memoryOperations, ...unityOperations, ...gorillaOperations, ...ordersOperations, ...chatOperations,
  ...remoteOperations, ...desktopOperations, ...robotOfficeOperations, ...refsDriveOperations,
} satisfies { [K in Operation]: Grant<K> });

export function definePlugins(entries: readonly PluginRegistration[]): readonly PluginRegistration[] {
  const used = new Set<string>();
  const ordered = new Set<PluginRegistration>();
  const visiting = new Set<string>();
  function visit(spec: PluginRegistration) {
    if (ordered.has(spec)) return;
    if (visiting.has(spec.id)) throw new Error("内部插件依赖成环 " + spec.id);
    visiting.add(spec.id);
    if (new Set(spec.requires).size !== (spec.requires?.length ?? 0)) throw new Error("内部插件依赖重复 " + spec.id);
    for (const parent of spec.requires ?? []) {
      const provider = entries.find(candidate => candidate.id === parent);
      if (!provider) throw new Error("缺少依赖插件 " + parent);
      visit(provider);
    }
    visiting.delete(spec.id);
    ordered.add(spec);
  }
  entries.forEach(visit);
  if (ordered.size !== entries.length) throw new Error("内部插件登记重复");
  function claim(kind: string, key: string) {
    if (used.has(kind + key)) throw new Error("内部插件登记重复 " + key);
    used.add(kind + key);
  }
  return Object.freeze([...ordered].map(spec => {
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(spec.id) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(spec.id) ||
      !/^\d+\.\d+\.\d+$/.test(spec.version) || !spec.name.trim()) throw new Error("内部插件标识或版本无效");
    if (spec.apiVersion !== INTERNAL_PLUGIN_API) throw new Error("内部插件接口版本不兼容 " + spec.id);
    claim("id:", spec.id);
    if (spec.settingsPage) claim("page:", spec.settingsPage);
    const required = new Set<InternalPluginPermission>();
    const tools: string[] = [], events: string[] = [];
    if (!spec.operations.length || new Set(spec.operations).size !== spec.operations.length) throw new Error("内部插件操作缺失或重复");
    for (const name of spec.operations) {
      if (!Object.hasOwn(operations, name)) throw new Error("内部插件操作未获批准 " + name);
      const op = operations[name];
      claim("operation:", name);
      required.add(op.permission);
      if (op.kind === "tool") { claim("tool:", name); tools.push(name); }
      if (op.kind === "event") events.push(name);
    }
    if (JSON.stringify(tools) !== JSON.stringify(spec.tools) || JSON.stringify(events) !== JSON.stringify(spec.events) ||
      required.size !== spec.permissions.length || [...required].some(key => !spec.permissions.includes(key))) {
      throw new Error("内部插件授权和入口与操作不匹配 " + spec.id);
    }
    return Object.freeze({ ...spec, operations: Object.freeze([...spec.operations]), permissions: Object.freeze([...spec.permissions]),
      requires: Object.freeze([...(spec.requires ?? [])]), tools: Object.freeze(tools), events: Object.freeze(events) });
  }));
}

// Only the reviewed payloads included in the application can run. Settings never supply executable code.
export const internalCatalog = definePlugins([usagePlugin, automationPlugin, memoryPlugin, remotePlugin, desktopPlugin, robotOfficePlugin, refsDrivePlugin, unityPlugin, gorillaPlugin, ordersPlugin, chatPlugin]);
