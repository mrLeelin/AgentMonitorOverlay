import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { PlaneBotJob } from "@amo-studio/protocol";
import { acceptMockResult, capture, createBot, firstSession, project, resultIn, snapshot, submitMessage } from "../support/bot-lead-local.js";
import { launchStudio, type Studio } from "../support/studio.js";
import { gorillaWorkOrders } from "../support/gorilla-work-orders.js";

for (const choice of ["补交猩球审核", "重新开启执行", "提交猩球审核", "退回继续执行"] as const) test(`incomplete Unity report · ${choice}`, async ({}, info) => {
  test.setTimeout(150_000);
  const fixture = await gorillaWorkOrders([{ id: "cd_readonlyreport", number: "QA-25", title: "项目入口只读核对" }]);
  let studio: Studio | undefined;
  try {
    studio = await launchStudio({ env: fixture.env });
    const own = studio, { page } = own;
    const ws = await project(own, "ReadOnlyReview");
    const git = (...args: string[]) => execFileSync("git", ["-C", ws.path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args], { windowsHide: true, encoding: "utf8" }).trim();
    for (const dir of ["Assets", "Packages", "ProjectSettings"]) await mkdir(join(ws.path, dir));
    await writeFile(join(ws.path, "Assets/entry.txt"), "project");
    await writeFile(join(ws.path, "Packages/manifest.json"), "{}");
    await writeFile(join(ws.path, "ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.3.6f1\n");
    git("add", "Assets", "Packages", "ProjectSettings");
    git("commit", "-qm", "Unity fixture");
    const base = git("rev-parse", "HEAD");
    const bot = await createBot(own, ws, "检查员");
    await own.api("PUT", "/api/settings", { teamTasksEnabled: true });
    await own.api("POST", "/api/team-board/gorilla/connect", { key: fixture.token });
    const endpoint = "/api/team-board/gorilla/cards/cd_readonlyreport/bot";
    const getJob = () => own.api<PlaneBotJob>("GET", endpoint);
    await own.api("POST", endpoint, { source: fixture.source, viewerId: fixture.viewerId, botId: bot.id,
      workspaceId: ws.id, useWorktree: true, checkoutMode: "full" });
    await expect.poll(getJob, { timeout: 25000 }).toMatchObject({ mode: "managed", rootTaskId: expect.any(String) });
    const root = (await getJob()).rootTaskId!;
    const lead = await firstSession(own, root);
    const card = page.getByTestId("plane-bot-conversation-job").filter({ hasText: "QA-25" });
    await page.getByTestId("bots-nav").locator(".bot-nav-profile").filter({ hasText: bot.name }).getByText(bot.name, { exact: true }).click();
    const idle = (id: string) => expect.poll(async () => (await snapshot(own)).sessions.find(s => s.id === id)?.status, { timeout: 25000 }).toBe("idle");
    const tool = async (id: string, name: string, input: object) => {
      await idle(id);
      await submitMessage(own, id, `[[mcp: ${name} ${JSON.stringify(input)}]]`);
    };
    await tool(lead.id, "task_plan_propose", { summary: "只读检查", tasks: [{ key: "check", title: "核对入口", firstMessage: "核对版本" }] });
    const child = async () => (await snapshot(own)).tasks.find(t => t.managerTaskId === root);
    await expect.poll(child, { timeout: 25000 }).toBeTruthy();
    const worker = await firstSession(own, (await child())!.id);
    await idle(worker.id);
    await own.api("POST", `/api/sessions/${worker.id}/interrupt`);
    await expect(card.getByRole("button", { name: "打开执行卡" })).toBeVisible({ timeout: 15000 });
    const acceptanceChecks = [
      { criterion: "启动入口", status: "verified", detail: "已核对分配目录和工程版本，工作树无改动。" },
      { criterion: "主界面画面", status: "needs-human", detail: "未运行游戏，尚无实测截图。", nonBindingReason: "本轮只核对流程" },
    ];
    const report = { summary: "静态核对已完成，未实测游戏。", verification: "已核对工程基准和入口，工作树没有改动。", acceptanceChecks };
    await tool(worker.id, "task_submit_result", report);
    const leaf = await resultIn(own, worker.taskId!, "submitted", 25000);
    await idle(worker.id);
    await acceptMockResult(own, lead.id, leaf.id, "接收静态记录，保留未测项");
    await resultIn(own, worker.taskId!, "accepted", 25000);
    await tool(lead.id, "task_submit_result", { ...report, reportOnly: true, deliveryBody: "## 入口检查结果\n本次只核对工程基准，未启动游戏。主界面截图与入场录像均未采集。" });
    const result = await resultIn(own, root, "submitted", 25000);
    await idle(lead.id);
    await expect.poll(getJob).toMatchObject({ state: "review", delivery: { reportOnly: true, resultId: result.id } });
    await card.getByRole("button", { name: "查看报告" }).click();
    const dialog = page.getByRole("dialog", { name: "Bot 工单" });
    await expect(dialog.getByTestId("order-report-body")).toContainText("入口检查结果");
    await expect(dialog.getByRole("button", { name: "验收通过" })).toHaveCount(0);
    await expect(dialog.getByText("送审摘要", { exact: true })).toBeVisible();
    await expect(dialog.getByText("主界面画面", { exact: true })).toBeVisible();
    for (const name of ["仅本地结束", "退回继续执行", "提交猩球审核"])
      await expect(dialog.getByRole("button", { name, exact: true })).toBeVisible();
    if (choice === "补交猩球审核") {
      for (const theme of ["light", "dark"]) {
        await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
        await capture(own, info, `gorilla-report-decision-${theme}`);
      }
    }
    if (choice === "补交猩球审核" || choice === "重新开启执行") {
      await dialog.getByRole("button", { name: "仅本地结束" }).click();
      await expect.poll(getJob, { timeout: 20000 }).toMatchObject({ state: "reported", delivery: { state: "manual", resultId: result.id } });
      await expect(dialog.locator(".plane-bot-review-status")).toContainText("本地已结束");
      await expect(dialog.getByRole("button", { name: "仅本地结束" })).toHaveCount(0);
      for (const name of ["补交猩球审核", "重新开启执行"]) await expect(dialog.getByRole("button", { name })).toBeVisible();
      if (choice === "补交猩球审核") await capture(own, info, "gorilla-report-local");
    }
    expect(fixture.submissions).toEqual([]);
    await dialog.getByRole("button", { name: choice, exact: true }).click();
    if (choice === "退回继续执行" || choice === "重新开启执行") {
      const reopen = choice === "重新开启执行";
      await dialog.getByLabel(reopen ? "补充要求（可选）" : "退回原因").fill("请核对缺少的截图");
      await dialog.getByRole("button", { name: reopen ? "确认重开" : "确认退回" }).click();
      await expect.poll(getJob, { timeout: 20000 }).toMatchObject({ state: "executing", rootTaskId: root });
      expect(fixture.submissions).toEqual([]);
    } else {
      await expect.poll(getJob, { timeout: 20000 }).toMatchObject({ state: "sent", delivery: { reportOnly: true, resultId: result.id } });
      await expect(dialog.locator(".plane-bot-review-status")).toContainText("报告已提交猩球");
      await expect(dialog.getByRole("button", { name: choice, exact: true })).toHaveCount(0);
      expect(fixture.submissions).toHaveLength(1);
      if (choice === "补交猩球审核") await capture(own, info, "gorilla-report-sent");
    }
    expect(git("rev-parse", "HEAD")).toBe(base);
    expect(git("status", "--porcelain")).toBe("");
  } finally {
    await studio?.close();
    await fixture.close();
  }
});
