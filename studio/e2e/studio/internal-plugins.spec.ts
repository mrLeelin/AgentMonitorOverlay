import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Locator } from "@playwright/test";
import { startHost, StaticCredentialReader, Store } from "@amo-studio/host";
import { removeTempDir } from "@amo-studio/testkit";
import type { StudioSettings } from "@amo-studio/protocol";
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
  const group = dialog.getByRole("button", { name: "模型与会话", exact: true });
  if (await group.getAttribute("aria-expanded") === "false") await group.click();
  const card = dialog.getByTestId("internal-plugin-usage");
  await expect(card).toContainText("版本 1.0.0 · 接口版本 1");
  await expect(card).toContainText("读取统计所需的用量和渠道信息");
  return { dialog, card, state: card.getByTestId("internal-plugin-state"), tab: dialog.getByRole("tab", { name: "用量统计" }) };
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

test("本机安装、停用和卸载跨重启保留选择和用量", async () => {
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
    await card.getByRole("button", { name: "打开用量统计" }).click();
    await totals(dialog, ["70", "30", "12", "112", "100%", "1"]);
    await selectSettingsPage(dialog, "内部插件");
    await expect(state).toHaveText("运行中");
    await card.getByRole("button", { name: "停用" }).click();
    await expect(state).toHaveText("已停用");
    await expect(tab).toHaveCount(0);
    await expect(studio.api("GET", "/api/stats/tokens")).rejects.toThrow(/停用/);
    await card.getByRole("button", { name: "卸载" }).click();
    await studio.page.getByRole("button", { name: "确认卸载" }).click();
    await expect(state).toHaveText("未安装");
    await expect(tool).toBeDisabled();
    await screenshot(studio.app, "studio", "internal-plugins-uninstalled", studio.page);
    await studio.close({ keepData: true });
    studio = undefined;
    studio = await launchStudio({ root });
    const again = await manage(studio);
    await expect(again.state).toHaveText("未安装");
    await expect(again.tab).toHaveCount(0);
    await again.card.getByRole("button", { name: "安装", exact: true }).click();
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
