import type { PlaneUnityBuildTarget, PlaneUnityRun } from "./team-board.js";
import type { UnityMetrics } from "./unity-metrics.js";

export type UnityAcceptanceSource = "team" | "personal";
export type UnityAcceptanceMode = "background" | "foreground";
export interface UnityAcceptanceSettings {
  team: UnityAcceptanceMode;
  personal: UnityAcceptanceMode;
  revision: number;
}
export type UnityControl =
  | { action: "configure"; source: UnityAcceptanceSource; mode: UnityAcceptanceMode; revision: number }
  | { action: "pause" | "resume" }
  | { action: "release"; expected?: { runId?: string; pid?: number; startedAt?: number } }
  | { action: "background" | "cancel" | "stop"; runId: string };

export type UnityConsoleRun = Pick<PlaneUnityRun, "id" | "item" | "commit" | "state" | "mode" | "method" | "editor" | "project" | "buildTarget" | "message" | "timings" | "failureStage" | "reusedFrom" | "image"> & {
  taskId: string;
  source: UnityAcceptanceSource;
  requested: UnityAcceptanceMode;
  actual?: UnityAcceptanceMode;
  /** Requires an explicit local user's decision. */
  needsBackground?: boolean;
  canceled?: boolean;
  ephemeral?: true;
  peakBytes?: number;
  resident?: boolean;
  stage: string;
  queuedAt?: number;
  startedAt?: number;
  finishedAt?: number;
  evidenceDirectory?: string;
};
export interface UnitySummary {
  state: "off" | "idle" | "starting" | "busy" | "paused" | "stopping" | "blocked" | "error";
  paused: boolean;
  waiting: number;
  stage: string;
  memoryBytes?: number;
  cpuPercent?: number;
  pid?: number;
}
/** Local desktop only. Timestamps are Unix milliseconds. */
export interface UnityConsole extends UnitySummary {
  settings: UnityAcceptanceSettings;
  sampledAt: number;
  current?: UnityConsoleRun;
  queue: UnityConsoleRun[];
  history: UnityConsoleRun[];
  metrics?: UnityMetrics;
  editorStartedAt?: number;
  runnerPid?: number;
  editorVersion?: string;
  resident: boolean;
  instance?: { project: string; editor: string; buildTarget?: PlaneUnityBuildTarget; completed: number; idleSince?: number };
  residentReason?: string;
  message?: string;
}
