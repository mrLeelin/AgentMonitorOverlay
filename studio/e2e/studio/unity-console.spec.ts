import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, type Locator, type WebSocketRoute } from "@playwright/test";
import { removeTempDir } from "@amo-studio/testkit";
import type { PlaneBotJob, PlaneUnityReview, Session, StudioBot, Task, TaskWorkflow, UnityConsole, UnityConsoleRun, UnityControl, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, windowState, type Studio } from "../support/studio.js";
import { selectSettingsPage, useWorkbenchSkin } from "../support/settings.js";

async function management({ page }: Studio) {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await selectSettingsPage(dialog, "内部插件");
  const card = dialog.getByTestId("internal-plugin-unity");
  await expect(card).toBeVisible();
  return { card, dialog };
}

async function layout(view: Locator) {
  expect(await view.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  expect(await view.locator(".settings-page-content").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
}

function consoleControls(studio: Studio) {
  const page = studio.page;
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  const card = dialog.getByTestId("internal-plugin-unity"), view = dialog.getByTestId("unity-console");
  const mode = (owner: "团队工单" | "个人任务", choice: "前台" | "后台") =>
    view.getByRole("group", { name: owner + "验收方式" }).getByRole("button", { name: choice + "验收", exact: true });
  const actions: UnityControl[] = [];
  page.on("request", request => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/unity/control")
      actions.push(request.postDataJSON() as UnityControl);
  });
  return {
    dialog, card, view, mode, actions,
    pause: dialog.getByRole("button", { name: "暂停接单" }),
    resume: dialog.getByRole("button", { name: "恢复接单" }),
    refresh: dialog.getByRole("button", { name: "刷新验收状态" }),
    status: page.getByTestId("unity-status-link"),
    state: () => studio.api<UnityConsole>("GET", "/api/unity/console"),
    async checkOffscreen() {
      expect(await windowState(studio.app)).toMatchObject({ onScreen: false, focused: false, anyFocused: false });
    },
  };
}

// Permit a separate UI build while the installed desktop is running. Only the sandbox Host sees this override.
async function launchRecoveryStudio(root?: string) {
  const studio = await launchStudio({ root });
  const devUiDir = process.env.AMO_E2E_UNITY_UI_DIR;
  if (!devUiDir) return studio;
  try {
    await studio.api("PUT", "/api/settings", { devUiDir });
    await studio.page.reload();
    await expect(studio.page.getByTestId("dev-ui-bar")).toContainText(devUiDir);
    return studio;
  } catch (error) {
    await studio.close();
    throw error;
  }
}

test("Unity ReFS 验收存储 · 跟随分配、关闭重开、掉盘和停用后恢复默认", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-e2e-unity-refs-"));
  const drive = { drive: "R", id: "a".repeat(64), serial: "1" };
  // Only the offscreen Host sees this assignment. No disk is created, mounted or written.
  const initial = await launchRecoveryStudio(root);
  try {
    await management(initial);
    const { card, view } = consoleControls(initial);
    await card.getByRole("button", { name: "打开验收管理" }).click();
    await view.getByRole("tab", { name: "工程与存储" }).click();
    const choice = view.getByTestId("unity-storage-choice");
    await expect(choice).toContainText("AMO 数据目录");
    await expect(choice.getByRole("combobox")).toHaveCount(0);
    await expect(choice.getByRole("switch")).toHaveCount(0);
    await screenshot(initial.app, "studio", "refs-provider-default", initial.page);
    await initial.api("PUT", "/api/internal-plugins/refs-drive", { action: "enable" });
  } finally { await initial.close({ keepData: true }); }
  const db = new DatabaseSync(join(root, "data", "studio.db"));
  try {
    db.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)").run("refs.storage.allocation",
      JSON.stringify({ revision: 1, acceptance: drive }), new Date().toISOString());
  } finally { db.close(); }
  const studio = await launchRecoveryStudio(root);
  const { page, app } = studio;
  const { view, card, dialog, state, actions } = consoleControls(studio);
  try {
    let online = true;
    await page.route("**/api/internal-plugins/refs-storage", async route => {
      expect(route.request().postDataJSON()).toEqual({ action: "inspect" });
      await route.fulfill({ json: { allocation: { revision: 1, acceptance: drive }, acceptanceEnabled: true,
        volumes: online ? [{ ...drive, freeBytes: 48.5 * 1024 ** 3 }] : [] } });
    });
    await management(studio);
    const open = async () => {
      await card.getByRole("button", { name: "打开验收管理" }).click();
      await view.getByRole("tab", { name: "工程与存储" }).click();
    };
    await open();
    const field = view.getByTestId("unity-storage-choice"), select = field.getByRole("combobox");
    await expect(select).toHaveValue(drive.id);
    await expect(field).toContainText("R: ReFS · 可用 48.5 GiB");
    await expect(field).toContainText("R:\\AMO\\UnityAcceptance");
    expect((await state()).settings.refs).toEqual(drive);
    expect(actions).toEqual([]);
    await layout(dialog);
    await screenshot(app, "studio", "refs-provider-selected", page);
    const auto = field.getByRole("switch", { name: "自动维护基准快照" });
    await expect(auto).not.toBeChecked();
    await auto.click();
    await expect(auto).toBeChecked();
    await expect(field).toContainText("等待首次符合条件的后台验收");
    await expect.poll(async () => (await state()).settings.autoBaseline).toBe(true);
    await screenshot(app, "studio", "refs-provider-automatic", page);
    await dialog.getByRole("button", { name: "返回插件管理", exact: false }).click();
    await open();
    await expect(select).toHaveValue(drive.id);
    await expect(field).toContainText("R: ReFS · 可用 48.5 GiB");
    await expect(auto).toBeChecked();
    const panel = field.getByTestId("unity-baseline-row");
    const saved = await state();
    const row = { key: "a".repeat(24), name: "示例工程", phase: "ready", canRebuild: true, message: "已校验，可用于重建验收工程和恢复缺失的 Library。",
      version: "6000.3.6f1", createdAt: new Date(2026, 11, 29, 10, 45).getTime(), commit: "1234abcd".repeat(5) };
    const inventory = "**/api/unity/storage?refresh=1";
    const mockPath = () => drive.drive + ":\\AMO\\UnityAcceptance\\" + row.key + "\\baseline-" + row.commit.slice(0, 8);
    await page.route(inventory, route => route.fulfill({ json: { root: "fixture", legacy: false, checkedAt: row.createdAt, entries: [
      { kind: "baseline", projectKey: row.key, projectName: row.name, path: mockPath(), directory: mockPath(),
        bytes: (row.phase === "ready" ? 4 : 2) * 1024 ** 3 },
    ] } }));
    const reloadStorage = view.getByRole("button", { name: "刷新占用" });
    const checkSize = async (size: string) => {
      const entry = view.locator(".uv-file").filter({ hasText: "自动基准快照" });
      await reloadStorage.click();
      await expect(entry.locator("code.uv-path")).toHaveAttribute("title", mockPath());
      await expect(view.getByText(row.name + " 本机目录", { exact: true })).toBeVisible();
      await expect(entry.locator(".uv-file-size")).toHaveText(size);
      await expect(view.getByRole("button", { name: "打开自动基准快照所在目录" })).toBeEnabled();
      await expect(view.getByText("自动基准快照", { exact: true })).toBeVisible();
      await expect(view).toContainText("合计 " + size);
      await expect(view).toContainText("共享存储块");
    };
    await page.route("**/api/unity/console", route => route.fulfill({ json: { ...saved, baselines: [row] } }));
    const refresh = dialog.getByRole("button", { name: "刷新验收状态" });
    await refresh.click();
    await expect(panel).toContainText("示例工程");
    await expect(panel).toContainText("已就绪");
    await expect(panel).toContainText("Unity 6000.3.6f1 · 1234abcd · 2026/12/29 10:45:00");
    await expect(panel).toContainText(row.message);
    await checkSize("4.0 GB");
    await layout(dialog);
    await screenshot(app, "studio", "refs-provider-baseline-ready", page);
    await page.route("**/api/unity/control", route => {
      if (route.request().postDataJSON().action !== "rebuild-baseline") return route.continue();
      Object.assign(row, { phase: "building", message: "正在核对验收工程并生成快照。" });
      return route.fulfill({ json: { ...saved, baselines: [row] } });
    });
    await panel.getByRole("button", { name: "重新生成" }).click();
    expect(actions.at(-1)).toEqual({ action: "rebuild-baseline", key: row.key, revision: 1, volume: drive.id });
    await expect(panel).toContainText("生成中");
    await expect(panel.getByRole("button", { name: "重新生成" })).toBeDisabled();
    await screenshot(app, "studio", "refs-provider-baseline-building", page);
    Object.assign(row, { name: "界面测试工程", phase: "failed", version: "6000.0.30f1", commit: "8765dcba".repeat(5),
      createdAt: new Date(2026, 11, 28, 9, 12).getTime(), message: "生成基准快照失败，请检查 Editor 占用、块克隆支持和磁盘空间。" });
    await refresh.click();
    await expect(panel).toContainText("界面测试工程");
    await expect(panel).toContainText("更新失败");
    await expect(panel).toContainText("上次登记 · Unity 6000.0.30f1 · 8765dcba · 2026/12/28 09:12:00");
    await expect(panel).toContainText(row.message);
    await expect(panel.getByRole("button", { name: "重新生成" })).toBeEnabled();
    await expect(panel).not.toContainText("1234abcd");
    await checkSize("2.0 GB");
    await screenshot(app, "studio", "refs-provider-baseline-failed", page);
    await view.getByText(/共享存储块时/).scrollIntoViewIfNeeded();
    await expect(view.locator("code.uv-path")).toBeInViewport({ ratio: 1 });
    await screenshot(app, "studio", "refs-provider-baseline-size", page);
    await page.unroute(inventory);
    await reloadStorage.click();
    await expect(view.getByText("自动基准快照", { exact: true })).toHaveCount(0);
    Object.assign(row, { phase: "invalid", canRebuild: false, message: "快照缺失、已损坏或版本与平台不匹配，已跳过。下一次合格验收后更新。" });
    await refresh.click();
    await expect(panel).toContainText("已失效");
    await expect(panel).toContainText(row.message);
    await expect(panel.getByRole("button", { name: "重新生成" })).toHaveCount(0);
    Object.assign(row, { phase: "waiting", message: "等待后台 Editor 正常退出，现有实例可继续使用。" });
    await refresh.click();
    await expect(panel).toContainText("等待生成");
    await expect(panel).toContainText(row.message);
    await expect(panel.getByRole("button", { name: "重新生成" })).toHaveCount(0);
    await page.unroute("**/api/unity/console");
    await page.unroute("**/api/unity/control");
    await auto.click();
    await expect(auto).not.toBeChecked();
    await expect(panel).toHaveCount(0);
    online = false;
    await field.getByRole("button", { name: "重新检测磁盘" }).click();
    await expect(field).toContainText("R: ReFS · 不可用");
    await expect(field).toContainText("原卷不可用");
    await screenshot(app, "studio", "refs-provider-offline", page);
    await expect(auto).toBeDisabled();
    await studio.api("PUT", "/api/internal-plugins/refs-drive", { action: "disable" });
    await refresh.click();
    await expect(field).toContainText("AMO 数据目录");
    await expect(auto).toHaveCount(0);
    expect((await state()).settings).toEqual({ team: "background", personal: "background", revision: 2 });
    expect(actions.at(-1)).toEqual({ action: "auto-baseline", volume: drive.id, enabled: false, revision: 1 });
    await studio.api("PUT", "/api/internal-plugins/refs-drive", { action: "enable" });
    await refresh.click();
    await expect(field).toContainText("原卷不可用");
    expect((await state()).settings.refs).toEqual(drive);
    await layout(dialog);
    expect((await state()).pid).toBeUndefined();
  } finally { await studio.close(); }
});

test("Unity 验收状态恢复 · 真实测试窗口重开、停用、卸载重装保留两类偏好与人工暂停", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-e2e-unity-recovery-"));
  let studio: Studio | undefined;
  try {
    studio = await launchRecoveryStudio(root);
    const before = consoleControls(studio);
    await before.checkOffscreen();
    await management(studio);
    await before.card.getByRole("button", { name: "打开验收管理" }).click();
    const initial = await before.state();
    expect(initial.settings).toEqual({ team: "background", personal: "background", revision: 0 });
    expect(initial.pid).toBeUndefined();
    for (const [source, mode] of [["团队工单", "前台"], ["个人任务", "前台"], ["个人任务", "后台"]] as const) {
      const button = before.mode(source, mode);
      await button.click();
      await expect(button).toHaveAttribute("aria-pressed", "true");
      await button.click();
    }
    await before.pause.click();
    await expect(before.resume).toBeVisible();
    await expect(before.status).toContainText("已暂停");
    const saved = { state: "paused", paused: true, settings: { team: "foreground", personal: "background", revision: 3 } };
    expect(await before.state()).toMatchObject(saved);
    expect(before.actions).toEqual([
      { action: "configure", source: "team", mode: "foreground", revision: 0 },
      { action: "configure", source: "personal", mode: "foreground", revision: 1 },
      { action: "configure", source: "personal", mode: "background", revision: 2 }, { action: "pause" },
    ]);
    const original = studio.app.process();
    await studio.close({ keepData: true });
    studio = undefined;
    expect(original.exitCode !== null || original.signalCode !== null).toBe(true);

    studio = await launchRecoveryStudio(root);
    const restarted = consoleControls(studio);
    await restarted.checkOffscreen();
    await expect(restarted.status).toContainText("已暂停");
    await restarted.status.click();
    await expect(restarted.resume).toBeVisible();
    await expect(restarted.mode("团队工单", "前台")).toHaveAttribute("aria-pressed", "true");
    await expect(restarted.mode("个人任务", "后台")).toHaveAttribute("aria-pressed", "true");
    expect(await restarted.state()).toMatchObject(saved);
    await restarted.dialog.getByRole("button", { name: /返回插件管理/ }).click();
    await restarted.card.getByRole("button", { name: "停用" }).click();
    await expect(restarted.card.getByTestId("internal-plugin-state")).toHaveText("已停用");
    await expect(restarted.status).toHaveCount(0);
    for (const endpoint of ["summary", "console", "storage"])
      await expect(studio.api("GET", "/api/unity/" + endpoint)).rejects.toThrow();
    await expect(studio.api("POST", "/api/unity/control", { action: "resume" })).rejects.toThrow();
    await restarted.card.getByRole("button", { name: "卸载" }).click();
    const confirm = studio.page.getByTestId("internal-plugin-uninstall-confirm");
    await expect(confirm).toContainText("验收工程、缓存、证据和插件偏好");
    await confirm.getByTestId("confirm-action").click();
    await expect(restarted.card.getByTestId("internal-plugin-state")).toHaveText("未安装");
    expect(restarted.actions).toEqual([]);
    await studio.close({ keepData: true });
    studio = undefined;

    studio = await launchRecoveryStudio(root);
    const restored = consoleControls(studio);
    await restored.checkOffscreen();
    await management(studio);
    await expect(restored.card.getByTestId("internal-plugin-state")).toHaveText("未安装");
    await expect(restored.status).toHaveCount(0);
    await expect(restored.state()).rejects.toThrow();
    await restored.card.getByRole("button", { name: "安装", exact: true }).click();
    await expect(restored.card.getByTestId("internal-plugin-state")).toHaveText("已停用");
    await expect(restored.state()).rejects.toThrow();
    await restored.card.getByRole("button", { name: "启用" }).click();
    await expect(restored.status).toContainText("已暂停");
    await restored.card.getByRole("button", { name: "打开验收管理" }).click();
    await expect(restored.mode("团队工单", "前台")).toHaveAttribute("aria-pressed", "true");
    await expect(restored.mode("个人任务", "后台")).toHaveAttribute("aria-pressed", "true");
    expect(await restored.state()).toMatchObject(saved);
    expect(restored.actions).toEqual([]);
    await restored.resume.click();
    await expect(restored.status).toContainText("验收记录");
    const done = await restored.state();
    expect(done).toMatchObject({ ...saved, paused: false, state: "off", queue: [], history: [] });
    expect(done.pid).toBeUndefined();
    expect(restored.actions).toEqual([{ action: "resume" }]);
    await restored.checkOffscreen();
  } finally {
    if (studio) await studio.close();
    else removeTempDir(root);
  }
});

test("Unity 一直常驻 · 选择隔离工程、重开、关闭和过期偏好保护", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-e2e-unity-standby-"));
  let studio: Studio | undefined;
  try {
    studio = await launchRecoveryStudio(root);
    const ui = consoleControls(studio);
    await management(studio);
    await ui.card.getByRole("button", { name: "打开验收管理" }).click();
    const toggle = ui.view.getByRole("switch", { name: "一直常驻" });
    await expect(toggle).not.toBeChecked();
    // The switch reflects the acknowledged Host preference, including conflicts with other windows.
    await toggle.click();
    await expect(toggle).toBeChecked();
    await expect(ui.view.getByTestId("unity-standby")).toContainText("首次后台验收");
    expect(await ui.state()).toMatchObject({ standby: { enabled: true, revision: 1, phase: "waiting" }, queue: [], history: [] });
    await expect(studio.api("POST", "/api/unity/control", { action: "standby", enabled: false, revision: 0 })).rejects.toThrow();
    await expect(studio.api("POST", "/api/unity/control", { action: "standby", enabled: true, projectKey: "a".repeat(24), revision: 1 })).rejects.toThrow();
    await expect(studio.api("POST", "/api/unity/control", { action: "standby", enabled: true, path: root, revision: 1 })).rejects.toThrow();
    await ui.pause.click();
    await expect(ui.resume).toBeVisible();
    await studio.close({ keepData: true });
    studio = undefined;

    // Keep this disposable queue paused. A UI fixture must never authorize an actual Editor launch.
    const projects = ["North", "South"].map((name, i) => ({
      id: "example-" + i, taskId: "demo", jobId: "demo", workspaceId: "fixture", resultId: "result", key: String(i + 1).repeat(24),
      path: join(root, name), project: join(root, "isolation", name), editor: join(root, "Unity.exe"), unityDirectory: name,
      automated: true, buildTarget: "android", state: "ready", item: name, commit: "a".repeat(40), started: Date.now() - 5000 + i,
    }));
    const seed = new DatabaseSync(join(root, "data", "studio.db"));
    try {
      seed.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)").run("plane-unity.runs", JSON.stringify(projects), new Date().toISOString());
    } finally { seed.close(); }
    studio = await launchRecoveryStudio(root);
    const reopened = consoleControls(studio);
    await reopened.status.click();
    await expect(reopened.view.getByRole("switch", { name: "一直常驻" })).toBeChecked();
    const select = reopened.view.getByRole("combobox", { name: "常驻工程" });
    await select.selectOption({ label: "North" });
    const pinned = projects[0]!.key;
    await expect(select).toHaveValue(pinned);
    expect(await reopened.state()).toMatchObject({ standby: { enabled: true, projectKey: pinned, revision: 2 }, paused: true });
    await layout(reopened.dialog);
    await screenshot(studio.app, "studio", "unity-standby-choice", studio.page);
    await studio.close({ keepData: true });
    studio = undefined;
    studio = await launchRecoveryStudio(root);
    const restored = consoleControls(studio);
    await restored.status.click();
    await expect(restored.view.getByRole("combobox", { name: "常驻工程" })).toHaveValue(pinned);
    const off = restored.view.getByRole("switch", { name: "一直常驻" });
    await off.click();
    await expect(off).not.toBeChecked();
    await expect.poll(async () => (await restored.state()).standby?.enabled).toBe(false);
    const saved = await restored.state();
    expect(saved).toMatchObject({ paused: true, standby: { enabled: false, revision: 3, projectKey: pinned },
      settings: { team: "background", personal: "background", revision: 0 } });
    expect(saved.pid).toBeUndefined();
    await restored.checkOffscreen();
  } finally {
    if (studio) await studio.close();
    else removeTempDir(root);
  }
});

test("Unity ReFS 插件独立停用 · 保留异常登记、重试收尾和重开恢复", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-e2e-unity-stop-"));
  const path = join(root, "data", "studio.db"), key = "plane-unity.runs", broken = '[{"id":"test-only"';
  let studio: Studio | undefined;
  try {
    studio = await launchRecoveryStudio(root);
    await studio.close({ keepData: true });
    studio = undefined;
    // Only this stopped sandbox is seeded. A partial record must block destructive cleanup.
    const seed = new DatabaseSync(path);
    try { seed.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)").run(key, broken, new Date().toISOString()); }
    finally { seed.close(); }
    studio = await launchRecoveryStudio(root);
    const { card, dialog } = await management(studio);
    const search = dialog.getByLabel("搜索内部插件");
    await search.fill("Unity");
    await card.getByRole("button", { name: "停用", exact: true }).click();
    await expect(card.getByTestId("internal-plugin-state")).toHaveText("收尾失败");
    const totals = dialog.getByTestId("internal-plugins-kpi");
    await expect(totals).toContainText("异常或未启用（1 故障）");
    await dialog.getByRole("button", { name: "未启用 / 异常", exact: true }).click();
    await expect(card).toBeVisible();
    await dialog.getByRole("group", { name: "按状态筛选插件" }).getByRole("button", { name: "全部", exact: true }).click();
    await expect(card.getByRole("alert")).toContainText("验收记录损坏");
    const retry = card.getByRole("button", { name: "重试收尾" });
    await retry.click();
    await expect(retry).toBeEnabled();
    await expect(card.getByRole("alert")).toContainText("保留原数据");
    await screenshot(studio.app, "studio", "refs-provider-stop-error", studio.page);
    await search.fill("ReFS");
    const refs = dialog.getByTestId("internal-plugin-refs-drive");
    await refs.getByRole("button", { name: "启用", exact: true }).click();
    await expect(refs.getByRole("button", { name: "停用", exact: true })).toBeEnabled();
    await studio.close({ keepData: true });
    studio = undefined;
    const repair = new DatabaseSync(path);
    try { expect(repair.prepare("DELETE FROM kv WHERE key = ? AND value = ?").run(key, broken).changes).toBe(1); }
    finally { repair.close(); }
    studio = await launchRecoveryStudio(root);
    const restored = await management(studio);
    await expect(restored.card.getByTestId("internal-plugin-state")).toHaveText("已停用");
    await expect(restored.dialog.getByTestId("internal-plugin-refs-drive").getByRole("button", { name: "停用", exact: true })).toBeEnabled();
    await restored.dialog.getByLabel("搜索内部插件").fill("Unity");
    await expect(restored.card.getByRole("button", { name: "打开验收管理" })).toHaveCount(0);
    await expect(studio.api("GET", "/api/unity/console")).rejects.toThrow();
    await screenshot(studio.app, "studio", "refs-provider-stopped", studio.page);
  } finally {
    if (studio) await studio.close();
    else removeTempDir(root);
  }
});

test("Unity 验收状态恢复 · 队列损坏仍可打开工作台，恢复原记录后保留暂停和个人设置", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-e2e-unity-damaged-"));
  const key = "plane-unity.runs", broken = '[{"id":"unfinished"';
  let studio: Studio | undefined;
  try {
    studio = await launchRecoveryStudio(root);
    const dbFile = join(root, "data", "studio.db");
    await studio.api("POST", "/api/unity/control", { action: "configure", source: "personal", mode: "foreground", revision: 0 });
    await studio.api("POST", "/api/unity/control", { action: "pause" });
    await studio.close({ keepData: true });
    studio = undefined;
    // Change only our stopped, disposable workbench. No open Host can conceal a cached database value.
    const seed = new DatabaseSync(dbFile);
    try {
      expect(seed.prepare("SELECT value FROM kv WHERE key = ?").get(key)).toBeUndefined();
      seed.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)").run(key, broken, new Date().toISOString());
    } finally { seed.close(); }

    studio = await launchRecoveryStudio(root);
    const blocked = consoleControls(studio);
    await blocked.checkOffscreen();
    await expect(studio.page.getByTestId("host-status")).toHaveText("Host 运行中");
    await expect(blocked.status).toContainText("验收数据异常");
    await blocked.status.click();
    await expect(blocked.view.getByRole("alert")).toContainText("验收记录损坏");
    await expect(blocked.resume).toHaveCount(0);
    await blocked.refresh.click();
    await expect(blocked.view.getByRole("alert")).toContainText("保留原数据");
    expect(blocked.actions).toEqual([]);
    await screenshot(studio.app, "studio", "unity-console-damaged", studio.page);
    await studio.close({ keepData: true });
    studio = undefined;
    const repair = new DatabaseSync(dbFile);
    try {
      expect(repair.prepare("DELETE FROM kv WHERE key = ? AND value = ?").run(key, broken).changes).toBe(1);
    } finally { repair.close(); }
    studio = await launchRecoveryStudio(root);
    const restored = consoleControls(studio);
    await restored.checkOffscreen();
    await expect(restored.status).toContainText("已暂停");
    await restored.status.click();
    await expect(restored.resume).toBeEnabled();
    await expect(restored.mode("个人任务", "前台")).toHaveAttribute("aria-pressed", "true");
    expect(await restored.state()).toMatchObject({ paused: true, state: "paused", queue: [], history: [], settings: { team: "background", personal: "foreground", revision: 1 } });
    expect(restored.actions).toEqual([]);
  } finally {
    if (studio) await studio.close();
    else removeTempDir(root);
  }
});

test("Unity 验收独立保存团队和个人偏好，返回时保留筛选，停用时同时移除入口", async () => {
  const studio = await launchStudio();
  const { page, app, api } = studio;
  try {
    const { card, dialog } = await management(studio);
    const search = dialog.getByLabel("搜索内部插件");
    await search.fill("Unity");
    await card.getByRole("button", { name: "查看「Unity 验收」详情与权限" }).click();
    await expect(page.getByTestId("internal-plugin-drawer")).toBeVisible();
    await page.keyboard.press("Escape");
    await card.getByText("Unity 验收", { exact: true }).click();
    const panel = dialog.getByTestId("unity-console");
    const team = panel.getByRole("group", { name: "团队工单验收方式" });
    const personal = panel.getByRole("group", { name: "个人任务验收方式" });
    await expect(team.getByText("后台验收")).toHaveAttribute("aria-pressed", "true");
    await expect(personal.getByText("后台验收")).toHaveAttribute("aria-pressed", "true");
    await personal.getByText("前台验收").click();
    await expect(personal.getByText("前台验收")).toHaveAttribute("aria-pressed", "true");
    await panel.getByRole("tab", { name: "活动实例" }).press("End");
    await expect(panel.getByRole("tab", { name: "运行记录" })).toBeFocused();
    await panel.getByRole("tab", { name: "运行记录" }).press("ArrowRight");
    await expect(panel.getByRole("tab", { name: "活动实例" })).toHaveAttribute("aria-selected", "true");
    await expect(team.getByText("后台验收")).toHaveAttribute("aria-pressed", "true");
    await expect(panel).toContainText("暂无后台验收进程");
    expect(await api<UnityConsole>("GET", "/api/unity/console")).toMatchObject({ state: "off", settings: { team: "background", personal: "foreground" } });
    await dialog.getByRole("button", { name: "暂停接单" }).click();
    await expect(dialog.getByRole("button", { name: "恢复接单" })).toBeVisible();
    await expect(page.getByTestId("unity-status-link")).toContainText("已暂停");
    await dialog.getByRole("button", { name: "恢复接单" }).click();
    await expect(page.getByTestId("unity-status-link")).toContainText("验收记录");
    await panel.getByRole("tab", { name: "工程与存储" }).click();
    await expect(panel).toContainText("插件数据");
    await layout(dialog);
    await screenshot(app, "studio", "unity-console-storage", page);
    const requested = page.waitForRequest(request => request.url().endsWith("/api/unity/storage?refresh=1"));
    await panel.getByRole("button", { name: "刷新占用" }).click();
    await requested;
    await dialog.getByRole("button", { name: "返回插件管理", exact: false }).click();
    await expect(search).toHaveValue("Unity");
    await card.getByRole("button", { name: "停用" }).click();
    await expect(dialog.locator('[data-page="unity-verification"]')).toHaveCount(0);
    await expect(card.getByRole("button", { name: "打开验收管理" })).toHaveCount(0);
    await expect(api("GET", "/api/unity/console")).rejects.toThrow();
    await card.getByRole("button", { name: "启用" }).click();
    await card.getByRole("button", { name: "打开验收管理" }).click();
    await expect(personal.getByText("前台验收")).toHaveAttribute("aria-pressed", "true");
    expect(await windowState(app)).toMatchObject({ onScreen: false, focused: false, anyFocused: false });
  } finally { await studio.close(); }
});

test("Unity 验收状态恢复 · 中断测试窗口连接后按 Host 现状恢复，不重放已执行的命令", async () => {
  const studio = await launchRecoveryStudio();
  try {
    const { page, api } = studio;
    const sockets: WebSocketRoute[] = [];
    await page.routeWebSocket(/\/api\/events\?/, ws => { sockets.push(ws); ws.connectToServer(); });
    await page.reload();
    const ui = consoleControls(studio);
    const host = page.getByTestId("host-status");
    await expect(host).toHaveText("Host 运行中");
    await ui.checkOffscreen();
    await management(studio);
    await ui.card.getByRole("button", { name: "打开验收管理" }).click();
    await ui.pause.click();
    await expect(ui.resume).toBeVisible();
    await expect(ui.status).toContainText("已暂停");

    // Drop only this sandbox's dashboard read. Stale values must not silently become interactive.
    await page.route("**/api/unity/console", route => route.abort("connectionreset"), { times: 1 });
    await ui.refresh.click();
    await expect(ui.view.getByRole("alert")).toBeVisible();
    await expect(ui.status).toContainText("状态已过期");
    await expect(ui.resume).toBeDisabled();
    await expect(ui.mode("团队工单", "前台")).toBeDisabled();

    for (const [revision, mode] of ["foreground", "background"].entries()) {
      const prior = sockets.length;
      expect(prior).toBeGreaterThan(0);
      await sockets[prior - 1]!.close();
      await expect(host).toContainText("重新连接");
      // Another desktop client updated this sandbox while this renderer missed the event stream.
      await api("POST", "/api/unity/control", { action: "configure", source: "team", revision, mode });
      await expect.poll(() => sockets.length, { timeout: 10_000 }).toBeGreaterThan(prior);
      await expect(host).toHaveText("Host 运行中");
      await expect(ui.mode("团队工单", mode === "foreground" ? "前台" : "后台")).toHaveAttribute("aria-pressed", "true");
      await expect(ui.view.getByRole("alert")).toHaveCount(0);
      await expect(ui.resume).toBeEnabled();
      await expect(ui.status).toContainText("已暂停");
      expect(ui.actions).toEqual([{ action: "pause" }]);
    }

    // Fail a full Host snapshot too, so the old page is detached until the next successful connection.
    await page.route("**/api/state", route => route.abort("connectionreset"), { times: 1 });
    await sockets.at(-1)!.close();
    await expect(host).toContainText("未连接", { timeout: 8_000 });
    await expect(ui.view).toHaveCount(0);
    await expect(host).toHaveText("Host 运行中", { timeout: 10_000 });
    await expect(ui.status).toContainText("已暂停");
    await expect(ui.resume).toBeEnabled();
    await expect(ui.mode("团队工单", "后台")).toHaveAttribute("aria-pressed", "true");
    expect(ui.actions).toEqual([{ action: "pause" }]);

    // Host commits the resume, but its response never reaches the renderer. Only GET may reconcile it.
    await page.route("**/api/unity/control", async route => {
      await route.fetch();
      await route.abort("connectionreset");
    }, { times: 1 });
    await ui.resume.click();
    await expect(ui.pause).toBeVisible();
    await expect(ui.view.getByRole("alert")).toContainText("未收到操作回执");
    await expect(ui.status).toContainText("验收记录");
    expect(await ui.state()).toMatchObject({ paused: false, state: "off", settings: { revision: 2, team: "background", personal: "background" } });
    await ui.refresh.click();
    await expect(ui.view.getByRole("alert")).toHaveCount(0);
    expect(ui.actions).toEqual([{ action: "pause" }, { action: "resume" }]);
    await ui.checkOffscreen();
  } finally { await studio.close(); }
});

function holdReply() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

test("Unity 验收状态恢复 · 切换页面、旧请求迟到和设置并发冲突都不覆盖新状态", async () => {
  const studio = await launchRecoveryStudio();
  const gate = holdReply(), oldRead = holdReply();
  try {
    const { page, api } = studio;
    const ui = consoleControls(studio);
    await management(studio);
    await ui.card.getByRole("button", { name: "打开验收管理" }).click();
    await ui.pause.click();
    await expect(ui.status).toContainText("已暂停");
    const personal = ui.mode("个人任务", "前台");
    await page.route("**/api/unity/control", async route => {
      const response = await route.fetch();
      await gate.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await personal.dblclick();
    await expect(personal).toBeDisabled();
    await expect.poll(async () => (await ui.state()).settings.revision).toBe(1);
    await ui.dialog.getByRole("button", { name: "关闭设置" }).click();
    await ui.status.click();
    await expect(personal).toBeDisabled();
    gate.release();
    await expect(personal).toHaveAttribute("aria-pressed", "true");
    await expect(personal).toBeEnabled();
    expect(ui.actions).toEqual([{ action: "pause" }, { action: "configure", source: "personal", mode: "foreground", revision: 0 }]);

    // Keep an older GET in flight while applying a later revision on the same explicit UI.
    const captured = holdReply();
    await page.route("**/api/unity/console", async route => {
      const response = await route.fetch();
      captured.release();
      await oldRead.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    const response = page.waitForResponse(reply => reply.url().endsWith("/api/unity/console"));
    await ui.refresh.click();
    await captured.promise;
    await ui.mode("团队工单", "前台").click();
    await expect(ui.mode("团队工单", "前台")).toHaveAttribute("aria-pressed", "true");
    oldRead.release();
    await (await response).finished();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(ui.mode("团队工单", "前台")).toHaveAttribute("aria-pressed", "true");

    await api("POST", "/api/unity/control", { action: "configure", source: "personal", mode: "background", revision: 2 });
    await ui.mode("团队工单", "后台").click();
    await expect(ui.view.getByRole("alert")).toContainText("其他窗口已修改");
    await expect(ui.mode("个人任务", "后台")).toHaveAttribute("aria-pressed", "true");
    await expect(ui.mode("团队工单", "前台")).toHaveAttribute("aria-pressed", "true");
    await ui.mode("团队工单", "后台").click();
    await expect(ui.mode("团队工单", "后台")).toHaveAttribute("aria-pressed", "true");
    await expect(ui.view.getByRole("alert")).toHaveCount(0);
    for (let i = 0; i < 3; i++) {
      await ui.dialog.getByRole("button", { name: /返回插件管理/ }).click();
      await ui.card.getByRole("button", { name: "打开验收管理" }).click();
      await expect(ui.resume).toBeEnabled();
      await expect(ui.mode("团队工单", "后台")).toHaveAttribute("aria-pressed", "true");
      await expect(ui.mode("个人任务", "后台")).toHaveAttribute("aria-pressed", "true");
    }
    expect(ui.actions.slice(2)).toEqual([
      { action: "configure", source: "team", mode: "foreground", revision: 1 },
      { action: "configure", source: "team", mode: "background", revision: 2 },
      { action: "configure", source: "team", mode: "background", revision: 3 },
    ]);
    expect(await ui.state()).toMatchObject({ paused: true, state: "paused", settings: { team: "background", personal: "background", revision: 4 } });
    await ui.checkOffscreen();
  } finally {
    gate.release();
    oldRead.release();
    await studio.close();
  }
});

test("Unity 验收状态恢复 · 操作确认期间失联不会卡住确认框或误发停止", async () => {
  const studio = await launchRecoveryStudio();
  try {
    const { page, app } = studio;
    const ui = consoleControls(studio);
    const state = sample();
    state.queue = [{ ...state.current!, id: "waiting", item: "等待检查弹窗", state: "queued", stage: "排队中", startedAt: undefined }];
    state.waiting = 1;
    let disconnected = false;
    await page.route("**/api/unity/console", route => disconnected ? route.abort("connectionreset") : route.fulfill({ json: state }));
    await page.route("**/api/unity/control", route => route.abort());
    await management(studio);
    await ui.card.getByRole("button", { name: "打开验收管理" }).click();
    const confirm = page.getByRole("alertdialog");
    for (const action of ["停止本轮", "本轮后退出", "取消申请"]) {
      if (action === "取消申请") await ui.view.getByRole("tab", { name: "等待队列" }).click();
      const opener = ui.view.getByRole("button", { name: action });
      await opener.click();
      await expect(confirm).toBeVisible();
      disconnected = true;
      await expect(ui.view.getByRole("alert")).toContainText("连接恢复后请重新确认操作", { timeout: 6_000 });
      await expect(confirm).toHaveCount(0);
      await expect(opener).toBeDisabled();
      if (action === "停止本轮") await screenshot(app, "studio", "unity-console-recovery", page);
      disconnected = false;
      await ui.refresh.click();
      await expect(ui.view.getByRole("alert")).toHaveCount(0);
      await expect(confirm).toHaveCount(0);
      await expect(opener).toBeEnabled();
      expect(ui.actions).toEqual([]);
    }
    await ui.checkOffscreen();
  } finally { await studio.close(); }
});

test("Unity 验收状态恢复 · 换轮、进程换代或重连均需重新确认，连击只发送一次停止", async () => {
  const studio = await launchRecoveryStudio();
  const gate = holdReply();
  try {
    const { page } = studio;
    const ui = consoleControls(studio);
    const state = sample();
    const sockets: WebSocketRoute[] = [];
    await page.routeWebSocket(/\/api\/events\?/, ws => { sockets.push(ws); ws.connectToServer(); });
    await page.route("**/api/unity/console", route => route.fulfill({ json: state }));
    await page.route("**/api/unity/control", async route => {
      await gate.promise;
      return route.fulfill({ json: state });
    });
    await page.reload();
    await expect(page.getByTestId("host-status")).toHaveText("Host 运行中");
    await management(studio);
    await ui.card.getByRole("button", { name: "打开验收管理" }).click();
    const confirm = page.getByRole("alertdialog");
    const stop = ui.view.getByRole("button", { name: "停止本轮" });
    await stop.click();
    await expect(confirm).toBeVisible();
    state.current!.id = "next";
    state.current!.item = "新的验收任务";
    await expect(ui.view).toContainText("新的验收任务", { timeout: 6_000 });
    await expect(confirm).toHaveCount(0);
    await ui.view.getByRole("button", { name: "本轮后退出" }).click();
    await expect(confirm).toBeVisible();
    state.editorStartedAt = Date.now();
    await expect(confirm).toHaveCount(0, { timeout: 6_000 });
    await stop.click();
    await expect(confirm).toBeVisible();
    const prior = sockets.length;
    await sockets.at(-1)!.close();
    await expect.poll(() => sockets.length, { timeout: 10_000 }).toBeGreaterThan(prior);
    await expect(confirm).toHaveCount(0);
    expect(ui.actions).toEqual([]);
    await stop.click();
    await confirm.getByTestId("confirm-action").dblclick();
    await expect(confirm).toHaveCount(0);
    await expect(ui.view.getByRole("tab", { name: "活动实例" })).toHaveAttribute("aria-selected", "true");
    await expect(stop).toBeDisabled();
    state.current = undefined;
    state.state = "paused";
    state.paused = true;
    state.stage = "已暂停接单";
    gate.release();
    await expect(ui.resume).toBeEnabled();
    expect(ui.actions).toEqual([{ action: "stop", runId: "next" }]);
    await ui.checkOffscreen();
  } finally { gate.release(); await studio.close(); }
});

test("Unity 验收状态恢复 · 释放时携带用户看到的身份，换代拒绝后不自动释放新进程", async () => {
  const studio = await launchRecoveryStudio();
  try {
    const { page } = studio;
    const ui = consoleControls(studio);
    const state = sample();
    const old = { runId: state.current!.id, pid: state.pid, startedAt: state.editorStartedAt };
    const idle = { pid: old.pid, startedAt: Date.now() };
    let requests = 0;
    await page.route("**/api/unity/console", route => route.fulfill({ json: state }));
    await page.route("**/api/unity/control", route => {
      if (++requests === 1) {
        state.current = undefined;
        state.state = "idle";
        state.stage = "空闲";
        state.editorStartedAt = idle.startedAt;
        state.runnerPid = undefined;
        state.resident = true;
        return route.fulfill({ status: 409, json: { error: { code: "conflict", message: "后台验收实例已变化，请重新确认。" } } });
      }
      state.pid = undefined;
      state.editorStartedAt = undefined;
      state.resident = false;
      state.paused = true;
      state.state = "paused";
      state.stage = "已暂停接单";
      return route.fulfill({ json: state });
    });
    await management(studio);
    await ui.card.getByRole("button", { name: "打开验收管理" }).click();
    await ui.view.getByRole("button", { name: "本轮后退出" }).click();
    const confirm = page.getByRole("alertdialog");
    await confirm.getByTestId("confirm-action").click();
    await expect(ui.view.getByRole("alert")).toContainText("后台验收实例已变化");
    const release = ui.view.getByRole("button", { name: "释放内存" });
    await expect(release).toBeEnabled();
    await expect(confirm).toHaveCount(0);
    expect(ui.actions).toEqual([{ action: "release", expected: old }]);
    await release.click();
    await confirm.getByTestId("confirm-action").click();
    await expect(ui.resume).toBeVisible();
    await expect(release).toHaveCount(0);
    await expect(ui.view.getByRole("alert")).toHaveCount(0);
    expect(ui.actions).toEqual([{ action: "release", expected: old }, { action: "release", expected: idle }]);
    await ui.checkOffscreen();
  } finally { await studio.close(); }
});

const GB = 1024 ** 3;
function sample(): UnityConsole {
  const now = Date.now();
  const run: UnityConsoleRun = {
    id: "test-11", taskId: "1", item: "奖励弹窗 · 数量变化与点击反馈", commit: "6e7657c988a02e92",
    stage: "PlayMode 测试中", state: "opening", source: "team", requested: "background", actual: "background",
    editor: "D:/Unity/Editor/Unity.exe", project: "D:/AMO/plugins/unity/5482bb/worktree/Example", mode: "visual",
    startedAt: now - 54000, buildTarget: "android", method: "Tests.RewardPopup.Show",
  };
  return {
    state: "busy", stage: "测试中", resident: false, waiting: 0, paused: false,
    settings: { team: "background", personal: "foreground", revision: 3 }, sampledAt: now,
    pid: 7234, runnerPid: 11917, editorVersion: "6000.3", editorStartedAt: now - 54000,
    current: run, queue: [],
    history: [{ ...run, id: "test-08", item: "背包 · 空状态", state: "ready", stage: "已完成", finishedAt: now - 21000, resident: false },
      { ...run, id: "test-09", item: "资源引用检查", requested: "foreground", actual: "foreground", source: "personal",
        state: "failed", stage: "未通过", mode: "compile", finishedAt: now - 26000, message: "测试样例缺少资源引用。" }],
    cpuPercent: 7.8, memoryBytes: 4.2 * GB,
    metrics: {
      stale: false, sampledAt: now, privateWorkingSetBytes: 4.2 * GB, peakBytes: 4.6 * GB, runPeakBytes: 4.6 * GB,
      cpuPercent: 7.8, gpuPercent: 3.2, gpuBytes: GB, availableBytes: 18 * GB, commitAvailableBytes: 29 * GB, freeDiskBytes: 65 * GB,
      privateBytes: 5.1 * GB, readBytesPerSecond: 51000, writeBytesPerSecond: 800,
      processes: [{ name: "Unity", pid: 7234, role: "editor", startedAt: now - 54000, privateWorkingSetBytes: 4.2 * GB, cpuPercent: 7.8 }],
      history: Array.from({ length: 28 }, (_, i) => ({ sampledAt: now - (27 - i) * 2000, cpuPercent: i === 27 ? 7.8 : 20 + 16 * Math.sin(i * .4),
        privateWorkingSetBytes: (i === 27 ? 4.2 : i === 22 ? 4.6 : 2.1 + i * .08 + .12 * Math.cos(i)) * GB })),
    },
  };
}

test("后台运行摘要进入同一管理页，资源、历史和单次改道分开显示（模拟进程采样）", async () => {
  const studio = await launchStudio();
  const { page, app } = studio;
  try {
    await useWorkbenchSkin(page, "light");
    const state = sample();
    // This fixture only supplies telemetry and staged choices. A real desktop Host is covered separately above.
    await page.route("**/api/unity/summary", route => route.fulfill({ json: state }));
    await page.route("**/api/unity/console", route => route.fulfill({ json: state }));
    const actions: UnityControl[] = [];
    await page.route("**/api/unity/control", route => {
      const change = route.request().postDataJSON() as UnityControl;
      actions.push(change);
      if (change.action === "background") state.queue = state.queue.filter(row => row.id !== change.runId);
      return route.fulfill({ json: state });
    });
    await page.reload();
    const status = page.getByTestId("unity-status-link");
    await expect(status).toContainText("4.2 GB");
    await status.click();
    await expect(page.getByTestId("unity-quick-popover")).toContainText("奖励弹窗");
    await page.getByTestId("unity-open-console").click();
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    const panel = dialog.getByTestId("unity-console");
    await expect(panel).toContainText("奖励弹窗");
    await expect(panel.getByTestId("unity-open-metrics")).toContainText("4.2 GB");
    await layout(dialog);
    await screenshot(app, "studio", "unity-console-sample", page);
    await panel.getByTestId("unity-open-metrics").click();
    const drawer = page.getByTestId("unity-drawer");
    await expect(drawer.getByRole("img", { name: /专用工作集趋势/ })).toBeVisible();
    await drawer.getByRole("button", { name: "CPU", exact: true }).click();
    await expect(drawer.getByRole("img", { name: /CPU趋势/ })).toBeVisible();
    await screenshot(app, "studio", "unity-console-drawer", page);
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await panel.getByRole("button", { name: "停止本轮" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "取消", exact: true }).click();
    await expect(panel.getByRole("button", { name: "停止本轮" })).toBeVisible();
    await panel.getByRole("tab", { name: "运行记录" }).click();
    await panel.getByLabel("实际执行方式").selectOption("foreground");
    await expect(panel.getByTestId("unity-run")).toHaveCount(1);
    await expect(panel).toContainText("资源引用检查");
    state.queue = [
      { ...state.current!, id: "pending", requested: "foreground", actual: undefined, state: "queued", stage: "等待选择验收方式", needsBackground: true },
      { ...state.current!, id: "queued", item: "组件数据检查", requested: "foreground", actual: "foreground", state: "queued",
        stage: "等待处理未保存内容", editor: "", commit: "", mode: "editmode", startedAt: undefined },
    ];
    await dialog.getByRole("button", { name: "刷新验收状态" }).click();
    await panel.getByRole("tab", { name: "活动实例" }).click();
    const foreground = panel.getByTestId("unity-run").filter({ hasText: "组件数据检查" });
    await expect(foreground).toContainText("等待处理未保存内容");
    await expect(foreground.getByRole("button", { name: "取消申请" })).toHaveCount(0);
    await panel.getByRole("button", { name: "本次改用后台" }).click();
    await expect(panel.getByRole("button", { name: "本次改用后台" })).toHaveCount(0);
    await panel.getByRole("button", { name: "停止本轮" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "停止本轮" }).click();
    await expect.poll(() => actions).toEqual([{ action: "background", runId: "pending" }, { action: "stop", runId: "test-11" }]);
    const grip = (await dialog.getByTestId("settings-grip").boundingBox())!;
    await page.mouse.move(grip.x + 7, grip.y + 7);
    await page.mouse.down();
    await page.mouse.move(grip.x - 192, grip.y + 7, { steps: 5 });
    await page.mouse.up();
    expect(await dialog.evaluate(el => el.clientWidth)).toBeLessThanOrEqual(650);
    await layout(dialog);
    await panel.getByTestId("unity-open-metrics").click();
    await expect(drawer.getByText(/进程明细/)).toBeVisible();
    await layout(dialog);
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
    await panel.getByRole("tab", { name: "活动实例" }).press("ArrowLeft");
    await expect(panel.getByRole("tab", { name: "运行记录" })).toBeFocused();
    await panel.getByRole("tab", { name: "运行记录" }).click();
    await expect(panel).toContainText("后台按次");
    await layout(dialog);
    await screenshot(app, "studio", "unity-console-history", page);
    // A different editor is now idle after a headless EditMode run. Its identity cannot come from the last task.
    const now = Date.now();
    const instance = { project: "D:/AMO/plugins/unity/42afaa/worktree/SampleProject", editor: "D:/Unity/Editor/Unity.exe",
      buildTarget: "win64" as const, completed: 4, idleSince: now - 120_000 };
    state.state = "idle";
    state.stage = "常驻就绪";
    state.standby = { enabled: true, revision: 1, phase: "ready", readySince: instance.idleSince,
      projectKey: "a".repeat(24), projects: [{ key: "a".repeat(24), name: "SampleProject", source: "D:/SampleProject",
        buildTarget: "win64", noGraphics: true, commit: "b".repeat(40) }] };
    state.resident = true;
    state.current = undefined;
    state.queue = [];
    state.instance = instance;
    state.pid = 9426;
    state.runnerPid = undefined;
    state.editorStartedAt = now - 20 * 60_000;
    state.sampledAt = now;
    state.memoryBytes = 2.1 * GB;
    state.cpuPercent = .6;
    state.metrics = { stale: false, privateWorkingSetBytes: state.memoryBytes, cpuPercent: .6, peakBytes: 3.1 * GB, sampledAt: now,
      processes: [{ name: "Unity", pid: state.pid, role: "editor", startedAt: state.editorStartedAt, privateWorkingSetBytes: state.memoryBytes }],
      history: Array.from({ length: 91 }, (_, i) => ({ sampledAt: now - (90 - i) * 10000, privateWorkingSetBytes: (i < 78 ? 2.7 + .4 * Math.sin(i * .25) : 2.1) * GB })),
    };
    await dialog.getByRole("button", { name: "刷新验收状态" }).click();
    await panel.getByRole("tab", { name: "活动实例" }).click();
    await expect(panel).toContainText("本进程已完成 4 轮 · 已空闲 2 分 0 秒");
    await expect(panel.getByRole("switch", { name: "一直常驻" })).toBeChecked();
    await expect(panel.getByTestId("unity-bg-instance")).toContainText("常驻就绪");
    await expect(panel.getByTestId("unity-bg-instance")).toContainText("已运行 20 分 0 秒");
    await expect(panel).toContainText(instance.project);
    await expect(panel).toContainText("常驻工程 · Windows");
    await layout(dialog);
    await dialog.getByTestId("settings-grip").dblclick();
    await screenshot(app, "studio", "unity-console-resident", page);
    await dialog.getByRole("button", { name: "关闭设置" }).click();
    await expect(dialog).toHaveCount(0);
    await useWorkbenchSkin(page, "dark");
    await status.click();
    await page.getByTestId("unity-open-console").click();
    await expect(panel).toContainText("常驻工程 · Windows");
    await screenshot(app, "studio", "unity-console-resident-dark", page);
    expect(await windowState(app)).toMatchObject({ onScreen: false, focused: false, anyFocused: false });
  } finally { await studio.close(); }
});

test("团队工单要求可运行的 PlayMode 用例，确认前台改后台只提交当前运行号", async () => {
  const studio = await launchStudio();
  try {
    const { app, page, api } = studio;
    page.setDefaultTimeout(6_000);
    await expect(page.getByTestId("host-status")).toHaveText("Host 运行中");
    await api("PUT", "/api/settings", { teamTasksEnabled: true });
    const ws = await api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("review-modes") });
    const { task } = await api<{ task: Task }>("POST", "/api/tasks", { title: "奖励弹窗验收", workspaceId: ws.id });
    const bot = await api<StudioBot>("POST", "/api/bots", { name: "测试员", purpose: "核对画面", profileId: "codex-mock", workspaceId: ws.id, enabled: true, memory: "" });
    const home = await api<Session>("POST", `/api/bots/${bot.id}/home`, {});
    const resultId = "delivery", commit = "c".repeat(40), now = new Date().toISOString();
    const summary = "验收奖励弹窗", verification = "选择验收方式。";
    const unity: PlaneUnityReview = { editorHint: "D:/Unity/Editor/Unity.exe", requiresVisual: true, history: [] };
    const job: PlaneBotJob = {
      jobId: "job", mode: "managed", itemId: "item", item: { number: "#2", title: task.title }, state: "review", useWorktree: true,
      taskId: null, rootTaskId: task.id, botId: bot.id, botTaskId: home.taskId, botSessionId: home.id, workspaceId: ws.id, planHash: "plan", baseCommit: commit,
      delivery: { rootTaskId: task.id, sessionId: null, state: "submitted", resultId, summary, verification, worktrees: [] },
      originalReview: { state: "ready", resultId, branch: "main", target: commit, commit, unity },
    };
    const workflow: TaskWorkflow = { rootTaskId: task.id, decisions: [], deliveryIssues: [], results: [
      { id: resultId, taskId: task.id, managerTaskId: null, sessionId: home.id, state: "submitted", summary, verification, createdAt: now, updatedAt: now },
    ] };
    const route = `**/api/team-board/local/${task.id}/bot`;
    const actions: unknown[] = [];
    await page.route(route, r => r.fulfill({ json: job }));
    await page.route(`**/api/tasks/${task.id}/workflow*`, r => r.fulfill({ json: workflow }));
    await page.route(route + "/unity-review", r => {
      const input = r.request().postDataJSON();
      actions.push(input);
      unity.current = { ...input, item: task.title, id: "frozen", state: "queued", waitReason: "foreground", seconds: 20 };
      return r.fulfill({ json: job });
    });
    await page.route("**/api/unity/control", r => {
      actions.push(r.request().postDataJSON());
      unity.current!.waitReason = "checkout";
      return r.fulfill({ json: sample() });
    });
    await page.locator(`[data-testid="task-card"][data-task-id="${task.id}"]`).click();
    await page.getByTestId("sidebar-activity").click();
    await page.getByRole("region", { name: "关联的团队原单" }).getByRole("button", { name: "验收交付" }).click();
    const dialog = page.getByRole("dialog", { name: "交付与验收" });
    await dialog.getByRole("tab", { name: /诊断与日志/ }).click();
    const start = dialog.getByRole("button", { name: "在共享验收树运行并截图" });
    await expect(start).toBeVisible();
    const diagnostics = dialog.locator(".plane-bot-review-body");
    await expect(diagnostics).toHaveCSS("row-gap", "12px");
    await expect.poll(() => dialog.locator(".plane-bot-diag-pane").evaluate(pane => {
      const body = pane.parentElement!;
      const left = pane.getBoundingClientRect().left - body.getBoundingClientRect().left;
      return { left, right: body.clientWidth - left - pane.getBoundingClientRect().width, overflow: body.scrollWidth - body.clientWidth };
    })).toEqual({ left: 20, right: 20, overflow: 0 });
    await start.click();
    const queue = dialog.getByRole("button", { name: "加入验收队列" });
    await expect(queue).toBeDisabled();
    const field = dialog.getByLabel("PlayMode 测试方法");
    await field.fill("UnityTests.EditMode.Example.Verify");
    await expect(queue).toBeDisabled();
    await field.fill("Tests.RewardPopup.Open");
    await queue.click();
    const change = dialog.getByRole("button", { name: "本次改用后台" });
    await expect(change).toBeVisible();
    await dialog.getByRole("tab", { name: /看效果/ }).click();
    await dialog.getByRole("button", { name: "选择验收方式" }).click();
    await expect(change).toBeVisible();
    await expect(dialog.getByRole("button", { name: "验收通过" })).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "退回修改" })).toBeEnabled();
    await expect(dialog.getByRole("button", { name: "在我的工程里验证" })).toHaveCount(0);
    await screenshot(app, "studio", "unity-console-foreground", page);
    await change.click();
    await expect(change).toHaveCount(0);
    expect(actions).toEqual([{ resultId, commit, method: "UnityTests.PlayMode.Tests.RewardPopup.Open", editor: unity.editorHint }, { action: "background", runId: "frozen" }]);
    expect(await windowState(app)).toMatchObject({ onScreen: false, focused: false, anyFocused: false });
  } finally { await studio.close(); }
});
