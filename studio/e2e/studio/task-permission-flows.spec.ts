import { expect, test } from "@playwright/test";
import type { Session, SessionItem, StudioSettings, Task, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";
import { firstSession } from "../support/bot-lead-local.js";

test("personal task permissions use the task picker and a single send action", async () => {
  test.setTimeout(150_000);
  const studio = await launchStudio();
  try {
    const { page } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("PermissionDemo") });
    const expected = (await studio.api<StudioSettings>("GET", "/api/settings")).executionPolicy!;
    await studio.api("PUT", "/api/execution-policy", { expected, value: { projects: [{workspaceId:ws.id,path:ws.path,mode:"standard"}] } });
    const { task, session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
      title: "修复登录按钮", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: "检查登录按钮" },
    });
    await expect.poll(async () => (await firstSession(studio, task.id)).status).toBe("idle");
    await page.getByTestId("task-card").filter({ hasText: task.title }).click();
    const toggle = page.getByTestId("switch-permission");
    const dialog = page.getByTestId("task-execution-setting-dialog");
    const shot = (name: string) => screenshot(studio.app, "studio/permissions-live-20261228-1350", name, page);
    const confirm = page.getByRole("alertdialog");
    const read = dialog.getByTestId("task-exec-choice-read-only");
    const full = dialog.getByTestId("task-exec-choice-full");
    const save = dialog.getByTestId("task-exec-save");
    const checkBar = async (label: string) => {
      await expect(toggle).toHaveText(label);
      await expect(toggle.locator("svg")).toHaveCount(1);
      await expect(page.getByTestId("send-inquiry")).toHaveCount(0);
      await expect(page.getByTestId("session-execution-difference")).toHaveCount(0);
      await expect(page.locator(".chat-send-actions button")).toHaveCount(1);
    };
    await checkBar("标准开发");
    await shot("after-task");
    await toggle.click();
    await expect(dialog.getByRole("radio")).toHaveCount(3);
    await expect(dialog.getByTestId("task-exec-choice-standard")).toBeChecked();
    await expect(dialog.getByTestId("task-execution-summary")).toContainText("项目设置");
    await shot("after-menu");
    await read.check();
    await save.click();
    await expect(dialog.getByTestId("task-execution-summary")).toContainText("任务权限：只读");
    await full.check();
    await save.click();
    await expect(confirm).toContainText("只读 → 完全访问");
    await shot("confirm-full");
    await page.keyboard.press("Escape");
    await expect(confirm).toHaveCount(0);
    await expect(read).toBeChecked();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(toggle).toBeFocused();
    await checkBar("只读");
    await shot("read-only");
    const send = async (text: string, mode: string, sandbox: string, approval: string) => {
      const box = page.getByRole("textbox", { name: "输入消息", exact: true });
      await box.fill(text);
      await page.locator(".chat-send-actions button").click();
      await expect.poll(async () => {
        const items = await studio.api<SessionItem[]>("GET", "/api/sessions/" + session.id + "/items");
        const user = items.find(i => i.type === "user" && i.text === text);
        const turn = items.filter(i => i.type === "turn").at(-1);
        return user?.type === "user" && turn?.type === "turn" && { purpose: user.messagePurpose, receipt: turn.request?.execution };
      }, { timeout: 30_000 }).toMatchObject({ purpose: "work", receipt: { mode, sandbox, approval, verified: true } });
      await expect.poll(async () => (await firstSession(studio, task.id)).status).toBe("idle");
    };
    await send("进度怎么样？", "read-only", "readOnly", "never");
    await toggle.click();
    await full.check();
    await save.click();
    await confirm.getByTestId("confirm-action").click();
    await expect(dialog.getByTestId("task-execution-summary")).toContainText("例外可写");
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    await checkBar("完全访问 · 例外可写");
    await send("继续检查登录按钮", "full", "dangerFullAccess", "never");
    await shot("full");
    await page.reload();
    await expect(toggle).toBeVisible({ timeout: 15_000 });
    await checkBar("完全访问 · 例外可写");
    await toggle.click();
    await expect(full).toBeChecked();
    await read.check();
    await dialog.getByTestId("task-exec-session-only").click();
    await checkBar("只读 · 任务例外可写");
    await toggle.click();
    await expect(dialog.getByTestId("session-execution-limit")).toContainText("本会话已单独收紧");
    await shot("single-session");
    await dialog.getByRole("button", { name: "本会话恢复跟随任务" }).click();
    await confirm.getByTestId("confirm-action").click();
    await checkBar("完全访问 · 例外可写");
    await toggle.click();
    await dialog.getByTestId("task-exec-choice-inherit").click();
    await expect(dialog.getByTestId("task-execution-summary")).toContainText("项目设置");
    await page.keyboard.press("Escape");
    await checkBar("标准开发");
    await send("登录按钮现状如何？", "standard", "workspaceWrite", "on-request");
    expect((await firstSession(studio, task.id)).id).toBe(session.id);
    const usage = page.getByRole("button", { name: /^用量 / });
    await expect(usage).toHaveCount(4);
    for (const [index, label] of ["标准开发 · 按需询问", "只读", "完全访问", "标准开发 · 按需询问"].entries()) {
      await usage.nth(index).click();
      const details = page.getByRole("dialog", { name: "本轮用量" });
      await expect(details).toBeInViewport({ ratio: 1 });
      await expect(details.locator(".usage-title")).toBeInViewport({ ratio: 1 });
      await expect(details.getByTestId("turn-execution")).toHaveText(label);
      await expect(details.locator(".usage-model .mark")).toBeVisible();
      await expect(details.locator(".usage-model")).toContainText("思考");
      if (index === 2) await shot("history-full");
      await page.keyboard.press("Escape");
      await expect(details).toHaveCount(0);
    }
    await studio.app.evaluate(({ BrowserWindow }, url) => {
      BrowserWindow.getAllWindows().find(win => win.webContents.getURL() === url)!.setSize(960, 740);
    }, page.url());
    await usage.first().click();
    await expect(page.getByTestId("turn-execution")).toHaveText("标准开发 · 按需询问");
    await expect(page.getByRole("dialog", { name: "本轮用量" })).toBeInViewport({ ratio: 1 });
    await shot("history-narrow");
    await page.keyboard.press("Escape");
    await toggle.click();
    await expect(save).toBeInViewport({ ratio: 1 });
    await expect(dialog.getByRole("radio")).toHaveCount(3);
    await shot("task-narrow");
  } finally { await studio.close(); }
});
