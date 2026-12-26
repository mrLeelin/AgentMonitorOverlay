import { z } from "zod";
import { LOCAL_RUNTIMES, type BotDeliveryStat, type HostEvent, type TokenStats, type TokenStatsModel } from "@amo-studio/protocol";
import type { PluginOperation, PluginRegistration } from "./sdk.js";

// Host-side adapter. The child receives only its own handler inputs and has no access to these callbacks.
export interface UsageRow {
  profileId: string;
  startedAt: string;
  input: number;
  cached: number;
  output: number;
}
export interface SessionUsage { turns: number; input: number; cached: number; output: number }
export type DeliveryRow = Omit<BotDeliveryStat, "lastAt"> & { botId: string };
const count = z.number().int().nonnegative();
const reviews = z.strictObject({ accepted: count, returned: count });
const deliveryReply = z.strictObject({
  totals: reviews,
  bots: z.array(reviews.extend({ botId: z.string() })),
  projects: z.array(reviews.extend({ workspaceId: z.string() })),
  models: z.array(reviews.extend({ profileId: z.string().optional(), model: z.string().nullish() })),
  routes: z.array(reviews.extend({ routeKey: z.string().optional() })),
});
declare module "./sdk.js" {
  interface PluginOperations {
    "usage.report": PluginOperation<{ rows: UsageRow[]; profiles: TokenStatsModel[]; range?: TokenStats["range"] }, TokenStats>;
    "delivery.report": PluginOperation<{ rows: DeliveryRow[]; role: "all" | "lead" | "execution" }, z.infer<typeof deliveryReply>>;
    "session_token_usage": PluginOperation<{ rows: Pick<UsageRow, "input" | "cached" | "output">[] }, SessionUsage>;
    "usage.changed": PluginOperation<null, { refresh: boolean }>;
  }
}

const totals = z.strictObject({ turns: z.number().int().nonnegative(), input: z.number(), cached: z.number(), output: z.number() });
const replies = {
  "usage.report": z.strictObject({
    range: z.strictObject({ from: z.string(), to: z.string() }).optional(), generatedAt: z.string(), ms: z.number(), turns: z.number().int().nonnegative(),
    days: z.array(totals.extend({ profileId: z.string(), date: z.string() })),
    models: z.array(z.strictObject({
      profileId: z.string(), label: z.string(), runtime: z.enum([...LOCAL_RUNTIMES, "remote"]).nullable(), model: z.string().nullable(), removed: z.boolean(),
    })),
  }),
  session_token_usage: totals,
  "usage.changed": z.strictObject({ refresh: z.boolean() }),
};

export const usageOperations = {
  "usage.report": { permission: "usage.read", kind: "request", reply: replies["usage.report"] },
  "delivery.report": { permission: "delivery.read", kind: "request", reply: deliveryReply },
  "session_token_usage": { permission: "session.usage", kind: "tool", reply: replies.session_token_usage },
  "usage.changed": {
    permission: "usage.events", kind: "event", reply: replies["usage.changed"],
    matches: (event: HostEvent) => (event.type === "item.appended" || event.type === "item.updated") && event.item.type === "turn" && !!event.item.usage,
  },
} as const;

export const usagePlugin = {
  id: "usage", name: "数据统计", version: "1.1.0", apiVersion: 1, preinstalled: true,
  description: "查看模型用量、协作消息和机器人交付分析。停用后保留原有记录，重新启用即可查看。",
  permissions: ["usage.read", "delivery.read", "session.usage", "usage.events"],
  operations: ["usage.report", "delivery.report", "session_token_usage", "usage.changed"],
  settingsPage: "stats", tools: ["session_token_usage"], events: ["usage.changed"],
} as const satisfies PluginRegistration;
