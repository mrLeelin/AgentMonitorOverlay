import { inTurn, type Id, type SessionOptions, type HostErrorCode, type HostErrorDetails, type HostEvent, type Session } from "@amo-studio/protocol";

/** Env var that carries the app-server token into an attached terminal; never put the token itself on a command line. */
export const TERMINAL_TOKEN_ENV = "AMO_STUDIO_CODEX_TOKEN";

export const SCRATCHPAD_KEY = "scratchpad";
/** Before structure v2 the common space was a plain workspace remembered here; now it is marked `builtin`. */
export const LEGACY_COMMON_WORKSPACE_KEY = "settings:common-workspace";
export const COMMON_NAME = "公共";
export const PRESETS_KEY = "settings:presets";
export const DISABLED_FEATURES_KEY = "settings:disabled-features";
export const EXPERIMENTAL_FEATURES_KEY = "settings:experimental-features";
/** 设置 → 功能 → 中转 (2026-10-30): "1" when what sessions ask through 中转 goes without waiting for 发送. */
/** 设置 → 额度: where each account's quota shows. */
export const QUOTA_DISPLAY_KEY = "settings:quota-display";
/** 设置 → 模型 → 快速选择: the model tiles, in order. */
export const QUICK_MODELS_KEY = "settings:quick-models";
/** 项目分组: the left column's project groups. */
export const PROJECT_GROUPS_KEY = "settings:project-groups";
export const TOPIC_GROUPS_KEY = "settings:topic-groups";
export const MAX_PRESETS = 30;

/**
 * A copy of a session of a task another computer granted this one (远程 step 2, runtime "remote"): it runs there, so
 * what this computer does to its own sessions by itself (role updates, reports, 中转 replies, counting it as at work)
 * leaves it out. The one place this is asked (plans/host-structure.md 8a, 2026-11-05).
 */
export const isRemoteCopy = (s: Pick<Session, "runtime"> | null | undefined): boolean => s?.runtime === "remote";

/**
 * Whether a session is still at it, for 进行中 ⇄ 待审阅: running, waiting for the person in the middle of a turn
 * (approval, a question), about to go on by itself (its /loop, a usage limit that resets), or in a terminal. Also how
 * many sessions are at work (http/server.ts) and whether 值守 may go on in one; here since 2026-11-06 (it was in
 * features/tasks, plans/host-structure.md 8c).
 */
export function sessionMoving(s: Session): boolean {
  if (s.archivedAt) return false;
  if (inTurn(s.status)) return true;
  return s.goal?.status === "active" || !!s.wake?.loop || !!s.wake?.limit || s.writer === "terminal-handoff" || s.writer === "terminal-shared";
}

/** Checks one option value: a short CLI id (model names like "glm-5.3[1m]" included). */
export function optionValue(v: unknown, field: string): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string" || v.length > 100 || !/^[\w.:\-[\]/ ]+$/.test(v)) throw new HostError("bad_request", `${field} is not a valid value`);
  return v;
}

/** Session options from a request body; unknown keys are ignored. */
export function sessionOptions(v: unknown): SessionOptions {
  const o = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const out: SessionOptions = {};
  const model = optionValue(o.model, "model");
  const effort = optionValue(o.effort, "effort");
  const permission = optionValue(o.permission, "permission");
  if (model) out.model = model;
  if (effort) out.effort = effort;
  if (permission) out.permission = permission;
  if (typeof o.fast === "boolean") out.fast = o.fast;
  if (o.mcp && typeof o.mcp === "object" && !Array.isArray(o.mcp)) {
    const mcp = Object.fromEntries(Object.entries(o.mcp).filter(([, v]) => typeof v === "boolean")) as Record<string, boolean>;
    if (Object.keys(mcp).length) out.mcp = mcp;
  }
  return out;
}

// Application layer behind the Host API. HTTP handlers stay thin and call into this.

// Also persisted by older Hosts in blocked candidate records.
export const PENDING_DELIVERY_DECISION = "本任务或下辖还有未处理的业务问题，请先解决再交付。";

export class HostError extends Error {
  constructor(readonly code: HostErrorCode, message: string, readonly details?: HostErrorDetails) {
    super(message);
    this.name = "HostError";
  }
}

export interface HostServiceEvents {
  event: [HostEvent];
  /** A line for host.log (the runtimes' too: until 2026-11-05 nobody listened to their "log" and it was lost). */
  log: [string];
}

// Agents write notes, mail and questions through the AMO MCP; a runaway turn must not fill the store or the Focus
// window, so these texts are bounded (a handoff summary fits easily).
export const MAX_NOTE_CHARS = 8000;
export const MAX_QUESTION_CHARS = 2000;
export const MAX_OPTION_CHARS = 200;
export const MAX_DECISION_OPTIONS = 6;
/** session_start / session_send: a first message that can carry a whole plan, and a name for the session list. */
export const MAX_SESSION_TEXT_CHARS = 20_000;
export const MAX_SESSION_TITLE_CHARS = 100;

/** Short business text for a notification whose full record can be read by id. */
export function textPreview(text: string, limit = 180): string {
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, "").trimEnd() + "…";
}

export function textPage(text: string, offset = 0, limit = 6000) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length) throw new HostError("bad_request", "读取位置无效。");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 30_000) throw new HostError("bad_request", "每页长度须在 1 到 30000 字符之间。");
  const end = Math.min(offset + limit, text.length);
  return { text: text.slice(offset, end), length: text.length, nextOffset: end < text.length ? end : null };
}

export function handoffReference(text: string, handoffId: Id): string {
  const preview = textPreview(text);
  return preview === text ? text : `${preview}\n完整交接见 task_get({section:"handoff",handoffId:${JSON.stringify(handoffId)}})。`;
}
/** Proposals one scheduler session (one round) may make (design/scheduler.md). */
export const PROPOSALS_PER_ROUND = 3;
export const SCHEDULER_TASK_KEY = "scheduler:task";

export function boundedText(value: unknown, field: string, max: number): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new HostError("bad_request", `${field} is required`);
  if (text.length > max) throw new HostError("bad_request", `${field} is too long (${text.length} characters; at most ${max})`);
  return text;
}

/**
 * Credentials Studio may write (the Claude subscription token went 2026-10-27): the built-in DeepSeek's API key since
 * 2026-11-03 (a computer that never had old AMO had no way to set it; 设置 → 模型 → DeepSeek).
 */
export const WRITABLE_CREDENTIALS = new Set<string>(["deepseek-v4"]);
