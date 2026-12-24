import { z } from "zod";
import { HostError } from "../../core/shared.js";
import { platformRequest } from "../../plugins/platform.js";
import { callPlugin, pluginEnabled } from "../../plugins/ports.js";
import type { GorillaChatOperation } from "../../plugins/gorilla.js";
import type { Store } from "../../store/store.js";

const HUB = "https://messages.dxx.cn/api/v1/agent-hub/agent/v1/";
type Method = "GET" | "POST" | "PATCH";

function chatOperation(method: Method, path: string): GorillaChatOperation {
  const route = path.split("?")[0];
  switch (`${method} ${route}`) {
    case "POST /pair": return "pair";
    case "GET /me": return "identity";
    case "PATCH /me": return "profile";
    case "GET /events": return "poll";
    case "POST /events/ack": return "ack";
    case "POST /events/extend": return "extend";
    case "POST /people/find": return "people";
    case "POST /dm": return "dm";
  }
  if (/^\/conversations\/[^/]+\/messages$/.test(route ?? "")) {
    if (method === "GET") return "history";
    if (method === "POST") return "send";
  }
  if (method === "GET" && /^\/conversations\/[^/]+\/members$/.test(route ?? "")) return "members";
  throw new HostError("bad_request", "猩球聊天请求不在已登记的接口范围内。");
}
export const agentIdentity = z.object({ id: z.string().min(1), name: z.string().min(1), owner: z.object({ id: z.string().min(1) }).optional() });

export const eventEnvelope = z.object({ id: z.string().min(1).max(200), agent_id: z.string(), type: z.string() });
export const chatEvent = eventEnvelope.extend({
  time: z.string().optional(),
  conversation: z.object({ id: z.string().min(1).max(200), kind: z.enum(["dm", "group", "channel"]), name: z.string().optional() }),
  message: z.object({ id: z.string().min(1).max(200), text: z.string().nullish(), time: z.string().optional(), reply_to: z.string().nullish(),
    author: z.object({ id: z.string(), kind: z.string(), name: z.string().optional(), agent_id: z.string().nullish() }),
    attachments: z.array(z.object({ name: z.string(), text: z.string().nullish(), description: z.string().nullish(), read_error: z.string().nullish() })).nullish(),
    mentions: z.array(z.object({ agent_id: z.string().nullish(), name: z.string().optional() })).nullish() }),
  wake: z.object({ reason: z.string(), hops: z.number().optional(), discussion: z.object({
    started_by: z.union([z.string(), z.object({ id: z.string() }).transform(({ id }) => id)]),
    until: z.union([z.string(), z.number()]), rounds_left: z.number().int().nonnegative(),
  }).nullish().catch(undefined) }),
});
export type ChatEvent = z.infer<typeof chatEvent>;

export class HubFailure extends Error {
  constructor(readonly status: number) { super(`猩球办公聊天接口返回 HTTP ${status}。`); }
}

export class GorillaChatHub {
  constructor(private readonly store: Store, private readonly authorizeChat: () => void) {}

  async request<T>(method: Method, path: string, schema: z.ZodType<T>, options: { token?: string; body?: unknown; signal?: AbortSignal; wait?: number } = {}): Promise<T> {
    options.signal?.throwIfAborted();
    const authorize = () => {
      if (!pluginEnabled(this.store, "gorilla") || !pluginEnabled(this.store, "chat")) {
        throw new HostError("read_only", "猩球办公连接器或聊天插件未启用。");
      }
      this.authorizeChat();
    };
    const operation = chatOperation(method, path);
    const response = await platformRequest({
      base: HUB, relativePath: path.slice(1), timeoutMs: options.wait ?? 15_000, signal: options.signal,
      authorize,
      prepare: async (signal) => {
        const plan = await callPlugin(this.store, "gorilla", "gorilla.chatPlan", () => {
          signal.throwIfAborted();
          authorize();
          return { operation };
        });
        const plannedMethod = plan === "create" ? "POST" : plan === "update" ? "PATCH" : "GET";
        if (plannedMethod !== method || (plan === "poll") !== (operation === "poll")) {
          throw new HostError("runtime_error", "猩球聊天请求计划与已授权接口不匹配。");
        }
        const json = plannedMethod !== "GET" && options.body !== undefined;
        return {
          method: plannedMethod,
          headers: { ...(options.token ? { "x-agent-token": options.token } : {}), ...(json ? { "Content-Type": "application/json" } : {}) },
          ...(json ? { body: JSON.stringify(options.body) } : {}),
        };
      },
    });
    options.signal?.throwIfAborted();
    if (!response.ok) throw new HubFailure(response.status);
    const data: unknown = await response.json();
    options.signal?.throwIfAborted();
    return schema.parse(data);
  }
}
