import { z } from "zod";
import type { HostEvent, Id, Session } from "@amo-studio/protocol";
import type { HostCore } from "../../core/feature.js";
import { HostError, isRemoteCopy, textPreview } from "../../core/shared.js";

export const peerWaitInput = z.object({
  sessionIds: z.array(z.string().trim().min(1).max(256)).min(1).max(16),
  mode: z.enum(["any", "all"]).optional(),
  timeoutMs: z.number().int().min(0).max(30000).optional(),
});

/** A snapshot alone is not a receipt. The inbox checks actual tool results after the caller finishes. */
export class PeerWaits {
  constructor(private readonly host: HostCore) {}

  private readonly pending = new Set<(event?: HostEvent) => void>();
  private readonly changed = (event: HostEvent) => {
    if (event.type === "session.upserted" || event.type === "task.upserted" ||
        ((event.type === "item.appended" || event.type === "item.updated") && (event.item.type === "turn" || event.item.type === "user"))) {
      for (const check of this.pending) check(event);
    }
  };

  stop() {
    for (const check of this.pending) check();
  }

  async read(callerId: Id, args: Record<string, unknown>, signal?: AbortSignal) {
    if (this.host.stopping || signal?.aborted) throw new HostError("conflict", "等待已取消。");
    const input = peerWaitInput.safeParse(args);
    if (!input.success) throw new HostError("bad_request", "请提供 1–16 个子会话编号，mode 为 any 或 all，timeoutMs 为 0–30000 的整数。");
    const { mode = "any", timeoutMs = 0 } = input.data;
    const ids = new Set(input.data.sessionIds);
    const caller = this.host.store.getSession(callerId);
    if (!caller?.taskId || caller.kind === "sub") throw new HostError("read_only", "只有发起子会话的任务会话可以查询。");
    const taskId = caller.taskId;
    const snapshot = () => {
      if (this.host.stopping || signal?.aborted) throw new HostError("conflict", "等待已取消。");
      const from = this.host.store.getSession(callerId);
      const task = this.host.store.getTask(taskId);
      if (!from || from.taskId !== taskId || from.archivedAt || from.writer === "archived" || isRemoteCopy(from) || !task || task.archivedAt || task.remote) {
        throw new HostError("read_only", "发起会话或任务已不可用。");
      }
      const sessions = Array.from(ids, id => {
        const s = this.host.store.getSession(id);
        if (!s || s.id === callerId || s.taskId !== taskId || s.startedBy !== callerId || s.kind !== "main" || isRemoteCopy(s) || s.archivedAt || s.writer === "archived") {
          throw new HostError("read_only", "只能查询本会话用 session_start 开启的同卡未归档子会话。");
        }
        return this.state(s);
      });
      const ready = mode === "all" ? sessions.every(s => s.done) : sessions.some(s => s.done);
      const needsInput = sessions.some(s => s.status.startsWith("awaiting-"));
      return { sessions, ready, needsInput };
    };
    const first = snapshot();
    if (!timeoutMs || first.ready || first.needsInput) return { ...first, timedOut: false };

    // Subscribe synchronously after reading. No lost event between the initial snapshot and registration.
    return new Promise<typeof first & { timedOut: boolean }>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        this.pending.delete(check);
        if (!this.pending.size) this.host.off("event", this.changed);
      };
      const cancel = () => {
        cleanup();
        reject(new HostError("conflict", "等待已取消。"));
      };
      const inspect = (timedOut: boolean) => {
        try {
          const current = snapshot();
          if (!timedOut && !current.ready && !current.needsInput) return;
          cleanup();
          resolve({ ...current, timedOut: timedOut && !current.ready && !current.needsInput });
        } catch (error) {
          cleanup();
          reject(error);
        }
      };
      const check = (event?: HostEvent) => {
        if (!event) return cancel();
        if (event.type === "session.upserted") {
          if (event.session.id === callerId && caller.status === "running" && event.session.status !== "running") return cancel();
          if (ids.has(event.session.id) || event.session.id === callerId) inspect(false);
        } else if (event.type === "task.upserted" && event.task.id === taskId) {
          inspect(false);
        } else if ((event.type === "item.appended" || event.type === "item.updated") && ids.has(event.item.sessionId)) {
          inspect(false);
        }
      };
      const timer = setTimeout(() => inspect(true), timeoutMs);
      signal?.addEventListener("abort", cancel, { once: true });
      if (!this.pending.size) this.host.on("event", this.changed);
      this.pending.add(check);
    });
  }

  private state(s: Session) {
    const status = { sessionId: s.id, status: s.status };
    const store = this.host.store;
    if (s.status === "running" || s.status.startsWith("awaiting-")) return { ...status, done: false };
    const [turn] = store.findItems(s.id, "turn", {}, { newest: true, limit: 1 });
    // A follow-up may be queued while the last turn is settling. Never serve its predecessor as the new answer.
    const [input] = store.findItems(s.id, "user", {}, { newest: true, limit: 1 });
    if (input?.type === "user" && !input.queueCancelled) {
      if (input.delivery === "unsent") return { ...status, done: true, outcome: "unsent" };
      // Codex clears delivery just before turn/start. The echo associates a steered input with its existing turn.
      const betweenTurns = !input.delivery && input.raw?.method === "user/inbox" && !input.raw.itemId &&
        input.communication?.kind === "relay" && input.communication.sender === s.startedBy && (!turn || input.seq > turn.seq);
      if (betweenTurns || input.delivery === "held" || input.delivery === "waiting") return { ...status, done: false, queued: true };
    }
    if (s.status === "interrupted" && !(turn?.type === "turn" && turn.state === "interrupted")) return { ...status, done: true, outcome: "interrupted" };
    if (s.status === "error" && !(turn?.type === "turn" && turn.state === "failed")) return { ...status, done: true, outcome: "failed" };
    if (turn?.type !== "turn" || turn.state === "running") return { ...status, done: false };
    const result = { ...status, done: true, turnId: turn.turnId, outcome: turn.state };
    if (turn.state === "interrupted") return result;
    const [reply] = turn.state === "completed" ? store.findItems(s.id, "agent", {}, { newest: true, limit: 1 }) : [];
    const answer = reply?.type === "agent" && !reply.streaming && reply.seq > turn.seq ? reply : undefined;
    const text = turn.state === "failed" ? turn.error : answer?.markdown.trim();
    if (!text) return result;
    const preview = textPreview(text, 300);
    return { ...result, preview, truncated: text !== preview, ...(s.reportTo === s.startedBy ? { itemId: answer?.id ?? turn.id } : {}) };
  }
}
