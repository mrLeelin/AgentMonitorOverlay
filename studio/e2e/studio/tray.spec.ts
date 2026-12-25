import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import type { Session, SessionItem, Task, Workspace } from "@amo-studio/protocol";
import { launchStudio, screenshot, windowState, type Studio } from "../support/studio.js";

// The Studio tray (2026-10-29, the user): × only hides the workbench (Studio and the Host stay, sessions go on); the
// tray's 打开 Studio brings it back. Stopping the Host always asks for confirmation. A Host stopped
// from elsewhere (the AMO platform's 重启 Studio: POST /api/shutdown) takes the shell with it. Tests have no tray icon:
// its menu is reached through __studioTray / __studioTrayClick, and questions are answered from __amoQuitAnswers.

let studio: Studio | undefined;

test.afterEach(async () => {
  await studio?.close().catch(() => undefined);
  studio = undefined;
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

const tray = (s: Studio) => s.app.evaluate(() => (globalThis as { __studioTray?: () => string[] }).__studioTray!());
const trayClick = (s: Studio, label: string) => s.app.evaluate((_e, l) => (globalThis as { __studioTrayClick?: (l: string) => void }).__studioTrayClick!(l), label);
const health = async (s: Studio) => {
  const { url } = JSON.parse(readFileSync(join(s.dataDir, "host.json"), "utf8")) as { url: string };
  return (await (await fetch(`${url}/api/health`)).json()) as { ok: boolean; pid: number; running: number; version: string };
};

test("× hides the workbench; stopping the backend asks before interrupting a session", async () => {
  studio = await launchStudio();
  const s = studio;
  const { page, app, dataDir } = s;
  await expect(page.getByTestId("host-status")).toHaveText("Host 运行中");
  const shellPid = await app.evaluate(() => process.pid);
  const first = await health(s);
  // The Host says the Studio that started it ("dev" from the sources), and the shell where it is (for the platform).
  expect(first).toMatchObject({ ok: true, running: 0, version: "dev" });
  const hostPid = first.pid;
  expect(JSON.parse(readFileSync(join(dataDir, "shell.json"), "utf8"))).toMatchObject({ pid: shellPid, version: "dev" });
  expect(await tray(s)).toEqual(["打开 Studio", "重启 Studio", "—", "退出 Studio（会话继续）", "停止后台并退出"]);
  const image = await app.evaluate(async ({ BrowserWindow }) => {
    const preview = (globalThis as { __studioTrayPreview?: () => { width: number; height: number; html: string } }).__studioTrayPreview!();
    const win = new BrowserWindow({ width: preview.width, height: preview.height, show: false, frame: false, webPreferences: { backgroundThrottling: false } });
    try {
      // A hidden preview can finish navigation before Chromium has produced a frame to capture.
      const painted = new Promise<void>(resolve => win.once("ready-to-show", () => resolve()));
      await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(preview.html));
      win.webContents.setZoomFactor(1);
      await painted;
      const shot = await win.webContents.capturePage();
      if (shot.isEmpty()) throw new Error("托盘预览截图为空");
      return shot.toPNG().toString("base64");
    } finally { win.destroy(); }
  });

  // ---- ×: the window is hidden, not closed; the app and the Host go on.
  await page.getByRole("group", { name: "窗口" }).getByRole("button", { name: "关闭" }).click();
  await expect.poll(async () => (await windowState(app)).visible).toBe(false);
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => !w.webContents.getURL().includes("#")).length)).toBe(1);
  expect(alive(shellPid)).toBe(true);
  expect(alive(hostPid)).toBe(true);
  expect((await health(s)).ok).toBe(true);
  // ---- 打开 Studio: back (shown without taking focus, as test windows are).
  await trayClick(s, "打开 Studio");
  await expect.poll(async () => (await windowState(app)).visible).toBe(true);
  expect(await windowState(app)).toMatchObject({ focused: false, onScreen: false });
  await expect(page.getByTestId("host-status")).toHaveText("Host 运行中");
  const windowShot = await screenshot(app, "studio", "tray-window-back", page);
  writeFileSync(join(dirname(windowShot), "tray-exit.png"), Buffer.from(image, "base64"));

  // ---- the mock says nothing for 8 s. Cancelling leaves everything running.
  const ws = await s.api<Workspace>("POST", "/api/workspaces", { path: s.workspace("tray") });
  await s.api<{ task: Task }>("POST", "/api/tasks", { title: "跑着的", workspaceId: ws.id, firstSession: { profileId: "codex-mock", text: "慢一点 [[wait]]" } });
  await expect.poll(async () => (await health(s)).running, { timeout: 10_000 }).toBe(1);
  await trayClick(s, "停止后台并退出");
  const asked = () => app.evaluate(() => (globalThis as { __amoQuitAsked?: Array<{ message: string; detail: string; yes: string }> }).__amoQuitAsked ?? []);
  await expect.poll(async () => (await asked()).length).toBe(1);
  expect((await asked())[0]).toMatchObject({ message: "有 1 个会话或后台任务正在运行，停止后台会中断当前工作。", yes: "中断工作并退出" });
  expect((await asked())[0]!.detail).toContain("退出 Studio（会话继续）");
  await new Promise((r) => setTimeout(r, 300));
  expect(alive(hostPid)).toBe(true);
  expect((await health(s)).running).toBe(1);
  expect(existsSync(join(dataDir, "host-exit.json"))).toBe(false);

  // ---- asked again and agreed: the Host stops (the session cut), then the app — no process of either is left.
  await app.evaluate(() => ((globalThis as { __amoQuitAnswers?: boolean[] }).__amoQuitAnswers = [true]));
  const closed = app.waitForEvent("close");
  await trayClick(s, "停止后台并退出");
  await closed;
  await expect.poll(() => alive(hostPid), { timeout: 15_000 }).toBe(false);
  await expect.poll(() => alive(shellPid), { timeout: 15_000 }).toBe(false);
  expect(JSON.parse(readFileSync(join(dataDir, "host-exit.json"), "utf8"))).toMatchObject({ pid: hostPid, reason: "shutdown" });
  expect(existsSync(join(dataDir, "host.json"))).toBe(false);
  expect(existsSync(join(dataDir, "host.lock"))).toBe(false);
  expect(existsSync(join(dataDir, "shell.json"))).toBe(false);
});

test("停止后台即使空闲也先确认，外部重启关闭后台时窗口一并退出", async () => {
  studio = await launchStudio({ mockModel: false });
  const s = studio;
  await expect(s.page.getByTestId("host-status")).toHaveText("Host 运行中");
  const hostPid = (await health(s)).pid;
  await trayClick(s, "停止后台并退出");
  await expect.poll(() => s.app.evaluate(() => (globalThis as { __amoQuitAsked?: unknown[] }).__amoQuitAsked)).toHaveLength(1);
  expect(alive(hostPid)).toBe(true);
  await s.app.evaluate(() => ((globalThis as { __amoQuitAnswers?: boolean[] }).__amoQuitAnswers = [true]));
  const closed = s.app.waitForEvent("close");
  await trayClick(s, "停止后台并退出");
  await closed;
  await expect.poll(() => alive(hostPid), { timeout: 15_000 }).toBe(false);
  await s.close();

  // The platform's way: POST /api/shutdown with the data dir's token (no `interrupt`); the shell sees host-exit.json
  // at its next look (every 500 ms here) and quits instead of starting the Host again.
  studio = await launchStudio({ mockModel: false, env: { AMO_STUDIO_KEEPALIVE_MS: "500" } });
  const t = studio;
  await expect(t.page.getByTestId("host-status")).toHaveText("Host 运行中");
  const pid = (await health(t)).pid;
  const shellPid = await t.app.evaluate(() => process.pid);
  const gone = t.app.waitForEvent("close");
  expect(await t.api("POST", "/api/shutdown", {})).toEqual({ ok: true, running: 0 });
  await gone;
  await expect.poll(() => alive(pid), { timeout: 15_000 }).toBe(false);
  await expect.poll(() => alive(shellPid), { timeout: 15_000 }).toBe(false);
  expect(existsSync(join(t.dataDir, "shell.json"))).toBe(false);
});

test("退出桌面保留双模型审批与 Codex、DeepSeek 离线回复，重新进入取消回收，空闲后释放后台", async () => {
  const first = await launchStudio({ env: { AMO_STUDIO_TEST_DETACHED: "1", AMO_STUDIO_TEST_IDLE_MS: "2000",
    AMO_STUDIO_TEST_DEEPSEEK_API: "1", AMO_STUDIO_DSH_REGISTRY: "0" } });
  const data = first.dataDir;
  const info = () => JSON.parse(readFileSync(join(data, "host.json"), "utf8")) as { pid: number; runtimePid: number; relayPid?: number };
  const before = info();
  const items = (id: string) => first.api<SessionItem[]>("GET", "/api/sessions/" + id + "/items");
  const pending = async (id: string) => (await items(id)).find(i => i.type === "approval" && i.state === "pending");
  const exit = async (s: Studio) => {
    const pid = await s.app.evaluate(() => process.pid);
    await trayClick(s, "退出 Studio（会话继续）");
    // Playwright's close waits for inherited pipes. The shell PID and its
    // registration must actually disappear while those children stay alive.
    await expect.poll(() => alive(pid), { timeout: 15000 }).toBe(false);
    expect(existsSync(join(data, "shell.json"))).toBe(false);
    expect(existsSync(join(data, "desktop-exit.json"))).toBe(true);
  };
  const pastIdle = () => new Promise(done => setTimeout(done, 3000));
  const lock = join(data, "restart.lock");
  let second: Studio | undefined;
  try {
    const path = first.workspace("exit-desktop");
    const ws = await first.api<Workspace>("POST", "/api/workspaces", { path });
    const start = async (profileId: string, text: string) => (await first.api<{ session: Session }>("POST", "/api/tasks",
      { title: text, workspaceId: ws.id, firstSession: { profileId, text } })).session.id;
    const codex = await start("codex-mock", '[[shell: cmd /c "echo once>>exit-check.txt"]]');
    const claude = await start("claude-mock", "[[shell: mkdir exit-claude]]");
    for (const id of [codex, claude]) await expect.poll(() => pending(id), { timeout: 30000 }).toBeTruthy();
    const approvals = [await pending(codex), await pending(claude)];
    // In test mode this is an in-memory credential and an isolated mock HTTP server.
    await first.api("PUT", "/api/dsh", { source: "api" });
    await first.api("PUT", "/api/credentials/deepseek-v4", { secret: "sk-e2e-placeholder" });
    const direct = await start("dsh-deepseek", "[[slow]]");
    const stream = await start("codex-mock", "[[slow]]");
    for (const id of [direct, stream]) await expect.poll(async () => (await items(id)).some(i => i.type === "agent" && i.streaming)).toBe(true);
    await exit(first);
    for (const id of [direct, stream]) await expect.poll(async () => (await items(id)).flatMap(i => i.type === "agent" && !i.streaming ? [i.markdown] : []), { timeout: 18000 }).toEqual(["slow ".repeat(40).trim()]);
    await pastIdle();
    expect(info()).toEqual(before);
    expect(existsSync(join(path, "exit-check.txt"))).toBe(false);
    expect(existsSync(join(path, "exit-claude"))).toBe(false);
    second = await launchStudio({ root: first.root, mockModel: false });
    await expect(second.page.getByTestId("host-status")).toHaveText("Host 运行中");
    expect(info()).toEqual(before);
    expect(existsSync(join(data, "desktop-exit.json"))).toBe(false);
    for (const [index, id] of [codex, claude].entries()) {
      const approval = await pending(id);
      expect(approval).toEqual(approvals[index]);
      if (approval?.type !== "approval") throw new Error("Missing original approval");
      await second.api("POST", "/api/approvals/" + approval.approvalId, { sessionId: id, decision: "accept" });
    }
    await expect.poll(async () => (await health(first)).running, { timeout: 30000 }).toBe(0);
    expect(readFileSync(join(path, "exit-check.txt"), "utf8").trim()).toBe("once");
    expect(existsSync(join(path, "exit-claude"))).toBe(true);
    await pastIdle();
    expect(info()).toEqual(before);
    writeFileSync(lock, JSON.stringify({ pid: process.pid }));
    await exit(second);
    await pastIdle();
    expect(info()).toEqual(before);
    unlinkSync(lock);
    await expect.poll(() => alive(before.runtimePid), { timeout: 18000 }).toBe(false);
    expect(alive(before.pid)).toBe(false);
    if (before.relayPid) await expect.poll(() => alive(before.relayPid!)).toBe(false);
    expect(existsSync(join(data, "host.lock"))).toBe(false);
  } finally {
    if (alive(before.runtimePid) && existsSync(join(data, "host.json")) && info().runtimePid === before.runtimePid) {
      await first.api("POST", "/api/shutdown", { expectedPid: info().pid, interrupt: true }).catch(() => {});
      await expect.poll(() => alive(before.runtimePid), { timeout: 15000 }).toBe(false);
    }
    await second?.close({ keepData: true }).catch(() => {});
    await first.close();
  }
});
