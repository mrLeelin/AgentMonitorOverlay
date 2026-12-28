import { expect, test } from "@playwright/test";
import type { Session, SessionItem, Task, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";

test("排队消息换序后同名图片仍打开各自的大图", async () => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
    await studio.api("POST", "/api/tasks", { title: "排队预览", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: "[[shell: cmd /c echo queue-test]]" } });
    await page.getByTestId("task-card").first().click();
    await expect(page.getByTestId("approval").first()).toHaveAttribute("data-state", "pending", { timeout: 30_000 });
    const rows = page.getByTestId("queued-message");
    for (const width of [32, 64]) {
      const png = await page.evaluate(w => {
        const canvas = document.createElement("canvas");
        canvas.width = w;
        return canvas.toDataURL().split(",")[1]!;
      }, width);
      await page.getByTestId("attach-input").setInputFiles({ name: "image.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
      await expect(page.locator('.resource-image[data-state="ready"]')).toHaveCount(1);
      await page.getByLabel("输入消息").press("End");
      await page.keyboard.insertText(`查看宽度 ${width}`);
      await page.getByRole("button", { name: "排队", exact: true }).click();
      await expect(rows.last()).toContainText(`查看宽度 ${width}`);
    }
    await rows.last().getByLabel("调整排队顺序").press("ArrowUp");
    await expect(rows.first()).toContainText("查看宽度 64");
    const images = rows.locator('a.file-link.md-link.amo-ref[data-ref-kind="file"]');
    await expect(images).toHaveText(["【图片 1：image.png】", "【图片 1：image.png】"]);
    await expect(images.locator(".file-link-icon")).toHaveCount(2);
    await expect(rows.locator(".file-link-copy")).toHaveCount(0);
    const visuals = new Set<string>();
    for (const style of ["ink-glyph", "soft-chip", "underline-accent", "prism-outline", "split-badge"]) {
      await page.evaluate(value => { document.documentElement.dataset.linkStyle = value; }, style);
      visuals.add(await images.first().evaluate(el => {
        const css = getComputedStyle(el);
        return [css.borderLeftWidth, css.borderBottomWidth, css.textDecorationLine, getComputedStyle(el, "::before").content].join("/");
      }));
      if (style === "ink-glyph" || style === "split-badge") await screenshot(studio.app, "studio", `queued-image-${style}`, page);
    }
    expect(visuals.size).toBe(5);
    for (const [index, width] of [64, 32].entries()) {
      const link = images.nth(index);
      await expect(link).toBeVisible();
      await expect(link.locator(".file-link-icon")).toBeVisible();
      await expect(rows.nth(index).locator(".file-link-copy")).toHaveCount(0);
      const opened = studio.app.waitForEvent("window");
      await link.click();
      const viewer = await opened;
      await expect.poll(() => viewer.getByTestId("file-preview-image").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(width);
      await viewer.close();
      await expect(rows).toHaveCount(2);
    }
  } finally { await studio.close(); }
});

test("排队消息显示在输入框上方", async () => {
  const studio = await launchStudio();
  try {
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
    const { session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "排队布局测试", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: "[[shell: cmd /c echo queue-test]]" } });
    const { page } = studio;
    await page.getByTestId("task-card").first().click();
    await expect(page.getByTestId("approval").first()).toHaveAttribute("data-state", "pending", { timeout: 30_000 });
    await page.getByLabel("输入消息").fill("这是等待本轮结束的排队消息");
    await page.getByRole("button", { name: "排队", exact: true }).click();
    const queued = page.getByTestId("queued-message");
    await expect(queued).toContainText("这是等待本轮结束的排队消息");
    await expect(queued.getByRole("button", { name: /立即发送/ })).toBeVisible();
    await queued.getByRole("button", { name: "编辑消息" }).click();
    await page.getByLabel("编辑排队消息").fill("编辑后的排队消息");
    await queued.getByRole("button", { name: "保存" }).click();
    await expect(queued).toContainText("编辑后的排队消息");
    await page.getByLabel("输入消息").fill("这条排队消息要删除");
    await page.getByRole("button", { name: "排队", exact: true }).click();
    await expect(queued).toHaveCount(2);
    const handle = (index: number) => queued.nth(index).getByRole("button", { name: "调整排队顺序" });
    for (const i of [0, 1]) {
      await expect(handle(i).locator("circle")).toHaveCount(6);
      for (const name of ["立即发送", "编辑消息", "删除排队消息"]) await expect(queued.nth(i).getByRole("button", { name }).locator("svg")).toBeVisible();
    }
    await handle(1).dragTo(queued.first());
    await expect(queued).toHaveText(["这条排队消息要删除", "编辑后的排队消息"]);
    await screenshot(studio.app, "studio", "queued-reordered", page);
    await queued.filter({ hasText: "这条排队消息要删除" }).getByRole("button", { name: "删除排队消息" }).click();
    await expect(queued).toHaveCount(1);
    const stored = await studio.api<SessionItem[]>("GET", `/api/sessions/${session.id}/items`);
    const removed = stored.find((item) => item.type === "user" && item.text === "这条排队消息要删除");
    expect(removed).toMatchObject({ delivery: "expired", queueCancelled: true });
    await expect(studio.api("PATCH", `/api/sessions/${session.id}/items/${removed!.id}/queued`, { text: "不应保存", originalText: "这条排队消息要删除" })).rejects.toThrow();
    await page.getByLabel("输入消息").fill("这条应该最先送达");
    await page.getByRole("button", { name: "排队", exact: true }).click();
    await expect(queued).toHaveText(["编辑后的排队消息", "这条应该最先送达"]);
    // A delayed refusal leaves both entries intact. Retrying must not require switching sessions.
    const now = queued.first().getByTestId("send-now");
    let release!: () => void;
    const response = new Promise<void>(resolve => { release = resolve; });
    let attempts = 0;
    await page.route("**/send-now", async route => {
      attempts++;
      await response;
      await route.fulfill({ status: 409, json: { error: { code: "conflict", message: "测试：当前会话暂时无法立即发送" } } });
    }, { times: 1 });
    await now.click();
    try {
      await expect.poll(() => attempts).toBe(1);
      await expect(now).toBeDisabled();
      await expect(now).toHaveAttribute("aria-busy", "true");
      await expect(queued.last().getByTestId("send-now")).toBeDisabled();
      await expect(handle(1)).toBeDisabled();
      await expect(queued.first().getByRole("button", { name: "编辑消息" })).toBeDisabled();
      await expect(queued.first().getByRole("button", { name: "删除排队消息" })).toBeDisabled();
    } finally { release(); }
    await expect(page.getByText("测试：当前会话暂时无法立即发送", { exact: true })).toBeVisible();
    await expect(now).toBeEnabled();
    await expect(queued.first().getByRole("button", { name: "编辑消息" })).toBeEnabled();
    await expect(page.locator(".composer-hint")).not.toContainText("正在打断");
    await expect(queued).toHaveText(["编辑后的排队消息", "这条应该最先送达"]);
    await handle(1).press("ArrowUp");
    await expect(queued).toHaveText(["这条应该最先送达", "编辑后的排队消息"]);
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await screenshot(studio.app, "studio", "queued-layout", page);
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await screenshot(studio.app, "studio", "queued-layout-dark", page);
    await page.getByTestId("approval").first().getByRole("button", { name: "批准" }).click();
    await expect(queued).toHaveCount(0, { timeout: 30_000 });
    await expect(page.getByTestId("msg-agent").last()).toContainText("编辑后的排队消息", { timeout: 30_000 });
    const replies = await page.getByTestId("msg-agent").allTextContents();
    expect(replies.at(-2)).toContain("这条应该最先送达");
    await expect(page.getByTestId("msg-user").filter({ hasText: "这条排队消息要删除" })).toHaveCount(0);
    await screenshot(studio.app, "studio", "queued-delivered", page);
    const messages = page.getByTestId("msg-user").or(page.getByTestId("msg-agent"));
    const expected = ["[[shell: cmd /c echo queue-test]]", "MOCK-DONE", "这条应该最先送达", "MOCK: 这条应该最先送达", "编辑后的排队消息", "MOCK: 编辑后的排队消息"];
    await expect(messages).toHaveText(expected);
    await page.reload();
    await expect(messages).toHaveText(expected);
    await screenshot(studio.app, "studio", "queued-reloaded", page);
  } finally {
    await studio.close();
  }
});

test("没有回传输入轮次编号时，排队消息仍跟在上轮答复之后", async () => {
  const studio = await launchStudio({ dsh: true });
  try {
    const { page } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
    const first = "[[ask: Get-Location]]";
    const next = "接着检查工作目录";
    await studio.api("POST", "/api/tasks", { title: "排队顺序验证", workspaceId: ws.id, firstSession: { profileId: "dsh-mock", text: first } });
    await page.getByTestId("task-card").first().click();
    const approval = page.getByTestId("approval").first();
    await expect(approval).toHaveAttribute("data-state", "pending", { timeout: 30_000 });
    await page.getByLabel("输入消息").fill(next);
    await page.getByRole("button", { name: "排队", exact: true }).click();
    await expect(page.getByTestId("queued-message")).toHaveText(next);
    await screenshot(studio.app, "studio", "queued-dsh-waiting", page);
    await approval.getByRole("button", { name: "批准" }).click();
    const messages = page.getByTestId("msg-user").or(page.getByTestId("msg-agent"));
    const expected = [first, "DONE Get-Location", next, `MOCK-DSH: ${next}`];
    await expect(messages).toHaveText(expected, { timeout: 30_000 });
    await expect(page.getByTestId("queued-message")).toHaveCount(0);
    await page.reload();
    await expect(messages).toHaveText(expected);
    await screenshot(studio.app, "studio", "queued-dsh-delivered", page);
  } finally { await studio.close(); }
});
