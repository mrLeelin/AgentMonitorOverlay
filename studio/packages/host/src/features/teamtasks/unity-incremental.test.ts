import { expect, it, vi } from "vitest";
import type { TaskResult } from "@amo-studio/protocol";
import { Store } from "../../store/store.js";
import { setTaskExecutionPermission } from "../../store/task-execution-permission.js";
import * as history from "../repository/git.js";
import { readReview, reviewBrief, reviewKey } from "./unity-incremental.js";

it("narrows a repeat review to the frozen delta without treating an unavailable base as unchanged", async () => {
  const delta = vi.spyOn(history, "git").mockResolvedValueOnce("updated.cs\0").mockResolvedValueOnce("").mockRejectedValueOnce(new Error("missing"));
  const result = { id: "current", summary: "本轮", worktrees: [{ changedPaths: ["updated.cs", "earlier.cs"] }] } as TaskResult;
  const prior = { id: "prior", summary: "原审查依据" } as TaskResult;
  const brief = () => reviewBrief("isolated", result, "current", "base", prior, "原断言未通过");
  try {
    const changed = await brief();
    expect(changed).toContain("共享 PlayMode");
    result.unityEditModeTest = { file: "Assets/Tests/AmoEditMode/OrderTests.cs", method: "Probe.Test" };
    expect(changed).toContain("最早异常");
    expect(changed).toContain("下次实测");
    expect(changed).toContain("必需证据缺失");
    expect(changed).toContain("AMO_REVIEW_PASS current");
    expect(changed).toContain("updated.cs");
    expect(changed).not.toContain("earlier.cs");
    expect(changed).toContain("不要重读附件");
    const same = await brief();
    expect(same).toContain("共享 EditMode");
    expect(same).toContain("文件无变化");
    expect(same).toContain("原断言未通过");
    expect(same).toContain("AMO_REVIEW_BLOCK current");
    const missing = await brief();
    expect(missing).toContain("完整改动清单");
    expect(missing).toContain("earlier.cs");
    expect(missing).not.toContain("文件无变化");
  } finally { delta.mockRestore(); }
});

it("only accepts a completed read-only reply from the requested inquiry, session and exact frozen commit", () => {
  const store = new Store(":memory:");
  try {
    const workspaceId = store.addWorkspace({ name: "隔离复核", path: process.cwd() }).id;
    const taskId = store.createTask({ title: "主控", workspaceId, lead: true }).id;
    const reviewerId = store.createTask({ title: "复核", workspaceId, managerTaskId: taskId, column: "done" }).id;
    const session = (taskId: string) => store.createSession({ taskId, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "test", workspaceId, title: "隔离会话", status: "idle", writer: "workbench", runtimeRef: null }).id;
    const leadId = session(taskId), sessionId = session(reviewerId);
    setTaskExecutionPermission(store, reviewerId, "read-only");
    const result = { taskId, id: "delivery", unityReviewTaskId: reviewerId } as TaskResult;
    const commit = "a".repeat(40), relayId = "read-change", createdAt = new Date().toISOString();
    const review = () => readReview(store, result, commit);
    store.setKv(reviewKey(result, commit), JSON.stringify({ reviewerId, leadId, sessionId, relayId }));
    const relay = { id: relayId, text: "核对", fromTaskId: taskId, fromSessionId: leadId, toTaskId: reviewerId, purpose: "inquiry" as const,
      sessionId, createdAt, decidedAt: createdAt };
    store.putRelay({ ...relay, state: "pending" });
    expect(review()?.state).toBe("waiting");
    store.putRelay({ ...relay, state: "delivered" });
    const common = { sessionId, createdAt, messagePurpose: "inquiry" as const };
    store.appendItem({ ...common, id: "i-relay-" + relayId, type: "user", relayFromSessionId: leadId, text: "核对" });
    const turn = store.appendItem({ ...common, type: "turn", state: "running", id: "check", turnId: "first", startedAt: createdAt });
    const answer = store.appendItem({ ...common, id: "verdict", type: "agent", streaming: false, markdown: "结果\nAMO_REVIEW_PASS " + commit });
    if (turn.type !== "turn" || answer.type !== "agent") throw new Error("fixture");
    expect(review()?.state).toBe("waiting");
    store.replaceItem({ ...turn, state: "completed" });
    expect(review()).toMatchObject({ state: "passed", itemId: answer.id });
    expect(readReview(store, result, "b".repeat(40))).toBeUndefined();
    for (const invalid of ["通过", "AMO_REVIEW_PASS " + commit, "结果\nAMO_REVIEW_PASS " + "b".repeat(40),
      "结果\nAMO_REVIEW_BLOCK " + commit + "\nAMO_REVIEW_PASS " + commit]) {
      store.replaceItem({ ...answer, markdown: invalid });
      expect(review()?.state).toBe("failed");
    }
    store.replaceItem({ ...answer, markdown: "漏测重开\nAMO_REVIEW_BLOCK " + commit });
    store.appendItem({ ...common, type: "turn", state: "completed", id: "another", turnId: "second", startedAt: createdAt });
    store.appendItem({ ...common, id: "other", type: "agent", streaming: false, markdown: "无关回复\nAMO_REVIEW_PASS " + commit });
    expect(review()).toMatchObject({ state: "blocked", summary: "漏测重开" });
    setTaskExecutionPermission(store, reviewerId, "workspace-write");
    expect(review()?.state).toBe("failed");
  } finally { store.close(); }
});
