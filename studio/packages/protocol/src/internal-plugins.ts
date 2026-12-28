import type { StudioModuleId } from "./studio-modules.js";

/** Version 1 is for reviewed, locally bundled extensions. The wire format never accepts executable paths. */
export const INTERNAL_PLUGIN_API = 1;
export type InternalPluginPermission = "usage.read" | "session.usage" | "usage.events"
  | "delivery.read" | "automation.patrol" | "automation.checks" | "memory.organize"
  | "remote.control" | "desktop.assistant" | "office.layout"
  | "unity.verify" | "gorilla.board" | "orders.manage" | "chat.messaging";

/** Packaging and runtime must agree. Omitted entries are available in every Studio distribution. */
export const internalPluginModules: Readonly<Partial<Record<string, StudioModuleId>>> = Object.freeze({
  unity: "unity", gorilla: "teamPlatform", orders: "teamPlatform", chat: "teamPlatform",
});
export interface InternalPluginManifest {
  readonly id: string;
  readonly apiVersion: number;
  readonly version: string;
  readonly name: string;
  readonly description: string;
  readonly permissions: readonly InternalPluginPermission[];
  readonly settingsPage?: string;
  readonly tools: readonly string[];
  readonly events: readonly string[];
  readonly requires?: readonly string[];
  /** Preserve features which earlier Studios always included. New plugins are opt-in. */
  readonly preinstalled?: true;
}
export interface InternalPluginPreferences {
  sessionTool: boolean;
  autoRefresh: boolean;
}
export interface InternalPluginStatus extends InternalPluginManifest {
  /** An activation change invalidates outstanding desktop gestures, even after a quick re-enable. */
  revision?: number;
  installed: boolean;
  enabled: boolean;
  state: "uninstalled" | "disabled" | "ready" | "running" | "faulted";
  preferences: InternalPluginPreferences;
  error?: string;
}
/** Request-local numeric aliases only. An empty group identifies the common area. */
export interface RobotOfficeRequest {
  members: { id: string; groups: string[]; previous?: string }[];
}
export interface RobotOfficeLayout {
  seats: { id: string; group: string }[];
}
export interface DesktopAssistantRequest {
  action: "open" | "drop" | "point" | "region" | "region-hidden" | "media";
  capture: boolean;
}
export interface DesktopAssistantPlan {
  version: number;
  capture: boolean;
  hide: boolean;
  timeoutMs: number;
  maxBytes: number;
}
export type InternalPluginChange = {
  action: "install" | "enable" | "disable" | "uninstall" | "restart" | "configure";
  preferences?: InternalPluginPreferences;
};
