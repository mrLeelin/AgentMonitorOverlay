import { expect, test } from "@playwright/test";
import type { Session, StateSnapshot, Task, TaskResult, Topic, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

test("a lead waits on the board until all child deliveries are accepted, then reopens with a child", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("lead-review-wait") });
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "等齐交付后验收" });
  const top = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "主控：等待全部子任务返回", workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local", requireUserReview: true, firstSession: { profileId: "codex-mock", text: "整理工作分工。" } });
  const worker = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "子任务：本轮停止后提交交付", workspaceId: ws.id, topicId: topic.id, managerTaskId: top.task.id, firstSession: { profileId: "codex-mock", text: "检查实现。" } });
  const waiting = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "子任务：等待完成", workspaceId: ws.id, topicId: topic.id, managerTaskId: top.task.id,
    firstSession: { profileId: "codex-mock", text: "先等待交付。" },
  });
  const column = async (id: string) => (await studio!.api<StateSnapshot>("GET", "/api/state")).tasks.find((t) => t.id === id)?.column;
  await page.getByTestId("scope-all").click();
  await expect.poll(async () => (await studio!.api<StateSnapshot>("GET", "/api/state")).sessions.find(s => s.id === worker.session.id)?.status, { timeout: 30_000 }).toBe("idle");
  expect(await column(worker.task.id)).toBe("doing");
  // The lead's own turn has settled too; a child ending a turn alone is insufficient.
  await expect.poll(async () => (await studio!.api<StateSnapshot>("GET", "/api/state")).sessions.find((s) => s.id === top.session.id)?.status).toBe("idle");
  await expect(page.getByTestId("column-doing").locator(`[data-task-id="${top.task.id}"]`)).toBeVisible();
  expect(await column(top.task.id)).toBe("doing");
  await screenshot(app, "studio", "lead-review-wait-pending", page);

  const evidence = (criterion: string) => [{ criterion, status: "verified", detail: "隔离流程已核对。" }];
  const leaf = await studio.api<TaskResult>("POST", `/api/tasks/${worker.task.id}/workflow/submit`, { sessionId: worker.session.id, summary: "实现已返回", verification: "隔离 mock 检查通过。", acceptanceChecks: evidence("第一项实现完成") });
  expect(await column(worker.task.id)).toBe("review");
  await studio.api("POST", `/api/tasks/${top.task.id}/workflow/review`, { sessionId: top.session.id, resultId: leaf.id, accept: true, review: "核对通过。" });
  expect(await column(top.task.id)).toBe("doing");
  const submit = () => studio!.api("POST", `/api/tasks/${top.task.id}/workflow/submit`, { sessionId: top.session.id, summary: "最终汇总", verification: "已核对直属交付。", acceptanceChecks: evidence("两项交付均已验收") });
  await expect(submit()).rejects.toThrow(/下级|交付|验收/);
  await expect(studio.api("PATCH", `/api/tasks/${waiting.task.id}`, { column: "done" })).rejects.toThrow(/直属主控验收/);
  await expect(submit()).rejects.toThrow(/下级|交付|验收/);
  await studio.api("PATCH", `/api/tasks/${waiting.task.id}`, { column: "doing" });
  const second = await studio.api<TaskResult>("POST", `/api/tasks/${waiting.task.id}/workflow/submit`, {
    sessionId: waiting.session.id, summary: "第二项已交付", verification: "隔离 mock 检查通过。", acceptanceChecks: evidence("第二项实现完成"),
  });
  await studio.api("POST", `/api/tasks/${top.task.id}/workflow/review`, { sessionId: top.session.id, resultId: second.id, accept: true, review: "核对通过。" });
  await submit();
  await expect.poll(() => column(top.task.id), { timeout: 30_000 }).toBe("review");
  await expect(page.getByTestId("column-review").locator(`[data-task-id="${top.task.id}"]`)).toBeVisible();
  await screenshot(app, "studio", "lead-review-wait-returned", page);

  await studio.api("PATCH", `/api/tasks/${waiting.task.id}`, { column: "doing" });
  await expect(page.getByTestId("column-doing").locator(`[data-task-id="${top.task.id}"]`)).toBeVisible();
  expect((await studio.api<Task>("PATCH", `/api/tasks/${top.task.id}`, { column: "review" })).column).toBe("doing");
});
