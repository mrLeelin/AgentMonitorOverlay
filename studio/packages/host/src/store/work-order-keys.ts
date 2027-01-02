import { moduleKeys } from "./module-keys.js";

const platformKeys = moduleKeys("teamPlatform");

// Only identifiers are shared. The platform's secrets never enter the work order database.
export const GORILLA_BOARD_CREDENTIAL = "gorilla-team-board";
export const GORILLA_CHAT_CREDENTIAL = "gorilla-chat";

// Keep the persisted names and purge scopes independent of which services a program starts.
export const TEAM_TASKS_ENABLED_KEY = "settings:team-tasks-enabled";
export const TEAM_BOARD_BADGE_KEY = "settings:team-board-badge";
export const TEAM_SETTINGS = platformKeys([
  { key: TEAM_TASKS_ENABLED_KEY, scope: "global", owner: "store/work-order-keys.ts", what: "团队任务的本机开关，首次使用按已有连接判断" },
  { key: TEAM_BOARD_BADGE_KEY, scope: "global", owner: "features/config/service.ts", what: "左栏团队任务数字角标设置（我的、当前机器人、默认状态与按看板自定义列）" },
  { key: "settings:plane-worktree-retention-days", scope: "global", owner: "store/retention.ts", what: "已接入的 猩球工单专题归档后，保留执行工作树的天数" },
]);

export const ORDER_JOBS = platformKeys([
  { key: "plane-board-return:", scope: "operation", owner: "features/teamtasks/plane-bot-feedback.ts", what: "看板退回的工单和交付版本" },
  { key: "plane-report-submit:", scope: "operation", owner: "features/teamtasks/plane-bot-jobs.ts", what: "本地报告按工单和版本提交的回执" },
  { key: "plane-report-reopen:", scope: "operation", owner: "features/teamtasks/plane-bot-jobs.ts", what: "本地报告按工单和版本重开的回执" },
  { key: "plane-intake-at:", scope: "operation", owner: "features/teamtasks/plane-bot-jobs.ts", what: "按工单登记的接单时间" },
  { key: "plane-delivery-target:", scope: "operation", owner: "features/teamtasks/plane-bot-jobs.ts", what: "工单交付目标" },
  { key: "plane-delivery-push:", scope: "operation", owner: "features/teamtasks/plane-bot-jobs.ts", what: "工单交付版本对应的推送记录" },
  { key: "plane-delivery-repair:", scope: "operation", owner: "features/teamtasks/plane-bot-jobs.ts", what: "按工单保存的交付返工状态" },
  { key: "plane-bot.intake-retries", scope: "global", owner: "features/teamtasks/plane-bot-jobs.ts", what: "未创建执行根的 Plane 接单恢复次数，按原请求隔离" },
  { key: "plane-bot.ticket-chat-archive-repaired", scope: "global", owner: "features/teamtasks/plane-bot-jobs.ts", what: "历史猩球工单聊天已完成补归档" },
  { key: "plane-bot.writeback-retry:", scope: "task", owner: "features/teamtasks/plane-bot-jobs.ts", what: "当前人工验收版本的回写恢复次数，重启后保留" },
  { key: "plane-bot.writeback-attempt:", scope: "task", owner: "features/teamtasks/plane-bot-jobs.ts", what: "当前回写的验收版本、运行 ID、图片格式、文件大小和摘要提交阶段，成功后移除" },
  { key: "plane-bot.original-review:", scope: "task", owner: "features/teamtasks/plane-original-review.ts", what: "Plane 原工程验收版本、实测记录及接入恢复凭据" },
]);

export const ORDER_TREES = platformKeys([
  { key: "plane-bot.shared-unity:", scope: "task", owner: "store/plane-bot.ts", what: "新 Unity 工单启用单执行树、受限执行与共享验收" },
  { key: "plane-bot.shared-tree:", scope: "task", owner: "store/plane-bot.ts", what: "工单批准时给总主控建一棵执行树，主控和下级执行卡都在其中" },
  { key: "plane-bot.self-test:", scope: "task", owner: "store/work-order-identity.ts", what: "隔离自测任务所属的 猩球工单任务，用于隔离工具权限和回传证据" },
]);

export const TEAM_BOARD = platformKeys([
  { key: "team-board:gorilla-robot", scope: "global", owner: "features/gorilla/board.ts", what: "猩球办公已连接机器人的缓存身份，与本机凭据钥匙摘要绑定" },
  { key: "team-board:reply-settings", scope: "global", owner: "features/teamtasks/service.ts", what: "猩球看板轮询间隔、提问对象和评论合并时间" },
  { key: "team-board:intake-center", scope: "global", owner: "features/teamtasks/intake-center.ts", what: "Studio 自动接单总开关、规则和智能分配范围" },
]);

export const TEAM_CHAT = platformKeys([
  { key: "gorilla.chat.config", scope: "global", owner: "features/gorilla/service.ts", what: "猩球聊天机器人身份、权限与启动配置，连接凭据另存" },
  { key: "gorilla.chat.receipt:", scope: "global", owner: "features/gorilla/service.ts", what: "猩球聊天消息与回复记录，用于去重和恢复发送" },
  { key: "gorilla.chat.watch:", scope: "global", owner: "features/gorilla/chat-watch.ts", what: "按群保存的限时会话监听，停止或更换权限时撤销" },
  { key: "gorilla.chat.mention:", scope: "global", owner: "features/gorilla/chat-watch.ts", what: "监听期间的群提及和引用回复回执，按机器人、群和消息去重" },
]);
