import type { SessionRuntime } from "./entities.js";

export type LocalRuntime = Exclude<SessionRuntime, "remote">;

type ReadOnlyId = "read-only" | "plan";
interface RuntimeCapabilities {
  /** A lead can have a dedicated restricted mode even when ordinary chats have no read-only choice. */
  leadPermission: ReadOnlyId;
  ordinaryReadOnly: boolean;
  botDefault: ReadOnlyId | "ask" | "full-access";
  isolatedReply: boolean;
  fast: boolean;
  goal: boolean;
}

// Static support only. A channel can still be unavailable, a model can lack Fast, and a CLI can lack a method.
const capabilities: Record<LocalRuntime, RuntimeCapabilities> = {
  codex:       { leadPermission: "read-only", ordinaryReadOnly: true,  botDefault: "read-only",   isolatedReply: true,  fast: true,  goal: true },
  claude:      { leadPermission: "plan",      ordinaryReadOnly: true,  botDefault: "plan",        isolatedReply: true,  fast: true,  goal: true },
  dsh:         { leadPermission: "read-only", ordinaryReadOnly: true,  botDefault: "read-only",   isolatedReply: false, fast: false, goal: true },
  deepseek:    { leadPermission: "read-only", ordinaryReadOnly: true,  botDefault: "read-only",   isolatedReply: false, fast: false, goal: false },
  pi:          { leadPermission: "read-only", ordinaryReadOnly: false, botDefault: "full-access", isolatedReply: false, fast: false, goal: false },
  antigravity: { leadPermission: "read-only", ordinaryReadOnly: false, botDefault: "ask",         isolatedReply: false, fast: false, goal: false },
};

export function isLocalRuntime(runtime: string | undefined): runtime is LocalRuntime {
  return typeof runtime === "string" && Object.hasOwn(capabilities, runtime);
}

const capability = (runtime: string | undefined) => isLocalRuntime(runtime) ? capabilities[runtime] : undefined;

export const supportsIsolatedReply = (runtime: string | undefined): boolean => !!capability(runtime)?.isolatedReply;
export const supportsFast = (runtime: string | undefined): boolean => !!capability(runtime)?.fast;
export const supportsGoal = (runtime?: string): boolean => !!capability(runtime)?.goal;
export const supportsReadOnlyBotRuntime = (runtime: string): boolean => !!capability(runtime)?.ordinaryReadOnly;
export const readOnlyBotPermission = (runtime: string): ReadOnlyId => capability(runtime)?.leadPermission ?? "read-only";
export const defaultBotPermission = (runtime: string): string => capability(runtime)?.botDefault ?? "read-only";
