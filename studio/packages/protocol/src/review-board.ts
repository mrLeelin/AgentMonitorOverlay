export interface TaskPatchSource { taskId: string; title: string; sessionId: string; itemId: string }
export interface TaskPatchPart {
  path: string; line: number; patch: string;
  status: "mine" | "other" | "overlap" | "unknown" | "stale" | "missing" | "staged" | "unstaged" | "record";
  sources: TaskPatchSource[];
  selectable?: string;
}
export interface TaskRehearsal {
  head: string; branch: string; root: string; unchanged: boolean;
  parts: TaskPatchPart[];
  revision?: string;
}
export interface ReviewImage {
  id: string; title: string; width: number; height: number;
  origin?: string;
  viewport?: string;
  selected?: boolean;
}
export interface RegionNote {
  id: string; image: string; role: "adopt" | "refer" | "keep";
  x: number; y: number; width: number; height: number;
  note: string; expected: string;
  checks: Record<string, "done" | "different" | "unclear">;
}
export interface ReviewBoard {
  images: ReviewImage[]; regions: RegionNote[];
  base: string; candidate: string;
}
export interface ReviewBoardState {
  board: ReviewBoard; revision: string;
  pending?: string;
  title: string;
}
export interface SelectionRequest {
  task: string; worktree?: string; revision: string; selected: string[]; message: string; confirm?: string;
}
export interface SelectionResult { patch: string; token: string; commit?: string; verified?: boolean }
export interface ReviewBoardRoutes {
  "POST /api/workspaces/:id/git/selection": { req: SelectionRequest; res: SelectionResult };
  "GET /api/workspaces/:id/git/rehearsal": { req: void; res: TaskRehearsal };
  "POST /api/workspaces/:id/visual-review": { req: { taskId?: string; revision?: string; board?: ReviewBoard }; res: ReviewBoardState };
  "POST /api/workspaces/:id/visual-return": { req: { taskId: string; resultId: string; revision: string; regionIds: string[]; preview?: string }; res: { text: string; returned: boolean; token: string; images: string[] } };
}

/** Geometric overlap in normalized image coordinates. Compatibility depends on the reviewer's full requirements. */
export function regionCollision(a: RegionNote, b: RegionNote, images: ReviewImage[]) {
  const first = images.find(i => i.id === a.image), second = images.find(i => i.id === b.image);
  if (!first || !second || a.id === b.id) return false;
  return a.x / first.width < (b.x + b.width) / second.width && b.x / second.width < (a.x + a.width) / first.width &&
    a.y / first.height < (b.y + b.height) / second.height && b.y / second.height < (a.y + a.height) / first.height;
}
export const REGION_ROLES = { adopt: "采用", refer: "参考", keep: "保持" } as const;
export const REGION_CHECKS = { done: "已处理", different: "仍有偏差", unclear: "无法核对" } as const;
