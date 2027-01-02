/** Topic-scoped evidence. Machine suggestions never change the formal workflow. */
export type MemoryKind = "decision" | "lesson" | "progress" | "question" | "candidate";
export interface TopicMemoryEntry {
  id: number;
  kind: MemoryKind;
  text: string;
  at: string;
  source: "manual" | "user" | "agent" | "decision" | "result" | "task" | "suggestion";
  taskId: string | null;
  taskTitle: string | null;
  sessionId: string | null;
  itemId: string | null;
  ref: string;
  pinned: boolean;
  confirmed: boolean;
  current: boolean;
  conflict: boolean;
  evidence: string;
}

export interface TopicMemoryOptions {
  intervalMinutes: number;
  profileId: string | null;
  model: string | null;
  effort?: string | null;
}
export interface TopicMemoryPreferences extends TopicMemoryOptions {
  inherited: boolean;
}
export interface TopicMemoryView extends TopicMemoryPreferences {
  entries: TopicMemoryEntry[];
  more: boolean;
  pending: number;
  oldest: string | null;
  checked: string | null;
  lastError: string | null;
  paused: boolean;
  running: boolean;
}

export type TopicMemoryQuery = { q?: string; history?: boolean; offset?: number; kind?: MemoryKind };
export type TopicMemoryAction =
  | { action: "add"; text: string; kind: MemoryKind }
  | { action: "edit"; id: number; text: string; kind: MemoryKind }
  | { action: "pin"; id: number; pinned: boolean }
  | { action: "delete" | "confirm"; id: number }
  | { action: "settings"; paused?: boolean; profileId?: string | null }
  | { action: "run" }
  | { action: "backfill"; days: number };
