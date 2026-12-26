import { expect, test, type WebSocketRoute } from "@playwright/test";
import type { ResourceQueueEntry, Session, StateSnapshot, Task } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";

test("board, open details and Focus distinguish editor waits from contention as the same ticket changes", async () => {
  const studio = await launchStudio();
  try {
    const { app, page, api } = studio;
    const entries: ResourceQueueEntry[] = [];
    for (const title of ["合成引导检查", "背包交互验证"]) {
      const { task } = await api<{ task: Task }>("POST", "/api/tasks", { title, column: "doing" });
      const session = await api<Session>("POST", `/api/tasks/${task.id}/sessions`, { profileId: "codex-mock" });
      entries.push({ provider: "unity-editor", resourceId: "editor", label: "编辑器", projectName: "示例工程", taskTitle: title, taskId: task.id,
        sessionId: session.id, since: Date.now() - 125000, state: "queued", position: entries.length + 1, waitReason: entries.length ? "reserved" : "playing" });
    }
    const state = await api<StateSnapshot>("GET", "/api/state");
    state.tasks = state.tasks.map(t => ({ ...t, column: "doing" }));
    state.sessions = state.sessions.map(s => ({ ...s, status: "idle" }));
    await app.context().route("**/api/state", route => route.fulfill({ json: state }));
    await app.context().route("**/api/resource-queues", route => route.fulfill({ json: entries }));
    const sockets: WebSocketRoute[] = [];
    await app.context().routeWebSocket(/\/api\/events\?/, ws => { sockets.push(ws); ws.connectToServer(); });
    const refresh = () => sockets.forEach(ws => ws.send(JSON.stringify({ type: "resource-queues.changed" })));
    await page.reload();
    await page.getByTestId("scope-all").click();
    const card = page.getByTestId("task-card").filter({ hasText: "合成引导检查" }).getByTestId("card-resource-queue");
    const other = page.getByTestId("task-card").filter({ hasText: "背包交互验证" }).getByTestId("card-resource-queue");
    const count = page.getByTestId("board-resource-count");
    await expect(card).toHaveText("等待退出播放");
    await expect(card).toHaveAttribute("title", /退出播放后将自动继续，已等待 2 分钟/);
    await expect(other).toHaveText("排队第 2 位");
    await expect(other.locator(".lucide-hourglass")).toHaveCount(1);
    await expect(count).toHaveText("1 项等待 · 1 项排队");
    await screenshot(app, "studio", "editor-wait-board", page);
    await page.getByRole("button", { name: "更多工具", exact: true }).click();
    const opened = app.waitForEvent("window");
    await page.getByRole("button", { name: /^Focus/ }).click();
    const focus = await opened;
    const chip = focus.getByTestId("focus-working-entry").filter({ hasText: "合成引导检查" }).getByTestId("focus-queue-chip");
    await expect(chip).toHaveText("等待退出播放");
    await expect(chip).toHaveAttribute("title", /示例工程.*已等待 2 分钟/);
    await screenshot(app, "studio", "editor-wait-focus", focus, "focus");
    entries.pop();
    refresh();
    await expect(count).toHaveText("1 项等待");
    await expect(other).toHaveCount(0);
    await card.click();
    const dialog = page.getByTestId("resource-dialog");
    const row = dialog.locator(".is-target");
    await expect(row).toContainText("退出播放后将自动继续");
    await expect(dialog).not.toContainText(/排队|第 \d+ 位|无需手动操作/);
    await screenshot(app, "studio", "editor-wait-detail", page);
    for (const [reason, label, hint] of [
      ["playing", "等待退出播放", "含暂停"], ["compiling", "等待编译完成", "编辑器正在编译"], ["refreshing", "等待资源刷新", "编辑器正在刷新资源"],
      ["unsaved", "等待处理未保存内容", "不会替你保存或丢弃改动"],
      ["checking", "检查编辑器状态", "正在确认编辑器是否空闲"], ["claimable", "等待领取", "等待会话重新申请"],
      ["unknown", "等待中", "等待原因尚未确认"],
    ] as const) {
      entries[0]!.waitReason = reason;
      refresh();
      await expect(card).toHaveText(label);
      await expect(chip).toHaveText(label);
      await expect(card).toHaveAttribute("title", new RegExp(hint));
      await expect(chip).toHaveAttribute("title", new RegExp(hint));
      await expect(row.locator(".rq-state-tag")).toHaveText(label);
      for (const target of [card, chip, row]) await expect(target.locator(".lucide-clock")).toHaveCount(1);
      await expect(row).toContainText(hint);
      await expect(row).toContainText("已等 2 分");
      await expect(dialog.locator(".rq-head-text small")).toHaveText("1 项等待");
      if (reason === "unsaved") await screenshot(app, "studio", "unity-foreground-unsaved", page);
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    entries[0]!.waitReason = "occupied";
    refresh();
    await expect(count).toHaveText("1 项排队");
    await expect(chip).toHaveText("排队第 1 位");
    await expect(card).toHaveText("排队第 1 位");
    await expect(card.locator(".lucide-hourglass")).toHaveCount(1);
    await expect(chip.locator(".lucide-hourglass")).toHaveCount(1);
    await card.click();
    await expect(row.locator(".rq-icon")).toHaveText("1");
    await expect(row).not.toContainText("退出播放");
    delete entries[0]!.position;
    delete entries[0]!.waitReason;
    entries[0]!.state = "acquired";
    entries[0]!.since = Date.now();
    for (const [operation, label] of [["compile", "编译中"], ["inspect", "核查中"], [undefined, "实测中"]] as const) {
      entries[0]!.operation = operation;
      refresh();
      await expect(card).toHaveText(label);
      await expect(chip).toHaveText(label);
      await expect(card.locator(".rq-pulse-dot")).toHaveCount(1);
      await expect(row.locator(".lucide-play")).toHaveCount(1);
      await expect(row.locator(".rq-state-tag")).toHaveText(label);
      await expect(dialog.locator(".rq-head-text small")).toHaveText("1 项" + label);
      await expect(count).toHaveCount(0);
    }
  } finally { await studio.close(); }
});

test("queue entries show inline chips in Focus, surface failures as attention, and keep full details on the board", async () => {
  const studio = await launchStudio();
  try {
    const { app, page, api } = studio;
    expect(await api("GET", "/api/resource-queues")).toEqual([]);
    const entries: ResourceQueueEntry[] = [];
    for (const title of ["家园建筑升级引导", "合成奖励弹窗动效", "每日签到入口适配"]) {
      const { task } = await api<{ task: Task }>("POST", "/api/tasks", { title, column: "doing" });
      const session = await api<Session>("POST", `/api/tasks/${task.id}/sessions`, { profileId: "codex-mock" });
      const n = entries.length;
      entries.push({ provider: "unity-editor", resourceId: "game", label: "Unity", projectName: "示例工程", taskTitle: title, taskId: task.id,
        sessionId: session.id, since: Date.now() - (12 - 4 * n) * 60000, ...(n ? { state: "queued", position: n } : { state: "acquired" }) });
    }
    const state = await api<StateSnapshot>("GET", "/api/state");
    state.tasks = state.tasks.map(t => ({ ...t, column: "doing" }));
    state.sessions = state.sessions.map(s => ({ ...s, status: s.id === entries[0]!.sessionId ? "running" : "idle" }));
    await app.context().route("**/api/state", route => route.fulfill({ json: state }));
    await app.context().route("**/api/resource-queues", route => route.fulfill({ json: entries }));
    await page.reload();
    await page.getByTestId("scope-all").click();
    const card = page.getByTestId("task-card").filter({ hasText: "合成奖励" });
    await expect(card.locator(".card-footer").getByTestId("card-resource-queue")).toContainText("第 1 位");
    expect(await card.locator(".card-status").evaluate(el => el.getBoundingClientRect().height)).toBeLessThanOrEqual(22);
    await expect(page.getByTestId("board-resource-count")).toContainText("2 项排队");
    await screenshot(app, "studio", "resource-queue-board", page);
    await card.getByTestId("card-resource-queue").click();
    const dialog = page.getByTestId("resource-dialog");
    await expect(dialog).toContainText("家园建筑升级引导");
    await expect(dialog).not.toContainText(/Unity|其他引擎/i);
    await expect(dialog.locator(".is-target")).toContainText("合成奖励");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await page.getByTestId("board-resource-count").click();
    await dialog.getByRole("button", { name: "关闭队列详情" }).click();
    await page.getByRole("button", { name: "更多工具", exact: true }).click();
    const opened = app.waitForEvent("window");
    await page.getByRole("button", { name: /^Focus/ }).click();
    const focus = await opened;
    await expect(focus.getByTestId("focus-working")).toContainText("家园建筑升级引导");
    await expect(focus.getByTestId("focus-working")).toContainText("合成奖励弹窗动效");
    await expect(focus.getByTestId("focus-panel")).not.toContainText("等待实测");
    await expect(focus.getByTestId("focus-resource-count")).toHaveCount(0);
    await expect(focus.getByTestId("focus-running")).toContainText("运行中 3");
    await expect(focus.getByTestId("focus-working-entry").filter({ hasText: "家园建筑升级引导" }).getByTestId("focus-queue-chip")).toContainText("实测中");
    const queuedRow = focus.getByTestId("focus-working-entry").filter({ hasText: "合成奖励弹窗动效" });
    await expect(queuedRow.getByTestId("focus-queue-chip")).toContainText("排队第 1 位");
    await screenshot(app, "studio", "resource-queue-focus-inline", focus, "focus");
    await expect(focus.getByTestId("resource-dialog")).toHaveCount(0);
    await focus.getByTestId("focus-compact").click();
    await expect(focus.getByTestId("focus-panel")).not.toContainText("排队");
    await focus.getByTestId("focus-compact").click();
    entries.shift();
    delete entries[0]!.position;
    entries[0] = { ...entries[0]!, state: "offered", expiresAt: Date.now() + 120000 };
    await page.reload();
    await expect(card.getByTestId("card-resource-queue")).toContainText("唤醒中");
    await expect(card).toContainText(/剩余 \d+:\d+/);
    entries[1] = { ...entries[1]!, provider: "another-editor", label: "其他引擎", position: 1 };
    delete entries[0]!.expiresAt;
    entries[0] = { ...entries[0]!, state: "failed", failure: { id: "example", reason: "唤醒超时" } };
    let retried = false;
    await app.context().route("**/api/resource-queues/unity-editor/retry", route => {
      retried = route.request().postDataJSON().failureId === "example";
      entries[1] = { ...entries[1]!, state: "queued", position: 1 };
      delete entries[0]!.failure;
      entries[0] = { ...entries[0]!, state: "queued", position: 1 };
      return route.fulfill({ json: { ok: true } });
    });
    await page.reload();
    await expect(card.getByTestId("card-resource-queue")).toContainText("排队异常");
    await focus.reload();
    await expect(focus.getByTestId("focus-needs")).toContainText("需要你 1");
    await expect(focus.getByTestId("focus-queue-failure")).toContainText("排队异常");
    await screenshot(app, "studio", "resource-queue-focus-failure", focus, "focus");
    await card.getByTestId("card-resource-queue").click();
    const detail = page.getByTestId("resource-dialog");
    await expect(detail).not.toContainText("每日签到");
    const tabs = detail.getByRole("tab");
    await expect(tabs).toHaveCount(2);
    await expect(detail).not.toContainText(/Unity|其他引擎|game/i);
    await expect(tabs.nth(0)).toContainText("示例工程 · 队列 1");
    await expect(tabs.nth(1)).toContainText("示例工程 · 队列 2");
    await screenshot(app, "studio", "resource-queue-board-failure", page);
    await tabs.nth(0).click();
    await expect(detail).toContainText("每日签到");
    await expect(detail).not.toContainText("合成奖励");
    await tabs.nth(1).click();
    // Same display name, now with a second kind of exclusive tool. No provider branding is exposed.
    entries[1] = { ...entries[1]!, activity: "build", state: "acquired" };
    delete entries[1]!.position;
    await page.reload();
    await card.getByTestId("card-resource-queue").click();
    await expect(tabs.nth(0)).toContainText("示例工程 · 构建");
    await expect(tabs.nth(1)).toContainText("示例工程 · 实测");
    await tabs.nth(0).click();
    await expect(detail).toContainText("构建中");
    await expect(detail).not.toContainText(/Unity|其他引擎|game/i);
    await screenshot(app, "studio", "resource-queue-build", page);
    await tabs.nth(1).click();
    await detail.getByRole("button", { name: "重新排队" }).click();
    await detail.getByRole("button", { name: "关闭队列详情" }).click();
    await expect(page.getByTestId("board-resource-count")).toContainText("2 项排队");
    expect(retried).toBe(true);
    entries[0] = { ...entries[0]!, state: "failed", failure: { id: "new-attempt", reason: "编辑器状态无法确认" } };
    delete entries[0]!.position;
    const sockets: WebSocketRoute[] = [];
    await focus.routeWebSocket(/\/api\/events\?/, ws => { sockets.push(ws); ws.connectToServer(); });
    await app.context().route("**/api/resource-queues/unity-editor/cancel", route => {
      expect(route.request().postDataJSON()).toEqual({ failureId: "new-attempt" });
      entries.shift();
      sockets.forEach(ws => ws.send(JSON.stringify({ type: "resource-queues.changed" })));
      return route.fulfill({ json: { ok: true } });
    });
    await page.reload();
    await focus.reload();
    await expect(focus.getByTestId("focus-queue-failure")).toContainText("编辑器状态无法确认");
    await expect.poll(() => sockets.length).toBeGreaterThan(0);
    await card.getByTestId("card-resource-queue").click();
    await detail.getByRole("button", { name: "取消排队" }).click();
    await expect(detail).toContainText("当前已无任务等待或使用此资源");
    await detail.getByRole("button", { name: "关闭队列详情" }).click();
    await expect(card.getByTestId("card-resource-queue")).toHaveCount(0);
    await expect(page.getByTestId("board-resource-count")).toContainText("1 项排队");
    await expect(focus.getByTestId("focus-working")).toContainText("每日签到");
    await expect(focus.getByTestId("focus-queue-failure")).toHaveCount(0);
    await expect(focus.getByTestId("focus-panel")).not.toContainText("合成奖励弹窗动效");
    await screenshot(app, "studio", "resource-queue-focus-cancelled", focus, "focus");
  } finally { await studio.close(); }
});
