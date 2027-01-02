import type { Id } from "./entities.js";

export const GORILLA_CHAT_READS = {
  "markdown-read": { name: "读取方案文档", hint: "读取项目内的当前 Markdown 文档（含未提交内容），无需手动指定路径。" },
  "task-read": { name: "查看任务状态", hint: "查询任务进度和看板列。" },
  "task-detail": { name: "读取任务说明", hint: "读取指定任务的说明和备注。" },
  "topic-read": { name: "查看专题", hint: "查看专题名称和简介。" },
  "topic-doc-read": { name: "读取专题文档", hint: "查看指定专题中的 Studio 文档。" },
  "file-search": { name: "查找仓库文件", hint: "查找项目当前 Git 提交中的文件路径。" },
  "file-read": { name: "读取仓库文件", hint: "读取授权目录内已提交的文本文件，包括协议文件。" },
  "git-history": { name: "查看 Git 历史", hint: "查看当前分支近期的提交记录。" },
} as const;

export const GORILLA_CHAT_WRITES = {
  "markdown-write": { name: "自动整理与更新文档", hint: "须开启读取方案文档。对话讨论时自动整理或更新项目文档，不允许删除或修改指令文件。" },
  "bot-consult": { name: "咨询本地 Bot 评审", hint: "仅主人私聊，将问题和指定文档交给选中的 Bot 各评审一轮，不启动任务。" },
  "topic-create": { name: "创建专题", hint: "创建专题并关联到当前授权项目。" },
  "task-create": { name: "新建任务", hint: "在指定项目中创建待办任务。" },
  "task-edit": { name: "修改任务标题和说明", hint: "更新标题或正文。" },
  "task-move": { name: "改变任务状态", hint: "例如将任务从待办移到进行中。" },
  "note-add": { name: "添加任务备注", hint: "给现有任务追加备注。" },
  "task-assign": { name: "把任务交给 Bot", hint: "给本地执行任务更换持卡 Bot。会自动开工的指派还需授权「启动本地执行任务」，每次都要确认。" },
  "task-run": { name: "启动本地执行任务", hint: "在项目里启动已选 Bot，使用它的 Studio 工具权限。每次都要确认。" },
  "task-delete": { name: "删除已归档任务", hint: "永久删除已归档任务和关联会话，每次都要在 Studio 确认。" },
  "file-send": { name: "回复时发送文件", hint: "把授权目录内已提交的兼容文件作为附件发回原对话。" },
} as const;

export type GorillaChatRead = keyof typeof GORILLA_CHAT_READS;
export type GorillaChatWrite = keyof typeof GORILLA_CHAT_WRITES;
export type GorillaChatWriteMode = "confirm" | "allow";

export interface GorillaProjectPermissions {
  workspaceId: Id;
  read: GorillaChatRead[];
  write: Partial<Record<GorillaChatWrite, GorillaChatWriteMode>>;
  fileRoots?: string[];
  docRoots?: string[];
  consultBotIds?: Id[];
  privateOnly?: boolean;
}

export interface GorillaChatGroup { id: string; name?: string }

export interface GorillaChatPolicy {
  botId: Id;
  description: string;
  capabilities: string[];
  audience: "owner" | "everyone";
  groupAccess?: "off" | "selected";
  groupIds?: string[];
  sendGroupMessage?: GorillaChatWriteMode;
  readChatAttachments?: boolean;
  readGroupHistory?: boolean;
  webSearch?: boolean;
  projects: GorillaProjectPermissions[];
  rules: string;
}

export interface GorillaChatStatus {
  robot: { name: string } | null;
  policy: GorillaChatPolicy | null;
  state: "unpaired" | "setup" | "paused" | "connecting" | "online" | "reconnect" | "expired";
  startup: boolean;
  ownerSession?: { id: Id; title: string };
  groups?: GorillaChatGroup[];
  error?: string;
  recent: Array<{ id: string; conversation: string; question: string; reply: string; at: string }>;
  requests: Array<{ id: string; conversation: string; workspace: string; actor?: string; actorTag?: string; canApprove: boolean; approvalIssue?: string;
    operation: GorillaChatWrite | "group-send"; target: string; change: string }>;
}

export interface GorillaRoutes {
  "GET /api/gorilla/chat/attention": { req: void; res: Pick<GorillaChatStatus["requests"][number], "id" | "operation" | "workspace" | "target">[] };
  "GET /api/gorilla/chat": { req: void; res: GorillaChatStatus };
  "POST /api/gorilla/chat/pair": { req: { code: string }; res: GorillaChatStatus };
  "PUT /api/gorilla/chat/policy": { req: GorillaChatPolicy & { expectedPolicy?: GorillaChatPolicy | null }; res: GorillaChatStatus };
  "PUT /api/gorilla/chat/reception": { req: { enabled: boolean }; res: GorillaChatStatus };
  "PUT /api/gorilla/chat/startup": { req: { startup: boolean }; res: GorillaChatStatus };
  "PUT /api/gorilla/chat/binding": { req: { sessionId: Id | null }; res: GorillaChatStatus };
  "POST /api/gorilla/chat/decisions": { req: { eventId: string; approve: boolean }; res: GorillaChatStatus };
}
