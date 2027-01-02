import { afterEach, describe, expect, it } from "vitest";
import { draftRoutingPicks, readComposerDraft, readSessionDraft, writeSessionDraft } from "./sessionDraft.js";
import { bindMention, editedPicks, mentionOffsets, moveMentions } from "../attach/mentions.js";

const store = new Map<string, string>();
const fake = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
};

describe("session drafts", () => {
  afterEach(() => {
    store.clear();
    delete (globalThis as { localStorage?: unknown }).localStorage;
  });

  it("keeps each session's draft apart, and forgets an emptied one", () => {
    (globalThis as { localStorage?: unknown }).localStorage = fake;
    writeSessionDraft("s1", "写到一半");
    writeSessionDraft("s2", "另一个");
    expect(readSessionDraft("s1")).toBe("写到一半");
    expect(readSessionDraft("s2")).toBe("另一个");
    writeSessionDraft("s1", "  ");
    expect(readSessionDraft("s1")).toBe("");
    expect(Object.keys(JSON.parse(store.get("amo.sessionDrafts")!))).toEqual(["s2"]);
  });

  it("keeps explicit routing IDs in an unsent message only until its mention is removed", () => {
    (globalThis as { localStorage?: unknown }).localStorage = fake;
    const picks = new Map([["派工组·设计", { kind: "routing" as const, id: "design" }]]);
    writeSessionDraft("s1", "帮我 @派工组·设计", 1, false, "", picks);
    expect(draftRoutingPicks("s1")).toEqual(picks);
    expect(draftRoutingPicks("s2").size).toBe(0);
    writeSessionDraft("s1", "帮我", 2, false, "", picks);
    expect(draftRoutingPicks("s1").size).toBe(0);
  });

  it("keeps only the most recent fifty", () => {
    (globalThis as { localStorage?: unknown }).localStorage = fake;
    for (let i = 0; i < 55; i++) writeSessionDraft(`s${i}`, `d${i}`, i);
    expect(readSessionDraft("s0")).toBe("");
    expect(readSessionDraft("s54")).toBe("d54");
    expect(Object.keys(JSON.parse(store.get("amo.sessionDrafts")!))).toHaveLength(50);
  });

  it("keeps an armed Goal with its own draft only, even before typing", () => {
    (globalThis as { localStorage?: unknown }).localStorage = fake;
    writeSessionDraft("s1", "", 1, true, "12000");
    expect(readComposerDraft("s1")).toEqual({ id: "s1", text: "", goal: true, goalBudget: "12000" });
    expect(readComposerDraft("s2").goal).toBe(false);
    writeSessionDraft("s1", "普通消息");
    expect(readComposerDraft("s1")).toEqual({ id: "s1", text: "普通消息", goal: false, goalBudget: "" });
  });

  it("retains explicit bot ids across a draft switch, never binds unpicked text", () => {
    (globalThis as { localStorage?: unknown }).localStorage = fake;
    const picks = new Map([["甲",bindMention({kind:"bot",id:"bot-A"},0)],["乙",bindMention({kind:"bot",id:"bot-B"},3)]]);
    writeSessionDraft("a","@甲 @乙 @丙 修复",10,false,"",picks);
    expect(draftRoutingPicks("a")).toEqual(picks);
    const kept = editedPicks("@甲 @乙 @丙 修复", "@乙 @丙 提问", picks, moveMentions(mentionOffsets(picks), 0, 3, 0));
    writeSessionDraft("a","@乙 @丙 提问",11,false,"",kept);
    expect([...draftRoutingPicks("a").keys()]).toEqual(["乙"]);
    expect(draftRoutingPicks("b").size).toBe(0);
    store.set("amo.sessionDrafts", JSON.stringify({ a: { text: "引用 @甲方", bots: [["甲", "bot-A"]] } }));
    expect(draftRoutingPicks("a").size).toBe(0);
  });

  it("works without storage", () => {
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    writeSessionDraft("s1", "x");
    expect(readSessionDraft("s1")).toBe("");
  });
});
