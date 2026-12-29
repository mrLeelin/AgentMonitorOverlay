import { narrowerExecutionMode, type Id, type ModelProfile, type Session, type SessionItem, type TurnRequest } from "@amo-studio/protocol";
import { effectiveTaskExecution, isExecutionMode, isTaskEffectivelyReadOnly, relayExecutionStamp } from "../store/execution-policy.js";
import { isManagedPeer } from "../store/task-execution-permission.js";
import type { Store } from "../store/store.js";
import { currentMessagePurpose } from "./message-purpose.js";

/** No configured ceiling means the channel keeps its own native rules, including interactive approvals. */
export function nonCodexLimit(store: Store, session: Pick<Session, "taskId" | "options" | "startedBy">) {
  if (isManagedPeer(store, session) || isTaskEffectivelyReadOnly(store, session.taskId)) return "read-only";
  const { executionMode, executionPin, standardPermissionPinned } = session.options;
  if ([executionMode, executionPin].some(value => value !== undefined && !isExecutionMode(value))) return "read-only";
  const pin = narrowerExecutionMode(executionPin, standardPermissionPinned ? "standard" : undefined);
  return narrowerExecutionMode(narrowerExecutionMode(executionMode, pin), effectiveTaskExecution(store, session.taskId).mode);
}

type Execution = NonNullable<TurnRequest["execution"]>;

/** Freeze the actual launch/request before transport. A late acknowledgement may only fill its own turn. */
export function captureExecution(store: Store, session: Session, profile: ModelProfile, itemId: Id | null, execution: Omit<Execution, "verified">, applied: Pick<TurnRequest, "model" | "effort">, update: (id: Id, fn: (row: SessionItem) => SessionItem) => void) {
  const turn = itemId && store.getItem(itemId);
  if (!turn || turn.type !== "turn" || turn.sessionId !== session.id || turn.state !== "running" || profile.id !== session.profileId) return;
  const purpose = execution.purpose ?? turn.messagePurpose ?? currentMessagePurpose(store, session.id);
  const revision = session.taskId ? relayExecutionStamp(store, session.taskId) : undefined;
  const request: TurnRequest = { runtime: profile.runtime, profileId: profile.id, channel: profile.label, ...applied, execution: { ...execution, purpose, revision, verified: false } };
  let recorded = false;
  return (verified: boolean) => {
    if (recorded) return;
    recorded = true;
    const receipt = { ...request, execution: { ...request.execution!, verified } };
    update(turn.id, row => row.type === "turn" && row.sessionId === session.id && row.turnId === turn.turnId && !row.request?.execution
      ? { ...row, request: receipt } : row);
  };
}
