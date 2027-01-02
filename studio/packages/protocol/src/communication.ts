import type { Id } from "./entities.js";

/** The sender chooses the business purpose. Host alone chooses the delivery kind and which data may be folded. */
export const COMMUNICATION_KINDS = {
  assignment: "派工", relay: "传话", inquiry: "询问", report: "回报", progress: "进度",
  handoff: "交接", plan: "计划审批", canvas: "画布审阅", continuation: "工单续办", mail: "留言",
  group: "机器人群聊", bot: "机器人协作", context: "共同需求", attachment: "工单附件", revision: "退回修改", notice: "其他通知",
} as const;
export type CommunicationKind = keyof typeof COMMUNICATION_KINDS;

/** Attached only by Studio. The item's text is what went to the runtime, never a capability parsed out of chat text. */
export interface CommunicationInput {
  kind: CommunicationKind;
  /** First input can be prepared before the new session has its native ID. */
  id: Id;
  /** Original business message only if a reference replaced part of it. */
  original?: string;
  /** Display fields from the reviewed report. Never inferred from pasted message text. */
  deliveryReturn?: { version: number; by: "user" | "manager" | "chat"; review: string };
  sender?: Id;
  before: number;
  projected: number;
  payload: number;
  digest: string;
  budget: number;
}

export interface CommunicationCounts {
  delivered: number;
  silent: number;
  repeated: number;
  overBudget: number;
  originalChars: number;
  projectedChars: number;
  inputChars: number;
  estimatedInput: number;
  reads: number;
  readChars: number;
  estimatedReads: number;
}

export interface CommunicationStats {
  totals: CommunicationCounts;
  kinds: (CommunicationCounts & { kind: CommunicationKind })[];
  tasks: (CommunicationCounts & { taskId: Id | null; title: string; botId?: Id })[];
  bots: (CommunicationCounts & { botId: Id; name: string; avatar?: string | null; removed?: boolean })[];
  references: (Pick<CommunicationCounts, "reads" | "readChars"> & { kind: CommunicationKind; ref: Id })[];
  duplicates: { kind: CommunicationKind; ref: Id; repeats: number; chars: number }[];
  turns: { linked: number; metered: number; input: number; output: number; cached: number; elapsedMs: number; finished: number; failed: number };
}
