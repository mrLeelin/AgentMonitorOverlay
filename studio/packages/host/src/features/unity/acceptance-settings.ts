import { z } from "zod";
import type { UnityAcceptanceSettings, UnityAcceptanceSource, UnityControl, UnityStandbyPreference } from "@amo-studio/protocol";
import { assignedVolume } from "../../plugins/refs-storage.js";
import { HostError } from "../../core/shared.js";
import { UnityRecordError } from "../../store/review-checkouts.js";
import { REVIEW_SETTINGS_KEY as settingsKey } from "../../store/review-layout.js";
import type { Store } from "../../store/store.js";
import { isOrderOwnedTask } from "../../store/work-order-identity.js";

const pausedKey = "unity.acceptance.paused";
const standbyKey = "unity.acceptance.standby";
const mode = z.enum(["background", "foreground"]);
const revision = z.number().int().nonnegative();
const volume = z.string().regex(/^[a-f0-9]{64}$/);
const preferences = z.strictObject({ team: mode, personal: mode, revision, autoBaseline: z.literal(true).optional(),
  refs: z.strictObject({ drive: z.string().regex(/^[A-Z]$/), id: volume, serial: z.string().regex(/^[0-9]{1,20}$/) }).optional() })
  .refine(value => !value.autoBaseline || !!value.refs);
const standby = z.strictObject({ enabled: z.boolean(), projectKey: z.string().regex(/^[0-9a-f]{24}$/).optional(), revision });
export const selfTestScenario = z.enum(["startup", "repeat", "visual", "failure", "long", "full"]);
export const unityControlSchema = z.union([
  z.strictObject({ action: z.literal("relocate"), key: z.string().regex(/^[a-f0-9]{24}$/), revision, volume: volume.optional() }),
  z.strictObject({ action: z.literal("remove-backup"), key: z.string().regex(/^[a-f0-9]{24}$/), revision, backupKey: z.string().regex(/^[a-f0-9]{24}$/) }),
  z.strictObject({ action: z.literal("auto-baseline"), enabled: z.boolean(), revision, volume }),
  z.strictObject({ action: z.literal("rebuild-baseline"), key: z.string().regex(/^[a-f0-9]{24}$/), revision, volume }),
  standby.extend({ action: z.literal("standby") }),
  z.strictObject({ action: z.literal("retry-standby"), revision }),
  z.strictObject({ action: z.literal("self-test"), scenario: selfTestScenario, previousId: z.string().uuid().optional() }),
  z.strictObject({ action: z.literal("clean-self-test"), id: z.string().uuid() }),
  z.strictObject({ action: z.literal("configure"), source: z.enum(["team", "personal"]), mode, revision }),
  z.strictObject({ action: z.enum(["pause", "resume"]) }),
  z.strictObject({ action: z.literal("release"), expected: z.strictObject({
    runId: z.string().min(1).max(128).optional(), pid: z.number().int().positive().optional(), startedAt: z.number().int().positive().optional(),
  }).refine(expected => !!expected.runId || !!expected.pid).optional() }),
  z.strictObject({ action: z.enum(["cancel", "background", "stop"]), runId: z.string().min(1).max(128) }),
]);

export function standbyPreference(store: Store): UnityStandbyPreference {
  const record = store.getKv(standbyKey);
  if (!record) return { enabled: false, revision: 0 };
  try { return standby.parse(JSON.parse(record.value)); }
  catch { throw new UnityRecordError("Unity 验收的常驻设置损坏，已停止自动启动。"); }
}

export function configureStandby(store: Store, input: Extract<UnityControl, { action: "standby" | "retry-standby" }>, keys: string[]) {
  const before = standbyPreference(store);
  if (input.revision !== before.revision) throw new HostError("conflict", "其他窗口已修改常驻设置，请刷新后重试。");
  if (input.action === "retry-standby") {
    if (!before.enabled) throw new HostError("conflict", "尚未开启一直常驻。");
    return before;
  }
  if (input.projectKey && !keys.includes(input.projectKey) && (input.enabled || input.projectKey !== before.projectKey))
    throw new HostError("conflict", "验收工程已变化，请刷新后重新选择。");
  if (before.enabled === input.enabled && before.projectKey === input.projectKey) return before;
  const next = standby.parse({ enabled: input.enabled, projectKey: input.projectKey, revision: before.revision + 1 });
  store.setKv(standbyKey, JSON.stringify(next));
  return next;
}

function savedSettings(store: Store): UnityAcceptanceSettings {
  const record = store.getKv(settingsKey);
  if (!record) return { team: "background", personal: "background", revision: 0 };
  try { return preferences.parse(JSON.parse(record.value)); }
  catch { throw new UnityRecordError("Unity 验收设置损坏，已停止接收新申请。"); }
}

// Legacy refs describe the scope of an existing snapshot preference. They never authorize a new location.
export function unitySettings(store: Store): UnityAcceptanceSettings {
  const { refs: original, autoBaseline, ...settings } = savedSettings(store);
  try {
    const refs = assignedVolume(store, "acceptance");
    return refs ? { ...settings, refs, ...(autoBaseline && refs.id === original?.id && { autoBaseline }) } : settings;
  } catch (error) {
    if (!(error instanceof HostError)) throw error;
    // Keep already registered checkouts and their evidence available. Only new placements are blocked.
    return { ...settings, storageError: error.message };
  }
}

export function configureUnity(store: Store, control: Extract<UnityControl, { action: "configure" }>): UnityAcceptanceSettings {
  const before = savedSettings(store);
  if (control.revision !== before.revision) throw new HostError("conflict", "其他窗口已修改 Unity 验收设置，请刷新后重试。");
  if (before[control.source] === control.mode) return unitySettings(store);
  const next = { ...before, [control.source]: control.mode, revision: before.revision + 1 };
  store.setKv(settingsKey, JSON.stringify(next));
  return unitySettings(store);
}

export function setAutoBaseline(store: Store, expected: number, enabled: boolean, expectedVolume: string) {
  const before = unitySettings(store);
  if (expected !== before.revision) throw new HostError("conflict", "其他窗口已修改存储设置，请刷新后重试。");
  if (!before.refs || before.refs.id !== expectedVolume) throw new HostError("conflict", "ReFS 分配已变化，请在磁盘插件中核对后刷新。");
  if (!!before.autoBaseline === enabled) return;
  store.setKv(settingsKey, JSON.stringify({ ...before, autoBaseline: enabled || undefined, revision: expected + 1 }));
}

export function unityRoute(store: Store, taskId: string) {
  const source: UnityAcceptanceSource = isOrderOwnedTask(store, taskId) ? "team" : "personal";
  const settings = unitySettings(store);
  return { source, mode: settings[source], revision: settings.revision };
}

export function unityPaused(store: Store) { return (store.getKv(pausedKey)?.value ?? "0") !== "0"; }
export function pauseUnity(store: Store, paused: boolean) { store.setKv(pausedKey, paused ? "1" : "0"); }
