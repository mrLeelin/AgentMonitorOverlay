import type { Store } from "./store/store.js";
import type { RuntimePolicy } from "./runtime/policy.js";
import { RuntimeBase as Adapter } from "./runtime/runtime.js";
import { modelCommandProblem, guardModelEnv } from "./runtime/agent-shell.js";
import { CodexRuntime as CodexAdapter } from "./runtime/codex/codex-runtime.js";
import { ClaudeRuntime as ClaudeAdapter } from "./runtime/claude/claude-runtime.js";
import { DeepSeekRuntime as DeepSeekAdapter } from "./runtime/deepseek/deepseek-runtime.js";
import { DshRuntime as DshAdapter } from "./runtime/dsh/dsh-runtime.js";
import { AntigravityRuntime as AntigravityAdapter } from "./runtime/antigravity/antigravity-runtime.js";
import { PiRuntime as PiAdapter } from "./runtime/pi/pi-runtime.js";
import {
  assignmentPermission, botPromptText, botSessionPrompt, botSessionPromptKey, botTaskInstructions,
  codexHomeChange, isBotHome, isBotTask, isReadOnlyTask, newChatOptions, taskExecutor, updatedChatOptions, withBotContextGuidance,
} from "./features/botdata/data.js";
import { captureSessionGitBase, recordInitialPendingSegment } from "./features/repository/session-changes.js";
import { buildHandoffDigest } from "./features/sessions/handoff.js";
import { replaceWorktreeInstructions, sessionWorktreeInstructions } from "./features/checkout/registry.js";
import { guardShellEnv } from "./features/checkout/sparse-shell.js";
import { sparseCommandProblem } from "./features/checkout/sparse-unity.js";

export function agentCommandProblem(store: Store, cwd: string | undefined, command?: string | null) {
  return modelCommandProblem(command) ?? sparseCommandProblem(store, cwd, command);
}

export function guardAgentShell(store: Store, cwd: string | undefined, env: NodeJS.ProcessEnv) {
  guardModelEnv(store, env);
  guardShellEnv(store, cwd, env);
}

export function codexAgentShell(store: Store, cwd?: string) {
  const env: Record<string, string> = {};
  guardAgentShell(store, cwd, env);
  return Object.fromEntries(Object.entries(env).map(([key, value]) => ["shell_environment_policy.set." + key, value]));
}

// One immutable set of functions for Studio. All per-session state belongs to the supplied Store.
const policy: RuntimePolicy = Object.freeze({
  assignmentPermission, botPromptText, botSessionPrompt, botSessionPromptKey, botTaskInstructions,
  codexHomeChange, isBotHome, isBotTask, isReadOnlyTask, newChatOptions, taskExecutor, updatedChatOptions, withBotContextGuidance,
  buildHandoffDigest, replaceWorktreeInstructions, sessionWorktreeInstructions, guardAgentShell, codexAgentShell, agentCommandProblem,
  captureSessionGitBase, recordInitialPendingSegment,
});

export { RuntimeRouter } from "./host-router.js";

// Bind at the composition boundary, even for clients that construct a single adapter directly.
// Getters are available during super() and do not register global callbacks.
export abstract class RuntimeBase extends Adapter {
  protected get sessionPolicy() { return policy; }
  // Bound adapters extend their engine classes. Keep the public base check without widening subclass checks.
  static [Symbol.hasInstance](value: unknown) {
    return this === RuntimeBase ? value instanceof Adapter : super[Symbol.hasInstance](value);
  }
}
export class CodexRuntime extends CodexAdapter { protected get sessionPolicy() { return policy; } }
export class ClaudeRuntime extends ClaudeAdapter { protected get sessionPolicy() { return policy; } }
export class DeepSeekRuntime extends DeepSeekAdapter { protected get sessionPolicy() { return policy; } }
export class DshRuntime extends DshAdapter { protected get sessionPolicy() { return policy; } }
export class AntigravityRuntime extends AntigravityAdapter { protected get sessionPolicy() { return policy; } }
export class PiRuntime extends PiAdapter { protected get sessionPolicy() { return policy; } }
