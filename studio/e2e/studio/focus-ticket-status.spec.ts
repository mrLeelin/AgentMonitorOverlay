import { expect, test } from "@playwright/test";
import type { PlaneBotAttention } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";

test("Focus 和工作台刷新同一工单的头像、验收提醒及开关状态", async () => {
  const studio = await launchStudio();
  try {
    const { page, app, api } = studio;
    const cases = [
      { name: "构建助手", avatar: "A1", number: "#28", title: "核对任务说明", run: "build", message: "系统可用内存不足",
        hint: "内存不足，Unity 编译中断。请保存工作，关闭闲置的 Unity 或其他高内存程序，等内存释放后在工单聊天中让机器人重试本版。" },
      { name: "验收助手", avatar: "B1", number: "#73", title: "检查结算界面", run: "check", message: "测试超时",
        hint: "Unity 验收超时。请在工单的「诊断与日志」检查内存和编译错误，处理后让机器人重试本版。" },
    ];
    let jobs: PlaneBotAttention[] = [];
    await app.context().route("**/api/team-board/bot-attention", route => route.fulfill({ json: jobs }));
    await page.getByRole("button", { name: "更多工具", exact: true }).click();
    const opened = app.waitForEvent("window");
    await page.getByRole("button", { name: /^Focus/ }).click();
    const focus = await opened;
    const needs = focus.getByTestId("focus-needs");
    const row = focus.getByTestId("focus-plane-bot");
    const alerts = [page, focus].map(win => win.locator(".toast-error"));
    const empty = async () => {
      await expect(needs).toHaveText("没有待处理");
      await expect(row).toHaveCount(0);
      for (const alert of alerts) await expect(alert).toHaveCount(0);
    };
    await empty();
    for (const [i, c] of cases.entries()) {
      // Keep React's row key while the Host supplies a different bot, reference and review run.
      jobs = [{ id: "ticket", botTaskId: "bot", botSessionId: null, taskId: "work", state: "executing",
        item: { number: c.number, title: c.title }, botName: c.name, botAvatar: "mascot:" + c.avatar,
        unityEnvironment: { runId: c.run, message: c.message } }];
      if (!i) await api("PUT", "/api/settings", { teamTasksEnabled: true });
      else await api("POST", "/api/workspaces", { path: studio.workspace("Refresh") });
      await expect(needs).toHaveText("需要你 1");
      await expect(row).toHaveCount(1);
      await expect(row.locator(".focus-title")).toHaveText(`${c.name} · ${c.number}`);
      await expect(row.locator(".focus-sub")).toHaveText(`Unity 验收环境异常，待处理 · ${c.title}`);
      await expect(row.getByTestId("focus-status-word")).toHaveText("验收环境异常");
      const avatar = row.locator(".bot-avatar img");
      await expect(avatar).toHaveAttribute("src", new RegExp(`/${c.avatar}-[^/]+[.]svg$`));
      await expect.poll(() => avatar.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      for (const alert of alerts) {
        await expect(alert).toHaveCount(1);
        await expect(alert.locator("span").first()).toHaveText(`${c.number} · ${c.title}　${c.hint}`);
        await expect(alert.getByRole("button", { name: "打开工单聊天" })).toBeVisible();
      }
      await screenshot(app, "studio", `focus-work-order-${i + 1}`, focus, "focus");
    }
    await api("PUT", "/api/settings", { botsEnabled: false });
    await empty();
    await api("PUT", "/api/settings", { botsEnabled: true });
    await expect(needs).toHaveText("需要你 1");
    for (const alert of alerts) await expect(alert).toContainText("#73");
    await api("PUT", "/api/settings", { teamTasksEnabled: false });
    await empty();
  } finally {
    await studio.close();
  }
});

test("猩球提问只在需要本人答复时计入待办，等待发起人时保留工单状态", async () => {
  const studio = await launchStudio();
  try {
    const { page, app, api } = studio;
    const ticket: PlaneBotAttention = { id: "ticket", botTaskId: "bot", botSessionId: null, taskId: null, rootTaskId: "root", manualIntake: true,
      state: "awaiting-user", awaitingRequester: true, botName: "需求助手", botAvatar: "mascot:A1", item: { number: "#28", title: "确认范围" } };
    let job = ticket;
    await app.context().route("**/api/team-board/bot-attention", route => route.fulfill({ json: [job] }));
    await api("PUT", "/api/settings", { teamTasksEnabled: true });
    const badge = () => app.evaluate(() => (globalThis as { __amoTaskbarBadge?: { count: number } }).__amoTaskbarBadge?.count);
    const openFocus = async () => {
      await page.getByRole("button", { name: "更多工具", exact: true }).click();
      const opened = app.waitForEvent("window");
      await page.getByRole("button", { name: /^Focus/ }).click();
      return opened;
    };
    let focus = await openFocus();
    const check = async (title: string, avatar: string, word: string, detail: string) => {
      const row = focus.getByTestId("focus-plane-bot");
      await expect(row).toHaveCount(1);
      await expect(row.locator(".focus-title")).toHaveText(title);
      await expect(row.getByTestId("focus-status-word")).toHaveText(word);
      await expect(row.locator(".focus-sub")).toHaveText(detail);
      const image = row.locator(".bot-avatar img");
      await expect(image).toHaveAttribute("src", new RegExp(`/${avatar}-[^/]+[.]svg$`));
      await expect.poll(() => image.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      const mine = !job.awaitingRequester;
      await expect(focus.getByTestId("focus-needs")).toHaveText(mine ? "需要你 1" : "没有待处理");
      await expect.poll(badge).toBe(mine ? 1 : 0);
      await expect(focus.getByTestId("focus-panel")).toHaveClass(mine ? /alerting/ : /^(?!.*alerting)/);
    };
    await check("需求助手 · #28", "A1", "等发起人回复", "已发猩球，等发起人回复 · 确认范围");
    await screenshot(app, "studio", "focus-awaiting-requester", focus, "focus");
    await focus.getByTestId("focus-plane-bot").getByRole("button").click();
    await expect(focus.getByTestId("focus-panel")).not.toHaveClass(/alerting/);
    job = { ...ticket, awaitingRequester: false, botName: "验收助手", botAvatar: "mascot:B1", item: { number: "#73", title: "授权检查" } };
    await api("POST", "/api/workspaces", { path: studio.workspace("Local") });
    await check("验收助手 · #73", "B1", "待答复", "需要你答复或授权 · 授权检查");
    await focus.getByTestId("focus-needs").click();
    await expect(focus.getByTestId("focus-panel")).not.toHaveClass(/alerting/);
    job = { ...job, awaitingRequester: true };
    await api("POST", "/api/workspaces", { path: studio.workspace("Posted") });
    await check("验收助手 · #73", "B1", "等发起人回复", "已发猩球，等发起人回复 · 授权检查");
    const closed = focus.waitForEvent("close");
    await page.getByRole("button", { name: "更多工具", exact: true }).click();
    await page.getByRole("button", { name: /^Focus/ }).click();
    await closed;
    focus = await openFocus();
    await check("验收助手 · #73", "B1", "等发起人回复", "已发猩球，等发起人回复 · 授权检查");
    job = { ...job, state: "executing", awaitingRequester: false };
    await api("POST", "/api/workspaces", { path: studio.workspace("Answered") });
    await expect(focus.getByTestId("focus-plane-bot")).toContainText("进行中");
    await expect(focus.getByTestId("focus-needs")).toHaveText("没有待处理");
    await expect.poll(badge).toBe(0);
  } finally {
    await studio.close();
  }
});

test("Focus shows a status beside each actionable bot ticket", async () => {
  const studio = await launchStudio();
  try {
    const { page, app, api } = studio;
    await api("PUT", "/api/settings", { teamTasksEnabled: true });
    const cases = [
      ["待验收", { state: "review", manualIntake: true }],
      ["待确认", { state: "awaiting-approval" }],
      ["待答复", { state: "awaiting-user" }],
      ["已暂停", { state: "paused", systemPauseReason: "等待恢复连接" }],
      ["待归档", { state: "sent", requesterReview: "confirmed" }],
      ["待重新分析", { state: "executing", manualIntake: true, rootTaskId: "root", baseDrift: { head: null, reason: "基准变化" } }],
      ["回写失败", { state: "failed", failureStage: "writeback" }],
      ["失败", { state: "failed" }],
    ] as const;
    const jobs = cases.map(([, job], i) => ({
      ...job, id: String(i), taskId: `task-${i}`, botTaskId: "bot", botSessionId: null, botName: "工程助手",
      item: { number: `#${14 + i}`, title: "倍率按钮" },
    }));
    await app.context().route("**/api/team-board/bot-attention", route => route.fulfill({ json: jobs }));
    await page.getByRole("button", { name: "更多工具", exact: true }).click();
    const opened = app.waitForEvent("window");
    await page.getByRole("button", { name: /^Focus/ }).click();
    const focus = await opened;
    const rows = focus.getByTestId("focus-plane-bot");
    await expect(rows).toHaveCount(cases.length);
    for (const [i, [word]] of cases.entries()) {
      await expect(rows.filter({ hasText: jobs[i]!.item.number }).getByTestId("focus-status-word")).toContainText(word);
    }
    await expect(rows.first()).toContainText("请到工程中验收");
    await screenshot(app, "studio", "focus-ticket-status", focus, "focus");
  } finally {
    await studio.close();
  }
});
