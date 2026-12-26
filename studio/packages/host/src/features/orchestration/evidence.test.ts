import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskResult } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it } from "vitest";
import { Store } from "../../store/store.js";
import { assertEvidenceProvided, evidenceBody, evidenceBrief, modelEvidencePage } from "./evidence.js";

function delivery(): TaskResult {
  return {
    id: "result-1", taskId: "child", sessionId: "worker", managerTaskId: null, state: "submitted",
    summary: "核对入口", verification: "复核完毕", createdAt: "2026-12-26T01:00:00Z", updatedAt: "2026-12-26T01:00:00Z",
    acceptanceChecks: Array.from({ length: 8 }, (_, i) => ({ criterion: "检查项 " + (i + 1), status: "verified", detail: "长证据原文".repeat(730) + "末项" })),
  };
}

it("resumes the same evidence across a database reopen and retires it on a thread change or purge", () => {
  const root = mkdtempSync(join(tmpdir(), "amo-evidence-reopen-"));
  const path = join(root, "studio.db");
  let store = new Store(path);
  try {
    const workspace = store.addWorkspace({ name: "工作区", path: root });
    const task = store.createTask({ title: "主控", workspaceId: workspace.id, lead: true });
    const session = store.createSession({ taskId: task.id, title: "验收", kind: "main", parentId: null, topicId: null,
      workspaceId: workspace.id, runtime: "codex", runtimeRef: "thread-one", profileId: "mock", status: "idle", writer: "workbench" });
    const result = { ...delivery(), managerTaskId: task.id };
    const key = "orchestration.evidenceReads:" + session.id;
    const read = (offset = 0) => modelEvidencePage(store, result, { sessionId: session.id, section: "evidence", offset });
    const assertComplete = () => assertEvidenceProvided(store, store.getSession(session.id)!, result);
    const first = read();
    expect(first.nextOffset).toBe(24000);
    expect(assertComplete).toThrow("尚未读齐");
    expect(store.getKv(key)?.value).not.toContain("长证据原文");
    store.close();
    store = new Store(path);
    const last = read(first.nextOffset!);
    expect(first.text + last.text).toBe(evidenceBody(result));
    expect(last.missing).toEqual([]);
    expect(assertComplete).not.toThrow();
    expect(read().reused).toBe(true);
    store.updateSession(session.id, { runtimeRef: "thread-two" });
    expect(assertComplete).toThrow("尚未读齐");
    expect(read().reused).toBeUndefined();
    store.purge({ sessionIds: [session.id], taskIds: [], topicIds: [], workspaceIds: [] });
    expect(store.getKv(key)).toBeFalsy();
  } finally {
    if (store.db.isOpen) store.close();
    removeTempDir(root);
  }
});

it("keeps the human verdict and state visible without returning historical evidence again", () => {
  const sample = delivery();
  for (const state of ["accepted", "returned"] as const) {
    const review = state === "accepted" ? "核对通过" : "缺少第二种输入，请补测。";
    const result = { ...sample, state, review };
    const text = evidenceBrief(result).text;
    expect(JSON.parse(text)).toMatchObject({ state, review, counts: { verified: 8 } });
    expect(text).not.toContain("长证据原文");
    expect(text.length).toBeLessThan(evidenceBody(result).length / 10);
  }
});
