export type ResourceWaitReason = "occupied" | "reserved" | "checking" | "playing" | "compiling" | "refreshing" | "unsaved" | "claimable" | "offered" | "unknown";

/** Queue identity is (provider, resourceId). No project paths or private inbox messages on the wire. */
export interface ResourceQueueEntry {
  provider: string;
  resourceId: string;
  /** Controls generic display copy. Older entries are verification runs. */
  activity?: "verification" | "build" | "resource";
  label: string;
  projectName: string;
  taskId: string;
  taskTitle: string;
  sessionId: string;
  state: "queued" | "offered" | "acquired" | "failed";
  /** Only queued tickets have a blocker. Position alone does not imply contention. */
  waitReason?: ResourceWaitReason;
  operation?: "compile" | "inspect";
  /** Legacy entries have no trustworthy start time. */
  since?: number;
  position?: number;
  expiresAt?: number;
  failure?: { id: string; reason: string };
}
