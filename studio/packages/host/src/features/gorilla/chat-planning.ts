import type { GorillaChatPolicy, Workspace } from "@amo-studio/protocol";
import { selectedProject, type ChatDecision } from "./chat-decision.js";
import { hash } from "./chat-policy.js";

export type PlanningIntent = Extract<ChatDecision, { kind: "markdown-read" | "markdown-write" | "markdown-draft" | "bot-consult" }>;

// Resolve a model-selected turn by stable position in the exact history supplied to this inference.
export function planningIntent<T extends { planThread?: string; discussion?: { root: string } }>(intent: PlanningIntent, history: readonly T[]) {
  const anchor = intent.source === undefined ? undefined : history[intent.source - 1];
  const thread = anchor?.discussion?.root ?? anchor?.planThread;
  if (intent.source !== undefined && !anchor) return { refusal: "引用的消息已不可用，请重新指定要处理的文档。" };
  return { anchor, thread, path: intent.path };
}

export function planningProject(policy: GorillaChatPolicy, workspaces: Workspace[], name?: string | null) {
  const target = selectedProject(policy, workspaces, name);
  if (target.refusal !== undefined || !target.scope.write["markdown-write"] || !target.scope.read.includes("markdown-read")) {
    return { refusal: target.refusal ?? "请指定已开启文档读写的项目，并检查该项目是否仅限私聊。" };
  }
  return target;
}

export function defaultPlanPath(roots: readonly string[], conversation: string, thread: string) {
  if (roots.length > 1) return;
  return (roots.length ? roots[0] + "/" : "") + "方案-" + hash(JSON.stringify([conversation, thread])).slice(0, 12) + ".md";
}
