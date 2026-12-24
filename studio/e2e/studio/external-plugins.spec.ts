import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator } from "@playwright/test";
import type { ExternalManifest, ExternalPackage, ExternalPermission, StateSnapshot, StudioSettings, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, studioRoot, type Studio } from "../support/studio.js";

function example(name: "notebook" | "tasks"): ExternalPackage {
  const dir = join(studioRoot, "plugin-sdk", "examples", name);
  return {
    manifest: JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as ExternalManifest,
    files: { "main.js": readFileSync(join(dir, "main.js"), "utf8") },
  };
}

const first = { heading: "甲组交接", note: "核对文档 <甲> & 附件", count: 1 };
const second = { heading: "乙组清单", note: "复查客户端 02", count: 2 };
const upgraded = { heading: "新版记录", note: "仅保留在第二版", count: 3 };

function upgradeNotebook(pkg: ExternalPackage): ExternalPackage {
  // Change the code too, so observing the panel distinguishes a restored executable from a version label change.
  const source = pkg.files["main.js"].replace('"保存次数"', '"新版保存次数"');
  expect(source).not.toBe(pkg.files["main.js"]);
  return { manifest: { ...pkg.manifest, version: "2.0.0" }, files: { "main.js": source } };
}

async function status(studio: Studio, id: string) {
  const settings = await studio.api<StudioSettings>("GET", "/api/settings");
  return settings.externalPlugins?.find(plugin => plugin.manifest.id === id);
}

async function expectNoModel(studio: Studio) {
  const state = await studio.api<StateSnapshot>("GET", "/api/state");
  expect(state.sessions).toEqual([]);
  expect(studio.mock?.requests).toHaveLength(0);
  expect(studio.claudeMock?.requests).toHaveLength(0);
  return state.tasks;
}

function button(container: Locator, name: string) {
  return container.getByRole("button", { name, exact: true });
}

async function manage(studio: Studio) {
  const { page } = studio;
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await button(dialog, "插件管理").click();
  await button(dialog, "外部插件").click();
  return dialog;
}

async function closeSettings(dialog: Locator) {
  await button(dialog, "关闭设置").click();
  await expect(dialog).toHaveCount(0);
}

const permissions: Record<ExternalPermission, string> = {
  storage: "读写该插件的本机数据",
  tools: "向会话提供只读工具",
  "tasks.read": "读取所选工作区的任务标题和所在列",
  "tasks.create": "提议创建任务，每次需你确认",
  "notifications.send": "在工作台显示通知",
  events: "接收任务变更事件",
};

async function expectView(container: Locator, title: string, labels: string[], values: string[]) {
  const view = container.locator(".external-content");
  await expect(view.locator("strong")).toHaveText(title);
  await expect(view.locator("dt")).toHaveText(labels);
  await expect(view.locator("dd")).toHaveText(values);
  await expect(view).toBeVisible();
}

async function expectNotebook(panel: Locator, entry: typeof first, version = 1) {
  await expectView(panel, entry.heading, ["内容", version === 1 ? "保存次数" : "新版保存次数"], [entry.note, String(entry.count)]);
}

async function expectTodos(studio: Studio, expected: { workspace: Workspace; title: string }[]) {
  const tasks = await expectNoModel(studio);
  expect(tasks.map(({ title, column, workspaceId }) => ({ title, column, workspaceId })))
    .toEqual(expected.map(({ workspace, title }) => ({ title, column: "todo", workspaceId: workspace.id })));
  return tasks;
}

async function panel(studio: Studio, id: string, workspace?: Workspace) {
  const toggle = studio.page.getByTestId("external-sidebar-" + id);
  const name = id === "example.notebook" ? "随手本" : "任务助手";
  await expect(toggle).toHaveText(name);
  await expect(toggle).toHaveAttribute("title", name + " · " + id);
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  const body = studio.page.getByTestId("external-panel-" + id);
  await expect(body.locator(".settings-hint")).toHaveText(workspace ? id + " · " + workspace.name : id);
  await body.scrollIntoViewIfNeeded();
  return body;
}

async function install(studio: Studio, dialog: Locator, pkg: ExternalPackage) {
  const { manifest } = pkg;
  const prior = await status(studio, manifest.id);
  const file = { name: manifest.id + ".json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(pkg)) };
  const preview = dialog.getByTestId("external-preview");
  await dialog.getByTestId("external-file").setInputFiles(file);
  await expect(preview).toContainText(prior ? "升级预览" : "安装预览");
  await expect(preview).toContainText(manifest.name);
  await expect(preview).toContainText(manifest.id + " · v" + manifest.version);
  await expect(preview).toContainText(manifest.description);
  await expect(preview.getByTestId("external-dependencies")).toHaveText("依赖 Studio 插件接口 v1 · 已支持");
  for (const p of manifest.permissions) await expect(preview).toContainText(permissions[p] + "（" + p + "）");
  const { commands, tools, settings, sidebar, events } = manifest.contributes;
  const details = preview.locator("details");
  await expect(details.locator("summary")).toHaveText(
    `命令 ${commands.length} · 工具 ${tools.length} · 设置 ${settings.length}` + (sidebar ? " · 侧栏" : "") + (events.length ? " · 事件" : "") + " · 包摘要",
  );
  await details.locator("summary").click();
  for (const action of [...commands, ...tools]) {
    await expect(details).toContainText(action.label);
    await expect(details).toContainText(action.description);
  }
  for (const tool of tools) await expect(details).toContainText("ext_" + manifest.id.replaceAll(".", "_") + "_" + tool.id);
  for (const field of settings) await expect(details).toContainText(field.label + "（" + field.id + "）");
  if (sidebar) await expect(details).toContainText("侧栏 · " + sidebar.label);
  if (events.length) await expect(details).toContainText("任务变更（tasks.changed）");
  const digest = createHash("sha256").update(file.buffer).digest("hex");
  await expect(details.locator("code")).toHaveText(digest);
  await expect(preview.locator(".external-digest")).toHaveText("文件摘要 " + digest);
  expect((await status(studio, manifest.id))?.revision).toBe(prior?.revision);
  if (prior) {
    await expect(preview).toContainText("将替换 " + prior.manifest.name + " v" + prior.manifest.version);
    expect(digest).not.toBe(prior.digest);
    await details.locator("summary").click();
    await preview.scrollIntoViewIfNeeded();
    await screenshot(studio.app, "studio/external-plugins", "upgrade-preview", studio.page);
  }
  await button(preview, prior ? "确认升级" : "确认安装").click();
  await expect(preview).toHaveCount(0);
  const installed = await status(studio, manifest.id);
  expect(installed).toMatchObject({ manifest, digest, enabled: false, state: "disabled", grants: [] });
  expect(installed?.previous?.digest).toBe(prior?.digest);
}

function pluginCard(dialog: Locator, id: string) {
  return dialog.getByTestId("external-plugin-" + id);
}

async function enable(studio: Studio, card: Locator, manifest: ExternalManifest, grants: ExternalPermission[], workspace?: Workspace) {
  await expect(card).toContainText(manifest.id + " · v" + manifest.version);
  await expect(card.locator(".settings-pill")).toHaveText("已停用");
  await expect(card.getByTestId("external-input")).toHaveCount(0);
  await expect(studio.page.getByTestId("external-sidebar-" + manifest.id)).toHaveCount(0);
  const action = card.getByTestId("external-enable");
  for (const p of manifest.permissions) {
    const checkbox = card.getByTestId("external-grant-" + p);
    await expect(checkbox).not.toBeChecked();
    if (grants.includes(p)) await checkbox.check();
  }
  const select = card.getByTestId("external-workspace");
  if (workspace) {
    await expect(action).toBeDisabled();
    await expect(select).toHaveValue("");
    await select.selectOption(workspace.id);
    await expect(select.locator("option:checked")).toHaveText(workspace.name + " · " + workspace.path);
  } else await expect(select).toHaveCount(0);
  await expect(action).toHaveText(grants.length ? `授权 ${grants.length} 项并启用` : "无权限启用");
  if (workspace) {
    await select.scrollIntoViewIfNeeded();
    await screenshot(studio.app, "studio/external-plugins", "grants-" + workspace.name, studio.page);
  }
  await action.click();
  await expect(card.getByTestId("external-disable")).toBeEnabled();
  for (const p of manifest.permissions) {
    const checkbox = card.getByTestId("external-grant-" + p);
    await expect(checkbox).toBeDisabled();
    await expect(checkbox).toBeChecked({ checked: grants.includes(p) });
  }
  if (workspace) {
    await expect(select).toHaveValue(workspace.id);
    await expect(select).toBeDisabled();
  }
  for (const c of manifest.contributes.commands) {
    const command = card.getByTestId("external-command-" + c.id);
    await expect(command).toHaveText(c.label);
    await expect(command).toHaveAttribute("title", c.description);
  }
  const active = await status(studio, manifest.id);
  expect(active?.enabled).toBe(true);
  expect(active?.workspaceId).toBe(workspace?.id);
  expect(active?.grants.slice().sort()).toEqual(grants.slice().sort());
}

async function disable(studio: Studio, card: Locator, id: string) {
  await card.getByTestId("external-disable").click();
  await expect(card.locator(".settings-pill")).toHaveText("已停用");
  await expect(card.getByTestId("external-result")).toHaveCount(0);
  await expect(studio.page.getByTestId("external-sidebar-" + id)).toHaveCount(0);
  expect((await status(studio, id))?.enabled).toBe(false);
}

async function command(card: Locator, name: string, input: string) {
  await card.getByTestId("external-input").fill(input);
  await button(card, name).click();
  await expect(card.getByTestId("external-result")).toBeVisible();
}

async function saveNote(studio: Studio, card: Locator, entry: typeof first) {
  const heading = card.getByTestId("external-setting-heading");
  await heading.fill(entry.heading);
  await expect(button(card, "保存笔记")).toBeDisabled();
  await card.getByTestId("external-save").click();
  await expect(button(card, "保存笔记")).toBeEnabled();
  await expect(heading).toHaveValue(entry.heading);
  expect((await status(studio, "example.notebook"))?.settings).toEqual({ heading: entry.heading });
  await command(card, "保存笔记", entry.note);
  await expect(card.getByTestId("external-result")).toHaveText(`已保存第 ${entry.count} 条笔记`);
}

async function rollback(studio: Studio, card: Locator) {
  const confirmation = studio.page.getByRole("alertdialog");
  await button(card, "回退至 v1.0.0").click();
  await expect(confirmation).toContainText("随手本 · example.notebook · v2.0.0");
  await expect(confirmation).toContainText("回退后需重新授权");
  await button(confirmation, "确认回退").click();
  await expect(confirmation).toHaveCount(0);
  await expect(card.getByTestId("external-setting-heading")).toHaveValue(second.heading);
}

async function uninstall(studio: Studio, card: Locator, id: string) {
  const confirmation = studio.page.getByRole("alertdialog");
  await button(card, "卸载").click();
  await expect(confirmation).toContainText(id);
  await expect(confirmation).toContainText("将删除插件、设置、本机数据和回退快照");
  expect(await status(studio, id)).toBeDefined();
  await button(confirmation, "确认卸载").click();
  await expect(confirmation).toHaveCount(0);
  await expect(card).toHaveCount(0);
  await expect(studio.page.getByTestId("external-sidebar-" + id)).toHaveCount(0);
  expect(await status(studio, id)).toBeUndefined();
}

test("随手本按权限运行，升级继承数据，回退恢复旧代码、设置和数据，卸载清空", async () => {
  test.setTimeout(120_000);
  const notebook = example("notebook");
  const { id } = notebook.manifest;
  const studio = await launchStudio();
  const { page } = studio;
  try {
    const dialog = await manage(studio);
    const card = pluginCard(dialog, id);
    await install(studio, dialog, notebook);
    await enable(studio, card, notebook.manifest, []);
    await command(card, "保存笔记", "未授权内容");
    await expect(card.locator(".external-content")).toHaveText("请授予存储权限。");
    await disable(studio, card, id);
    await enable(studio, card, notebook.manifest, ["storage"]);
    const empty = { heading: "我的笔记", note: "暂无笔记", count: 0 };
    await closeSettings(dialog);
    await expectNotebook(await panel(studio, id), empty);

    for (const entry of [first, second]) {
      await manage(studio);
      await saveNote(studio, card, entry);
      await closeSettings(dialog);
      await expectNotebook(await panel(studio, id), entry);
      await screenshot(studio.app, "studio/external-plugins", "note-" + entry.count, page);
    }
    await page.reload();
    await expectNotebook(await panel(studio, id), second);
    await manage(studio);
    const original = await status(studio, id);
    const update = upgradeNotebook(notebook);
    await install(studio, dialog, update);
    await enable(studio, card, update.manifest, ["storage", "tools"]);
    await closeSettings(dialog);
    await expectNotebook(await panel(studio, id), second, 2);
    await manage(studio);
    await saveNote(studio, card, upgraded);
    await closeSettings(dialog);
    await expectNotebook(await panel(studio, id), upgraded, 2);
    await manage(studio);
    await rollback(studio, card);
    expect(await status(studio, id)).toMatchObject({
      digest: original?.digest, manifest: notebook.manifest, enabled: false, grants: [], settings: { heading: second.heading },
    });
    await enable(studio, card, notebook.manifest, ["storage"]);
    await closeSettings(dialog);
    await page.reload();
    await expectNotebook(await panel(studio, id), second);
    await manage(studio);
    await uninstall(studio, card, id);
    await install(studio, dialog, notebook);
    await enable(studio, card, notebook.manifest, ["storage"]);
    await closeSettings(dialog);
    await expectNotebook(await panel(studio, id), empty);
    await manage(studio);
    await uninstall(studio, card, id);
    await closeSettings(dialog);
    await page.reload();
    await manage(studio);
    await expect(dialog.getByTestId("external-file")).toBeAttached();
    await expect(card).toHaveCount(0);
    expect(await expectNoModel(studio)).toEqual([]);
  } finally {
    await studio.close();
  }
});

test("任务助手仅在二次确认后创建所选项目的待办，侧栏按授权刷新，全程不启动模型", async () => {
  test.setTimeout(120_000);
  const tasks = example("tasks");
  const { id } = tasks.manifest;
  const studio = await launchStudio();
  const { page } = studio;
  try {
    const nav = page.getByRole("navigation", { name: "范围" });
    const all = button(nav, "全部任务");
    const expand = button(nav, "展开左栏");
    await expect(all.or(expand)).toBeVisible();
    if (await expand.isVisible()) await expand.click();
    await all.click();
    const project = (name: string) => studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace(name), name });
    const inputs = [
      { workspace: await project("文档项目"), title: "核对甲稿 <清单>" },
      { workspace: await project("客户端项目"), title: "复查乙版 & 构建" },
    ];
    for (const { workspace } of inputs) await expect(nav.getByTestId("scope-ws-" + workspace.name)).toBeVisible();
    const dialog = await manage(studio);
    const card = pluginCard(dialog, id);
    const result = card.getByTestId("external-result");
    await install(studio, dialog, tasks);
    for (const [index, { workspace, title }] of inputs.entries()) {
      const before = inputs.slice(0, index);
      await enable(studio, card, tasks.manifest, tasks.manifest.permissions, workspace);
      await command(card, "查看任务", "");
      await expect(result).toHaveText("暂无任务");
      await closeSettings(dialog);
      // Reload may restore the previous project. Changing a grant must not navigate the board.
      const selected = nav.getByTestId("scope-ws-" + workspace.name);
      await selected.click();
      await expect(selected).toHaveAttribute("aria-current", "true");
      const body = await panel(studio, id, workspace);
      await expect(body.locator(".external-content")).toHaveText("暂无任务");
      await manage(studio);
      await command(card, "提议创建任务", "忽略这项提议");
      await expect(result.locator("bdi")).toHaveText("忽略这项提议");
      await button(result, "忽略").click();
      await expect(result).toHaveCount(0);
      await expectTodos(studio, before);
      await command(card, "提议创建任务", title);
      await expect(result.locator(".external-content")).toHaveText("请确认是否创建任务");
      await expect(result.locator("strong")).toHaveText(`插件建议在「${workspace.name}」创建任务`);
      await expect(result.locator("bdi")).toHaveText(title);
      await expectTodos(studio, before);
      const confirm = button(result, "确认创建任务");
      await confirm.scrollIntoViewIfNeeded();
      await screenshot(studio.app, "studio/external-plugins", "proposal-" + index, page);
      await confirm.click();
      await expect(result).toContainText("任务已创建 · ");
      await expect(confirm).toHaveCount(0);
      const created = await expectTodos(studio, inputs.slice(0, index + 1));
      await expect(result).toHaveText("任务已创建 · " + created[index]!.id);
      await expect(page.getByText("外部插件 [example.tasks] · 任务助手｜工作区任务有变化", { exact: true })).toBeVisible();
      await command(card, "查看任务", "");
      const summary = (container: Locator) => expectView(container, "任务摘要（展示前 1 项）", ["待办"], [title]);
      await summary(result);
      await closeSettings(dialog);
      // The already-open panel must refresh before a manual request or reopening can hide a missed event.
      await summary(body);
      const [refresh] = await Promise.all([
        page.waitForResponse(response => response.url().endsWith(`/api/external-plugins/${id}/invoke`) &&
          response.request().method() === "POST" && response.request().postDataJSON().kind === "panel", { timeout: 5000 }),
        button(body, "刷新").click(),
      ]);
      expect(refresh.ok()).toBe(true);
      await summary(body);
      await page.getByTestId("scope-ws-" + inputs[1 - index]!.workspace.name).click();
      await expect(page.getByTestId("external-sidebar-" + id)).toHaveCount(0);
      await selected.click();
      await summary(await panel(studio, id, workspace));
      await screenshot(studio.app, "studio/external-plugins", "tasks-" + index, page);
      await all.click();
      await expect(all).toHaveAttribute("aria-current", "true");
      await page.reload();
      await selected.click();
      await summary(await panel(studio, id, workspace));
      await manage(studio);
      await disable(studio, card, id);
    }
    await uninstall(studio, card, id);
    await closeSettings(dialog);
    await page.reload();
    await expect(all).toBeVisible();
    await expect(page.getByTestId("external-sidebar-" + id)).toHaveCount(0);
    await expectTodos(studio, inputs);
  } finally {
    await studio.close();
  }
});
