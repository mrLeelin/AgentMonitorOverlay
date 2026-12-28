import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import type { Session, StateSnapshot, StudioSettings, Workspace } from "@amo-studio/protocol";
import { pickDraftProject } from "../support/newtask.js";
import { selectSettingsPage } from "../support/settings.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("项目检出方式与文件组按项目保存，普通任务可单独改为按需检出", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  try {
    const { app, page } = studio;
    const repo = studio.workspace("payments");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true });
    git("init", "-q", "-b", "main");
    for (const path of ["BUILDING.md", "config/base.json", "services/pay/src/main.py", "services/pay/tests/test_pay.py", "libs/money/coin.py", "datasets/data.csv"]) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), path);
    }
    git("add", ".");
    git("-c", "user.name=Worktree Test", "-c", "user.email=worktree@example.invalid", "commit", "-qm", "baseline");
    const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: repo, name: "支付服务" });
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    await selectSettingsPage(settings, "工作树管理");
    await settings.getByRole("tab", { name: "工作树设置", exact: true }).click();
    const panel = settings.getByTestId("worktree-settings-panel");
    const scope = panel.getByLabel("设置应用于");
    const mode = panel.getByLabel("默认检出方式");
    await expect(mode).toHaveCount(0);
    await scope.selectOption(workspace.id);
    await expect(mode).toHaveValue("");
    await mode.selectOption("full");
    const edit = panel.getByRole("button", { name: "编辑规则" });
    await edit.click();
    const editor = page.getByRole("dialog", { name: "按需检出规则" });
    const save = editor.getByRole("button", { name: "保存规则" });
    await editor.getByLabel("始终检出").fill("BUILDING.md\nconfig/base.json");
    await editor.getByLabel("禁止整目录检出").fill("../outside");
    await editor.getByRole("button", { name: "添加文件组" }).click();
    await editor.getByLabel("文件组名称 1").fill("支付服务单测");
    await editor.getByLabel("文件组路径 1").fill("services/pay/src\nservices/pay/tests\nlibs/money");
    await editor.getByLabel("文件数").fill("10000");
    await editor.getByLabel("体积（MiB）").fill("512");
    await save.click();
    await expect(editor.getByRole("alert")).toContainText("项目相对路径");
    await expect(editor.getByLabel("文件组名称 1")).toHaveValue("支付服务单测");
    await editor.getByLabel("禁止整目录检出").fill("datasets");
    await expect(editor.getByRole("alert")).toHaveCount(0);
    await screenshot(app, "studio", "sparse-worktree-policy-editor", page);
    await save.click();
    await expect(editor).toBeHidden();
    await expect(panel.getByTestId("worktree-card-sparse")).toContainText("1 个文件组");
    await scope.selectOption("");
    await expect(mode).toHaveCount(0);
    await scope.selectOption(workspace.id);
    await expect(mode).toHaveValue("full");
    await screenshot(app, "studio", "sparse-worktree-project-settings", page);
    await edit.click();
    await expect(editor.getByLabel("文件组路径 1")).toHaveValue("libs/money\nservices/pay/src\nservices/pay/tests");
    await editor.getByRole("button", { name: "移除文件组 1" }).click();
    await editor.getByRole("button", { name: "取消" }).click();
    await settings.getByRole("button", { name: "关闭设置" }).click();
    const stored = await studio.api<StudioSettings>("GET", "/api/settings");
    expect(stored.worktrees?.projects[workspace.id]).toEqual({ checkoutMode: "full", sparsePolicy: {
      alwaysInclude: ["BUILDING.md", "config/base.json"], preventWholeDirectory: ["datasets"],
      groups: { "支付服务单测": ["libs/money", "services/pay/src", "services/pay/tests"] }, maxFiles: 10_000, maxMiB: 512,
    } });

    await page.evaluate(() => localStorage.setItem("amo.taskDraft", JSON.stringify({ pick: { profileId: "codex-mock", model: null } })));
    await page.getByRole("button", { name: "+ 新任务", exact: true }).click();
    await pickDraftProject(page, workspace.name);
    const open = page.getByTestId("draft-worktree-open");
    await open.click();
    const dialog = page.getByTestId("draft-worktree-dialog");
    await dialog.getByRole("switch", { name: "新建工作树" }).check();
    const select = dialog.getByRole("combobox", { name: "检出方式" });
    await expect(select).toHaveValue("full");
    await select.selectOption("sparse");
    await expect(dialog).toContainText("另含项目指定的 2 条路径");
    await screenshot(app, "studio", "sparse-worktree-draft-override", page);
    await dialog.getByRole("button", { name: "应用" }).click();
    await open.click();
    await expect(select).toHaveValue("sparse");
    await dialog.getByRole("button", { name: "应用" }).click();
    const text = "核对按需检出";
    await page.getByRole("textbox", { name: "第一句话" }).fill(text);
    await page.getByTestId("draft-start").click();
    // Creating and checking the Git worktree precedes the first turn. Keep the mock reply's
    // own deadline separate, so slow checkout and a stuck model are distinguishable.
    await expect(page.getByTestId("msg-user").last()).toHaveText(text, { timeout: 30_000 });
    await expect(page.getByTestId("msg-agent").last()).toHaveText("MOCK: " + text);
    const state = await studio.api<StateSnapshot>("GET", "/api/state");
    const task = state.tasks.find(task => task.title === text)!;
    const cwd = state.sessions.find(session => session.taskId === task.id)!.cwd!;
    expect(existsSync(join(cwd, "BUILDING.md"))).toBe(true);
    expect(existsSync(join(cwd, "config/base.json"))).toBe(true);
    expect(existsSync(join(cwd, "datasets/data.csv"))).toBe(false);
    expect(existsSync(join(cwd, "services/pay/src/main.py"))).toBe(false);

    // The draft override must not change the next task's project default.
    const { session } = await studio.api<{ session: Session }>("POST", "/api/tasks", {
      title: "继承完整检出", workspaceId: workspace.id, worktree: {}, firstSession: { profileId: "codex-mock", text: "核对全部文件" },
    });
    expect(existsSync(join(session.cwd!, "datasets/data.csv"))).toBe(true);
  } finally {
    await studio.close();
  }
});
