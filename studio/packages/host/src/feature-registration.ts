import type { StudioModules } from "@amo-studio/protocol";
import type { HostService } from "./service.js";
import type { Route } from "./http/route.js";
import type { AmoTool, ToolContext } from "./mcp/tool-kit.js";

/** A tools-only entry participates in the common ordering with no HTTP routes. */
export const noRoutes = (): Route[] => [];

/** A compatibility adapter may host several independently revocable plugins behind stable wire names. */
export interface PluginBinding {
  owner: string;
  routeOwners?(path: string): readonly string[];
  toolOwners?(name: string): readonly string[];
}

/** Reject ambiguous registrations before a listener or an agent can pick the first match. */
export function checkedRoutes(routes: Route[]) {
  const patterns = new Set<string>();
  for (const route of routes) {
    const key = route.method + " " + route.pattern.source;
    if (patterns.has(key)) throw new Error("HTTP 路由重复 " + route.method + " " + route.path);
    patterns.add(key);
  }
  return routes;
}

export function checkedTools(tools: AmoTool[]) {
  const names = new Set<string>();
  for (const { name } of tools) {
    if (names.has(name)) throw new Error("MCP 工具重复 " + name);
    names.add(name);
  }
  return tools;
}

export interface HostFeature {
  name: string;
  /** This service must be present before either HTTP or MCP can register the feature. */
  requires?: keyof StudioModules;
  /** The hot replacement resolves this export, then reapplies the same module grant. */
  readonly routeExport?: string;
  routes(service: HostService): Route[];
  /** Its tools for agents (mcp/tools.ts gathers them). */
  tools?(ctx: ToolContext): AmoTool[];
  /** Added under this feature so its existing role and preference filters apply to all contributions. */
  extraTools?: readonly { requires: keyof StudioModules; tools(ctx: ToolContext): AmoTool[] }[];
}
