import type { McpCaller } from "../../mcp/tool-kit.js";
import { leadFileStatus } from "./lead-patch-scope.js";
import { decideLeadOperation, leadOperationTools, watchLeadOperations, type LeadOperationHost } from "./lead-operations.js";
import { HostError } from "../../core/shared.js";
import { taskGitTools } from "./task-git.js";

/** Both existing API entry points delegate to the same checked operations. */
export function taskFileActions(host: LeadOperationHost) {
  return {
    watch: () => watchLeadOperations(host),
    tools: (caller: McpCaller | null) => [...taskGitTools(host, caller), ...leadOperationTools(host, caller)],
    operation: (sessionId: string, itemId: string, body: unknown) => decideLeadOperation(host, sessionId, itemId, body),
    decide: (_sessionId: string, _itemId: string, _body: unknown): import("@amo-studio/protocol").SessionItem => { throw new HostError("read_only", "旧文档写入提案已停用，请派执行卡处理。"); },
    status: (sessionId: string) => leadFileStatus(host, sessionId),
  };
}
