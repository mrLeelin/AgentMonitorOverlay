import type { KvKey } from "./kv-keys.js";

// Keep the persisted names and purge scopes independent of which services a program starts.
export const ORDER_RETENTION = [
  { key: "settings:plane-worktree-retention-days", scope: "global", owner: "store/plane-bot.ts", what: "已接入的 猩球工单专题归档后，保留执行工作树的天数" },
  { key: "settings:unity-frame-retention-days", scope: "global", owner: "store/plane-bot.ts", what: "Unity 工单验收画面保留天数" },
] as const satisfies readonly KvKey[];

export const ORDER_JOBS = [
  { key: "plane-bot.intake-retries", scope: "global", owner: "features/teamtasks/plane-bot-jobs.ts", what: "未创建执行根的 Plane 接单恢复次数，按原请求隔离" },
  { key: "plane-bot.ticket-chat-archive-repaired", scope: "global", owner: "features/teamtasks/plane-bot-jobs.ts", what: "历史猩球工单聊天已完成补归档" },
  { key: "plane-bot.writeback-retry:", scope: "task", owner: "features/teamtasks/plane-bot-jobs.ts", what: "当前人工验收版本的回写恢复次数，重启后保留" },
  { key: "plane-bot.writeback-attempt:", scope: "task", owner: "features/teamtasks/plane-bot-jobs.ts", what: "当前回写的验收版本、录像运行 ID、文件大小和摘要提交阶段，成功后移除" },
  { key: "plane-bot.original-review:", scope: "task", owner: "features/teamtasks/plane-original-review.ts", what: "Plane 原工程验收版本、实测记录及接入恢复凭据" },
  { key: "plane-unity.runs", scope: "global", owner: "features/teamtasks/plane-unity-review.ts", what: "同一项目跨工单的 Unity 验收队列、占用和录像记录" },
] as const satisfies readonly KvKey[];

export const ORDER_TREES = [
  { key: "plane-bot.shared-unity:", scope: "task", owner: "store/plane-bot.ts", what: "新 Unity 工单启用单执行树、受限执行与共享验收" },
  { key: "plane-bot.shared-tree:", scope: "task", owner: "store/plane-bot.ts", what: "工单批准时给总主控建一棵执行树，主控和下级执行卡都在其中" },
  { key: "plane-bot.self-test:", scope: "task", owner: "store/plane-bot.ts", what: "隔离自测任务所属的 猩球工单任务，用于隔离工具权限和回传证据" },
] as const satisfies readonly KvKey[];

export const TEAM_BOARD = [
  { key: "team-board:gorilla-robot", scope: "global", owner: "features/gorilla/board.ts", what: "猩球办公已连接机器人的缓存身份，与本机凭据钥匙摘要绑定" },
  { key: "team-board:reply-settings", scope: "global", owner: "features/teamtasks/service.ts", what: "猩球看板轮询间隔、提问对象和评论合并时间" },
  { key: "team-board:intake-center", scope: "global", owner: "features/teamtasks/intake-center.ts", what: "Studio 自动接单总开关、规则和智能分配范围" },
] as const satisfies readonly KvKey[];

export const TEAM_CHAT = [
  { key: "gorilla.chat.config", scope: "global", owner: "features/gorilla/service.ts", what: "猩球聊天机器人身份、权限与启动配置，连接凭据另存" },
  { key: "gorilla.chat.receipt:", scope: "global", owner: "features/gorilla/service.ts", what: "猩球聊天消息与回复记录，用于去重和恢复发送" },
  { key: "gorilla.chat.watch:", scope: "global", owner: "features/gorilla/chat-watch.ts", what: "按群保存的限时会话监听，停止或更换权限时撤销" },
  { key: "gorilla.chat.mention:", scope: "global", owner: "features/gorilla/chat-watch.ts", what: "监听期间的群提及和引用回复回执，按机器人、群和消息去重" },
] as const satisfies readonly KvKey[];
