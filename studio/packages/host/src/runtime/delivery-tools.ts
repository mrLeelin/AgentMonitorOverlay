import type { MessagePurpose, Session } from "@amo-studio/protocol";
import { HostError } from "../core/shared.js";
import { MCP_SESSION_HEADER } from "../mcp/identity.js";
import { CONTEXT_BINDING_PREFIX, CONTEXT_PREREQUISITES_PREFIX } from "../store/kv-keys.js";
import { isOrderWorker, isolatedOrderOwner } from "../store/work-order-identity.js";
import type { Store } from "../store/store.js";
import { isManagedPeer } from "../store/task-execution-permission.js";

export function requiredDeliveryTools(store: Store, session: Session, purpose: MessagePurpose = "work"): string[] {
  if (purpose === "inquiry" || purpose === "notification" || session.kind === "sub" || !session.taskId) return [];
  const task = store.getTask(session.taskId);
  if (!task || task.lead || task.archivedAt || task.remote || isolatedOrderOwner(store, task.id)) return [];
  if (!task.managerTaskId && !isOrderWorker(store, task.id)) return [];
  const peer = isManagedPeer(store, session);
  const tools = peer ? ["task_get"] : ["task_get", "task_submit_result"];
  const bindingRaw = store.getKv(CONTEXT_BINDING_PREFIX + task.id);
  if (bindingRaw) {
    try {
      const binding = JSON.parse(bindingRaw.value) as { invalidatedAt?: string | null } | null;
      if (binding && typeof binding === "object" && !binding.invalidatedAt) {
        tools.push("context_get");
        if (!peer) tools.push("context_adopt");
      }
    } catch { /* ignore malformed binding cache */ }
  }
  const prerequisites = store.getKv(CONTEXT_PREREQUISITES_PREFIX + task.id);
  if (prerequisites) {
    try {
      const ids = JSON.parse(prerequisites.value) as unknown;
      if (Array.isArray(ids) && ids.length) tools.push("task_read_result");
    } catch { /* ignore malformed prerequisite cache */ }
  }
  return tools;
}

export type HttpMcpLaunch = { url: string; token: string; sessionToken: string };

export function sameHttpMcpLaunch(
  launched: HttpMcpLaunch | null | undefined,
  endpoint: { url: string; token: string } | null | undefined,
  sessionToken: string | undefined,
): boolean {
  return !!launched && !!endpoint && !!sessionToken &&
    launched.url === endpoint.url && launched.token === endpoint.token && launched.sessionToken === sessionToken;
}

export class DeliveryToolsError extends HostError {
  constructor(required: readonly string[], available: Iterable<string>, reason = "缺少必需工具") {
    const names = new Set(available);
    super("conflict", `交付工具检查未通过，工作消息未发送。${reason}：${required.filter((name) => !names.has(name)).join("、")}。恢复 AMO MCP 后，在原会话重试；已有工作可直接继续提交。`);
  }
}

export function assertDeliveryTools(required: readonly string[], available: Iterable<string>): void {
  const names = new Set(available);
  if (required.some((name) => !names.has(name))) throw new DeliveryToolsError(required, names);
}

export function confirmsDeliverySession(result: { isError?: boolean; content?: unknown } | null | undefined, session: Session): boolean {
  return !!result && !result.isError && Array.isArray(result.content) &&
    result.content.some((part: unknown) => part && typeof part === "object" && "text" in part && typeof part.text === "string" &&
      part.text.includes(`（${session.id}，${session.runtime}）`));
}

/** ACP and Pi don't expose a per-session tool inventory. Probe the authenticated catalog using their launch endpoint. */
export async function verifyHttpDeliveryTools(
  required: readonly string[],
  endpoint: { url: string; token: string } | null | undefined,
  sessionToken: string | undefined,
  session: Session,
  recheck?: () => readonly string[],
): Promise<void> {
  if (!required.length) return;
  if (!endpoint || !sessionToken) throw new DeliveryToolsError(required, [], "AMO MCP 未绑定会话");
  const request = async (method: "tools/list" | "tools/call", params: object) => {
    const response = await fetch(endpoint.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${endpoint.token}`, [MCP_SESSION_HEADER]: sessionToken,
        "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method, id: 1, params }),
      signal: AbortSignal.timeout(5_000),
      redirect: "error",
    });
    return response.ok ? await response.json() as { result?: { tools?: Array<{ name: string }>; content?: unknown; isError?: boolean } } : null;
  };
  // A transport error may contain credentials from the runtime config. Report only the failed check.
  const catalog = await request("tools/list", {}).catch(() => null);
  if (!Array.isArray(catalog?.result?.tools)) throw new DeliveryToolsError(required, [], "无法读取 AMO MCP 工具列表");
  const toolNames = catalog.result.tools.map((tool) => tool.name);
  assertDeliveryTools(required, toolNames);
  const identity = await request("tools/call", { name: "amo_whoami", arguments: {} }).catch(() => null);
  if (!confirmsDeliverySession(identity?.result, session)) throw new DeliveryToolsError(required, [], "AMO MCP 会话身份未确认");
  if (recheck) assertDeliveryTools(recheck(), toolNames);
}
