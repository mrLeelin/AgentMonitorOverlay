import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import type { Session, StateSnapshot, StudioSettings, Topic, Workspace, WorktreeSettings } from "@amo-studio/protocol";
import { pickDraftProject } from "../support/newtask.js";
import { selectSettingsPage } from "../support/settings.js";
import { launchStudio, screenshot } from "../support/studio.js";

function createRepo(repo: string) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Worktree Test", "-c", "user.email=worktree@example.invalid", "commit", "-qm", "baseline", "--allow-empty");
}

test("工作树设置读取失败时保留原有配置，普通原目录任务可继续，重读后以服务器版本保存", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  try {
    const { page, api } = studio;
    const repo = studio.workspace("checkout-load");
    createRepo(repo);
    const ws = await api<Workspace>("POST", "/api/workspaces", { path: repo, name: "演示仓库" });
    const settings = await api<StudioSettings>("GET", "/api/settings");
    const original = { ...settings.worktrees!, branchPrefix: "custom", projects: { [ws.id]: { checkoutMode: "sparse" as const } } };
    await api("PUT", "/api/settings", { worktrees: original });
    const saves: { expectedWorktrees: WorktreeSettings; worktrees: WorktreeSettings }[] = [];
    let unavailable = true;
    await page.route("**/api/settings", route => {
      const req = route.request();
      if (req.method() === "GET" && unavailable) return route.abort();
      if (req.method() === "PUT" && req.postDataJSON().worktrees) saves.push(req.postDataJSON());
      return route.continue();
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.evaluate(() => localStorage.setItem("amo.taskDraft", JSON.stringify({ pick: { profileId: "codex-mock", model: null } })));
    await page.getByRole("button", { name: "+ 新任务", exact: true }).click();
    await pickDraftProject(page, ws.name);
    await page.getByRole("textbox", { name: "第一句话" }).fill("只读项目说明");
    await expect(page.getByTestId("draft-start")).toBeEnabled();
    await page.getByTestId("draft-worktree-open").click();
    const tree = page.getByTestId("draft-worktree-dialog");
    await tree.getByRole("switch", { name: "新建工作树" }).check();
    await expect(tree).toContainText("尚未读取工作树设置");
    await expect(tree.getByRole("radiogroup", { name: "检出方式" })).toHaveCount(0);
    await expect(tree.getByRole("button", { name: "应用" })).toBeDisabled();
    await screenshot(studio.app, "studio", "checkout-pending-draft", page);
    await tree.getByRole("button", { name: "取消" }).click();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    await selectSettingsPage(dialog, "工作树管理");
    await dialog.getByRole("tab", { name: "回收设置" }).click();
    await expect(dialog.getByText("尚未读取工作树设置。", { exact: false })).toBeVisible();
    await expect(dialog.getByTestId("worktree-reclaim-panel")).toHaveCount(0);
    await dialog.getByRole("tab", { name: "工作树设置" }).click();
    await expect(dialog.getByTestId("worktree-settings-panel")).toHaveCount(0);
    const retry = dialog.getByRole("button", { name: "重新读取" });
    await retry.click();
    await expect(dialog).toContainText("读取工作树设置失败");
    await screenshot(studio.app, "studio", "checkout-pending-settings", page);
    expect(saves).toEqual([]);
    unavailable = false;
    await retry.click();
    const mode = dialog.getByRole("radiogroup", { name: "默认检出方式" });
    await expect(mode.getByRole("radio", { name: "完整检出" })).toBeChecked();
    await mode.getByRole("radio", { name: "按需检出" }).check();
    await expect(mode.getByRole("radio", { name: "按需检出" })).toBeEnabled();
    await dialog.getByRole("tab", { name: "回收设置" }).click();
    await dialog.locator("#reclaim-session-delete").check();
    await expect(dialog.locator("#reclaim-session-delete")).toBeEnabled();
    expect(saves).toHaveLength(2);
    expect(saves[0]!.expectedWorktrees).toEqual(original);
    expect(saves[1]!.expectedWorktrees).toEqual({ ...original, checkoutMode: "sparse" });
    expect((await api<StudioSettings>("GET", "/api/settings")).worktrees).toEqual({
      ...original, checkoutMode: "sparse", cleanup: { ...original.cleanup, deleteOnSessionDelete: true },
    });
  } finally { await studio.close(); }
});

test("快速新任务重载已选按需检出的主控草稿，等到设置就绪才提交显式独立树", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  try {
    const { page, api } = studio;
    const repo = studio.workspace("lead-load");
    createRepo(repo);
    const ws = await api<Workspace>("POST", "/api/workspaces", { path: repo });
    const topic = await api<Topic>("POST", "/api/topics", { title: "检出验证", workspaceIds: [ws.id] });
    let unavailable = true;
    await page.route("**/api/settings", route => route.request().method() === "GET" && unavailable ? route.abort() : route.continue());
    await page.evaluate(draft => localStorage.setItem("amo.taskDraft", JSON.stringify(draft)), {
      projectId: ws.id, topicId: topic.id, localLead: true, leadWorktree: true, leadCheckoutMode: "sparse",
      text: "检查资料", pick: { profileId: "codex-mock", model: null },
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("host-status")).toHaveText("Host 运行中");
    await page.keyboard.press("Control+N");
    const quick = page.getByRole("dialog", { name: "快速新任务" });
    const start = quick.getByRole("button", { name: "开始", exact: true });
    await expect(quick.getByTestId("quick-lead")).toBeChecked();
    await expect(start).toBeDisabled();
    unavailable = false;
    await quick.getByRole("button", { name: "重新读取" }).click();
    await expect(start).toBeEnabled();
    const sent = page.waitForRequest(req => req.method() === "POST" && new URL(req.url()).pathname === "/api/tasks");
    await start.click();
    expect((await sent).postDataJSON()).toMatchObject({ workspaceId: ws.id, leadWorktree: true, leadCheckoutMode: "sparse" });
    await expect(quick).toHaveCount(0, { timeout: 30_000 });
  } finally { await studio.close(); }
});

test("快速栏展开普通独立树与主控切分支草稿，未提交分支可改用有效本地分支建树", async () => {
  const studio = await launchStudio({ taskSidebar: false });
  try {
    const { page, api } = studio;
    const repo = studio.workspace("branch-draft");
    createRepo(repo);
    const ws = await api<Workspace>("POST", "/api/workspaces", { path: repo });
    const topic = await api<Topic>("POST", "/api/topics", { title: "草稿恢复", workspaceIds: [ws.id] });
    const pick = { profileId: "codex-mock", model: null };
    await page.evaluate(draft => localStorage.setItem("amo.taskDraft", JSON.stringify(draft)), { pick, projectId: ws.id, text: "普通任务" });
    await page.getByRole("button", { name: "+ 新任务", exact: true }).click();
    const open = page.getByTestId("draft-worktree-open");
    const dialog = page.getByTestId("draft-worktree-dialog");
    await open.click();
    await dialog.getByRole("switch", { name: "新建工作树" }).check();
    await dialog.getByRole("radio", { name: "按需检出" }).check();
    await dialog.getByRole("button", { name: "应用" }).click();
    const expand = async () => {
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(page.getByTestId("host-status")).toHaveText("Host 运行中");
      await page.keyboard.press("Control+N");
      await expect(page.getByRole("dialog", { name: "快速新任务" })).toHaveCount(0);
      await expect(open).toBeVisible();
    };
    await expand();
    await expect(open).toContainText("稀疏工作树 · main");
    await open.click();
    await expect(dialog.getByRole("radio", { name: "按需检出" })).toBeChecked();
    await dialog.getByRole("button", { name: "取消" }).click();

    execFileSync("git", ["switch", "--orphan", "empty"], { cwd: repo, windowsHide: true });
    await page.evaluate(draft => localStorage.setItem("amo.taskDraft", JSON.stringify(draft)), {
      pick, projectId: ws.id, text: "协调项目", topicId: topic.id, localLead: true, leadWorktree: false, leadBranch: "main",
    });
    await expand();
    await expect(open).toHaveAttribute("title", "main · 项目原目录");
    await open.click();
    await expect(dialog.getByRole("radio", { name: "main", exact: true })).toBeChecked();
    await dialog.getByTestId("draft-lead-worktree").check();
    await expect(dialog.getByRole("radio", { name: "跟随设置" })).toBeChecked();
    await dialog.getByRole("button", { name: "应用" }).click();
    await expect(open).toHaveAttribute("aria-pressed", "true");
    const sent = page.waitForRequest(req => req.method() === "POST" && new URL(req.url()).pathname === "/api/tasks");
    await page.getByTestId("draft-start").click();
    expect((await sent).postDataJSON()).toMatchObject({ workspaceId: ws.id, leadWorktree: true, leadBranch: "main" });
    await expect(page.getByTestId("msg-agent").last()).toHaveText("MOCK: 协调项目", { timeout: 30_000 });
    const state = await api<StateSnapshot>("GET", "/api/state");
    const task = state.tasks.find(t => t.workspaceId === ws.id && t.lead && t.title === "协调项目")!;
    const cwd = state.sessions.find(s => s.taskId === task.id)!.cwd;
    expect(cwd).toBeTruthy();
    expect(cwd).not.toBe(repo);
    expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: cwd!, windowsHide: true, encoding: "utf8" }).trim())
      .toBe(execFileSync("git", ["rev-parse", "refs/heads/main"], { cwd: repo, windowsHide: true, encoding: "utf8" }).trim());
    expect(execFileSync("git", ["branch", "--show-current"], { cwd: repo, windowsHide: true, encoding: "utf8" }).trim()).toBe("empty");
  } finally { await studio.close(); }
});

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
    const mode = panel.getByRole("radiogroup", { name: "默认检出方式" });
    await expect(mode.getByRole("radio")).toHaveCount(2);
    await expect(mode.getByRole("radio", { name: "完整检出" })).toBeChecked();
    await mode.getByRole("radio", { name: "按需检出" }).check();
    await expect(mode.getByRole("radio", { name: "按需检出" })).toBeEnabled();
    await screenshot(app, "studio", "checkout-mode-global", page);
    await scope.selectOption(workspace.id);
    await expect(mode.getByRole("radio", { name: "跟随全局" })).toBeChecked();
    await expect(panel).toContainText("当前为按需检出");
    await mode.getByRole("radio", { name: "完整检出" }).check();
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
    await expect(mode.getByRole("radio", { name: "按需检出" })).toBeChecked();
    await scope.selectOption(workspace.id);
    await expect(mode.getByRole("radio", { name: "完整检出" })).toBeChecked();
    await screenshot(app, "studio", "sparse-worktree-project-settings", page);
    await edit.click();
    await expect(editor.getByLabel("文件组路径 1")).toHaveValue("libs/money\nservices/pay/src\nservices/pay/tests");
    await editor.getByRole("button", { name: "移除文件组 1" }).click();
    await editor.getByRole("button", { name: "取消" }).click();
    await settings.getByRole("button", { name: "关闭设置" }).click();
    const stored = await studio.api<StudioSettings>("GET", "/api/settings");
    expect(stored.worktrees?.checkoutMode).toBe("sparse");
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
    const select = dialog.getByRole("radiogroup", { name: "检出方式" });
    await expect(select.getByRole("radio", { name: "跟随设置" })).toBeChecked();
    await expect(dialog).toContainText("项目默认为完整检出");
    await select.getByRole("radio", { name: "按需检出" }).check();
    await expect(dialog).toContainText("另含项目指定的 2 条路径");
    await screenshot(app, "studio", "sparse-worktree-draft-override", page);
    await dialog.getByRole("button", { name: "应用" }).click();
    await open.click();
    await expect(select.getByRole("radio", { name: "按需检出" })).toBeChecked();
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
