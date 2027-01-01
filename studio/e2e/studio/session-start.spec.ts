import { expect, test } from "@playwright/test";
import type { Session, SessionItem, Task, Workspace } from "@amo-studio/protocol";
import { defaultClaudeScript, defaultScript } from "@amo-studio/testkit";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

// 开会话 (session_start, 2026-10-22): a session starts another main session in its own task, without asking the person;
// with report, the new session's first finished turn comes back into the caller's conversation. 委派 (10-22): on another
// model when named, and the session list shows it under the caller with its own icon.

let studio: Studio | undefined;

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

for (const [profileId, other] of [["claude-mock", "codex-mock"], ["codex-mock", "claude-mock"]] as const) {
  test(`session_start from a ${profileId} session: a second session in the task on ${other}, under it, its result reported back`, async () => {
    studio = await launchStudio();
    const { page } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
    const beta = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("beta") });
    // A task with an execution mode cannot transfer that mode to another workspace.
    const delegate = (workspace: string) => `[[mcp: session_start ${JSON.stringify({ text: "数一下掉落表有几张", title: "数表", model: other, permission: "read-only", report: true, workspace })}]]`;
    const { task, session: caller } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
      title: "掉落表",
      workspaceId: ws.id,
      firstSession: { profileId, text: delegate("beta") },
    });
    const sessions = async () => (await studio!.api<{ sessions: Session[] }>("GET", "/api/state")).sessions.filter((s) => s.taskId === task.id);
    const history = () => studio!.api<SessionItem[]>("GET", `/api/sessions/${caller.id}/items`);
    await expect.poll(async () => (await history()).some(i => i.type === "tool" && i.detail?.includes("原项目和执行权限")), { timeout: 30000 }).toBe(true);
    expect(await sessions()).toHaveLength(1);
    await studio.api("POST", `/api/sessions/${caller.id}/messages`, { text: delegate("alpha"), afterTurn: true });
    // The same-project, read-only request must create the named child and report its result.
    await expect.poll(async () => (await sessions()).find((s) => s.id !== caller.id)?.title, { timeout: 60_000 }).toBe("数表");
    const started = (await sessions()).find((s) => s.id !== caller.id)!;
    expect(started).toMatchObject({ kind: "main", parentId: null, title: "数表", profileId: other, startedBy: caller.id, workspaceId: ws.id, taskId: task.id,
      options: { executionMode: "read-only" } });
    expect(started.workspaceId).not.toBe(beta.id);

    await page.getByTestId("task-card").first().click();
    const thread = page.getByTestId("thread");
    // The caller's conversation gets the report once the new session's turn ends.
    const delegation = thread.getByTestId("delegation-row");
    await expect(delegation.locator(".delegation-state")).toHaveText("已回传", { timeout: 60_000 });
    await expect(delegation).toContainText("数表");
    await expect(thread.getByTestId("msg-user").filter({ hasText: "【你开的会话" })).toHaveCount(0);
    await delegation.locator(".delegation-chevron").click();
    await expect(delegation.locator(".delegation-report")).toContainText("MOCK:");
    // In the list it hangs under the caller, with the 委派 icon and its own model's mark.
    const row = page.locator('[data-testid="session-row"][title^="数表"]');
    await expect(row).toHaveAttribute("data-depth", "1");
    await expect(row).toHaveAttribute("data-delegated", "true");
    await expect(row).toHaveAttribute("title", /委派会话/);
    await expect(page.getByTestId("session-fold")).toHaveText(/1/);
    await expect(row.getByTestId("session-project")).toHaveCount(0);
    // The new session says who started it.
    await expect(row).toHaveAttribute("title", /由「/);
    const switcher = page.getByTestId("session-switcher");
    await expect(switcher).toHaveAccessibleName("切换会话（共 2 个）");
    await switcher.click();
    await page.getByTestId("session-switcher-menu").getByRole("menuitemradio", { name: "数表", exact: true }).click();
    await expect(thread).toContainText("【由本任务的会话", { timeout: 30_000 });
    await expect(thread).toContainText("数一下掉落表有几张");
    if (profileId === "claude-mock") await screenshot(studio.app, "stage-18", "S18-session-start", page);
  });
}

test("session tree groups interleaved child conversations and SubAgents and folds them independently", async () => {
  studio = await launchStudio({
    claudeMockScript: (request) => defaultClaudeScript(request.lastUserText === "核对自动开卡流程" ? { ...request, lastUserText: "[[spawn: metrics: check metrics]]" } : request),
  });
  const { page, app } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const { session } = await studio.api<{ session: Session }>("POST", "/api/tasks", {
    title: "检查自动开卡",
    workspaceId: ws.id,
    firstSession: { profileId: "claude-mock", text: "核对自动开卡流程", options: { permission: "bypassPermissions" } },
  });
  await page.getByTestId("task-card").filter({ hasText: "检查自动开卡" }).click();
  const waitForTurn = async (count: number) => {
    await expect.poll(async () => (await studio!.api<SessionItem[]>("GET", `/api/sessions/${session.id}/items`)).filter(item => item.type === "turn" && item.state === "completed").length, { timeout: 30_000 }).toBe(count);
  };
  await waitForTurn(1);
  await studio.api("POST", `/api/sessions/${session.id}/messages`, { text: '[[mcp: session_start {"text":"核对开卡条件","title":"独立评审 · 自动开卡","model":"codex-mock","permission":"read-only"}]]' });
  await waitForTurn(2);
  await studio.api("POST", `/api/sessions/${session.id}/messages`, { text: "[[spawn: dispatchprefs: check preferences]]" });
  await waitForTurn(3);

  const tree = page.getByRole("tree", { name: "会话树" });
  const chats = tree.getByRole("button", { name: "子对话 1" });
  const agents = tree.getByRole("button", { name: "SubAgent 2" });
  const rows = tree.locator(".tree-row.child");
  await expect(rows.locator(".srow-title")).toHaveText(["独立评审 · 自动开卡", /metrics/, /dispatchprefs/]);
  await expect(chats).toBeVisible();
  await expect(agents).toBeVisible();
  await screenshot(app, "studio", "session-tree-groups", page);
  await chats.click();
  await expect(rows).toHaveCount(2);
  await expect(tree.locator('[data-kind="sub"]')).toHaveCount(2);
  await agents.click();
  await expect(rows).toHaveCount(0);
  await page.reload();
  await expect(chats).toHaveAttribute("aria-expanded", "false");
  await expect(agents).toHaveAttribute("aria-expanded", "false");
  await page.getByTestId("msg-subagent").first().getByRole("button", { name: "查看" }).click();
  await expect(agents).toHaveAttribute("aria-expanded", "true");
  await expect(chats).toHaveAttribute("aria-expanded", "false");
  await expect(tree.locator('[data-kind="sub"][aria-current="true"]')).toHaveCount(1);
});

for (const mode of ["short", "paged", "tail"] as const) {
  const long = mode !== "short", partial = mode === "tail";
  test(partial ? "reading only the last page still delivers the report once" : `a fully read ${mode} report stays visible without another caller turn`, async () => {
    const answer = (long ? "逐项核对完成。".repeat(58) : "") + "检查通过，未发现重复字段。";
    const complete = "已汇总检查结果。";
    let nextPage: string | undefined;
    studio = await launchStudio({ mockScript: req => {
      if (req.lastUserText.includes("【你开的会话")) return { kind: "text", text: "已收到补发的回报。" };
      if (req.lastUserText.includes("独立核查字段")) return { kind: "text", text: answer };
      if (!req.lastUserText.includes("等待并汇总") || !req.tools.length) return defaultScript(req);
      const call = (name: string, args: object) => defaultScript({ ...req, afterToolOutput: false, lastUserText: `[[mcp: ${name} ${JSON.stringify(args)}]]` });
      if (!req.afterToolOutput) return call("session_start", { model: "codex-mock", text: "独立核查字段", title: "字段复核", permission: "read-only", report: true });
      const output = req.lastTool?.output ?? "";
      if (req.lastTool?.name.endsWith("session_start")) {
        const sessionId = /s-[0-9a-f-]{36}/i.exec(output)?.[0];
        if (sessionId) return call("session_wait", { sessionIds: [sessionId], mode: "all", timeoutMs: 25_000 });
      } else if (long && req.lastTool?.name.endsWith("session_wait")) {
        const itemId = /i-[0-9a-f-]{36}/i.exec(output)?.[0];
        if (partial && itemId) return call("task_read_reply", { itemId, offset: 200 });
        nextPage = itemId;
        if (itemId) return call("task_read_reply", { itemId, limit: 200 });
      } else if (nextPage && req.lastTool?.name.endsWith("task_read_reply") && output.includes("逐项核对完成")) {
        const itemId = nextPage;
        nextPage = undefined;
        return call("task_read_reply", { itemId, offset: 200 });
      } else if (output.includes("未发现重复字段")) return { kind: "text", text: complete };
      return { kind: "text", text: "检查中断 " + output.slice(0, 180) };
    } });
    const { page } = studio;
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
    // Keep the task in the background until it finishes. Count even short-lived toasts that cover one another.
    const alerts = mode === "short" ? await page.evaluateHandle(() => {
      const seen = new Set<Element>();
      const watch = new MutationObserver(() => {
        for (const node of document.querySelectorAll(".toast")) if (node.textContent?.includes("「只回传一次」本轮已完成")) seen.add(node);
      });
      watch.observe(document.body, { childList: true, subtree: true });
      return { seen, watch };
    }) : undefined;
    const { session } = await studio.api<{ session: Session }>("POST", "/api/tasks", {
      title: "只回传一次", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: "等待并汇总" },
    });
    const history = () => studio!.api<SessionItem[]>("GET", `/api/sessions/${session.id}/items`);
    if (alerts) {
      await expect.poll(async () => (await history()).some(i => i.type === "user" && i.delegationReport?.readInTurn), { timeout: 35_000 }).toBe(true);
      await expect.poll(() => alerts.evaluate(x => x.seen.size)).toBeGreaterThan(0);
    }
    await page.getByTestId("task-card").filter({ hasText: "只回传一次" }).click();
    await expect(page.getByTestId("msg-agent").last()).toContainText(partial ? "已收到补发的回报" : complete, { timeout: 35_000 });
    const row = page.getByTestId("delegation-row");
    await expect(row.locator(".delegation-state")).toHaveText("已回传");
    await row.locator(".delegation-chevron").click();
    await expect(row.locator(".delegation-report")).toContainText(long ? "逐项核对完成" : "未发现重复字段");
    await expect(page.getByTestId("thread").getByTestId("msg-user").filter({ hasText: "【你开的会话" })).toHaveCount(0);
    await screenshot(studio.app, "studio", partial ? "lead-partial-read" : "lead-full-read-" + mode, page);
    const items = await history();
    expect(items.filter(i => i.type === "turn").map(i => i.state)).toEqual(partial ? ["completed", "completed"] : ["completed"]);
    expect(items.flatMap(i => i.type === "tool" && i.kind === "mcp" ? [i.name] : []))
      .toEqual(["amo.session_start", "amo.session_wait", ...Array(partial ? 1 : long ? 2 : 0).fill("amo.task_read_reply")]);
    expect(items.filter(i => i.type === "user" && i.delegationReport)).toHaveLength(1);
    expect(studio.mock!.requests.filter(r => r.lastUserText.includes("【你开的会话"))).toHaveLength(partial ? 1 : 0);
    if (alerts) expect(await alerts.evaluate(x => { x.watch.disconnect(); return x.seen.size; })).toBe(1);
  });
}

test("a stopped assistant and its next direct request still notify while the caller works", async () => {
  studio = await launchStudio({ mockScript: req => {
    if (!req.tools.length) return defaultScript(req);
    if (req.afterToolOutput) return { kind: "text", text: "主会话仍在汇总其他资料。", waitMs: 30_000 };
    if (req.lastUserText.includes("请单独核对数量")) return { kind: "text", text: "已单独核对，共三项。", chunks: 2, delayMs: 150 };
    if (req.lastUserText.includes("逐项核对配置"))
      return { kind: "text", text: "正在逐项核对配置中的字段和数量。", chunks: 12, delayMs: 1500 };
    if (req.lastUserText.includes("请安排配置助手"))
      return defaultScript({ ...req, lastUserText: '[[mcp: session_start {"text":"逐项核对配置","title":"配置助手","model":"codex-mock","permission":"read-only","report":true}]]' });
    return defaultScript(req);
  } });
  const { app, page } = studio;
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const { session } = await studio.api<{ session: Session }>("POST", "/api/tasks", {
    title: "检查配置", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: "请安排配置助手" },
  });
  const sessions = async () => (await studio!.api<{ sessions: Session[] }>("GET", "/api/state")).sessions;
  const child = async () => (await sessions()).find(s => s.startedBy === session.id);
  await expect.poll(async () => (await child())?.status, { timeout: 30_000 }).toBe("running");
  const path = `/api/sessions/${(await child())!.id}`;
  await expect.poll(async () => (await studio!.api<SessionItem[]>("GET", path + "/items")).some(i => i.type === "agent" && i.streaming)).toBe(true);
  await studio.api("POST", path + "/interrupt", {});
  const toast = page.getByTestId("toast");
  await expect(toast).toContainText("「检查配置」被中断");
  await screenshot(app, "studio", "lead-helper-interrupted", page);
  await studio.api("POST", path + "/messages", { text: "请单独核对数量" });
  await expect(toast).toContainText("「检查配置」本轮已完成");
  expect((await sessions()).find(s => s.id === session.id)?.status).toBe("running");
  await screenshot(app, "studio", "lead-helper-direct", page);
  await toast.getByRole("button", { name: "前往处理" }).click();
  await expect(page.getByTestId("msg-agent").last()).toContainText("已单独核对，共三项。");
  await screenshot(app, "studio", "lead-helper-open", page);
});

test("a report queued during the caller's turn can be sent directly from its delegation", async () => {
  studio = await launchStudio({
    transcriptView: "compact",
    mockScript: (request) => request.afterToolOutput ? { kind: "text", text: "正在汇总", waitMs: 30_000 }
      : request.lastUserText.includes("【你开的会话") ? { kind: "text", text: "主会话已收到检查结果" } : defaultScript(request),
    claudeMockScript: (request) => request.lastUserText.includes("检查掉落表") ? { kind: "text", text: "已核对 3 张掉落表，未发现重复配置。" } : defaultClaudeScript(request),
  });
  const { app, page } = studio;
  const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const text = `[[mcp: session_start ${JSON.stringify({ text: "检查掉落表", title: "掉落表检查", model: "claude-mock", permission: "read-only", report: true })}]]`;
  await studio.api("POST", "/api/tasks", { title: "检查数值配置", workspaceId: workspace.id, firstSession: { profileId: "codex-mock", text } });
  await page.getByTestId("task-card").first().click();
  const row = page.getByTestId("delegation-row");
  const state = row.locator(".delegation-state");
  await expect(state).toHaveText("已完成 · 等待主会话接收", { timeout: 40_000 });
  await expect(page.getByTestId("delegation-summary")).toContainText("1 个结果等待主会话接收");
  await expect(page.getByTestId("msg-user").filter({ hasText: "已核对 3 张" })).toHaveCount(0);
  await expect(row.locator(".delegation-report")).toBeHidden();
  await state.click();
  await expect(row.locator(".delegation-report")).toContainText("已核对 3 张");
  await expect(row.getByTestId("msg-delivery")).toContainText("主会话本轮结束后自动送达");
  await screenshot(app, "studio", "delegation-report-queued", page);
  await row.getByTestId("send-now").click();
  await expect(state).toHaveText("已回传", { timeout: 20_000 });
  await expect(row.getByTestId("msg-delivery")).toHaveCount(0);
  await expect(row.locator(".delegation-report")).toBeVisible();
  await expect(page.getByTestId("thread")).toContainText("主会话已收到检查结果", { timeout: 20_000 });
  await screenshot(app, "studio", "delegation-report-delivered", page);
});

test("a reused child stays visible when its launch is outside the loaded history", async () => {
  let childId = "";
  studio = await launchStudio({ transcriptView: "compact", taskSidebar: false, mockScript: req => {
    if (!req.tools.length) return defaultScript(req);
    if (req.lastUserText.includes("【你开的会话")) return { kind: "text", text: "已汇总检查结果。" };
    if (req.afterToolOutput) return { kind: "text", text: "主会话检查完成。", waitMs: req.lastTool?.name.endsWith("session_send") ? 30_000 : 0 };
    if (req.lastUserText.includes("请再核对一次"))
      return defaultScript({ ...req, lastUserText: `[[mcp: session_send ${JSON.stringify({ sessionId: childId, text: "复核修改后的数量" })}]]` });
    if (req.lastUserText.includes("复核修改后的数量")) return { kind: "text", text: "复核完成，共 7 项配置。", waitMs: 9000 };
    if (req.lastUserText.includes("请安排初查"))
      return defaultScript({ ...req, lastUserText: '[[mcp: session_start {"text":"初次检查字段","title":"配置复核","model":"codex-mock","permission":"read-only","report":true}]]' });
    return defaultScript(req);
  } });
  const { app, page } = studio;
  const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const { session } = await studio.api<{ session: Session }>("POST", "/api/tasks", {
    title: "配置检查", workspaceId: workspace.id, firstSession: { profileId: "codex-mock", text: "请安排初查" },
  });
  const path = `/api/sessions/${session.id}`;
  const history = () => studio!.api<SessionItem[]>("GET", path + "/items");
  await expect.poll(async () => {
    const items = await history();
    return items.some(i => i.type === "user" && i.delegationReport && !i.delivery) && !items.some(i => i.type === "turn" && i.state === "running");
  }, { timeout: 35_000 }).toBe(true);
  const first = await history();
  childId = first.find(i => i.type === "delegation")!.childSessionId;
  // Limit the initial page to the follow-up, just as when the first turns have scrolled out of the tail.
  await page.route(url => url.pathname === path + "/items", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: (await response.json() as SessionItem[]).filter(i => i.seq > first.at(-1)!.seq) });
  });
  await studio.api("POST", path + "/messages", { text: "请再核对一次" });
  await expect.poll(async () => (await history()).some(i => i.type === "tool" && i.name.endsWith("session_send") && i.status === "completed"), { timeout: 20_000 }).toBe(true);
  await page.getByTestId("task-card").first().click();
  await expect(page.getByTestId("thread")).toContainText("请再核对一次");
  const dock = page.getByTestId("delegation-summary");
  const row = page.getByTestId("delegation-row");
  const state = row.locator(".delegation-state");
  await expect(dock).toHaveText("1 个运行中");
  await expect(state).toHaveText("运行中");
  await expect(row.locator(".delegation-model-mark .mark")).toHaveText("M");
  await expect(row.locator(".delegation-name")).toHaveText("Mock Model · 思考强度 高 · 配置复核");
  await screenshot(app, "studio", "delegation-paged-running", page);
  await dock.click();
  const list = page.getByTestId("delegation-summary-list");
  await expect(list).toContainText("已回传 0 / 1");
  await expect(list.locator(".delegation-entry")).toContainText("配置复核运行中");
  await screenshot(app, "studio", "delegation-paged-list", page);
  await page.keyboard.press("Escape");
  await expect(list).toBeHidden();
  await expect(state).toHaveText("已完成 · 等待主会话接收", { timeout: 25_000 });
  await expect(dock).toHaveText("1 个结果等待主会话接收");
  await expect(page.getByTestId("msg-user").filter({ hasText: "复核完成，共 7 项配置。" })).toHaveCount(0);
  await expect(row.locator(".delegation-report")).toBeHidden();
  await screenshot(app, "studio", "delegation-paged-queued", page);
  await state.click();
  await expect(row.locator(".delegation-report")).toContainText("复核完成，共 7 项配置。");
  await screenshot(app, "studio", "delegation-paged-open", page);
  await row.getByTestId("send-now").click();
  await expect(state).toHaveText("已回传", { timeout: 20_000 });
  await expect(dock).toHaveCount(0, { timeout: 20_000 });
  await expect(row.getByTestId("msg-delivery")).toHaveCount(0);
  await expect(page.getByTestId("msg-agent").last()).toContainText("已汇总检查结果。");
  await screenshot(app, "studio", "delegation-paged-delivered", page);
});

for (const reportsOnly of [false, true]) test(`the delegation keeps previous results and retries only the failed message${reportsOnly ? " with reports alone" : ""}`, async () => {
  studio = await launchStudio({ claudeMockScript: req => req.lastUserText.includes("核对配置")
    ? { kind: "text", text: "初查完成，共 3 项配置。" } : defaultClaudeScript(req) });
  const { page } = studio;
  const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const text = `[[mcp: session_start ${JSON.stringify({ text: "核对配置", title: "配置检查", model: "claude-mock", permission: "read-only", report: true })}]]`;
  const { session } = await studio.api<{ session: Session }>("POST", "/api/tasks", { title: "历史回传", workspaceId: workspace.id, firstSession: { profileId: "codex-mock", text } });
  const path = `/api/sessions/${session.id}/items`;
  const items = () => studio!.api<SessionItem[]>("GET", path);
  await expect.poll(async () => (await items()).filter(item => item.type === "turn" && item.state === "completed").length, { timeout: 40_000 }).toBe(2);
  const history = await items();
  const original = history.find(item => item.type === "user" && item.delegationReport);
  if (original?.type !== "user") throw new Error("Missing delegation report");
  // Simulate a later transport failure without breaking the shared test runtime.
  const failed = { ...original, id: "retry-report", seq: history.at(-1)!.seq + 1, text: "再次核对完成", delivery: "unsent", deliveryReason: "连接断开" };
  await page.route(url => url.pathname === path, route => route.fulfill({ json: reportsOnly ? [original, failed] : [...history, failed] }));
  const retry = `**${path}/${failed.id}/resend`;
  await page.route(retry, route => route.fulfill({ json: { mode: "sent" } }));
  await page.getByTestId("task-card").first().click();
  const row = page.getByTestId("delegation-row");
  await expect(row.locator(".delegation-state")).toHaveText("回传失败");
  if (reportsOnly) {
    await expect(page.getByTestId("delegation-summary")).toHaveText("1 个出错");
    await expect(row.locator(".delegation-name")).toHaveText("mock-claude · 默认思考强度 · 配置检查");
    await expect(row.locator(".delegation-model-mark .mark")).toHaveText("M");
    await expect(page.getByTestId("msg-user")).toHaveCount(0);
    await expect(row.locator(".delegation-report").first()).toBeHidden();
  }
  await row.locator(".delegation-chevron").click();
  const reports = row.locator(".delegation-report");
  await expect(reports).toHaveCount(2);
  await expect(reports.first()).toContainText("初查完成，共 3 项配置。");
  await expect(reports.first().getByTestId("resend")).toHaveCount(0);
  await expect(reports.last()).toContainText("再次核对完成");
  await expect(reports.last()).toContainText("连接断开");
  if (reportsOnly) await screenshot(studio.app, "studio", "delegation-paged-retry", page);
  const request = page.waitForRequest(retry);
  await reports.last().getByTestId("resend").click();
  expect((await request).method()).toBe("POST");
});

test("the caller shows a live child above the composer while it is idle", async () => {
  studio = await launchStudio({ transcriptView: "compact", mockScript: (request) => request.lastUserText.includes("[[delegation-delay]]")
    ? { kind: "text", text: "接入代码已完成", waitMs: 16_000 }
    : defaultScript(request) });
  const { app, page } = studio;
  const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  const text = `[[mcp: session_start ${JSON.stringify({ text: "[[delegation-delay]]", title: "接入代码", model: "codex-mock", permission: "read-only", report: true })}]]`;
  await studio.api("POST", "/api/tasks", { title: "动画联调", workspaceId: workspace.id, firstSession: { profileId: "claude-mock", text } });

  await page.getByTestId("task-card").first().click();
  const progress = page.getByTestId("delegation-summary");
  const list = page.getByTestId("delegation-summary-list");
  const row = page.getByTestId("delegation-row");
  await expect(progress).toContainText("1 个运行中 · 等待回传", { timeout: 20_000 });
  await expect(row).toContainText("接入代码");
  const composer = page.getByLabel("输入消息");
  await composer.fill("动画再快一点");
  const before = await composer.boundingBox();
  const thread = page.getByTestId("thread");
  const threadBefore = await thread.boundingBox();
  await progress.click();
  await expect(list).toContainText("已回传 0 / 1");
  await expect(list).toBeVisible();
  expect(await thread.boundingBox()).toEqual(threadBefore);
  expect((await composer.boundingBox())?.y).toBe(before?.y);
  await composer.click();
  await expect(list).toBeHidden();
  await expect(composer).toBeFocused();
  await progress.click();
  await expect(list.locator(".delegation-summary-head .delegation-model")).toHaveCount(1);
  await expect(list.locator(".delegation-entry .delegation-model")).toHaveCount(0);
  await expect(list.locator(".delegation-entry")).toContainText("运行中");
  await list.getByText("已回传 0 / 1").click();
  await expect(list).toBeHidden();
  await progress.click();
  await page.keyboard.press("Escape");
  await expect(progress).toBeFocused();
  await expect(list).toBeHidden();
  await progress.click();
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await screenshot(app, "studio", "delegation-summary-dark", page);
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await screenshot(app, "studio", "delegation-summary-light", page);
  await list.getByRole("button", { name: /接入代码/ }).click();
  await expect(page.getByTestId("thread")).toContainText("[[delegation-delay]]");
  await page.getByRole("button", { name: "后退", exact: true }).click();
  await expect(row).not.toHaveAttribute("open", "");
  await expect(composer).toHaveText("动画再快一点");
  await expect(row).toContainText("已回传", { timeout: 25_000 });
  await expect(progress).toHaveCount(0, { timeout: 20_000 });
  await expect(page.getByTestId("delegation-summary-list")).toHaveCount(0);
  await expect(composer).toHaveText("动画再快一点");
  await expect(page.getByTestId("msg-agent").last()).toContainText("接入代码已完成", { timeout: 20_000 });
  await row.locator(".delegation-chevron").click();
  await expect(row.locator(".delegation-details")).toBeVisible();
  await expect(row.locator(".delegation-report")).toContainText("接入代码已完成");
  await row.locator(".delegation-chevron").click();
  await expect(row.locator(".delegation-details")).toBeHidden();
  await row.locator(".delegation-name").click();
  await expect(page.getByTestId("thread")).toContainText("[[delegation-delay]]");
});

test("a question in a delegated session can be opened from the caller's summary", async () => {
  studio = await launchStudio({ claudeMockScript: (request) => defaultClaudeScript(request.lastUserText.includes("[[delegation-question]]")
    ? { ...request, lastUserText: "[[ask]]" }
    : request) });
  const { page } = studio;
  const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
  // The read-only workflow omits AskUserQuestion. Match the mock caller's execution mode.
  const text = `[[mcp: session_start ${JSON.stringify({ text: "[[delegation-question]]", title: "动画参数", model: "claude-mock", permission: "full", report: true })}]]`;
  await studio.api("POST", "/api/tasks", { title: "对齐动画参数", workspaceId: workspace.id, firstSession: { profileId: "codex-mock", text } });

  await page.getByTestId("task-card").first().click();
  const progress = page.getByTestId("delegation-summary");
  await expect(progress).toContainText("1 个需要你", { timeout: 30_000 });
  await expect(page.getByTestId("delegation-row")).toContainText("待你回答");
  await progress.click();
  await page.getByTestId("delegation-summary-list").getByRole("button", { name: "查看问题" }).click();
  await expect(page.getByTestId("question-popup")).toBeVisible();
});
