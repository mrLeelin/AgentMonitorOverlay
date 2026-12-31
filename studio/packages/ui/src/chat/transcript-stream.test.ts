import { expect, it, vi } from "vitest";
import type { HostEvent, SessionItem } from "@amo-studio/protocol";
import { emitHostEvent, emitHostReconnect } from "../host/events.js";
import { subscribeSessionItems, createRecentHistory, type EarlierItems } from "../host/useSessionItems.js";
import { createTranscriptBuilder, previousPlan } from "./turns.js";

const sessionId = "stream";
const createdAt = "2026-12-09T00:00:00Z";
const base = (id: string, seq: number, turnId: string) => ({ sessionId, createdAt, id, seq, raw: { runtime: "codex" as const, method: "fixture", turnId } });
const durable = (item: SessionItem): HostEvent => ({ type: "item.updated", item, seq: 1 });
const delta = (itemId: string, append: string): HostEvent => ({ type: "item.delta", sessionId, itemId, append, seq: 1 });
const chunks = Array.from({ length: 240 }, (_, i) => `[${i}]`);
const old = base("old", 303, "history-100");
const tool = { ...old, id: "old-tool", type: "tool", kind: "command", name: "shell", summary: "old command", detail: "before", status: "running" } as const;
const approval = { ...old, seq: 304, id: "old-approval", type: "approval", approvalId: "a", kind: "command", summary: "old approval", state: "pending" } as const;
const question = { ...old, seq: 305, id: "old-question", type: "question", source: "mcp-form", message: "old form", state: "pending" } as const;
const answer = { ...base("stream-reply", 606, "live"), type: "agent", markdown: "Start ", streaming: true } as const;
const liveTurn = { ...base("stream-turn", 605, "live"), type: "turn", turnId: "live", state: "running", startedAt: createdAt } as const;

function history(): SessionItem[] {
  const items: SessionItem[] = [];
  for (let i = 0; i < 200; i++) {
    const turnId = `history-${i}`;
    items.push({ ...base(`user-${i}`, items.length + 1, turnId), type: "user", text: `History prompt ${i}` });
    items.push({ ...base(`turn-${i}`, items.length + 1, turnId), type: "turn", turnId, state: "completed", startedAt: createdAt, endedAt: createdAt });
    if (i === 100) items.push(tool, approval, question);
    items.push({ ...base(`answer-${i}`, items.length + 1, turnId), type: "agent", markdown: `History reply ${i}`, streaming: false });
  }
  items.push({ ...base("stream-user", 604, "live"), type: "user", text: "Stream prompt" }, liveTurn, answer);
  return items;
}

function collect(read: () => Promise<readonly SessionItem[]>, id = sessionId) {
  const snapshots: (readonly SessionItem[])[] = [];
  const error = vi.fn();
  const close = subscribeSessionItems(id, read, (items) => snapshots.push(items), error);
  return { snapshots, close, error, latest: () => snapshots.at(-1)! };
}

function deferredItems() {
  let resolve!: (items: readonly SessionItem[]) => void;
  const promise = new Promise<readonly SessionItem[]>((done) => { resolve = done; });
  return { promise, resolve };
}

it("shows recent messages before a slow read, without crossing Hosts or replaying invalid history", async () => {
  const cache = createRecentHistory(), link = { url: "local", token: "test" };
  const pages = { size: 4, read: async () => [], recent: cache, link };
  const slow = deferredItems(), snapshots: (readonly SessionItem[])[] = [];
  const ready: boolean[] = [];
  const open = (read: () => Promise<readonly SessionItem[]>) => subscribeSessionItems(sessionId, read, (rows, _, loaded) => {
    snapshots.push(rows);
    ready.push(loaded);
  }, vi.fn(), pages);
  const close = open(async () => [answer]);
  await Promise.resolve();
  close();
  emitHostEvent(delta(answer.id, "continued"));
  expect(cache.get({ ...link, token: "other" }, sessionId, 4)).toBeUndefined();
  snapshots.length = 0;
  const back = open(() => slow.promise);
  expect(ready.at(-1)).toBe(false);
  expect(snapshots[0]?.[0]).toMatchObject({ markdown: "Start continued" });
  emitHostEvent(delta(answer.id, " live"));
  emitHostEvent(durable({ ...answer, id: "other" }));
  expect(snapshots.at(-1)?.[0]).toMatchObject({ markdown: "Start continued live" });
  slow.resolve([answer]);
  await Promise.resolve();
  expect(ready.at(-1)).toBe(true);
  expect(snapshots.at(-1)?.[0]).toMatchObject({ markdown: "Start continued live" });
  back();
  emitHostEvent({ type: "items.reloaded", sessionId, seq: 2 });
  expect(cache.get(link, sessionId, 4)).toBeUndefined();
  cache.close();
});

it("bounds recent history and discards it on purge and reconnect", () => {
  const cache = createRecentHistory(), link = { url: "local", token: "test" };
  for (const id of ["a", "b", "c", "d"]) cache.save(link, id, 2, [liveTurn, answer, tool]);
  expect(cache.get(link, "a", 2)).toBeUndefined();
  expect(cache.get(link, "b", 2)).toEqual([answer, tool]);
  emitHostEvent({ type: "data.purged", seq: 1, sessionIds: ["b"], taskIds: [], workspaceIds: [], topicIds: [] });
  expect(cache.get(link, "b", 2)).toBeUndefined();
  expect(cache.get(link, "c", 2)).toBeDefined();
  emitHostReconnect();
  expect(cache.get(link, "c", 2)).toBeUndefined();
  cache.close();
});

it("keeps an older plan out of the transcript until its page loads and applies live updates once", async () => {
  const plan = { ...tool, name: "update_plan", status: "completed", summary: "0/2 已完成", detail: "→ 检查\n○ 验证" } as const;
  const build = createTranscriptBuilder();
  let earlier: EarlierItems | undefined;
  let current: readonly SessionItem[] = [];
  const read = vi.fn(async () => [plan, approval]);
  const close = subscribeSessionItems(sessionId, async () => [plan, approval, liveTurn, answer], (items, older) => { current = items; earlier = older; }, vi.fn(), { size: 2, read });
  try {
    await Promise.resolve();
    expect(current).toEqual([approval, liveTurn, answer]);
    expect(previousPlan(build(current, true), sessionId, earlier?.plan)?.plan.completed).toBe(0);
    const updated = { ...plan, summary: "1/2 已完成", detail: "✓ 检查\n→ 验证" };
    emitHostEvent(durable(updated));
    expect(earlier?.plan).toEqual(updated);
    await earlier!.load(() => {});
    expect(read).toHaveBeenCalledWith(liveTurn.seq);
    expect(earlier?.plan).toBeUndefined();
    expect(current).toEqual([updated, approval, liveTurn, answer]);
    expect(previousPlan(build(current, true), sessionId)?.plan.completed).toBe(1);
  } finally { close(); }
});

it("only detaches real earlier plans and keeps the latest one in the cached preview", async () => {
  const cache = createRecentHistory(), link = { url: "local", token: "test" };
  const pages = { size: 2, read: async () => [], recent: cache, link };
  const first = { ...tool, id: "first", seq: 304, name: "update_plan", status: "completed", summary: "0/1 已完成", detail: "→ 检查" } as const;
  const latest = { ...first, id: "last", seq: 305, summary: "1/1 已完成", detail: "✓ 检查" };
  const notice = { ...answer, id: "history-message", seq: 306, streaming: false };
  let visible: readonly SessionItem[] = [];
  let earlier: EarlierItems | undefined;
  const publish = (items: readonly SessionItem[], older?: EarlierItems) => { visible = items; earlier = older; };
  const close = subscribeSessionItems(sessionId, async () => [tool, first, latest, notice, liveTurn, answer], publish, vi.fn(), pages);
  await Promise.resolve();
  close();
  expect(visible).toEqual([tool, notice, liveTurn, answer]);
  expect(earlier?.plan).toBe(latest);
  emitHostEvent({ type: "item.appended", item: { ...answer, id: "next", seq: 607 }, seq: 1 });
  const slow = deferredItems();
  const back = subscribeSessionItems(sessionId, () => slow.promise, publish, vi.fn(), pages);
  try {
    expect(earlier?.plan).toBe(latest);
    expect(visible.map(i => i.id)).toEqual([answer.id, "next"]);
    slow.resolve([liveTurn, answer]);
    await slow.promise;
    expect(earlier?.plan).toBeUndefined();
  } finally { back(); cache.close(); }
});

it("drops the older checklist on reconnect when it was cleared while disconnected", async () => {
  const plan = { ...tool, name: "update_plan", status: "completed", summary: "0/1 已完成", detail: "→ 检查" } as const;
  const tail = [liveTurn, answer];
  let snapshot: readonly SessionItem[] = [plan, ...tail];
  const read = vi.fn(async () => snapshot);
  let earlier: EarlierItems | undefined;
  const failure = vi.fn();
  const close = subscribeSessionItems(sessionId, read, (_, older) => { earlier = older; }, failure, { size: 2, read: async () => [] });
  try {
    await Promise.resolve();
    expect(earlier?.plan).toBe(plan);
    read.mockRejectedValueOnce(new Error("offline"));
    emitHostReconnect();
    await vi.waitFor(() => expect(failure).toHaveBeenCalledWith("offline", expect.any(Function)));
    expect(earlier?.plan).toBe(plan);
    snapshot = tail;
    failure.mock.calls[0]![1]();
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(3);
    expect(earlier?.plan).toBeUndefined();
  } finally { close(); }
});

it("pages from the tail boundary, preserving pending forms, live changes and later appends", async () => {
  const rows = history();
  const initial = [approval, ...rows.slice(-4)];
  const page = deferredItems();
  const read = vi.fn(() => page.promise);
  let earlier: EarlierItems | undefined;
  let current: readonly SessionItem[] = [];
  const close = subscribeSessionItems(sessionId, async () => initial, (items, older) => { current = items; earlier = older; }, vi.fn(), { size: 4, read });
  try {
    await Promise.resolve();
    const request = earlier!.load;
    request(() => {});
    request(() => {});
    expect(read).toHaveBeenCalledExactlyOnceWith(initial[1]!.seq);
    const updated = { ...tool, detail: "updated while loading" };
    emitHostEvent(durable(updated));
    emitHostEvent({ type: "item.appended", item: { ...answer, id: "new", seq: 700 }, seq: 2 });
    page.resolve([tool, approval]);
    await page.promise;
    expect(current.filter(item => item.id === approval.id)).toHaveLength(1);
    expect(current[0]).toEqual(updated);
    expect(current.at(-1)?.id).toBe("new");
    expect(earlier).toBeUndefined();
  } finally { close(); }
});

it("ignores a stale older page after reconnect and retries a failed request at the same boundary", async () => {
  const tail = history().slice(-4);
  const stale = deferredItems();
  const read = vi.fn().mockRejectedValueOnce(new Error("offline")).mockReturnValueOnce(stale.promise);
  let earlier: EarlierItems | undefined;
  let current: readonly SessionItem[] = [];
  const close = subscribeSessionItems(sessionId, async () => tail, (items, older) => { current = items; earlier = older; }, vi.fn(), { size: 4, read });
  try {
    await Promise.resolve();
    earlier!.load(() => {});
    await Promise.resolve();
    expect(earlier?.error).toBe("offline");
    earlier!.load(() => {});
    expect(read.mock.calls[0]).toEqual(read.mock.calls[1]);
    emitHostReconnect();
    stale.resolve([tool]);
    await stale.promise;
    expect(current).toEqual(tail);
    expect(earlier?.loading).toBe(false);
  } finally { close(); }
});

it("measures publications and historical segment identity on the dense stream fixture", async () => {
  vi.useFakeTimers();
  const items = history();
  const buildTranscript = createTranscriptBuilder();
  const main = collect(async () => items);
  const second = collect(async () => items);
  try {
    await Promise.resolve();
    for (let offset = 0; offset < chunks.length; offset += 12) {
      for (const text of chunks.slice(offset, offset + 12)) emitHostEvent(delta(answer.id, text));
      await vi.advanceTimersByTimeAsync(5);
      if (offset === 48) expect(main.latest().at(-1)).toMatchObject({ markdown: `Start ${chunks.slice(0, 48).join("")}` });
    }
    let segments = buildTranscript(items, true);
    let replacedHistory = 0;
    const publications = main.snapshots.length - 1;
    for (const items of main.snapshots.slice(1)) {
      const next = buildTranscript(items, true);
      replacedHistory += next.slice(0, -1).filter((segment, i) => segment !== segments[i]).length;
      segments = next;
    }
    console.log(JSON.stringify({ items: items.length, historyTurns: 200, deltas: chunks.length, publications, replacedHistory }));
    expect(publications).toBe(5);
    expect(replacedHistory).toBe(0);
    expect(main.snapshots).toEqual(second.snapshots);
    expect(segments.at(-1)?.answer?.markdown).toBe(`Start ${chunks.join("")}`);
  } finally {
    main.close();
    second.close();
    vi.useRealTimers();
  }
});

it("keeps independent old-row updates and flushes the live tail before durable events", async () => {
  vi.useFakeTimers();
  const subscription = collect(async () => history());
  try {
    await Promise.resolve();
    const buildTranscript = createTranscriptBuilder();
    const before = buildTranscript(subscription.latest(), true);
    emitHostEvent(delta(answer.id, "answer"));
    emitHostEvent(delta(tool.id, " stdout"));
    emitHostEvent(delta(answer.id, " END"));
    const toolDone = { ...tool, status: "completed", detail: "updated output" } as const;
    const approved = { ...approval, state: "accepted" } as const;
    const answered = { ...question, state: "answered", values: {} } as const;
    for (const item of [toolDone, approved, answered]) {
      const preceding = buildTranscript(subscription.latest(), true);
      emitHostEvent(durable(item));
      const after = buildTranscript(subscription.latest(), true);
      expect(after[0]).toBe(preceding[0]);
      expect(after[100]).not.toBe(preceding[100]);
      expect(subscription.latest().find((entry) => entry.id === item.id)).toBe(item);
    }
    const flushed = subscription.snapshots[1]!;
    expect(flushed.at(-1)).toMatchObject({ markdown: "Start answer END", streaming: true });
    expect(flushed.find((item) => item.id === tool.id)).toMatchObject({ detail: "before stdout", status: "running" });
    expect(buildTranscript(subscription.latest(), true)[100]).not.toBe(before[100]);

    emitHostEvent(delta(answer.id, " last"));
    const final = { ...answer, markdown: "Start answer END last", streaming: false } as const;
    emitHostEvent(durable(final));
    emitHostEvent(durable({ ...liveTurn, state: "completed", endedAt: createdAt }));
    const snapshots = subscription.snapshots;
    expect(snapshots.at(-3)?.at(-1)).toMatchObject({ markdown: final.markdown, streaming: true });
    expect(snapshots.at(-2)?.at(-1)).toBe(final);
    expect(buildTranscript(subscription.latest(), false).at(-1)).toMatchObject({ answer: final, running: false, turn: { state: "completed" } });
    const count = snapshots.length;
    emitHostEvent(delta(answer.id, " ignored"));
    await vi.advanceTimersByTimeAsync(32);
    expect(snapshots).toHaveLength(count);
  } finally {
    subscription.close();
    vi.useRealTimers();
  }
});

it("replays reload races and retires a pending batch on session switch", async () => {
  vi.useFakeTimers();
  const items = history();
  const older = deferredItems();
  const newest = deferredItems();
  const read = vi.fn()
    .mockResolvedValueOnce(items)
    .mockReturnValueOnce(older.promise)
    .mockReturnValueOnce(newest.promise);
  const main = collect(read);
  let switched: ReturnType<typeof collect> | undefined;
  try {
    await Promise.resolve();
    emitHostEvent(delta(answer.id, "before"));
    emitHostReconnect();
    expect(main.latest().at(-1)).toMatchObject({ markdown: "Start before" });
    emitHostEvent(delta(answer.id, " during"));
    emitHostEvent({ type: "items.reloaded", sessionId, seq: 1 });
    newest.resolve(items);
    await Promise.resolve();
    expect(main.latest().at(-1)).toMatchObject({ markdown: "Start before during" });
    older.resolve([]);
    await Promise.resolve();
    expect(main.latest()).toHaveLength(items.length);

    emitHostEvent(delta(answer.id, " alone"));
    await vi.advanceTimersByTimeAsync(16);
    expect(main.latest().at(-1)).toMatchObject({ markdown: "Start before during alone" });
    emitHostEvent(delta(answer.id, " cancelled"));
    const oldPublications = main.snapshots.length;
    main.close();
    switched = collect(async () => [], "other");
    await Promise.resolve();
    emitHostEvent(delta(answer.id, " wrong session"));
    await vi.advanceTimersByTimeAsync(32);
    expect(main.snapshots).toHaveLength(oldPublications);
    expect(switched.snapshots).toEqual([[]]);
    expect(main.error).not.toHaveBeenCalled();
  } finally {
    main.close();
    switched?.close();
    vi.useRealTimers();
  }
});

it("takes the persisted final text after a disconnect, including chunks the window missed", async () => {
  const items = history();
  const final = { ...answer, streaming: false, markdown: "Start delivered missed END" } as const;
  const read = vi.fn()
    .mockResolvedValueOnce(items)
    .mockResolvedValueOnce([...items.slice(0, -1), final]);
  const subscription = collect(read);
  try {
    await Promise.resolve();
    emitHostEvent(delta(answer.id, "delivered"));
    emitHostReconnect();
    expect(subscription.latest().at(-1)).toMatchObject({ markdown: "Start delivered" });
    await Promise.resolve();
    expect(subscription.latest().at(-1)).toBe(final);
  } finally {
    subscription.close();
  }
});
