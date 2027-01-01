import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import { manualAssignment, type IntakeCenterView, type PlaneBotJob } from "@amo-studio/protocol";
import { capture, createBot, leadState, project, snapshot } from "../support/bot-lead-local.js";
import type { Studio } from "../support/studio.js";
import { launchStudio } from "../support/module-studio.js";
import { gorillaWorkOrders } from "../support/gorilla-work-orders.js";

test("an assignment receipt cannot authorize an unrelated draft over a newer pause in another window", async () => {
  const fixture = await gorillaWorkOrders();
  const studio = await launchStudio({ env: fixture.env });
  try {
    const { page } = studio;
    const ws = await project(studio, "ManualIntake");
    const owner = await createBot(studio, ws, "手动接单员");
    const second = await createBot(studio, ws, "新规则负责人");
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
    await studio.api("POST", "/api/team-board/gorilla/connect", { key: fixture.token });
    const path = "/api/team-board/intake-center";
    const read = () => studio.api<IntakeCenterView>("GET", path);
    const initial = await read();
    const current = await studio.api<IntakeCenterView>("PUT", path, { revision: initial.revision, settings: { version: 2, enabled: true,
      scopes: [{ id: "manual", workspaceId: ws.id, conditions: { enabled: true, projectIds: ["pj_workorders"], requesters: [], keywords: [] } }],
      assignments: [manualAssignment("manual")] } });
    await page.getByRole("button", { name: "Bot 选项", exact: true }).click();
    await page.getByRole("menuitem", { name: "机器人团队总览" }).click();
    await page.getByRole("button", { name: "管理 Bots", exact: true }).click();
    const bots = page.getByTestId("studio-bots-settings");
    await bots.getByRole("group", { name: "Bot 列表" }).getByRole("button", { name: owner.name, exact: true }).click();
    await bots.getByRole("navigation", { name: "Bot 设置分区" }).getByRole("button", { name: "接收与接单", exact: true }).click();
    await bots.getByRole("button", { name: "配置自动接单" }).click();
    const team = page.getByRole("region", { name: "团队任务设置" });
    const pages = team.getByRole("navigation", { name: "团队任务功能" });
    const open = () => team.getByRole("button", { name: /配置 .*ManualIntake/ }).click();
    const drawer = page.getByRole("dialog", { name: /配置 .*ManualIntake/ });
    await open();
    await drawer.getByRole("button", { name: "添加分流" }).click();
    await expect(drawer.getByRole("alert")).toContainText("请填写分流规则");
    await drawer.getByRole("button", { name: "完成", exact: true }).click();
    await pages.getByRole("button", { name: /待分配工单/ }).click();
    const pending = team.getByRole("combobox", { name: /为 DEMO-19 选择主控/ });
    await expect(pending).toBeVisible({ timeout: 12000 });
    await pending.selectOption(owner.id);
    const changed = { ...current.settings, enabled: false, assignments: [{ ...manualAssignment("manual"), fallback: "fixed", botId: second.id }] };
    // The other client saves between the job claim and the response snapshot.
    await page.route("**" + path + "/assign", async route => {
      const assigned = await route.fetch();
      expect(assigned.ok()).toBe(true);
      const other = await studio.api<IntakeCenterView>("PUT", path, { revision: current.revision, settings: changed });
      await route.fulfill({ response: assigned, json: other });
    });
    await team.getByRole("button", { name: "分配并开工" }).click();
    await expect(pending).toHaveCount(0);
    await expect(team.getByRole("button", { name: "自动接单已暂停" })).toBeVisible();
    await pages.getByRole("button", { name: "自动接单", exact: true }).click();
    await open();
    const write = page.waitForResponse(r => r.url().endsWith(path) && r.request().method() === "PUT");
    await drawer.locator(".intake-route-row").getByRole("button", { name: "删除", exact: true }).click();
    expect((await write).status()).toBe(409);
    expect((await read()).settings).toEqual(changed);
    await expect(drawer.getByRole("alert")).toContainText("已变化");
    expect(fixture.starts).toEqual(["todo"]);
  } finally { await studio.close(); await fixture.close(); }
});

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
    const second = await createBot(own, workspace, "回归核对员");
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
    await expect.poll(async () => (await job(fixture.itemId))?.rootTaskId).toBeTruthy();
    const firstLead = (await job(fixture.itemId))!.rootTaskId!;
    await expect.poll(async () => (await leadState(own, firstLead)).state).toMatchObject({ kind: "appointed", term: { botId: bot.id } });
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
    await expect(drawer.getByRole("alert")).toHaveText("请填写分流规则 1 的标题关键词");
    await drawer.getByRole("textbox", { name: "标题包含 · 1" }).fill("UI，界面");
    await expect(drawer.getByRole("alert")).toHaveText("请为分流规则 1 选择主控");
    await drawer.getByRole("combobox", { name: "规则 1 的主控" }).selectOption(bot.id);
    await expect(drawer.getByText("已自动保存", { exact: true })).toBeVisible();
    const rows = drawer.locator(".intake-route-row");
    const firstRule = { keywords: ["UI", "界面"], botId: bot.id };
    const nextRule = { keywords: ["性能", "卡顿"], botId: second.id };
    const checkRoutes = async (routes: typeof firstRule[]) => {
      await expect.poll(async () => (await saved()).assignments[0]?.routes).toEqual(routes);
      await expect(rows).toHaveCount(routes.length);
      for (const [i, route] of routes.entries()) {
        const row = rows.nth(i), name = route.botId === bot.id ? bot.name : second.name;
        await expect(row.getByRole("textbox")).toHaveValue(route.keywords.join("，"));
        const option = row.getByRole("combobox");
        await expect(option).toHaveValue(route.botId);
        await expect(option.locator("button .gorilla-bot-name")).toHaveText(name);
        await expect(option.locator("button .bot-avatar")).toHaveAttribute("title", `打开${name}的机器人工位`);
        await expect(option.locator("button .bot-avatar-face")).toHaveCount(1);
      }
    };
    await checkRoutes([firstRule]);
    await rows.first().scrollIntoViewIfNeeded();
    await capture(own, info, "studio-intake-dispatch");
    await drawer.getByRole("button", { name: "完成", exact: true }).click();

    await expect.poll(async () => (await saved()).assignments).toMatchObject([
      { fallback: "smart", botId: "", routes: [{ keywords: ["UI", "界面"], botId: bot.id }], dispatcherBotId: bot.id, candidateBotIds: [bot.id] },
    ]);
    expect((await saved()).enabled).toBe(false);
    expect((await saved()).scopes[0]?.conditions.startBranch).toBe("release/demo");

    const reopen = () => team.getByRole("button", { name: /配置 .*AutoIntakeProject/ }).click();
    await reopen();
    await checkRoutes([firstRule]);
    await drawer.getByRole("button", { name: "添加分流" }).click();
    await rows.nth(1).getByRole("combobox").selectOption(second.id);
    await expect(drawer.getByRole("alert")).toHaveText("请填写分流规则 2 的标题关键词");
    expect((await saved()).assignments[0]?.routes).toEqual([firstRule]);
    await rows.nth(1).getByRole("textbox").fill("性能，卡顿");
    await checkRoutes([firstRule, nextRule]);
    await rows.nth(1).scrollIntoViewIfNeeded();
    await capture(own, info, "studio-intake-two-rules");
    await rows.first().getByRole("button", { name: "删除", exact: true }).click();
    await checkRoutes([nextRule]);
    await drawer.getByRole("button", { name: "完成", exact: true }).click();
    await replies.click();
    await rules.click();
    await reopen();
    await checkRoutes([nextRule]);
    await rows.first().scrollIntoViewIfNeeded();
    await capture(own, info, "studio-intake-reopened");

    // Hold the acknowledgement of an earlier selection while the user undoes it and starts a new rule.
    const url = "**/api/team-board/intake-center";
    let release!: () => void, firstWritten = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route(url, async route => {
      if (route.request().method() !== "PUT" || firstWritten) return route.continue();
      const response = await route.fetch();
      firstWritten = true;
      await gate;
      await route.fulfill({ response });
    });
    try {
      await rows.first().getByRole("combobox").selectOption(bot.id);
      await expect.poll(() => firstWritten).toBe(true);
      expect((await saved()).assignments[0]?.routes).toEqual([{ ...nextRule, botId: bot.id }]);
      await rows.first().getByRole("combobox").selectOption(second.id);
      await drawer.getByRole("button", { name: "添加分流" }).click();
      await expect(drawer.getByRole("alert")).toHaveText("请填写分流规则 2 的标题关键词");
    } finally { release(); }
    await expect.poll(async () => (await saved()).assignments[0]?.routes).toEqual([nextRule]);
    await expect(rows).toHaveCount(2);
    await expect(rows.first().getByRole("combobox")).toHaveValue(second.id);
    await expect(drawer.getByRole("alert")).toHaveText("请填写分流规则 2 的标题关键词");
    await drawer.getByRole("button", { name: "完成", exact: true }).click();
    await expect(team.getByRole("button", { name: "自动接单已暂停" })).toBeDisabled();
    await reopen();
    await rows.nth(1).getByRole("button", { name: "删除", exact: true }).click();
    await checkRoutes([nextRule]);
    await page.unroute(url);
    await drawer.getByRole("button", { name: "完成", exact: true }).click();

    // Let a previously excluded board item qualify. The persisted rule must appoint the other lead exactly once.
    fixture.workItems[1]!.title = "发布性能问题，排查卡顿";
    await team.getByRole("button", { name: "自动接单已暂停" }).click();
    await expect.poll(async () => (await job("cd_workordertwo"))?.rootTaskId, { timeout: 30_000 }).toBeTruthy();
    const secondJob = (await job("cd_workordertwo"))!;
    expect(secondJob).toMatchObject({ botId: second.id, workspaceId: workspace.id, startBranch: "release/demo", baseCommit: base });
    expect(secondJob.rootTaskId).not.toBe(firstLead);
    const secondState = async () => (await leadState(own, secondJob.rootTaskId!)).state;
    await expect.poll(secondState).toMatchObject({ kind: "appointed", term: { botId: second.id, sessionId: expect.any(String) } });
    const firstState = (await leadState(own, firstLead)).state;
    expect(firstState).toMatchObject({ kind: "appointed", term: { botId: bot.id } });
    const lead = await secondState();
    if (lead?.kind !== "appointed" || !lead.term.sessionId) throw new Error("工单主控尚未启动");
    const owner = (await snapshot(own)).sessions.find(session => session.id === lead.term.sessionId);
    expect(owner).toMatchObject({ taskId: secondJob.rootTaskId, options: { permission: "read-only" } });
    expect(fixture.starts).toEqual(["todo", "todo"]);
    expect(git("rev-parse", "HEAD")).toBe(original);
    await capture(own, info, "studio-intake-second-lead");
    // A partly entered route must never prevent a pause or take effect when pausing.
    await reopen();
    await drawer.getByRole("button", { name: "添加分流" }).click();
    await drawer.getByRole("button", { name: "完成", exact: true }).click();
    await team.getByRole("button", { name: "自动接单中" }).click();
    await expect.poll(async () => (await saved()).enabled).toBe(false);
    expect((await saved()).assignments[0]?.routes).toEqual([nextRule]);
    await expect(team.getByRole("button", { name: "自动接单已暂停" })).toBeDisabled();
    await reopen();
    await expect(rows).toHaveCount(2);
    await rows.nth(1).getByRole("button", { name: "删除", exact: true }).click();
    await drawer.getByRole("button", { name: "完成", exact: true }).click();
    await expect(team.getByRole("button", { name: "自动接单已暂停" })).toBeEnabled();
    // A second click before the first acknowledgement is an undo. Check both requests and the final state.
    const states: (boolean | "conflict")[] = [];
    for (const delay of ["late", "lost", "offline", "incomplete"]) {
      let failedRead = false, offline = false;
      let unblock!: () => void;
      const pendingSave = new Promise<void>(resolve => { unblock = resolve; });
      states.length = 0;
      await page.route(url, async route => {
        if (route.request().method() !== "PUT") {
          if (offline && route.request().method() === "GET") {
            failedRead = true;
            return route.abort("failed");
          }
          return route.continue();
        }
        const response = await route.fetch();
        states.push(response.ok() ? (await response.json()).settings.enabled : "conflict");
        if (states.length === 1) {
          await pendingSave;
          offline = delay === "offline";
          if (delay !== "late") return route.abort("failed");
        }
        await route.fulfill({ response });
      });
      try {
        await team.getByRole("button", { name: "自动接单已暂停" }).click();
        await expect.poll(() => states).toEqual([true]);
        if (delay !== "incomplete") await team.locator(".gc-status-btn").click();
        if (delay !== "late") {
          await reopen();
          await drawer.getByRole("button", { name: "添加分流" }).click();
          await drawer.getByRole("button", { name: "完成", exact: true }).click();
          if (delay === "incomplete") {
            const pause = team.getByRole("button", { name: "开启待确认，点击暂停" });
            await expect(pause).toBeEnabled({ timeout: 2000 });
            await capture(own, info, "studio-intake-pause-before-confirm");
            await pause.click();
            await expect(team.getByRole("button", { name: "暂停待确认" })).toBeVisible();
          }
        }
      } finally { unblock(); }
      if (delay === "offline") {
        await expect.poll(() => failedRead).toBe(true);
        offline = false;
      }
      await expect.poll(() => states, { timeout: 12_000 }).toEqual([true, false]);
      expect(failedRead).toBe(delay === "offline");
      await expect.poll(async () => (await saved()).enabled).toBe(false);
      await expect(team.getByRole("button", { name: "自动接单已暂停" })).toBeVisible();
      if (delay === "incomplete") await capture(own, info, "studio-intake-pause-confirmed");
      await page.unroute(url);
      if (delay !== "late") {
        await reopen();
        await expect(rows).toHaveCount(2);
        await expect(drawer.getByRole("alert")).toHaveText("请填写分流规则 2 的标题关键词");
        await rows.nth(1).getByRole("button", { name: "删除", exact: true }).click();
        await checkRoutes([nextRule]);
        await drawer.getByRole("button", { name: "完成", exact: true }).click();
      }
    }
    expect(fixture.starts).toHaveLength(2);

    // A background read from before the change must not acknowledge a later lost write.
    // Hold that read while the bot selection is changed twice, then reconnect.
    await reopen();
    let releaseRead!: () => void, staleRead = false, dropped = false;
    const waitForRead = new Promise<void>(resolve => { releaseRead = resolve; });
    const assigned: string[] = [];
    await page.route(url, async route => {
      if (route.request().method() === "PUT") {
        const response = await route.fetch();
        assigned.push(response.ok() ? (await response.json()).settings.assignments[0].routes[0].botId : "conflict");
        if (assigned.length === 1) return route.abort("failed");
        return route.fulfill({ response });
      }
      if (!staleRead) {
        const response = await route.fetch();
        staleRead = true;
        await waitForRead;
        return route.fulfill({ response });
      }
      if (!dropped && assigned.length === 1) {
        dropped = true;
        return route.abort("failed");
      }
      return route.continue();
    });
    try {
      await expect.poll(() => staleRead, { timeout: 8000 }).toBe(true);
      await rows.first().getByRole("combobox").selectOption(bot.id);
      await expect.poll(() => dropped).toBe(true);
      await rows.first().getByRole("combobox").selectOption(second.id);
      await expect(team.locator(".gc-status-btn")).toHaveText("自动接单已暂停");
    } finally { releaseRead(); }
    await expect.poll(() => assigned, { timeout: 12000 }).toEqual([bot.id, second.id]);
    await checkRoutes([nextRule]);
    await expect(drawer.getByText("已自动保存", { exact: true })).toBeVisible();
    await page.unroute(url);

    // B → C → B while the first B is still awaiting its response needs just that first write.
    let acknowledge!: () => void;
    const block = new Promise<void>(resolve => { acknowledge = resolve; });
    const writes: string[] = [];
    await page.route(url, async route => {
      if (route.request().method() !== "PUT") return route.continue();
      const response = await route.fetch();
      writes.push(response.ok() ? (await response.json()).settings.assignments[0].routes[0].botId : "conflict");
      await block;
      return route.fulfill({ response });
    });
    try {
      const select = rows.first().getByRole("combobox");
      await select.selectOption(bot.id);
      await expect.poll(() => writes.length).toBe(1);
      await select.selectOption(second.id);
      await select.selectOption(bot.id);
    } finally { acknowledge(); }
    await expect(drawer.getByText("已自动保存", { exact: true })).toBeVisible();
    expect(writes).toEqual([bot.id]);
    await checkRoutes([{ ...nextRule, botId: bot.id }]);
    await page.unroute(url);
    await drawer.getByRole("button", { name: "完成", exact: true }).click();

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
