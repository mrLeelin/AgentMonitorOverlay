export type Channel = "stable" | "test";
export type ToolId = "studio" | "reviewer" | "notes";
export const names = { studio: "AMO Studio", reviewer: "AMO Reviewer", notes: "AMO Notes" } as const;
export interface UpdateProgress {
  phase: "manifest" | "package" | "unpacking" | "verifying" | "switching" | "backup";
  done: number;
  total: number;
}
export interface UpdateView {
  id: ToolId;
  repository: string;
  channel: Channel;
  state: "idle" | "checking" | "online" | "offline";
  checkedAt: number;
  installed: string | null;
  available: string | null;
  notes: string;
  rollback: string | null;
  error: string | null;
  progress: UpdateProgress | null;
  restart: boolean;
  /** Verified release assets on disk. The installed version has not changed. */
  downloaded?: string;
  dismissed?: string;
}
export type UpdateAction = { action: "dismiss"; version: string; channel: Channel } | { action: "check" } | { action: "channel"; channel: Channel } |
  { action: "install" | "apply" | "rollback" | "restart" | "open"; version: string };

/** 0.9.10 > 0.9.9; a pre-release (0.9.1-beta) sorts before its release. */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const [core = "", pre = ""] = v.split(/-(.*)/s, 2);
    return { nums: core.split(".").map((n) => Number.parseInt(n, 10) || 0), pre };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre < y.pre ? -1 : 1;
}
