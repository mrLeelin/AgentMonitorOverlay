import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Locator } from "@playwright/test";
import { startHost, StaticCredentialReader, Store } from "@amo-studio/host";
import { removeTempDir } from "@amo-studio/testkit";
import type { DeviceState, StudioBot, StudioSettings } from "@amo-studio/protocol";
import { launchStudio, screenshot, studioRoot, type Studio } from "../support/studio.js";
import { selectSettingsPage } from "../support/settings.js";

function seed(store: Store, root: string) {
  const path = join(root, "project");
  mkdirSync(path);
  const workspace = store.addWorkspace({ name: "用量验收", path });
  const task = store.createTask({ title: "统计验收", workspaceId: workspace.id });
  const session = store.createSession({ taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex",
    profileId: "codex-mock", workspaceId: workspace.id, title: "隔离记录", status: "idle", writer: "workbench", runtimeRef: null });
  const startedAt = new Date(Date.now() - 120000).toISOString();
  const turn = (id: string, input: number, cachedInput: number, output: number) => store.appendItem({
    type: "turn", sessionId: session.id, id, turnId: id, startedAt, createdAt: startedAt, endedAt: startedAt,
    state: "completed", usage: { input, cachedInput, output, reasoning: 0 },
  });
  turn("one", 100, 30, 12);
  return turn;
}

async function manage(studio: Studio) {
  const dialog = studio.page.getByRole("dialog", { name: "设置", exact: true });
  await studio.page.getByRole("button", { name: "设置", exact: true }).click();
  await selectSettingsPage(dialog, "内部插件");
  await expect(dialog.getByRole("group", { name: "插件来源" })).toHaveCount(1);
  await expect(dialog.getByTestId("external-file")).toHaveCount(0);
  const group = dialog.getByRole("button", { name: "模型与会话", exact: true });
  if (await group.getAttribute("aria-expanded") === "false") await group.click();
  const card = dialog.getByTestId("internal-plugin-usage");
  await expect(card).toContainText("版本 1.1.0 · 接口版本 1");
  await expect(card).toContainText("读取统计所需的用量和渠道信息");
  return { dialog, card, state: card.getByTestId("internal-plugin-state"), tab: dialog.getByRole("tab", { name: "数据统计" }) };
}

async function totals(dialog: Locator, values: string[]) {
  const detail = dialog.getByTestId("stats-detail");
  await expect(detail.locator("tr.stats-total td")).toHaveText(["合计", ...values]);
  await expect(detail.locator("tbody tr:not(.stats-total)")).toHaveCount(1);
  await expect(detail.locator("tbody tr").first().locator("td:not(:first-child)")).toHaveText(values);
  await expect(dialog.getByTestId("stats-model")).toHaveCount(1);
  await expect(dialog.getByTestId("stats-model").locator(".stats-sw")).toHaveAttribute("style", /--stat-s1/);
  await expect(dialog.getByTestId("stats-model").locator(".stats-chip-v")).toHaveText(values[3]!);
  await expect(dialog.getByTestId("stats-counted")).toContainText(values[5]! + " 轮");
}

test("内部插件只提供启停，外部插件单独安装", async () => {
  const studio = await launchStudio({});
  try {
    const { page, app } = studio;
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await dialog.locator(".settings-sidebar-foot").getByRole("button", { name: "插件管理" }).click();
    const list = dialog.getByTestId("internal-plugins-page");
    const office = list.getByTestId("internal-plugin-robot-office");
    const file = dialog.getByTestId("external-file");
    const state = office.getByTestId("internal-plugin-state");
    const forbidden = list.getByRole("button", { name: /^(安装|卸载)$/ });
    const counts = list.locator(".settings-kpi-value");
    const bundled = (await studio.api<StudioSettings>("GET", "/api/settings")).internalPlugins!;
    const manifest = bundled.find(plugin => plugin.id === "robot-office")!;
    const ready = bundled.filter(plugin => plugin.enabled).length;
    const expectedCounts = (running: number) => [bundled.length, running, ready, bundled.length - ready - running].map(String);
    await expect(state).toHaveText("已停用");
    await expect(file).toHaveCount(0);
    await expect(forbidden).toHaveCount(0);
    await expect(counts).toHaveText(expectedCounts(0));
    await screenshot(app, "studio", "plugins-all-after", page);
    await dialog.getByRole("button", { name: "内部插件", exact: true }).click();
    await expect(file).toHaveCount(0);
    await list.getByRole("searchbox").fill("robot-office");
    await expect(office.getByRole("button", { name: "启用" })).toBeEnabled();
    await screenshot(app, "studio", "plugins-office-after", page);
    await office.getByRole("button", { name: /详情/ }).click();
    const drawer = list.getByTestId("internal-plugin-drawer");
    const checkOffice = async (label: string, action: string) => {
      await expect(state).toHaveText(label);
      await expect(drawer.locator(".settings-pill")).toHaveText(label);
      await expect(office.locator(".ip-card-group")).toHaveText("本机工具");
      await expect(office.locator(".internal-plugin-permissions")).toHaveAttribute("title", "office.layout");
      for (const area of [office, drawer]) {
        await expect(area.locator("h3")).toHaveText("3D 机器人办公室");
        await expect(area.locator(".ip-card-identity svg path")).toHaveAttribute("d", /^M3 21h18M5 21V4/);
        await expect(area.locator(".ip-card-meta .settings-kbd")).toHaveText("版本 1.0.0 · 接口版本 1");
        await expect(area).toContainText(manifest.description);
        await expect(area).toContainText(/根据机器人与(团队|群组)的临时编号分配主工位/);
        await expect(area.getByRole("button", { name: action, exact: true })).toBeEnabled();
      }
      await expect(forbidden).toHaveCount(0);
    };
    await checkOffice("已停用", "启用");
    await screenshot(app, "studio", "plugins-drawer-after", page);
    await drawer.getByRole("button", { name: "启用" }).click();
    await checkOffice("运行中", "停用");
    await expect(counts).toHaveText(expectedCounts(1));
    await screenshot(app, "studio", "plugins-office-running", page);
    await drawer.getByRole("button", { name: "关闭插件详情" }).click();
    await office.getByRole("button", { name: "停用" }).click();
    await expect(state).toHaveText("已停用");
    await expect(counts).toHaveText(expectedCounts(0));
    await office.getByRole("button", { name: /详情/ }).click();
    await checkOffice("已停用", "启用");
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
    await dialog.getByRole("button", { name: "外部插件", exact: true }).click();
    await expect(list).toHaveCount(0);
    await expect(file).toBeInViewport();
    await screenshot(app, "studio", "plugins-external-after", page);
  } finally { await studio.close(); }
});

test("内部插件停用跨重启保留选择和用量，重新启用后恢复入口", async () => {
  test.setTimeout(120000);
  const root = mkdtempSync(join(tmpdir(), "amo-internal-plugin-"));
  const store = new Store(join(root, "data", "studio.db"));
  try { seed(store, root); } finally { store.close(); }
  let studio: Studio | undefined;
  try {
    studio = await launchStudio({ root });
    const { dialog, card, state, tab } = await manage(studio);
    await expect(state).toHaveText("已启用");
    await expect(tab).toHaveCount(1);
    const tool = card.getByRole("switch", { name: "本会话用量工具" });
    const refresh = card.getByRole("switch", { name: "统计页自动刷新" });
    await expect(tool).not.toBeChecked();
    await expect(refresh).not.toBeChecked();
    // This controlled switch changes only after the Host confirms the permission.
    await tool.click();
    await expect(tool).toBeChecked();
    await screenshot(studio.app, "studio", "internal-plugins-enabled", studio.page);
    await card.getByRole("button", { name: "打开数据统计" }).click();
    await totals(dialog, ["70", "30", "12", "112", "100%", "1"]);
    await selectSettingsPage(dialog, "内部插件");
    await expect(state).toHaveText("运行中");
    await card.getByRole("button", { name: "停用" }).click();
    await expect(state).toHaveText("已停用");
    await expect(tab).toHaveCount(0);
    await expect(studio.api("GET", "/api/stats/tokens")).rejects.toThrow(/停用/);
    await expect(card.getByRole("button", { name: /^(安装|卸载)$/ })).toHaveCount(0);
    await expect(tool).toBeChecked();
    await screenshot(studio.app, "studio", "internal-plugins-disabled", studio.page);
    await studio.close({ keepData: true });
    studio = undefined;
    studio = await launchStudio({ root });
    const again = await manage(studio);
    await expect(again.state).toHaveText("已停用");
    await expect(again.tab).toHaveCount(0);
    await expect(again.card.getByRole("switch", { name: "本会话用量工具" })).toBeChecked();
    await again.card.getByRole("button", { name: "启用" }).click();
    await expect(again.state).toHaveText("运行中");
    await expect(again.tab).toHaveCount(1);
    await again.tab.click();
    await totals(again.dialog, ["70", "30", "12", "112", "100%", "1"]);
    await studio.page.reload();
    const restored = await manage(studio);
    await expect(restored.state).toHaveText("运行中");
    await expect(restored.card.getByRole("switch", { name: "本会话用量工具" })).toBeChecked();
    const settings = await studio.api<StudioSettings>("GET", "/api/settings");
    expect(settings.internalPlugins?.find(p => p.id === "usage")).toMatchObject({ enabled: true, preferences: { autoRefresh: false, sessionTool: true } });
  } finally {
    if (studio) await studio.close();
    else removeTempDir(root);
  }
});

test("停用桌面助手前可取消并保留草稿，关闭远程控制后需手动重新监听", async () => {
  const studio = await launchStudio();
  const { page, app, api } = studio;
  try {
    const bot = await api<StudioBot>("POST", "/api/bots", { name: "助手测试", purpose: "检查", profileId: "codex-mock", enabled: true, workspaceId: null, memory: "" });
    await expect(page.locator("html")).toHaveAttribute("data-desktop-assistant", "");
    const open = () => page.evaluate(id => (window as unknown as { amo: { openBotDesktop(id: string): Promise<void> } }).amo.openBotDesktop(id), bot.id);
    const assistants = () => app.windows().filter(w => w.url().includes("#bot-desktop?"));
    await open();
    await expect.poll(() => assistants().length).toBe(1);
    const field = assistants()[0]!.getByLabel("向桌面助手提问");
    await field.fill("保留草稿");
    const { dialog } = await manage(studio);
    const desktop = dialog.getByTestId("internal-plugin-desktop");
    const remote = dialog.getByTestId("internal-plugin-remote");
    await remote.evaluate(el => el.scrollIntoView({ block: "start" }));
    await screenshot(app, "studio", "internal-remote-desktop", page);
    const disable = desktop.getByRole("button", { name: "停用" });
    await disable.click();
    const confirm = page.getByTestId("internal-plugin-disable-confirm");
    await expect(confirm).toContainText("暂存的草稿");
    await confirm.getByRole("button", { name: "取消" }).click();
    await expect(field).toHaveValue("保留草稿");
    await disable.click();
    await confirm.getByTestId("confirm-action").click();
    await expect(desktop.getByTestId("internal-plugin-state")).toHaveText("已停用");
    await expect.poll(() => assistants().length).toBe(0);
    await expect(open()).rejects.toThrow(/桌面助手/);
    await expect(api("POST", "/api/desktop-assistant/plan", { action: "open", capture: false })).rejects.toThrow(/停用/);
    await desktop.getByRole("button", { name: "启用" }).click();
    await expect(desktop.getByTestId("internal-plugin-state")).toHaveText("运行中");
    await expect(page.locator("html")).toHaveAttribute("data-desktop-assistant", "");
    await open();
    await expect.poll(() => assistants().length).toBe(1);
    const state = () => api<DeviceState>("GET", "/api/devices");
    const connect = () => api("POST", "/api/devices", { op: "enable", address: "127.0.0.1" });
    await connect();
    expect((await state()).address).toMatch(/^127\.0\.0\.1:/);
    await remote.getByRole("button", { name: "停用" }).click();
    await expect(remote.getByTestId("internal-plugin-state")).toHaveText("已停用");
    expect((await state()).address).toBeUndefined();
    await expect(connect()).rejects.toThrow(/停用/);
    await selectSettingsPage(dialog, "设备连接");
    await expect(dialog.getByTestId("devices-unavailable")).toContainText("远程控制插件不可用");
    await screenshot(app, "studio", "internal-remote-paused", page);
    await selectSettingsPage(dialog, "内部插件");
    await remote.getByRole("button", { name: "启用" }).click();
    await expect(remote.getByTestId("internal-plugin-state")).toHaveText("运行中");
    expect((await state()).address).toBeUndefined();
    expect(assistants()).toHaveLength(1);
  } finally { await studio.close(); }
});

test("自动化和记忆分别启停，数据统计可按机器人、项目和模型分析交付", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-internal-analysis-"));
  const host = await startHost({
    dataDir: join(root, "data"), uiDir: join(studioRoot, "packages/ui/dist"), port: 0,
    profiles: [{ id: "codex-mock", label: "验收渠道", runtime: "codex", model: null, provider: null }],
    credentials: new StaticCredentialReader({}), localClaudeHome: join(root, "claude"), claudeConfigFile: join(root, "claude.json"),
    claudeAccountsDir: join(root, "accounts"), codexEnv: { CODEX_HOME: join(root, "codex") },
  });
  let studio: Studio | undefined;
  try {
    const { store, bots, duty } = host.service;
    seed(store, root);
    const workspaceId = store.listWorkspaces().find(w => w.name === "用量验收")!.id;
    const bot = bots.save({ name: "项目检查员", profileId: "codex-mock", purpose: "检查交付", memory: "", workspaceId, enabled: true });
    const patrol = duty.create({ title: "检查待审阅任务", enabled: true, schedule: { every: 3600 }, action: { kind: "bot", botId: bot.id, prompt: "巡视" } })
      .items.find(i => i.title === "检查待审阅任务")!;
    store.setKv("bots.stats:" + bot.id, JSON.stringify([{ workspaceId, profileId: bot.profileId, model: "mock", accepted: 2, returned: 1, lastAt: new Date().toISOString() }]));
    studio = await launchStudio({ root, mockModel: false });
    const { dialog, tab } = await manage(studio);
    const automation = dialog.getByTestId("internal-plugin-automation");
    const memory = dialog.getByTestId("internal-plugin-memory");
    await expect(dialog.getByTestId("internal-plugin-state")).toHaveCount(host.service.internalPlugins.list().length);
    await automation.getByRole("button", { name: "停用" }).click();
    await expect(automation.getByTestId("internal-plugin-state")).toHaveText("已停用");
    expect(duty.nextRun(patrol)).toBeNull();
    expect(() => duty.runNow(patrol.id)).toThrow(/机器人自动化/);
    expect(host.service.internalPlugins.enabled("memory")).toBe(true);
    await memory.getByRole("button", { name: "停用" }).click();
    await expect(memory.getByTestId("internal-plugin-state")).toHaveText("已停用");
    await automation.getByRole("button", { name: "启用" }).click();
    await expect(automation.getByTestId("internal-plugin-state")).toHaveText("运行中");
    expect(duty.nextRun(patrol)).not.toBeNull();
    await selectSettingsPage(dialog, "专题记忆");
    await expect(dialog.getByText(/整理已暂停/)).toBeVisible();
    await screenshot(studio.app, "studio", "internal-memory-paused", studio.page);
    await tab.click();
    await dialog.getByRole("button", { name: "交付分析", exact: true }).click();
    const report = dialog.getByTestId("delivery-stats");
    await expect(report.locator("tbody tr")).toContainText("项目检查员");
    await expect(report.locator("tbody tr")).toContainText("66.7%");
    await screenshot(studio.app, "studio", "internal-delivery-analysis", studio.page);
    await report.getByRole("button", { name: "按项目" }).click();
    await expect(report.locator("tbody tr")).toContainText("用量验收");
    await report.getByRole("button", { name: "按模型" }).click();
    await expect(report.locator("tbody tr")).toContainText("思考等级未记录");
    await report.getByRole("button", { name: "主控", exact: true }).click();
    await expect(report.getByText(/还没有该角色/)).toBeVisible();
  } finally {
    try { await studio?.close({ keepData: true }); }
    finally { await host.shutdown(); removeTempDir(root); }
  }
});

test("用量事件按已选范围自动刷新，撤销授权后只手动刷新", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-internal-events-"));
  const host = await startHost({
    dataDir: join(root, "data"), uiDir: join(studioRoot, "packages/ui/dist"), port: 0,
    profiles: [{ id: "codex-mock", label: "验收渠道", runtime: "codex", model: null, provider: null }],
    credentials: new StaticCredentialReader({}), localClaudeHome: join(root, "claude"), claudeConfigFile: join(root, "claude.json"),
    claudeAccountsDir: join(root, "accounts"), codexEnv: { CODEX_HOME: join(root, "codex") },
  });
  let studio: Studio | undefined;
  try {
    const turn = seed(host.service.store, root);
    studio = await launchStudio({ root, mockModel: false });
    const { dialog, card, tab } = await manage(studio);
    const toggle = card.getByRole("switch", { name: "统计页自动刷新" });
    await toggle.click();
    await expect(toggle).toBeChecked();
    await tab.click();
    await totals(dialog, ["70", "30", "12", "112", "100%", "1"]);
    await dialog.getByRole("button", { name: "最近一小时" }).click();
    const from = dialog.getByLabel("开始时间", { exact: true });
    const to = dialog.getByLabel("结束时间", { exact: true });
    await expect(from).toBeEnabled();
    const interval = [await from.inputValue(), await to.inputValue()];
    host.service.publish({ type: "item.appended", item: turn("two", 240, 80, 48) });
    await totals(dialog, ["230", "110", "60", "400", "100%", "2"]);
    expect([await from.inputValue(), await to.inputValue()]).toEqual(interval);
    await expect(dialog.getByTestId("stats-model")).toContainText("验收渠道");
    await screenshot(studio.app, "studio", "internal-plugins-refresh", studio.page);
    await selectSettingsPage(dialog, "内部插件");
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await tab.click();
    await totals(dialog, ["230", "110", "60", "400", "100%", "2"]);
    const reads: string[] = [];
    studio.page.on("request", req => { if (req.url().includes("/api/stats/tokens")) reads.push(req.url()); });
    host.service.publish({ type: "item.appended", item: turn("three", 50, 20, 5) });
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(reads).toEqual([]);
    await dialog.getByRole("button", { name: "重新统计" }).click();
    await totals(dialog, ["260", "130", "65", "455", "100%", "3"]);
    await studio.api("PUT", "/api/internal-plugins/usage", { action: "disable" });
    await expect(tab).toHaveCount(0);
    await expect(dialog.getByTestId("stats-detail")).toHaveCount(0);
  } finally {
    try { await studio?.close({ keepData: true }); }
    finally { await host.shutdown(); removeTempDir(root); }
  }
});
