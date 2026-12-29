// 旧任务计划保留检查对象及退回关系，供原卡复验和换人校验使用。
export type TeamKind = "scope" | "design" | "build" | "check";
export interface TeamRole {
  testScope?: import("./entities.js").TaskTestScope;
  key: string; kind: TeamKind; candidates: string[]; needs: string[]; input: string; output: string;
  returnTo: string;
}
export interface TeamTrace {
  taskId: string; title: string; owner: string; needs: string[]; changed: boolean;
  versions: { id: string; owner: string; basis: string[]; state: string; summary: string; review?: string; verification: string }[];
  correction?: { source: string; check: string; repeat?: boolean };
  recheck?: { check: string; source: string; target?: string; status: string; canStop: boolean };
}
export interface TeamBoard {
  project: string; manager: string;
  people: { id: string; name: string; avatar?: string | null; }[];
  history: TeamTrace[];
}
export interface TeamRoutes {
  "POST /api/tasks/:id/team": { req: { action: "board" | "return" | "stop-recheck"; correction?: TeamTrace["correction"] }; res: TeamBoard };
}
