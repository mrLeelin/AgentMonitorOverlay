import type { McpCaller } from "../../mcp/tool-kit.js";
import { leadFileStatus, type LeadPatchHost } from "./lead-patch-scope.js";
import { decideLeadPatch, leadPatchTools } from "./lead-patch.js";
import { taskGitTools } from "./task-git.js";

/** Both existing API entry points delegate to the same checked operations. */
export function taskFileActions(host: LeadPatchHost) {
  return {
    tools: (caller: McpCaller | null) => [...taskGitTools(host, caller), ...leadPatchTools(host, caller)],
    decide: (sessionId: string, itemId: string, body: unknown) => decideLeadPatch(host, sessionId, itemId, body),
    status: (sessionId: string) => leadFileStatus(host, sessionId),
  };
}
