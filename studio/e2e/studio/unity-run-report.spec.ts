import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test, type Page } from "@playwright/test";
import { removeTempDir } from "@amo-studio/testkit";
import type { Task, UnityConsole, UnityConsoleRun, UnityRunDetail, Workspace } from "@amo-studio/protocol";
import { inspectRun, runDetailFile } from "../../packages/host/src/features/unity/run-detail.js";
import { runUnityReviewProcess, type UnityLaunch, type UnityProcessState } from "../../packages/host/src/features/unity/shared-process.js";
import unityPlugin from "../../packages/host/src/plugins/packages/unity.js";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";
import { selectSettingsPage, useWorkbenchSkin } from "../support/settings.js";

async function samplePng(page: Page, i: number) {
  const url = await page.evaluate(step => {
    const canvas = document.createElement("canvas");
    canvas.width = 600; canvas.height = 260;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#18223b";
    ctx.fillRect(0, 0, 600, 260);
    for (let col = 0; col < 3; col++) {
      const k = (step + col) % 3, x = 114 + col * 186;
      ctx.fillStyle = ["#ffcc6c", "#b099ff", "#5ce0bd"][k]!;
      ctx.beginPath(); ctx.arc(x, 102, 60, 0, 2 * Math.PI); ctx.fill();
      ctx.fillStyle = "#19203a"; ctx.textAlign = "center"; ctx.font = "bold 60px sans-serif";
      ctx.fillText(["★", "♦", "✚"][k]!, x, 122);
      ctx.fillStyle = "#fff"; ctx.font = "bold 40px sans-serif";
      ctx.fillText(["999", "1.05K", "1.6K"][k]!, x, 214);
    }
    return canvas.toDataURL();
  }, i);
  return Buffer.from(url.split(",")[1]!, "base64");
}

test("Unity 运行报告 · 旧回执只读重核、独立图片、切换与按任务查看", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-e2e-report-"));
  let studio: Studio | undefined;
  try {
    studio = await launchStudio({ root });
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("UnitySample") });
    const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "物品格数量与图标验收", workspaceId: ws.id });
    const pictures = await Promise.all([0,1,2].map(i => samplePng(studio!.page, i)));
    await studio.close({ keepData: true });
    studio = undefined;
    const key = "sample-game", id = "visual-history", now = Date.now();
    const run = { key, id, jobId: "job", taskId: task.id, executionSessionId: "sample-session", requestSource: "personal", path: ws.path,
      commit: "a".repeat(40), item: task.title, mode: "visual", state: "failed", method: "UnityTests.PlayMode.Sample.Rewards.Open",
      editor: "D:/Unity/Editor/Unity.exe", buildTarget: "android", project: ws.path, resident: false, expectedChecks: 1,
      started: now - 151140, finishedAt: now, timings: { editorMs: 151140, importMs: 78070, testMs: 765 },
      failureStage: "environment", message: "后台测试结束后仍有场景或时间设置变化，无法确认环境已恢复。" };
    const other = { ...run, id: "edit-reuse", commit: "b".repeat(40), method: "UnityTests.EditMode.Sample.Amounts.Format", mode: "editmode",
      state: "ready", started: now - 295012, finishedAt: now - 220000, message: undefined, failureStage: undefined, resident: true,
      timings: { editorMs: 75012, testMs: 48 }, report: { nunit: "passed", nunitCount: 1, environment: "passed", pid: 2048, execution: "reused", released: false } };
    const directory = (runId: string) => join(root, "data", "plane-unity", key, "runs", runId);
    const dir = directory(run.id);
    mkdirSync(join(dir, "frames"), { recursive: true });
    mkdirSync(directory(other.id), { recursive: true });
    const samples = Array.from({ length: 9 }, (_, n) => {
      const value = ["星星 | 999", "钻石 | 1.05K", "体力 | 1.6K"][(n + Math.floor(n / 3)) % 3]!;
      return { input: ["打开","刷新","重开"][Math.floor(n / 3)] + " · 格子 " + (n % 3 + 1), expected: value, display: value };
    });
    const check = { index: 1, passed: true, observed: JSON.stringify({ entry: "Sample.Rewards.Bind", samples }) };
    writeFileSync(join(dir, "launch.json"), JSON.stringify({ runId: run.id, commit: run.commit, method: run.method, mode: run.mode }));
    writeFileSync(join(dir, "editor.log"), ["AMO_RESIDENT_BEGIN a-b", "AMO_RESIDENT_STARTED a-b", "AMO_UNITY_RUN_READY", "AMO_UNITY_CHECK " + JSON.stringify(check),
      "AMO_UNITY_RUN_COMPLETE", "AMO_RESIDENT_END a-b", "Unity.Pipeline.EditorQuit"].join("\n"));
    writeFileSync(join(dir, "tests.xml"), '<test-run result="Passed" total="1" passed="1"><test-suite result="Passed"><properties><property name="platform" value="PlayMode"/><property name="_PID" value="4096"/></properties><test-case result="Passed" fullname="Sample.Rewards.Open"/></test-suite></test-run>');
    writeFileSync(join(dir, "frame-index.tsv"), "index\tunityFrame\tseconds\n0\t15\t13.4\n1\t17\t13.43\n2\t19\t13.46\n");
    for (const [i, png] of pictures.entries()) writeFileSync(join(dir, "frames", "frame-000" + i + ".png"), png);
    const db = new DatabaseSync(join(root, "data", "studio.db"));
    try {
      const insert = db.prepare("INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?, ?, ?)");
      insert.run("unity.acceptance.storage", "legacy", new Date().toISOString());
      insert.run("plane-unity.runs", JSON.stringify([other,run]), new Date().toISOString());
    } finally { db.close(); }
    studio = await launchStudio({ root });
    const { page, app } = studio;
    await useWorkbenchSkin(page, "light");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    await selectSettingsPage(dialog, "Unity 验收");
    const panel = dialog.getByTestId("unity-console");
    await panel.getByRole("tab", { name: "运行记录" }).click();
    await panel.getByTestId("unity-run").filter({ hasText: "画面验收" }).locator(".uv-row-trigger").click();
    const drawer = page.getByTestId("unity-drawer");
    await expect(drawer).toContainText(run.id);
    const report = drawer.getByTestId("unity-run-report");
    await expect(report).toContainText("历史证据", { timeout: 12000 });
    await expect(report).toContainText("后台常驻 · PID 4096 · 已释放");
    await expect(report).toContainText("验收未通过");
    await expect(report).toContainText("1 / 1 通过");
    await expect(report).toContainText("9 / 9 匹配");
    await expect(report).toContainText("15 fps");
    const thumbs = report.locator(".uv-thumb img");
    await expect(thumbs).toHaveCount(3);
    await expect.poll(() => thumbs.evaluateAll(nodes => nodes.every(n => (n as HTMLImageElement).naturalWidth === 600))).toBe(true);
    await screenshot(app, "studio", "unity-report-after", page);
    await report.getByRole("button", { name: "放大原始截图 1" }).click();
    const zoom = page.getByRole("dialog", { name: "查看运行图片" });
    await expect(zoom).toContainText("1 / 3");
    await zoom.getByRole("button", { name: "下一张" }).click();
    await expect(zoom.locator("img")).toHaveAttribute("alt", "原始截图 2");
    await expect.poll(() => zoom.locator("img").evaluate(n => (n as HTMLImageElement).naturalWidth)).toBe(600);
    await screenshot(app, "studio", "unity-report-zoom", page);
    await zoom.getByRole("button", { name: "并排对比" }).click();
    await expect(zoom.locator("figcaption")).toHaveText(["2 · 原始截图 2", "3 · 原始截图 3"]);
    await page.keyboard.press("ArrowRight");
    await expect(zoom.locator("figcaption")).toHaveText(["2 · 原始截图 2", "1 · 原始截图 1"]);
    await page.keyboard.press("ArrowLeft");
    await expect(zoom.locator("figcaption")).toHaveText(["2 · 原始截图 2", "3 · 原始截图 3"]);
    await zoom.getByRole("button", { name: "返回单图" }).click();
    await expect(zoom.locator("img")).toHaveAttribute("alt", "原始截图 3");
    await page.keyboard.press("Escape");
    await expect(zoom).not.toBeVisible();
    await expect(drawer).toBeVisible();
    await report.getByRole("tab", { name: /数据与断言/ }).click();
    await expect(report.locator("tbody tr")).toHaveCount(9);
    for (const [i, sample] of samples.entries()) await expect(report.locator("tbody tr").nth(i).locator("td")).toHaveText([sample.input, sample.expected, sample.display]);
    await screenshot(app, "studio", "unity-report-bindings", page);
    await report.getByRole("tab", { name: /耗时与产物/ }).click();
    await expect(report).toContainText("阶段耗时");
    await report.getByRole("tab", { name: /环境与路径/ }).click();
    await expect(report).toContainText(run.method);
    await drawer.getByRole("button", { name: "关闭详情" }).click();
    await panel.getByTestId("unity-run").filter({ hasText: "EditMode" }).locator(".uv-row-trigger").click();
    await expect(drawer).toContainText("复用常驻进程 · PID 2048 · 收尾时保留");
    await screenshot(app, "studio", "unity-report-retained", page);
    await expect(drawer).toContainText("验收通过");
    await expect(drawer.locator(".uv-thumb")).toHaveCount(0);
    await expect(drawer).not.toContainText("PID 4096");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
    await page.getByTestId("unity-status-link").click();
    await page.getByTestId("unity-open-console").click();
    await expect(panel.getByRole("tab", { name: "运行记录" })).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Escape");
    await page.getByTestId("task-card").filter({ hasText: task.title }).first().click();
    await page.getByTestId("sidebar-unity").click();
    await expect(page.locator(".uv-task-run")).toHaveCount(2);
    await screenshot(app, "studio", "unity-report-task", page);
    await page.locator(".uv-task-run").first().click();
    await expect(report).toContainText("9 / 9 匹配");
    await expect(thumbs).toHaveCount(3);
    await drawer.getByRole("button", { name: "关闭详情" }).click();
    await useWorkbenchSkin(page, "dark");
    await page.locator(".uv-task-run").first().click();
    await expect(thumbs).toHaveCount(3);
    await screenshot(app, "studio", "unity-report-after-dark", page);
    const detail = await studio.api<UnityRunDetail>("GET", "/api/unity/tasks/" + task.id + "/runs/" + id);
    expect(detail.report).toMatchObject({ execution: "resident", environment: "failed", nunit: "passed", visual: "failed", pid: 4096 });
    expect(detail.files).toEqual(["nunit", "log", "frame-index"]);
    expect(detail.pictures.every(p => p.diagnostic)).toBe(true);
    await expect(studio.api("GET", "/api/unity/tasks/wrong/runs/" + id + "/picture-0")).rejects.toThrow();
    await expect(studio.api("GET", "/api/unity/tasks/" + task.id + "/runs/" + id + "/picture-100")).rejects.toThrow();
    await expect(studio.api("GET", "/api/unity/tasks/" + task.id + "/runs/" + id + "/launch.json")).rejects.toThrow();
  } finally {
    await studio?.close({ keepData: true });
    removeTempDir(root);
  }
});

test("Unity 运行报告 · 新截图组通过运行器、任务筛选和原图核对，拒绝已换掉的图片", async () => {
  test.skip(process.platform !== "win32" || spawnSync("ffmpeg", ["-version"], { windowsHide: true, timeout: 5000, stdio: "ignore" }).status !== 0, "需要本机 NUnit 核验和 PNG 解码器。");
  const root = mkdtempSync(join(tmpdir(), "amo-studio-e2e-steps-"));
  let studio: Studio | undefined;
  try {
    studio = await launchStudio({ root });
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("UnityTest") });
    const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "物品格独立截图检查", workspaceId: ws.id });
    const { task: other } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "另一项检查", workspaceId: ws.id });
    const labels = ["首次显示", "刷新", "关闭重开"];
    const pictures = await Promise.all(labels.map((_, i) => samplePng(studio!.page, i)));
    await studio.close({ keepData: true });
    studio = undefined;
    const id = "steps-report", key = "sample-group", dir = join(root, "data", "plane-unity", key, "runs", id);
    mkdirSync(dir, { recursive: true });
    const plan = unityPlugin.handlers["unity.planRun"]({ mode: "visual", automated: true, method: "playmode", hasBuildTarget: false });
    if (!plan.ok) throw new Error("缺少画面验收方案。");
    const spec: UnityLaunch = { runId: id, mode: "visual", recipe: plan.recipe, method: "UnityTests.PlayMode.Sample.Steps.Render",
      automated: true, expectedChecks: 1, seconds: 20, cwd: ws.path, editor: "D:/Unity/Editor/Unity.exe", commit: "c".repeat(40) };
    const started = Date.now();
    // Only the Editor outputs are fixtures. Run the actual verifier, PNG publication and HTTP evidence routes.
    await runUnityReviewProcess(dir, { spec, signal: new AbortController().signal, async run(_, onStart) {
      await onStart(8192);
      mkdirSync(join(dir, "frames"));
      for (const [i, png] of pictures.entries()) writeFileSync(join(dir, "frames", "frame-000" + i + ".png"), png);
      writeFileSync(join(dir, "screenshots.json"), JSON.stringify(labels));
      writeFileSync(join(dir, "tests.xml"), '<test-run total="1" passed="1" result="Passed"><test-suite result="Passed"><properties><property name="platform" value="PlayMode"/></properties><test-case fullname="Sample.Steps.Render" result="Passed"/></test-suite></test-run>');
      writeFileSync(join(dir, "editor.log"), 'AMO_UNITY_RUN_READY\nAMO_UNITY_CHECK {"index":1,"passed":true,"observed":"三步截图"}\nAMO_UNITY_RUN_COMPLETE\n');
      return "completed";
    } });
    const status = JSON.parse(readFileSync(join(dir, "status.json"), "utf8")) as UnityProcessState;
    expect(status).toMatchObject({ state: "ready", image: "png", report: { nunit: "passed", visual: "passed", environment: "passed" } });
    const row = { ...spec, ...status, timings: { ...status.timings, warmupMs: 892521 }, warmup: { pid: 7168, exceptionLines: 12, firstException: "NullReferenceException" },
      warmupDirectory: dir, started, finishedAt: Date.now(), taskId: task.id, id, key, jobId: "fixture", executionSessionId: "fixture",
      requestSource: "personal", item: task.title, path: ws.path, project: ws.path, resident: true };
    const db = new DatabaseSync(join(root, "data", "studio.db"));
    try {
      const insert = db.prepare("INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?, ?, ?)");
      insert.run("unity.acceptance.storage", "legacy", new Date().toISOString());
      insert.run("plane-unity.runs", JSON.stringify([row]), new Date().toISOString());
    } finally { db.close(); }
    studio = await launchStudio({ root });
    const { page, app } = studio;
    await useWorkbenchSkin(page, "light");
    expect(await studio.api("GET", "/api/unity/tasks/" + other.id + "/runs")).toEqual([]);
    await page.getByTestId("task-card").filter({ hasText: task.title }).first().click();
    await page.getByTestId("sidebar-unity").click();
    await expect(page.locator(".uv-task-run")).toHaveCount(1);
    await page.locator(".uv-task-run").click();
    const report = page.getByTestId("unity-run-report");
    await expect(report).toContainText("验收画面 · 3 张");
    await expect(page.locator(".uv-run-detail")).toContainText("PID 7168");
    await expect(page.locator(".uv-run-detail")).toContainText("12 行异常，首处为 NullReferenceException");
    await expect(page.getByRole("button", { name: "打开预热日志目录" })).toBeVisible();
    await expect(report.locator(".uv-thumb span")).toHaveText(labels);
    await expect.poll(() => report.locator(".uv-thumb img").evaluateAll(nodes => nodes.every(n => (n as HTMLImageElement).naturalWidth === 600))).toBe(true);
    await screenshot(app, "studio", "unity-report-steps", page);
    await report.getByRole("tab", { name: /耗时与产物/ }).click();
    await expect(report).toContainText("首次预热");
    await expect(report).toContainText("14 分 52 秒");
    await report.getByRole("tab", { name: /总览与画面/ }).click();
    await report.getByRole("button", { name: "放大刷新" }).click();
    const zoom = page.getByRole("dialog", { name: "查看运行图片" });
    await expect(zoom.locator("img")).toHaveAttribute("alt", "刷新");
    await page.keyboard.press("ArrowRight");
    await expect(zoom.locator("img")).toHaveAttribute("alt", "关闭重开");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "关闭详情" }).click();
    writeFileSync(join(dir, "runtime-0001.png"), pictures[2]!);
    await page.locator(".uv-task-run").click();
    await expect(report).toContainText("保存的画面缺失、已变化或无法核对。");
    await expect(report).toContainText("原记录通过，当前图片无法核对");
    await expect(report.locator(".uv-thumb")).toHaveCount(0);
    await expect(studio.api("GET", "/api/unity/tasks/" + task.id + "/runs/" + id + "/picture-1")).rejects.toThrow();
  } finally {
    await studio?.close({ keepData: true });
    removeTempDir(root);
  }
});

// Read only a selected run. The sandbox never receives the source DB, Editor directory, tokens or log contents.
test("Unity 运行报告 · 只读预览指定验收的图片和回执", async () => {
  const dir = process.env.AMO_E2E_UNITY_REPORT_DIR;
  test.skip(!dir, "仅在明确选择已结束的验收目录时复核。");
  if (!dir) return;
  const spec = JSON.parse(readFileSync(join(dir, "launch.json"), "utf8")) as UnityLaunch;
  const status = JSON.parse(readFileSync(join(dir, "status.json"), "utf8")) as UnityProcessState;
  if (spec.runId !== basename(dir) || status.state !== "failed" && status.state !== "ready") throw new Error("请选择已完成的整轮运行目录。");
  const run: UnityConsoleRun = { id: spec.runId, taskId: "review", commit: spec.commit, item: spec.method?.split(".").slice(-2).join(".") ?? "验收记录",
    method: spec.method, mode: spec.mode, project: spec.cwd, editor: spec.editor, buildTarget: spec.buildTarget, state: status.state, failureStage: status.failureStage,
    report: status.report, message: status.message, stage: status.failureStage === "environment" ? "环境异常" : status.state === "ready" ? "已完成" : "未通过",
    image: status.image, evidenceDirectory: dir, actual: "background", requested: "background", source: "personal", timings: status.timings,
    startedAt: statSync(join(dir, "launch.json")).mtimeMs, finishedAt: statSync(join(dir, "status.json")).mtimeMs };
  const row = { ...run, expectedChecks: spec.expectedChecks, additionalTests: spec.additionalTests, visualAudit: status.visualAudit };
  const detail = await inspectRun(dir, row);
  expect(detail.pictures.length).toBeGreaterThan(0);
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    const data: UnityConsole = { state: "off", stage: "未启动", paused: false, waiting: 0, resident: false, queue: [], history: [run],
      sampledAt: Date.now(), settings: { team: "background", personal: "background", revision: 0 } };
    await page.route("**/api/unity/console", route => route.fulfill({ json: data }));
    await page.route("**/api/unity/tasks/review/runs/**", route => {
      const part = new URL(route.request().url()).pathname.split("/").pop()!;
      if (part === run.id) return route.fulfill({ json: detail });
      const file = part.startsWith("picture-") && runDetailFile(dir, row, part);
      return file ? route.fulfill({ path: file.path, contentType: file.mime }) : route.abort();
    });
    await useWorkbenchSkin(page, "light");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await selectSettingsPage(page.getByRole("dialog", { name: "设置", exact: true }), "Unity 验收");
    const panel = page.getByTestId("unity-console");
    await panel.getByRole("tab", { name: "运行记录" }).click();
    await panel.getByTestId("unity-run").locator(".uv-row-trigger").click();
    const report = page.getByTestId("unity-run-report"), thumbs = report.locator(".uv-thumb img");
    await expect(thumbs).toHaveCount(detail.pictures.length);
    await expect.poll(() => thumbs.evaluateAll(nodes => nodes.every(n => (n as HTMLImageElement).naturalWidth > 0))).toBe(true);
    await screenshot(app, "studio", "unity-report-replay", page);
    if (detail.pictures.length >= 2) {
      await thumbs.first().click();
      const zoom = page.getByRole("dialog", { name: "查看运行图片" });
      await zoom.getByRole("button", { name: "并排对比" }).click();
      await expect(zoom.locator("figcaption")).toHaveText(["1 · " + detail.pictures[0]!.label, "2 · " + detail.pictures[1]!.label]);
      await expect.poll(() => zoom.locator("img").evaluateAll(nodes => nodes.every(n => (n as HTMLImageElement).naturalWidth > 0))).toBe(true);
      await screenshot(app, "studio", "unity-report-replay-compare", page);
      await page.keyboard.press("Escape");
    }
    if (detail.checks.length) {
      await report.getByRole("tab", { name: /数据与断言/ }).click();
      await screenshot(app, "studio", "unity-report-replay-data", page);
    }
  } finally { await studio.close(); }
});
