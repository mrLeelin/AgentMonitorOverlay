import { dirname } from "node:path";
import { expect, test } from "@playwright/test";
import type { GitCommitChanges, GitFileDiff, PlaneBotJob, Session, StudioBot, Task, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";

test("Plane review separates frozen formal files from acceptance files in chat and on the task", async () => {
  const studio = await launchStudio();
  try {
    const { app, page } = studio;
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Client") });
    const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "检查正式交付", workspaceId: ws.id });
    const bot = await studio.api<StudioBot>("POST", "/api/bots", { name: "交付审核员", purpose: "核对交付", memory: "", profileId: "codex-mock", workspaceId: ws.id, enabled: true });
    const home = await studio.api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    const base = "a".repeat(40), commit = "b".repeat(40);
    const repositoryPath = (path: string) => "Client/" + path;
    const makeJob = (formal: string[], fixtures: string[], integrated: boolean): PlaneBotJob => ({
      jobId: "ticket", mode: "managed", manualIntake: !integrated, useWorktree: true, taskId: null, rootTaskId: task.id, planHash: "plan", baseCommit: base,
      itemId: "issue", item: { number: "TEAM-1", title: task.title }, botId: bot.id, botTaskId: home.taskId, botSessionId: home.id, workspaceId: ws.id,
      state: integrated ? "sent" : "review",
      delivery: { rootTaskId: task.id, sessionId: null, resultId: "result", state: integrated ? "accepted" : "submitted", summary: "调整显示", verification: "验证通过",
        worktrees: [{ taskId: task.id, sessionId: home.id, cwd: ws.path, baseCommit: base, changedPaths: [...fixtures, ...formal].map(repositoryPath) }] },
      originalReview: { resultId: "result", state: integrated ? "integrated" : "ready", branch: "main", target: base, commit,
        ...(integrated && { integrationCommit: "c".repeat(40) }), fixtureFiles: fixtures.map(repositoryPath) },
    });
    const first = { formal: ["Assets/Board.cs"], fixtures: ["Assets/Tests.meta", ...Array.from({ length: 12 }, (_, i) => `Assets/Tests/Case${i}.cs`)] };
    const second = { formal: ["Tests/Shipping.cs", "UI/Reward.cs"], fixtures: ["Harness/Proof.cs", "Harness/Proof.cs.meta"] };
    let data = second;
    let job = makeJob(data.formal, data.fixtures, true);
    const requested: string[] = [];
    const context = app.context();
    await page.evaluate(() => {
      localStorage.setItem("amo.skin.active","carbon-cyan");
      window.dispatchEvent(new StorageEvent("storage", {key:"amo.skin.active"}));
    });
    await context.route(`**/api/tasks/${task.id}/workflow?view=delivery`, route => {
      const now = new Date().toISOString();
      const record = { taskId: task.id, sessionId: home.id, managerTaskId: null, verification: "已验证", createdAt: now, updatedAt: now };
      return route.fulfill({json:{rootTaskId:task.id,decisions:[],deliveryIssues:[],results:[
        {...record,id:"prior",state:"returned",summary:"初稿",deliveryBody:"## 界面说明\n仅调整首页。"},
        {...record,id:"result",state:job.delivery?.state,summary:"调整显示",deliveryBody:"## 界面说明\n同时调整首页和奖励页。",acceptanceChecks:[
          {criterion:"首页展示完整",status:"verified",detail:"已覆盖默认尺寸与窄窗。"}
        ]}
      ]}});
    });
    await context.route(`**/api/team-board/local/${task.id}/bot`, route => route.fulfill({ json: job }));
    await context.route(`**/api/team-board/bots/${bot.id}/jobs*`, route => route.fulfill({ json: [job] }));
    await context.route(`**/api/workspaces/${ws.id}/git/status*`, route => route.fulfill({ json: { repo: true, root: dirname(ws.path), branch: "main", head: base } }));
    await context.route(`**/api/workspaces/${ws.id}/git/commit*`, route => {
      const url = new URL(route.request().url());
      expect([url.searchParams.get("base"), url.searchParams.get("sha"), url.searchParams.get("worktree")]).toEqual([base, commit, null]);
      if (url.pathname.endsWith("/commit")) return route.fulfill({ json: {
        commit: { sha: commit, parents: [base], author: "Bot", email: "", date: "2026-12-24T00:00:00Z", subject: "界面调整" }, base, truncated: false,
        files: [...data.fixtures, ...data.formal].map(path => ({ path, status: "added", additions: 1, deletions: 0, binary: false })),
      } satisfies GitCommitChanges });
      const path = url.searchParams.get("path")!;
      requested.push(path);
      return route.fulfill({ json: { path, range: "working", commit, binary: false, tooLarge: false,
        lines: [{ kind: "add", oldLine: null, newLine: 1, text: "// " + path }],
        hunks: [{ start: 0, end: 1, oldStart: 0, oldCount: 0, newStart: 1, newCount: 1 }],
      } satisfies GitFileDiff });
    });

    const check = async (name: string, shot: string) => {
      const dialog = page.getByRole("dialog", { name });
      const { formal, fixtures } = data;
      await expect(dialog.getByRole("navigation",{name:"交付章节"})).toContainText("核验结果");
      await expect(dialog.locator(".order-ticket")).toHaveText("TEAM-1");
      await screenshot(app,"studio","order-delivery-"+shot,page);
      await dialog.getByRole("tab",{name:/版本对照/}).click();
      await expect(dialog.locator(".delivery-compare")).toContainText("仅调整首页");
      await expect(dialog.locator(".delivery-compare")).toContainText("同时调整首页和奖励页");
      await screenshot(app,"studio","order-compare-"+shot,page);
      await dialog.getByRole("button",{name:"单独查看"}).click();
      await expect(page.getByTestId("order-history").getByRole("article")).toContainText("仅调整首页");
      await expect(page.getByTestId("order-history").getByRole("button",{name:"验收通过"})).toHaveCount(0);
      await page.getByRole("button",{name:"关闭历史交付"}).click();
      await dialog.getByRole("tab", { name: `查代码 Review 正式 ${formal.length} · 验收专用 ${fixtures.length}` }).click();
      const inline = dialog.getByRole("region", { name: "工单 Git Review" });
      await expect(inline.getByTestId("diff-lines")).toContainText(formal[0]!);
      await expect(inline.locator(".delivery-paths button")).toHaveCount(formal.length);
      await expect(inline.getByTestId("add-comment")).toHaveCount(0);
      await inline.getByRole("button", {name:/验收专用/}).click();
      await expect(inline.getByTestId("diff-lines")).toContainText(fixtures[0]!);
      await expect(inline.locator(".delivery-paths button")).toHaveCount(fixtures.length);
      await inline.getByRole("button", {name:/正式改动/}).click();
      await expect(inline.getByTestId("diff-lines")).toContainText(formal[0]!);
      const card = dialog.locator(".plane-bot-delivery-files");
      await expect(card.locator("strong")).toHaveText(`正式改动 · ${formal.length} 个文件`);
      await expect(card.locator("li")).toHaveText(formal.map(repositoryPath));
      await expect(card.locator("p")).toHaveText(`另有 ${fixtures.length} 个验收专用文件，不接入开发分支。`);
      await expect(dialog.getByRole("button", { name: "查看改动" })).toHaveCount(0);
      await screenshot(app, "studio", "plane-formal-" + shot, page);
      requested.length = 0;
      const open = async (label: string, paths: string[]) => {
        const pending = app.waitForEvent("window");
        await card.getByRole("button", { name: label }).click();
        const review = await pending;
        const files = review.getByTestId("review-file");
        await expect(files).toHaveCount(paths.length);
        expect(await files.evaluateAll(rows => rows.map(row => row.getAttribute("data-review-path")).sort())).toEqual([...paths].sort());
        await expect(review.getByTestId("diff-lines")).toContainText((await files.first().getAttribute("data-review-path"))!);
        return review;
      };
      const scoped = await open("查看正式改动", formal);
      await expect(scoped.locator(".gr-project")).toContainText("正式改动");
      for (const path of formal) {
        await scoped.locator(`[data-review-path="${path}"]`).click();
        await expect(scoped.getByTestId("diff-lines")).toContainText(path);
      }
      expect([...new Set(requested)].sort()).toEqual([...formal].sort());
      await screenshot(app, "studio", "plane-formal-diff-" + shot, scoped, "review");
      const full = await open(`查看完整验收版 · ${formal.length + fixtures.length} 个文件`, [...fixtures, ...formal]);
      for (const path of fixtures) {
        await full.locator(`[data-review-path="${path}"]`).click();
        await expect(full.getByTestId("diff-lines")).toContainText(path);
      }
      await screenshot(app, "studio", "plane-full-diff-" + shot, full, "review");
      await full.close();
      await scoped.close();
      await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    };
    await page.getByTestId("task-card").filter({ hasText: task.title }).click();
    await page.getByTestId("sidebar-activity").click();
    await page.getByRole("button", { name: "查看交付", exact: true }).click();
    await check("交付与验收", "task");
    data = first;
    job = makeJob(data.formal, data.fixtures, false);
    const chat = page.getByTestId("bots-nav").getByRole("button", { name: bot.name, exact: true });
    await chat.click();
    const accept = page.getByTestId("plane-bot-conversation").getByRole("button", { name: "验收交付" });
    await accept.click();
    await check("Bot 工单", "chat");
    await accept.click();
    const dialog = page.getByRole("dialog", { name: "Bot 工单" });
    await dialog.getByRole("tab", { name: /查代码/ }).click();
    await expect(dialog.locator(".plane-bot-delivery-files li")).toHaveText(first.formal.map(repositoryPath));
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    delete job.originalReview!.fixtureFiles;
    await page.reload();
    await chat.click();
    await accept.click();
    await dialog.getByRole("tab", { name: /查代码.*14 文件/ }).click();
    await expect(dialog.getByRole("button", { name: "打开专题 Review" })).toBeVisible();
    await expect(dialog.locator(".plane-bot-delivery-files")).toHaveCount(0);
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    job = { ...job, useWorktree: false };
    let withPatch = true;
    await context.route(`**/api/team-board/local/${task.id}/bot/review-files/result*`, route => route.fulfill({ json: withPatch ? [
      { path:"Assets/Board.cs", change:"update", added:1, removed:1, diff:"@@ -12 +12 @@\n-Refresh();\n+RefreshSelection();" }
    ] : [] }));
    await page.reload();
    await chat.click();
    await accept.click();
    await dialog.getByRole("tab", { name: /查代码.*编辑记录/ }).click();
    await expect(dialog.getByTestId("diff-lines")).toContainText("RefreshSelection");
    await expect(dialog.getByTestId("add-comment")).toHaveCount(0);
    await dialog.getByRole("button", {name:"双栏"}).click();
    await expect(dialog.getByTestId("diff-split")).toContainText("RefreshSelection");
    await screenshot(app,"studio","order-delivery-original-code",page);
    withPatch = false;
    const pending = app.waitForEvent("window");
    await dialog.getByRole("button", { name: "打开专题 Review" }).click();
    const recorded = await pending;
    await expect(recorded.getByTestId("review-scope")).toHaveText("专题文件 Review");
    await expect(recorded.getByText("这份专题交付没有已记录的文件改动。")).toBeVisible();
  } finally {
    await studio.close();
  }
});
