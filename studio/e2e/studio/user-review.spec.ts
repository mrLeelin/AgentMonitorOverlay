import { expect, test } from "@playwright/test";
import type { Session, SessionItem, StateSnapshot, Task, TaskResult, TaskWorkflow, Topic, Workspace } from "@amo-studio/protocol";
import { items, project, resultIn, workflow } from "../support/bot-lead-local.js";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });
const settled = async (taskId: string) => expect.poll(async () => (await studio!.api<StateSnapshot>("GET", "/api/state")).sessions.filter((s) => s.taskId === taskId).every((s) => /idle|completed|interrupted/.test(s.status)), { timeout: 30_000 }).toBe(true);

test("per-criterion evidence belongs to the delivery being reviewed after a return", async () => {
  studio = await launchStudio();
  const own = studio, { page, app } = own;
  const ws = await project(own, "acceptance-checks");
  const topic = await own.api<Topic>("POST", "/api/topics", { title: "倍率切换", workspaceIds: [ws.id] });
  const title = "验证连击倍率切换";
  const first = { summary: "连击期间倍率已锁定，按钮文字仍需修复。", verification: "本次验证使用编辑器中的回放场景。", acceptanceChecks: [
    { criterion: "连击期间锁定倍率", status: "verified", detail: "回放中连续点击三次，倍率始终为 2 倍。" },
    { criterion: "结算结束后恢复切档", status: "unverified", detail: "当前回放在结算前结束。" },
    { criterion: "手机触屏可以切档", status: "needs-human", detail: "请在手机上结束一轮连击，轻点倍率按钮，观察是否切到下一档。" },
    { criterion: "按钮显示当前倍率", status: "failed", detail: "回放中切到 3 倍后，按钮仍显示 2 倍。" },
  ] };
  const { task, session } = await own.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title, workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local", firstSession: { profileId: "codex-mock", text: `[[mcp: task_submit_result ${JSON.stringify(first)}]]` },
  });
  const v1 = await resultIn(own, task.id, "submitted", 30_000);
  expect(v1.acceptanceChecks).toEqual(first.acceptanceChecks);
  await settled(task.id);
  await page.getByTestId(`scope-topic-${topic.title}`).click();
  await page.getByRole("button", { name: "画布", exact: true }).click();
  await page.getByTestId("canvas-card").and(page.getByRole("button", { name: title, exact: true })).click();
  const detail = page.getByTestId("canvas-detail");
  const openEvidence = () => detail.getByRole("button", { name: "待你验收 · 查看证据", exact: true }).click();
  await openEvidence();
  const checks = detail.getByRole("region", { name: "完成条件" });
  for (const check of first.acceptanceChecks) {
    const row = checks.locator(`[data-status="${check.status}"]`);
    await expect(row.getByText(check.criterion, { exact: true })).toBeVisible();
    await expect(row.getByText(check.detail, { exact: true })).toBeVisible();
  }
  await checks.evaluate((element) => element.scrollIntoView({ block: "center" }));
  await screenshot(app, "studio", "delivery-acceptance-checks", page);
  const reason = "请修复倍率文字，并补测结算结束后的切档。";
  await detail.getByLabel("验收意见或退回原因").fill(reason);
  await detail.getByRole("button", { name: "退回修改", exact: true }).click();
  expect((await resultIn(own, task.id, "returned", 10_000)).id).toBe(v1.id);
  await expect.poll(async () => (await items(own, session.id)).some((item) => item.type === "user" && item.text.includes(reason))).toBe(true);
  await settled(task.id);
  const revised = [
    first.acceptanceChecks[0]!, { criterion: first.acceptanceChecks[1]!.criterion, status: "verified", detail: "完整回放到结算后，按钮可切换为 3 倍。" },
    first.acceptanceChecks[2]!, { criterion: first.acceptanceChecks[3]!.criterion, status: "verified", detail: "修复后回放同一场景，按钮文字随倍率更新为 3 倍。" },
  ];
  const v2 = await own.api<TaskResult>("POST", `/api/tasks/${task.id}/workflow/submit`, { sessionId: session.id, summary: "已补测结算后的切档。", verification: "重新运行完整回放。", acceptanceChecks: revised });
  expect(v2.id).not.toBe(v1.id);
  await openEvidence();
  await expect(detail.getByText(revised[1]!.detail, { exact: true })).toBeVisible();
  await expect(detail).not.toContainText(first.acceptanceChecks[1]!.detail);
  await expect(detail).not.toContainText(first.acceptanceChecks[3]!.detail);
  await expect(detail.getByText(revised[2]!.detail, { exact: true })).toBeVisible();
  await detail.getByLabel("验收意见或退回原因").fill("已在手机检查触屏切档。");
  await detail.getByRole("button", { name: "验收通过", exact: true }).click();
  expect((await resultIn(own, task.id, "accepted", 10_000)).id).toBe(v2.id);
  const history = (await workflow(own, task.id)).results;
  expect(history.find((result) => result.id === v1.id)).toMatchObject({ state: "returned", acceptanceChecks: first.acceptanceChecks });
  expect(history.find((result) => result.id === v2.id)).toMatchObject({ state: "accepted", reviewedBy: "user", acceptanceChecks: revised });
});

test("root final delivery waits for explicit user return and acceptance with matching persisted board state", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("user-final-review") });
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "投币验收" });
  const created = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "投币小游戏最终交付", workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local", firstSession: { profileId: "codex-mock", text: '[[mcp: task_submit_result {"summary":"投币小游戏已集成","verification":"隔离验证：投币触发一次，音效与画面同步。","acceptanceChecks":[{"criterion":"投币触发与音画同步","status":"verified","detail":"隔离验证：投币触发一次，音效与画面同步。"}]}]]' } });
  const workflow = () => studio!.api<TaskWorkflow>("GET", `/api/tasks/${created.task.id}/workflow`);
  const column = async () => (await studio!.api<StateSnapshot>("GET", "/api/state")).tasks.find((t) => t.id === created.task.id)?.column;
  await expect.poll(async () => (await workflow()).results.at(-1)?.state).toBe("submitted");
  await settled(created.task.id);
  expect(await column()).toBe("review");
  const first = (await workflow()).results.at(-1)!;
  await page.getByTestId("task-card").filter({ hasText: created.task.title }).click();
  await page.getByTestId("task-management-toggle").click();
  let result = page.getByTestId("workflow-result").last();
  await expect(result).toContainText("待用户审核");
  await result.locator("summary").first().click();
  await expect(page.getByTestId("workflow-user-review")).toBeVisible();
  await expect(page.getByRole("button", { name: "退回修改", exact: true })).toBeDisabled();
  for (const theme of ["dark", "light"]) {
    await page.evaluate((value) => document.documentElement.setAttribute("data-theme", value), theme);
    await page.getByTestId("workflow-user-review").scrollIntoViewIfNeeded();
    await screenshot(app, "studio", `user-review-pending-${theme}`, page);
  }
  // Generic board movement cannot masquerade as explicit acceptance.
  await expect(studio.api("PATCH", `/api/tasks/${created.task.id}`, { column: "done" })).rejects.toThrow(/交付与验收/);
  await page.getByLabel("验收意见或退回原因", { exact: true }).fill("请补充第二次投币的验证记录。");
  await page.getByRole("button", { name: "退回修改", exact: true }).click();
  await expect(result).toHaveAttribute("data-state", "returned");
  await expect(result).toContainText("请补充第二次投币");
  expect(await column()).toBe("doing");
  expect((await workflow()).results.at(-1)).toMatchObject({ id: first.id, state: "returned", reviewedBy: "user" });
  await result.scrollIntoViewIfNeeded();
  await screenshot(app, "studio", "user-review-returned", page);
  await settled(created.task.id);
  const second = await studio.api<TaskResult>("POST", `/api/tasks/${created.task.id}/workflow/submit`, { sessionId: created.session.id, summary: "补充验证后重新交付", verification: "连续两次投币均只触发一次；音效、画面与计数同步。" });
  result = page.getByTestId("workflow-result").last();
  await expect(result).toHaveAttribute("data-state", "submitted");
  await result.locator("summary").first().click();
  await page.getByRole("button", { name: "验收通过", exact: true }).click();
  await expect(result).toHaveAttribute("data-state", "accepted");
  await expect(result).toContainText("用户已验收");
  await expect(page.getByTestId("workflow-user-review")).toHaveCount(0);
  expect(await column()).toBe("done");
  expect((await workflow()).results.at(-1)).toMatchObject({ id: second.id, state: "accepted", reviewedBy: "user", review: "用户验收通过" });
  await page.reload();
  await page.getByTestId("task-management-toggle").click();
  await expect(page.getByTestId("workflow-result").last()).toContainText("用户已验收");
  await page.getByTestId("workflow-result").last().scrollIntoViewIfNeeded();
  await screenshot(app, "studio", "user-review-accepted", page);
});

test("managed domain leads still return to their direct manager and expose no human final-review controls", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("domain-review") });
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "下级验收" });
  const root = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "游戏总主控", workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local", firstSession: { profileId: "codex-mock", text: "等待分工成果。" } });
  const child = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "音效二级主控", workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local", managerTaskId: root.task.id, firstSession: { profileId: "codex-mock", text: "登记已验证的音效成果。" } });
  // The turn/start response can precede turn/started; initial idle alone does not prove this turn finished.
  await expect.poll(async () => (await studio!.api<SessionItem[]>("GET", `/api/sessions/${child.session.id}/items`)).filter((item) => item.type === "turn").at(-1)?.state, { timeout: 30_000 }).toBe("completed");
  await settled(child.task.id);
  const submitted = await studio.api<TaskResult>("POST", `/api/tasks/${child.task.id}/workflow/submit`, { sessionId: child.session.id, summary: "音效完成", verification: "触发和播放次数检查通过。" });
  await page.getByTestId("task-card").filter({ hasText: root.task.title }).click();
  await page.getByTestId("task-management-toggle").click();
  const result = page.getByTestId("workflow-result");
  await expect(result).toContainText("待主控验收");
  await result.locator("summary").first().click();
  await expect(page.getByTestId("workflow-user-review")).toHaveCount(0);
  await expect(studio.api("POST", `/api/tasks/${child.task.id}/workflow/user-review`, { resultId: submitted.id, accept: true, review: "越过直属主控" })).rejects.toThrow(/直属主控/);
  await settled(child.task.id);
  await studio.api("POST", `/api/tasks/${root.task.id}/workflow/review`, { sessionId: root.session.id, resultId: submitted.id, accept: true, review: "直属主控验收通过。" });
  await expect(result).toHaveAttribute("data-state", "accepted");
  expect((await studio.api<StateSnapshot>("GET", "/api/state")).tasks.find((t) => t.id === child.task.id)?.column).toBe("done");
});
