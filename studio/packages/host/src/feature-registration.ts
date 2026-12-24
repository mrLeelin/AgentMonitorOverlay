import type { StudioModules } from "@amo-studio/protocol";
import type { HostService } from "./service.js";
import type { Route } from "./http/route.js";
import type { AmoTool, ToolContext } from "./mcp/tool-kit.js";

/** A tools-only entry participates in the common ordering with no HTTP routes. */
export const noRoutes = (): Route[] => [];

export interface HostFeature {
  name: string;
  /** This service must be present before either HTTP or MCP can register the feature. */
  requires?: keyof StudioModules;
  routes(service: HostService): Route[];
  /** Its tools for agents (mcp/tools.ts gathers them). */
  tools?(ctx: ToolContext): AmoTool[];
  /** Added under this feature so its existing role and preference filters apply to all contributions. */
  extraTools?: readonly { requires: keyof StudioModules; tools(ctx: ToolContext): AmoTool[] }[];
}
