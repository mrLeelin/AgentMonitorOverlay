import { expect, test } from "@playwright/test";
import { defaultScript } from "@amo-studio/testkit";
import type { ExecutionBatch, Session, StudioSettings, Task, Topic, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";
import { firstSession, snapshot } from "../support/bot-lead-local.js";
import { selectSettingsPage } from "../support/settings.js";

test("execution permissions keep main, review and future cards distinct and restore the same conversation", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("SuperCards") });
    const topic = await studio.api<Topic>("POST", "/api/topics", { title: "本地项目", workspaceIds: [ws.id] });
    const plan = { summary: "验证项目", tasks: [
      { title: "大厅开发", permission: "workspace-write", firstMessage: "开发", networkAccess: true },
      { title: "原型复测", permission: "workspace-write", firstMessage: "复测" },
      { title: "独立审核", permission: "read-only", firstMessage: "核对" },
    ] };
    const { task } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
      title: "卡牌对战", workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local", leadWorktree: false,
      firstSession: { profileId: "codex-mock", text: "[[mcp: task_plan_propose " + JSON.stringify(plan) + "]]" },
    });
    const children = async () => (await snapshot(studio)).tasks.filter(t => t.managerTaskId === task.id);
    await expect.poll(async () => (await children()).length, { timeout: 20_000 }).toBe(3);
    const worker = (await children()).find(c => c.title === "大厅开发")!;
    const prev = await firstSession(studio, worker.id);
    const access = () => studio.api<ExecutionBatch>("GET", "/api/tasks/" + task.id + "/execution");
    await expect.poll(async () => (await access()).cards.filter(c => !c.busy && !c.blocked).length).toBe(2);
    await expect(page.getByRole("button", { name: "前往处理", exact: true })).toHaveCount(0, { timeout: 16_000 });
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    await selectSettingsPage(settings, "执行权限");
    const scope = settings.getByLabel("执行权限范围");
    await scope.selectOption(ws.id);
    await expect(settings.getByTestId("execution-lead-details")).not.toHaveAttribute("open", "");
    await settings.getByTestId("execution-mode-full").click();
    await page.getByRole("button", { name: "取消", exact: true }).last().click();
    await expect(settings.getByTestId("execution-mode-full")).toHaveAttribute("aria-pressed", "false");
    await settings.getByTestId("execution-mode-standard").click();
    await expect.poll(async () => (await studio.api<StudioSettings>("GET", "/api/settings")).executionPolicy?.projects[0]?.mode).toBe("standard");
    await screenshot(studio.app, "studio", "execution-settings-simple", page);
    await settings.getByText("已有任务怎么改？").click();
    await settings.getByRole("button", { name: "卡牌对战", exact: true }).click();
    const modal = page.getByTestId("execution-dialog");
    await expect(modal.getByRole("checkbox", { name: /独立审核/ })).toBeDisabled();
    const future = modal.getByRole("checkbox", { name: /以后新派/ });
    await future.check();
    await modal.getByRole("button", { name: "选中未固定卡" }).click();
    await expect(future).toBeChecked();
    await future.uncheck();
    await modal.getByLabel("调整为").selectOption("full");
    await screenshot(studio.app, "studio", "execution-current-cards", page);
    await modal.getByText("预览变更").click();
    await expect(page.getByRole("alertdialog")).toContainText("沙箱断网");
    await screenshot(studio.app, "studio", "execution-change-preview", page);
    await page.getByTestId("confirm-action").click();
    await expect.poll(async () => (await access()).cards.filter(c => c.mode === "full").length).toBe(2);
    expect((await access()).future).toBeUndefined();
    expect((await firstSession(studio, worker.id)).runtimeRef).toBe(prev.runtimeRef);
    await modal.getByText("撤销最近一批").click();
    await page.getByTestId("confirm-action").click();
    await expect.poll(async () => (await access()).cards.filter(c => c.mode === "limited").length).toBe(2);
    await modal.getByRole("button", { name: "关闭" }).click();
    await page.keyboard.press("Escape");
    await studio.api("POST", "/api/sessions/" + prev.id + "/messages", { text: "继续" });
    await expect.poll(async () => (await firstSession(studio, worker.id)).status).toBe("idle");
    expect((await firstSession(studio, worker.id)).runtimeRef).toBe(prev.runtimeRef);
  } finally { await studio.close(); }
});

test("execution permissions let the original worker ask for one command while its sibling stays restricted", async () => {
  const studio = await launchStudio({ mockScript: req => {
    if (req.afterToolOutput || !req.lastUserText.includes("[[check-once]]")) return defaultScript(req);
    const command = "cmd /c echo studio-once";
    const exec = req.tools.includes("exec_command");
    return { kind: "function_call", name: exec ? "exec_command" : "shell_command", arguments: {
      ...(exec ? { cmd: command } : { command }), sandbox_permissions: "require_escalated", justification: "验证这条命令的审批",
    } };
  } });
  try {
    const { page } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("Gameplay") });
    const topic = await studio.api<Topic>("POST", "/api/topics", { title: "执行验证", workspaceIds: [ws.id] });
    const plan = { summary: "验证", tasks: ["浏览器交互", "静态检查"].map(title => ({ title, permission: "workspace-write", firstMessage: "准备 " + title })) };
    const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", {
      title: "本地验收", workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local", leadWorktree: false,
      firstSession: { profileId: "codex-mock", text: "[[mcp: task_plan_propose " + JSON.stringify(plan) + "]]" },
    });
    const view = () => studio.api<ExecutionBatch>("GET", "/api/tasks/" + task.id + "/execution");
    await expect.poll(async () => (await view()).cards.filter(c => !c.busy && !c.blocked).length, { timeout: 20_000 }).toBe(2);
    const worker = (await view()).cards.find(c => c.title === "浏览器交互")!;
    const before = await firstSession(studio, worker.id);
    await page.getByTestId("scope-topic-" + topic.title).click();
    await page.getByTestId("board-fold-leads").uncheck();
    await page.getByTestId("task-card").filter({ hasText: worker.title }).click();
    const toggle = page.getByTestId("switch-permission");
    await expect(toggle).toContainText("仅限工作目录");
    await expect(page.locator(".status-line").filter({ has: toggle })).toHaveAttribute("title", /仅限工作目录/);
    await toggle.click();
    const tray = page.getByTestId("options-tray");
    await expect(tray).toContainText("可能无法启动浏览器");
    await tray.getByTestId("execution-open").click();
    const modal = page.getByTestId("execution-dialog");
    await expect(modal.getByRole("checkbox")).toHaveCount(1);
    await expect(modal.getByRole("checkbox", { name: /浏览器交互/ })).toBeChecked();
    await expect(modal.getByLabel("调整为")).toHaveValue("standard");
    await modal.getByText("预览变更").click();
    await page.getByTestId("confirm-action").click();
    await expect(modal).toContainText("已固定");
    await modal.getByRole("button", { name: "关闭" }).click();
    await expect(toggle).toContainText("标准开发");
    expect((await view()).cards.find(c => c.id !== worker.id)?.mode).toBe("limited");
    const ask = () => studio.api("POST", "/api/sessions/" + before.id + "/messages", { text: "[[check-once]]" });
    await expect(page.getByRole("button", { name: "前往处理", exact: true })).toHaveCount(0, { timeout: 16_000 });
    await ask();
    const approval = page.getByTestId("approval").first();
    await expect(approval).toHaveAttribute("data-state", "pending", { timeout: 25_000 });
    await expect(approval).toContainText("studio-once");
    await expect(approval).toContainText("仅批准本次命令及其子进程");
    await screenshot(studio.app, "studio", "execution-once-approval", page);
    await approval.getByRole("button", { name: "批准" }).click();
    await expect(approval).toHaveAttribute("data-state", "accepted");
    await expect.poll(async () => (await firstSession(studio, worker.id)).status).toBe("idle");
    await ask();
    const second = page.getByTestId("approval").nth(1);
    await expect(second).toHaveAttribute("data-state", "pending", { timeout: 25_000 });
    await second.getByRole("button", { name: "拒绝" }).click();
    await expect(second).toHaveAttribute("data-state", "declined");
    await expect.poll(async () => (await firstSession(studio, worker.id)).status).toBe("idle");
    expect((await firstSession(studio, worker.id)).runtimeRef).toBe(before.runtimeRef);
  } finally { await studio.close(); }
});

test("execution permissions show the project choice on both the first session and the next one", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("ProjectDefaults") });
    const expected = (await studio.api<StudioSettings>("GET", "/api/settings")).executionPolicy!;
    await studio.api("PUT", "/api/execution-policy", { expected, value: { projects: [{ workspaceId: ws.id, path: ws.path, mode: "standard" }] } });
    const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "待办开发", workspaceId: ws.id, firstMessage: "按项目权限继续" });
    await page.getByTestId("task-card").filter({ hasText: task.title }).click();
    const card = page.getByTestId("new-session-card");
    const select = card.getByLabel("权限", { exact: true });
    await expect(select.locator("option:checked")).toHaveText("跟随 · 标准开发");
    await select.selectOption("read-only");
    await select.selectOption("");
    await expect(select.locator("option:checked")).toHaveText("跟随 · 标准开发");
    await card.getByRole("button", { name: "开始新会话" }).click();
    const s = await firstSession(studio, task.id);
    expect(s.options).toMatchObject({ executionMode: "standard", permission: "workspace-write" });
    await expect(page.getByTestId("switch-permission")).toContainText("标准开发");
    await page.getByTestId("new-session-toggle").click();
    await expect(page.getByTestId("new-session-popover")).toBeVisible();
    await expect(select.locator("option:checked")).toHaveText("跟随 · 标准开发");
    await select.selectOption("read-only");
    await card.getByRole("button", { name: "开始新会话" }).click();
    const sessions = async () => (await snapshot(studio)).sessions.filter(row => row.taskId === task.id);
    await expect.poll(async () => (await sessions()).length).toBe(2);
    expect((await sessions()).find(row => row.id !== s.id)?.options.permission).toBe("read-only");
    expect((await sessions()).find(row => row.id === s.id)?.options.executionMode).toBe("standard");
  } finally { await studio.close(); }
});

test("execution permissions direct a subordinate lead to the root instead of presenting an empty batch", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("LeadScope") });
    const topic = await studio.api<Topic>("POST", "/api/topics", { title: "管理层级", workspaceIds: [ws.id] });
    const first = { summary: "管理层级", tasks: [{ title: "动画中控", lead: true, firstMessage: "准备动画制作" }] };
    const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", {
      title: "总主控", workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local", leadWorktree: false,
      firstSession: { profileId: "codex-mock", text: "[[mcp: task_plan_propose " + JSON.stringify(first) + "]]" },
    });
    const child = async () => (await snapshot(studio)).tasks.find(t => t.managerTaskId === task.id && t.lead);
    await expect.poll(child, { timeout: 20_000 }).toBeDefined();
    const lead = (await child())!;
    await expect.poll(async () => (await firstSession(studio, lead.id)).status).toBe("idle");
    await page.getByTestId("scope-topic-" + topic.title).click();
    await page.getByTestId("board-fold-leads").uncheck();
    await page.getByTestId("task-card").filter({ hasText: lead.title }).click();
    await page.getByTestId("switch-permission").click();
    const tray = page.getByTestId("options-tray");
    await expect(tray).toContainText("请从总主控调整执行卡");
    await expect(tray.getByTestId("execution-open")).toHaveCount(0);
    await expect(tray.locator(".ptile")).toHaveCount(0);
  } finally { await studio.close(); }
});

test("execution permissions settings list overrides, skip redundant clicks, show following bots and stay clear in light and narrow views", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    const ws1 = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("AlphaGame") });
    const ws2 = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("BetaTool") });
    await studio.api("POST", "/api/bots", {
      name: "前端助手",
      purpose: "仅协调当前临时验证项目",
      memory: "",
      profileId: "codex-mock",
      workspaceId: ws1.id,
      enabled: true,
      assignmentPolicy: { mode: "project", workspaceIds: [ws1.id] },
    });
    const expected = (await studio.api<StudioSettings>("GET", "/api/settings")).executionPolicy!;
    await studio.api("PUT", "/api/execution-policy", {
      expected,
      value: { defaultMode: "standard", projects: [{ workspaceId: ws2.id, path: ws2.path, mode: "read-only" }] },
    });

    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    await selectSettingsPage(settings, "执行权限");

    // Clicking already-active global mode must not open a redundant confirmation dialog.
    await settings.getByTestId("execution-mode-standard").click();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);

    // Overridden projects appear in the global overview and jump straight into project scope.
    const overrides = settings.getByRole("region", { name: "各项目单独设置" });
    await expect(overrides.getByText("BetaTool", { exact: true })).toBeVisible();
    await screenshot(studio.app, "studio", "execution-settings-refactored-dark", page);

    // Confirming global full access lists affected following bots with avatar.
    await settings.getByTestId("execution-mode-full").click();
    const fullDialog = page.getByRole("alertdialog");
    await expect(fullDialog).toContainText("前端助手");
    await expect(fullDialog.locator(".bot-avatar")).toHaveCount(1);
    await fullDialog.getByRole("button", { name: "取消", exact: true }).click();

    // Jump to overridden read-only project via overview button and widen to standard (non-danger confirm).
    await overrides.getByRole("button", { name: "编辑", exact: true }).click();
    await expect(settings.getByLabel("执行权限范围")).toHaveValue(ws2.id);
    await settings.getByTestId("execution-mode-read-only").click();
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await settings.getByTestId("execution-mode-standard").click();
    const widenDialog = page.getByRole("alertdialog");
    await expect(widenDialog.getByTestId("confirm-action")).not.toHaveClass(/btn-danger/);
    await widenDialog.getByRole("button", { name: "取消", exact: true }).click();

    // Light theme & narrow window visual checks.
    await settings.getByLabel("执行权限范围").selectOption("");
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await screenshot(studio.app, "studio", "execution-settings-refactored-light", page);
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await page.setViewportSize({ width: 720, height: 680 });
    await screenshot(studio.app, "studio", "execution-settings-refactored-narrow", page);
  } finally { await studio.close(); }
});

test("task-level read-only, project tightening preview, and one-shot inquiry work end-to-end", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("ReadOnlyFlow") });
    const expected = (await studio.api<StudioSettings>("GET", "/api/settings")).executionPolicy!;
    await studio.api("PUT", "/api/execution-policy", { expected, value: { projects: [{ workspaceId: ws.id, path: ws.path, mode: "standard" }] } });

    // Create a task with a confirmed full-access exception via API and open it.
    const { task, session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
      title: "浏览器验收例外",
      workspaceId: ws.id,
      executionSetting: { mode: "full", confirmElevation: true },
      firstSession: { profileId: "codex-mock", text: "准备验收" },
    });
    await expect.poll(async () => (await firstSession(studio, task.id)).status, { timeout: 20_000 }).toBe("idle");

    await page.getByTestId("task-card").filter({ hasText: task.title }).click();
    await expect(page.getByTestId("switch-permission")).toContainText("例外 · 完全访问");
    await expect(page.getByTestId("send-inquiry")).toBeVisible();
    await screenshot(studio.app, "studio", "task-readonly-exception-bar", page);

    // Open settings and tighten the project to read-only: must show the exception impact list before applying.
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    await selectSettingsPage(settings, "执行权限");
    await settings.getByLabel("执行权限范围").selectOption(ws.id);
    await settings.getByTestId("execution-mode-read-only").click();
    const confirm = page.getByRole("alertdialog");
    await expect(confirm.getByTestId("tighten-exceptions-preview")).toContainText("浏览器验收例外");
    await screenshot(studio.app, "studio", "execution-tighten-preview", page);
    await confirm.getByTestId("confirm-action").click();
    await expect(confirm).toHaveCount(0);
    await page.keyboard.press("Escape");

    // Back in the task: bottom bar shows pending reconfirmation; dialog shows reconfirm banner and task-level choices.
    await expect(page.getByTestId("switch-permission")).toContainText("待重确认");
    await page.getByTestId("switch-permission").click();
    await page.getByTestId("task-execution-setting-open").click();
    const dialog = page.getByTestId("task-execution-setting-dialog");
    await expect(dialog.getByTestId("task-reconfirm-banner")).toBeVisible();
    await screenshot(studio.app, "studio", "task-execution-setting-dialog", page);

    // Switch this task explicitly to read-only.
    await dialog.getByTestId("task-exec-choice-read-only").check();
    await dialog.getByTestId("task-exec-save").click();
    await expect(dialog.getByTestId("task-execution-summary")).toContainText("只读");
    await dialog.getByRole("button", { name: "关闭" }).click();
    await expect(page.getByTestId("switch-permission")).toContainText("任务只读");

    // Send a one-shot read-only inquiry via the composer button.
    const box = page.getByRole("textbox", { name: "输入消息", exact: true });
    await box.fill("只查一下当前进展");
    await page.getByTestId("send-inquiry").click();
    await expect.poll(async () => {
      const items = await studio.api<Array<{ type: string; text?: string; messagePurpose?: string }>>("GET", "/api/sessions/" + session.id + "/items");
      return items.some(i => i.type === "user" && i.text === "只查一下当前进展" && i.messagePurpose === "inquiry");
    }, { timeout: 20_000 }).toBe(true);
    await expect.poll(async () => (await firstSession(studio, task.id)).status, { timeout: 20_000 }).toBe("idle");
  } finally { await studio.close(); }
});
