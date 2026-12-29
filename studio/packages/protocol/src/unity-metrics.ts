/** Sampled by the local Host. Missing counters are unavailable, never an implicit zero. */
export interface UnityUsage {
  privateWorkingSetBytes?: number;
  workingSetBytes?: number;
  /** Private committed virtual memory, distinct from physical working set. */
  privateBytes?: number;
  /** Normalized against all logical processors, in [0, 100]. */
  cpuPercent?: number;
  readBytesPerSecond?: number;
  writeBytesPerSecond?: number;
  gpuPercent?: number;
  gpuBytes?: number;
}

export interface UnityProcessUsage extends UnityUsage {
  pid: number;
  startedAt: number;
  name: string;
  role: "editor" | "import" | "compiler" | "encoder" | "packages";
}

export interface UnityUsagePoint extends UnityUsage {
  /** Unix milliseconds. */
  sampledAt: number;
}

export interface UnityMetrics extends UnityUsagePoint {
  /** Set when the most recent successful sample is out of date. */
  stale: boolean;
  /** Highest sampled sum of concurrent private working sets. */
  peakBytes?: number;
  runPeakBytes?: number;
  availableBytes?: number;
  commitAvailableBytes?: number;
  freeDiskBytes?: number;
  processes: UnityProcessUsage[];
  /** Includes the current point, oldest first. */
  history: UnityUsagePoint[];
}
