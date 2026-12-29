import type { StudioModuleId } from "./studio-modules.js";

/** Version 1 is for reviewed, locally bundled extensions. The wire format never accepts executable paths. */
export const INTERNAL_PLUGIN_API = 1;
export type InternalPluginPermission = "usage.read" | "session.usage" | "usage.events"
  | "delivery.read" | "automation.patrol" | "automation.checks" | "memory.organize"
  | "remote.control" | "desktop.assistant" | "office.layout" | "refs.plan"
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
  /** Legacy flag for default activation. All bundled plugins are present, new ones are opt-in. */
  readonly preinstalled?: true;
}
export interface InternalPluginPreferences {
  sessionTool: boolean;
  autoRefresh: boolean;
}
export interface InternalPluginStatus extends InternalPluginManifest {
  /** An activation change invalidates outstanding desktop gestures, even after a quick re-enable. */
  revision?: number;
  /** Kept for older Hosts which allowed removing bundled plugins. */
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
export type RefsDriveRequest =
  | { action: "inspect" }
  | { action: "create"; host: string; volume: string; letter: string; sizeGiB: number; auto: boolean }
  | { action: "mount" | "enable" | "disable" | "cleanup"; disk: string }
  | { action: "detach" | "compact"; disk: string; letter: string }
  | { action: "release"; disk: string; letter: string; confirmation: string };
export interface RefsDriveStatus {
  hosts: { host: string; volume: string; freeGiB: number; occupied: boolean }[];
  letters: string[];
  suggestion: { index: number; sizeGiB: number } | null;
  drive: {
    host: string; volume: string; disk: string; letter: string; sizeGiB: number; auto: boolean;
    state: "mounted" | "offline" | "missing" | "conflict" | "cleanup";
    freeGiB: number | null;
    fileBytes: number | null;
    volumeId: string;
  } | null;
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
  action: "enable" | "disable" | "restart" | "configure";
  preferences?: InternalPluginPreferences;
};
