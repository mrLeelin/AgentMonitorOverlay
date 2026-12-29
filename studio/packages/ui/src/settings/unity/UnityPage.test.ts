import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { UnityConsole, UnityConsoleRun, UnityMetrics, UnityStorage } from "@amo-studio/protocol";
import { createUnityFeed } from "./useUnityConsole.js";
import { duration, percent, bytes, projectLabel, splitPath } from "./format.js";
import { Metrics, trendPoints } from "./UnityMetrics.js";
import { UnityPanel, type UnityPanelTab } from "./UnityPage.js";
import { History, RunInfo } from "./UnityRuns.js";
import { UnityRunPanel, type UnityRunPanelTab } from "./UnityRunPanel.js";
import { StorageList, summarizeStorage } from "./UnityStorage.js";

const link = { url: "http://localhost", token: "" };
const oneGB = 1024 ** 3;
const metrics: UnityMetrics = {
  sampledAt: 80_000, stale: false, privateWorkingSetBytes: oneGB, cpuPercent: 1.5,
  processes: [{ name: "Unity", role: "editor", startedAt: 12_000, pid: 71, privateWorkingSetBytes: oneGB }],
  history: [{ sampledAt: 77_000, privateWorkingSetBytes: oneGB / 2 }, { sampledAt: 80_000, privateWorkingSetBytes: oneGB }],
};
const row: UnityConsoleRun = {
  source: "personal", requested: "foreground", actual: "foreground", stage: "已交还原工程", item: "普通检查", state: "ready", id: "A", taskId: "1", editor: "", commit: "",
};
const data: UnityConsole = {
  state: "busy", stage: "测试中", pid: 71, runnerPid: 912, waiting: 1, sampledAt: 80_000, resident: false,
  paused: false, settings: { team: "background", personal: "foreground", revision: 2 }, metrics, history: [], queue: [],
};
const render = (next: Partial<UnityConsole> = {}, initialPanel: UnityPanelTab = "instances") => renderToStaticMarkup(createElement(UnityPanel, {
  link, version: "1.0", data: { ...data, ...next }, disabled: false, change() {}, initialPanel,
}));

it("shows 2x2 KPI cards, separate source choices, process attribution and sampled rather than inferred counters", () => {
  const html = render({ metrics: { ...metrics, stale: true } });
  expect(html).toContain('data-testid="unity-kpi-grid"');
  expect(html).toContain("个活动实例");
  expect(html).toContain("项排队");
  expect(html).toContain("条记录");
  expect(html).toContain("团队工单验收方式");
  expect(html).toContain("个人任务验收方式");
  // 1 active KPI card + 2 active source mode chips = 3 aria-pressed="true"
  expect(html.match(/aria-pressed="true"/g)).toHaveLength(3);
  expect(html).toContain("采样已过期");
  expect(html).toContain("1.0 GB");
  expect(html).toContain("曲线与进程");

  const metricsHtml = renderToStaticMarkup(createElement(Metrics, { data: { ...data, metrics: { ...metrics, stale: true } }, embedded: true }));
  expect(metricsHtml).toContain("采样已过期");
  expect(metricsHtml).toContain("运行器 PID</dt><dd>912");
  expect(metricsHtml).toContain("Editor PID</dt><dd>71");
  expect(metricsHtml).toContain("1.0 GB");
  expect(metricsHtml).toContain("GPU</span><strong>未知");
  expect(metricsHtml).toContain("专用工作集趋势");

  expect(bytes(0)).toBe("0 B");
  expect(percent(0)).toBe("0%");
  expect(duration(-1)).toBe("未知");
  expect(bytes(undefined)).toBe("未知");
  expect(projectLabel("E:\\Project\\JellybeanUnity")).toBe("JellybeanUnity");
  expect(projectLabel("E:\\Data\\99c3\\worktree")).toBe("99c3");
  expect(splitPath("E:\\a\\b\\c\\d")).toEqual({ prefix: "E:\\a\\b\\", tail: "c\\d" });
});

it("never presents background stop or conversion controls for a foreground session", () => {
  const foreground = render({ queue: [row] });
  expect(foreground).toContain("前台原工程借用");
  expect(foreground).toContain("已交还原工程");
  expect(foreground).not.toMatch(/停止本轮|本次改用后台|取消申请/);

  const needsBgRun = { ...row, state: "queued" as const, actual: undefined, stage: "待确认", needsBackground: true };
  expect(render({ queue: [needsBgRun] })).toContain("本次改用后台");
  expect(render({ queue: [needsBgRun] }, "queue")).toContain("本次改用后台");

  expect(render({ current: { ...row, state: "opening", actual: "background", stage: "启动中" } })).toContain("停止本轮");

  const canceledRun = { ...row, state: "opening" as const, actual: "background" as const, stage: "正在取消", canceled: true, ephemeral: true as const, peakBytes: 3 * oneGB };
  const temporary = render({ current: canceledRun });
  expect(temporary).not.toContain("停止本轮");
  expect(temporary).toContain("个人快照");
  const infoHtml = renderToStaticMarkup(createElement(RunInfo, { run: canceledRun, link }));
  expect(infoHtml).toContain("内存峰值</dt><dd>3.0 GB");
});

it("separates the process decision from errors and nested Unity timings from stage totals", () => {
  const run: UnityConsoleRun = { ...row, requested: "background", actual: "background", state: "failed", evidenceDirectory: "proof",
    report: { pid: 817, execution: "reused", released: false, reuseReason: "已加载新版测试脚本。", reason: "断言超长。" },
    timings: { checkoutMs: 18000, editorMs: 24000, transitionMs: 14000, testReadyMs: 11500, compileMs: 0, reloadMs: 540, testMs: 676.1 } };
  const renderRun = (overrides: Partial<UnityConsoleRun>) => renderToStaticMarkup(createElement(RunInfo, { run: { ...run, ...overrides }, link }));
  const html = renderRun({});
  expect(html).toContain("复用常驻进程 · PID 817 · 收尾时保留");
  expect(html).toContain('class="uv-hint">已加载新版测试脚本。');
  expect(html).toContain('data-error="true">断言超长。');
  for (const text of ["同步 18 秒", "Editor 24 秒", "测试 676 毫秒", "换版 14 秒", "测试准备 11.5 秒", "脚本编译 0 秒", "域重载 540 毫秒"]) {
    expect(html).toContain(text);
  }
  expect(html).toContain("请勿相加");
  expect(renderRun({ timings: { testMs: 900 }, report: undefined })).not.toMatch(/耗时明细|请勿相加|已加载新版/);
  expect(renderRun({ reusedFrom: { runId: "prior", commit: "a" } })).not.toMatch(/已加载新版测试脚本|耗时明细/);

  const detail = {
    historical: false,
    report: run.report!,
    pictures: [{ label: "首次显示" }, { label: "刷新复用" }],
    checks: [{ index: 1, passed: false, observed: JSON.stringify({ entry: "ItemGrid.UpdateData", samples: [{ input: "[999]", expected: "999", display: "1K" }] }) }],
    files: ["nunit", "log"] as Array<"nunit" | "log">,
  };
  const renderPanel = (initialTab: UnityRunPanelTab, overrides: Partial<UnityConsoleRun> = {}) =>
    renderToStaticMarkup(createElement(UnityRunPanel, { run: { ...run, ...overrides }, link, initialTab, initialDetail: detail }));
  const overview = renderPanel("overview");
  expect(overview).toContain("复用常驻进程 · PID 817 · 收尾时保留");
  expect(overview).toContain('class="uv-hint">已加载新版测试脚本。');
  expect(overview).toContain('data-error="true">断言超长。');
  expect(overview).toContain("双图并排对比");
  expect(overview).toContain("NUnit 报告");
  const dataTab = renderPanel("data");
  expect(dataTab).toContain("ItemGrid.UpdateData");
  expect(dataTab).toContain('data-mismatch="true">1K');
  expect(dataTab).toContain("仅看异常 (1)");
  const timingTab = renderPanel("timing");
  for (const text of ["同步", "18 秒", "Editor", "24 秒", "测试", "676 毫秒", "换版", "14 秒", "测试准备", "11.5 秒", "脚本编译", "0 秒", "域重载", "540 毫秒", "请勿相加"]) {
    expect(timingTab).toContain(text);
  }
  expect(renderPanel("timing", { reusedFrom: { runId: "prior", commit: "a" } })).not.toMatch(/耗时明细|请勿相加/);
  const envTab = renderPanel("env", { ephemeral: true, project: "E:\\Work\\JellybeanUnity", commit: "0b263b6ded" });
  expect(envTab).toContain("仅供当前个人任务检查，不能用于正式交付。");
  expect(envTab).toContain("E:\\Work\\JellybeanUnity");
  expect(envTab).toContain("复制工程目录");
});

it("keeps the resident identity visible between runs without repeating the active run", () => {
  const instance = { editor: "D:/Unity/Unity.exe", project: "D:/test/worktree/project", completed: 7, idleSince: 18_000, buildTarget: "win64" } as const;
  const idleData: UnityConsole = { ...data, state: "idle", stage: "空闲", resident: true, instance, metrics: { ...metrics, peakBytes: 2 * oneGB } };
  const idle = render(idleData);
  expect(idle).toContain("常驻工程 · Windows");
  expect(idle).toContain(instance.project);
  expect(idle).toContain("本进程已完成 7 轮 · 已空闲 1 分 2 秒");

  const idleMetrics = renderToStaticMarkup(createElement(Metrics, { data: idleData, embedded: true }));
  expect(idleMetrics).toContain(instance.editor);
  expect(idleMetrics).toContain("进程峰值</span><strong>2.0 GB");
  expect(idleMetrics).not.toContain("本轮峰值");

  const activeData: UnityConsole = { ...data, resident: true, instance, current: { ...row, ...instance, actual: "background", state: "opening" } };
  const active = render(activeData);
  expect(active).toContain("本进程已完成");
  expect(active).not.toContain("已空闲");
  const activeMetrics = renderToStaticMarkup(createElement(Metrics, { data: activeData, embedded: true }));
  expect(activeMetrics).toContain("本进程已完成");
  expect(activeMetrics).not.toContain("已空闲");
});

it("uses the registered name for the active checkout and keeps identically named projects separately selectable", () => {
  const keys = ["a".repeat(24), "b".repeat(24)];
  const projects = keys.map(key => "D:/plugins/unity/" + key + "/worktree");
  const storage = { refresh() {}, loading: false, data: {
    root: "D:/plugins/unity", legacy: false, scanning: true, checkedAt: 80_000,
    entries: projects.map((path, i) => ({ kind: "project" as const, path, projectKey: keys[i], projectName: "隔离样例", bytes: 0, partial: true })),
  } };
  const history = projects.map((path, i) => ({ ...row, id: String(i), project: path.toUpperCase().replaceAll("/", "\\") }));
  const panel = (initialPanel: UnityPanelTab) => renderToStaticMarkup(createElement(UnityPanel, {
    link, version: "1.0", data: { ...data, current: { ...history[0]!, state: "opening", actual: "background" }, history },
    disabled: false, change() {}, initialPanel, storage,
  }));
  const active = panel("instances");
  expect(active).toContain("隔离样例");
  expect(active).not.toContain("至少 0 B");
  expect(active).toContain("统计中");
  const records = panel("history");
  expect(records).toContain("全部工程 (2)");
  expect(records).toContain("隔离样例");
  expect(summarizeStorage(storage.data).totalBytes).toBeUndefined();
  const empty = { ...storage.data, scanning: false, entries: storage.data.entries.map(entry => ({ ...entry, partial: false })) };
  expect(summarizeStorage(empty).totalBytes).toBe(0);
});

it("labels only known background execution history as resident or once per run and supports multi-project filtering", () => {
  const history = [true, false, undefined].map((resident, i) => ({
    ...row,
    id: String(i),
    resident,
    project: i === 0 ? "E:/Projects/JellybeanUnity" : "E:/Projects/GunBeanUnity",
    requested: "background" as const,
    actual: "background" as const,
  }));
  const html = renderToStaticMarkup(createElement(History, { data: { ...data, history: [...history, row] }, link }));
  expect(html.match(/后台常驻/g)).toHaveLength(1);
  expect(html.match(/后台按次/g)).toHaveLength(1);
  expect(html).toContain("全部工程 (2)");
  expect(html).toContain("JellybeanUnity");
  expect(html).toContain("GunBeanUnity");
});

it("does not join missing, stale or out-of-window samples in a trend", () => {
  const ts = 1_000_000;
  const points = [{ sampledAt: 0, cpuPercent: 2 }, { sampledAt: ts - 45_000, cpuPercent: 2 }, { sampledAt: ts - 44_000, cpuPercent: 2 },
    { sampledAt: ts - 43_000 }, { sampledAt: ts - 42_000, cpuPercent: 2 }, { sampledAt: ts, cpuPercent: 0 }];
  const chart = trendPoints({ ...metrics, sampledAt: ts, history: points }, "cpuPercent");
  expect(chart.start).toBe(ts - 45_000);
  expect(chart.count).toBe(4);
  expect(chart.path.match(/[ML]/g)).toEqual(["M", "L", "M", "M"]);
  expect(chart.scale).toBe(100);
});

it("keeps legacy paths readable, partial totals explicit, unverified folders closed and switches multiple projects cleanly", () => {
  const single: UnityStorage = {
    root: "/data", checkedAt: 1, legacy: true, entries: [
      { kind: "runner", path: "/runner" },
      { kind: "library", path: "/data/key/worktree/Library", directory: "/data/key/worktree/Library", projectKey: "key", projectName: "工程", bytes: oneGB, partial: true },
      { kind: "editor", path: "/Unity.exe", projectKey: "key", bytes: oneGB },
      { kind: "assemblies", path: "/data/key/assemblies-stable", projectKey: "key", bytes: 2 * oneGB },
    ],
  };
  const html = renderToStaticMarkup(createElement(StorageList, { link, version: "2.0", data: single }));
  expect(html).toContain("沿用原位置");
  expect(html).toContain("至少 1.0 GB");
  expect(html).toContain("至少 3.0 GB");
  expect(html).not.toContain("4.0 GB");
  expect(html).toContain('aria-label="打开后台运行器所在目录" disabled=""');
  expect(html).toContain("复制Library 缓存路径");
  const saved: UnityStorage = { ...single, entries: [...single.entries, {
    kind: "baseline", path: "/data/key/baseline-a", projectKey: "key", directory: "/data/key/baseline-a", bytes: 2 * oneGB,
  }] };
  const withBaseline = renderToStaticMarkup(createElement(StorageList, { link, version: "2.0", data: saved }));
  expect(withBaseline).toContain("复制自动基准快照路径");
  expect(withBaseline).toContain("至少 5.0 GB");
  expect(withBaseline).toContain("共享存储块");
  expect(html).not.toContain("自动基准快照");

  const multi: UnityStorage = {
    ...single,
    entries: [
      ...single.entries,
      { kind: "project", path: "/data/key2/worktree/GunBean", directory: "/data/key2/worktree/GunBean", projectKey: "key2", projectName: "GunBeanUnity", bytes: 2 * oneGB },
    ],
  };
  const summary = summarizeStorage(multi);
  expect(summary.projects).toHaveLength(2);
  expect(summary.totalBytes).toBe(5 * oneGB);
  expect(summary.anyPartial).toBe(true);
  const multiHtml = renderToStaticMarkup(createElement(StorageList, { link, version: "2.0", data: multi }));
  expect(multiHtml).toContain("切换验收工程");
  expect(multiHtml).toContain("GunBeanUnity");
});

it("keeps each migration bound to its registered source and never offers to delete an unregistered backup", () => {
  const project = { key: "1".repeat(24), name: "示例工程", source: "D:\\示例工程", current: "E:\\Studio\\current",
    target: "R:\\AMO\\UnityAcceptance\\example", volume: "a".repeat(64), revision: 0 };
  const local = render({ relocations: [{ ...project, target: undefined, volume: undefined, backup: "D:\\unverified" }] }, "storage");
  expect(local.replaceAll("<wbr/>", "")).toContain(project.current);
  expect(local).not.toMatch(/迁移到 ReFS|迁回 AMO 数据目录|清理原工程备份/);
  const same = render({ relocations: [{ ...project, target: undefined, volume: undefined,
    message: "选择 ReFS 盘并保存位置后，可以迁移已有工程。", blocked: "请等待验收队列完成。" }] }, "storage");
  expect(same.replaceAll("<wbr/>", "")).toContain(project.current);
  expect(same).not.toMatch(/目标目录|可以迁移已有工程|请等待验收队列|迁移到 ReFS/);
  const blocked = render({ relocations: [{ ...project, blocked: "等待结束当前验收" }] }, "storage");
  expect(blocked).toContain("等待结束当前验收");
  expect(blocked).toMatch(/<button [^>]*disabled=""[^>]*>(?:(?!<\/button>).)*迁移到 ReFS/);
  const failed = render({ relocations: [{ ...project, failed: true, message: "目标磁盘已离线" }] }, "storage");
  expect(failed).toMatch(/role="alert"[^>]*>目标磁盘已离线/);
  expect(failed.replaceAll("<wbr/>", "")).toContain(project.target);
  const copying = render({ relocations: [{ ...project, phase: "正在复制 Library",
    progress: { percent: 47, copiedBytes: 4 * 1024 ** 3, totalBytes: 8 * 1024 ** 3 } }] }, "storage");
  expect(copying).toContain('aria-valuenow="47"');
  expect(copying).toContain("已复制 4.0 GB / 8.0 GB");
  const legacy = render({ relocations: [{ ...project, phase: "正在用 Unity 验证目标工程" }] }, "storage");
  expect(legacy).toContain('aria-valuenow="70"');
  expect(legacy).toContain("总进度按阶段估算");
  const stale = render({ relocations: [{ ...project, phase: "正在等待 Unity 完成首次资源刷新", progress: {
    percent: 80, phaseStartedAt: 70_000, editor: { pid: 71, deadlineAt: 95_000, logUpdatedAt: 75_000 },
  } }] }, "storage");
  expect(stale).toContain("后台状态未更新");
  expect(stale).toContain("暂无最新资源采样");
  expect(stale).toContain("已到就绪检查时限");
  expect(stale).not.toContain("包管理器仍有写入");
});

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("shares a single poller, ignores pre-command responses and releases listeners after leaving", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }));
  let unblock!: (value: Response) => void;
  const old = new Promise<Response>(resolve => { unblock = resolve; });
  const request = vi.fn<(url: string) => Promise<Response>>()
    .mockResolvedValueOnce(Response.json(data))
    .mockImplementationOnce(() => old)
    .mockResolvedValueOnce(Response.json({ ...data, paused: true }))
    .mockImplementation(async () => Response.json(data));
  vi.stubGlobal("fetch", request);
  const feed = createUnityFeed(link);
  const stopBar = feed.subscribe(() => undefined, false);
  const stopPage = feed.subscribe(() => undefined, true);
  await feed.control({ action: "pause" });
  unblock(Response.json(data));
  await vi.advanceTimersByTimeAsync(0);
  expect(feed.read().detail?.paused).toBe(true);
  await vi.advanceTimersByTimeAsync(2000);
  expect(request.mock.calls.map(args => args[0].split("/").at(-1))).toEqual(["summary", "console", "control", "console"]);
  stopPage();
  expect(feed.read().detail).toBeUndefined();
  await vi.advanceTimersByTimeAsync(2000);
  expect(request.mock.calls.at(-1)?.[0]).toBe("http://localhost/api/unity/summary");
  stopBar();
  expect(feed.empty).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("reloads a stale revision instead of changing another window's selection, and stops polling while hidden", async () => {
  vi.useFakeTimers();
  const doc = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("document", doc);
  const latest = { ...data, settings: { team: "foreground", personal: "background", revision: 3 } };
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json(data))
    .mockResolvedValueOnce(Response.json({ error: { code: "conflict", message: "其他窗口已修改" } }, { status: 409 }))
    .mockImplementation(async () => Response.json(latest));
  vi.stubGlobal("fetch", request);
  const feed = createUnityFeed(link);
  const stop = feed.subscribe(() => undefined, true);
  await vi.advanceTimersByTimeAsync(0);
  await feed.control({ action: "configure", source: "team", mode: "foreground", revision: 2 });
  await vi.advanceTimersByTimeAsync(0);
  expect(feed.read().detail?.settings).toEqual(latest.settings);
  expect(feed.read().controlError).toBe("其他窗口已修改");
  await feed.refresh();
  expect(feed.read().controlError).toBeUndefined();
  doc.hidden = true;
  doc.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
  const before = request.mock.calls.length;
  await vi.advanceTimersByTimeAsync(20_000);
  expect(request.mock.calls.length).toBe(before);
  doc.hidden = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
  expect(request.mock.calls.length).toBe(before + 1);
  stop();
});
