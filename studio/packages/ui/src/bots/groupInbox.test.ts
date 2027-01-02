import { describe, expect, it } from "vitest";
import { unreadDeliveries } from "./groupInbox.js";

describe("unread chat deliveries", () => {
  it("notifies for the actual version, independently of ordinary messages and old history", () => {
    const first = { kind:"bot" as const, id:"bot", sessionId:"private", resultId:"first", createdAt:"2027-01-02T01:00:00.000Z" };
    const second = { ...first, resultId:"second", createdAt:"2027-01-02T03:00:00.000Z" };
    const group = { kind:"group" as const, id:"team", resultId:"team-v1", createdAt:"2027-01-02T02:00:00.000Z" };
    const history = { ...first, resultId:"history", createdAt:"2026-12-31T12:00:00.000Z" };
    const since = "2027-01-02T00:00:00.000Z";
    const seen = new Set([first.resultId]);
    expect(unreadDeliveries([history, first, group, second], seen, since)).toEqual([second, group]);
    seen.add(second.resultId);
    expect(unreadDeliveries([history, first, group, second], seen, since)).toEqual([group]);
    expect(unreadDeliveries([history, first, second], seen, since)).toEqual([]);
  });
});
