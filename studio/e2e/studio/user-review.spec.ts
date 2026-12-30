import { expect, test } from "@playwright/test";
import type { Session, SessionItem, StateSnapshot, Task, TaskResult, TaskWorkflow, Topic, Workspace } from "@amo-studio/protocol";
import { items, project, resultIn, workflow } from "../support/bot-lead-local.js";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });
const settled = async (taskId: string) => expect.poll(async () => (await studio!.api<StateSnapshot>("GET", "/api/state")).sessions.filter((s) => s.taskId === taskId).every((s) => /idle|completed|interrupted/.test(s.status)), { timeout: 30_000 }).toBe(true);

test("local lead uses the team review dialog, including board drops and read-only reopened history", async () => {
  studio = await launchStudio();
  const own = studio, { page, app } = own;
  const ws = await project(own, "local-delivery-mode");
  const topic = await own.api<Topic>("POST", "/api/topics", { title: "棋盘体验", workspaceIds: [ws.id] });
  const create = (title: string, fields: Partial<Task>) => own.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title, workspaceId: ws.id, topicId: topic.id, ...fields, firstSession: { profileId: "codex-mock", text: "整理棋盘验证记录。" },
  });
  const root = await create("合成玩法优化", { lead: true, leadMode: "local" });
  await own.api("PATCH", "/api/tasks/" + root.task.id + "/workflow/delivery-mode", { mode: "strict" });
  const worker = await create("棋盘存档", { managerTaskId: root.task.id });
  for (const row of [root, worker]) {
    await expect.poll(async () => (await items(own, row.session.id)).some(i => i.type === "turn" && i.state === "completed")).toBe(true);
    await settled(row.task.id);
  }
  const submit = (row: typeof root) => own.api<TaskResult>("POST", `/api/tasks/${row.task.id}/workflow/submit`, {
    sessionId: row.session.id, summary: "合成后重新进入，棋盘保留合成结果。", verification: "两次重进均恢复了棋盘。",
    acceptanceChecks: [{ criterion: "保存合成结果", status: "verified", detail: "重进后物品位置与等级一致。" }],
  });
  const child = await submit(worker);
  const endpoint = `/api/tasks/${root.task.id}/workflow`;
  await own.api("POST", endpoint + "/review", { sessionId: root.session.id, resultId: child.id, accept: true, review: "存档检查完成" });
  const report = await submit(root);
  const latest = async () => (await own.api<TaskWorkflow>("GET", endpoint)).results.find(r => r.id === report.id);
  await page.getByTestId("scope-all").click();
  await page.getByTestId("board-fold-leads").check();
  const card = page.getByTestId("task-card").filter({ hasText: root.task.title });
  const done = page.getByTestId("column-done");
  const drag = async () => {
    const box = (await done.boundingBox())!;
    await card.dragTo(done, { targetPosition: { x: box.width / 2, y: box.height - 20 } });
  };
  await expect(card).toContainText("验收交付");
  for (const close of (await page.locator(".toast-close").all()).reverse()) await close.click({ timeout: 1000 }).catch(() => undefined);
  await screenshot(app, "studio", "local-delivery-board", page);
  await card.getByText("验收交付").click();
  const modal = page.getByTestId("root-delivery-review-dialog");
  await expect(modal).toContainText(report.summary);
  await expect(modal.getByRole("button", { name: /交付模式|严格验收|手动完成/ })).toHaveCount(0);
  await expect(modal.getByRole("tab")).toHaveCount(3);
  await expect(modal.getByText(worker.task.title, { exact: false }).first()).toBeAttached();
  expect(report.includedResultIds).toEqual([child.id]);
  await screenshot(app, "studio", "local-delivery-report", page);
  await modal.getByRole("tab", { name: /查代码/ }).click();
  await screenshot(app, "studio", "local-delivery-code", page);
  await modal.getByRole("tab", { name: /诊断与日志/ }).click();
  await expect(modal.locator('[data-review-pane="diagnostics"]').getByText(report.verification, { exact: false }).first()).toBeVisible();
  await screenshot(app, "studio", "local-delivery-diagnostics", page);
  await modal.getByRole("button", { name: "关闭", exact: true }).click();
  await drag();
  await expect(modal).toContainText(report.summary);
  await expect(modal.getByTestId("root-delivery-manual")).toHaveCount(0);
  expect((await latest())?.state).toBe("submitted");
  await modal.getByRole("button", { name: "确认完成" }).click();
  await expect(modal).toHaveCount(0);
  await expect(done.getByTestId("task-card").filter({hasText: root.task.title})).toBeVisible();
  expect(await latest()).toMatchObject({ state: "accepted", reviewedBy: "user", verification: report.verification });
  await screenshot(app, "studio", "local-delivery-done", page);
  for (const column of ["doing", "review"]) await own.api("PATCH", `/api/tasks/${root.task.id}`, { column });
  await expect(card).toContainText("任务已重开");
  await card.getByText("查看上次交付").click();
  await expect(modal).toContainText("任务已重开");
  await expect(modal.getByTestId("root-delivery-modal-accept")).toHaveCount(0);
  await screenshot(app, "studio", "local-delivery-reopened", page);
  await modal.getByRole("button", { name: "关闭", exact: true }).click();
  await drag();
  await expect(modal).toBeVisible();
  await expect(modal.getByTestId("root-delivery-modal-accept")).toHaveCount(0);
  expect(await latest()).toMatchObject({ state: "returned", userReview: { state: "accepted" } });
});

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
    { criterion: "按钮显示当前倍率", status: "unverified", detail: "按钮文字尚未核对。" },
  ] };
  const { task, session } = await own.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title, workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local", requireUserReview: true, firstSession: { profileId: "codex-mock", text: `[[mcp: task_submit_result ${JSON.stringify(first)}]]` },
  });
  const v1 = await resultIn(own, task.id, "submitted", 30_000);
  expect(v1.acceptanceChecks).toEqual(first.acceptanceChecks);
  await settled(task.id);
  await page.getByTestId("scope-all").click();
  await page.getByTestId("task-card").filter({ hasText: title }).first().click();
  const detail = page.getByTestId("root-delivery-review-dialog");
  const openEvidence = async () => {
    await page.getByTestId("task-delivery-review-open").click();
    await detail.getByRole("tab", { name: /诊断与日志/ }).click();
    await detail.locator('[data-review-pane="diagnostics"] summary').filter({ hasText: "全部检查明细" }).click();
  };
  await openEvidence();
  const checks = detail.locator('[data-review-pane="diagnostics"] .acceptance-checks').first();
  for (const check of first.acceptanceChecks) {
    const row = checks.locator("details.acceptance-check").filter({ hasText: check.criterion });
    await row.locator("summary").click();
    await expect(row).toContainText(check.detail);
  }
  await screenshot(app, "studio", "delivery-acceptance-checks", page);
  await detail.getByRole("button", { name: "继续修改" }).click();
  const reason = "请修复倍率文字，并补测结算结束后的切档。";
  await detail.getByTestId("root-delivery-modal-reason").fill(reason);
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
  await expect(checks).toContainText(revised[1]!.detail);
  await expect(checks).not.toContainText(first.acceptanceChecks[1]!.detail);
  await expect(checks).not.toContainText(first.acceptanceChecks[3]!.detail);
  await expect(checks).toContainText(revised[2]!.detail);
  await detail.locator(".root-review-opinion summary").click();
  await detail.getByTestId("root-delivery-modal-reason").fill("已在手机检查触屏切档。");
  await detail.getByRole("button", { name: "确认完成", exact: true }).click();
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
  const created = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "投币小游戏最终交付", requireUserReview: true, workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local", firstSession: { profileId: "codex-mock", text: '[[mcp: task_submit_result {"summary":"投币小游戏已集成","verification":"隔离验证：投币触发一次，音效与画面同步。","acceptanceChecks":[{"criterion":"投币触发与音画同步","status":"verified","detail":"隔离验证：投币触发一次，音效与画面同步。"}]}]]' } });
  const workflow = () => studio!.api<TaskWorkflow>("GET", `/api/tasks/${created.task.id}/workflow`);
  const column = async () => (await studio!.api<StateSnapshot>("GET", "/api/state")).tasks.find((t) => t.id === created.task.id)?.column;
  await expect.poll(async () => (await workflow()).results.at(-1)?.state).toBe("submitted");
  await settled(created.task.id);
  expect(await column()).toBe("review");
  const first = (await workflow()).results.at(-1)!;
  await page.getByTestId("task-card").filter({ hasText: created.task.title }).click();
  await page.getByTestId("responsibility-open").click();
  await page.getByRole("button", { name: "进入主控系统" }).click();
  await page.getByTestId("responsibility-workflow").click();
  let result = page.getByTestId("workflow-result").last();
  await expect(result).toContainText("待用户审核");
  await result.locator("summary").first().click();
  await page.locator(".workflow-heading").getByText("验收交付").click();
  const dialog = page.getByTestId("root-delivery-review-dialog");
  await dialog.getByRole("button", { name: "继续修改" }).click();
  const receiver = dialog.getByTestId("delivery-return-target");
  await expect(receiver).toContainText("第 1 版退回当前主控");
  await expect(receiver).toContainText(created.task.title);
  await expect(receiver).not.toContainText("[[mcp");
  await expect(receiver).toContainText(ws.path);
  await expect(receiver.getByTestId("task-models")).toContainText("思考");
  await expect(receiver.locator(".task-model-name")).toHaveText("mock-model");
  await expect(page.getByRole("button", { name: "退回修改", exact: true })).toBeDisabled();
  for (const theme of ["dark", "light"]) {
    await page.evaluate((value) => document.documentElement.setAttribute("data-theme", value), theme);
    await dialog.getByTestId("root-delivery-modal-return").scrollIntoViewIfNeeded();
    await screenshot(app, "studio", `user-review-pending-${theme}`, page);
  }
  // Generic board movement cannot masquerade as explicit acceptance.
  await expect(studio.api("PATCH", `/api/tasks/${created.task.id}`, { column: "done" })).rejects.toThrow(/交付与验收/);
  await dialog.getByTestId("root-delivery-modal-reason").fill("请补充第二次投币的验证记录。");
  await page.getByRole("button", { name: "退回修改", exact: true }).click();
  await expect(result).toHaveAttribute("data-state", "returned");
  await expect(result).toContainText("请补充第二次投币");
  expect(await column()).toBe("doing");
  expect((await workflow()).results.at(-1)).toMatchObject({ id: first.id, state: "returned", reviewedBy: "user" });
  await result.scrollIntoViewIfNeeded();
  await screenshot(app, "studio", "user-review-returned", page);
  await settled(created.task.id);
  const second = await studio.api<TaskResult>("POST", `/api/tasks/${created.task.id}/workflow/submit`, { sessionId: created.session.id, summary: "补充验证后重新交付", verification: "连续两次投币均只触发一次；音效、画面与计数同步。", acceptanceChecks: [{ criterion: "两次投币音画同步", status: "verified", detail: "两次触发次数、音效与动画均一致。" }] });
  const board = await studio.api<{ pending?: string }>("POST", `/api/workspaces/${ws.id}/visual-review`, { taskId: created.task.id });
  expect(board.pending).toBe(second.id);
  result = page.getByTestId("workflow-result").last();
  await expect(result).toHaveAttribute("data-state", "submitted");
  await result.locator("summary").first().click();
  await page.locator(".workflow-heading").getByText("验收交付").click();
  await dialog.getByRole("button", { name: "确认完成", exact: true }).click();
  await expect(result).toHaveAttribute("data-state", "accepted");
  await expect(result).toContainText("用户已验收");
  await expect(page.getByTestId("workflow-user-review")).toHaveCount(0);
  expect(await column()).toBe("done");
  expect((await workflow()).results.at(-1)).toMatchObject({ id: second.id, state: "accepted", reviewedBy: "user", review: "用户验收通过" });
  await page.reload();
  await page.getByTestId("responsibility-open").click();
  await page.getByRole("button", { name: "进入主控系统" }).click();
  await page.getByTestId("responsibility-workflow").click();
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
  const submitted = await studio.api<TaskResult>("POST", `/api/tasks/${child.task.id}/workflow/submit`, { sessionId: child.session.id, summary: "音效完成", verification: "触发和播放次数检查通过。", acceptanceChecks: [{ criterion: "音效播放", status: "verified", detail: "触发和播放次数一致。" }] });
  const board = await studio.api<{ pending?: string }>("POST", `/api/workspaces/${ws.id}/visual-review`, { taskId: child.task.id });
  expect(board.pending).toBeUndefined();
  await page.getByTestId("task-card").filter({ hasText: root.task.title }).click();
  await page.getByTestId("responsibility-open").click();
  await page.getByRole("button", { name: "进入主控系统" }).click();
  await page.getByTestId("responsibility-workflow").click();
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

test("root delivery notice, compact/rail fallbacks, worker cross-notice, quick return and two-column modal", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("root-delivery-scheme-a") });
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "先来10关方案A" });
  const root = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "先来10关策划与波次数值", requireUserReview: true,
    workspaceId: ws.id,
    topicId: topic.id,
    lead: true,
    leadMode: "local",
    firstSession: { profileId: "codex-mock", text: "准备汇总 10 关交付。" },
  });
  await expect.poll(async () => (await items(studio!, root.session.id)).some((item) => item.type === "turn" && item.state === "completed")).toBe(true);
  await settled(root.task.id);
  const worker = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "第7-10关波次数值",
    workspaceId: ws.id,
    topicId: topic.id,
    managerTaskId: root.task.id,
    firstSession: { profileId: "codex-mock", text: "调整第 7-10 关波次。" },
  });
  await expect.poll(async () => (await items(studio!, worker.session.id)).some((item) => item.type === "turn" && item.state === "completed")).toBe(true);
  await settled(worker.task.id);
  const workerResult = await studio.api<TaskResult>("POST", `/api/tasks/${worker.task.id}/workflow/submit`, {
    sessionId: worker.session.id,
    summary: "第 7-10 关波次已调优",
    verification: "50 局模拟通过。",
    acceptanceChecks: [
      { criterion: "第 7-10 关波次时长达标", status: "verified", detail: "50 局模拟通过。" },
      { criterion: "低端机帧率稳定", status: "unverified", detail: "还没有低端机运行记录。" },
      { criterion: "实机触控反馈", status: "needs-human", detail: "请在手机上操作一次。" },
    ],
  });
  await studio.api("POST", `/api/tasks/${root.task.id}/workflow/review`, {
    sessionId: root.session.id,
    resultId: workerResult.id,
    accept: true,
    review: "下辖波次验收通过。",
  });
  const v1 = await studio.api<TaskResult>("POST", `/api/tasks/${root.task.id}/workflow/submit`, {
    sessionId: root.session.id,
    summary: "已完成前 10 关配置与波次校验",
    verification: "LevelTableValidator 10/10 通过；第 7 关高密度波次待人工复核。",
    acceptanceChecks: [
      { criterion: "1–10 关关卡表零报错", status: "verified", detail: "10/10 关卡通过校验。" },
      { criterion: "第 7 关弹幕节奏人工复核", status: "needs-human", detail: "请确认中段波次密度是否偏快。" },
    ],
  });
  const workflow = () => studio!.api<TaskWorkflow>("GET", `/api/tasks/${root.task.id}/workflow`);
  const column = async () => (await studio!.api<StateSnapshot>("GET", "/api/state")).tasks.find((t) => t.id === root.task.id)?.column;
  expect(await column()).toBe("review");

  const expectDeliveryCard = async () => {
    const card = page.getByTestId("delivery-chat-card");
    await expect(card).toBeVisible();
    await expect(page.locator(".composer-dock [data-testid=root-delivery-notice]")).toHaveCount(0);
    await expect(page.getByTestId("thread-head").getByTestId("delivery-inbox-trigger")).toContainText("待验收");
    expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  };

  // 1. Open worker card first: verify cross-notice warns that messages/relays do not change root review state.
  await page.getByRole("checkbox", { name: "收拢主控下辖卡" }).uncheck();
  await page.getByTestId("task-card").filter({ hasText: worker.task.title }).click();
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await expect(page.getByTestId("thread-head").getByTestId("worker-jump-root-review")).toHaveAttribute("title", /聊天和传话不影响验收/);
  await screenshot(app, "studio", "root-delivery-worker-notice-dark", page);

  // Jump to the root's review. Inline return actions stay with the submitted message.
  await page.getByTestId("worker-jump-root-review").click();
  await expect(page.getByTestId("root-delivery-review-dialog")).toContainText(v1.summary);
  await page.keyboard.press("Escape");
  await expectDeliveryCard();
  await page.getByTestId("root-delivery-quick-return").click();
  await expect(page.getByTestId("root-delivery-quick-reject")).toBeVisible();
  await page.getByTestId("task-hub-compact").click();
  await expect(page.getByTestId("task-hub-compact-review")).toBeVisible();
  await expectDeliveryCard();
  await screenshot(app, "studio", "root-delivery-bar-compact-dark", page);
  await page.getByTestId("sidebar-collapse").click();
  await expect(page.getByTestId("rail-delivery-review")).toBeVisible();
  await expectDeliveryCard();
  await page.getByTestId("sidebar-expand").click();
  await page.getByTestId("task-hub-compact").click();

  // 3. Empty confirm guides the user instead of failing silently; valid reason returns the delivery inline.
  const quickReturn = page.getByTestId("root-delivery-quick-return");
  await page.getByTestId("root-delivery-quick-reason").press("Escape");
  await expect(quickReturn).toBeFocused();
  await expectDeliveryCard();
  await quickReturn.click();
  await page.getByTestId("root-delivery-quick-confirm").click();
  await expect(page.getByTestId("root-delivery-quick-reject")).toContainText("请先填写修改原因");
  const returnReason = "第 7 关小怪波次降速 20%，重新验证。";
  await page.getByTestId("root-delivery-quick-reason").fill(returnReason);
  await page.getByTestId("root-delivery-quick-confirm").click();
  await expect(page.getByTestId("root-delivery-notice")).toHaveCount(0);
  await expect.poll(async () => (await workflow()).results.find((r) => r.id === v1.id)?.state).toBe("returned");
  expect(await column()).toBe("doing");
  await expect.poll(async () => (await items(studio!, root.session.id)).some((item) => item.type === "user" && item.text.includes(returnReason))).toBe(true);
  await settled(root.task.id);
  const message = page.getByTestId("delivery-return-message").filter({ hasText: returnReason });
  await expect(message).toContainText("用户退回第 1 版");
  await expect(message).not.toContainText(v1.id);
  await message.scrollIntoViewIfNeeded();
  await screenshot(app, "studio", "rc-1230/return-message", page);
  await message.locator("summary").click();
  await expect(message).toContainText(v1.id);
  await message.locator("summary").click();

  // 4. Root submits v2 -> open wide two-column review dialog from the delivery card -> verify dark & light -> accept.
  const v2 = await studio.api<TaskResult>("POST", `/api/tasks/${root.task.id}/workflow/submit`, {
    sessionId: root.session.id,
    summary: "第 7 关波次已降速 20%，全 10 关复核通过",
    verification: "重新运行 50 局模拟，第 7 关通过率提升至 86%。",
    acceptanceChecks: [
      { criterion: "1–10 关关卡表零报错", status: "verified", detail: "10/10 关卡通过校验。" },
      { criterion: "第 7 关弹幕节奏复核", status: "verified", detail: "降速 20% 后可读性正常。" },
    ],
  });
  const previous = page.getByTestId("delivery-chat-history");
  await expect(previous).toContainText("第 1 版");
  await previous.click();
  await expect(page.getByTestId("root-delivery-review-dialog")).toContainText(v1.summary);
  await expect(page.getByTestId("root-delivery-modal-accept")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("delivery-chat-card")).toContainText(v2.summary);
  // Closing history restores its place. Return to the current card before checking the resize behavior.
  const bottom = page.getByRole("button", { name: "回到底部" });
  if (await bottom.isVisible()) await bottom.click();
  await expect(page.getByTestId("root-delivery-quick-return")).toBeInViewport();
  await expect(page.locator(".toast-close")).toHaveCount(0, { timeout: 12000 });
  for (const theme of ["dark", "light"]) {
    await page.evaluate((value) => document.documentElement.setAttribute("data-theme", value), theme);
    await expectDeliveryCard();
    await screenshot(app, "studio", `root-delivery-notice-${theme}`, page);
  }
  const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
  await page.setViewportSize({ width: 960, height: viewport.height });
  await expectDeliveryCard();
  await expect(page.getByTestId("root-delivery-quick-return")).toBeInViewport();
  await expect(page.getByTestId("root-delivery-open-modal")).toBeInViewport();
  await page.setViewportSize(viewport);
  await page.getByTestId("root-delivery-open-modal").click();
  const dialog = page.getByTestId("root-delivery-review-dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("tab", { name: /诊断与日志/ }).click();
  const gaps = dialog.getByTestId("delivery-gaps");
  await expect(gaps).toContainText("1 项未验证");
  await expect(gaps).toContainText("1 项需人工复核");
  await expect(gaps).toContainText("低端机帧率稳定");
  await expect(gaps.getByText("查看原卡")).toHaveCount(2);
  await expect(page.locator(".toast-close")).toHaveCount(0, { timeout: 12000 });
  for (const theme of ["dark", "light"]) {
    await page.evaluate((value) => document.documentElement.setAttribute("data-theme", value), theme);
    await screenshot(app, "studio", `delivery-gaps-${theme}`, page);
  }
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await dialog.locator(".root-review-opinion summary").click();
  await dialog.getByTestId("root-delivery-modal-reason").fill("第 7 关节奏合适，验收通过。");
  await dialog.getByTestId("root-delivery-modal-accept").click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("root-delivery-notice")).toHaveCount(0);
  await expect.poll(async () => (await workflow()).results.find((r) => r.id === v2.id)?.state).toBe("accepted");
  expect(await column()).toBe("done");
});
