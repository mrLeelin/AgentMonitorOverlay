import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { Store } from "../../packages/host/dist/store/store.js";
import { setTaskExecutionPermission } from "../../packages/host/dist/store/task-execution-permission.js";
import { launchStudio, screenshot } from "../support/studio.js";
import { openTaskByTitle } from "../support/task-search.js";

test("在已有执行卡的管理面板查看、开启和撤销 Codex 联网", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-e2e-task-network-"));
  const project = join(root, "sample");
  mkdirSync(project);
  const store = new Store(join(root, "data", "studio.db"));
  const workspace = store.addWorkspace({ path: project, name: "合成小棋盘" });
  const lead = store.createTask({ title: "素材主控", workspaceId: workspace.id, lead: true, leadMode: "local" });
  const worker = store.createTask({ title: "生成办公室与 Boss", workspaceId: workspace.id, managerTaskId: lead.id, column: "review" });
  setTaskExecutionPermission(store, worker.id, "workspace-write");
  store.createSession({ taskId: worker.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "codex-mock", workspaceId: workspace.id,
    title: "素材执行", status: "idle", writer: "terminal-shared", runtimeRef: null, options: { permission: "workspace-write" } });
  store.close();

  const studio = await launchStudio({ root });
  try {
    const { page, app } = studio;
    const route = `/api/tasks/${worker.id}/network-access`;
    await openTaskByTitle(page, worker.title);
    await page.getByTestId("task-management-toggle").click();
    const access = page.getByTestId("task-management").getByRole("combobox", { name: "Codex 执行会话联网" });
    await expect(access).toHaveValue("off");
    await access.selectOption("on");
    await expect(page.getByTestId("task-management").getByRole("alert")).toContainText("关闭终端并收回会话");
    await page.getByRole("button", { name: "恢复为仅工作台" }).click();
    await expect(page.getByTestId("writer")).toHaveCount(0);
    await access.selectOption("on");
    await expect(access).toHaveValue("on");
    expect(await studio.api("GET", route)).toEqual({ enabled: true, eligible: true });
    await screenshot(app, "studio", "task-network-access", page);
    await access.selectOption("off");
    await expect(access).toHaveValue("off");
    expect(await studio.api("GET", route)).toEqual({ enabled: false, eligible: true });
  } finally { await studio.close(); }
});
