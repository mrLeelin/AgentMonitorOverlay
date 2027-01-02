import type { SessionItem } from "@amo-studio/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { deliveryTimeline, progressDelivery, type TranscriptDeliveryCard } from "./deliveryTimeline.js";
import { Transcript } from "./Transcript.js";
import { buildTranscript } from "./turns.js";

it("places an intervening report before a later standalone bot assignment", () => {
  const segments = buildTranscript([...round(10), { type: "notice", level: "info", id: "bot-assignment:task-later", seq: 20, sessionId: "s", createdAt: time(20), message: "新的任务" }], false);
  expect(segments).toHaveLength(2);
  expect(deliveryTimeline(segments, [card("version", 15)], false).get(0)?.[0]?.id).toBe("version");
});

const time = (sec: number) => new Date(sec * 1000).toISOString();
const card = (id: string, sec: number, turnItemId?: string): TranscriptDeliveryCard => ({
  id, at: time(sec), ...(turnItemId ? { turnItemId } : {}), content: id,
});

const owner = { taskId:"original", workspaceId:"project" };
const delivery = (version: number, content: string, task = owner): TranscriptDeliveryCard => ({
  ...card(content,version*10),progress:{...task,version,createdAt:time(version*10),content},
});

it("pins a progress reply to its version and resolves old replies only as of the question",()=>{
  const cards=[delivery(1,"first"),delivery(2,"second")];
  const read=(sec:number,version?:number)=>progressDelivery(cards,owner,time(sec),version);
  expect(read(15)).toBe("first");
  expect(read(20)).toBe("second");
  expect(read(40,1)).toBe("first");
  expect(read(40,2)).toBe("second");
  expect(read(40,0)).toContain("提问时没有可用的交付");
  expect(read(5)).toContain("提问时没有可用的交付");
  expect(read(40,8)).toContain("无法在这里显示第 8 版");
});

it("never substitutes a visible report from another task or workspace for an unavailable delivery",()=>{
  const unrelated=[delivery(1,"other task",{...owner,taskId:"another"}),delivery(1,"other project",{...owner,workspaceId:"elsewhere"})];
  expect(progressDelivery([],owner,time(30))).toBeUndefined();
  expect(progressDelivery(unrelated,owner,time(30))).toBeUndefined();
  expect(progressDelivery(unrelated,owner,time(30),1)).toContain("无法在这里显示第 1 版");
  expect(progressDelivery([delivery(1,"correct"),...unrelated],owner,time(30),1)).toBe("correct");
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

it("keeps an unattached pending request at the visible end even when the source is pages away", () => {
  const segments = buildTranscript(Array.from({ length: 520 }, (_, i) => round(10 + 5 * i)).flat(), false);
  const request = { ...card("question", 1), requestFor: "original", pending: true };
  const receipt = { ...card("receipt", 1), requestFor: "original" };
  const slots = deliveryTimeline(segments, [request, receipt], true);
  expect([...slots]).toEqual([[segments.length - 1, [request]]]);
});
