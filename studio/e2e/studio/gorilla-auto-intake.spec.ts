import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import type { IntakeCenterView, PlaneBotJob } from "@amo-studio/protocol";
import { capture, createBot, project } from "../support/bot-lead-local.js";
import type { Studio } from "../support/studio.js";
import { launchStudio } from "../support/module-studio.js";
import { gorillaWorkOrders } from "../support/gorilla-work-orders.js";

test("Studio intake center auto-saves rules and retains them when paused", async ({}, info) => {
  test.setTimeout(120_000);
  const fixture = await gorillaWorkOrders([{ id: "cd_workordertwo", number: "DEMO-20", title: "修复侧栏搜索结果跳动" }]);
  let studio: Studio | undefined;
  try {
    studio = await launchStudio({ env: fixture.env });
    const own = studio, { page } = own;
    const workspace = await project(own, "AutoIntakeProject");
    execFileSync("git", ["branch", "release/demo"], { cwd: workspace.path, windowsHide: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace.path, windowsHide: true, encoding: "utf8" }).trim();
    const base = git("rev-parse", "release/demo");
    git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "Different HEAD");
    const original = git("rev-parse", "HEAD");
    expect(original).not.toBe(base);
    const bot = await createBot(own, workspace, "自动接单助手");
    await own.api("PUT", "/api/settings", { teamTasksEnabled: true });
    await own.api("POST", "/api/team-board/gorilla/connect", { key: fixture.token });

    await page.getByRole("button", { name: "Bot 选项", exact: true }).click();
    await page.getByRole("menuitem", { name: "机器人团队总览" }).click();
    await page.getByRole("button", { name: "管理 Bots", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置", exact: true }).getByTestId("studio-bots-settings");
    await settings.getByRole("group", { name: "Bot 列表" }).getByRole("button", { name: bot.name, exact: true }).click();
    const tabs = settings.getByRole("navigation", { name: "Bot 设置分区" });
    await tabs.getByRole("button", { name: "接收与接单", exact: true }).click();
    await settings.getByRole("button", { name: "配置自动接单" }).click();

    const platform = page.getByRole("navigation", { name: "猩球办公平台功能" });
    await expect(platform.getByRole("button")).toHaveCount(2);
    await expect(platform.getByRole("button", { name: /团队任务/ })).toHaveAttribute("aria-pressed", "true");
    const team = page.getByRole("region", { name: "团队任务设置" });
    const pages = team.getByRole("navigation", { name: "团队任务功能" });
    await expect(pages.getByRole("button", { name: "自动接单", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(team.getByRole("button", { name: "保存接单设置" })).toHaveCount(0);

    const saved = async () => (await own.api<IntakeCenterView>("GET", "/api/team-board/intake-center")).settings;
    expect((await saved()).enabled).toBe(false);
    const replies = pages.getByRole("button", { name: "读取评论" });
    const rules = pages.getByRole("button", { name: "自动接单", exact: true });
    await replies.click();
    await expect(team.getByLabel("检查间隔", { exact: true })).toHaveValue("25");
    await team.getByLabel("检查间隔", { exact: true }).fill("12");
    await team.getByLabel("合并回复等待时间", { exact: true }).fill("0");
    await team.getByLabel("提问和回复人", { exact: true }).selectOption("creator");
    await expect(team.getByRole("button", { name: "保存评论设置" })).toHaveCount(0);
    await expect.poll(() => own.api("GET", "/api/team-board/reply-settings")).toEqual({ recipient: "creator", pollSeconds: 12, mergeSeconds: 0 });
    await rules.click();
    await replies.click();
    await expect(team.getByLabel("检查间隔", { exact: true })).toHaveValue("12");
    await expect(team.getByLabel("合并回复等待时间", { exact: true })).toHaveValue("0");
    await expect(team.getByLabel("提问和回复人", { exact: true })).toHaveValue("creator");
    await team.getByLabel("提问和回复人", { exact: true }).selectOption({ label: "所有人" });
    await team.getByLabel("检查间隔", { exact: true }).fill("29");
    await expect.poll(() => own.api("GET", "/api/team-board/reply-settings")).toEqual({ recipient: "all", pollSeconds: 29, mergeSeconds: 0 });
    await capture(own, info, "studio-intake-replies-all");
    await team.getByRole("button", { name: "恢复默认值" }).click();
    await expect.poll(() => own.api("GET", "/api/team-board/reply-settings")).toEqual({ recipient: "reviewer", pollSeconds: 25, mergeSeconds: 60 });
    await capture(own, info, "studio-intake-replies");
    await rules.click();

    // 添加接单范围并自动打开 3 步配置抽屉
    await team.getByRole("button", { name: "添加接单范围" }).click();
    const drawer = page.getByRole("dialog", { name: /配置 .*AutoIntakeProject/ });
    await expect(drawer).toBeVisible();
    const push = drawer.getByRole("switch", { name: "推送到验收分支" });
    await expect(push).toBeDisabled();
    await drawer.getByRole("button", { name: "验证项目" }).click();
    await drawer.getByLabel("标题关键词").fill("发布，  说明");
    await drawer.getByRole("combobox", { name: "起始分支" }).selectOption("release/demo");
    await push.check();
    await expect(drawer.getByRole("radio", { name: "人工验收" })).toBeChecked();
    await expect(drawer.getByRole("combobox", { name: "验收分支" })).toHaveValue("release/demo");
    await expect(drawer.getByRole("combobox", { name: "本地项目" })).toBeDisabled();
    await drawer.getByRole("radio", { name: "自动核验" }).check();
    await expect.poll(async () => (await saved()).scopes[0]?.conditions.delivery).toEqual({ branch: "release/demo", mode: "auto" });
    await drawer.locator(".intake-delivery").evaluate(element => element.scrollIntoView({ block: "center" }));
    await page.emulateMedia({ reducedMotion: "reduce" });
    for (const theme of ["light", "dark"]) {
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      await capture(own, info, `studio-intake-delivery-${theme}`);
    }
    await page.setViewportSize({ width: 375, height: 900 });
    await expect.poll(() => drawer.evaluate(panel => panel.scrollWidth <= panel.clientWidth + 1)).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await push.uncheck();
    await expect.poll(async () => (await saved()).scopes[0]?.conditions.delivery).toBeUndefined();
    await drawer.getByRole("switch", { name: "允许工单说明指定分支" }).check();
    await expect(push).toBeDisabled();
    await drawer.getByRole("button", { name: "完成", exact: true }).click();
    await expect(drawer).toHaveCount(0);

    await expect.poll(async () => (await saved()).scopes).toMatchObject([
      { workspaceId: workspace.id, conditions: { enabled: true, projectIds: ["pj_workorders"], keywords: ["发布", "说明"], requesters: [], startBranch: "release/demo", allowCardBranch: true } },
    ]);

    // 顶部胶囊开启自动接单（即时自动保存）
    await team.getByRole("button", { name: "自动接单已暂停" }).click();
    await expect(team.getByRole("button", { name: "自动接单中" })).toBeVisible();
    await expect.poll(async () => (await saved()).enabled).toBe(true);
    await capture(own, info, "studio-intake-rules");

    // 切到「待分配工单」分配并开工
    await pages.getByRole("button", { name: /待分配工单/ }).click();
    const pending = team.getByRole("combobox", { name: /为 DEMO-19 选择主控/ });
    await expect(pending).toBeVisible({ timeout: 12000 });
    await expect(team.getByText(/DEMO-20/)).toHaveCount(0);
    expect(fixture.starts).toEqual([]);
    await pending.selectOption(bot.id);
    await capture(own, info, "studio-intake-inbox");
    await team.getByRole("button", { name: "分配并开工" }).click();

    const job = (itemId: string) => own.api<PlaneBotJob | null>("GET", `/api/team-board/gorilla/cards/${itemId}/bot`);
    await expect.poll(async () => (await job(fixture.itemId))?.botId, { timeout: 30_000 }).toBe(bot.id);
    const taken = (await job(fixture.itemId))!;
    expect(taken.workspaceId).toBe(workspace.id);
    expect(taken.startBranch).toBe("release/demo");
    await expect.poll(async () => (await job(fixture.itemId))?.baseCommit).toBe(base);
    expect(git("rev-parse", "HEAD")).toBe(original);
    expect(taken.manualIntake).toBe(true);
    expect(await job("cd_workordertwo")).toBeNull();
    await expect.poll(() => fixture.starts).toEqual(["todo"]);

    // 暂停自动接单并配置智能分配与关键词分流
    await team.getByRole("button", { name: "自动接单中" }).click();
    await expect.poll(async () => (await saved()).enabled).toBe(false);
    await pages.getByRole("button", { name: "自动接单", exact: true }).click();
    await team.getByRole("button", { name: /配置 .*AutoIntakeProject/ }).click();
    await expect(drawer).toBeVisible();
    await drawer.getByRole("group", { name: "默认分配方式" }).getByRole("button", { name: "智能分配" }).click();
    await drawer.getByRole("combobox", { name: "调度机器人" }).selectOption(bot.id);
    await drawer.locator(".gc-chip", { hasText: bot.name }).click();
    await drawer.getByRole("button", { name: "添加分流" }).click();
    await drawer.getByRole("textbox", { name: "标题包含 · 1" }).fill("UI，界面");
    await drawer.getByRole("combobox", { name: "规则 1 的主控" }).selectOption(bot.id);
    await capture(own, info, "studio-intake-dispatch");
    await drawer.getByRole("button", { name: "完成", exact: true }).click();

    await expect.poll(async () => (await saved()).assignments).toMatchObject([
      { fallback: "smart", botId: "", routes: [{ keywords: ["UI", "界面"], botId: bot.id }], dispatcherBotId: bot.id, candidateBotIds: [bot.id] },
    ]);
    expect((await saved()).enabled).toBe(false);
    expect((await saved()).scopes[0]?.conditions.startBranch).toBe("release/demo");

    // 375px 窄屏无横向溢出
    await page.setViewportSize({ width: 375, height: 900 });
    for (const label of [/待分配工单/, /^自动接单$/]) {
      await pages.getByRole("button", { name: label }).click();
      await expect.poll(() => team.evaluate((panel) => panel.scrollWidth <= panel.clientWidth + 1), { timeout: 5000 }).toBe(true);
    }
    await capture(own, info, "studio-intake-narrow");
  } finally {
    await studio?.close();
    await fixture.close();
  }
});
