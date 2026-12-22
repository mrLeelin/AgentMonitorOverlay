/** Queue identity is (provider, resourceId). No project paths or private inbox messages on the wire. */
export interface ResourceQueueEntry {
  provider: string;
  resourceId: string;
  label: string;
  projectName: string;
  taskId: string;
  taskTitle: string;
  sessionId: string;
  state: "queued" | "offered" | "acquired" | "failed";
  /** Legacy entries have no trustworthy start time. */
  since?: number;
  position?: number;
  expiresAt?: number;
  failure?: { id: string; reason: string };
}
