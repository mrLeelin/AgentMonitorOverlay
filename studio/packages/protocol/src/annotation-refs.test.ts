import { describe, expect, it } from "vitest";
import { composeAnnotationRefs, composeHandoffContext, composeRoleUpdate, splitAnnotationRefs, splitHandoffContext, splitRoleUpdate } from "./api.js";

describe("annotation references in a message", () => {
  it("puts the referenced annotations after the text, numbered, and reads them back", () => {
    const refs = [
      { n: 2, quote: "第二行\n第三行", note: "这里换成表驱动" },
      { n: 1, quote: "先读配置", note: "配置可能为空" },
    ];
    const message = composeAnnotationRefs("按这两条改一下", refs);
    expect(message).toBe("按这两条改一下\n\n【引用的批注】\n【批注1】针对你回复中的这段：\n> 先读配置\n我的批注：配置可能为空\n\n【批注2】针对你回复中的这段：\n> 第二行\n> 第三行\n我的批注：这里换成表驱动");
    expect(splitAnnotationRefs(message)).toEqual({ text: "按这两条改一下", refs: [refs[1], refs[0]] });
  });

  it("works with no text of the person's own, and leaves other messages alone", () => {
    const message = composeAnnotationRefs("  ", [{ n: 3, quote: "q", note: "第一行\n第二行" }]);
    expect(message.startsWith("【引用的批注】\n【批注3】")).toBe(true);
    expect(splitAnnotationRefs(message)).toEqual({ text: "", refs: [{ n: 3, quote: "q", note: "第一行\n第二行" }] });
    expect(splitAnnotationRefs("普通消息\n\n【引用的批注】\n随便写的")).toEqual({ text: "普通消息\n\n【引用的批注】\n随便写的", refs: [] });
    expect(composeAnnotationRefs("只有文字", [])).toBe("只有文字");
  });
});

describe("role updates (2026-10-17)", () => {
  it("goes after everything else and comes back off", () => {
    const sent = composeRoleUpdate(composeAnnotationRefs("看这里", [{ n: 1, quote: "a", note: "b" }]), ["任务说明改成了：x"]);
    const { text, update } = splitRoleUpdate(sent);
    expect(update).toMatch(/^【AMO：你的任务有变化】\n- 任务说明改成了：x\n/);
    expect(splitAnnotationRefs(text)).toMatchObject({ text: "看这里", refs: [{ n: 1 }] });
    expect(composeRoleUpdate("原样", [])).toBe("原样");
    expect(splitRoleUpdate("没有更新")).toEqual({ text: "没有更新", update: null });
    expect(splitRoleUpdate(composeRoleUpdate("", ["a"])).text).toBe("");
  });
});

describe("hidden handoff context (2026-12-07)", () => {
  it("prepends digest ahead of user text and strips it cleanly before role updates", () => {
    const withRole = composeRoleUpdate("继续把单测补上", ["任务说明改成了：支持懒触发"]);
    const sent = composeHandoffContext(withRole, "## 初始需求\n重构跨渠道交接");
    const { text, handoff } = splitHandoffContext(sent);
    expect(handoff).toBe("## 初始需求\n重构跨渠道交接");
    expect(splitRoleUpdate(text)).toMatchObject({ text: "继续把单测补上" });
    expect(composeHandoffContext("普通消息", "   ")).toBe("普通消息");
    expect(splitHandoffContext("普通消息")).toEqual({ text: "普通消息", handoff: null });
    expect(splitHandoffContext(composeHandoffContext("", "仅前情"))).toEqual({ text: "", handoff: "仅前情" });
  });
});
