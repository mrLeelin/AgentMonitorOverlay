import { useEffect, useState } from "react";
import { EXECUTION_LABELS, modelExecution, sessionExecutionMode, type ExecutionMode, type ModelOption, type ModelProfile, type ProfileChoices, type Session, type SessionOptions, type SessionRuntime } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { onHostEvent } from "../host/events.js";
import { readStoredJson, writeStoredJson } from "./stored.js";

// Models, reasoning efforts and permissions a profile offers (asked from its CLI by the Host), shared by the new-task
// page, the new-session form, the composer and the presets in 设置.

export const EFFORT_LABELS: Record<string, string> = { none: "不思考", off: "不思考", minimal: "极低", low: "低", medium: "中", high: "高", xhigh: "超高", max: "最高", ultra: "极致", persistent: "持续" };
export const effortLabel = (e: string) => EFFORT_LABELS[e] ?? e;

// Display-only consumers reuse cached choices. Opening a picker rechecks local catalogs. 设置 → 模型
// and the channels themselves (a channel's model list, 10-22) change what the Host answers, so a change to either drops
// the cache and the pickers ask again. `profiles.updated` does not say which channel changed: every profile is asked.
const cache = new Map<string, Promise<ProfileChoices>>();
const checked = new Map<string, number>();
const checking = new Map<string, Promise<void>>();
const forceRefresh = new Set<string>();
const CHANGED = "amo:choices-changed";
let prefsSeen: string | null = null;
const dropChoices = () => {
  cache.clear();
  checking.clear();
  window.dispatchEvent(new Event(CHANGED));
};

/** Native CLIs can change their login and model list outside Studio, without a Host settings event. */
export function reloadProfileChoices(profileId: string): void {
  checking.delete(profileId);
  forceRefresh.add(profileId);
  cache.delete(profileId);
  window.dispatchEvent(new Event(CHANGED));
}

/**
 * Pulls the latest model list from the remote endpoint / CLI without clearing the currently displayed list.
 * On success, replaces the in-memory and persisted caches and broadcasts to all pickers; on failure, leaves
 * existing caches intact and rethrows so the caller can show an inline error.
 */
export async function refreshProfileChoices(link: HostLink, profileId: string): Promise<ProfileChoices> {
  checking.delete(profileId);
  checked.set(profileId, Date.now());
  const choices = await call(link, "GET /api/profiles/:id/choices", { id: profileId }, undefined, { refresh: "1" });
  const resolved = Promise.resolve(choices);
  cache.set(profileId, resolved);
  if (choices.effortsPending) void retryEfforts(link, profileId, resolved);
  else writeStoredJson(storedKey(profileId), choices);
  window.dispatchEvent(new Event(CHANGED));
  return choices;
}
// A picker can open in a window that has been in the tray for days. A stale response must not
// supersede a channel edit, explicit refresh, or the original effort retry.
export function recheckChoices(link: HostLink, id: string): Promise<void> {
  const current = checking.get(id);
  if (current) return current;
  if (Date.now() - (checked.get(id) ?? -Infinity) < 5000) return Promise.resolve();
  checked.set(id, Date.now());
  const old = cache.get(id);
  const request = (old ?? loadChoices(link, id)).catch(() => null).then(async known => {
    if (checking.get(id) !== request || known?.effortsPending) return;
    const next = await call(link, "GET /api/profiles/:id/choices", { id }, undefined, { refresh: "1" }).catch(() => null);
    if (checking.get(id) !== request || !next || next.effortsPending || !next.models.length ||
        (known?.source === "cli" && next.source === "builtin") || JSON.stringify(next) === JSON.stringify(known)) return;
    cache.set(id, Promise.resolve(next));
    writeStoredJson(storedKey(id), next);
    window.dispatchEvent(new Event(CHANGED));
  }).finally(() => { if (checking.get(id) === request) checking.delete(id); });
  checking.set(id, request);
  return request;
}

export function useFreshModels(link: HostLink, profiles: readonly ModelProfile[]) {
  // Custom channels use an explicit network sync. Do not trigger that sync by opening a drawer.
  const ids = JSON.stringify(profiles.filter(p => !p.custom && !p.hidden && !p.unavailable && p.runtime !== "remote").map(p => p.id));
  useEffect(() => {
    for (const id of JSON.parse(ids) as string[]) void recheckChoices(link, id);
  }, [link, ids]);
}

onHostEvent((e) => {
  if (e.type === "profiles.updated") return dropChoices();
  if (e.type !== "settings.updated") return;
  const prefs = JSON.stringify(e.settings.modelPrefs ?? {});
  if (prefs === prefsSeen) return;
  prefsSeen = prefs;
  dropChoices();
});

// The last answer is also kept per install: asking a CLI can mean starting its app-server (seconds for a cold GPT
// one), so the pickers show what they knew last time at once and replace it when the fresh list arrives.
const storedKey = (profileId: string) => `amo.choices.${profileId}`;

export function storedChoices(profileId: string): ProfileChoices | null {
  const c = readStoredJson(storedKey(profileId)) as ProfileChoices | null | undefined;
  return c && c.profileId === profileId && Array.isArray(c.models) && Array.isArray(c.permissions) ? c : null;
}

export function loadChoices(link: HostLink, profileId: string): Promise<ProfileChoices> {
  let p = cache.get(profileId);
  if (!p) {
    const refresh = forceRefresh.delete(profileId);
    p = call(link, "GET /api/profiles/:id/choices", { id: profileId }, undefined, refresh ? { refresh: "1" } : {});
    cache.set(profileId, p);
    const request = p;
    request.then((c) => {
      if (cache.get(profileId) !== request) return;
      if (c.effortsPending) void retryEfforts(link, profileId, request);
      else writeStoredJson(storedKey(profileId), c);
    }, () => {
      if (cache.get(profileId) === request) cache.delete(profileId);
    });
  }
  return p;
}

// Keep the relay usable while the built-in catalog starts. A settings change supersedes the retry.
async function retryEfforts(link: HostLink, profileId: string, request: Promise<ProfileChoices>) {
  for (const delay of [1000, 3000, 10000]) {
    await new Promise(resolve => setTimeout(resolve, delay));
    if (cache.get(profileId) !== request) return;
    const choices = await call(link, "GET /api/profiles/:id/choices", { id: profileId }).catch(() => null);
    if (cache.get(profileId) !== request) return;
    if (!choices || choices.effortsPending) continue;
    cache.set(profileId, Promise.resolve(choices));
    writeStoredJson(storedKey(profileId), choices);
    window.dispatchEvent(new Event(CHANGED));
    return;
  }
  cache.delete(profileId);
}

/** Goes up when 设置 → 模型 changes what the Host answers, so the hooks below ask again. */
function useChoicesVersion(): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const bump = () => setVersion((v) => v + 1);
    window.addEventListener(CHANGED, bump);
    return () => window.removeEventListener(CHANGED, bump);
  }, []);
  return version;
}

export function useProfileChoices(link: HostLink, profileId: string | null | undefined): { choices: ProfileChoices | null; error: string | null } {
  const [state, setState] = useState<{ id: string; choices: ProfileChoices | null; error: string | null } | null>(null);
  const version = useChoicesVersion();
  useEffect(() => {
    if (!profileId) return;
    let cancelled = false;
    setState((cur) => (cur?.id === profileId && cur.choices ? cur : { id: profileId, choices: storedChoices(profileId), error: null }));
    loadChoices(link, profileId)
      .then((choices) => !cancelled && setState({ id: profileId, choices, error: null }))
      .catch((err: unknown) => !cancelled && setState({ id: profileId, choices: null, error: err instanceof HostApiError ? err.message : String(err) }));
    return () => {
      cancelled = true;
    };
  }, [link, profileId, version]);
  return state && state.id === profileId ? { choices: state.choices, error: state.error } : { choices: null, error: null };
}

/** A saved conversation retains its engine when the channel's choice for new conversations changes. */
export function useSessionChoices(link: HostLink, session: Session | null, profile: ModelProfile | undefined): { choices: ProfileChoices | null; error: string | null } {
  const different = !!session && !!profile && profile.runtime !== session.runtime;
  const common = useProfileChoices(link, different ? null : session?.profileId);
  const version = useChoicesVersion();
  const [native, setNative] = useState<{ id: string; choices: ProfileChoices | null; error: string | null } | null>(null);
  useEffect(() => {
    if (!different) return;
    let cancelled = false;
    call(link, "GET /api/sessions/:id/choices", { id: session.id }).then((choices) => !cancelled && setNative({ id: session.id, choices, error: null })).catch((error: unknown) => !cancelled && setNative({ id: session.id, choices: null, error: error instanceof Error ? error.message : String(error) }));
    return () => { cancelled = true; };
  }, [link, session?.id, different, version]);
  return different ? native?.id === session.id ? native : { choices: null, error: null } : common;
}

export function defaultModel(choices: ProfileChoices): ModelOption | undefined {
  return choices.models.find((m) => m.isDefault) ?? choices.models[0];
}

/**
 * A model's short name for headers and pickers: Claude Code lists its default as "默认（Opus 5.5 …）", which reads
 * as the model inside; a 1M-context marker is dropped.
 */
export function modelName(m: Pick<ModelOption, "id" | "label"> | undefined): string | null {
  if (!m) return null;
  const inner = /^默认[（(](.+)[）)]$/.exec(m.label.trim())?.[1] ?? m.label;
  return inner.replace(/\s*[·・]\s*1M.*$|\s*\[1m\]$/i, "").trim() || m.id;
}

/** "Opus 5.5": the model a session runs (chosen, else the profile's default); null while the list is unknown. */
export function sessionModelName(choices: ProfileChoices | null, options: SessionOptions): string | null {
  if (!choices) return options.model ?? null;
  return modelName(sessionModel(choices, options)) ?? options.model ?? null;
}

/** The model for a new choice: the chosen one, else the profile's visible default. */
export function activeModel(choices: ProfileChoices, options: SessionOptions): ModelOption | undefined {
  if (!options.model) return defaultModel(choices);
  return choices.models.find((m) => m.id === options.model) ?? choices.hiddenModels?.find((m) => m.id === options.model);
}

/** An older session with implicit options still runs the CLI's default if that model is now hidden. */
export function sessionModel(choices: ProfileChoices, options: SessionOptions): ModelOption | undefined {
  return (!options.model && choices.hiddenModels?.find((m) => m.isDefault)) || activeModel(choices, options);
}

/** An explicit, narrower choice belongs to this draft, not the picked model. Null
 * means the destination cannot keep it. Never carry full access into another runtime. */
export function draftPermission(permission: string | undefined, profiles: readonly ModelProfile[], from: string, to: string) {
  if (!permission || from === to) return permission;
  const source = profiles.find(p => p.id === from)?.runtime;
  const target = profiles.find(p => p.id === to)?.runtime;
  if (source && source === target) return permission;
  const mode = sessionExecutionMode({ permission });
  if (mode === "full") return undefined;
  return target ? modelExecution(mode ?? "read-only", target)?.permission ?? null : null;
}

/** Mirror the Host's project limit, including narrower providers. Never list a wider
 * native mode simply because the channel advertises it. */
export function executionChoices(choices: ProfileChoices | null, runtime?: SessionRuntime, limit?: ExecutionMode) {
  const permissions = choices?.permissions ?? [];
  if (!limit || !runtime) return { permissions, permission: choices?.defaultPermission };
  const resolved = modelExecution(limit, runtime);
  const allowed = permissions.flatMap(p => {
    const choice = modelExecution(limit, runtime, p.id);
    if (!choice) return [];
    const mode = choice.executionMode;
    return mode ? [{ ...p, label: EXECUTION_LABELS[mode], ...(mode === "read-only" ? { description: "只能查看，不能修改文件" } : {}) }] : [p];
  });
  return { permissions: allowed, permission: resolved?.permission,
    follow: !resolved ? "此渠道不支持当前执行权限" : resolved.executionMode !== limit ? "仅支持只读" : "跟随 · " + EXECUTION_LABELS[limit] };
}

/** "GPT-6.1 Sol · 高 · 逐条询问" — what a session runs with, defaults filled in. */
export function optionsSummary(choices: ProfileChoices | null, options: SessionOptions, permissionLabel?: string): string {
  if (!choices) return [options.model, options.effort && effortLabel(options.effort)].filter(Boolean).join(" · ") || "默认";
  const model = activeModel(choices, options);
  const effort = options.effort ?? model?.defaultEffort;
  const permission = choices.permissions.find((p) => p.id === (options.permission ?? choices.defaultPermission));
  return [model?.label ?? options.model ?? "默认模型", effort ? effortLabel(effort) : null, permissionLabel ?? permission?.label].filter(Boolean).join(" · ");
}

export const sameOptions = (a: SessionOptions, b: SessionOptions) => (a.model ?? "") === (b.model ?? "") && (a.effort ?? "") === (b.effort ?? "");

/** Choices of several profiles at once (the model drawer); a profile still loading or failing maps to null. */
export function useChoicesFor(link: HostLink, profileIds: readonly string[]): ReadonlyMap<string, ProfileChoices | null> {
  const key = [...new Set(profileIds)].sort().join(",");
  const [loaded, setLoaded] = useState<ReadonlyMap<string, ProfileChoices | null>>(new Map());
  const version = useChoicesVersion();
  useEffect(() => {
    let cancelled = false;
    for (const id of key.split(",").filter(Boolean)) {
      const stored = storedChoices(id);
      if (stored) setLoaded((cur) => (cur.has(id) ? cur : new Map(cur).set(id, stored)));
      loadChoices(link, id)
        .then((c) => !cancelled && setLoaded((cur) => new Map(cur).set(id, c)))
        .catch(() => !cancelled && setLoaded((cur) => (cur.get(id) ? cur : new Map(cur).set(id, null))));
    }
    return () => {
      cancelled = true;
    };
  }, [link, key, version]);
  return loaded;
}
