import { moduleKeys, type KvKey } from "./module-keys.js";

const unityKeys = moduleKeys("unity");

export const UNITY_RETENTION = unityKeys([
  { key: "settings:unity-frame-retention-days", scope: "global", owner: "store/retention.ts", what: "Unity 验收画面保留天数" },
]);

export const UNITY_REVIEWS = unityKeys([
  { key: "unity.acceptance.placements", scope: "global", owner: "store/review-layout.ts", what: "显式迁移后的后台验收工程位置、回退副本和迁移版本" },
  { key: "unity.acceptance.baselines", scope: "global", owner: "features/unity/auto-baseline.ts", what: "通过校验的 ReFS 验收基准快照与磁盘归属" },
  { key: "unity.acceptance.editor-events", scope: "global", owner: "features/unity/editor-events.ts", what: "最近 512 条后台 Unity 启动、资源等待、复用及退出记录" },
  { key: "unity.acceptance.self-test", scope: "global", owner: "features/unity/self-test.ts", what: "本机自检批次、清理登记和最近一次检查结果" },
  { key: "plane-unity.runs", scope: "global", owner: "store/review-layout.ts", what: "本地任务和工单共用的 Unity 验收队列、占用和图片证据" },
  { key: "unity.acceptance.storage", scope: "global", owner: "store/review-layout.ts", what: "Unity 验收插件数据根布局，保留原有验收树和证据的位置" },
  { key: "unity.acceptance.settings", scope: "global", owner: "store/review-layout.ts", what: "个人任务和团队工单各自的 Unity 验收方式和共用的后台工程卷" },
  { key: "unity.acceptance.standby", scope: "global", owner: "features/unity/acceptance-settings.ts", what: "本机后台 Unity 常驻选择和隔离工程标识" },
  { key: "unity.acceptance.paused", scope: "global", owner: "features/unity/acceptance-settings.ts", what: "后台 Unity 暂停接单状态" },
  { key: "unity.acceptance.snapshots", scope: "global", owner: "features/unity/working-snapshot-leases.ts", what: "本地 Unity 个人快照尚未释放的 Git 专用引用" },
]);

// The generic resource history and editor-specific state have different owners and lifetimes.
export const EDITOR_STATE = unityKeys([
  { key: "unity-editor-slots", scope: "global", owner: "features/unity/editmode/unity-editor-slot.ts", what: "共享 Unity Editor 排队、占用和唤醒记录" },
  { key: "unity-editor-recovery", scope: "global", owner: "features/unity/editmode/unity-editor-slot.ts", what: "异常交还后尚待核对的工程摘要" },
]);

export const RESOURCE_HISTORY = [
  { key: "editor-receipts:", scope: "task", owner: "features/verification/resource-receipts.ts", what: "每个任务按工具保留最近 16 份已交还的验证回执" },
  { key: "editor-usage.v1", scope: "global", owner: "features/verification/editor-usage.ts", what: "原项目编辑器最近 1024 次排队、占用和实测回报耗时，按引擎与工程摘要区分" },
] as const satisfies readonly KvKey[];
