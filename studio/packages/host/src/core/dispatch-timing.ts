import type { HostEvent, Id } from "@amo-studio/protocol";
import { currentMessagePurpose, keepsAcceptance } from "../runtime/message-purpose.js";
import type { Store } from "../store/store.js";

type LogFields = Record<string, string | number | boolean | null | undefined>;
type FirstWork = { kind: "lead" | "worker"; taskId: Id; sessionId?: Id; termId?: Id; planId?: Id };

/** Correlates automatic dispatch with the runtime's first work turn, including a turn reported after its start RPC returns. */
export class DispatchTiming {
  private readonly firstWork = new Map<Id, { fields: FirstWork; requested: number; stop: () => void }>();

  constructor(private readonly host: { readonly store: Store; log(line: string): void }) {}

  log(stage: string, fields: LogFields): void {
    this.host.log(`[task-dispatch] ${JSON.stringify({ stage, at: new Date().toISOString(), ...fields })}`);
  }

  expectFirstWork(fields: FirstWork): () => void {
    const { taskId } = fields;
    this.firstWork.get(taskId)?.stop();
    const requested = performance.now();
    const stop = () => {
      clearTimeout(timeout);
      if (this.firstWork.get(taskId)?.stop === stop) this.firstWork.delete(taskId);
    };
    const timeout = setTimeout(stop, 180_000).unref();
    this.firstWork.set(taskId, { fields, requested, stop });
    this.log("first-work-requested", fields);
    return stop;
  }

  observe(event: HostEvent): void {
    if (!this.firstWork.size || event.type !== "item.appended" || event.item.type !== "turn" || event.item.state !== "running") return;
    const session = this.host.store.getSession(event.item.sessionId);
    if (!session?.taskId || session.kind !== "main") return;
    const trace = this.firstWork.get(session.taskId);
    if (!trace || (trace.fields.sessionId && trace.fields.sessionId !== session.id) || keepsAcceptance(currentMessagePurpose(this.host.store, session.id))) return;
    trace.stop();
    this.log("first-work-turn", { ...trace.fields, sessionId: session.id, turnId: event.item.turnId, elapsedMs: Math.round(performance.now() - trace.requested) });
  }
}
