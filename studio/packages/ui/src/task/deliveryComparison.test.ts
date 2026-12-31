import { describe, expect, it } from "vitest";
import type { TaskResult } from "@amo-studio/protocol";
import { compareDeliveryText, deliveryText } from "./deliveryComparison.js";

describe("交付正文对照", () => {
  it("只取对应版本的原文、原会话回复或摘要", () => {
    const result = { id: "v1", summary: "摘要" } as TaskResult;
    const saved = { submissionReplies: { v1: "第一版", v2: "第二版" } };
    expect(deliveryText({ ...result, deliveryBody: "冻结正文" }, saved).source).toBe("冻结正文");
    expect(deliveryText(result, saved).source).toBe("第一版");
    expect(deliveryText(result, { submissionReplies: { v2: "第二版" } }).source).toBe("摘要");
  });
  it("成对展示改写，保留空行，统一 Windows 换行", () => {
    const rows = compareDeliveryText("相同\r\n旧段落\r\n\r\n", "相同\n新段落\n\n新增")!;
    expect(rows.filter(row => row.changed)).toEqual([
      { before: "旧段落\n", after: "新段落\n", changed: true },
      { before: "", after: "新增", changed: true },
    ]);
    expect(rows.map(row => row.before).join("")).toBe("相同\n旧段落\n\n");
    expect(rows.map(row => row.after).join("")).toBe("相同\n新段落\n\n新增");
    expect(compareDeliveryText("一致\r\n", "一致\n")?.[0]?.changed).toBe(false);
    expect(compareDeliveryText("大".repeat(500001), "新")).toBeNull();
  });
});
