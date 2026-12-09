import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { startHost, StaticCredentialReader } from "@amo-studio/host";
import { removeTempDir } from "@amo-studio/testkit";
import { launchStudio, screenshot, studioRoot } from "../support/studio.js";

const title = "Long transcript stream";
const turns = 200;
const chunks = Array.from({ length: 240 }, (_, i) => `[${i}]`);
const replyId = "stream-reply";

async function measure(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Debugger.enable");
  await cdp.send("Profiler.enable");
  await cdp.send("Profiler.startPreciseCoverage", { callCount: true });
  return async () => {
    const { result } = await cdp.send("Profiler.takePreciseCoverage");
    await cdp.send("Profiler.stopPreciseCoverage");
    const script = result.find((s) => /\/assets\/main-[^/]+\.js$/.test(s.url));
    if (!script) throw new Error("Studio renderer bundle missing from coverage");
    const { scriptSource } = await cdp.send("Debugger.getScriptSource", { scriptId: script.scriptId });
    const count = (marker: RegExp) => {
      const offset = scriptSource.search(marker);
      const ranges = script.functions.map((f) => f.ranges[0]!)
        .filter((r) => r.startOffset <= offset && r.endOffset > offset)
        .sort((a, b) => (a.endOffset - a.startOffset) - (b.endOffset - b.startOffset));
      if (!ranges.length) throw new Error(`Missing render counter for ${marker}`);
      return ranges[0]!.count;
    };
    const counters = {
      transcriptRenders: count(/"data-testid":\s*["'`]turn-earlier["'`]/),
      turnRenders: count(/"data-testid":\s*["'`]turn["'`],\s*"data-key"/),
    };
    await cdp.detach();
    return counters;
  };
}

test("dense deltas and older item updates stay consistent across Studio windows", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-e2e-stream-"));
  const project = join(root, "project");
  mkdirSync(project);
  const host = await startHost({
    dataDir: join(root, "data"), port: 0, uiDir: join(studioRoot, "packages/ui/dist"),
    profiles: [{ id: "stream-fixture", label: "Stream fixture", runtime: "codex", model: "mock-model", provider: null }],
    credentials: new StaticCredentialReader({}),
    localClaudeHome: join(root, "claude"), claudeConfigFile: join(root, "claude.json"),
  });
  const { service } = host;
  const { store } = service;
  let studio: Awaited<ReturnType<typeof launchStudio>> | undefined;
  try {
    const workspace = store.addWorkspace({ name: title, path: project });
    const task = store.createTask({ title, workspaceId: workspace.id });
    const session = store.createSession({
      taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "stream-fixture",
      workspaceId: workspace.id, title, status: "idle", writer: "workbench", runtimeRef: null,
    });
    const createdAt = new Date().toISOString();
    const base = { sessionId: session.id, createdAt };
    const raw = (turnId: string) => ({ runtime: "codex" as const, method: "fixture", turnId });
    const old = { ...base, raw: raw("history-100") };
    const tool = { ...old, id: "old-tool", type: "tool", kind: "command", name: "shell", summary: "old command", detail: "before", status: "running" } as const;
    const approval = { ...old, id: "old-approval", type: "approval", approvalId: "a", kind: "command", summary: "old approval", state: "pending" } as const;
    const question = { ...old, id: "old-question", type: "question", source: "mcp-form", message: "old form", state: "pending" } as const;
    for (let i = 0; i < turns; i++) {
      const turnId = `history-${i}`;
      store.appendItem({ ...base, id: `user-${i}`, raw: raw(turnId), type: "user", text: `History prompt ${i}` });
      store.appendItem({ ...base, id: `turn-${i}`, type: "turn", turnId, state: "completed", startedAt: createdAt, endedAt: createdAt });
      if (i === 100) {
        store.appendItem(tool);
        store.appendItem(approval);
        store.appendItem(question);
      }
      store.appendItem({ ...base, id: `answer-${i}`, raw: raw(turnId), type: "agent", markdown: `History reply ${i}`, streaming: false });
    }

    studio = await launchStudio({ root, mockModel: false });
    const { page, app } = studio;
    const secondWindow = app.waitForEvent("window");
    await app.evaluate(({ BrowserWindow }, preload) => {
      const first = BrowserWindow.getAllWindows()[0]!;
      const win = new BrowserWindow({
        width: 1440, height: 900, x: -32000, y: -32000, show: false, focusable: false, skipTaskbar: true,
        webPreferences: { preload, backgroundThrottling: false, sandbox: true },
      });
      void win.loadURL(first.webContents.getURL());
    }, join(studioRoot, "packages/app/dist/preload.cjs"));
    const second = await secondWindow;
    const pages = [page, second];
    for (const window of pages) {
      await window.evaluate(() => {
        localStorage.setItem("amo.transcriptView", "verbose");
        dispatchEvent(new CustomEvent("amo:transcript-view", { detail: "verbose" }));
      });
      await window.getByTestId("task-card").filter({ hasText: title }).click();
      await expect(window.getByTestId("msg-agent").last()).toHaveText("History reply 199");
      await expect(window.getByTestId("turn-earlier")).toHaveCount(1);
      // The old pending form opens as the question card over the conversation; closed the way a person does (it stays
      // pending in its row), so the old tool row below is clickable.
      const card = window.getByTestId("question-popup");
      await expect(card.getByTestId("question-card")).toBeVisible();
      await card.getByRole("button", { name: "关闭问题卡片" }).click();
      await expect(card).toHaveCount(0);
    }
    const oldTurn = page.locator('[data-key="user-100"]');
    await oldTurn.evaluate((el) => el.scrollIntoView({ block: "start" }));
    // Reading above the end: the scroll has reached Thread's onScroll (回到底部 shows), so new turns must not pull it down.
    await expect(page.getByRole("button", { name: "回到底部" })).toBeVisible();
    const anchor = () => oldTurn.evaluate((el) => el.getBoundingClientRect().top);
    const before = await anchor();

    service.publish({ type: "session.upserted", session: store.updateSession(session.id, { status: "running" }) });
    const live = { ...base, raw: raw("live") };
    const append = (item: Parameters<typeof store.appendItem>[0]) => service.publish({ type: "item.appended", item: store.appendItem(item) });
    append({ ...live, id: "stream-user", type: "user", text: "Stream prompt" });
    append({ ...live, id: "stream-turn", type: "turn", turnId: "live", state: "running", startedAt: createdAt });
    append({ ...live, id: replyId, type: "agent", markdown: "Start ", streaming: true });
    const reply = (window: Page) => window.locator(`[data-item-id="${replyId}"]`);
    for (const window of pages) await expect(reply(window)).toHaveText("Start");
    const drawn = await page.getByTestId("turn").count();
    const stopMeasuring = await measure(page);
    const start = performance.now();
    for (let i = 0; i < chunks.length; i += 12) {
      for (const text of chunks.slice(i, i + 12)) service.publish({ type: "item.delta", sessionId: session.id, itemId: replyId, append: text });
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const streamed = `Start ${chunks.join("")}`;
    for (const window of pages) await expect(reply(window)).toHaveText(streamed);
    const visibleMs = Math.round(performance.now() - start);
    const counts = await stopMeasuring();
    console.log(JSON.stringify({ historyTurns: turns, drawn, deltas: chunks.length, ...counts, visibleMs }));
    expect(Math.abs(await anchor() - before)).toBeLessThan(4);

    const update = (id: string, patch: object) => service.publish({ type: "item.updated", item: store.replaceItem({ ...store.getItem(id)!, ...patch }) });
    for (const window of pages) {
      const oldTurn = window.locator('[data-key="user-100"]');
      await expect(oldTurn.getByTestId("approval")).toHaveAttribute("data-state", "pending");
      await expect(oldTurn.getByTestId("question-record")).toHaveAttribute("data-state", "pending");
      await oldTurn.getByTestId("tool").getByRole("button").first().click();
      await expect(oldTurn.locator(".pr-term-out")).toContainText("before");
    }
    const final = `${streamed} END`;
    service.publish({ type: "item.delta", sessionId: session.id, itemId: replyId, append: " END" });
    update(tool.id, { status: "completed", detail: "after", exitCode: 0 });
    update(approval.id, { state: "accepted" });
    update(question.id, { state: "answered", values: {} });
    update(replyId, { streaming: false, markdown: final });
    update("stream-turn", { state: "completed", endedAt: createdAt });
    service.publish({ type: "session.upserted", session: store.updateSession(session.id, { status: "idle" }) });
    for (const window of pages) {
      const oldTurn = window.locator('[data-key="user-100"]');
      await expect(oldTurn.locator(".pr-term-out")).toContainText("after");
      await expect(oldTurn.getByTestId("approval")).toHaveAttribute("data-state", "accepted");
      await expect(oldTurn.getByTestId("question-record")).toHaveAttribute("data-state", "answered");
      await expect(reply(window)).toHaveText(final);
      await expect(reply(window)).not.toHaveAttribute("data-streaming", "true");
      await expect(window.getByTestId("run-status")).toHaveCount(0);
    }
    await page.evaluate(() => dispatchEvent(new CustomEvent("amo:reveal-item", { detail: "answer-0" })));
    await expect(page.locator('[data-item-id="answer-0"]')).toHaveCount(1);
    await screenshot(app, "studio", "transcript-stream", page);
  } finally {
    try {
      await studio?.close({ keepData: true });
    } finally {
      await host.shutdown();
      removeTempDir(root);
    }
  }
});
