import type { KvKey } from "./kv-keys.js";

export const UNITY_RETENTION = [
  { key: "settings:unity-frame-retention-days", scope: "global", owner: "store/retention.ts", what: "Unity 验收画面保留天数" },
] as const satisfies readonly KvKey[];

export const UNITY_REVIEWS = [
  { key: "plane-unity.runs", scope: "global", owner: "store/review-checkouts.ts", what: "本地任务和工单共用的 Unity 验收队列、占用和录像记录" },
] as const satisfies readonly KvKey[];

// The generic resource history and editor-specific state have different owners and lifetimes.
export const EDITOR_STATE = [
  { key: "unity-editor-slots", scope: "global", owner: "features/unity/editmode/unity-editor-slot.ts", what: "共享 Unity Editor 排队、占用和唤醒记录" },
  { key: "unity-editor-recovery", scope: "global", owner: "features/unity/editmode/unity-editor-slot.ts", what: "异常交还后尚待核对的工程摘要" },
] as const satisfies readonly KvKey[];

export const RESOURCE_HISTORY = [
  { key: "editor-receipts:", scope: "task", owner: "features/verification/resource-receipts.ts", what: "每个任务按工具保留最近 16 份已交还的验证回执" },
  { key: "editor-usage.v1", scope: "global", owner: "features/verification/editor-usage.ts", what: "原项目编辑器最近 1024 次排队、占用和实测回报耗时，按引擎与工程摘要区分" },
] as const satisfies readonly KvKey[];
