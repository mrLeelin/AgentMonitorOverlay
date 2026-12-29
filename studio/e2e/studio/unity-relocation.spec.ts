import { expect, test } from "@playwright/test";
import type { UnityConsole, UnityControl, UnityRelocation } from "@amo-studio/protocol";
import { selectSettingsPage } from "../support/settings.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("Unity 验收工程迁移 · 分开确认迁出、迁回和删除备份，拒绝过期确认并轮询进度", async () => {
  const studio = await launchStudio();
  const { page, app, api } = studio;
  try {
    await api("PUT", "/api/internal-plugins/refs-drive", { action: "enable" });
    const saved = await api<UnityConsole>("GET", "/api/unity/console");
    const volume = { id: "a".repeat(64), drive: "R", serial: "123" };
    const local = "1".repeat(24), remote = "2".repeat(24);
    const from = "E:\\Studio\\.data\\plugins\\unity\\" + local;
    const to = "R:\\AMO\\UnityAcceptance\\" + remote;
    const original: UnityRelocation = { key: local, name: "示例工程", source: "E:\\Demo\\示例工程", current: from, target: to, revision: 0, volume: volume.id };
    const actions: UnityControl[] = [];
    let project = original;
    let onDisk = true, revision = 1;
    const consoleData = () => ({ ...saved, sampledAt: Date.now(), settings: { ...saved.settings, refs: onDisk ? volume : undefined, autoBaseline: onDisk || undefined },
      ...(project.progress?.editor && { pid: 7120, metrics: { stale: false, sampledAt: Date.now(), history: [], cpuPercent: 3.2,
        privateWorkingSetBytes: 3.6 * 1024 ** 3, readBytesPerSecond: 1024 ** 2, writeBytesPerSecond: 2 * 1024 ** 2, processes: [
          { role: "editor", name: "Unity.exe", pid: 7120, startedAt: Date.now() - 125000 },
          { role: "packages", name: "UnityPackageManager.exe", pid: 7215, startedAt: Date.now() - 124000, readBytesPerSecond: 0, writeBytesPerSecond: 1.5 * 1024 ** 2 },
        ] } }), relocations: [project] });
    // Only the view receives these invented paths. Never send a control request to a real migration worker.
    await page.route("**/api/unity/console", route => route.fulfill({ json: consoleData() }));
    await page.route("**/api/internal-plugins/refs-storage", route => {
      const input = route.request().postDataJSON();
      if (input.action === "assign") {
        expect(input).toEqual({ action: "assign", revision, acceptance: onDisk ? null : volume.id });
        onDisk = !onDisk;
        revision++;
        project = onDisk ? original : { ...original, target: undefined, volume: undefined,
          message: "选择 ReFS 盘并保存位置后，可以迁移已有工程。", blocked: "请等待验收队列完成。" };
      }
      return route.fulfill({ json: {
        allocation: { revision, acceptance: onDisk ? volume : undefined }, acceptanceEnabled: true, volumes: [{ ...volume, freeBytes: 48.5 * 1024 ** 3 }],
      } });
    });
    await page.route("**/api/unity/storage*", route => {
      const entry = { projectKey: project.key, projectName: project.name };
      const path = project.current + "\\worktree\\示例工程";
      return route.fulfill({ json: { root: "E:\\Studio\\.data", legacy: false, freeBytes: 40 * 1024 ** 3, checkedAt: Date.now(), entries: [
        { ...entry, kind: "project", path, bytes: 5 * 1024 ** 3 },
        { ...entry, kind: "library", path: path + "\\Library", bytes: 8 * 1024 ** 3 },
      ] } });
    });
    await page.route("**/api/unity/control", route => {
      const body = route.request().postDataJSON() as UnityControl;
      actions.push(body);
      project = { ...project, phase: body.action === "remove-backup" ? "正在清理备份" : "正在验证目标工程",
        progress: { percent: body.action === "remove-backup" ? 50 : 70, phaseStartedAt: Date.now() } };
      return route.fulfill({ json: consoleData() });
    });
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    await selectSettingsPage(dialog, "内部插件");
    await dialog.getByTestId("internal-plugin-unity").getByRole("button", { name: "打开验收管理" }).click();
    await dialog.getByRole("tab", { name: "工程与存储" }).click();
    const card = dialog.getByTestId("unity-relocation");
    const confirm = page.getByRole("alertdialog");
    const move = card.getByRole("button", { name: "迁移到 ReFS" });
    const restore = card.getByRole("button", { name: "迁回 AMO 数据目录" });
    const clean = card.getByRole("button", { name: "清理原工程备份" });
    const refresh = dialog.getByRole("button", { name: "刷新验收状态" });
    await expect(card).toContainText("Library 8.0 GB");
    await expect(clean).toHaveCount(0);
    const select = dialog.locator("#refs-acceptance");
    const save = dialog.getByRole("button", { name: "保存位置" });
    const baseline = dialog.getByRole("switch", { name: "自动维护基准快照" });
    await expect(move).toBeEnabled();
    await expect(baseline).toBeChecked();
    project = { ...original, blocked: "请等待验收队列完成。" };
    await refresh.click();
    await expect(move).toBeDisabled();
    await select.selectOption("");
    await expect(dialog).toContainText("待保存 · AMO 数据目录");
    await expect(card).toContainText(from);
    await expect(card).not.toContainText(to);
    await expect(card).not.toContainText("请等待验收队列");
    await expect(move).toHaveCount(0);
    await expect(baseline).toHaveCount(0);
    await screenshot(app, "studio", "unity-relocation-local-pending", page);
    await save.click();
    await expect(dialog).toContainText("已保存 · AMO 数据目录");
    await refresh.click();
    await expect(card).not.toContainText("请等待验收队列");
    await expect(card).not.toContainText("可以迁移已有工程");
    await expect(move).toHaveCount(0);
    await expect(baseline).toHaveCount(0);
    await screenshot(app, "studio", "unity-relocation-local-saved", page);
    await select.selectOption(volume.id);
    await expect(move).toHaveCount(0);
    await save.click();
    await expect(move).toBeEnabled();
    expect(actions).toEqual([]);
    await screenshot(app, "studio", "unity-relocation-before", page);
    await move.click();
    await expect(confirm).toContainText(from);
    await expect(confirm).toContainText(to);
    await expect(confirm).toContainText("暂停接单");
    await screenshot(app, "studio", "unity-relocation-confirm", page);
    await page.keyboard.press("Escape");
    expect(actions).toEqual([]);
    await move.click();
    await confirm.getByRole("button", { name: "开始迁移" }).click();
    await expect(card).toContainText("正在验证目标工程");
    await expect(dialog.getByRole("tab", { name: "工程与存储" })).toContainText("正在验证目标工程");
    await expect(move).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "暂停接单" })).toBeDisabled();
    expect(actions).toEqual([{ action: "relocate", revision: 0, key: local, volume: volume.id }]);
    const progress = card.getByRole("progressbar");
    await expect(progress).toHaveAttribute("aria-valuenow", "70");
    const now = Date.now();
    const steps = [{ label: "正在释放后台 Editor", startedAt: now - 232000 }, { label: "正在准备目标工作树", startedAt: now - 210000 },
      { label: "正在复制 Library", startedAt: now - 185000 }, { label: "正在用 Unity 验证目标工程", startedAt: now - 130000 },
      { label: "正在等待 Unity 完成首次资源刷新", startedAt: now - 121000 }];
    project = { ...project, phase: "正在等待 Unity 完成首次资源刷新", progress: { percent: 80, phaseStartedAt: now - 121000, steps,
      editor: { pid: 7120, deadlineAt: now + 775000, logUpdatedAt: now - 50000, activityAt: now - 56000, imports: 26, activity: "开始导入资源" } } };
    await expect(progress).toHaveAttribute("aria-valuenow", "80");
    await expect(card).toContainText("本阶段已用 2 分");
    await expect(card).toContainText("80%");
    await expect(card).toContainText("包管理器仍有写入");
    await expect(card).toContainText("后台响应");
    await expect(card).toContainText("就绪检查剩余");
    await expect(card).toContainText("已发起 26 次导入");
    await card.locator(".uv-move-live").scrollIntoViewIfNeeded();
    await screenshot(app, "studio", "unity-relocation-progress", page);
    await card.getByText(/步骤耗时/).click();
    await expect(card.getByText(/正在复制 Library/)).toBeVisible();
    await card.locator(".uv-move-steps").scrollIntoViewIfNeeded();
    await screenshot(app, "studio", "unity-relocation-steps", page);
    project = { ...original, revision: 1, failed: true, message: "目标校验失败，保留原位置。" };
    await expect(card.getByRole("alert")).toHaveText(project.message!);
    await expect(progress).toHaveCount(0);
    await expect(card).toContainText(from);
    const moved = { ...original, volume: undefined, revision: 2, key: remote, current: to, target: from, backupKey: local, backup: from };
    project = { ...moved, progress: { percent: 100, steps, finishedAt: now }, message: "已通过 Editor 验证并切换位置，原工作树保留为备份。" };
    await refresh.click();
    await expect(progress).toHaveAttribute("aria-valuenow", "100");
    await expect(card).toContainText("共用 3 分 52 秒");
    await expect(card).not.toContainText("包管理器 PID");
    await expect(restore).toBeEnabled();
    await expect(clean).toBeEnabled();
    await expect(dialog.locator(".uv-file code").first()).toHaveAttribute("title", to + "\\worktree\\示例工程");
    expect(await card.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await screenshot(app, "studio", "unity-relocation-backup", page);
    await clean.click();
    await expect(confirm).toContainText(from);
    await expect(confirm).toContainText("无法撤销");
    await screenshot(app, "studio", "unity-relocation-clean", page);
    // Simulate another window changing the active checkout while this dialog is open.
    project = { ...moved, revision: 3, blocked: "正在处理验收队列。" };
    await refresh.evaluate(button => (button as HTMLButtonElement).click());
    await expect(confirm).toHaveCount(0);
    await expect(clean).toBeDisabled();
    await expect(restore).toBeDisabled();
    expect(actions).toHaveLength(1);
    project = { ...moved, revision: 4 };
    await refresh.click();
    await clean.click();
    await confirm.getByRole("button", { name: "删除备份" }).click();
    await expect(card).toContainText("正在清理备份");
    expect(actions[1]).toEqual({ action: "remove-backup", key: remote, revision: 4, backupKey: local });
    project = { ...moved, revision: 5, backupKey: undefined, backup: undefined };
    await refresh.click();
    await expect(clean).toHaveCount(0);
    await restore.click();
    await confirm.getByRole("button", { name: "开始迁移" }).click();
    await expect(card).toContainText("正在验证目标工程");
    expect(actions[2]).toEqual({ action: "relocate", revision: 5, key: remote });
    expect(actions).toHaveLength(3);
  } finally { await studio.close(); }
});
