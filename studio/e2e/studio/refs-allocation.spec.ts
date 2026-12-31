import { expect, test } from "@playwright/test";
import type { RefsAllocation, RefsDriveStatus, RefsStorageRequest, RefsStorageStatus, StudioSettings, UnityConsole } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { launchStudio, screenshot, windowState } from "../support/studio.js";
import { selectSettingsPage } from "../support/settings.js";

test("ReFS 存储分配 · 隔离 Host 读取真实卷并只在临时设置保存授权", async () => {
  const studio = await launchStudio();
  const root = studio.root;
  let reopened: typeof studio | undefined;
  let closed = false;
  try {
    const api = studio.api;
    const status = () => api<RefsStorageStatus>("POST", "/api/internal-plugins/refs-storage", { action: "inspect" });
    await expect(status()).rejects.toThrow(/停用/);
    await api("PUT", "/api/internal-plugins/refs-drive", { action: "enable" });
    const before = await status();
    expect(before.allocation).toEqual({ revision: 0 });
    expect(before.acceptanceEnabled).toBe(true);
    // Real inventory is read-only. No worktrees, Unity runs, snapshots or privileged actions in this test.
    expect(before.error).toBeUndefined();
    const disk = before.volumes.find(row => row.freeBytes >= 1024 ** 3);
    test.skip(!disk, "本机无合格固定 ReFS 卷，仅有隔离卷夹具覆盖。");
    const volume = { id: disk!.id, serial: disk!.serial, drive: disk!.drive };
    const grant = { action: "assign", revision: 0, worktrees: volume.id, acceptance: volume.id };
    const selected = await api<RefsStorageStatus>("POST", "/api/internal-plugins/refs-storage", grant);
    expect(selected.allocation).toEqual({ revision: 1, worktrees: volume, acceptance: volume });
    await expect(api("POST", "/api/internal-plugins/refs-storage", grant)).rejects.toThrow(/其他窗口/);
    const view = await api<UnityConsole>("GET", "/api/unity/console");
    expect(view.settings.refs).toEqual(volume);
    expect(view.pid).toBeUndefined();
    expect(view.queue).toHaveLength(0);
    await api("PUT", "/api/internal-plugins/refs-drive", { action: "disable" });
    expect((await api<UnityConsole>("GET", "/api/unity/console")).settings.refs).toBeUndefined();
    await studio.close({ keepData: true });
    closed = true;
    reopened = await launchStudio({ root });
    const next = reopened.api;
    await expect(next("POST", "/api/internal-plugins/refs-storage", { action: "inspect" })).rejects.toThrow(/停用/);
    await next("PUT", "/api/internal-plugins/refs-drive", { action: "enable" });
    const retained = await next<RefsStorageStatus>("POST", "/api/internal-plugins/refs-storage", { action: "inspect" });
    expect(retained.allocation).toEqual(selected.allocation);
    const updated = await next<RefsStorageStatus>("POST", "/api/internal-plugins/refs-storage",
      { action: "assign", revision: 1, acceptance: null });
    expect(updated.allocation).toEqual({ revision: 2, worktrees: volume });
    expect((await next<UnityConsole>("GET", "/api/unity/console")).settings.refs).toBeUndefined();
  } finally {
    if (reopened) await reopened.close();
    else if (!closed) await studio.close();
    else removeTempDir(root);
  }
});

test("ReFS 存储分配 · 显式授权、刷新复用、停用 Unity、离线保留", async () => {
  const studio = await launchStudio();
  const { page, app } = studio;
  try {
    const devUiDir = process.env.AMO_E2E_UNITY_UI_DIR;
    if (devUiDir) {
      await studio.api("PUT", "/api/settings", { devUiDir });
      await page.reload();
      await expect(page.getByTestId("dev-ui-bar")).toContainText(devUiDir);
    }
    expect(await windowState(app)).toMatchObject({ onScreen: false, focused: false, anyFocused: false });
    const drive = { host: "E", volume: "fixture-host", letter: "W", sizeGiB: 80, auto: true, state: "mounted" as const,
      fileBytes: 324 * 1024 ** 2, freeGiB: 78, disk: "fixture-disk", volumeId: "fixture-mount" };
    const disk: RefsDriveStatus = { drive, hosts: [{ host: "E", volume: drive.volume, occupied: true, freeGiB: 90 }], letters: [], suggestion: null };
    const first = { drive: "W", id: "a".repeat(64), serial: "100" }, second = { drive: "T", id: "b".repeat(64), serial: "200" };
    const small = { drive: "V", id: "c".repeat(64), serial: "300" };
    let volumes = [{ ...first, freeBytes: 78 * 1024 ** 3 }, { ...second, freeBytes: 12 * 1024 ** 3 }, { ...small, freeBytes: 512 * 1024 ** 2 }];
    const assignments: RefsStorageRequest[] = [];
    let measured = false;
    let allocation: RefsAllocation = { revision: 0 };
    await page.route("**/api/internal-plugins/refs-drive", async route => {
      if (route.request().method() !== "POST") return route.continue();
      expect(route.request().postDataJSON()).toEqual({ action: "inspect" });
      await route.fulfill({ json: disk });
    });
    await page.route("**/api/internal-plugins/refs-storage", async route => {
      const body = route.request().postDataJSON() as RefsStorageRequest;
      const settings = await studio.api<StudioSettings>("GET", "/api/settings");
      const acceptanceEnabled = settings.internalPlugins!.some(p => p.id === "unity" && p.enabled);
      if (body.action === "assign") {
        assignments.push(body);
        const resolve = (id: string | null) => [first, second].find(v => v.id === id);
        expect(body.revision).toBe(allocation.revision);
        allocation = { revision: allocation.revision + 1, worktrees: body.worktrees === undefined ? allocation.worktrees : resolve(body.worktrees),
          acceptance: body.acceptance === undefined ? allocation.acceptance : resolve(body.acceptance) };
      }
      if (body.action === "measure-baseline") measured = true;
      const baselines = allocation.worktrees ? [{ name: "JellybeanUnity", key: "f".repeat(64), generation: "89247270-f54e-4929-91aa-7f41d7e414de",
        commit: "abcde".repeat(8), drive: "W", bytes: 5 * 1024 ** 3, createdAt: Date.parse("2026-12-29T14:39:41Z"),
        ...(measured && { sharedBytes: 4.7 * 1024 ** 3, measuredAt: Date.now() }) }] : [];
      await route.fulfill({ json: { allocation, volumes, acceptanceEnabled, baselines } });
    });
    const settings = page.getByRole("button", { name: "设置", exact: true });
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    const plugin = dialog.getByTestId("internal-plugin-refs-drive");
    await settings.click();
    await selectSettingsPage(dialog, "内部插件");
    await plugin.getByRole("button", { name: "启用", exact: true }).click();
    await plugin.getByRole("button", { name: "打开ReFS 虚拟磁盘" }).click();
    await expect(dialog.locator(".settings-kpi-value")).toHaveText(["78", "90"]);
    await expect(dialog.locator("#refs-worktrees, #refs-acceptance")).toHaveCount(0);
    await screenshot(app, "studio", "refs-allocation-after", page);
    const openWork = async () => {
      await selectSettingsPage(dialog, "工作树管理");
      await dialog.getByRole("tab", { name: "工作树设置" }).click();
      await expect(dialog.locator("#refs-acceptance")).toHaveCount(0);
    };
    const openUnity = async () => {
      await selectSettingsPage(dialog, "内部插件");
      await dialog.getByTestId("internal-plugin-unity").getByRole("button", { name: "打开验收管理" }).click();
      await dialog.getByRole("tab", { name: "工程与存储" }).click();
      await expect(dialog.locator("#refs-worktrees")).toHaveCount(0);
    };
    const panel = dialog.locator('[data-testid="refs-worktrees-field"], [data-testid="refs-acceptance-field"]');
    const volume = panel.getByRole("combobox");
    const save = panel.getByRole("button", { name: "保存位置" });
    const check = async (id: string, label: string, path: string, icon: string) => {
      await expect(volume).toHaveValue(id);
      await expect(volume.locator("option:checked")).toHaveText(label);
      await expect(panel).toContainText(path);
      await expect(panel.locator(".settings-icon-badge svg")).toHaveClass(new RegExp("lucide-" + icon));
      await expect(save).toBeDisabled();
      expect(await dialog.locator(".settings-page-content").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    };
    await openWork();
    await check("", "项目同级目录", "项目同级目录", "git-branch");
    const create = dialog.getByTestId("worktree-card-create");
    const location = create.locator("#worktree-location");
    const custom = "~/amo-worktrees";
    await expect(location).toBeVisible();
    await location.fill(custom);
    await location.blur();
    await expect(dialog.getByText("工作树位置已保存", { exact: true })).toBeVisible();
    await volume.selectOption(small.id);
    await expect(create.locator('[data-setting-label="工作树位置"]')).toHaveCount(0);
    await expect(create.getByRole("button", { name: "浏览…" })).toHaveCount(0);
    await expect(save).toBeDisabled();
    await expect(panel).toContainText("可用空间不足");
    await volume.selectOption("");
    await expect(location).toHaveValue(custom);
    await volume.selectOption(first.id);
    expect(assignments).toEqual([]);
    await save.click();
    await expect(panel).toContainText("已保存");
    await check(first.id, "W: ReFS · 可用 78.0 GiB", "W:\\AMO\\Worktrees", "git-branch");
    await expect(panel).toContainText("完整检出和按需检出都直接使用所选盘");
    await expect(panel).toContainText("磁盘不可用时暂停新建");
    await expect(location).toHaveCount(0);
    await expect(create.locator(".setting-field").first()).toHaveAttribute("data-setting-label", "从远程分支开始");
    await panel.evaluate(el => el.closest("section")!.scrollIntoView({ block: "start", behavior: "instant" }));
    await screenshot(app, "studio", "refs-worktrees-saved", page);
    await dialog.getByRole("button", { name: "统计共享空间" }).click();
    await expect(dialog.getByText(/共享块 4.7 GiB/)).toBeVisible();
    await screenshot(app, "studio", "git-baseline", page);
    await expect(dialog.getByText(/最近同步/)).toBeVisible();
    await expect(dialog.getByRole("button", { name: "清理基准" })).toHaveCount(0);
    await openUnity();
    await check("", "AMO 数据目录", "AMO 数据目录", "hard-drive");
    await volume.selectOption(second.id);
    await save.click();
    await expect(panel).toContainText("已保存");
    await check(second.id, "T: ReFS · 可用 12.0 GiB", "T:\\AMO\\UnityAcceptance", "hard-drive");
    await screenshot(app, "studio", "refs-unity-saved", page);
    expect(allocation).toEqual({ revision: 2, worktrees: first, acceptance: second });
    volumes[1]!.freeBytes = 9.5 * 1024 ** 3;
    await panel.getByRole("button", { name: "重新检测磁盘" }).click();
    await check(second.id, "T: ReFS · 可用 9.5 GiB", "T:\\AMO\\UnityAcceptance", "hard-drive");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await settings.click();
    await openWork();
    await check(first.id, "W: ReFS · 可用 78.0 GiB", "W:\\AMO\\Worktrees", "git-branch");
    await expect(location).toHaveCount(0);
    await studio.api("PUT", "/api/internal-plugins/unity", { action: "disable" });
    volumes = volumes.slice(1);
    await panel.getByRole("button", { name: "重新检测磁盘" }).click();
    await expect(panel).toContainText("原卷不可用");
    await check(first.id, "W: ReFS · 不可用", "W:\\AMO\\Worktrees", "git-branch");
    await expect(location).toHaveCount(0);
    await screenshot(app, "studio", "refs-allocation-offline", page);
    await volume.selectOption("");
    await save.click();
    await expect(panel).toContainText("已保存");
    await expect(location).toBeVisible();
    await expect(location).toHaveValue(custom);
    expect(assignments).toEqual([{ action: "assign", revision: 0, worktrees: first.id },
      { action: "assign", revision: 1, acceptance: second.id }, { action: "assign", revision: 2, worktrees: null }]);
    expect(allocation.acceptance).toEqual(second);
  } finally { await studio.close(); }
});
