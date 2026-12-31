import { expect, test } from "@playwright/test";
import type { RefsDriveRequest, RefsDriveStatus } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";
import { selectSettingsPage } from "../support/settings.js";

test("enables the ReFS plugin and confirms, mounts and refreshes only isolated disk fixtures", async () => {
  const studio = await launchStudio();
  const { app, page } = studio;
  const calls: RefsDriveRequest[] = [];
  const hosts = [
    { host: "D", volume: "fixture-first", freeGiB: 156, occupied: false },
    { host: "E", volume: "fixture-second", freeGiB: 92, occupied: false },
  ];
  const status: RefsDriveStatus = { hosts, drive: null, letters: ["R", "W"], suggestion: { index: 0, sizeGiB: 100 } };
  try {
    const devUiDir = process.env.AMO_E2E_UNITY_UI_DIR;
    if (devUiDir) {
      await studio.api("PUT", "/api/settings", { devUiDir });
      await page.reload();
      await expect(page.getByTestId("dev-ui-bar")).toContainText(devUiDir);
    }
    let storageReads = 0;
    await page.route("**/api/internal-plugins/refs-storage", async route => {
      storageReads++;
      await route.abort();
    });
    // Invalid volume IDs are intentional. Even a failed interception cannot authorize a Windows operation.
    await page.route("**/api/internal-plugins/refs-drive", async route => {
      if (route.request().method() !== "POST") return route.continue();
      const body = route.request().postDataJSON() as RefsDriveRequest;
      if (body.action !== "inspect") calls.push(body);
      if (body.action === "create") {
        const { action, ...config } = body;
        status.drive = { ...config, state: "mounted", optimization: "managed", disk: "fixture-disk", freeGiB: 78, fileBytes: 324 * 1024 ** 2, volumeId: "fixture-volume" };
        hosts[1]!.freeGiB = 90;
      } else if (status.drive && body.action === "protect") {
        status.drive.optimization = "managed";
      } else if (status.drive && body.action === "upgrade-startup") {
        if (calls.filter(c => c.action === "upgrade-startup").length === 1) {
          await route.fulfill({ status: 409, json: { error: { code: "conflict", message: "未确认开机挂载任务已更新" } } });
          return;
        }
        status.drive.startupUpgrade = false;
      } else if (status.drive && body.action === "mount") {
        status.drive.state = "mounted";
        status.drive.freeGiB = 65;
      } else if (status.drive && body.action === "expand") {
        if (!status.drive.expandingGiB) {
          status.drive.expandingGiB = body.sizeGiB;
          await route.fulfill({ status: 409, json: { error: { code: "conflict", message: "ReFS 分区尚未确认扩展完成" } } });
          return;
        }
        delete status.drive.expandingGiB;
        status.drive.sizeGiB = body.sizeGiB;
        status.drive.freeGiB = 85;
      } else if (status.drive && body.action === "compact") {
        status.drive.fileBytes = 212 * 1024 ** 2;
      } else if (status.drive && body.action === "detach") {
        status.drive.auto = false;
        status.drive.state = "offline";
        status.drive.freeGiB = null;
      } else if (status.drive && body.action === "release") {
        status.drive = { ...status.drive, state: "cleanup", fileBytes: null, freeGiB: null };
        await route.fulfill({ status: 409, json: { error: { code: "conflict", message: "释放后的清理尚未完成" } } });
        return;
      } else if (status.drive && body.action === "cleanup") {
        status.drive = null;
      } else if (status.drive && body.action !== "inspect") status.drive.auto = body.action === "enable";
      await route.fulfill({ json: status });
    });
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    const settings = page.getByRole("button", { name: "设置", exact: true });
    await settings.click();
    await selectSettingsPage(dialog, "内部插件");
    const card = dialog.getByTestId("internal-plugin-refs-drive");
    await expect(card.getByRole("button", { name: /^(安装|卸载)$/ })).toHaveCount(0);
    await card.getByRole("button", { name: "启用", exact: true }).click();
    await card.getByRole("button", { name: "打开ReFS 虚拟磁盘" }).click();
    const auto = dialog.getByRole("switch", { name: "开机自动挂载" });
    const create = dialog.getByRole("button", { name: "创建并挂载" });
    const size = dialog.locator("#refs-size");
    for (const [host, amount, letter, free] of [["D", "100", "R", "156"], ["E", "82", "W", "92"]] as const) {
      if (host === "E") {
        await dialog.locator("#refs-host").selectOption(host);
        await dialog.locator("#refs-letter").selectOption(letter);
      }
      await expect(dialog.locator("#refs-host")).toHaveValue(host);
      await expect(dialog.locator("#refs-host option:checked")).toHaveText(host + ": · " + free + " GiB 可用");
      await expect(dialog.locator("#refs-letter")).toHaveValue(letter);
      await expect(size).toHaveValue(amount);
      await expect(dialog).toContainText(host + ":\\AMO-ReFS\\Worktrees.vhdx");
      await expect(auto).toBeChecked();
      await expect(create).toBeEnabled();
      if (host === "D") await screenshot(app, "studio", "refs-drive-create", page);
    }
    await size.fill("83");
    await expect(create).toBeDisabled();
    await size.fill("80");
    await create.click();
    const confirmation = page.getByRole("alertdialog");
    await expect(confirmation).toContainText("80 GiB");
    await expect(confirmation).toContainText("挂载为 W:");
    await expect(confirmation).toContainText("将 W 盘排除在 Windows 自动优化之外");
    await screenshot(app, "studio", "refs-drive-confirm", page);
    await confirmation.getByText("取消", { exact: true }).click();
    expect(calls).toEqual([]);
    await create.click();
    await confirmation.getByText("确认创建", { exact: true }).click();
    await expect(dialog).toContainText("已挂载");
    await expect(dialog).toContainText("虚拟盘 W: · ReFS · 上限 80 GiB");
    await expect(dialog).toContainText("存放虚拟盘文件的 E 盘 · NTFS");
    await expect(dialog.locator(".settings-kpi-value")).toHaveText(["78", "90"]);
    await expect(dialog).toContainText("文件大小 324 MiB");
    await expect(dialog).toContainText("已挂载为 W 盘");
    await expect(dialog).toContainText("在 W 盘保存数据会占用 E 盘的空间");
    await expect(dialog.locator("#refs-worktrees, #refs-acceptance")).toHaveCount(0);
    await expect(dialog.locator(".settings-kpi-card svg")).toHaveCount(2);
    await expect(dialog.locator(".settings-kpi-card svg").first()).toHaveClass(/lucide-hard-drive/);
    await expect(dialog.locator(".settings-kpi-card svg").last()).toHaveClass(/lucide-database/);
    const protection = dialog.getByTestId("refs-optimization");
    const repair = protection.getByRole("button", { name: "排除 W 盘" });
    const refresh = dialog.getByRole("button", { name: "刷新", exact: true });
    await expect(protection).toContainText("W 盘已排除");
    await expect(protection).toContainText("AMO 已排除此盘");
    await expect(protection.locator("svg")).toHaveClass(/lucide-shield-check/);
    await expect(repair).toHaveCount(0);
    await screenshot(app, "studio", "refs-drive-mounted", page);
    status.drive!.startupUpgrade = true;
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await page.reload();
    const warning = page.getByTestId("refs-drive-notice");
    await expect(warning).toContainText("ReFS 开机挂载任务需要更新");
    await screenshot(app, "studio", "refs-drive-upgrade-notice", page);
    await warning.getByRole("button", { name: "查看设置" }).click();
    await expect(dialog).toContainText("旧任务缺少自动优化检查");
    const upgrade = dialog.getByRole("button", { name: "更新开机任务" });
    await expect(upgrade).toBeEnabled();
    await expect(auto).toBeChecked();
    await screenshot(app, "studio", "refs-drive-upgrade-ready", page);
    await upgrade.click();
    await expect(dialog).toContainText("未确认开机挂载任务已更新");
    await expect(auto).toBeChecked();
    await expect(upgrade).toBeEnabled();
    await upgrade.click();
    await expect(dialog).toContainText("开机挂载任务已更新");
    await expect(upgrade).toHaveCount(0);
    await expect(auto).toBeChecked();
    await expect(protection).toContainText("W 盘已排除");
    await screenshot(app, "studio", "refs-drive-upgraded", page);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await settings.click();
    await expect(protection).toContainText("W 盘已排除");
    await expect(upgrade).toHaveCount(0);
    await expect(auto).toBeChecked();
    for (const [state, message, label, icon] of [
      ["disabled", "重新启用后请刷新检查", "计划已停用", "lucide-shield"],
      ["custom", "检测到自定义计划", "待核对", "lucide-shield-alert"],
      ["unknown", "无法读取 Windows", "待核对", "lucide-shield-alert"],
      ["excluded", "此盘已有排除设置", "W 盘已排除", "lucide-shield-check"],
    ] as const) {
      status.drive!.optimization = state;
      await refresh.click();
      await expect(protection).toContainText(message);
      await expect(protection).toContainText(label);
      await expect(protection.locator("svg")).toHaveClass(new RegExp(icon + "(?: |$)"));
      await expect(protection.getByRole("button")).toHaveCount(0);
    }
    await auto.click();
    await expect(auto).not.toBeChecked();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    status.drive!.state = "offline";
    status.drive!.freeGiB = null;
    await settings.click();
    await expect(dialog).toContainText("未挂载");
    await expect(protection).toHaveCount(0);
    status.drive!.optimization = "included";
    await expect(auto).not.toBeChecked();
    await expect(dialog.locator(".settings-kpi-value")).toHaveText(["—", "90"]);
    await dialog.getByRole("button", { name: "立即挂载" }).click();
    await expect(dialog).toContainText("已挂载");
    await expect(dialog.locator(".settings-kpi-value")).toHaveText(["65", "90"]);
    await expect(protection).toContainText("碎片整理和合并可能拆分共享块");
    await expect(protection.locator("svg")).toHaveClass(/lucide-shield-alert/);
    await expect(repair).toBeEnabled();
    await page.reload();
    await expect(warning).toContainText("W 盘仍在 Windows 自动优化计划中");
    await expect(warning).not.toContainText("开机挂载任务需要更新");
    await warning.getByRole("button", { name: "关闭提示" }).click();
    await settings.click();
    await selectSettingsPage(dialog, "内部插件");
    await card.getByRole("button", { name: "打开ReFS 虚拟磁盘" }).click();
    await expect(repair).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await settings.click();
    await expect(repair).toBeEnabled();
    await expect(warning).toHaveCount(0);
    await screenshot(app, "studio", "refs-drive-unprotected", page);
    await repair.click();
    await expect(protection).toContainText("W 盘已排除");
    await expect(protection).toContainText("AMO 已排除此盘");
    await expect(protection.locator("svg")).toHaveClass(/lucide-shield-check/);
    await expect(repair).toHaveCount(0);
    await screenshot(app, "studio", "refs-drive-protected", page);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(warning).toHaveCount(0);
    await settings.click();
    await expect(protection).toContainText("W 盘已排除");
    await auto.click();
    await expect(auto).toBeChecked();
    status.drive!.state = "conflict";
    status.drive!.freeGiB = null;
    await dialog.getByRole("button", { name: "刷新", exact: true }).click();
    await expect(dialog).toContainText("盘符或卷标识不匹配");
    await expect(protection).toHaveCount(0);
    await expect(create).toHaveCount(0);
    await screenshot(app, "studio", "refs-drive-conflict", page);
    const button = (name: string) => dialog.getByRole("button", { name, exact: true });
    for (const name of ["扩容", "回收空间", "卸载磁盘", "彻底释放"]) await expect(button(name)).toBeDisabled();
    status.drive!.state = "mounted";
    status.drive!.freeGiB = 65;
    status.drive!.fileBytes = 1.5 * 1024 ** 3;
    await button("刷新").click();
    await expect(dialog).toContainText("文件大小 1.50 GiB");
    hosts[1]!.freeGiB = 120;
    await button("刷新").click();
    await expect(button("扩容")).toBeEnabled();
    await button("扩容").click();
    const goal = confirmation.getByRole("textbox");
    const expand = confirmation.getByRole("button", { name: "扩容", exact: true });
    for (const n of ["", "80", "79", "100.5", "112"]) {
      await goal.fill(n);
      await expect(expand).toBeDisabled();
    }
    await goal.fill("100");
    await expect(expand).toBeEnabled();
    await screenshot(app, "studio", "refs-expand-confirm", page);
    await page.keyboard.press("Escape");
    expect(calls.filter(c => c.action === "expand")).toHaveLength(0);
    await button("扩容").click();
    await goal.fill("100");
    await expand.click();
    await expect(button("继续扩容")).toBeEnabled();
    for (const op of ["回收空间", "卸载磁盘", "彻底释放"]) await expect(button(op)).toBeEnabled();
    await screenshot(app, "studio", "refs-expand-retry", page);
    await button("继续扩容").click();
    await expect(goal).toHaveValue("100");
    await expect(goal).not.toBeEditable();
    await expand.click();
    await expect(dialog).toContainText("W 盘已从 80 GiB 扩容至 100 GiB");
    await expect(dialog).toContainText("虚拟盘 W: · ReFS · 上限 100 GiB");
    await expect(dialog.locator(".settings-kpi-value")).toHaveText(["85", "120"]);
    await expect(dialog.locator(".settings-kpi-card svg").first()).toHaveClass(/lucide-hard-drive/);
    await expect(dialog.locator(".settings-kpi-card svg").last()).toHaveClass(/lucide-database/);
    await expect(dialog).toContainText("文件大小 1.50 GiB");
    await expect(auto).toBeChecked();
    await dialog.getByText("W 盘已从 80 GiB", { exact: false }).scrollIntoViewIfNeeded();
    await screenshot(app, "studio", "refs-expand-success", page);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await settings.click();
    await expect(dialog).toContainText("虚拟盘 W: · ReFS · 上限 100 GiB");
    await expect(dialog.locator(".settings-kpi-value")).toHaveText(["85", "120"]);
    await expect(auto).toBeChecked();
    hosts[1]!.freeGiB = 90;
    await button("刷新").click();
    await expect(button("扩容")).toBeDisabled();
    await expect(dialog).toContainText("上限 100 GiB");
    await button("回收空间").click();
    await expect(confirmation).toContainText("暂时断开 W:");
    await confirmation.getByRole("button", { name: "回收空间" }).click();
    await expect(dialog).toContainText("文件从 1.50 GiB 变为 212 MiB，减少 1.29 GiB");
    await expect(dialog).toContainText("文件大小 212 MiB");
    await expect(auto).toBeChecked();
    await screenshot(app, "studio", "refs-drive-compact", page);
    await button("卸载磁盘").click();
    await expect(confirmation).toContainText("卸载 W: 并关闭开机挂载");
    await confirmation.getByRole("button", { name: "卸载磁盘" }).click();
    await expect(dialog).toContainText("磁盘已卸载");
    await expect(auto).not.toBeChecked();
    await expect(dialog.locator(".settings-kpi-value")).toHaveText(["—", "90"]);
    await expect(button("立即挂载")).toBeEnabled();
    await expect(button("彻底释放")).toBeDisabled();
    await screenshot(app, "studio", "refs-drive-detach", page);
    await button("立即挂载").click();
    await expect(button("彻底释放")).toBeEnabled();
    await button("彻底释放").click();
    const remove = confirmation.getByRole("button", { name: "永久删除虚拟盘" });
    await expect(remove).toBeDisabled();
    await confirmation.getByRole("textbox").fill("E:");
    await expect(remove).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(confirmation).toBeHidden();
    expect(calls.some(entry => entry.action === "release")).toBe(false);
    await button("彻底释放").click();
    await expect(confirmation.getByRole("textbox")).toHaveValue("");
    await confirmation.getByRole("textbox").fill("W:");
    await expect(remove).toBeEnabled();
    await expect(confirmation).toContainText("E:\\AMO-ReFS\\Worktrees.vhdx");
    await expect(confirmation).toContainText("撤销 AMO 为 W 盘添加的排除");
    await screenshot(app, "studio", "refs-drive-release-confirm", page);
    await remove.click();
    await expect(dialog).toContainText("释放后的清理尚未完成");
    await expect(button("彻底释放")).toBeDisabled();
    await button("重试清理").click();
    await expect(dialog).toContainText("虚拟磁盘已删除");
    await expect(create).toBeEnabled();
    await expect(button("彻底释放")).toHaveCount(0);
    await screenshot(app, "studio", "refs-drive-released", page);
    expect(storageReads).toBe(0);
    expect(calls).toEqual([
      { action: "create", host: "E", volume: "fixture-second", letter: "W", sizeGiB: 80, auto: true },
      ...Array(2).fill({ action: "upgrade-startup", disk: "fixture-disk" }),
      { action: "disable", disk: "fixture-disk" }, { action: "mount", disk: "fixture-disk" }, { action: "protect", disk: "fixture-disk" }, { action: "enable", disk: "fixture-disk" },
      ...Array(2).fill({ action: "expand", disk: "fixture-disk", letter: "W", fromGiB: 80, sizeGiB: 100 }),
      { action: "compact", disk: "fixture-disk", letter: "W" }, { action: "detach", disk: "fixture-disk", letter: "W" },
      { action: "mount", disk: "fixture-disk" }, { action: "release", disk: "fixture-disk", letter: "W", confirmation: "W:" },
      { action: "cleanup", disk: "fixture-disk" },
    ]);
  } finally { await studio.close(); }
});
