import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelProfile, Session, SessionItem } from "@amo-studio/protocol";
import { RuntimeRouter } from "../../host-runtimes.js";
import { type RuntimeEvents, type SessionRuntimeApi } from "../../runtime/runtime.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";

const stores: Store[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  const store = new Store(":memory:");
  stores.push(store);
  const workspace = store.addWorkspace({ name: "test", path: process.cwd() });
  const profiles: ModelProfile[] = [{ id: "mock", label: "mock", runtime: "codex", provider: null, model: "mock" }];
  const task = store.createTask({ title: "Queue", workspaceId: workspace.id });
  const session = store.createSession({ taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "mock", workspaceId: workspace.id, title: "Queue", status: "running", writer: "workbench", runtimeRef: "mock-thread" });
  const status = (value: Session["status"]) => native.emit("event", store.appendEvent({ type: "session.upserted", session: store.updateSession(session.id, { status: value })! }));
  const sent = (itemId: string) => {
    const item = store.getItem(itemId)!;
    if (item.type !== "user") throw new Error("Expected a user row");
    const { delivery: _delivery, deliveryReason: _reason, ...rest } = item;
    native.emit("event", store.appendEvent({ type: "item.updated", item: store.replaceItem(rest) }));
    status("running");
    return { mode: "start" as const };
  };
  const native = Object.assign(new EventEmitter<RuntimeEvents>(), {
    resend: vi.fn(async (_id: string, itemId: string, _images: unknown, options: Parameters<NonNullable<SessionRuntimeApi["resend"]>>[3]) => {
      options?.beforeDispatch?.();
      return sent(itemId);
    }),
  });
  const router = new RuntimeRouter(store, profiles, { codex: native as unknown as SessionRuntimeApi });
  const host = new HostService(store, router, profiles, { deferWorkflows: true });
  const { sessions } = host;
  const inbox = sessions.inbox;
  inbox.watch();
  const enqueue = async (text: string): Promise<SessionItem> => {
    expect(await sessions.sendMessage(session.id, text, [], [], { afterTurn: true, fromPerson: true })).toEqual({ mode: "queue" });
    return inbox.held(session.id).at(-1)!;
  };
  return { host, profiles, store, session, sessions, inbox, native, enqueue, status, sent };
}

describe("queued message withdrawal", () => {
  it("persists drag order, rejects stale/duplicate IDs and dispatches one row per turn", async () => {
    const f = fixture();
    const sid = f.session.id;
    const a = await f.enqueue("甲");
    const b = await f.enqueue("乙");
    const c = await f.enqueue("丙");
    const ids = [a.id, b.id, c.id];
    const order = [c.id, a.id, b.id];
    await f.inbox.flush(sid);
    expect(() => f.inbox.reorderQueued(sid, ids, [a.id, a.id, b.id])).toThrow(/无效/);
    f.inbox.reorderQueued(sid, ids, order);
    expect(f.store.getItem(c.id)).toMatchObject({ seq: c.seq, queueOrder: a.seq, text: "丙" });
    expect(f.inbox.held(sid).map(row => row.id)).toEqual(order);
    await f.inbox.flush(sid);
    expect(() => f.inbox.reorderQueued(sid, ids, ids)).toThrow(/变化/);
    f.inbox.changeQueued(sid, a.id, { text: "甲改", originalText: "甲" });
    const d = await f.enqueue("丁");
    f.inbox.changeQueued(sid, b.id);
    const expected = [c.id, a.id, d.id];
    expect(f.inbox.held(sid).map(row => row.id)).toEqual(expected);
    for (let i = 0; i < expected.length; i++) {
      const reply = f.store.appendItem({ id: `reply-${i}`, sessionId: sid, createdAt: a.createdAt, type: "agent", markdown: `答复 ${i}`, streaming: false });
      f.status("idle");
      await f.inbox.flush(sid);
      expect(f.native.resend.mock.calls.map(call => call[1])).toEqual(expected.slice(0, i + 1));
      expect(f.store.getItem(expected[i]!)).toMatchObject({ seq: [c, a, d][i]!.seq, dispatchAfterSeq: reply.seq });
    }
    expect(f.store.getItem(a.id)).toMatchObject({ text: "甲改" });
  });

  it.each([true, false])("only replays rows interrupted before dispatch on restart (started=%s)", async started => {
    const f = fixture();
    const row = await f.enqueue("queued while busy");
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    f.native.resend.mockImplementationOnce(async (_id, _item, _images, options) => {
      if (started) options?.beforeDispatch?.();
      await wait;
      throw new Error("connection closed");
    });
    f.status("idle");
    try {
      await vi.waitFor(() => expect(f.native.resend).toHaveBeenCalledOnce());
      const closed = vi.fn();
      const end = f.host.stopWorkflows().then(closed);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(closed).not.toHaveBeenCalled();
      release();
      await end;
      expect(f.store.getItem(row.id)).toMatchObject({ delivery: started ? "unsent" : "held" });
      const adapter = Object.assign(new EventEmitter<RuntimeEvents>(), { resend: vi.fn(async (_s: string, id: string) => f.sent(id)) });
      const next = new HostService(f.store, new RuntimeRouter(f.store, f.profiles, { codex: adapter as unknown as SessionRuntimeApi }), f.profiles, { deferWorkflows: true });
      next.sessions.inbox.watch();
      await next.sessions.inbox.flush(f.session.id);
      expect(adapter.resend).toHaveBeenCalledTimes(started ? 0 : 1);
      if (!started) expect(adapter.resend.mock.calls[0]![1]).toBe(row.id);
      await next.stopWorkflows();
    } finally { release(); }
  });

  it("keeps a withdrawn row terminal while dispatching the next follow-up", async () => {
    const f = fixture();
    const withdrawn = await f.enqueue("withdraw me");
    const next = await f.enqueue("follow-up");
    const later = await f.enqueue("another follow-up");
    f.inbox.changeQueued(f.session.id, withdrawn.id);
    const terminal = f.store.getItem(withdrawn.id);
    expect(terminal).toMatchObject({ delivery: "expired", queueCancelled: true, deliveryEndedAt: expect.any(String) });
    expect(() => f.inbox.changeQueued(f.session.id, withdrawn.id)).toThrow(expect.objectContaining({ code: "conflict" }));
    await expect(f.sessions.resend(f.session.id, withdrawn.id)).rejects.toMatchObject({ code: "read_only" });
    f.status("idle");
    await f.inbox.flush(f.session.id);
    expect(f.native.resend.mock.calls.map((call) => call[1])).toEqual([next.id]);
    expect(f.store.getItem(withdrawn.id)).toEqual(terminal);
    expect(f.store.getItem(next.id)).not.toHaveProperty("delivery");
    expect(f.store.getItem(later.id)).toMatchObject({ delivery: "held" });
    f.status("idle");
    await f.inbox.flush(f.session.id);
    expect(f.native.resend.mock.calls.map((call) => call[1])).toEqual([next.id, later.id]);
  });

  it.each(["flush", "send now"] as const)("rejects withdrawal during %s and after delivery", async (mode) => {
    const f = fixture();
    const item = await f.enqueue("deliver me");
    const next = await f.enqueue("withdraw while the first dispatch waits");
    const entered = gate();
    const release = gate();
    f.native.resend.mockImplementationOnce(async (_id, itemId, _images, options) => {
      entered.resolve();
      await release.promise;
      options?.beforeDispatch?.();
      return f.sent(itemId);
    });
    if (mode === "flush") f.status("idle");
    const delivery = mode === "flush" ? f.inbox.flush(f.session.id) : f.sessions.sendNow(f.session.id, item.id);
    await entered.promise;
    try {
      expect(f.store.getItem(item.id)).toMatchObject({ delivery: "held" });
      expect(() => f.inbox.changeQueued(f.session.id, item.id)).toThrow(expect.objectContaining({ code: "conflict" }));
      await expect(f.sessions.sendNow(f.session.id, item.id)).rejects.toMatchObject({ code: "conflict" });
      f.inbox.changeQueued(f.session.id, next.id);
    } finally {
      release.resolve();
      await delivery;
    }
    expect(() => f.inbox.changeQueued(f.session.id, item.id)).toThrow(expect.objectContaining({ code: "conflict" }));
    expect(f.native.resend).toHaveBeenCalledTimes(1);
    expect(f.native.resend.mock.calls[0]?.[3]?.now).toBe(mode === "send now" ? true : undefined);
    expect(f.store.getItem(item.id)).not.toHaveProperty("delivery");
    expect(f.store.getItem(next.id)).toMatchObject({ delivery: "expired", queueCancelled: true });
  });

  it("reuses the active flush when the runtime synchronously publishes a session event", async () => {
    const f = fixture();
    const item = await f.enqueue("deliver me");
    const entered = gate();
    const release = gate();
    let reentrant: Promise<void> | undefined;
    f.native.resend.mockImplementationOnce(async (_id, itemId) => {
      f.status("idle");
      reentrant = f.inbox.flush(f.session.id);
      entered.resolve();
      await release.promise;
      return f.sent(itemId);
    });
    f.store.updateSession(f.session.id, { status: "idle" });
    const delivery = f.inbox.flush(f.session.id);
    await entered.promise;
    try {
      expect(reentrant).toBe(delivery);
      expect(() => f.inbox.changeQueued(f.session.id, item.id)).toThrow(expect.objectContaining({ code: "conflict" }));
    } finally {
      release.resolve();
      await Promise.all([reentrant, delivery]);
    }
    expect(f.native.resend).toHaveBeenCalledTimes(1);
  });

  it("preserves failed delivery for retry and keeps the managed notification outside public withdrawal", async () => {
    const f = fixture();
    const item = await f.enqueue("retry me");
    const noticeId = "managed-notification";
    await f.inbox.put(f.session.id, "managed update", undefined, noticeId, { purpose: "notification" });
    expect(() => f.inbox.changeQueued(f.session.id, noticeId)).toThrow(expect.objectContaining({ code: "conflict" }));
    f.native.resend.mockRejectedValueOnce(new Error("transport failed"));
    f.status("idle");
    await f.inbox.flush(f.session.id);
    expect(f.store.getItem(item.id)).toMatchObject({ delivery: "unsent", deliveryReason: "transport failed" });
    expect(f.store.getItem(noticeId)).toMatchObject({ messagePurpose: "notification" });
    expect(f.store.getItem(noticeId)).not.toHaveProperty("delivery");
    expect(() => f.inbox.changeQueued(f.session.id, item.id)).toThrow(expect.objectContaining({ code: "conflict" }));
    f.status("idle");
    await f.inbox.flush(f.session.id);
    await f.sessions.resend(f.session.id, item.id);
    expect(f.native.resend.mock.calls.map((call) => call[1])).toEqual([item.id, noticeId, item.id]);
    expect(f.store.getItem(item.id)).not.toHaveProperty("delivery");
    expect(f.store.getItem(item.id)).not.toHaveProperty("deliveryReason");
  });
});
