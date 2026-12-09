import { expect, it, vi } from "vitest";
import type { HostEvent, SessionItem } from "@amo-studio/protocol";
import { emitHostEvent, emitHostReconnect } from "../host/events.js";
import { subscribeSessionItems } from "../host/useSessionItems.js";
import { createTranscriptBuilder } from "./turns.js";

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
