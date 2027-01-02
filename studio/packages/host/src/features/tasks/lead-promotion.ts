import type { Id } from "@amo-studio/protocol";
import { Feature } from "../../core/feature.js";
import { HostError } from "../../core/shared.js";

const KEY = "tasks.lead-promotions";
export type LeadPromotionRecord = {
  taskId: Id;
  sourceSessionId: Id;
  summary: string;
  topicTitle?: string;
  oldSessionIds: Id[];
  state: "confirming" | "cancelled" | "pending" | "switching" | "starting" | "done" | "failed";
  sessionId?: Id;
  error?: string;
  retryState?: "pending" | "switching" | "starting";
  local?: {
    workspaceId: Id;
    topicId: Id | null;
    managerTaskId: Id | null;
    messageId: Id;
    proof?: { itemId: Id; revision?: string; evidence: string; confirm: boolean; excerpt?: string };
    routingGroupId?: Id | null;
    previous?: { permission?: string; routingGroupId: Id | null; runtimeRef: string | null };
    handoff?: string;
  };
};

export type LocalPromotion = LeadPromotionRecord & { local: NonNullable<LeadPromotionRecord["local"]> };

function isPendingLocal(entry: LeadPromotionRecord | null): entry is LocalPromotion {
  return !!entry?.local && (entry.state === "pending" || entry.state === "switching" || entry.state === "starting");
}

/** Only explicitly queued local promotions advance automatically. Older records remain available for legacy binding. */
export class TaskLeadPromotion extends Feature {
  status(taskId: Id): LeadPromotionRecord | null {
    return this.records()[taskId] ?? null;
  }

  pendingLocal(taskId: Id): LocalPromotion | null {
    const entry = this.status(taskId);
    return isPendingLocal(entry) ? entry : null;
  }

  assertAvailable(taskId: Id | null): void {
    if (taskId && this.pendingLocal(taskId)?.state === "switching") throw new HostError("conflict", "任务正在切换原会话的主控权限，请稍后继续。");
  }

  localQueue(): LocalPromotion[] {
    return Object.values(this.records()).filter(isPendingLocal);
  }

  save(entry: LeadPromotionRecord): void {
    this.store.setKv(KEY, JSON.stringify({ ...this.records(), [entry.taskId]: entry }));
  }

  completeLegacyBinding(taskId: Id): void {
    const previous = this.status(taskId);
    if (previous && !previous.local && previous.state !== "done") this.save({ ...previous, state: "done" });
  }

  records(): Record<Id, LeadPromotionRecord> {
    return JSON.parse(this.store.getKv(KEY)?.value ?? "{}") as Record<Id, LeadPromotionRecord>;
  }
}
