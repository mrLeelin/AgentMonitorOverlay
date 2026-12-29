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
    // Invalid volume IDs are intentional. Even a failed interception cannot authorize a Windows operation.
    await page.route("**/api/internal-plugins/refs-drive", async route => {
      if (route.request().method() !== "POST") return route.continue();
      const body = route.request().postDataJSON() as RefsDriveRequest;
      if (body.action !== "inspect") calls.push(body);
      if (body.action === "create") {
        const { action, ...config } = body;
        status.drive = { ...config, state: "mounted", disk: "fixture-disk", freeGiB: 78, fileBytes: 324 * 1024 ** 2, volumeId: "fixture-volume" };
        hosts[1]!.freeGiB = 90;
      } else if (status.drive && body.action === "mount") {
        status.drive.state = "mounted";
        status.drive.freeGiB = 65;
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
    await screenshot(app, "studio", "refs-drive-confirm", page);
    await confirmation.getByText("取消", { exact: true }).click();
    expect(calls).toEqual([]);
    await create.click();
    await confirmation.getByText("确认创建", { exact: true }).click();
    await expect(dialog).toContainText("已挂载");
    await expect(dialog).toContainText("虚拟盘 W: · 上限 80 GiB");
    await expect(dialog).toContainText("宿主盘 E: · NTFS");
    await expect(dialog.locator(".settings-kpi-value")).toHaveText(["78", "90"]);
    await expect(dialog).toContainText("文件大小 324 MiB");
    await screenshot(app, "studio", "refs-drive-mounted", page);
    await auto.click();
    await expect(auto).not.toBeChecked();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    status.drive!.state = "offline";
    status.drive!.freeGiB = null;
    await settings.click();
    await expect(dialog).toContainText("未挂载");
    await expect(auto).not.toBeChecked();
    await expect(dialog.locator(".settings-kpi-value")).toHaveText(["—", "90"]);
    await dialog.getByRole("button", { name: "立即挂载" }).click();
    await expect(dialog).toContainText("已挂载");
    await expect(dialog.locator(".settings-kpi-value")).toHaveText(["65", "90"]);
    await auto.click();
    await expect(auto).toBeChecked();
    status.drive!.state = "conflict";
    status.drive!.freeGiB = null;
    await dialog.getByRole("button", { name: "刷新", exact: true }).click();
    await expect(dialog).toContainText("盘符或卷标识不匹配");
    await expect(create).toHaveCount(0);
    await screenshot(app, "studio", "refs-drive-conflict", page);
    const button = (name: string) => dialog.getByRole("button", { name, exact: true });
    for (const name of ["回收空间", "卸载磁盘", "彻底释放"]) await expect(button(name)).toBeDisabled();
    status.drive!.state = "mounted";
    status.drive!.freeGiB = 65;
    status.drive!.fileBytes = 1.5 * 1024 ** 3;
    await button("刷新").click();
    await expect(dialog).toContainText("文件大小 1.50 GiB");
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
    await screenshot(app, "studio", "refs-drive-release-confirm", page);
    await remove.click();
    await expect(dialog).toContainText("释放后的清理尚未完成");
    await expect(button("彻底释放")).toBeDisabled();
    await button("重试清理").click();
    await expect(dialog).toContainText("虚拟磁盘已删除");
    await expect(create).toBeEnabled();
    await expect(button("彻底释放")).toHaveCount(0);
    await screenshot(app, "studio", "refs-drive-released", page);
    expect(calls).toEqual([
      { action: "create", host: "E", volume: "fixture-second", letter: "W", sizeGiB: 80, auto: true },
      { action: "disable", disk: "fixture-disk" }, { action: "mount", disk: "fixture-disk" }, { action: "enable", disk: "fixture-disk" },
      { action: "compact", disk: "fixture-disk", letter: "W" }, { action: "detach", disk: "fixture-disk", letter: "W" },
      { action: "mount", disk: "fixture-disk" }, { action: "release", disk: "fixture-disk", letter: "W", confirmation: "W:" },
      { action: "cleanup", disk: "fixture-disk" },
    ]);
  } finally { await studio.close(); }
});
