import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { PlaneBotJob, PlaneUnityRun, Session, StudioBot, Task, TaskWorkflow, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, studioRoot } from "../support/studio.js";

for (const format of ["png", "gif"] as const) test(`共享 Unity 交付直接查看 ${format}，只读取本版本图片`, async () => {
  const studio = await launchStudio();
  try {
    const { app, page } = studio;
    await expect(page.getByTestId("host-status")).toHaveText("Host 运行中");
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("picture-review") });
    const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "核对界面和交互", workspaceId: ws.id });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "界面审核员", purpose: "核对画面", profileId: "codex-mock", workspaceId: ws.id, enabled: true, memory: "" });
    const home = await studio.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    const resultId = "delivery", commit = "a".repeat(40), now = new Date().toISOString();
    const current: PlaneUnityRun = { id: "current-" + format, resultId, commit, item: "#2", state: "ready", editor: "Unity.exe", seconds: 20, image: format };
    const summary = "界面与交互核对", verification = "确认渲染结果与预期一致。";
    const job: PlaneBotJob = {
      jobId: "job", mode: "managed", itemId: "item", item: { number: "#2", title: task.title }, state: "review", useWorktree: true,
      taskId: null, rootTaskId: task.id, botId: bot.id, botTaskId: home.taskId, botSessionId: home.id, workspaceId: ws.id, planHash: "plan", baseCommit: commit,
      delivery: { rootTaskId: task.id, sessionId: null, state: "submitted", resultId, summary, verification, worktrees: [] },
      originalReview: { state: "ready", resultId, branch: "main", target: commit, commit, evidenceSource: "unity",
        evidence: { environment: "隔离工程", tested: verification, untested: "", artifacts: "" },
        unity: { current, requiresVisual: true, history: [{ ...current, id: "older", resultId: "old" }] } },
    };
    const workflow: TaskWorkflow = { rootTaskId: task.id, decisions: [], deliveryIssues: [], results: [
      { id: resultId, taskId: task.id, managerTaskId: null, sessionId: home.id, state: "submitted", summary, verification, createdAt: now, updatedAt: now },
    ] };
    const route = `**/api/team-board/local/${task.id}/bot`;
    await page.route(route, r => r.fulfill({ json: job }));
    await page.route(`**/api/tasks/${task.id}/workflow*`, r => r.fulfill({ json: workflow }));
    const requested = new Set<string>();
    const path = join(studioRoot, "design", format === "gif" ? "claude-runner-preview/preview.gif" : "icon/viewfinder-512.png");
    await page.route(route + "/unity-review/**", r => {
      const url = new URL(r.request().url());
      requested.add(url.pathname);
      return r.fulfill({ path, contentType: "image/" + format });
    });
    await page.locator(`[data-testid="task-card"][data-task-id="${task.id}"]`).click();
    await page.getByTestId("sidebar-activity").click();
    await page.getByRole("region", { name: "关联的团队原单" }).getByRole("button", { name: "验收交付" }).click();
    const review = page.getByRole("dialog", { name: "交付与验收" });
    const picture = review.getByTestId("unity-picture").filter({ visible: true });
    await expect(picture).toHaveCount(1);
    await expect.poll(() => picture.getByRole("img").evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
    await expect(picture.getByRole("link")).toHaveAttribute("download", "runtime." + format);
    await expect(review.locator("video")).toHaveCount(0);
    await expect(review).not.toContainText(/开始录制|录制秒数|验收录像/);
    expect([...requested]).toEqual([`/api/team-board/local/${task.id}/bot/unity-review/${current.id}/image`]);
    await screenshot(app, "studio", "unity-picture-" + format, page);
  } finally { await studio.close(); }
});
