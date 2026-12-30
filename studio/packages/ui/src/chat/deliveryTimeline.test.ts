import type { SessionItem } from "@amo-studio/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { deliveryTimeline, type TranscriptDeliveryCard } from "./deliveryTimeline.js";
import { Transcript } from "./Transcript.js";
import { buildTranscript } from "./turns.js";

const time = (sec: number) => new Date(sec * 1000).toISOString();
const card = (id: string, sec: number, turnItemId?: string): TranscriptDeliveryCard => ({
  id, at: time(sec), ...(turnItemId ? { turnItemId } : {}), content: id,
});
function round(start: number, queued = false): SessionItem[] {
  const turnId = "turn-" + start;
  const base = (seq: number) => ({
    seq, createdAt: time(seq), sessionId: "s", id: "item-" + seq,
    raw: { turnId, method: "event", runtime: "codex" as const },
  });
  return [
    { ...base(start), type: "user", text: "提问" + start, ...(queued ? { afterTurn: true, createdAt: time(1) } : {}) },
    { ...base(start + 1), type: "turn", turnId, startedAt: time(start + 1), endedAt: time(start + 4), state: "completed" },
    { ...base(start + 2), type: "reasoning", text: "检查中", streaming: false },
    { ...base(start + 3), type: "agent", markdown: "答复" + start, streaming: false },
  ];
}

it.each(["compact", "standard", "detailed", "verbose"] as const)("keeps the report below the reply across later messages in %s", view => {
  const items = [...round(10), ...round(20)];
  const html = renderToStaticMarkup(createElement(Transcript, {
    items, session: null, view, model: "mock", annotations: [], busy: false, onApprove() {}, onJump() {},
    deliveryCards: [card("交付版本二", 22, "item-21"), card("交付版本一", 12, "item-11")],
  }));
  expect(html.match(/答复10|交付版本一|提问20|答复20|交付版本二/g)).toEqual(["答复10", "交付版本一", "提问20", "答复20", "交付版本二"]);
});

it("prefers the submitting turn over arrival time and sorts bot deliveries between turns", () => {
  const segments = buildTranscript([...round(10), ...round(20, true)], false);
  const cards = [card("new", 22), card("old", 16), card("delayed", 30, "item-11"), card("first", 15)];
  const slots = deliveryTimeline(segments, cards, false);
  expect(slots.get(0)?.map(c => c.id)).toEqual(["first", "old", "delayed"]);
  expect(slots.get(1)?.map(c => c.id)).toEqual(["new"]);
  expect(cards[0]?.id).toBe("new");
});

it("defers unloaded deliveries until their history page is available", () => {
  const cards = [card("before", 1), card("older", 15, "item-11")];
  expect(deliveryTimeline(buildTranscript(round(20), false), cards, true).size).toBe(0);
  const full = deliveryTimeline(buildTranscript([...round(10), ...round(20)], false), cards, false);
  expect(full.get(-1)?.[0]?.id).toBe("before");
  expect(full.get(0)?.[0]?.id).toBe("older");
  expect(deliveryTimeline([], cards, false).get(-1)).toEqual(cards);
});
