export const TEAM_ROLES = {
  scope: ["需求整理", "原委托与本次材料", "范围、未决事项与验收清单。业务问题确认后再交付"],
  design: ["设计", "需求版本与参考资料", "方案、选用版本与保留区域。需要选稿时等待用户明确选择"],
  build: ["实现", "确认的方案与完成标准", "改动、可运行结果、测试与截图，列出依据版本"],
  check: ["独立检查", "实现交付、基准与验收清单", "逐项证据、偏差与具体退回位置，不能自行验收"],
} as const;
export type TeamKind = keyof typeof TEAM_ROLES;
export interface TeamRole {
  testScope?: import("./entities.js").TaskTestScope;
  key: string; kind: TeamKind; candidates: string[]; needs: string[]; input: string; output: string;
  returnTo: string;
}
export interface TeamTemplate { id: string; name: string; roles: TeamRole[]; reviewer: "manager"; final: "user" }
export interface TeamRun {
  name: string; roles: TeamRole[]; operation: string; members: Record<string,string>; write: string[]; request: string;
}
export interface TeamTrace {
  taskId: string; title: string; owner: string; needs: string[]; changed: boolean;
  versions: { id: string; owner: string; basis: string[]; state: string; summary: string; review?: string; verification: string }[];
  correction?: { source: string; check: string; repeat?: boolean };
  recheck?: { check: string; source: string; target?: string; status: string; canStop: boolean };
}
export interface TeamBoard {
  project: string; manager: string; templates: TeamTemplate[]; draft: TeamRole[];
  people: { id: string; name: string; capability: string; available: boolean; avatar?: string | null; profileId?: string; model?: string | null; effort?: string | null }[];
  history: TeamTrace[]; issues?: string[]; revision?: string; receipt?: string;
}
export interface TeamRoutes {
  "POST /api/tasks/:id/team": { req: { action: "board" | "save" | "preview" | "run" | "return" | "stop-recheck"; run?: TeamRun; revision?: string; correction?: TeamTrace["correction"] }; res: TeamBoard };
}
