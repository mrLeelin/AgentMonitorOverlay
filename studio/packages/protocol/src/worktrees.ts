import type { Id, Timestamp } from "./entities.js";

export type StudioWorktreeKind = "task" | "fork" | "lead" | "plane" | "unity";
export type StudioWorktreeState = "using" | "ready" | "dirty" | "unmerged" | "blocked";
export type StudioWorktreeRemoval = { id: Id; error?: string };

export interface StudioWorktreeEntry {
  id: Id;
  kind: StudioWorktreeKind;
  name: string;
  workspaceId: Id;
  workspace: string;
  owner: string;
  path: string;
  branch: string | null;
  head: string;
  state: StudioWorktreeState;
  reason: string;
  occupants: { name: string; status: string }[];
  releasedAt: Timestamp | null;
  reclaimAt: Timestamp | null;
  removal?: StudioWorktreeRemoval;
}

export interface WorktreeRoutes {
  "GET /api/worktrees": { req: void; res: StudioWorktreeEntry[] };
  "GET /api/worktrees/removals": { req: void; res: StudioWorktreeRemoval[] };
  "DELETE /api/worktrees/:id": { req: void; res: { ok: true; queued?: true } };
}
