import type { Id, ResourceQueueEntry, SessionItem } from "@amo-studio/protocol";

export type ReuseScope = { entry: string; sampleVersion: string; environment: string };
export type Sample = { input: string; expected: string; display: string };
export type Run = { sameDisplayReason?: string; planDigest?: string; id: string; version?: string; context?: string; passed?: boolean; samples?: Sample[] };
export type Receipt = { provider?: string; resourceId?: string; project: string; assignment: string; method: string; scope: ReuseScope; run: Run; sessionId: Id };

export type ResourcePolicy = {
  guide?: import("./verification-guides.js").VerificationGuide;
  provider: string; label: string; activity?: ResourceQueueEntry["activity"]; queueKey: string; recoveryKey?: string; wakePrefix?: string;
  lifetime: "turn" | "session"; legacyReceipts?: boolean;
  resolve(root: string, hint?: string): string;
  wake(projectName: string): string;
  queued?: string;
};

/** The task system and the verification provider share this contract. Neither side imports the other. */
export interface ResourceEndpoint {
  readonly provider: string;
  readonly wakePrefix: string;
  readonly policy: ResourcePolicy;
  version?: (project: string) => string | undefined;
  basis?: (taskId: Id) => string;
  watch(): void;
  stop?(): void | Promise<void>;
  validateMessage(item: SessionItem): void;
  holdsTask(taskId: Id): boolean;
  entries(): ResourceQueueEntry[];
  retry(failureId: string): void;
  cancelFailure(failureId: string): Id;
  checkReceipt(taskId: Id, sessionId: Id, runId: string, entry?: string): Receipt;
}
