import { z } from "zod";
import { PLANE_UNITY_BUILD_TARGETS, type PlaneUnityBuildTarget } from "@amo-studio/protocol";
import type { SharedUnityReviews, UnityReviewRun } from "./shared-review.js";
export type { UnityCandidate } from "./shared-review.js";

export type TaskVerificationInput = { action: "status" } |
  { action: "log"; runId?: string; file?: "log" | "nunit" | "capture" | "frame-index"; offset?: number; limit?: number; tail?: boolean; query?: string } |
  { action: "start"; method: string; seconds?: number; buildTarget?: PlaneUnityBuildTarget };

export interface OrderReview {
  current(run: UnityReviewRun): boolean;
  changed(id: string): void;
  enabled(): boolean;
}

/** An order may inspect and submit candidates. Only the Host owns recovery, cleanup and shutdown. */
export type OrderReviews = Pick<SharedUnityReviews,
  "proof" | "view" | "enqueue" | "latestRun" | "failedBotRun" | "failedBotRuns" | "validateRepairFiles" |
  "hasRepairChange" | "sameTreeFailedRun" | "botEditor" | "botOutcome" | "readRunLog" | "record" | "media">;
export interface OrderVerification {
  readonly reviews: OrderReviews;
  connect(callbacks: OrderReview): void;
}

// The two tools share validation without importing each other's MCP handlers.
export const verification = z.object({
  action: z.enum(["status", "start", "report", "log", "correct-repair-paths"]),
  method: z.string().trim().max(250).optional().describe("Unity Editor entry point, or UnityTests.PlayMode.<fully qualified test method> for a PlayMode test that exports a 15 fps frame sequence."),
  seconds: z.number().int().min(3).max(600).optional().describe("Recording duration in seconds, after the game is ready."),
  buildTarget: z.enum(Object.keys(PLANE_UNITY_BUILD_TARGETS) as [PlaneUnityBuildTarget, ...PlaneUnityBuildTarget[]]).optional()
    .describe("If omitted, Studio uses the original project's saved active build target when it can read it."),
  runId: z.uuid().optional(),
  passed: z.boolean().optional(),
  verdict: z.string().trim().min(1).max(4000).optional(),
  repairPaths: z.array(z.string().trim().min(1).max(500)).max(32).optional()
    .describe("For a failed report or correct-repair-paths: existing files in the failed run's frozen Git commit. Use exact repository-relative paths returned by git ls-tree."),
  newRepairPaths: z.array(z.string().trim().min(1).max(500)).max(32).optional()
    .describe("For a failed report or correct-repair-paths: repository-relative files that did not exist in the failed commit and must be added."),
  file: z.enum(["log", "nunit", "capture", "frame-index"]).optional().describe("For action=log: evidence file to inspect (default: log for editor.log; nunit for tests.xml)."),
  offset: z.number().int().min(0).max(999_999_999).optional().describe("For action=log: byte offset to read from. Omit with tail=true (default) to inspect the tail of the file."),
  limit: z.number().int().min(256).max(32_000).optional().describe("For action=log: max characters to return (default 12000)."),
  tail: z.boolean().optional().describe("For action=log: when true (default if offset and query are omitted), read from the end of the file."),
  query: z.string().trim().min(1).max(200).optional().describe("For action=log: case-insensitive substring filter returning matching lines with line numbers."),
});
