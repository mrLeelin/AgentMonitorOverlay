import { expect, test } from "@playwright/test";
import type { CanvasDoc, Session, StateSnapshot, Task, TaskResult, Topic, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
test.afterEach(async () => { await studio?.close(); studio = undefined; });

test("canvas arrows follow real execution, delivery, return and acceptance, with motion controls", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const capture = async (name: string) => {
    for (const close of (await page.locator(".toast-close").all()).reverse()) await close.click({ timeout: 1000 }).catch(() => undefined);
    await screenshot(app, "studio", name, page);
  };
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("canvas-flow") });
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "任务流转动画" });
  const create = (title: string, lead: boolean, managerTaskId?: string) => studio!.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title, lead, leadMode: lead ? "local" : undefined, managerTaskId, workspaceId: ws.id, topicId: topic.id, firstSession: { profileId: "codex-mock", text: "登记任务，等待后续工作。" } });
  const root = await create("游戏开发主控", true);
  const worker = await create("制作投币音效", false, root.task.id);
  const next = await create("接入游戏播放", false, root.task.id);
  const tasks = [root.task, worker.task, next.task];
  for (const task of tasks) await studio.api("PUT", `/api/tasks/${task.id}/canvas`, { onCanvas: true });
  const doc = await studio.api<CanvasDoc>("GET", `/api/topics/${topic.id}/canvas`);
  const positions = [{ x: 310, y: 40 }, { x: 90, y: 290 }, { x: 540, y: 290 }];
  await studio.api("PUT", `/api/topics/${topic.id}/canvas`, { ...doc, nodes: doc.nodes.map((n) => ({ ...n, pos: positions[tasks.findIndex((t) => n.kind === "task" && n.taskId === t.id)] ?? n.pos })), edges: [{ id: "sound-to-play", kind: "depends", from: worker.task.id, to: next.task.id }] });
  await page.getByRole("button", { name: "画布", exact: true }).click();
  await expect(page.getByTestId("canvas-card")).toHaveCount(3);
  await page.getByRole("button", { name: "侧栏", exact: true }).click();
  await page.getByRole("button", { name: "全部", exact: true }).click();
  const flow = page.locator(`[data-flow-task-id="${worker.task.id}"]`).getByTestId("canvas-task-flow");
  const idle = async () => expect.poll(async () => (await studio!.api<StateSnapshot>("GET", "/api/state")).sessions.find((s) => s.id === worker.session.id)?.status).toMatch(/idle|completed/);
  await idle();
  await studio.api("POST", `/api/sessions/${worker.session.id}/messages`, { text: "制作中 [[slow]]" });
  await expect(flow).toHaveAttribute("data-direction", "forward");
  const pulse = flow.locator(".canvas-flow-pulse");
  const offset = await pulse.evaluate((el) => getComputedStyle(el).strokeDashoffset);
  await expect.poll(() => pulse.evaluate((el) => getComputedStyle(el).strokeDashoffset)).not.toBe(offset);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(pulse).toHaveCSS("animation-name", "none");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.getByRole("checkbox", { name: "流转动画", exact: true }).uncheck();
  await expect(flow.locator(".canvas-flow-pulse")).toHaveCount(0);
  await expect(flow).toContainText("执行中");
  await page.getByRole("checkbox", { name: "流转动画", exact: true }).check();
  await capture("canvas-flow-running");
  await studio.api("POST", `/api/sessions/${worker.session.id}/interrupt`);
  await idle();
  const submit = (verification: string) => studio!.api<TaskResult>("POST", `/api/tasks/${worker.task.id}/workflow/submit`, {
    sessionId: worker.session.id, summary: "投币音效已制作", verification,
    acceptanceChecks: [{ criterion: "投币后播放一次", status: "verified", detail: verification }],
  });
  const result = await submit("投币触发后播放一次。");
  await expect(flow).toContainText("待主控验收");
  await expect(flow).not.toHaveAttribute("data-direction");
  await expect(flow.locator(".canvas-flow-pulse")).toHaveCount(0);
  const workerCard = page.getByRole("button", { name: worker.task.title, exact: true });
  await expect(workerCard.locator(".canvas-card-beam")).toHaveCSS("animation-name", "none");
  await page.emulateMedia({ reducedMotion: "no-preference", colorScheme: "dark" });
  await capture("canvas-flow-submitted");
  await page.getByRole("checkbox", { name: "流转动画", exact: true }).uncheck();
  await page.reload();
  await expect(page.getByRole("checkbox", { name: "流转动画", exact: true })).not.toBeChecked();
  await page.getByRole("checkbox", { name: "流转动画", exact: true }).check();
  await studio.api("POST", `/api/tasks/${root.task.id}/workflow/review`, { sessionId: root.session.id, resultId: result.id, accept: false, review: "缩短尾音，重新交付。" });
  await expect(flow).toHaveAttribute("data-state", "returned");
  await expect(flow).toContainText("退回修改");
  await idle();
  const revised = await submit("缩短尾音后复核，投币仍只触发一次。");
  expect(revised.id).not.toBe(result.id);
  await studio.api("POST", `/api/tasks/${root.task.id}/workflow/review`, { sessionId: root.session.id, resultId: revised.id, accept: true, review: "验证通过。" });
  await expect(flow).toHaveAttribute("data-state", "accepted");
  await expect(flow.locator(".canvas-flow-pulse")).toHaveCount(0);
  await expect(page.getByTestId("canvas-task-flow").filter({ hasText: "前置已完成" })).toHaveCount(1);
  await capture("canvas-flow-accepted");
  await studio.api("POST", `/api/sessions/${next.session.id}/messages`, { text: "接入播放 [[slow]]" });
  const dependency = page.getByTestId("canvas-edge").locator("..").getByTestId("canvas-task-flow");
  await expect(dependency).toHaveAttribute("data-direction", "forward");
  await expect(dependency).toContainText("后续执行中");
  await page.getByRole("checkbox", { name: "管理 ⇢ 虚线" }).uncheck();
  await expect(flow).toHaveCount(0);
  await expect(page.getByTestId("canvas-edge")).toHaveCount(1);
  await studio.api("POST", `/api/sessions/${next.session.id}/interrupt`);
  await expect.poll(async () => (await studio!.api<StateSnapshot>("GET", "/api/state")).sessions.find(s => s.id === next.session.id)?.status).toMatch(/idle|completed/);
  await page.getByRole("checkbox", { name: "管理 ⇢ 虚线" }).check();
  await studio.api("POST", `/api/tasks/${next.task.id}/workflow/submit`, {
    sessionId: next.session.id, summary: "已离线测试", verification: "浏览器入口尚不可用",
    acceptanceChecks: ["浏览器实机音效", "实际按键响应"].map(criterion => ({ criterion, status: "unverified", detail: "浏览器启动受限", testEvidence: { isolation: "独立用户目录", diffReview: "未修改工程" } })),
  });
  const blocked = page.locator(`[data-flow-task-id="${next.task.id}"]`).getByTestId("canvas-task-flow");
  await expect(blocked).toHaveAttribute("data-state", "blocked");
  await expect(blocked).toContainText("验收受阻");
  await expect(page.getByTestId("canvas-management-summary")).toContainText("1/2 已验收 · 0 执行中 · 1 受阻");
  await expect(page.getByTestId("canvas-management-summary")).toContainText("2 项未验证");
  await expect(page.getByRole("button", { name: next.task.title, exact: true })).toContainText("浏览器实机音效");
  await expect(page.getByTestId("radar-review-count")).toHaveText("1");
  await expect(page.locator(".canvas-card[data-status=running]")).toHaveCount(0);
  await expect(page.locator(".canvas-flow-pulse")).toHaveCount(0);
  await expect.poll(() => page.locator(".canvas-nebula-fx").evaluate((el: HTMLCanvasElement) => {
    const pixels = el.getContext("2d")!.getImageData(0, 0, el.width, el.height);
    return pixels.data.some(channel => channel !== 0);
  })).toBe(false);
  await capture("canvas-flow-blocked");
  await page.getByRole("button", { name: "收起分支" }).click();
  await expect(page.getByTestId("canvas-card")).toHaveCount(1);
  await expect(page.getByTestId("canvas-management-summary")).toContainText("2 项未验证");
  await expect(page.getByRole("progressbar", { name: "下辖任务验收进度" })).toHaveAttribute("value", "1");
  await capture("canvas-flow-folded");
});
