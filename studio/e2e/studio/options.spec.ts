import { selectSettingsPage } from "../support/settings.js";
import { expect, test } from "@playwright/test";
import type { ProfileChoices, Session, SessionItem, StateSnapshot, StudioSettings, Task, Topic, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

// 型号 / 思考强度 / 权限: chosen for a new task, switched inside a session (panel or a 常用预设 chip), and each choice
// reaches the model request (Codex sends model and reasoning effort with every turn).

let studio: Studio | undefined;

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

type ResponsesBody = { model?: string; reasoning?: { effort?: string } };

test("a dispatched worker keeps card permissions while a manually linked task follows the project", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("roles") });
  const topic = await studio.api<Topic>("POST", "/api/topics", { title: "权限归属", workspaceIds: [ws.id] });
  const plan = { summary: "审核", tasks: [{ title: "只读复核", permission: "read-only", firstMessage: "检查" }] };
  const { task: lead } = await studio.api<{ task: Task }>("POST", "/api/tasks", {
    title: "本地带队", workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local", leadWorktree: false,
    firstSession: { profileId: "codex-mock", text: "[[mcp: task_plan_propose " + JSON.stringify(plan) + "]]" },
  });
  const state = () => studio!.api<StateSnapshot>("GET", "/api/state");
  const worker = async () => (await state()).tasks.find(t => t.managerTaskId === lead.id && t.title === "只读复核");
  await expect.poll(worker, { timeout: 20_000 }).toMatchObject({ dispatchPermission: "read-only" });
  const id = (await worker())!.id;
  await expect.poll(async () => (await state()).sessions.find(s => s.taskId === id)?.status).toBe("idle");
  await studio.api("PUT", "/api/execution-policy", { expected: { projects: [] }, value: { defaultMode: "standard", projects: [] } });
  const { task: linked } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "手动挂靠", workspaceId: ws.id, topicId: topic.id, managerTaskId: lead.id });
  await page.getByTestId("scope-topic-" + topic.title).click();
  await page.getByTestId("board-fold-leads").uncheck();
  const open = (taskId: string) => page.locator(`[data-testid="task-card"][data-task-id="${taskId}"]`).click();
  await open(linked.id);
  const form = page.getByTestId("new-session-card");
  await expect(form.getByLabel("权限", { exact: true }).locator("option:checked")).toHaveText("跟随 · 标准开发");
  await page.getByRole("button", { name: "返回看板", exact: true }).click();
  await open(id);
  await page.getByTestId("new-session-toggle").click();
  await expect(form.getByTestId("dispatch-permission")).toHaveText("按本卡设置 · 只读");
  await expect(form.getByLabel("权限", { exact: true })).toHaveCount(0);
});

test("a channel or preset change keeps a personal read-only selection inside full project access", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("permission-limit") });
  const value = { defaultMode: "full", projects: [] };
  const { revision } = await studio.api<{ revision: string }>("POST", "/api/execution-policy/preview", { value });
  await studio.api("PUT", "/api/execution-policy", { expected: { projects: [] }, value, revision });
  await studio.api("PUT", "/api/settings", { presets: [{ name: "更换渠道", profileId: "claude-mock", options: { permission: "bypassPermissions", effort: "high" } }] });
  const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "保留只读", workspaceId: ws.id, firstMessage: "查看项目" });
  await page.getByTestId("task-card").filter({ hasText: task.title }).click();
  const form = page.getByTestId("new-session-card");
  const picker = form.getByLabel("权限", { exact: true });
  await expect(picker.locator("option:checked")).toHaveText("跟随 · 完全访问");
  await picker.selectOption("read-only");
  await form.getByTestId("all-models").click();
  await form.getByTestId("model-drawer").getByRole("group", { name: "Mock 模型", exact: true }).getByRole("button", { name: "Mock Model", exact: true }).click();
  await expect(picker).toHaveValue("read-only");
  await form.getByTestId("preset-chip").filter({ hasText: "更换渠道" }).click();
  await expect(picker).toHaveValue("read-only");
  await expect(picker.locator("option:checked")).toHaveText("只读");
  await form.getByRole("button", { name: "开始新会话" }).click();
  const current = async (): Promise<Session | undefined> => (await studio!.api<StateSnapshot>("GET", "/api/state")).sessions.find(s => s.taskId === task.id);
  await expect.poll(current).toMatchObject({ profileId: "claude-mock", options: { permission: "plan", executionMode: "read-only", executionPin: "read-only" } });
  await expect(page.getByTestId("switch-permission")).toContainText("只读");
});

test("a read-only project disables wider session choices and ignores a saved full-access preset", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("read-only") });
  const value = { defaultMode: "full", projects: [{ workspaceId: ws.id, path: ws.path, mode: "read-only" }] };
  const { revision } = await studio.api<{ revision: string }>("POST", "/api/execution-policy/preview", { value });
  await studio.api("PUT", "/api/execution-policy", { expected: { projects: [] }, value, revision });
  await studio.api("PUT", "/api/settings", { modelPrefs: { "codex-mock": { permission: "full-auto", effort: "low" } },
    presets: [{ name: "旧预设", profileId: "codex-mock", options: { permission: "full-auto", effort: "high" } }] });
  const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "模型跟随项目", workspaceId: ws.id, firstMessage: "核查" });
  await page.getByTestId("task-card").filter({ hasText: task.title }).click();
  const form = page.getByTestId("new-session-card");
  await form.getByTestId("preset-chip").click();
  const picker = form.getByLabel("权限", { exact: true });
  await expect(picker.locator("option:checked")).toHaveText("跟随 · 只读");
  await expect(picker.locator("option:not(:disabled)")).toHaveText(["跟随 · 只读"]);
  await expect(picker.locator("option:disabled")).toHaveText(["标准开发", "完全访问"]);
  await form.getByRole("button", { name: "开始新会话" }).click();
  const toggle = page.getByTestId("switch-permission");
  await expect(toggle).toContainText("只读");
  await toggle.click();
  const dialog = page.getByTestId("task-execution-setting-dialog");
  await expect(dialog.getByTestId("task-execution-summary")).toContainText("任务权限：只读");
  await expect(dialog.getByTestId("task-exec-choice-read-only")).toBeChecked();
  await expect(dialog.getByTestId("task-exec-choice-read-only")).toHaveAccessibleName(/不能改文件/);
  await expect(dialog.getByTestId("task-exec-save")).toBeDisabled();
  await expect(dialog.getByTestId("task-exec-session-only")).toHaveCount(0);
  await screenshot(app, "studio", "model-project-read-only", page);
});

test("model, effort and permissions: new task, presets, switching inside a session", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const mock = studio.mock!;
  await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  await studio.api("PUT", "/api/execution-policy", { expected: { projects: [] }, value: { defaultMode: "standard", projects: [] } });
  const lastBody = (text: string) => mock.requests.filter((r) => r.lastUserText === text).at(-1)?.body as ResponsesBody | undefined;

  // The preset carries the desired effort only.
  await page.getByRole("button", { name: "设置" }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await selectSettingsPage(dialog, "模型与渠道");
  await dialog.getByTestId("models-nav-presets").click();
  const presets = dialog.getByRole("region", { name: "常用预设" });
  await presets.getByLabel("预设名称").fill("快速回复");
  await presets.getByLabel("预设的模型").selectOption("codex-mock");
  await presets.getByLabel("思考强度").selectOption("low");
  await expect(presets.getByLabel("权限")).toHaveCount(0);
  await expect(presets).not.toContainText(/权限|统一设置/);
  await presets.getByRole("button", { name: "添加预设" }).click();
  await expect(presets.getByTestId("preset-row")).toContainText("快速回复");
  await expect(presets.getByTestId("preset-row")).toContainText("低");
  await presets.evaluate((el) => el.scrollIntoView());
  await screenshot(app, "studio", "model-presets", page);
  await screenshot(app, "stage-9", "options-presets", page);
  await page.keyboard.press("Escape");

  // New task with the highest effort: one click on the last bar.
  await page.getByRole("button", { name: "+ 新任务" }).click();
  await page.getByTestId("all-models").click();
  await page.getByTestId("model-drawer").getByRole("group", { name: "Mock 模型", exact: true }).getByRole("button", { name: "Mock Model", exact: true }).click();
  await page.getByTestId("effort").click();
  await page.getByRole("slider", { name: "推理强度" }).press("End");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("preset-chip")).toHaveText("快速回复");
  await screenshot(app, "stage-9", "options-newtask", page);
  await page.getByLabel("第一句话").fill("first effort");
  await page.getByRole("button", { name: "开始" }).click();
  await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK: first effort", { timeout: 60_000 });
  expect(lastBody("first effort")?.reasoning?.effort).toBe("max");
  // Codex's own instructions only: Studio adds none.
  expect(JSON.stringify(lastBody("first effort"))).not.toContain("You are running inside AMO Studio");
  const summary = page.getByTestId("session-options");
  await expect(summary).toContainText("最高");
  const permission = summary.getByTestId("switch-permission");
  await expect(permission).toHaveText("标准开发");

  // Changing the model preset preserves the current authority. Only a separate personal action changes it.
  await page.getByTestId("preset-chip").filter({ hasText: "快速回复" }).click();
  await expect(page.getByTestId("preset-chip").filter({ hasText: "快速回复" })).toHaveAttribute("aria-pressed", "true");
  await expect(permission).toHaveText("标准开发");
  await permission.click();
  const access = page.getByTestId("task-execution-setting-dialog");
  await expect(access.getByTestId("task-exec-choice-standard")).toBeChecked();
  await access.getByTestId("task-exec-choice-full").check();
  await access.getByTestId("task-exec-save").click();
  await expect(page.getByRole("alertdialog")).toContainText("标准开发 → 完全访问");
  await page.getByTestId("confirm-action").click();
  await expect(access.getByTestId("task-execution-summary")).toContainText("任务权限：完全访问");
  await access.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(permission).toHaveText("完全访问 · 例外可写");
  const composer = page.getByLabel("输入消息");
  await composer.fill("[[shell: cmd /c echo auto-run]]");
  await composer.press("Enter");
  await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK-DONE", { timeout: 60_000 });
  await expect(page.locator('[data-testid="approval"]')).toHaveCount(0);
  expect(lastBody("[[shell: cmd /c echo auto-run]]")?.reasoning?.effort).toBe("low");

  // Crossing several detents previews them; only releasing the slider writes a session option.
  const effortWrites: Array<string | null> = [];
  page.on("request", request => {
    if (request.method() === "PATCH" && request.url().endsWith("/options")) effortWrites.push(request.postDataJSON().effort);
  });
  await summary.getByTestId("effort").click();
  const slider = page.getByRole("slider", { name: "推理强度" });
  const box = (await slider.boundingBox())!;
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + 15, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 15, y, { steps: 6 });
  await expect(slider).toHaveAttribute("aria-valuetext", "最高");
  await expect(summary.getByTestId("effort-label")).toHaveText("最高");
  await page.mouse.move(box.x + box.width / 2, y, { steps: 4 });
  await expect(slider).toHaveAttribute("aria-valuetext", "高");
  expect(effortWrites).toEqual([]);
  await page.mouse.up();
  await expect(summary.getByTestId("effort-label")).toHaveText("高");
  expect(effortWrites).toEqual(["high"]);
  await expect(slider).toBeFocused();
  await page.keyboard.press("Escape");
  await permission.click();
  await expect(access.getByTestId("task-exec-choice-full")).toBeChecked();
  await screenshot(app, "stage-9", "options-panel", page);
  await access.getByTestId("task-exec-choice-standard").check();
  await access.getByTestId("task-exec-session-only").click();
  await expect(access).toHaveCount(0);
  await expect(permission).toHaveText("标准开发 · 例外可写");
  await permission.click();
  await expect(access.getByTestId("task-exec-choice-full")).toBeChecked();
  await expect(access.getByTestId("session-execution-limit")).toContainText("本会话已单独收紧 · 标准开发");
  await access.getByRole("button", { name: "关闭", exact: true }).click();
  await composer.fill("after switching");
  await composer.press("Enter");
  await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK: after switching", { timeout: 60_000 });
  expect(lastBody("after switching")?.reasoning?.effort).toBe("high");
  const conversation = (await studio.api<StateSnapshot>("GET", "/api/state")).sessions.find(s => s.profileId === "codex-mock" && s.kind === "main")!;
  expect(conversation.options.executionPin).toBe("standard");
  const turns = (await studio.api<SessionItem[]>("GET", `/api/sessions/${conversation.id}/items`)).filter(i => i.type === "turn");
  expect(turns.map(i => i.request?.execution?.verified && i.request.execution.mode)).toEqual(["standard", "full", "standard"]);
  await summary.getByTestId("effort").click();
  await page.getByRole("button", { name: "恢复模型默认推理强度" }).click();
  await expect.poll(() => effortWrites.at(-1)).toBeNull();
  await expect(page.getByRole("button", { name: "恢复模型默认推理强度" })).toBeDisabled();
});

test("Fast (stage 13): a Codex model with a fast tier runs at it from the next turn, off again on a click", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const mock = studio.mock!;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const lastBody = (text: string) => mock.requests.filter((r) => r.lastUserText === text).at(-1)?.body as Record<string, unknown> | undefined;
  await studio.api("POST", "/api/tasks", { title: "Fast", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: "standard speed" } });
  await page.getByTestId("task-card").first().click();
  await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK: standard speed", { timeout: 60_000 });
  expect(lastBody("standard speed")?.service_tier).toBeUndefined();

  const summary = page.getByTestId("session-options");
  const fast = summary.getByTestId("effort-fast");
  await expect(fast).toHaveAttribute("aria-pressed", "false");
  await expect(fast).toHaveAttribute("title", /2x speed, increased usage/);
  const effort = summary.getByTestId("effort");
  const triggerBolt = effort.locator(".effort-trigger-bolt");
  const effortColor = await effort.evaluate(el => getComputedStyle(el).color);
  await expect(triggerBolt).toHaveCSS("stroke", effortColor);
  await effort.click();
  const bolt = page.getByRole("dialog", { name: "选择推理强度" }).getByRole("button", { name: "Fast 加速" });
  await bolt.click();
  await expect(bolt).toHaveAttribute("aria-pressed", "true");
  const fastColor = await bolt.locator("svg path").evaluate(el => getComputedStyle(el).fill);
  await expect(triggerBolt).toHaveCSS("stroke", fastColor);
  await page.keyboard.press("Escape");
  await expect(triggerBolt).toHaveCSS("stroke", fastColor);
  await expect(fast).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("options-note")).toContainText("Fast 已开，下一轮生效");
  await screenshot(app, "stage-13", "S13-C-fast", page);
  const composer = page.getByLabel("输入消息");
  await composer.fill("fast please");
  await composer.press("Enter");
  await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK: fast please", { timeout: 60_000 });
  expect(lastBody("fast please")?.service_tier).toBe("priority");

  await effort.click();
  await fast.click();
  await page.keyboard.press("Escape");
  await expect(fast).toHaveAttribute("aria-pressed", "false");
  await expect(triggerBolt).toHaveCSS("stroke", effortColor);
  await composer.fill("standard again");
  await composer.press("Enter");
  await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK: standard again", { timeout: 60_000 });
  expect(lastBody("standard again")?.service_tier ?? "default").toBe("default");
});

test("Claude sessions offer Claude Code's models, efforts and permission modes", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const { session } = await studio.api<{ session: Session }>("POST", "/api/tasks", { title: "Claude 选项", workspaceId: ws.id, firstSession: { profileId: "claude-mock", text: "hello", options: { effort: "high", permission: "plan" } } });
  await page.getByTestId("task-card").first().click();
  await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK: hello", { timeout: 60_000 });
  const summary = page.getByTestId("session-options");
  await expect(summary).toContainText("高");
  expect(session.options.permission).toBe("plan");
  await expect(summary.getByTestId("switch-permission")).toHaveText("只读");
  // Claude Code offers five slider positions.
  await summary.getByTestId("effort").click();
  await expect(page.getByRole("slider", { name: "推理强度" })).toHaveAttribute("max", "4");
  await page.keyboard.press("Escape");
  // Models switch within the same account only.
  await page.getByTestId("switch-model").click();
  const models = page.getByRole("dialog", { name: "换型号" });
  await expect(models.getByRole("group", { name: "型号" }).locator(".mtile-main")).toHaveText(["mock-claude", "mock-claude-b"]);
  await expect(models.getByTestId("cross-runtime-handoff")).toContainText("跨渠道无缝切换");
  await models.getByRole("button", { name: /mock-claude-b/ }).click();
  await expect(summary).toContainText("mock-claude-b");
  await expect(page.getByTestId("options-note")).toContainText("立即生效");
  // The task picker uses the common levels. The Host still supports the legacy native choices.
  await page.getByTestId("switch-permission").click();
  const access = page.getByTestId("task-execution-setting-dialog");
  await expect(access.getByRole("radio")).toHaveCount(3);
  await expect(access.getByTestId("task-exec-choice-read-only")).toBeChecked();
  await expect(access.getByTestId("task-exec-choice-standard")).toBeDisabled();
  await expect(access.getByTestId("task-exec-choice-full")).toBeEnabled();
  await access.getByRole("button", { name: "关闭", exact: true }).click();
  const choices = await studio.api<ProfileChoices>("GET", "/api/profiles/claude-mock/choices");
  expect(choices.permissions.map(p => p.label)).toEqual(["每次询问", "帮我审批", "自动接受编辑", "只做计划", "全部允许"]);
  await studio.api("PATCH", `/api/sessions/${session.id}/options`, { permission: "acceptEdits" });
  await expect(summary).toContainText("自动接受编辑");
  expect(studio.claudeMock!.requests.filter((r) => r.lastUserText === "hello" && r.tools.length).at(-1)?.body).toMatchObject({ output_config: { effort: "high" } });
});

test("设置 → 模型: models in the person's order and effort follow channel preferences while permissions follow the project", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const mock = studio.claudeMock!;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });

  await page.getByRole("button", { name: "设置" }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await selectSettingsPage(dialog, "模型与渠道");
  await dialog.locator('[data-testid="channel-nav"][data-id="claude-mock"]').click();
  const section = dialog.getByRole("region", { name: "型号顺序和默认" });
  const rows = section.getByTestId("model-order-row");
  await expect(rows.locator(".model-order-name")).toHaveText(["mock-claude", "mock-claude-b"]);

  // Reorder (the keyboard way of the drag), then make the second one the default.
  await rows.first().focus();
  await page.keyboard.press("Alt+ArrowDown");
  await expect(rows.locator(".model-order-name")).toHaveText(["mock-claude-b", "mock-claude"]);
  await rows.nth(1).dragTo(rows.nth(0), { targetPosition: { x: 20, y: 2 } });
  await expect(rows.locator(".model-order-name")).toHaveText(["mock-claude", "mock-claude-b"]);
  await rows.nth(1).getByRole("button", { name: "设为默认" }).click();
  await expect(rows.nth(1).getByRole("button", { name: "默认" })).toHaveAttribute("aria-pressed", "true");
  await section.getByLabel("默认思考强度").selectOption("high");
  await expect(section.getByLabel("默认权限")).toHaveCount(0);
  await expect.poll(async () => (await studio!.api<{ modelPrefs: Record<string, unknown> }>("GET", "/api/settings")).modelPrefs["claude-mock"]).toEqual({ order: ["mock-claude", "mock-claude-b"], model: "mock-claude-b", effort: "high" });
  await studio.api("PUT", "/api/execution-policy", { expected: { projects: [] }, value: { defaultMode: "standard", projects: [{ workspaceId: ws.id, path: ws.path, mode: "read-only" }] } });
  await expect(section).not.toContainText(/执行权限|统一设置|全局默认|项目设置优先/);
  await section.getByLabel("默认思考强度").scrollIntoViewIfNeeded();
  await screenshot(app, "studio", "model-defaults-claude", page);
  await screenshot(app, "stage-12", "S12-J-model-defaults", page);
  await selectSettingsPage(dialog, "执行权限");
  await expect(dialog.getByTestId("execution-settings")).toBeVisible();
  await page.keyboard.press("Escape");

  // A new session with nothing chosen gets them, and says which model it runs by name.
  await studio.api("POST", "/api/tasks", { title: "默认选项", workspaceId: ws.id, firstSession: { profileId: "claude-mock", text: "defaults please" } });
  await page.getByTestId("task-card").first().click();
  await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK: defaults please", { timeout: 60_000 });
  await expect(page.getByTestId("thread-model")).toHaveText("Mock Claude · mock-claude-b");
  const summary = page.getByTestId("session-options");
  await expect(summary).toContainText("mock-claude-b");
  await expect(summary).toContainText("只读");
  const body = mock.requests.filter((r) => r.lastUserText === "defaults please" && r.tools.length).at(-1)!.body as Record<string, unknown>;
  expect(body).toMatchObject({ model: "mock-claude-b", output_config: { effort: "high" } });
});

test("设置 → 模型: hide a model from pickers, keep existing sessions and restore it", async () => {
  studio = await launchStudio();
  const { page, app } = studio;
  const profileId = "claude-mock";
  const original = "mock-claude";
  const replacement = "mock-claude-b";
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  await studio.api("POST", "/api/tasks", { title: "已有会话", workspaceId: ws.id, firstSession: { profileId, text: "before hiding" } });
  await page.getByTestId("task-card").filter({ hasText: "已有会话" }).click();
  await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK: before hiding", { timeout: 60_000 });
  await studio.api("PUT", "/api/settings", {
    quickModels: [{ profileId, model: original }],
    presets: [{ name: "原型号预设", profileId, options: { model: original } }],
  });
  const openModels = async () => {
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    await selectSettingsPage(dialog, "模型与渠道");
    await dialog.locator('[data-testid="channel-nav"][data-id="claude-mock"]').click();
    return dialog.getByRole("region", { name: "型号顺序和默认" });
  };
  const section = await openModels();
  const rows = section.getByTestId("model-order-row");
  const show = section.getByRole("button", { name: `显示 ${original}`, exact: true });
  const hide = () => section.getByRole("button", { name: `隐藏 ${original}`, exact: true });
  await expect(rows.locator(".model-order-name")).toHaveText([original, replacement]);
  await hide().click();
  const archive = section.locator("summary");
  await expect(show).toBeHidden();
  await archive.click();
  await expect(show).toBeVisible();
  await expect(rows.locator(".model-order-name")).toHaveText([replacement]);
  await expect(rows.getByRole("button", { name: "默认", exact: true })).toBeVisible();
  await expect(rows.getByRole("button", { name: `隐藏 ${replacement}`, exact: true })).toBeDisabled();
  const saved = await studio.api<StudioSettings>("GET", "/api/settings");
  expect(saved.modelPrefs[profileId]?.hidden).toEqual([original]);
  expect(saved.quickModels).toContainEqual({ profileId, model: original });
  expect(saved.presets.some((p) => p.name === "原型号预设")).toBe(true);
  await show.scrollIntoViewIfNeeded();
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await screenshot(app, "studio", "model-visibility-dark", page);
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await screenshot(app, "studio", "model-visibility-light", page);
  await page.keyboard.press("Escape");

  await expect(page.getByTestId("switch-model").locator("span").last()).toHaveText(original);
  await page.getByTestId("switch-model").click();
  await expect(page.getByRole("group", { name: "型号", exact: true }).locator(".mtile-main")).toHaveText([replacement]);
  await expect(page.getByTestId("preset-chip").filter({ hasText: "原型号预设" })).toHaveCount(0);
  const composer = page.getByLabel("输入消息");
  await composer.fill("continue after hiding");
  await composer.press("Enter");
  await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK: continue after hiding", { timeout: 60_000 });
  const lastModel = (message: string) => studio!.claudeMock!.requests.filter((r) => r.lastUserText === message && r.tools.length).at(-1)?.body.model;
  expect(lastModel("continue after hiding")).toBe(original);

  await page.getByRole("button", { name: "+ 新任务", exact: true }).click();
  await page.getByTestId("all-models").click();
  await expect(page.getByTestId("preset-chip").filter({ hasText: "原型号预设" })).toHaveCount(0);
  await page.getByTestId("model-drawer").getByRole("tab", { name: "Mock Claude", exact: true }).click();
  const account = page.getByTestId("model-drawer").getByRole("group", { name: "Mock Claude", exact: true });
  await expect(account.getByRole("button")).toHaveCount(1);
  await expect(account.getByRole("button")).toHaveAccessibleName(replacement);
  await account.getByRole("button", { name: replacement, exact: true }).click();
  await page.getByLabel("第一句话").fill("after hiding");
  await page.getByTestId("draft-start").click();
  await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK: after hiding", { timeout: 60_000 });
  expect(lastModel("after hiding")).toBe(replacement);

  await page.reload();
  await openModels();
  await archive.click();
  await expect(show).toBeVisible();
  await show.click();
  await expect(hide()).toBeEnabled();
  const choices = await studio.api<ProfileChoices>("GET", `/api/profiles/${profileId}/choices`);
  expect(choices.models.map((m) => m.id)).toEqual([original, replacement]);
  expect(choices.models.find((m) => m.isDefault)?.id).toBe(original);
  expect(choices.hiddenModels).toBeUndefined();
});
