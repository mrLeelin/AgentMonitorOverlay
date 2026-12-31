import { expect, test } from "@playwright/test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CanvasDoc, SessionItem, StudioBot, TaskPlan, TaskWorkflowSummaryPage, Topic } from "@amo-studio/protocol";
import { reserveModelTurn } from "@amo-studio/testkit";
import { acceptMockResult, appointment, capture, createBot, evidence, firstSession, holdRequest, items, leadState, otherWindow, project, resultIn, snapshot, submitMessage, workflow } from "../support/bot-lead-local.js";
import { launchStudio, type Studio } from "../support/studio.js";

const authFile = process.env.AMO_E2E_CODEX_AUTH_FILE;
const realModel = process.env.AMO_E2E_CODEX_MODEL;
const upstreamTitle = "核对临时项目清单";
const downstreamTitle = "验证清单汇总";
const rootTitle = "验收临时项目清单";
const evidenceText = "临时清单包含 lark 和 tern，共两项。";
const childReturn = "请补充每项的字母数，再提交同一个任务。";
const rootReturn = "请在根交付中写明对应的下级交付编号。";
const realStepBoundary = "这轮测试由操作员分步推进。收到下级状态、交付或退回通知时只记录并结束本轮，等以「隔离验收」开头的下一条操作员指令后再调用工具。不要自行重复派工、读文件或提交。";
const plan = { summary: "核对两项清单后验证汇总", operationKey: "local-workflow-list", tasks: [
  { key: "list", title: upstreamTitle, firstMessage: "这是隔离验证。先等待核对清单的明确消息，当前回合不用提交。", execution: { kind: "project" } },
  { key: "check", title: downstreamTitle, firstMessage: "这是隔离验证。先等待验证汇总的明确消息，当前回合不用提交。", dependsOn: ["list"], execution: { kind: "project" } },
] };

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

for (const real of [false, true]) {
  const mode = real ? "real Codex" : "mock Codex";
  test(`${mode}: appointed lead dispatches, returns, resubmits and reaches explicit root review`, async ({}, info) => {
    test.skip(real && !authFile, "Set AMO_E2E_CODEX_AUTH_FILE to opt in with an existing Codex CLI login.");
    test.setTimeout(real ? 600_000 : 150_000);
    const timeout = real ? 90_000 : 25_000;
    if (real) {
      const root = mkdtempSync(join(tmpdir(), "amo-lead-real-"));
      const codexHome = join(root, "codex-home");
      const authCopy = join(codexHome, "auth.json");
      mkdirSync(codexHome);
      try {
        copyFileSync(authFile!, authCopy);
        studio = await launchStudio({ root, mockModel: false, env: { CODEX_HOME: codexHome, AMO_STUDIO_TEST_CODEX_HOME: codexHome, AMO_STUDIO_TEST_PROVIDER_URL: "" } });
      } catch (error) {
        rmSync(authCopy, { force: true });
        throw error;
      }
    } else studio = await launchStudio();
    const own = studio;
    const { page, app } = own;
    const ws = await project(own, "list-workflow");
    const topic = await own.api<Topic>("POST", "/api/topics", { title: "临时清单专题", workspaceIds: [ws.id] });
    const bot = real && realModel
      ? await own.api<StudioBot>("POST", "/api/bots", { name: "清单助手", purpose: "仅协调当前临时验证项目", memory: "", profileId: "codex-default",
        model: realModel, effort: "low", workspaceId: ws.id, enabled: true })
      : await createBot(own, ws, "清单助手", real ? "codex-default" : "codex-mock");
    const reserve = (note: string) => { if (real) reserveModelTurn("gpt", `Bot 主控实机回归 · ${note}`); };
    const command = (tool: string, args: object, instruction: string) => real
      ? `隔离验收。${instruction}\n请在本回合实际调用 AMO 工具 ${tool}，参数为 ${JSON.stringify(args)}。完成后等待下一条明确指示。\n${realStepBoundary}`
      : `[[mcp: ${tool} ${JSON.stringify(args)}]]`;
    reserve("主控开工");
    reserve("前置执行者自动开工");
    reserve("依赖满足后自动开工");
    reserve("前置及根交付的自动返工通知");
    reserve("交付自动通知主控");
    const { receipt, term } = await appointment(own, {
      operationId: "local-workflow-root", source: { kind: "manual" }, intent: "create",
      workspaceId: ws.id, topic: { topicId: topic.id }, title: rootTitle, botId: bot.id,
      firstMessage: command("task_plan_propose", real ? { ...plan, tasks: plan.tasks.map((task) => ({ ...task, firstMessage: `${task.firstMessage}\n${realStepBoundary}` })) } : plan,
        "一次派工两个直属任务，第二个依赖第一个的验收。"),
    });
    expect(receipt).toMatchObject({ action: "create", topicId: topic.id, state: { kind: "appointed", term: { botId: bot.id, runState: "pending" } } });
    const rootId = receipt.taskId;
    await own.api("PATCH", "/api/tasks/" + rootId + "/workflow/delivery-mode", { mode: "strict" });
    const rootSession = await firstSession(own, rootId, timeout);
    expect(rootSession).toMatchObject({ workspaceId: ws.id, options: { permission: "read-only" }, botLeadTerm: { termId: term.termId } });
    if (real && realModel) expect(rootSession.options).toMatchObject({ model: realModel, effort: "low" });
    await page.getByTestId(`scope-topic-${topic.title}`).click();
    await page.getByRole("button", { name: "画布", exact: true }).click();
    const canvas = () => own.api<CanvasDoc>("GET", `/api/topics/${topic.id}/canvas`);
    const card = (title: string) => page.getByTestId("canvas-card").and(page.getByRole("button", { name: title, exact: true }));
    const plans = () => own.api<TaskPlan[]>("GET", "/api/task-plans");
    const send = (sessionId: string, tool: string, args: object, instruction: string) => {
      reserve(tool);
      return submitMessage(own, sessionId, command(tool, args, instruction));
    };
    const result = (taskId: string, state: "submitted" | "accepted" | "returned", except?: string) => resultIn(own, taskId, state, timeout, except);
    const submit = (sessionId: string, summary: string, verification: string, instruction: string) => send(sessionId, "task_submit_result", { summary, verification, acceptanceChecks: [{ criterion: summary, status: "verified", detail: verification }] }, instruction);
    const review = (resultId: string, accept: boolean, text: string) => accept && !real
      ? acceptMockResult(own, rootSession.id, resultId, text)
      : send(rootSession.id, "task_review_result", { resultId, accept, review: text }, "先调用 task_read_result 读取本版交付的 evidence，核对指定的直属交付和本条明确的验收结论。");
    const detail = page.getByTestId("canvas-detail");
    const pendingRoot = async () => (await own.api<TaskWorkflowSummaryPage>("GET", `/api/tasks/${rootId}/workflow/summary`)).pendingUserReviewResultId;
    const formalCards = async () => (await canvas()).nodes.filter((node) => node.kind === "task").map((node) => node.taskId);
    const pendingBeforeStart: unknown[] = [];
    type Approval = Extract<SessionItem, { type: "approval" }>;
    let approvedRead: Approval | undefined;
    const settledTurn = async (sessionId: string) => {
      await expect.poll(async () => (await items(own, sessionId)).filter((item) => item.type === "turn").at(-1)?.state, { timeout }).toBe("completed");
    };

    try {
      await expect.poll(async () => (await plans()).find((entry) => entry.fromTaskId === rootId)?.state, { timeout }).toBe("accepted");
      const dispatches = (await plans()).filter((entry) => entry.fromTaskId === rootId);
      expect(dispatches).toHaveLength(1);
      const dispatched = await snapshot(own);
      const upstream = dispatched.tasks.find((task) => task.managerTaskId === rootId && task.title === upstreamTitle)!;
      const downstream = dispatched.tasks.find((task) => task.managerTaskId === rootId && task.title === downstreamTitle)!;
      expect(await formalCards()).toEqual(expect.arrayContaining([rootId, upstream.id, downstream.id]));
      expect(await formalCards()).toHaveLength(3);
      const stillWaiting = async (stage: string) => {
        const state = await snapshot(own);
        expect(state.sessions.filter((session) => session.taskId === downstream.id)).toHaveLength(0);
        await expect(card(downstreamTitle)).toContainText(/等待.*核对临时项目清单/);
        pendingBeforeStart.push({ stage, waitingTaskId: downstream.id, prerequisiteTaskId: upstream.id, downstreamSessions: 0 });
      };
      await stillWaiting("派工后");
      await expect(page.getByTestId("canvas-management-line")).toHaveCount(2);
      await expect(page.getByTestId("canvas-edge")).toHaveCount(1);
      await card(rootTitle).click();
      await detail.getByRole("button", { name: `${downstreamTitle} 待办`, exact: true }).click();
      await expect(card(downstreamTitle)).toHaveClass(/selected/);
      await detail.getByTestId("dependency").getByRole("button", { name: upstreamTitle, exact: true }).press("Enter");
      await expect(card(upstreamTitle)).toHaveClass(/selected/);
      if (!real) await capture(own, info, "bot-lead-e2e-dependency");
      const worker = await firstSession(own, upstream.id, timeout);
      await settledTurn(worker.id);
      await submit(worker.id, "临时清单初版", evidenceText, "先用 PowerShell 命令 Get-Content -LiteralPath sample.txt 核对内容，再提交清单。只读这一个文件，不需要其他命令。这个版本不统计字母数。");
      if (real) {
        await expect.poll(async () => {
          approvedRead = (await items(own, worker.id)).find((item): item is Approval => item.type === "approval" && item.state === "pending");
          return !!approvedRead || (await workflow(own, upstream.id)).results.some((entry) => entry.taskId === upstream.id);
        }, { timeout }).toBe(true);
        if (approvedRead) {
          const executionDirectory = worker.cwd ?? ws.path;
          expect(approvedRead).toMatchObject({ kind: "command", sessionId: worker.id, summary: "Get-Content -LiteralPath sample.txt", detail: executionDirectory });
          await detail.getByRole("button", { name: /^处理原生审批/ }).click();
          const approval = page.getByTestId("approval").filter({ hasText: "Get-Content -LiteralPath sample.txt" });
          await expect(approval).toContainText(executionDirectory);
          await capture(own, info, "bot-lead-e2e-native-read-approval");
          await approval.getByRole("button", { name: "批准", exact: true }).click();
          await expect.poll(async () => (await items(own, worker.id)).find((item) => item.id === approvedRead!.id), { timeout }).toMatchObject({ type: "approval", state: "accepted", sessionId: worker.id });
          await page.getByTestId(`scope-topic-${topic.title}`).click();
          await page.getByRole("button", { name: "画布", exact: true }).click();
        }
        await expect.poll(async () => (await items(own, worker.id)).some((item) => item.type === "tool" && item.kind === "read" && item.exitCode === 0 && /lark[\s\S]*tern/.test(item.detail ?? "")), { timeout }).toBe(true);
      }
      const childV1 = await result(upstream.id, "submitted");
      await stillWaiting("前置已提交待验收");
      await review(childV1.id, false, childReturn);
      await result(upstream.id, "returned");
      await stillWaiting("前置已退回");
      // 退回会唤醒执行会话，等它结束这一轮再发送修订指令。
      if (!real) {
        const status = async () => (await snapshot(own)).sessions.find((s) => s.id === worker.id)?.status;
        await expect.poll(status, { timeout }).toMatch(/idle|completed/);
        await card(rootTitle).click();
        const row = detail.locator(".lead-workflow-compact-row").filter({ hasText: upstreamTitle });
        await expect(row).toContainText("已退回");
        await submitMessage(own, worker.id, "继续核对上版反馈 [[slow]]");
        await expect(row).toContainText("运行中 · 上版退回");
        await expect(row.locator(".lead-workflow-compact-state")).toHaveAttribute("data-tone", "running");
        const flow = page.locator(`[data-flow-task-id="${upstream.id}"]`).getByTestId("canvas-task-flow");
        await expect(flow).toHaveAttribute("data-state", "running");
        await expect(flow).toContainText("重新执行中");
        await expect(card(upstreamTitle)).not.toHaveAttribute("data-returned", "true");
        await row.scrollIntoViewIfNeeded();
        await capture(own, info, "bot-lead-running-after-return");
        await expect.poll(status, { timeout }).toMatch(/idle|completed/);
        await expect(row).toContainText("已退回");
        await expect(flow).toHaveAttribute("data-state", "returned");
        await card(upstreamTitle).click();
      }
      await submit(worker.id, "临时清单修订版", `${evidenceText}lark 四个字母，tern 四个字母。`, "根据本会话已经读取的两行内容，确认每项字母数后提交修订版。沿用原始工具输出，无需再次执行命令。");
      const childV2 = await result(upstream.id, "submitted", childV1.id);
      await stillWaiting("前置修订版待验收");
      await review(childV2.id, true, "两项及字母数核对通过。");
      await result(upstream.id, "accepted");
      const dependent = await firstSession(own, downstream.id, timeout);
      await expect.poll(async () => (await items(own, dependent.id)).some((item) => item.type === "user" && item.text.includes(childV2.id) && !item.text.includes(childV1.id)), { timeout }).toBe(true);
      await submit(dependent.id, "已验证清单汇总", `采用 ${childV2.id}，两项合计八个字母。`, "根据已验收的前置交付复核汇总，然后提交。");
      const childFinal = await result(downstream.id, "submitted");
      expect(childFinal.prerequisiteResultIds).toEqual([childV2.id]);
      await review(childFinal.id, true, "已核对修订前置和汇总记录。");
      await result(downstream.id, "accepted");
      const unchangedCanvas = await canvas();

      await submit(rootSession.id, "清单根交付初版", "两项清单及汇总已由直属主控验收。", "已验收两个直属任务，请提交根交付，等待用户在界面验收。");
      const rootV1 = await result(rootId, "submitted");
      expect(await pendingRoot()).toBe(rootV1.id);
      const openReview = async (window: typeof page, summary: string) => {
        await window.getByTestId("canvas-detail").getByRole("button", { name: /^去任务页验收/ }).click();
        await window.getByTestId("task-delivery-review-open").click();
        const dialog = window.getByTestId("root-delivery-review-dialog");
        await expect(dialog).toContainText(summary);
        return dialog;
      };
      await card(rootTitle).click();
      const initialReview = await openReview(page, rootV1.summary);
      const duringRefresh = async (check: () => Promise<void>) => {
        const path = `/api/tasks/${rootId}/workflow?view=delivery`;
        const gate = holdRequest(page, path, "GET");
        await gate.installed;
        await own.api("PATCH", `/api/tasks/${rootId}`, { title: rootTitle });
        const request = await gate.arrived;
        try {
          await check();
        } finally { await request.continue(); }
      };
      if (!real) {
        // The review shows a refresh notice. The return form keeps the recipient and draft in its place.
        const accept = initialReview.getByTestId("root-delivery-modal-accept");
        await expect(accept).toBeEnabled();
        await duringRefresh(async () => {
          await expect(initialReview.getByText("正在更新交付状态…")).toBeVisible();
          await expect(accept).toBeDisabled();
        });
        await expect(accept).toBeEnabled();
      }
      await initialReview.getByRole("button", { name: "继续修改" }).click();
      const reason = initialReview.getByTestId("root-delivery-modal-reason");
      const reject = initialReview.getByTestId("root-delivery-modal-return");
      await reason.fill(rootReturn);
      await expect(reject).toBeEnabled();
      if (!real) {
        await duringRefresh(async () => {
          await expect(initialReview.getByText("第 1 版退回当前主控")).toBeVisible();
          await expect(reason).toHaveValue(rootReturn);
          await expect(reject).toBeDisabled();
          await capture(own, info, "bot-lead-e2e-review-refresh-draft");
        });
        await expect(reject).toBeEnabled();
      }
      await reject.click();
      expect(await result(rootId, "returned")).toMatchObject({ id: rootV1.id, reviewedBy: "user", review: rootReturn });
      await expect.poll(async () => (await items(own, rootSession.id)).some((item) => item.type === "user" && item.text.includes(rootReturn)), { timeout }).toBe(true);
      await submit(rootSession.id, "清单根交付修订版", `清单交付 ${childV2.id}，汇总交付 ${childFinal.id}。两项合计八个字母。`, "按人工退回意见补充两个已验收实际编号，提交新版根交付。");
      const rootV2 = await result(rootId, "submitted", rootV1.id);
      expect(rootV2.verification).toContain(childV2.id);
      expect(rootV2.verification).toContain(childFinal.id);
      expect(await pendingRoot()).toBe(rootV2.id);
      await expect.poll(async () => (await snapshot(own)).sessions.find((s) => s.id === rootSession.id)?.status, { timeout }).toMatch(/idle|completed/);

      await page.getByRole("button", { name: "更多工具", exact: true }).click();
      const openingFocus = app.waitForEvent("window");
      await page.getByRole("button", { name: /^Focus/ }).click();
      const focus = await openingFocus;
      await expect(focus.getByTestId("focus-lead-review").getByTestId("focus-status-word")).toContainText("待验收");
      await focus.getByTestId("focus-lead-review").getByRole("button", { name: new RegExp(rootTitle) }).click();
      const revisedReview = await openReview(page, rootV2.summary);
      const accept = () => revisedReview.getByTestId("root-delivery-modal-accept");
      await expect(accept()).toBeEnabled();
      await expect(revisedReview.getByTestId("root-delivery-history")).toHaveText(/历史交付 · 2/);
      if (real) await accept().press("Enter");
      else {
        await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
        await app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().find((window) => window.webContents.getURL() === url)!.setSize(960, 850), page.url());
        await expect(revisedReview).toBeInViewport();
        await expect(accept()).toBeInViewport();
        await capture(own, info, "bot-lead-e2e-root-review-light");
        const second = await otherWindow(own);
        await second.getByTestId(`scope-topic-${topic.title}`).click();
        await second.getByRole("button", { name: "看板", exact: true }).click();
        await second.getByRole("button", { name: `在专题画布定位 ${rootTitle}`, exact: true }).click();
        const otherDetail = await openReview(second, rootV2.summary);
        await otherDetail.getByRole("button", { name: "继续修改" }).click();
        await otherDetail.getByTestId("root-delivery-modal-reason").fill("另一个窗口尝试退回。");
        const path = `/api/tasks/${rootId}/workflow/user-review`;
        const gate = holdRequest(second, path);
        await gate.installed;
        await otherDetail.getByRole("button", { name: "退回修改", exact: true }).click();
        const held = await gate.arrived;
        expect(held.request().postDataJSON()).toMatchObject({ resultId: rootV2.id, accept: false });
        const acceptResponse = page.waitForResponse((response) => new URL(response.url()).pathname === path && response.request().method() === "POST");
        const returnResponse = second.waitForResponse((response) => new URL(response.url()).pathname === path && response.request().method() === "POST");
        try {
          await accept().press("Enter");
          expect((await acceptResponse).status()).toBe(200);
        } finally { await held.continue(); }
        expect((await returnResponse).status()).toBe(409);
      }
      const accepted = await result(rootId, "accepted");
      expect(accepted).toMatchObject({ id: rootV2.id, reviewedBy: "user" });
      expect(await pendingRoot()).toBeNull();
      const final = await snapshot(own);
      expect(final.tasks.filter((task) => [rootId, upstream.id, downstream.id].includes(task.id)).map((task) => task.column)).toEqual(["done", "done", "done"]);
      expect(await canvas()).toEqual(unchangedCanvas);
      expect((await leadState(own, rootId)).state).toMatchObject({ kind: "appointed", term: { sessionId: rootSession.id } });
      await evidence(info, "workflow-evidence", { mode, receipt, rootSession, gate: pendingBeforeStart, plan: dispatches[0], canvas: unchangedCanvas, workflow: (await workflow(own, rootId)).results, nativeApprovalId: approvedRead?.approvalId });
    } finally {
      if (real) {
        const sessions = (await snapshot(own)).sessions.filter((session) => session.workspaceId === ws.id);
        const transcripts = await Promise.all(sessions.map(async (session) => ({ id: session.id, taskId: session.taskId, runtime: session.runtime, profileId: session.profileId, options: session.options, status: session.status, items: await items(own, session.id) })));
        await evidence(info, "real-codex-transcripts", transcripts);
      }
    }
  });
}
