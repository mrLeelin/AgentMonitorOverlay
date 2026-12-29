import { narrowerExecutionMode, type ExecutionMode, type Id, type MessagePurpose, type Session, type SessionOptions, type TurnRequest, type codex } from "@amo-studio/protocol";
import { effectiveTaskExecution, executionGrant, isExecutionMode } from "../../store/execution-policy.js";
import type { Store } from "../../store/store.js";
import type { CodexPermission } from "../choices.js";

/** Old native choices have independent filesystem and approval settings. Neither is evidence of a new grant. */
export function codexLimit(store: Store, taskId: Id | null, options: SessionOptions, session?: Session, workItemId?: Id): ExecutionMode | undefined {
  if (options.permission === "read-only") return "read-only";
  if ([options.executionMode, options.executionPin].some(value => value !== undefined && !isExecutionMode(value))) return "read-only";
  if (options.permission !== undefined && !["ask", "on-request", "auto-review", "workspace-write", "full-auto"].includes(options.permission)) return "read-only";
  const effective = effectiveTaskExecution(store, taskId, session, workItemId);
  // A confirmed individual card or batch grant can override the project default.
  // executionGrant rejects a suspended card and applies the relay ceiling first.
  const task = effective.mode === "read-only" ? effective.mode : executionGrant(store, taskId)?.mode ?? effective.mode;
  const pin = narrowerExecutionMode(options.executionPin, options.standardPermissionPinned || options.permission === "workspace-write" ? "standard" : undefined);
  return narrowerExecutionMode(task, narrowerExecutionMode(pin, options.executionMode));
}

export function limitPermission(native: CodexPermission, limit: ExecutionMode | undefined): CodexPermission {
  if (limit === "read-only" || native.sandbox === "read-only") return { sandbox: "read-only", approvalPolicy: "never", reviewer: "user" };
  if (limit === "limited") return { sandbox: "workspace-write", approvalPolicy: "never", reviewer: "user" };
  if (limit !== "standard") return native;
  // Start inside read-only roots. Any write must go through the human approval channel.
  if (native.approvalPolicy === "never" && native.sandbox === "workspace-write") return native;
  return { sandbox: "read-only", approvalPolicy: "on-request", reviewer: "user" };
}

/** Capture before the RPC. turn/start acknowledges the explicit overrides by turn id, without echoing the settings. */
export function turnExecution(params: codex.v2.TurnStartParams, purpose: MessagePurpose, revision?: string): NonNullable<TurnRequest["execution"]> {
  const sandbox = params.sandboxPolicy?.type;
  const approval = typeof params.approvalPolicy === "string" ? params.approvalPolicy : undefined;
  const reviewer = params.approvalsReviewer ?? undefined;
  const mode = sandbox === "readOnly" && approval === "on-request" ? "standard" : sandbox === "dangerFullAccess" ? "full" : sandbox === "workspaceWrite" ? approval === "never" ? "limited" : "standard" : "read-only";
  return { mode, sandbox, approval, reviewer, purpose, revision, verified: false };
}
