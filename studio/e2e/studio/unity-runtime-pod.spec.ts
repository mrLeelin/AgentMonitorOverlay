import { expect, test } from "@playwright/test";
import type { UnityConsole, UnityConsoleRun, UnityControl } from "@amo-studio/protocol";
import { launchStudio, screenshot, windowState } from "../support/studio.js";
import { useWorkbenchSkin } from "../support/settings.js";

const GB = 1024 ** 3;

function makeState(overrides: Partial<UnityConsole> = {}): UnityConsole {
  const now = Date.now();
  const mem = overrides.memoryBytes ?? 7.7 * GB;
  const cpu = overrides.cpuPercent ?? 64;
  const current: UnityConsoleRun = {
    id: "run-busy-1",
    taskId: "t-1",
    item: "物品格数量缩写 K/M 阈值校验",
    commit: "0b263b6d88a02e92",
    stage: "PlayMode 验收中",
    state: "playing",
    source: "personal",
    requested: "background",
    actual: "background",
    editor: "D:/Unity/Editor/Unity.exe",
    project: "E:/Projects/JellybeanUnity",
    mode: "visual",
    startedAt: now - 26_000,
    buildTarget: "win64",
    method: "Tests.ItemGrid.Format",
  };
  return {
    state: "busy",
    stage: "PlayMode 验收中",
    resident: true,
    waiting: 2,
    paused: false,
    settings: { team: "background", personal: "background", revision: 2 },
    standby: {
      enabled: true,
      revision: 1,
      phase: "ready",
      projects: [{ key: "a".repeat(24), name: "JellybeanUnity", source: "E:/Projects/JellybeanUnity", commit: "0b263b6d" }],
    },
    sampledAt: now,
    pid: 81116,
    editorVersion: "6000.3",
    editorStartedAt: now - 240_000,
    current,
    queue: [
      { ...current, id: "run-q-1", state: "queued", stage: "排队中", item: "背包刷新性能回归" },
      { ...current, id: "run-q-2", state: "queued", stage: "排队中", item: "登录奖励红点校验" },
    ],
    history: [],
    cpuPercent: cpu,
    memoryBytes: mem,
    metrics: {
      stale: false,
      sampledAt: now,
      privateWorkingSetBytes: mem,
      cpuPercent: cpu,
      processes: [{ name: "Unity", pid: 81116, role: "editor", startedAt: now - 240_000, privateWorkingSetBytes: mem, cpuPercent: cpu }],
      history: [],
    },
    ...overrides,
  };
}

test("后台 Unity 独立状态舱 · 收起态与展开态独立于 Host，支持全状态指示与速控浮层", async () => {
  const studio = await launchStudio();
  const { page, app } = studio;
  try {
    await useWorkbenchSkin(page, "dark");
    let state: UnityConsole = makeState();
    const actions: UnityControl[] = [];

    await page.route("**/api/unity/summary", (route) => route.fulfill({ json: state }));
    await page.route("**/api/unity/console", (route) => route.fulfill({ json: state }));
    await page.route("**/api/unity/control", (route) => {
      const cmd = route.request().postDataJSON() as UnityControl;
      actions.push(cmd);
      if (cmd.action === "pause") {
        state = { ...state, state: "paused", paused: true, stage: "已暂停接单", current: undefined, cpuPercent: 0 };
      } else if (cmd.action === "resume") {
        state = makeState({ state: "idle", stage: "常驻就绪", waiting: 0, current: undefined, queue: [], cpuPercent: 1.2, memoryBytes: 4.6 * GB });
      } else if (cmd.action === "background") {
        state = makeState();
      } else if (cmd.action === "release") {
        state = { ...state, state: "off", paused: true, stage: "未启动", current: undefined, pid: undefined, memoryBytes: undefined, cpuPercent: undefined, waiting: 0 };
      }
      return route.fulfill({ json: state });
    });

    await page.reload();

    // 1. 展开态 224px：Unity 独立状态卡与下方 Host 额度栏分开
    const unityBtn = page.getByTestId("unity-status-link");
    await expect(unityBtn).toBeVisible();
    await expect(unityBtn).toHaveAttribute("data-state", "busy");
    await expect(unityBtn).toContainText("PlayMode 验收中");
    await expect(unityBtn).toContainText("7.7 GB");
    await expect(unityBtn).toContainText("2");
    await expect(page.getByTestId("host-status")).toHaveText("Host 运行中");

    await unityBtn.click();
    const quickPop = page.getByTestId("unity-quick-popover");
    await expect(quickPop).toBeVisible();
    await expect(quickPop).toContainText("JellybeanUnity");
    await expect(quickPop).toContainText("7.7 GB");
    await expect(quickPop).toContainText("64%");
    await screenshot(app, "studio", "unity-runtime-pod-expanded-dark", page);

    await page.keyboard.press("Escape");
    await expect(quickPop).toHaveCount(0);

    // 2. 收起态 48px：Unity 独立圆角状态舱，与下方 Host 绿点分开且有间距
    await page.getByTestId("nav-collapse").click();
    const hostBtn = page.getByTestId("nav-rail-host");
    await expect(unityBtn).toBeVisible();
    await expect(hostBtn).toBeVisible();
    const unityBox = (await unityBtn.boundingBox())!;
    const hostBox = (await hostBtn.boundingBox())!;
    expect(hostBox.y).toBeGreaterThanOrEqual(unityBox.y + unityBox.height + 3);

    await expect(unityBtn).toHaveAttribute("data-state", "busy");
    await expect(unityBtn.locator(".unity-pod-q")).toHaveText("2");

    // 点击 Unity 舱仅弹出 Unity 快捷浮层（不含 Host 页签）
    await unityBtn.click();
    await expect(quickPop).toBeVisible();
    await expect(quickPop).toContainText("物品格数量缩写 K/M 阈值校验");
    await expect(quickPop).not.toContainText("Host 与额度");
    await screenshot(app, "studio", "unity-runtime-pod-rail-dark", page);

    // 就地暂停接单 → 状态切为 paused，显示暂停角标，按钮切为「恢复接单」
    await quickPop.getByRole("button", { name: "暂停接单" }).click();
    await expect(unityBtn).toHaveAttribute("data-state", "paused");
    await expect(unityBtn.locator(".unity-pod-pause")).toHaveCount(1);
    await expect(quickPop.getByRole("button", { name: "恢复接单" })).toBeVisible();

    // 恢复接单 → 切回常驻就绪 idle
    await quickPop.getByRole("button", { name: "恢复接单" }).click();
    await expect(unityBtn).toHaveAttribute("data-state", "idle");

    // 点击「释放内存」→ 关闭浮层并弹出安全确认框
    await quickPop.getByRole("button", { name: "释放内存" }).click();
    await expect(quickPop).toHaveCount(0);
    const confirm = page.getByRole("alertdialog");
    await expect(confirm).toContainText("退出后台 Unity 并暂停接单");
    await confirm.getByRole("button", { name: "取消", exact: true }).click();
    await expect(confirm).toHaveCount(0);

    // 点击独立 Host 绿点 → 打开原有 Host 与额度浮层
    await hostBtn.click();
    await expect(page.getByTestId("usage-list")).toContainText("Host 运行中");
    await page.keyboard.press("Escape");

    // 3. 模拟 blocked（等待选择验收方式 + 排队 1 项，验证 ! 与排队角标左右分置不重叠 + 浅色主题）
    state = makeState({
      state: "blocked",
      stage: "等待选择验收方式",
      waiting: 1,
      current: undefined,
      cpuPercent: 0.8,
      memoryBytes: 4.6 * GB,
      queue: [{
        id: "run-confirm-1",
        taskId: "t-2",
        item: "原工程 Play 中需改用后台",
        commit: "0b263b6d",
        stage: "等待选择验收方式",
        state: "queued",
        source: "personal",
        requested: "foreground",
        actual: undefined,
        needsBackground: true,
        editor: "",
        project: "E:/Projects/JellybeanUnity",
        message: "原工程正在 Play 中，是否本次改用后台？",
      }],
    });
    await page.reload();
    await expect(unityBtn).toHaveAttribute("data-state", "blocked");
    await expect(unityBtn.locator(".unity-pod-alert.warn")).toHaveText("!");
    await expect(unityBtn.locator(".unity-pod-q.is-left")).toHaveText("1");
    await unityBtn.click();
    await expect(quickPop).toContainText("原工程 Play 中需改用后台");
    await expect(quickPop).toContainText("4.6 GB");

    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await page.waitForTimeout(120);
    await screenshot(app, "studio", "unity-runtime-pod-rail-light", page);

    // 点「本次改用后台」真实触发 background 控制动作
    await quickPop.getByRole("button", { name: "本次改用后台" }).click();
    await expect(unityBtn).toHaveAttribute("data-state", "busy");

    // 点「控制台 →」关闭浮层并打开设置页
    await page.getByTestId("unity-open-console").click();
    await expect(quickPop).toHaveCount(0);
    await expect(page.getByRole("dialog", { name: "设置", exact: true }).getByTestId("unity-console")).toBeVisible();

    expect(actions.map((a) => a.action)).toEqual(["pause", "resume", "background"]);
    expect(await windowState(app)).toMatchObject({ onScreen: false, focused: false, anyFocused: false });
  } finally {
    await studio.close();
  }
});
