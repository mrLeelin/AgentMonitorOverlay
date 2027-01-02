export const CHECK_TRIGGERS = { delivery: "新版本交付", screen: "界面改动缺截图", failures: "连续失败", parallel: "并行修改" } as const;
export const CHECK_MODES = { remind: "仅提醒", analyze: "自动分析", propose: "生成待确认方案", execute: "授权执行" } as const;
export type CheckTrigger = keyof typeof CHECK_TRIGGERS;
export type CheckMode = keyof typeof CHECK_MODES;
export type CheckRule = { trigger: CheckTrigger; mode: CheckMode; instruction?: string; readOnly?: boolean; enabled: boolean; screenModel?: true };
export interface CheckLine {
  title: string; detail: string; state: "通过" | "有问题" | "未验证";
  supplement?: { reason?: string; image?: string; description?: string };
}
export interface WorkCheck {
  id: string; key: string; taskId: string; workspaceId: string; title: string; project: string; botId: string; bot: string;
  owner: string; ownerId?: string; impact: string[]; trigger: CheckTrigger; mode: CheckMode; at?: string; resultId?: string;
  lines: CheckLine[]; proposal?: string; seen?: boolean; resolvedAt?: string; executionTaskId?: string;
  dispatch?: "queued" | "started" | "blocked"; related?: { taskId: string; title: string }[];
}
export interface CheckBoard {
  rules: CheckRule[]; events: WorkCheck[]; daily: boolean; revision: string;
  /** Accessible active rules are listed even before their first event. */
  scheduled?: { taskId: string; title: string; project: string; trigger: CheckTrigger; mode: CheckMode }[];
}
export interface CheckScope { botId: string; taskId?: string }
export type CheckChange = CheckScope & { revision: string } & (
  | { action: "daily"; enabled: boolean }
  | { action: "rule"; rule: CheckRule; authorize?: boolean }
  | { action: "seen" | "resolve" | "confirm"; eventId: string }
  | { action: "supplement"; eventId: string; line: number; reason?: string; image?: string; description?: string }
);
export interface BotCheckRoutes {
  "GET /api/bot-checks": { req: void; res: WorkCheck[] };
  "POST /api/bot-checks/board": { req: CheckScope; res: CheckBoard };
  "POST /api/bot-checks/change": { req: CheckChange; res: CheckBoard };
}
