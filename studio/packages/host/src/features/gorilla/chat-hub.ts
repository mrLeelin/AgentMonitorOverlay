import { z } from "zod";

const HUB = "https://messages.dxx.cn/api/v1/agent-hub/agent/v1";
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
  async request<T>(method: "GET" | "POST" | "PATCH", path: string, schema: z.ZodType<T>, options: { token?: string; body?: unknown; signal?: AbortSignal; wait?: number } = {}): Promise<T> {
    const timeout = AbortSignal.timeout(options.wait ?? 15_000);
    const response = await fetch(`${HUB}${path}`, {
      method, redirect: "error", signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      headers: { ...(options.token ? { "x-agent-token": options.token } : {}), ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}) },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    if (!response.ok) throw new HubFailure(response.status);
    return schema.parse(await response.json());
  }
}
