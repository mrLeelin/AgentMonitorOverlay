import type { SessionRuntime } from "./entities.js";

export type LocalRuntime = keyof typeof capabilities;

type ReadOnlyId = "read-only" | "plan";
interface RuntimeCapabilities {
  label: string;
  letter: string;
  plan: "native" | "bridge";
  leadDiscussion: boolean;
  /** A lead can have a dedicated restricted mode even when ordinary chats have no read-only choice. */
  leadPermission: ReadOnlyId;
  ordinaryReadOnly: boolean;
  botDefault: ReadOnlyId | "ask" | "full-access";
  isolatedReply: boolean;
  fast: boolean;
  goal: boolean;
}

// Static support only. A channel can still be unavailable, a model can lack Fast, and a CLI can lack a method.
const capabilities = {
  codex: { label: "Codex", letter: "G", plan: "native", leadDiscussion: true,
    leadPermission: "read-only", ordinaryReadOnly: true,  botDefault: "read-only",   isolatedReply: true,  fast: true,  goal: true },
  claude: { label: "Claude", letter: "C", plan: "native", leadDiscussion: true,
    leadPermission: "plan",      ordinaryReadOnly: true,  botDefault: "plan",        isolatedReply: true,  fast: true,  goal: true },
  dsh: { label: "DSH", letter: "D", plan: "native", leadDiscussion: true,
    leadPermission: "read-only", ordinaryReadOnly: true,  botDefault: "read-only",   isolatedReply: false, fast: false, goal: true },
  deepseek: { label: "API 直连", letter: "D", plan: "bridge", leadDiscussion: false,
    leadPermission: "read-only", ordinaryReadOnly: true,  botDefault: "read-only",   isolatedReply: false, fast: false, goal: false },
  pi: { label: "Pi", letter: "P", plan: "bridge", leadDiscussion: false,
    leadPermission: "read-only", ordinaryReadOnly: false, botDefault: "full-access", isolatedReply: false, fast: false, goal: false },
  antigravity: { label: "Antigravity", letter: "A", plan: "bridge", leadDiscussion: false,
    leadPermission: "read-only", ordinaryReadOnly: false, botDefault: "ask",         isolatedReply: false, fast: false, goal: false },
} as const satisfies Record<string, RuntimeCapabilities>;

export const LOCAL_RUNTIMES: readonly LocalRuntime[] = Object.freeze(Object.keys(capabilities) as LocalRuntime[]);
function runtimeText(field: "label" | "letter", remote: string): Record<SessionRuntime, string> {
  const entries = LOCAL_RUNTIMES.map(id => [id, capabilities[id][field]]);
  return Object.fromEntries([...entries, ["remote", remote]]) as Record<SessionRuntime, string>;
}

export const RUNTIME_LABELS = runtimeText("label", "远程");
export const RUNTIME_LETTERS = runtimeText("letter", "R");

export function isLocalRuntime(runtime: string | undefined): runtime is LocalRuntime {
  return typeof runtime === "string" && Object.hasOwn(capabilities, runtime);
}

const capability = (runtime: string | undefined) => isLocalRuntime(runtime) ? capabilities[runtime] : undefined;

export const supportsIsolatedReply = (runtime: string | undefined): boolean => !!capability(runtime)?.isolatedReply;
export const executionPlanTool = (runtime?: string) => capability(runtime)?.plan;
export const supportsLeadDiscussion = (runtime?: string): boolean => !!capability(runtime)?.leadDiscussion;
export const supportsFast = (runtime: string | undefined): boolean => !!capability(runtime)?.fast;
export const supportsGoal = (runtime?: string): boolean => !!capability(runtime)?.goal;
export const supportsReadOnlyBotRuntime = (runtime: string): boolean => !!capability(runtime)?.ordinaryReadOnly;
export const readOnlyBotPermission = (runtime: string): ReadOnlyId => capability(runtime)?.leadPermission ?? "read-only";
export const defaultBotPermission = (runtime: string): string => capability(runtime)?.botDefault ?? "read-only";
