import { z } from "zod";
import type { UnityAcceptanceSettings, UnityAcceptanceSource, UnityControl, UnityStandbyPreference } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { UnityRecordError } from "../../store/review-checkouts.js";
import type { Store } from "../../store/store.js";
import { isOrderOwnedTask } from "../../store/work-order-identity.js";

const settingsKey = "unity.acceptance.settings";
const pausedKey = "unity.acceptance.paused";
const standbyKey = "unity.acceptance.standby";
const mode = z.enum(["background", "foreground"]);
const revision = z.number().int().nonnegative();
const preferences = z.strictObject({ team: mode, personal: mode, revision });
const standby = z.strictObject({ enabled: z.boolean(), projectKey: z.string().regex(/^[0-9a-f]{24}$/).optional(), revision });
export const selfTestScenario = z.enum(["startup", "repeat", "visual", "failure", "long", "full"]);
export const unityControlSchema = z.union([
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

export function unitySettings(store: Store): UnityAcceptanceSettings {
  const record = store.getKv(settingsKey);
  if (!record) return { team: "background", personal: "background", revision: 0 };
  try { return preferences.parse(JSON.parse(record.value)); }
  catch { throw new UnityRecordError("Unity 验收设置损坏，已停止接收新申请。"); }
}

export function configureUnity(store: Store, control: Extract<UnityControl, { action: "configure" }>): UnityAcceptanceSettings {
  const before = unitySettings(store);
  if (control.revision !== before.revision) throw new HostError("conflict", "其他窗口已修改 Unity 验收设置，请刷新后重试。");
  if (before[control.source] === control.mode) return before;
  const next = { ...before, [control.source]: control.mode, revision: before.revision + 1 };
  store.setKv(settingsKey, JSON.stringify(next));
  return next;
}

export function unityRoute(store: Store, taskId: string) {
  const source: UnityAcceptanceSource = isOrderOwnedTask(store, taskId) ? "team" : "personal";
  const settings = unitySettings(store);
  return { source, mode: settings[source], revision: settings.revision };
}

export function unityPaused(store: Store) { return (store.getKv(pausedKey)?.value ?? "0") !== "0"; }
export function pauseUnity(store: Store, paused: boolean) { store.setKv(pausedKey, paused ? "1" : "0"); }
