import { describe, expect, it } from "vitest";
import { workbenchEntries } from "../../shell/entries.js";
import { gorillaAttentionOf, gorillaTargetAvailable, settingsForAttention } from "./navigation.js";

it("keeps connection jumps available and refuses stale attention targets after revocation", () => {
  const legacy = workbenchEntries({ teamTasksEnabled: true });
  const chat = settingsForAttention({ kind: "chat", id: "test-chat" });
  const intake = settingsForAttention({ kind: "intake", id: "test-intake" });
  const error = settingsForAttention({ kind: "error", id: "test-error" });
  const connection = { section: "board", boardPage: "connection" } as const;
  expect([connection, chat, intake, error].map(target => gorillaTargetAvailable(legacy, target))).toEqual([true, true, true, true]);
  expect([connection, chat, intake, error].map(target => gorillaTargetAvailable({ ...legacy, orders: false, chat: false }, target))).toEqual([true, false, false, false]);
  expect([connection, chat, intake, error].map(target => gorillaTargetAvailable({ ...legacy, teamPlatform: false }, target))).toEqual([false, false, false, false]);
});

describe("猩球 Focus 跳转", () => {
  it("按待办类型定位到对应工单、聊天确认或接单检查状态", () => {
    expect(settingsForAttention({ kind: "intake", id: "ticket" })).toEqual({ section: "board", boardPage: "dispatch", attentionId: "ticket" });
    expect(settingsForAttention({ kind: "chat", id: "request" })).toEqual({ section: "chat", attentionId: "request" });
    expect(settingsForAttention({ kind: "error", id: "intake-error" })).toEqual({ section: "board", boardPage: "rules" });
  });

  it("跨窗口只传目标类型与 ID，忽略格式错误的目标", () => {
    expect(gorillaAttentionOf({ kind: "chat", id: "request", approve: true })).toEqual({ kind: "chat", id: "request" });
    for (const value of [null, "chat", { kind: "intake", id: "" }, { kind: "chat", id: 4 }, { kind: "other", id: "ticket" }]) {
      expect(gorillaAttentionOf(value)).toBeUndefined();
    }
  });
});
