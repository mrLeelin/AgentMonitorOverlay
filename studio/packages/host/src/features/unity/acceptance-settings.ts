import { z } from "zod";
import type { UnityAcceptanceSettings, UnityAcceptanceSource, UnityControl } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { UnityRecordError } from "../../store/review-checkouts.js";
import type { Store } from "../../store/store.js";
import { isOrderOwnedTask } from "../../store/work-order-identity.js";

const settingsKey = "unity.acceptance.settings";
const pausedKey = "unity.acceptance.paused";
const mode = z.enum(["background", "foreground"]);
const revision = z.number().int().nonnegative();
const preferences = z.strictObject({ team: mode, personal: mode, revision });
export const unityControlSchema = z.union([
  z.strictObject({ action: z.literal("configure"), source: z.enum(["team", "personal"]), mode, revision }),
  z.strictObject({ action: z.enum(["pause", "resume"]) }),
  z.strictObject({ action: z.literal("release"), expected: z.strictObject({
    runId: z.string().min(1).max(128).optional(), pid: z.number().int().positive().optional(), startedAt: z.number().int().positive().optional(),
  }).refine(expected => !!expected.runId || !!expected.pid).optional() }),
  z.strictObject({ action: z.enum(["cancel", "background", "stop"]), runId: z.string().min(1).max(128) }),
]);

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
