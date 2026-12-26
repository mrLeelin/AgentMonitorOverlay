import { describe, expect, it } from "vitest";
import type { SessionItem } from "@amo-studio/protocol";
import { buildReplyPreviews, extractReplyLines, replyBookmarkAnchor, tickVisual } from "./replyNavModel.js";

let nextSeq = 1;

function userItem(id: string, text: string): SessionItem {
  return { id, sessionId: "s1", seq: nextSeq++, type: "user", text, createdAt: "2026-12-26T00:00:00Z" };
}

function agentItem(id: string, markdown: string): SessionItem {
  return { id, sessionId: "s1", seq: nextSeq++, type: "agent", markdown, streaming: false, createdAt: "2026-12-26T00:00:01Z" };
}

describe("replyNavModel", () => {
  it("extracts readable reply preview lines with bullet normalization and truncation", () => {
    const md = [
      "已恢复「AmoStudio 上游观察员」主控。",
      "",
      "- **主控**和原执行机器人均已开始运行。",
      "- 两条`待答问题`已解除。",
      "- 第四行会被截断省略。",
    ].join("\n");
    const result = extractReplyLines(md);
    expect(result.lines).toEqual([
      "已恢复「AmoStudio 上游观察员」主控。",
      "• 主控和原执行机器人均已开始运行。",
      "• 两条待答问题已解除。",
    ]);
    expect(result.truncated).toBe(true);
  });

  it("pairs each agent reply with its preceding user prompt and falls back cleanly", () => {
    const items: SessionItem[] = [
      agentItem("a0", "开场白第一行\n第二行说明"),
      userItem("u1", "那你恢复一下这个 主控\n补充细节"),
      agentItem("a1", "已恢复主控。\n- 一切正常"),
    ];
    const previews = buildReplyPreviews(items);
    expect(previews.get("a0")).toMatchObject({
      title: "开场白第一行",
      lines: ["第二行说明"],
    });
    expect(previews.get("a1")).toMatchObject({
      title: "那你恢复一下这个 主控",
      lines: ["已恢复主控。", "• 一切正常"],
    });
  });

  it("computes resting and fisheye hover widths and tones", () => {
    // Resting: uniform 6px bars with active & visible highlights.
    expect(tickVisual(0, null, 2, [1, 2])).toEqual({ width: 6, tone: "dim" });
    expect(tickVisual(1, null, 2, [1, 2])).toEqual({ width: 6, tone: "visible" });
    expect(tickVisual(2, null, 2, [1, 2])).toEqual({ width: 6, tone: "active" });

    // Hovered at index 4: symmetric fisheye curve (24, 16, 12, 8, 6).
    expect(tickVisual(4, 4, 2, [1, 2])).toEqual({ width: 24, tone: "hovered" });
    expect(tickVisual(3, 4, 2, [1, 2])).toEqual({ width: 16, tone: "near" });
    expect(tickVisual(2, 4, 2, [1, 2])).toEqual({ width: 12, tone: "active" });
    expect(tickVisual(1, 4, 2, [1, 2])).toEqual({ width: 8, tone: "dim" });
    expect(tickVisual(0, 4, 2, [1, 2])).toEqual({ width: 6, tone: "dim" });
  });

  it("builds a bookmark SelectionAnchor from the opening passage of an agent reply", () => {
    const anchor = replyBookmarkAnchor("a1", "\n\n第一段结论。\n\n第二段展开。");
    expect(anchor).toMatchObject({
      itemId: "a1",
      quote: "第一段结论。",
      start: 2,
      end: 8,
    });
    expect(replyBookmarkAnchor("a2", "   \n  ")).toBeNull();
  });
});
