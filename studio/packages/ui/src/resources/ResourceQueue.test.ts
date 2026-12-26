import { expect, it } from "vitest";
import { queueLabel } from "./ResourceQueue.js";

it("explains the original Editor's unsaved scene wait without suggesting it will be discarded", () => {
  expect(queueLabel({
    provider: "unity-editor", resourceId: "project", label: "编辑器", projectName: "示例", taskId: "task", taskTitle: "核对面板",
    sessionId: "worker", state: "queued", position: 1, waitReason: "unsaved",
  })).toBe("等待处理未保存内容");
});
