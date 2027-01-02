import type { UnityTestPlan, PlaneReviewEvidence, PlaneUnityBuildTarget, PlaneUnityEvidenceFile, PlaneUnityReview, PlaneUnityReviewInput, PlaneUnityRun } from "@amo-studio/protocol";

export type UnityCandidate = { jobId: string; taskId: string; path: string; base: string; item: string; resultId: string; commit: string; submittedAt?: string;
  executionSessionId?: string; workspaceId?: string; freezeMs?: number; unityTestSource?: string; orderTestAssembly?: string; logicOnly?: true };

export type UnityFailureCategory = "compile" | "environment" | "nunit" | "unknown";
export type UnityFailureDiagnostics = {
  category: UnityFailureCategory;
  summary: string;
  details: string[];
};

type RunLogInput = { runId?: string; file?: "log" | "nunit" | "capture" | "frame-index"; offset?: number; limit?: number; tail?: boolean; query?: string };
export type RunLogPage = { totalBytes: number; offset: number; nextOffset: number | null; truncated: boolean; content: string; matchedLines?: number };
export type TaskVerificationInput = { action: "status" } | ({ action: "log" } & RunLogInput) |
  (UnityTestPlan & { action: "start"; method: string; seconds?: number; buildTarget?: PlaneUnityBuildTarget; playModeFile?: string });

/** A platform needs only the identity of a run to check the current order, never the queue's private state. */
export interface OrderReview {
  current(run: Pick<UnityCandidate, "jobId" | "taskId" | "path" | "resultId" | "commit"> & { base?: string }): boolean;
  changed(id: string): void;
  shareable?(run: Pick<UnityCandidate, "jobId" | "taskId" | "resultId" | "commit" | "workspaceId"> & { id: string }): boolean;
  /** A queue view invalidation only. Only the final result can wake the lead. */
  progress?(id: string): void;
  enabled(): boolean;
}

/** Implemented by a verification provider. Recovery, cleanup and shutdown stay with the Host. */
export interface OrderReviews {
  prepareWorker?(workspaceId: string, path: string, base: string): void;
  /** Bind an existing, sealed team run once, without copying evidence or changing its commit. */
  bindCandidate(candidate: UnityCandidate, candidateId: string, runId: string, method: string, checks: number): boolean;
  proof(candidate: Omit<UnityCandidate, "path" | "item" | "base">, deliveryRunId?: string): PlaneReviewEvidence | undefined;
  view(candidate: UnityCandidate): PlaneUnityReview | undefined;
  enqueue(candidate: UnityCandidate, input: PlaneUnityReviewInput, automated?: true, expectedChecks?: number, mode?: PlaneUnityRun["mode"]): string;
  latestRun(jobId: string, taskId: string, resultId: string, commit?: string): PlaneUnityRun | undefined;
  failedBotRun(jobId: string, taskId: string, runId: string): PlaneUnityRun | undefined;
  failedBotRuns(candidate: UnityCandidate, method: string): PlaneUnityRun[];
  validateRepairFiles(candidate: UnityCandidate, paths: readonly string[], newPaths: readonly string[]): void;
  hasRepairChange(candidate: UnityCandidate, failedCommit: string, paths: readonly string[]): boolean;
  sameTreeFailedRun(candidate: UnityCandidate, method?: string): Pick<PlaneUnityRun, "id" | "resultId" | "commit" | "method"> | undefined;
  botEditor(candidate: UnityCandidate): string;
  botOutcome(candidate: UnityCandidate): Promise<(PlaneUnityRun & {
    checks: { index: number; passed: boolean; observed: string }[]; complete: boolean; diagnostics?: UnityFailureDiagnostics; frameCount?: number; screenshotPaths?: string[];
    diagnosticPaths?: string[]; protocolError?: string;
  }) | undefined>;
  readRunLog(candidate: Pick<UnityCandidate, "jobId" | "taskId" | "resultId" | "commit" | "executionSessionId">, input: RunLogInput):
    Promise<RunLogPage & Pick<PlaneUnityRun, "resultId" | "commit" | "state"> & { runId: string; file: NonNullable<RunLogInput["file"]> }>;
  record(taskId: string, runId: string): Promise<void>;
  deliveryScreenshots(taskId: string, runId: string): Promise<{ path: string; size: number; label: string; sha256: string }[]>;
  matchesDeliveryMedia(candidate: UnityCandidate, runId: string, format: "png" | "gif", entries?: { label: string; sha256: string }[]): boolean;
  media(taskId: string, runId: string, kind: "image" | "video" | "log" | "capture" | PlaneUnityEvidenceFile): { path: string; size: number };
}

export interface OrderVerification {
  readonly reviews: OrderReviews;
  pendingOrders?(): boolean;
  resumeOrders?(): void;
  connect(callbacks: OrderReview): void;
}
