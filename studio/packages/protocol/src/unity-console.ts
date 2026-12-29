import type { PlaneUnityBuildTarget, PlaneUnityRun } from "./team-board.js";
import type { UnityMetrics } from "./unity-metrics.js";

export type UnityAcceptanceSource = "team" | "personal";
export type UnityAcceptanceMode = "background" | "foreground";
export type UnityRefsVolume = import("./internal-plugins.js").RefsVolume;
export interface UnityAcceptanceSettings {
  refs?: UnityRefsVolume;
  storageError?: string;
  autoBaseline?: true;
  team: UnityAcceptanceMode;
  personal: UnityAcceptanceMode;
  revision: number;
}
export interface UnityBaselineStatus {
  canRebuild?: boolean;
  key: string;
  name: string;
  phase: "waiting" | "building" | "ready" | "failed" | "invalid";
  message: string;
  commit?: string;
  version?: string;
  createdAt?: number;
}
/** Local desktop preference. A missing projectKey follows the latest managed checkout. */
export interface UnityStandbyPreference {
  enabled: boolean;
  projectKey?: string;
  revision: number;
}
export interface UnityStandbyStatus extends UnityStandbyPreference {
  projects: { key: string; name: string; source: string; buildTarget?: PlaneUnityBuildTarget; noGraphics?: true; commit: string }[];
  phase: "off" | "waiting" | "starting" | "ready" | "retrying" | "blocked" | "releasing";
  message?: string;
  retryAt?: number;
  readySince?: number;
  lastExit?: { at: number; reason: string };
}
export type UnitySelfTestScenario = "startup" | "repeat" | "visual" | "failure" | "long" | "full";
export interface UnitySelfTest {
  id: string;
  scenario: UnitySelfTestScenario;
  state: "preparing" | "running" | "paused" | "passed" | "failed" | "canceled";
  message: string;
  total: number;
  completed: number;
  directory: string;
  steps: { name: string; state: "running" | "passed" | "failed" | "canceled"; pid?: number; elapsedMs?: number; message?: string; imagePath?: string; imageDataUrl?: string }[];
}
export interface UnityMoveEditor {
  pid: number;
  deadlineAt: number;
  logUpdatedAt?: number;
  activity?: string;
  activityAt?: number;
  imports?: number;
}
export interface UnityRelocation {
  key: string;
  name: string;
  source: string;
  current: string;
  target?: string;
  volume?: string;
  backup?: string;
  backupKey?: string;
  revision: number;
  blocked?: string;
  phase?: string;
  /** Approximate stage weights. Only copiedBytes / totalBytes measure actual data transfer. */
  progress?: {
    percent: number; phaseStartedAt?: number; copiedBytes?: number; totalBytes?: number;
    steps?: { label: string; startedAt: number }[];
    finishedAt?: number;
    editor?: UnityMoveEditor;
  };
  message?: string;
  failed?: boolean;
}
export type UnityControl =
  | { action: "relocate"; key: string; revision: number; volume?: string }
  | { action: "remove-backup"; key: string; revision: number; backupKey: string }
  | { action: "auto-baseline"; enabled: boolean; revision: number; volume: string }
  | { action: "rebuild-baseline"; key: string; revision: number; volume: string }
  | ({ action: "standby" } & UnityStandbyPreference)
  | { action: "retry-standby"; revision: number }
  | { action: "self-test"; scenario: UnitySelfTestScenario; previousId?: string }
  | { action: "clean-self-test"; id: string }
  | { action: "configure"; source: UnityAcceptanceSource; mode: UnityAcceptanceMode; revision: number }
  | { action: "pause" | "resume" }
  | { action: "release"; expected?: { runId?: string; pid?: number; startedAt?: number } }
  | { action: "background" | "cancel" | "stop"; runId: string };

export type UnityConsoleRun = Pick<PlaneUnityRun, "id" | "item" | "commit" | "state" | "mode" | "method" | "editor" | "project" | "buildTarget" | "message" | "timings" | "failureStage" | "reusedFrom" | "image"> & {
  report?: PlaneUnityRun["report"];
  accounting?: PlaneUnityRun["accounting"];
  warmup?: PlaneUnityRun["warmup"];
  warmupDirectory?: string;
  taskId: string;
  selfTest?: boolean;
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
export interface UnityRunDetail {
  report: NonNullable<PlaneUnityRun["report"]>;
  historical?: boolean;
  pictures: { label: string; diagnostic?: boolean }[];
  checks: { index: number; passed: boolean; observed: string }[];
  files: ("nunit" | "log" | "frame-index")[];
}
export interface UnitySummary {
  stoppingPlugin?: true;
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
  relocations?: UnityRelocation[];
  baselines?: UnityBaselineStatus[];
  standby?: UnityStandbyStatus;
  selfTest?: UnitySelfTest;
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
