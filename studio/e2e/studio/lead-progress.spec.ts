import { expect, test } from "@playwright/test";
import type { Session, SessionItem, Task, TaskResult, TaskWorkflow, Topic, Workspace } from "@amo-studio/protocol";
import { defaultScript } from "@amo-studio/testkit";
import { items, project, snapshot, submitMessage } from "../support/bot-lead-local.js";
import { launchStudio, screenshot, windowState } from "../support/studio.js";

test("lead follows an authentic report back to the submitting session", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("lead-progress") });
    const topic = await studio.api<Topic>("POST", "/api/topics", { title: "界面检查" });
    const create = (title: string, text: string, managerTaskId?: string) => studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
      title, workspaceId: ws.id, topicId: topic.id, ...(managerTaskId ? { managerTaskId } : { lead: true, leadMode: "local" }),
      firstSession: { profileId: "codex-mock", text },
    });
    const items = (session: Session) => studio.api<SessionItem[]>("GET", `/api/sessions/${session.id}/items`);
    const lead = await create("界面验收主控", "请汇总界面检查结果。");
    await expect.poll(async () => (await items(lead.session)).some(i => i.type === "turn" && i.state === "completed")).toBe(true);
    const worker = await create("补交并推送教程两行，核验四文件发布候选", "检查设置页文字是否完整。", lead.task.id);
    await expect.poll(async () => (await items(worker.session)).some(i => i.type === "turn" && i.state === "completed")).toBe(true);
    expect((await items(lead.session)).filter(i => i.type === "turn")).toHaveLength(1);
    await studio.api("POST", `/api/tasks/${worker.task.id}/workflow/submit`, { sessionId: worker.session.id, summary: "设置页文字检查完成", verification: "已核对文字",
      acceptanceChecks: [{ criterion: "文字完整", status: "verified", detail: "已逐项核对设置页" }] });
    await expect.poll(async () => (await items(lead.session)).some(i => i.type === "user" && i.reportSources?.some(s => s.sessionId === worker.session.id))).toBe(true);
    await page.getByTestId("task-card").filter({ hasText: lead.task.title }).click();
    const source = page.getByTitle(`打开来源会话 · ${worker.task.title}`, { exact: true }).first();
    await expect(source).toBeVisible();
    await source.scrollIntoViewIfNeeded();
    // 来源标题独占气泡顶部一行，不应被行内 24ch 规则错误折成两行。
    const box = await source.boundingBox();
    expect(box?.height ?? 999).toBeLessThan(32);
    await screenshot(app, "studio", "lead-report-source", page);
    await source.click();
    await expect(page.getByTestId("msg-user").filter({ hasText: "检查设置页文字是否完整。" }).first()).toBeVisible();
  } finally {
    await studio.close();
  }
});

test("a local lead shows an ongoing preview and keeps the review after the queued notice expires", async () => {
  const preview = "已生成 index.html，正在复测技能换序和飞行画面。";
  const milestone = "阶段预览可打开，浏览器帧率仍待验证。";
  const busy = "保留现有模型，继续核对光影";
  let managerId = "";
  let studio = await launchStudio({ taskSidebar: false, transcriptView: "standard", mockScript: req => {
    if (req.lastUserText.startsWith("准备预览")) {
      if (req.afterToolOutput) return { kind: "text", text: "预览的离线验证已结束。", waitMs: 8000 };
      const call = defaultScript({ ...req, lastUserText: `[[mcp: mailbox_send ${JSON.stringify({ toTaskId: managerId, purpose: "milestone", text: milestone })}]]` });
      if (call.kind === "function_call") return { ...call, commentary: preview };
    }
    if (req.lastUserText.startsWith(busy)) return { kind: "text", text: "已经安排后续工作。", waitMs: 8000 };
    return { kind: "text", text: "继续核对这一版的验证记录。" };
  } });
  const { page, app } = studio;
  try {
    const workspace = await project(studio, "lead-progress");
    const topic = await studio.api<Topic>("POST", "/api/topics", { title: "飞行体验", workspaceIds: [workspace.id] });
    const create = (title: string, text: string, managerTaskId?: string) => studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
      title, workspaceId: workspace.id, topicId: topic.id, ...(managerTaskId ? { managerTaskId } : { lead: true, leadMode: "local" }),
      firstSession: { profileId: "codex-mock", text },
    });
    const root = await create("飞行体验总控", "协调试玩版和实机复测");
    managerId = root.task.id;
    const state = async (id: string) => (await snapshot(studio)).sessions.find(s => s.id === id)?.status;
    const settled = (id: string) => expect.poll(() => state(id), { timeout: 20_000 }).toBe("idle");
    await settled(root.session.id);
    await page.getByTestId("scope-all").click();
    await page.getByTestId("task-card").filter({ hasText: root.task.title }).first().click();
    const capsule = page.getByTestId("lead-progress");
    const popover = page.getByTestId("lead-progress-popover");
    await expect(capsule).toHaveCount(0);
    const worker = await create("飞行画面与电影滤镜", "准备预览并验证逆光下的飞行画面", root.task.id);
    await expect(capsule).toBeVisible({ timeout: 20_000 });
    await expect(capsule).toContainText("0/1");
    await expect(capsule).toContainText("1 进行中");
    await capsule.click();
    await expect(popover).toBeVisible();
    await expect(popover).toContainText(preview, { timeout: 20_000 });
    await expect(popover).toContainText("执行中 · 未交付");
    await expect(popover).toContainText("下级已验收 0/1");
    // Scheme B keeps the chat stream clean: no progress box inside .thread-inner.
    await expect(page.locator(".thread-inner [data-testid='lead-progress']")).toHaveCount(0);
    expect((await items(studio, root.session.id)).filter(i => i.type === "user" && i.text.includes(milestone))).toHaveLength(0);
    expect(await state(worker.session.id)).toBe("running");
    const workflow = `/api/tasks/${root.task.id}/workflow`;
    expect((await studio.api<TaskWorkflow>("GET", workflow)).results).toHaveLength(0);
    await screenshot(app, "studio", "lead-progress-preview", page);
    await settled(worker.session.id);
    await expect(popover).not.toContainText(preview);
    expect((await items(studio, root.session.id)).filter(i => i.type === "turn")).toHaveLength(1);
    await settled(root.session.id);

    await submitMessage(studio, root.session.id, busy);
    await expect.poll(() => state(root.session.id)).toBe("running");
    const submit = (summary: string, untested = false) => studio.api<TaskResult>("POST", `/api/tasks/${worker.task.id}/workflow/submit`, {
      sessionId: worker.session.id, summary, verification: "已比对同一机位的截图。", acceptanceChecks: [{
        criterion: "浏览器中逆光下的机翼轮廓可辨", status: untested ? "unverified" : "verified", detail: untested ? "浏览器启动受限。" : "机翼边缘清晰。",
        testEvidence: { isolation: "独立用户目录", diffReview: "无测试文件进入发布目录" },
      }],
    });
    const review = (id: string, accept: boolean, review: string) => studio.api("POST", workflow + "/review", { sessionId: root.session.id, resultId: id, accept, review });
    const first = await submit("首版滤镜和机翼反射已完成。", true);
    const delivery = async () => (await items(studio, root.session.id)).find(i => i.id === `i-${first.id}-submit`);
    await expect.poll(delivery).toMatchObject({ delivery: "held" });
    await expect(capsule).toContainText("1 受阻");
    await expect(popover).toContainText("验收受阻");
    await expect(popover).toContainText("浏览器中逆光下的机翼轮廓可辨");
    await expect(popover).not.toContainText("deferTo");
    await expect(review(first.id, true, "仅通过离线测试")).rejects.toThrow(/没有共享验收/);
    await expect(page.getByTestId("msg-notice").filter({ hasText: "主控已验收" })).toHaveCount(0);
    await screenshot(app, "studio", "lead-progress-blocked", page);
    const reason = "保留机身反射，补测逆光下的机翼轮廓。";
    await review(first.id, false, reason);
    await expect.poll(delivery).toMatchObject({ delivery: "expired", deliveryReason: expect.stringContaining("主控已退回") });
    await settled(root.session.id);
    await settled(worker.session.id);
    const receipt = page.getByTestId("msg-notice").filter({ hasText: reason });
    await expect(receipt).toHaveCount(1);
    await expect(receipt).toBeVisible();
    await expect(popover).toContainText("已退回");
    await expect(popover).toContainText(reason);

    const second = await submit("已验证逆光下的机翼轮廓和高光。");
    await expect(popover).toContainText("待主控验收");
    await expect(popover).not.toContainText("验收受阻");
    await review(second.id, true, "本次补测符合要求。");
    await expect(capsule).toContainText("1/1");
    await expect(popover).toContainText("下级已验收 1/1");
    await expect(popover).toContainText("总交付尚未提交");
    await expect(page.getByTestId("msg-notice").filter({ hasText: "主控已验收" })).toHaveCount(1);
    await studio.api("POST", "/api/tasks", { title: "独立试飞与浏览器性能复测", managerTaskId: root.task.id, topicId: topic.id, workspaceId: workspace.id });
    await expect(capsule).toContainText("1/2");
    await expect(popover).toContainText("下级已验收 1/2");
    await expect(popover).toContainText("待开始");
    // Accepted rows start folded behind a toggle when unaccepted rows exist.
    await popover.getByTestId("lead-progress-accepted-toggle").click();
    await expect(popover.getByTestId("lead-progress-row")).toHaveCount(2);
    await expect(popover).toContainText(second.summary);
    for (const theme of ["light", "dark"]) {
      await page.evaluate(t => document.documentElement.setAttribute("data-theme", t), theme);
      await screenshot(app, "studio", "lead-progress-" + theme, page);
    }
    await page.reload();
    await expect(page.getByTestId("task-card").or(capsule).first()).toBeVisible();
    if (!await capsule.isVisible()) {
      await page.getByTestId("scope-all").click();
      await page.getByTestId("task-card").filter({ hasText: root.task.title }).first().click();
    }
    await expect(capsule).toContainText("1/2");
    await expect(receipt).toHaveCount(1);
    await capsule.click();
    await popover.getByTestId("lead-progress-accepted-toggle").click();
    await popover.getByRole("button", { name: worker.task.title }).click();
    await expect(capsule).toHaveCount(0);
    expect(await windowState(app)).toMatchObject({ focused: false, anyFocused: false, onScreen: false });

    // Restart the isolated Host too. The compact view must read committed receipts without replaying the expired turn,
    // and the unified right sidebar 「主控」 panel must show the same subordinate progress without horizontal overflow.
    await settled(root.session.id);
    const history = async () => (await items(studio, root.session.id)).filter(i => i.type === "turn" || i.type === "notice" && i.key === "managed-review").map(i => i.id);
    const before = await history();
    const folder = studio.root;
    await studio.close({ keepData: true });
    studio = await launchStudio({ root: folder, transcriptView: "compact", taskSidebar: true });
    const restored = studio.page;
    await studio.app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === url)!.setSize(960, 740), restored.url());
    await restored.getByTestId("scope-all").click();
    await restored.getByTestId("task-card").filter({ hasText: root.task.title }).first().click();
    const restoredCapsule = restored.getByTestId("lead-progress");
    await expect(restoredCapsule).toContainText("1/2");
    await expect(restored.getByTestId("msg-notice").filter({ hasText: reason })).toHaveCount(1);
    await restored.getByTestId("sidebar-lead").click();
    const sidePanel = restored.getByTestId("lead-progress-panel");
    await expect(sidePanel).toContainText("下级已验收 1/2");
    await sidePanel.getByTestId("lead-progress-accepted-toggle").click();
    await expect(sidePanel.getByTestId("lead-progress-row")).toHaveCount(2);
    expect(await sidePanel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    expect(await history()).toEqual(before);
    await expect(restoredCapsule).toBeInViewport({ ratio: 0.98 });
    await expect(sidePanel).toBeInViewport({ ratio: 0.5 });
    await screenshot(studio.app, "studio", "lead-progress-restarted", restored);
    expect(await windowState(studio.app)).toMatchObject({ focused: false, anyFocused: false, onScreen: false });
  } finally {
    await studio.close();
  }
});
