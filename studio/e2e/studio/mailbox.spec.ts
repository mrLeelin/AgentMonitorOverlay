import { expect, test } from "@playwright/test";
import type { MailMessage, Session, Task, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

// Mail between sessions: a Codex session leaves messages for a Claude session and its task through the AMO MCP; the
// person sees them on the task page and decides (forward / dismiss); the recipient can also read mail itself.

let studio: Studio | undefined;

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

test("a real person's message remains separate from identical relay receipts on dismissal", async () => {
  studio = await launchStudio();
  const { app, page, api } = studio;
  const ws = await api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const { task, session } = await api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "回执分组", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: "核对回执" },
  });
  const send = (to: MailMessage["to"]) => api<MailMessage>("POST", "/api/mail", { to, text: "传话已送达" });
  const a = await send({ kind: "task", taskId: task.id });
  const b = await send({ kind: "task", taskId: task.id });
  const c = await send({ kind: "session", sessionId: session.id });
  expect(c.origin).toBe("person");
  // The public API always writes as the person. Supply the two system receipts only on the renderer's read path.
  await page.route("**/api/mail?*",async route=>{
    const response=await route.fetch();
    const rows=await response.json() as MailMessage[];
    await route.fulfill({response,json:rows.map(row=>row.id===a.id || row.id===b.id ? {...row,origin:"relay"} : row)});
  });
  await page.getByTestId("task-card").filter({ hasText: task.title }).click();
  await page.getByTestId("sidebar-activity").click();
  const cards = page.getByTestId("mail-card");
  const count = page.getByTestId("mail-count");
  await expect(count).toHaveText("3");
  await expect(cards).toHaveCount(2);
  const group = cards.filter({ hasText: "同类合并 ×2" });
  await expect(group).toContainText("传话回执");
  await expect(group).toContainText("传话已送达");
  await expect(cards.filter({hasText:"本人留言"})).toHaveCount(1);
  await expect(group.getByRole("button", { name: "转进当前会话" })).toBeVisible();
  await group.scrollIntoViewIfNeeded();
  await screenshot(app, "studio", "mail-receipt-groups", page);
  await group.getByRole("button", { name: "忽略全部(2)" }).click();
  await expect(count).toHaveText("1");
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText("本人留言");
  await expect(cards).not.toContainText("同类合并");
  await expect(cards.getByRole("button", { name: "转进对话" })).toBeVisible();
  await expect(cards).toContainText("传话已送达");
  const statuses = async () => {
    const mail = await api<MailMessage[]>("GET", `/api/mail?forTask=${task.id}`);
    return [a, b, c].map(entry => mail.find(m => m.id === entry.id)?.state);
  };
  await expect.poll(statuses).toEqual(["dismissed", "dismissed", "unread"]);
  await page.getByTestId("sidebar-environment").click();
  await page.getByTestId("sidebar-activity").click();
  await expect(count).toHaveText("1");
  await cards.scrollIntoViewIfNeeded();
  await screenshot(app, "studio", "mail-receipt-remaining", page);
});

test("mail between sessions, forwarded or dismissed by the person", async () => {
  studio = await launchStudio();
  const { page } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const scope = { workspaceId: ws.id };
  const b = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "收件任务", ...scope, firstSession: { profileId: "claude-mock", text: "hello" } });
  const a = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
    title: "发件任务",
    scope,
    firstSession: { profileId: "codex-mock", text: `[[mcp: mailbox_send {"toSessionId":"${b.session.id}","text":"导入接口改好了，你可以接着做"}]]` },
  });
  const mailFor = () => studio!.api<MailMessage[]>("GET", `/api/mail?forTask=${b.task.id}`);
  await expect.poll(async () => (await mailFor()).length, { timeout: 60_000 }).toBe(1);
  await studio.api("POST", `/api/sessions/${a.session.id}/messages`, { text: `[[mcp: mailbox_send {"toTaskId":"${b.task.id}","text":"记得同步配置键"}]]` });
  await expect.poll(async () => (await mailFor()).length, { timeout: 60_000 }).toBe(2);

  // The recipient's task page: two messages, the session row counts the one for it.
  await page.getByTestId("task-card").filter({ hasText: "收件任务" }).click();
  await page.getByTestId("sidebar-activity").click();
  await expect(page.getByTestId("mail-count")).toHaveText("2");
  await expect(page.getByTestId("session-row").first().getByTestId("session-mail")).toHaveAttribute("aria-label", "1 条留言");
  const cards = page.getByTestId("mail-card");
  await expect(cards.first()).toContainText("来自 发件任务");
  await screenshot(studio.app, "stage-5", "S5-03-mail", page);

  // Dismiss the task message; forward the session message into the conversation.
  await cards.filter({ hasText: "记得同步配置键" }).getByRole("button", { name: "忽略" }).click();
  await expect(cards).toHaveCount(1);
  await cards.getByRole("button", { name: "转进对话" }).click();
  await expect(page.getByTestId("mail-card")).toHaveCount(0);
  await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK: [AMO 留言] 来自任务「发件任务」", { timeout: 60_000 });
  expect((await mailFor()).map((m) => m.state).sort()).toEqual(["dismissed", "forwarded"]);

  // The recipient can also read its own mail on its next turn.
  await studio.api("POST", `/api/sessions/${a.session.id}/messages`, { text: `[[mcp: mailbox_send {"toSessionId":"${b.session.id}","text":"第三条：测试也补上了"}]]` });
  await expect(page.getByTestId("mail-count")).toHaveText("1", { timeout: 60_000 });
  await page.getByLabel("输入消息").fill("[[mcp: mailbox_read]]");
  await page.getByLabel("输入消息").press("Enter");
  await expect(page.getByTestId("msg-agent").last()).toContainText("第三条：测试也补上了", { timeout: 60_000 });
  // Read by the agent: no longer unread, so the session row stops counting it.
  await expect(page.getByTestId("session-row").first().getByTestId("session-mail")).toHaveCount(0);
});
