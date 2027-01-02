import { z } from "zod";
import type { PluginOperation, PluginRegistration } from "./sdk.js";

// Also used in the delivery receipt so a reconnect cannot renew the time or round budget.
export const discussionSchema = z.object({
  root: z.string(), starter: z.string(), peers: z.array(z.string()).nonempty(), peerNames: z.array(z.string()).optional(),
  started: z.number(), until: z.number(), remaining: z.number().int().nonnegative(),
  target: z.string().optional(), sentIds: z.array(z.string()).optional(),
});
export type Discussion = z.infer<typeof discussionSchema>;
export type DiscussionTurn = { discussion?: Discussion; messageId?: string; sent: boolean; question: string; reply: string; actor?: string };
export type DiscussionHistory = Pick<DiscussionTurn, "actor" | "question" | "reply">[];

// Only chat text and the fields required for discussion matching cross the broker.
// In particular, a Hub event's attachments and a receipt's actions stay in the Host.
export type DiscussionEvent = {
  id: string;
  agent_id: string;
  time?: string;
  conversation: { kind: "dm" | "group" | "channel" };
  message: {
    time?: string;
    text?: string | null;
    reply_to?: string | null;
    mentions?: { agent_id?: string | null; name?: string }[] | null;
    author: { kind: string; id: string; agent_id?: string | null };
  };
  wake: { reason: string; hops?: number; discussion?: { started_by: string; until: string | number; rounds_left: number } | null };
};
type Incoming = { event: DiscussionEvent; rows: DiscussionTurn[]; now: number; discuss: boolean; robotName: string };
type IncomingResult = { question: string; request: string; discussion?: { state: Discussion; history: DiscussionHistory } };
type DiscussionPrompt = {
  history: DiscussionHistory; incoming?: { question: string; actor?: string };
  state: Pick<Discussion, "started" | "until" | "remaining" | "peers" | "peerNames">; now: number;
};
type ReplyPrompt = Record<string, never>;

declare module "./sdk.js" {
  interface PluginOperations {
    "chat.incoming": PluginOperation<Incoming, IncomingResult>;
    "chat.discussion-history": PluginOperation<{ rows: DiscussionTurn[]; root: string }, { history: DiscussionHistory }>;
    "chat.discussion-prompt": PluginOperation<DiscussionPrompt, { continuation?: { instructions: string; timeout: number }; summary: string; text: string; fallback: string }>;
    "chat.discussion-reply": PluginOperation<{ state: Discussion; raw: string; now: number }, { reply?: string; target?: string; until?: number }>;
    "chat.reply-prompt": PluginOperation<ReplyPrompt, { instructions: string }>;
  }
}

const history = z.array(z.strictObject({ actor: z.string().optional(), question: z.string(), reply: z.string() }));
export const chatOperations = {
  "chat.incoming": {
    permission: "chat.messaging", kind: "request",
    reply: z.strictObject({ question: z.string().min(1).max(5000), request: z.string().max(5000),
      discussion: z.strictObject({ state: discussionSchema.strict(), history }).optional() }),
  },
  "chat.discussion-history": { permission: "chat.messaging", kind: "request", reply: z.strictObject({ history }) },
  "chat.discussion-prompt": {
    permission: "chat.messaging", kind: "request",
    reply: z.strictObject({ continuation: z.strictObject({ instructions: z.string().min(1), timeout: z.number().min(1).max(100_000) }).optional(),
      summary: z.string().min(1), text: z.string(), fallback: z.string().min(1).max(1800) }),
  },
  "chat.discussion-reply": {
    permission: "chat.messaging", kind: "request",
    reply: z.strictObject({ reply: z.string().min(1).max(1800).optional(), target: z.string().optional(), until: z.number().finite().optional() }),
  },
  "chat.reply-prompt": { permission: "chat.messaging", kind: "request", reply: z.strictObject({ instructions: z.string().min(1) }) },
} as const;

export const chatPlugin = {
  id: "chat", name: "猩球机器人聊天", version: "1.0.0", apiVersion: 1, preinstalled: true,
  description: "处理猩球消息、讨论接续和回复。权限、审批、连接与投递由 Studio 管理。",
  requires: ["gorilla"], permissions: ["chat.messaging"],
  operations: ["chat.incoming", "chat.discussion-history", "chat.discussion-prompt", "chat.discussion-reply", "chat.reply-prompt"],
  tools: [], events: [],
} as const satisfies PluginRegistration;
