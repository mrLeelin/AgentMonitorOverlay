import { expect, it } from "vitest";
import { DEFAULT_BOT_PREFERENCES, type StudioBot } from "@amo-studio/protocol";
import { groupReplyTargets, inferCoordination, suggestedMode } from "./groupRouting.js";

it("uses the summary recommendation only for automatic planning and never upgrades a discussion", () => {
  const recommendation = "建议方式：接力\n先处理，再检查。";
  expect(suggestedMode({ mode:"collaborate", automatic:true }, recommendation)).toBe("relay");
  expect(suggestedMode({ mode:"discuss", automatic:true }, recommendation)).toBe("discuss");
  expect(suggestedMode({ mode:"collaborate" }, recommendation)).toBe("collaborate");
  expect(suggestedMode({ mode:"collaborate", automatic:true }, "正文提及建议方式：接力")).toBe("collaborate");
});

it("suggests group coordination for explicit requests while leaving ordinary messages alone", () => {
  expect(inferCoordination("优化聊天界面，讨论好方案再动手")).toBe("collaborate");
  expect(inferCoordination("请大家一起讨论一下布局，先别开工")).toBe("discuss");
  expect(inferCoordination("@设计 检查布局，然后 @测试 复核交互")).toBe("relay");
  for (const text of ["收到", "如何使用接力执行？", "不要协作完成", "先聊聊，别开工", "@设计 @测试 分别提个建议"])
    expect(inferCoordination(text)).toBeUndefined();
});

const bot = (id: string, name: string, enabled = true): StudioBot => ({
  id, name, enabled, profileId: "mock", workspaceId: null, taskId: null, homeSessionId: null, purpose: "", memory: "",
});
const members = [bot("a", "审核员"), bot("b", "审核员2"), bot("c", "Build Bot"), bot("d", "已暂停", false), { ...bot("e", "不收消息"), preferences: { ...DEFAULT_BOT_PREFERENCES, receiveMessages: false } }];

it("uses the reply preference for plain messages", () => {
  expect(groupReplyTargets("请检查日志。", members, "bot:b")).toEqual(["b"]);
  expect(groupReplyTargets("请检查日志。", members, "all")).toEqual(["a", "b", "c"]);
  expect(groupReplyTargets("今天先记下来。", members, "mentions")).toEqual([]);
});

it("routes mentions to whole member names, even when they contain spaces or share a prefix", () => {
  expect(groupReplyTargets("给你：＠审核员２ @BUILD BOT。", members, "bot:a")).toEqual(["b", "c"]);
  expect(groupReplyTargets("（@审核员） @审核员。", members, "mentions")).toEqual(["a"]);
  expect(groupReplyTargets("x@审核员 @审核员2号", members, "mentions")).toEqual([]);
});

it("routes everyone to the enabled members and skips a named paused member without falling back", () => {
  expect(groupReplyTargets("@EVERYONE 查一下。", members, "mentions")).toEqual(["a", "b", "c"]);
  expect(groupReplyTargets("@不收消息", members, "bot:a")).toEqual([]);
  expect(groupReplyTargets("@已暂停", members, "bot:a")).toEqual([]);
  expect(groupReplyTargets("回复", members, "bot:d")).toEqual([]);
});
