import type { Id } from "./entities.js";

export const GORILLA_CHAT_READS = {
  "task-read": { name: "查看任务状态", hint: "查询任务进度和看板列。" },
  "topic-read": { name: "查看专题", hint: "查看专题名称和简介。" },
} as const;

export const GORILLA_CHAT_WRITES = {
  "topic-create": { name: "创建专题", hint: "创建专题并关联到当前授权项目。" },
  "task-create": { name: "新建任务", hint: "在指定项目中创建待办任务。" },
  "task-edit": { name: "修改任务标题和说明", hint: "更新标题或正文。" },
  "task-move": { name: "改变任务状态", hint: "例如将任务从待办移到进行中。" },
  "note-add": { name: "添加任务备注", hint: "给现有任务追加备注。" },
} as const;

export type GorillaChatRead = keyof typeof GORILLA_CHAT_READS;
export type GorillaChatWrite = keyof typeof GORILLA_CHAT_WRITES;
export type GorillaChatWriteMode = "confirm" | "allow";

export interface GorillaProjectPermissions {
  workspaceId: Id;
  read: GorillaChatRead[];
  write: Partial<Record<GorillaChatWrite, GorillaChatWriteMode>>;
}

export interface GorillaChatPolicy {
  botId: Id;
  description: string;
  capabilities: string[];
  audience: "owner" | "everyone";
  projects: GorillaProjectPermissions[];
  rules: string;
}

export interface GorillaChatStatus {
  robot: { name: string } | null;
  policy: GorillaChatPolicy | null;
  state: "unpaired" | "setup" | "paused" | "connecting" | "online" | "reconnect" | "expired";
  startup: boolean;
  ownerSession?: { id: Id; title: string };
  error?: string;
  recent: Array<{ id: string; conversation: string; question: string; reply: string; at: string }>;
  requests: Array<{ id: string; conversation: string; workspace: string; actor?: string; operation: GorillaChatWrite; target: string; change: string }>;
}

export interface GorillaRoutes {
  "GET /api/gorilla/chat": { req: void; res: GorillaChatStatus };
  "POST /api/gorilla/chat/pair": { req: { code: string }; res: GorillaChatStatus };
  "PUT /api/gorilla/chat/policy": { req: GorillaChatPolicy & { expectedPolicy?: GorillaChatPolicy | null }; res: GorillaChatStatus };
  "PUT /api/gorilla/chat/reception": { req: { enabled: boolean }; res: GorillaChatStatus };
  "PUT /api/gorilla/chat/startup": { req: { startup: boolean }; res: GorillaChatStatus };
  "PUT /api/gorilla/chat/binding": { req: { sessionId: Id | null }; res: GorillaChatStatus };
  "POST /api/gorilla/chat/decisions": { req: { eventId: string; approve: boolean }; res: GorillaChatStatus };
}
