/* ==========================================================================
   AMO Studio · Unity 验收 五版极简设计稿（第 2 轮）
   原则：首屏只留最关键的文字、数字与动作；曲线、进程表、耗时明细全部收进点击详情
   ========================================================================== */

(function () {
  "use strict";

  const GB = 1024 ** 3;
  const MB = 1024 ** 2;
  const KB = 1024;
  const NOW = new Date("2026-12-26T18:55:49+08:00").getTime();

  const ICONS = {
    box: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg>',
    pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/></svg>',
    play: '<svg viewBox="0 0 24 24" aria-hidden="true"><polygon points="6 3 20 12 6 21 6 3"/></svg>',
    copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>',
    folder: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/></svg>',
    chevronRight: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>',
    chevronLeft: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>',
    refresh: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>',
    sun: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>',
    moon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>',
  };

  const VERSIONS = [
    { id: 1, code: "01", name: "极简克制", caption: "单栏大留白 + 细分割线，零嵌套卡片，曲线与明细全部收进点击详情" },
    { id: 2, code: "02", name: "清爽列表", caption: "macOS 设置风格圆角分组列表；多项目存储采用点击下钻层级，绝不铺满首屏" },
    { id: 3, code: "03", name: "左列对象", caption: "左侧按实例 / 存储 / 记录选对象，右侧只看当前这一项，彻底隔离信息干扰" },
    { id: 4, code: "04", name: "原版精修", caption: "保留截图原有结构与心智，去掉视觉冗余；次级页签自动折叠验收方式腾出空间" },
    { id: 5, code: "05", name: "工具条优先", caption: "将状态、切换与方式收拢进极简两行顶栏，85% 面积留给干净的表格式清单" },
  ];

  const SCENARIOS = [
    { id: "busy", label: "场景：运行中 + 排队" },
    { id: "multi", label: "场景：多项目 + 多进程" },
    { id: "off", label: "场景：未启动（原图同款）" },
    { id: "idle", label: "场景：常驻空闲" },
    { id: "alert", label: "场景：内存预警" },
  ];

  const WIDTHS = [
    { id: "standard", label: "宽 960px" },
    { id: "wide", label: "宽 1120px" },
    { id: "narrow", label: "宽 660px" },
  ];

  const STORAGE_BASE = {
    legacy: true,
    checkedAt: NOW,
    freeBytes: 88.1 * GB,
    scanning: false,
    version: "1.0.0",
    sys: [
      { label: "验收插件", bytes: 2.8 * KB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\packages\\host\\dist\\plugins\\packages\\unity.js" },
      { label: "后台运行器", bytes: 11.8 * KB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\packages\\host\\dist\\features\\unity\\shared-process.js" },
      { label: "插件数据", bytes: null, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity" },
      { label: "公共框架", bytes: 10.7 * KB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\test-framework" },
    ],
    projects: [
      {
        key: "p-jelly",
        name: "JellybeanUnity",
        version: "6000.3.6f1",
        totalBytes: 22.2 * GB,
        entries: [
          { label: "Unity Editor", bytes: 275.9 * KB, path: "E:\\UnityEngine\\Engine\\Installs_location\\6000.3.6f1\\Editor\\Unity.exe" },
          { label: "验收工作树", bytes: null, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\99c3d5866e3cc4b3c5d43cd4\\worktree" },
          { label: "Unity 工程", bytes: 4.7 * GB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\99c3d5866e3cc4b3c5d43cd4\\worktree\\JellybeanUnity" },
          { label: "Library 缓存", bytes: 6.4 * GB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\99c3d5866e3cc4b3c5d43cd4\\worktree\\JellybeanUnity\\Library" },
          { label: "验收证据", bytes: 8.9 * GB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\99c3d5866e3cc4b3c5d43cd4\\evidence" },
          { label: "程序集镜像", bytes: 1.6 * GB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\99c3d5866e3cc4b3c5d43cd4\\assemblies-stable" },
          { label: "中断缓存备份", bytes: 0.6 * GB, partial: true, note: "上次中断保留的未跟踪缓存，确认后可手动清理。", path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\99c3d5866e3cc4b3c5d43cd4\\interrupted-library" },
        ],
      },
    ],
  };

  const EXTRA_PROJECTS = [
    {
      key: "p-gunbean",
      name: "GunBeanUnity",
      version: "6000.3.2f1",
      totalBytes: 14.8 * GB,
      entries: [
        { label: "Unity Editor", bytes: 274.2 * KB, path: "E:\\UnityEngine\\Engine\\Installs_location\\6000.3.2f1\\Editor\\Unity.exe" },
        { label: "验收工作树", bytes: null, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\44a8e190b7c12d0f8e1a2b3c\\worktree" },
        { label: "Unity 工程", bytes: 3.2 * GB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\44a8e190b7c12d0f8e1a2b3c\\worktree\\GunBeanUnity" },
        { label: "Library 缓存", bytes: 5.1 * GB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\44a8e190b7c12d0f8e1a2b3c\\worktree\\GunBeanUnity\\Library" },
        { label: "验收证据", bytes: 5.2 * GB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\44a8e190b7c12d0f8e1a2b3c\\evidence" },
        { label: "程序集镜像", bytes: 1.3 * GB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\44a8e190b7c12d0f8e1a2b3c\\assemblies-stable" },
      ],
    },
    {
      key: "p-lobby",
      name: "LobbyProto",
      version: "6000.2.8f1",
      totalBytes: 9.1 * GB,
      entries: [
        { label: "Unity Editor", bytes: 271.5 * KB, path: "E:\\UnityEngine\\Engine\\Installs_location\\6000.2.8f1\\Editor\\Unity.exe" },
        { label: "验收工作树", bytes: null, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\c10f7d3a92e51b8460aa91e2\\worktree" },
        { label: "Unity 工程", bytes: 2.4 * GB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\c10f7d3a92e51b8460aa91e2\\worktree\\LobbyProto" },
        { label: "Library 缓存", bytes: 3.6 * GB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\c10f7d3a92e51b8460aa91e2\\worktree\\LobbyProto\\Library" },
        { label: "验收证据", bytes: 3.1 * GB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\c10f7d3a92e51b8460aa91e2\\evidence" },
      ],
    },
  ];

  const HISTORY_BASE = [
    { id: "run-084", project: "JellybeanUnity", title: "TALUO-35 · 商店未出现时设置红点排查", source: "团队", exec: "后台常驻", mode: "画面验收", platform: "Windows", commit: "8f4c92a1e", status: "ok", statusText: "已完成", durationMs: 41000, at: NOW - 22 * 60_000, peakBytes: 4.3 * GB, method: "UnityTests.PlayMode.Shop.RedDotTests.VerifyShopHiddenAndReopen", timings: "冻结 1 秒 · 预检 3 秒 · 同步 3 秒 · 导入 7 秒 · 测试 21 秒 · 编码 3 秒", evidence: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\99c3d5866e3cc4b3c5d43cd4\\evidence\\run-084" },
    { id: "run-083", project: "JellybeanUnity", title: "倒计时字体与截断样式自检", source: "个人", exec: "后台按次 · 个人快照", mode: "PlayMode", platform: "Windows", commit: "a4d81c209", status: "ok", statusText: "已完成", durationMs: 28000, at: NOW - 46 * 60_000, peakBytes: 3.6 * GB, method: "UnityTests.PlayMode.HUD.TimerFontTests.CheckShortAndLongLabel", note: "仅供当前个人任务检查，不能用于正式交付。", timings: "冻结 1 秒 · 同步 3 秒 · 导入 5 秒 · 测试 14 秒", evidence: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\99c3d5866e3cc4b3c5d43cd4\\evidence\\run-083" },
    { id: "run-081", project: "JellybeanUnity", title: "TALUO-32 · 装备合成批量分解引用清理", source: "团队", exec: "后台常驻", mode: "画面验收", platform: "Windows", commit: "7b19e3c04", status: "bad", statusText: "失败", durationMs: 65000, at: NOW - 88 * 60_000, peakBytes: 4.8 * GB, method: "UnityTests.PlayMode.Bag.CraftBatchTests.VerifyCleanupAfterMelt", note: "候选版本问题：CHECK #3 断言失败，分解后残留 1 条未释放对象引用。", timings: "排队 18 秒 · 同步 4 秒 · 导入 13 秒 · 测试 29 秒", evidence: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\99c3d5866e3cc4b3c5d43cd4\\evidence\\run-081" },
    { id: "run-079", project: "JellybeanUnity", title: "背包筛选器 Prefab 静态绑定检查", source: "个人", exec: "前台", mode: "EditMode", platform: "Windows", commit: "5e02b91fa", status: "dim", statusText: "已交还原工程", durationMs: 12000, at: NOW - 134 * 60_000, method: "UnityTests.EditMode.Bag.FilterPrefabBindingTests.VerifyIcons", timings: "Editor 8 秒 · 测试 4 秒" },
    { id: "run-076", project: "JellybeanUnity", title: "TALUO-31 · 重新登录后建造界面恢复验证", source: "团队", exec: "后台常驻 · 复用证据", mode: "画面验收", platform: "Windows", commit: "9c11d4e82", status: "ok", statusText: "已完成", durationMs: 2000, at: NOW - 190 * 60_000, method: "UnityTests.PlayMode.Build.ReloginPanelTests.VerifyPanelRebuild", note: "复用运行 run-074 证据，未启动 Unity。", evidence: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\99c3d5866e3cc4b3c5d43cd4\\evidence\\run-074" },
    { id: "run-071", project: "JellybeanUnity", title: "TALUO-29 · 战斗结算数值溢出仅编译检查", source: "团队", exec: "后台按次", mode: "编译", platform: "Windows", commit: "1f88c2a53", status: "dim", statusText: "已取消", durationMs: 112000, at: NOW - 308 * 60_000, note: "用户取消排队申请，未启动后台 Editor。" },
  ];

  const HISTORY_EXTRA = [
    { id: "run-082", project: "GunBeanUnity", title: "GB-18 · 水面滚动波浪贴图与怪物图层核验", source: "团队", exec: "后台常驻", mode: "画面验收", platform: "Android", commit: "6a30f218c", status: "ok", statusText: "已完成", durationMs: 29000, at: NOW - 60 * 60_000, peakBytes: 3.0 * GB, method: "UnityTests.PlayMode.Water.WaveLayerOrderTests.VerifyMobAboveWater", timings: "同步 3 秒 · 导入 4 秒 · 测试 16 秒 · 编码 2 秒", evidence: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\44a8e190b7c12d0f8e1a2b3c\\evidence\\run-082" },
    { id: "run-078", project: "LobbyProto", title: "LP-09 · 大厅房间列表虚拟滚动复用测试", source: "个人", exec: "前台", mode: "EditMode", platform: "Windows", commit: "b204e91a5", status: "dim", statusText: "已交还原工程", durationMs: 11000, at: NOW - 154 * 60_000, method: "UnityTests.EditMode.Lobby.RoomPoolTests.VerifyRecycleBind", timings: "Editor 7 秒 · 测试 4 秒" },
    { id: "run-075", project: "GunBeanUnity", title: "GB-14 · Android 构建宏下武器弹道边界测试", source: "团队", exec: "后台按次", mode: "PlayMode", platform: "Android", commit: "9088ca12f", status: "bad", statusText: "失败", durationMs: 56000, at: NOW - 216 * 60_000, peakBytes: 3.1 * GB, method: "UnityTests.PlayMode.Combat.TrajectoryCapTests.VerifyMobileLimit", note: "候选版本问题：Android 平台下缺少弹道池上限校验。", timings: "排队 14 秒 · 导入 11 秒 · 测试 24 秒" },
  ];

  function makeSeries(baseGB, bump) {
    const pts = [];
    for (let i = 0; i < 24; i++) {
      if (i === 10 || i === 11) { pts.push(null); continue; }
      pts.push(Number((baseGB + Math.sin(i * 0.5) * 0.35 + (i > 14 ? bump : 0)).toFixed(2)));
    }
    return pts;
  }

  function makeScenario(id) {
    const storage = structuredClone(STORAGE_BASE);
    let history = structuredClone(HISTORY_BASE);
    if (id === "multi") {
      storage.projects.push(...structuredClone(EXTRA_PROJECTS));
      history = [...history, ...structuredClone(HISTORY_EXTRA)].sort((a, b) => b.at - a.at);
    }

    const base = {
      paused: false,
      settings: { team: "background", personal: id === "off" || id === "idle" ? "background" : "foreground" },
      sampledAt: NOW,
      alert: null,
      slots: [],
      foreground: [],
      queue: [],
      storage,
      history,
    };

    if (id === "off") return base;

    if (id === "idle") {
      base.slots = [{
        id: "slot-1", project: "JellybeanUnity", platform: "Windows", version: "6000.3.6f1",
        state: "idle", stateText: "常驻空闲", resident: true, pid: 14820, runnerPid: 9412,
        memBytes: 1.86 * GB, peakBytes: 5.12 * GB, cpu: 0.8, gpu: 0.2, gpuBytes: 412 * MB,
        availMem: 15.2 * GB, availCommit: 12.8 * GB, completed: 7, idleMs: 314_000, uptimeMs: 42 * 60_000,
        projectPath: storage.projects[0].entries[2].path, editorPath: storage.projects[0].entries[0].path,
        series: makeSeries(2.1, -0.25),
        processes: [
          { role: "Editor", name: "Unity.exe", pid: 14820, mem: 1.72 * GB, cpu: 0.6 },
          { role: "编译", name: "VBCSCompiler.exe", pid: 18304, mem: 142 * MB, cpu: 0.2 },
        ],
      }];
      return base;
    }

    if (id === "alert") {
      base.paused = true;
      base.alert = { level: "bad", text: "系统可用物理内存仅剩 1.4 GB（接近 1.0 GB 中止红线），采样已过期，已自动暂停接单。" };
      base.slots = [{
        id: "slot-1", project: "JellybeanUnity", platform: "Windows", version: "6000.3.6f1",
        state: "warn", stateText: "已暂停", resident: false, pid: 14820, runnerPid: 9412,
        memBytes: 5.74 * GB, peakBytes: 6.18 * GB, cpu: 54.2, gpu: 28.4, gpuBytes: 1.85 * GB,
        availMem: 1.38 * GB, availCommit: 780 * MB, completed: 9, uptimeMs: 68 * 60_000, stale: true,
        projectPath: storage.projects[0].entries[2].path, editorPath: storage.projects[0].entries[0].path,
        series: makeSeries(4.9, 0.7),
        processes: [
          { role: "Editor", name: "Unity.exe", pid: 14820, mem: 4.86 * GB, cpu: 41.0 },
          { role: "导入", name: "UnityAssetImportWorker0.exe", pid: 19012, mem: 580 * MB, cpu: 9.4 },
          { role: "编译", name: "VBCSCompiler.exe", pid: 18304, mem: 310 * MB, cpu: 3.8 },
        ],
      }];
      base.queue = [
        { id: "q-42", project: "JellybeanUnity", title: "TALUO-42 · 好友列表滚动复用绑定检查", source: "团队", mode: "画面验收", platform: "Windows", waitMs: 145_000, note: "暂停中，恢复接单且可用内存回到 4.0 GB 以上后继续。" },
      ];
      return base;
    }

    // busy or multi
    const slot1 = {
      id: "slot-1", project: "JellybeanUnity", platform: "Windows", version: "6000.3.6f1",
      state: "busy", stateText: "PlayMode 测试中", resident: true, pid: 14820, runnerPid: 9412,
      memBytes: 3.82 * GB, peakBytes: 4.46 * GB, cpu: 34.6, gpu: 18.2, gpuBytes: 1.14 * GB,
      availMem: id === "multi" ? 9.2 * GB : 11.4 * GB, availCommit: id === "multi" ? 6.4 * GB : 8.6 * GB,
      completed: 6, uptimeMs: 36 * 60_000,
      projectPath: storage.projects[0].entries[2].path, editorPath: storage.projects[0].entries[0].path,
      current: {
        id: "run-085", project: "JellybeanUnity", title: "TALUO-39 · 赛季商店刷新与弹窗重建画面验收",
        source: "团队", exec: "后台常驻", mode: "画面验收", platform: "Windows", commit: "d29f61e04",
        elapsedMs: 48_000, method: "UnityTests.PlayMode.SeasonShop.RefreshFlowTests.VerifyPopupRebuild",
        timings: "冻结 1 秒 · 预检 3 秒 · 同步 5 秒 · 框架 1 秒 · 导入 9 秒 · 测试进行中",
        evidence: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\99c3d5866e3cc4b3c5d43cd4\\evidence\\run-085",
      },
      series: makeSeries(2.8, 0.85),
      processes: [
        { role: "Editor", name: "Unity.exe", pid: 14820, mem: 3.12 * GB, cpu: 21.4 },
        { role: "编译", name: "VBCSCompiler.exe", pid: 18304, mem: 412 * MB, cpu: 7.8 },
        { role: "导入", name: "UnityAssetImportWorker0.exe", pid: 19012, mem: 238 * MB, cpu: 4.2 },
        { role: "编码", name: "ffmpeg-gif.exe", pid: 19440, mem: 64 * MB, cpu: 1.2 },
      ],
    };

    base.slots = [slot1];
    base.queue = [
      { id: "q-41", project: "JellybeanUnity", title: "TALUO-41 · 背包道具排序与分页复用回归", source: "团队", mode: "PlayMode", platform: "Windows", waitMs: 38_000, note: "同工程复用常驻实例，免冷启动。" },
      { id: "q-21", project: "JellybeanUnity", title: "个人快照 · 限时礼包价格字体换行自检", source: "个人", mode: "画面验收", platform: "Windows", waitMs: 96_000, needsBackground: true, note: "前台原工程正在播放且本次需要画面证据；改用后台不影响默认设置。" },
    ];

    if (id === "multi") {
      base.slots.push({
        id: "slot-2", project: "GunBeanUnity", platform: "Android", version: "6000.3.2f1",
        state: "idle", stateText: "常驻空闲", resident: true, pid: 22610, runnerPid: 9488,
        memBytes: 2.14 * GB, peakBytes: 3.45 * GB, cpu: 1.4, gpu: 0.4, gpuBytes: 380 * MB,
        availMem: 9.2 * GB, availCommit: 6.4 * GB, completed: 4, idleMs: 192_000, uptimeMs: 28 * 60_000,
        projectPath: EXTRA_PROJECTS[0].entries[2].path, editorPath: EXTRA_PROJECTS[0].entries[0].path,
        series: makeSeries(2.15, -0.05),
        processes: [
          { role: "Editor", name: "Unity.exe", pid: 22610, mem: 1.98 * GB, cpu: 1.1 },
          { role: "编译", name: "VBCSCompiler.exe", pid: 22904, mem: 164 * MB, cpu: 0.3 },
        ],
      });
      base.foreground = [
        { id: "fg-1", project: "JellybeanUnity", title: "背包筛选器 EditMode 快速核验", source: "个人", state: "busy", statusText: "原工程运行中 · 14 秒", path: "E:\\Project\\JellybeanUnity" },
        { id: "fg-2", project: "LobbyProto", title: "匹配大厅 Prefab 静态绑定检查", source: "个人", state: "warn", statusText: "等待退出播放 · 1 分 14 秒", path: "E:\\Project\\LobbyProto" },
      ];
      base.queue.push({
        id: "q-45", project: "LobbyProto", title: "LP-45 · 匹配倒计时断线重连画面验收", source: "团队", mode: "画面验收", platform: "Windows", waitMs: 21_000,
        switchHint: "将先释放空闲常驻的 GunBeanUnity，再冷启动 LobbyProto (6000.2.8f1)",
      });
    }
    return base;
  }

  /* ---------- 状态 ---------- */
  const qs = new URLSearchParams(location.search);
  const state = {
    version: Math.min(5, Math.max(1, Number(qs.get("v") || 1) || 1)),
    scenario: qs.get("s") && SCENARIOS.some(s => s.id === qs.get("s")) ? qs.get("s") : "multi",
    width: qs.get("w") && WIDTHS.some(w => w.id === qs.get("w")) ? qs.get("w") : "standard",
    theme: qs.get("theme") === "light" ? "light" : "dark",
    tab: qs.get("tab") || "overview", // overview | storage | history
    v2StorageKey: null, // V2 下钻选中的项目 key，null 表示总览
    v3Focus: "slot-1", // V3 左侧选中对象：slot-1 | slot-2 | foreground | queue | storage | history | settings
    v4ShowModes: false, // V4 次级页签可收起/展开验收方式
    expandedStorage: new Set(["p-jelly"]),
    selectedSlotId: "slot-1",
    query: "",
    fProject: "",
    fStatus: "",
    data: null,
  };
  state.data = makeScenario(state.scenario);

  /* ---------- 格式化 ---------- */
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  function fmtBytes(v) {
    if (v == null || !Number.isFinite(v)) return "—";
    const u = ["B", "KB", "MB", "GB", "TB"];
    let i = 0, n = v;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return (i === 0 ? Math.round(n) : n.toFixed(1)) + " " + u[i];
  }
  function fmtDur(ms) {
    if (ms == null) return "—";
    const s = Math.floor(ms / 1000), m = Math.floor(s / 60);
    if (m >= 60) return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
    if (m) return `${m} 分 ${s % 60} 秒`;
    return s < 1 ? "< 1 秒" : `${s} 秒`;
  }
  function fmtTime(ts) {
    const d = new Date(ts);
    return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, "0")).join(":");
  }
  function fmtDate(ts) {
    const d = new Date(ts);
    return `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")} ${fmtTime(ts).slice(0, 5)}`;
  }
  function fmtPath(p) {
    const parts = p.split("\\");
    if (parts.length <= 3) return `<code class="path"><span class="p-end">${esc(p)}</span></code>`;
    return `<code class="path" title="${esc(p)}"><span class="p-dim">${esc(parts.slice(0, -2).join("\\"))}\\</span><span class="p-end">${esc(parts.slice(-2).join("\\"))}</span></code>`;
  }

  function activeSlot() {
    return state.data.slots.find(s => s.id === state.selectedSlotId) || state.data.slots[0] || null;
  }
  function totalMem() {
    return state.data.slots.reduce((s, x) => s + (x.memBytes || 0), 0);
  }
  function totalStorageBytes() {
    return state.data.storage.projects.reduce((s, p) => s + p.totalBytes, 0);
  }
  function filteredHistory() {
    const q = state.query.trim().toLowerCase();
    return state.data.history.filter(r => {
      if (state.fProject && r.project !== state.fProject) return false;
      if (state.fStatus && r.status !== state.fStatus) return false;
      if (q && ![r.title, r.project, r.commit, r.method].join(" ").toLowerCase().includes(q)) return false;
      return true;
    });
  }

  function modeSeg(source) {
    const v = state.data.settings[source];
    return `<div class="seg" role="group" aria-label="${source === "team" ? "团队工单" : "个人任务"}验收方式">
      <button type="button" aria-pressed="${v === "background"}" data-mode-src="${source}" data-mode-val="background">后台</button>
      <button type="button" aria-pressed="${v === "foreground"}" data-mode-src="${source}" data-mode-val="foreground">前台</button>
    </div>`;
  }

  function filterBar() {
    const projs = [...new Set(state.data.history.map(r => r.project))];
    return `<div class="filter-bar">
      <input class="search-input" id="history-search" type="search" placeholder="搜索任务、项目或提交号…" value="${esc(state.query)}" aria-label="搜索运行记录">
      ${projs.length > 1 ? `<select class="filter-select" id="filter-project" aria-label="按项目筛选">
        <option value="">全部项目</option>
        ${projs.map(p => `<option value="${esc(p)}" ${state.fProject === p ? "selected" : ""}>${esc(p)}</option>`).join("")}
      </select>` : ""}
      <select class="filter-select" id="filter-status" aria-label="按结果筛选">
        <option value="">全部结果</option>
        <option value="ok" ${state.fStatus === "ok" ? "selected" : ""}>已完成</option>
        <option value="bad" ${state.fStatus === "bad" ? "selected" : ""}>失败</option>
        <option value="dim" ${state.fStatus === "dim" ? "selected" : ""}>已取消 / 前台交还</option>
      </select>
    </div>`;
  }

  /* 仅在二级详情弹窗中展示单色 15 分钟趋势图与进程明细 */
  function buildMonoSvg(series) {
    const W = 500, H = 74;
    const max = Math.max(1, ...series.filter(v => v != null)) * 1.15;
    const segs = [];
    let cur = [];
    series.forEach((v, idx) => {
      if (v == null) { if (cur.length) { segs.push(cur); cur = []; } return; }
      const x = (idx / (series.length - 1)) * W;
      const y = (H - 6) - ((H - 12) * v / max);
      cur.push(`${x.toFixed(1)} ${y.toFixed(1)}`);
    });
    if (cur.length) segs.push(cur);
    const d = segs.filter(s => s.length >= 2).map(s => "M" + s.join(" L")).join(" ");
    return `<div class="mono-chart">
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="最近 15 分钟内存曲线">
        <line x1="0" y1="6" x2="${W}" y2="6" stroke="var(--divider)" stroke-dasharray="3 4"/>
        <line x1="0" y1="${H - 6}" x2="${W}" y2="${H - 6}" stroke="var(--divider)"/>
        <path d="${d}" fill="none" stroke="var(--accent)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>
      </svg>
      <div class="mono-chart-axis"><span>15 分钟前</span><span>上限 ${max.toFixed(1)} GB（断档不插值）</span><span>刚刚</span></div>
    </div>`;
  }

  function openSlotDetail(slotId) {
    const slot = state.data.slots.find(s => s.id === slotId);
    if (!slot) return;
    document.getElementById("detail-title").textContent = `${slot.project} · 资源与进程明细`;
    document.getElementById("detail-body").innerHTML = `
      <div class="sheet-kpi-row">
        <div class="sheet-kpi"><span>专用工作集</span><strong>${fmtBytes(slot.memBytes)}</strong></div>
        <div class="sheet-kpi"><span>峰值内存</span><strong>${fmtBytes(slot.peakBytes)}</strong></div>
        <div class="sheet-kpi"><span>CPU</span><strong>${slot.cpu}%</strong></div>
        <div class="sheet-kpi"><span>GPU / 显存</span><strong>${slot.gpu}%</strong></div>
      </div>
      <div>
        <div class="row-between" style="margin-bottom:6px"><strong style="font-size:12px">最近 15 分钟内存趋势</strong><span class="faint" style="font-size:11.5px">Unity ${slot.version} · ${slot.platform}</span></div>
        ${buildMonoSvg(slot.series)}
      </div>
      <dl class="kv-list">
        <dt>系统可用内存</dt><dd>${fmtBytes(slot.availMem)} <span class="faint">（启动门槛 4 GB · 红线 1 GB）</span></dd>
        <dt>可用提交额度</dt><dd>${fmtBytes(slot.availCommit)} <span class="faint">（启动门槛 2 GB · 红线 512 MB）</span></dd>
        <dt>Editor / 运行器</dt><dd class="mono">PID ${slot.pid} / ${slot.runnerPid} · 已运行 ${fmtDur(slot.uptimeMs)}</dd>
        <dt>工程目录</dt><dd>${fmtPath(slot.projectPath)}</dd>
        <dt>Editor 路径</dt><dd>${fmtPath(slot.editorPath)}</dd>
      </dl>
      <div>
        <div style="font-size:12px;font-weight:600;margin-bottom:6px">归属进程（${slot.processes.length}）</div>
        <table class="clean-table">
          <thead><tr><th>角色</th><th>程序</th><th>PID</th><th style="text-align:right">专用工作集</th><th style="text-align:right">CPU</th></tr></thead>
          <tbody>${slot.processes.map(p => `<tr>
            <td>${p.role}</td><td class="mono dim">${esc(p.name)}</td><td class="mono dim">${p.pid}</td>
            <td class="mono" style="text-align:right">${fmtBytes(p.mem)}</td><td class="mono dim" style="text-align:right">${p.cpu}%</td>
          </tr>`).join("")}</tbody>
        </table>
      </div>
    `;
    document.getElementById("detail-dialog").showModal();
  }

  function openRunDetail(runId) {
    const all = [...state.data.slots.map(s => s.current).filter(Boolean), ...state.data.history];
    const run = all.find(r => r.id === runId);
    if (!run) return;
    document.getElementById("detail-title").textContent = run.title;
    document.getElementById("detail-body").innerHTML = `
      ${run.note ? `<div class="notice ${run.status === "bad" ? "bad" : ""}"><span>${esc(run.note)}</span></div>` : ""}
      <dl class="kv-list">
        <dt>所属项目</dt><dd>${esc(run.project)} · ${esc(run.platform || "Windows")}</dd>
        <dt>运行编号</dt><dd class="mono">${esc(run.id)}</dd>
        <dt>来源与方式</dt><dd>${esc(run.source)} · ${esc(run.exec || "后台常驻")} · ${esc(run.mode)}</dd>
        <dt>候选版本</dt><dd class="mono">${esc(run.commit || "—")}</dd>
        ${run.method ? `<dt>测试方法</dt><dd class="mono">${esc(run.method)}</dd>` : ""}
        ${run.timings ? `<dt>阶段耗时</dt><dd>${esc(run.timings)}</dd>` : ""}
        ${run.peakBytes ? `<dt>内存峰值</dt><dd class="mono">${fmtBytes(run.peakBytes)}</dd>` : ""}
        ${run.evidence ? `<dt>证据目录</dt><dd>${fmtPath(run.evidence)}</dd>` : ""}
      </dl>
      <div class="row-flex">
        <button type="button" class="btn ghost sm" data-toast="已打开关联任务">查看任务</button>
        ${run.evidence ? `<button type="button" class="btn ghost sm" data-toast="已在资源管理器打开证据目录">${ICONS.folder}打开证据目录</button>` : ""}
        ${run.evidence ? `<button type="button" class="btn plain sm" data-toast="已复制证据路径">${ICONS.copy}复制路径</button>` : ""}
      </div>
    `;
    document.getElementById("detail-dialog").showModal();
  }

  function storageEntryRow(item, mode = "v1") {
    const size = item.bytes != null ? `${item.partial ? "至少 " : ""}${fmtBytes(item.bytes)}` : "";
    const actions = `<div class="row-flex" style="flex:none;gap:2px">
      <button type="button" class="icon-btn" title="复制路径" aria-label="复制${esc(item.label)}路径" data-toast="已复制${esc(item.label)}路径">${ICONS.copy}</button>
      <button type="button" class="icon-btn" title="打开目录" aria-label="打开${esc(item.label)}目录" data-toast="已打开${esc(item.label)}目录">${ICONS.folder}</button>
    </div>`;
    if (mode === "mac") {
      return `<div class="mac-item">
        <div class="v1-row-main">
          <div class="v1-row-title"><span>${esc(item.label)}</span>${size ? `<span class="mono faint" style="font-size:11.5px">${size}</span>` : ""}</div>
          ${fmtPath(item.path)}
          ${item.note ? `<span class="faint" style="font-size:11px">${esc(item.note)}</span>` : ""}
        </div>
        ${actions}
      </div>`;
    }
    return `<div class="v1-row">
      <div class="v1-row-main">
        <div class="v1-row-title"><span>${esc(item.label)}</span>${size ? `<span class="mono faint" style="font-size:11.5px">${size}</span>` : ""}</div>
        ${fmtPath(item.path)}
        ${item.note ? `<span class="faint" style="font-size:11px">${esc(item.note)}</span>` : ""}
      </div>
      ${actions}
    </div>`;
  }

  /* ==========================================================================
     V1 · 极简克制（Linear 感：单栏大留白 + 细分割线，细节全部二层弹窗）
     ========================================================================== */
  function renderV1() {
    const d = state.data;
    const totalGB = (totalStorageBytes() / GB).toFixed(1);
    const hasRunning = d.slots.some(s => s.state === "busy");
    const heroTitle = d.paused ? "已暂停接单" : hasRunning ? "后台运行中" : d.slots.length ? "后台常驻空闲" : "未启动";
    const heroDot = d.paused ? "warn" : hasRunning ? "busy" : d.slots.length ? "ok" : "";
    const heroSub = d.slots.length
      ? `${d.slots.length} 个后台实例 · 内存 ${fmtBytes(totalMem())}${d.foreground.length ? ` · 前台借用 ${d.foreground.length} 项` : ""} · 等待 ${d.queue.length} 项`
      : `暂无后台进程 · 后台等待 ${d.queue.length} 项`;

    let body = "";
    if (state.tab === "overview") {
      body = `
        ${d.alert ? `<div class="notice bad"><span>${esc(d.alert.text)}</span></div>` : ""}

        <!-- 验收方式：两行安静的开关 -->
        <section class="v1-block">
          <div class="v1-block-head"><h3>验收方式</h3><span>仅对本机新申请生效</span></div>
          <div class="v1-row">
            <div class="v1-row-main"><div class="v1-row-title">团队工单</div><div class="v1-row-sub">后台在独立验收工程执行；前台仅在原工程条件相符时借用</div></div>
            ${modeSeg("team")}
          </div>
          <div class="v1-row">
            <div class="v1-row-main"><div class="v1-row-title">个人任务</div><div class="v1-row-sub">前台借用已打开的原工程，播放或编译时自动让行</div></div>
            ${modeSeg("personal")}
          </div>
        </section>

        <!-- 活动进程（受管后台 + 前台原工程分列，严格区分控制权） -->
        ${(d.slots.length || d.foreground.length) ? `<section class="v1-block">
          <div class="v1-block-head"><h3>活动 Unity 实例</h3><span>点击「详情」查看曲线与进程明细</span></div>
          ${d.slots.map(s => `<div class="v1-row">
            <div class="v1-row-main">
              <div class="v1-row-title">
                <i class="dot ${s.state === "busy" ? "busy" : s.state === "warn" ? "warn" : "ok"}"></i>
                <span>${esc(s.project)}</span>
                <span class="faint" style="font-size:12px;font-weight:400">${esc(s.stateText)}</span>
              </div>
              <div class="v1-row-sub">${s.current ? esc(s.current.title) : `常驻空闲 ${fmtDur(s.idleMs)} · 已完成 ${s.completed} 轮`} · ${s.platform} · ${s.version}</div>
            </div>
            <div class="row-flex" style="flex:none">
              <span class="mono dim" style="font-size:12px">${fmtBytes(s.memBytes)}</span>
              <button type="button" class="link-btn" data-slot-detail="${esc(s.id)}">详情</button>
              <button type="button" class="btn ghost sm" data-cmd="release" data-slot="${esc(s.id)}">${s.current ? "本轮后退出" : "释放"}</button>
              ${s.current ? `<button type="button" class="btn danger sm" data-cmd="stop" data-slot="${esc(s.id)}">停止</button>` : ""}
            </div>
          </div>`).join("")}

          ${d.foreground.map(f => `<div class="v1-row">
            <div class="v1-row-main">
              <div class="v1-row-title">
                <i class="dot ${f.state === "warn" ? "warn" : "ok"}"></i>
                <span>${esc(f.project)}</span>
                <span class="tag">前台原工程</span>
                <span class="faint" style="font-size:12px;font-weight:400">${esc(f.statusText)}</span>
              </div>
              <div class="v1-row-sub">${esc(f.title)} · 仅借用，不托管进程</div>
            </div>
            <button type="button" class="link-btn" data-toast="已打开关联任务">查看任务</button>
          </div>`).join("")}
        </section>` : ""}

        <!-- 等待队列 -->
        ${d.queue.length ? `<section class="v1-block">
          <div class="v1-block-head"><h3>等待队列</h3><span>共 ${d.queue.length} 项</span></div>
          ${d.queue.map(q => q.needsBackground ? `<div class="notice">
            <div class="notice-text">
              <strong>${esc(q.project)} · ${esc(q.title)}</strong>
              <span>${esc(q.note)}</span>
            </div>
            <div class="row-flex">
              <button type="button" class="btn primary sm" data-cmd="background" data-qid="${esc(q.id)}">本次改用后台</button>
              <button type="button" class="btn ghost sm" data-cmd="cancel" data-qid="${esc(q.id)}">取消</button>
            </div>
          </div>` : `<div class="v1-row">
            <div class="v1-row-main">
              <div class="v1-row-title"><span>${esc(q.title)}</span><span class="faint" style="font-size:11.5px;font-weight:400">${esc(q.project)}</span></div>
              <div class="v1-row-sub">${q.source} · ${q.mode} · 已等 ${fmtDur(q.waitMs)}${q.switchHint ? " · " + q.switchHint : ""}</div>
            </div>
            <button type="button" class="btn plain sm" data-cmd="cancel" data-qid="${esc(q.id)}">取消</button>
          </div>`).join("")}
        </section>` : ""}

        ${!d.slots.length && !d.foreground.length && !d.queue.length ? `<div class="empty">
          <strong>暂无后台验收任务</strong>
          <span>收到后台验收申请后，这里会显示活动进程与排队情况。</span>
          <button type="button" class="btn ghost sm" style="margin-top:8px" data-tab="history">查看运行记录</button>
        </div>` : ""}
      `;
    } else if (state.tab === "storage") {
      const multi = d.storage.projects.length > 1;
      body = `
        <div class="row-between">
          <span class="dim" style="font-size:12px">数据盘可用 <strong style="color:var(--text)">${fmtBytes(d.storage.freeBytes)}</strong> · 沿用原位置 · ${fmtTime(d.storage.checkedAt)} 统计</span>
          <button type="button" class="btn ghost sm" data-cmd="scan">${ICONS.refresh}刷新占用</button>
        </div>

        <section class="v1-block">
          <div class="v1-block-head"><h3>验收工程（${d.storage.projects.length}）</h3><span>合计 ${totalGB} GB</span></div>
          ${d.storage.projects.map(p => {
            const open = !multi || state.expandedStorage.has(p.key);
            return `<div>
              <button type="button" class="v1-row clickable" data-toggle-proj="${esc(p.key)}" aria-expanded="${open}">
                <div class="v1-row-main">
                  <div class="v1-row-title">
                    <span style="display:inline-flex;transform:rotate(${open ? 90 : 0}deg);transition:transform 140ms;color:var(--text-faint)">${ICONS.chevronRight}</span>
                    <span>${esc(p.name)}</span>
                    <span class="mono faint" style="font-size:11.5px;font-weight:400">Unity ${p.version}</span>
                  </div>
                </div>
                <span class="mono" style="font-size:12.5px">${fmtBytes(p.totalBytes)}</span>
              </button>
              ${open ? `<div style="padding-left:20px;border-bottom:1px solid var(--divider)">${p.entries.map(e => storageEntryRow(e, "v1")).join("")}</div>` : ""}
            </div>`;
          }).join("")}
        </section>

        <section class="v1-block">
          <div class="v1-block-head"><h3>程序与数据</h3><span>插件版本 ${d.storage.version}</span></div>
          ${d.storage.sys.map(e => storageEntryRow(e, "v1")).join("")}
        </section>
      `;
    } else {
      const rows = filteredHistory();
      body = `
        ${filterBar()}
        <div>
          ${rows.length ? rows.map(r => `<button type="button" class="v1-row clickable" data-run-detail="${esc(r.id)}">
            <div class="v1-row-main">
              <div class="v1-row-title">
                <i class="dot ${r.status === "ok" ? "ok" : r.status === "bad" ? "bad" : ""}"></i>
                <span>${esc(r.title)}</span>
              </div>
              <div class="v1-row-sub">${esc(r.project)} · ${r.source} · ${r.exec} · ${r.mode} · ${fmtDate(r.at)}</div>
            </div>
            <div class="row-flex" style="flex:none">
              <span class="mono faint" style="font-size:11.5px">${fmtDur(r.durationMs)}</span>
              <span class="status-inline ${r.status === "bad" ? "bad" : ""}">${esc(r.statusText)}</span>
            </div>
          </button>`).join("") : `<div class="empty"><strong>没有匹配的运行记录</strong></div>`}
        </div>
      `;
    }

    return `<div class="v1-page">
      <header class="v1-hero">
        <div>
          <h2><i class="dot ${heroDot}"></i>${heroTitle}</h2>
          <p class="v1-hero-sub">${heroSub}</p>
        </div>
        <div class="row-flex">
          <button type="button" class="btn ${d.paused ? "primary" : "ghost"}" data-cmd="${d.paused ? "resume" : "pause"}">
            ${d.paused ? ICONS.play : ICONS.pause}${d.paused ? "恢复接单" : "暂停接单"}
          </button>
        </div>
      </header>

      <nav class="v1-tabs" role="tablist">
        <button type="button" role="tab" aria-selected="${state.tab === "overview"}" data-tab="overview">运行概况</button>
        <button type="button" role="tab" aria-selected="${state.tab === "storage"}" data-tab="storage">工程与存储 · ${totalGB} GB</button>
        <button type="button" role="tab" aria-selected="${state.tab === "history"}" data-tab="history">运行记录 · ${d.history.length}</button>
      </nav>

      ${body}
    </div>`;
  }

  /* ==========================================================================
     V2 · 清爽列表型（macOS 设置风格：分组白/深卡 + 多项目存储点击下钻）
     ========================================================================== */
  function renderV2() {
    const d = state.data;
    const totalGB = (totalStorageBytes() / GB).toFixed(1);

    let body = "";
    if (state.tab === "overview") {
      body = `
        ${d.alert ? `<div class="notice bad"><span>${esc(d.alert.text)}</span></div>` : ""}

        <section class="mac-group">
          <div class="mac-group-title">后台服务与接单<span>${d.slots.length ? `内存合计 ${fmtBytes(totalMem())}` : "未启动"}</span></div>
          <div class="mac-list">
            <div class="mac-item">
              <div class="v1-row-main">
                <div class="v1-row-title">
                  <i class="dot ${d.paused ? "warn" : d.slots.some(s => s.state === "busy") ? "busy" : d.slots.length ? "ok" : ""}"></i>
                  <span>${d.paused ? "已暂停接单" : d.slots.length ? `${d.slots.length} 个受管后台实例` : "暂无后台进程"}</span>
                </div>
                <div class="v1-row-sub">队列等待 ${d.queue.length} 项${d.foreground.length ? ` · 前台原工程借用 ${d.foreground.length} 项` : ""}</div>
              </div>
              <button type="button" class="btn ${d.paused ? "primary" : "ghost"} sm" data-cmd="${d.paused ? "resume" : "pause"}">
                ${d.paused ? "恢复接单" : "暂停接单"}
              </button>
            </div>
            ${d.slots.map(s => `<div class="mac-item">
              <div class="v1-row-main">
                <div class="v1-row-title"><span>${esc(s.project)}</span><span class="faint" style="font-size:12px;font-weight:400">${esc(s.stateText)}</span></div>
                <div class="v1-row-sub">${s.current ? esc(s.current.title) : `常驻空闲 ${fmtDur(s.idleMs)}`} · ${s.platform} · ${fmtBytes(s.memBytes)}</div>
              </div>
              <div class="row-flex" style="flex:none">
                <button type="button" class="btn plain sm" data-slot-detail="${esc(s.id)}">资源明细</button>
                <button type="button" class="btn ghost sm" data-cmd="release" data-slot="${esc(s.id)}">${s.current ? "本轮后退出" : "释放"}</button>
                ${s.current ? `<button type="button" class="btn danger sm" data-cmd="stop" data-slot="${esc(s.id)}">停止</button>` : ""}
              </div>
            </div>`).join("")}
          </div>
        </section>

        ${d.foreground.length ? `<section class="mac-group">
          <div class="mac-group-title">前台原工程借用<span>只借用不托管，不操作原工程进程</span></div>
          <div class="mac-list">
            ${d.foreground.map(f => `<div class="mac-item">
              <div class="v1-row-main">
                <div class="v1-row-title"><span>${esc(f.project)} · ${esc(f.title)}</span></div>
                <div class="v1-row-sub">${esc(f.statusText)} · ${esc(f.path)}</div>
              </div>
              <button type="button" class="btn plain sm" data-toast="已打开关联任务">查看任务</button>
            </div>`).join("")}
          </div>
        </section>` : ""}

        ${d.queue.length ? `<section class="mac-group">
          <div class="mac-group-title">验收队列<span>${d.queue.length} 项</span></div>
          <div class="mac-list">
            ${d.queue.map(q => `<div class="mac-item">
              <div class="v1-row-main">
                <div class="v1-row-title">
                  <span>${esc(q.title)}</span>
                  ${q.needsBackground ? '<span class="tag warn">需确认方式</span>' : ""}
                </div>
                <div class="v1-row-sub">${esc(q.project)} · ${q.source} · ${q.mode} · 已等 ${fmtDur(q.waitMs)}${q.switchHint ? " · " + q.switchHint : ""}</div>
              </div>
              <div class="row-flex" style="flex:none">
                ${q.needsBackground ? `<button type="button" class="btn primary sm" data-cmd="background" data-qid="${esc(q.id)}">本次改用后台</button>` : ""}
                <button type="button" class="btn plain sm" data-cmd="cancel" data-qid="${esc(q.id)}">取消</button>
              </div>
            </div>`).join("")}
          </div>
        </section>` : ""}

        <section class="mac-group">
          <div class="mac-group-title">默认验收方式<span>仅对本机新申请生效</span></div>
          <div class="mac-list">
            <div class="mac-item">
              <div class="v1-row-main"><div class="v1-row-title">团队工单</div><div class="v1-row-sub">后台使用独立验收工程</div></div>
              ${modeSeg("team")}
            </div>
            <div class="mac-item">
              <div class="v1-row-main"><div class="v1-row-title">个人任务</div><div class="v1-row-sub">前台借用原工程，播放或编译时等待</div></div>
              ${modeSeg("personal")}
            </div>
          </div>
        </section>
      `;
    } else if (state.tab === "storage") {
      const drill = state.v2StorageKey ? d.storage.projects.find(p => p.key === state.v2StorageKey) : null;
      if (drill) {
        body = `
          <div class="row-between">
            <button type="button" class="link-btn accent" data-v2-drill="">${ICONS.chevronLeft} 返回全部工程</button>
            <span class="mono dim" style="font-size:12px">Unity ${drill.version} · 合计 ${fmtBytes(drill.totalBytes)}</span>
          </div>
          <section class="mac-group">
            <div class="mac-group-title">${esc(drill.name)} 目录清单<span>${drill.entries.length} 项</span></div>
            <div class="mac-list">${drill.entries.map(e => storageEntryRow(e, "mac")).join("")}</div>
          </section>
        `;
      } else {
        body = `
          <div class="row-between">
            <span class="dim" style="font-size:12px">数据盘可用 <strong style="color:var(--text)">${fmtBytes(d.storage.freeBytes)}</strong> · 沿用原位置</span>
            <button type="button" class="btn ghost sm" data-cmd="scan">${ICONS.refresh}刷新占用</button>
          </div>
          <section class="mac-group">
            <div class="mac-group-title">验收工程<span>共 ${totalGB} GB · 点击进入查看目录</span></div>
            <div class="mac-list">
              ${d.storage.projects.map(p => `<button type="button" class="mac-item-btn" data-v2-drill="${esc(p.key)}">
                <div class="v1-row-main">
                  <div class="v1-row-title">${esc(p.name)}</div>
                  <div class="v1-row-sub">Unity ${p.version} · ${p.entries.length} 个目录</div>
                </div>
                <div class="row-flex" style="flex:none">
                  <span class="mono" style="font-size:12.5px">${fmtBytes(p.totalBytes)}</span>
                  <span class="faint">${ICONS.chevronRight}</span>
                </div>
              </button>`).join("")}
            </div>
          </section>
          <section class="mac-group">
            <div class="mac-group-title">程序与数据<span>插件版本 ${d.storage.version}</span></div>
            <div class="mac-list">${d.storage.sys.map(e => storageEntryRow(e, "mac")).join("")}</div>
          </section>
        `;
      }
    } else {
      const rows = filteredHistory();
      body = `
        ${filterBar()}
        <div class="mac-list">
          ${rows.length ? rows.map(r => `<button type="button" class="mac-item-btn" data-run-detail="${esc(r.id)}">
            <div class="v1-row-main">
              <div class="v1-row-title"><i class="dot ${r.status === "ok" ? "ok" : r.status === "bad" ? "bad" : ""}"></i><span>${esc(r.title)}</span></div>
              <div class="v1-row-sub">${esc(r.project)} · ${r.source} · ${r.exec} · ${fmtDate(r.at)}</div>
            </div>
            <div class="row-flex" style="flex:none">
              <span class="status-inline ${r.status === "bad" ? "bad" : ""}">${esc(r.statusText)}</span>
              <span class="faint">${ICONS.chevronRight}</span>
            </div>
          </button>`).join("") : `<div class="empty"><strong>没有匹配的运行记录</strong></div>`}
        </div>
      `;
    }

    return `<div class="v2-page">
      <div class="v2-seg-nav" role="tablist">
        <button type="button" role="tab" aria-selected="${state.tab === "overview"}" data-tab="overview">运行概况</button>
        <button type="button" role="tab" aria-selected="${state.tab === "storage"}" data-tab="storage">工程与存储</button>
        <button type="button" role="tab" aria-selected="${state.tab === "history"}" data-tab="history">运行记录</button>
      </div>
      ${body}
    </div>`;
  }

  /* ==========================================================================
     V3 · 左列对象 · 右看详情（Docker Desktop 风格：选谁看谁，零同屏杂糅）
     ========================================================================== */
  function renderV3() {
    const d = state.data;
    const totalGB = (totalStorageBytes() / GB).toFixed(1);

    // 确保焦点始终有效
    const validIds = new Set([
      ...d.slots.map(s => s.id),
      ...(d.foreground.length ? ["foreground"] : []),
      "queue",
      ...d.storage.projects.map(p => p.key),
      "sys-storage",
      "history",
      "settings",
    ]);
    if (!validIds.has(state.v3Focus)) {
      state.v3Focus = d.slots[0]?.id || "queue";
    }

    const sidebar = `<aside class="v3-sidebar" aria-label="对象导航">
      <div>
        <div class="v3-group-label">活动进程</div>
        <div class="v3-nav-list">
          ${d.slots.length ? d.slots.map(s => `<button type="button" class="v3-nav-item" aria-current="${state.v3Focus === s.id}" data-v3="${esc(s.id)}">
            <span class="v3-nav-left"><i class="dot ${s.state === "busy" ? "busy" : s.state === "warn" ? "warn" : "ok"}"></i><span class="v3-nav-name">${esc(s.project)}</span></span>
            <span class="v3-nav-meta">${fmtBytes(s.memBytes)}</span>
          </button>`).join("") : `<div style="padding:6px 9px;font-size:12px;color:var(--text-faint)">后台未启动</div>`}
          ${d.foreground.length ? `<button type="button" class="v3-nav-item" aria-current="${state.v3Focus === "foreground"}" data-v3="foreground">
            <span class="v3-nav-left"><i class="dot ok"></i><span class="v3-nav-name">前台原工程</span></span>
            <span class="v3-nav-meta">${d.foreground.length} 项</span>
          </button>` : ""}
          <button type="button" class="v3-nav-item" aria-current="${state.v3Focus === "queue"}" data-v3="queue">
            <span class="v3-nav-left"><span class="v3-nav-name">等待队列</span></span>
            <span class="v3-nav-meta">${d.queue.length}</span>
          </button>
        </div>
      </div>

      <div>
        <div class="v3-group-label">工程与存储 · ${totalGB} GB</div>
        <div class="v3-nav-list">
          ${d.storage.projects.map(p => `<button type="button" class="v3-nav-item" aria-current="${state.v3Focus === p.key}" data-v3="${esc(p.key)}">
            <span class="v3-nav-left"><span class="v3-nav-name">${esc(p.name)}</span></span>
            <span class="v3-nav-meta">${(p.totalBytes / GB).toFixed(1)}G</span>
          </button>`).join("")}
          <button type="button" class="v3-nav-item" aria-current="${state.v3Focus === "sys-storage"}" data-v3="sys-storage">
            <span class="v3-nav-left"><span class="v3-nav-name">程序与数据</span></span>
            <span class="v3-nav-meta">v${d.storage.version}</span>
          </button>
        </div>
      </div>

      <div style="margin-top:auto">
        <div class="v3-group-label">记录与偏好</div>
        <div class="v3-nav-list">
          <button type="button" class="v3-nav-item" aria-current="${state.v3Focus === "history"}" data-v3="history">
            <span class="v3-nav-left"><span class="v3-nav-name">运行记录</span></span>
            <span class="v3-nav-meta">${d.history.length}</span>
          </button>
          <button type="button" class="v3-nav-item" aria-current="${state.v3Focus === "settings"}" data-v3="settings">
            <span class="v3-nav-left"><span class="v3-nav-name">验收方式</span></span>
            <span class="v3-nav-meta">${d.settings.team === "background" ? "后" : "前"}/${d.settings.personal === "background" ? "后" : "前"}</span>
          </button>
        </div>
      </div>
    </aside>`;

    let pane = "";
    const focusSlot = d.slots.find(s => s.id === state.v3Focus);
    const focusProj = d.storage.projects.find(p => p.key === state.v3Focus);

    if (focusSlot) {
      pane = `
        <div class="row-between">
          <div>
            <h2 style="font-size:18px;font-weight:600;display:flex;align-items:center;gap:8px">
              <i class="dot ${focusSlot.state === "busy" ? "busy" : focusSlot.state === "warn" ? "warn" : "ok"}"></i>
              ${esc(focusSlot.project)}
            </h2>
            <p class="dim" style="font-size:12px;margin-top:3px">${esc(focusSlot.stateText)} · ${focusSlot.platform} · Unity ${focusSlot.version} · PID ${focusSlot.pid}</p>
          </div>
          <div class="row-flex">
            <button type="button" class="btn ${d.paused ? "primary" : "ghost"} sm" data-cmd="${d.paused ? "resume" : "pause"}">${d.paused ? "恢复接单" : "暂停接单"}</button>
            <button type="button" class="btn ghost sm" data-cmd="release" data-slot="${esc(focusSlot.id)}">${focusSlot.current ? "本轮后退出" : "释放内存"}</button>
            ${focusSlot.current ? `<button type="button" class="btn danger sm" data-cmd="stop" data-slot="${esc(focusSlot.id)}">停止本轮</button>` : ""}
          </div>
        </div>
        ${d.alert ? `<div class="notice bad"><span>${esc(d.alert.text)}</span></div>` : ""}
        <div class="mac-list">
          <div class="mac-item">
            <div class="v1-row-main">
              <div class="v1-row-title">${focusSlot.current ? esc(focusSlot.current.title) : "当前无执行中的任务"}</div>
              <div class="v1-row-sub">${focusSlot.current ? `${focusSlot.current.source} · ${focusSlot.current.mode} · 已运行 ${fmtDur(focusSlot.current.elapsedMs)}` : `常驻空闲 ${fmtDur(focusSlot.idleMs)} · 本进程已完成 ${focusSlot.completed} 轮`}</div>
            </div>
            ${focusSlot.current ? `<button type="button" class="link-btn" data-run-detail="${esc(focusSlot.current.id)}">查看详情</button>` : ""}
          </div>
          <div class="mac-item">
            <div class="v1-row-main">
              <div class="v1-row-title">内存 ${fmtBytes(focusSlot.memBytes)} · CPU ${focusSlot.cpu}%</div>
              <div class="v1-row-sub">峰值 ${fmtBytes(focusSlot.peakBytes)} · 含 ${focusSlot.processes.length} 个归属进程 · 系统可用内存 ${fmtBytes(focusSlot.availMem)}</div>
            </div>
            <button type="button" class="link-btn" data-slot-detail="${esc(focusSlot.id)}">曲线与进程 ›</button>
          </div>
        </div>
        <dl class="kv-list">
          <dt>工程目录</dt><dd>${fmtPath(focusSlot.projectPath)}</dd>
          <dt>Editor</dt><dd>${fmtPath(focusSlot.editorPath)}</dd>
        </dl>
      `;
    } else if (state.v3Focus === "foreground") {
      pane = `
        <div>
          <h2 style="font-size:17px;font-weight:600">前台原工程借用</h2>
          <p class="dim" style="font-size:12px;margin-top:3px">只借用你已打开的原工程 Editor，不托管进程，不提供停止或关闭。</p>
        </div>
        <div class="mac-list">
          ${d.foreground.map(f => `<div class="mac-item">
            <div class="v1-row-main">
              <div class="v1-row-title">${esc(f.project)} · ${esc(f.title)}</div>
              <div class="v1-row-sub">${esc(f.statusText)} · ${esc(f.path)}</div>
            </div>
            <button type="button" class="btn ghost sm" data-toast="已打开关联任务">查看任务</button>
          </div>`).join("")}
        </div>
      `;
    } else if (state.v3Focus === "queue") {
      pane = `
        <div class="row-between">
          <div>
            <h2 style="font-size:17px;font-weight:600">等待队列（${d.queue.length}）</h2>
            <p class="dim" style="font-size:12px;margin-top:3px">${d.paused ? "后台已暂停接单，恢复后按序继续。" : "同工程复用常驻实例，跨工程时自动先释放空闲实例。"}</p>
          </div>
          <button type="button" class="btn ${d.paused ? "primary" : "ghost"} sm" data-cmd="${d.paused ? "resume" : "pause"}">${d.paused ? "恢复接单" : "暂停接单"}</button>
        </div>
        ${d.queue.length ? `<div class="mac-list">
          ${d.queue.map(q => `<div class="mac-item">
            <div class="v1-row-main">
              <div class="v1-row-title">${esc(q.title)} ${q.needsBackground ? '<span class="tag warn">待确认</span>' : ""}</div>
              <div class="v1-row-sub">${esc(q.project)} · ${q.source} · ${q.mode} · 已等 ${fmtDur(q.waitMs)}${q.switchHint ? " · " + q.switchHint : ""}</div>
            </div>
            <div class="row-flex" style="flex:none">
              ${q.needsBackground ? `<button type="button" class="btn primary sm" data-cmd="background" data-qid="${esc(q.id)}">本次改用后台</button>` : ""}
              <button type="button" class="btn plain sm" data-cmd="cancel" data-qid="${esc(q.id)}">取消</button>
            </div>
          </div>`).join("")}
        </div>` : `<div class="empty"><strong>队列为空</strong><span>目前没有等待中的后台验收申请。</span></div>`}
      `;
    } else if (focusProj) {
      pane = `
        <div class="row-between">
          <div>
            <h2 style="font-size:17px;font-weight:600">${esc(focusProj.name)}</h2>
            <p class="dim" style="font-size:12px;margin-top:3px">Unity ${focusProj.version} · 合计 ${fmtBytes(focusProj.totalBytes)} · 数据盘可用 ${fmtBytes(d.storage.freeBytes)}</p>
          </div>
          <button type="button" class="btn ghost sm" data-cmd="scan">${ICONS.refresh}刷新占用</button>
        </div>
        <div class="mac-list">${focusProj.entries.map(e => storageEntryRow(e, "mac")).join("")}</div>
      `;
    } else if (state.v3Focus === "sys-storage") {
      pane = `
        <div class="row-between">
          <div>
            <h2 style="font-size:17px;font-weight:600">程序与数据</h2>
            <p class="dim" style="font-size:12px;margin-top:3px">插件版本 ${d.storage.version} · 沿用原位置 · 卸载插件会保留验收数据</p>
          </div>
          <button type="button" class="btn ghost sm" data-cmd="scan">${ICONS.refresh}刷新占用</button>
        </div>
        <div class="mac-list">${d.storage.sys.map(e => storageEntryRow(e, "mac")).join("")}</div>
      `;
    } else if (state.v3Focus === "history") {
      const rows = filteredHistory();
      pane = `
        <h2 style="font-size:17px;font-weight:600">运行记录</h2>
        ${filterBar()}
        <div class="mac-list">
          ${rows.length ? rows.map(r => `<button type="button" class="mac-item-btn" data-run-detail="${esc(r.id)}">
            <div class="v1-row-main">
              <div class="v1-row-title"><i class="dot ${r.status === "ok" ? "ok" : r.status === "bad" ? "bad" : ""}"></i><span>${esc(r.title)}</span></div>
              <div class="v1-row-sub">${esc(r.project)} · ${r.source} · ${r.exec} · ${fmtDate(r.at)}</div>
            </div>
            <span class="status-inline ${r.status === "bad" ? "bad" : ""}">${esc(r.statusText)}</span>
          </button>`).join("") : `<div class="empty"><strong>没有匹配的记录</strong></div>`}
        </div>
      `;
    } else {
      pane = `
        <div>
          <h2 style="font-size:17px;font-weight:600">默认验收方式</h2>
          <p class="dim" style="font-size:12px;margin-top:3px">仅对本机新申请生效，适用所有已接入的 Unity 项目。</p>
        </div>
        <div class="mac-list">
          <div class="mac-item">
            <div class="v1-row-main"><div class="v1-row-title">团队工单</div><div class="v1-row-sub">后台在独立验收工程执行；前台仅在条件相符时借用原工程</div></div>
            ${modeSeg("team")}
          </div>
          <div class="mac-item">
            <div class="v1-row-main"><div class="v1-row-title">个人任务</div><div class="v1-row-sub">前台借用已打开的原工程，播放或编译时等待</div></div>
            ${modeSeg("personal")}
          </div>
        </div>
      `;
    }

    return `<div class="v3-shell">${sidebar}<div class="v3-pane">${pane}</div></div>`;
  }

  /* ==========================================================================
     V4 · 原版精修（沿用用户截图的结构，去冗余，次级页签自动收纳验收方式）
     ========================================================================== */
  function renderV4() {
    const d = state.data;
    const totalGB = (totalStorageBytes() / GB).toFixed(1);
    const showModesExpanded = state.tab === "overview" || state.v4ShowModes;

    let body = "";
    if (state.tab === "overview") {
      body = `
        ${d.alert ? `<div class="notice bad"><span>${esc(d.alert.text)}</span></div>` : ""}

        ${d.slots.length ? `<div class="mac-list">
          ${d.slots.map(s => `<div class="mac-item">
            <div class="v1-row-main">
              <div class="v1-row-title">
                <i class="dot ${s.state === "busy" ? "busy" : s.state === "warn" ? "warn" : "ok"}"></i>
                <span>${esc(s.project)}</span>
                <span class="faint" style="font-size:12px;font-weight:400">${esc(s.stateText)}</span>
              </div>
              <div class="v1-row-sub">${s.current ? esc(s.current.title) : `常驻空闲 ${fmtDur(s.idleMs)}`} · 内存 ${fmtBytes(s.memBytes)} · CPU ${s.cpu}%</div>
            </div>
            <div class="row-flex" style="flex:none">
              <button type="button" class="link-btn" data-slot-detail="${esc(s.id)}">资源明细</button>
              <button type="button" class="btn ghost sm" data-cmd="release" data-slot="${esc(s.id)}">${s.current ? "本轮后退出" : "释放"}</button>
              ${s.current ? `<button type="button" class="btn danger sm" data-cmd="stop" data-slot="${esc(s.id)}">停止</button>` : ""}
            </div>
          </div>`).join("")}
        </div>` : ""}

        ${d.foreground.length ? `<section class="mac-group">
          <div class="mac-group-title">前台原工程（借用中）<span>不托管进程</span></div>
          <div class="mac-list">
            ${d.foreground.map(f => `<div class="mac-item">
              <div class="v1-row-main">
                <div class="v1-row-title">${esc(f.project)} · ${esc(f.title)}</div>
                <div class="v1-row-sub">${esc(f.statusText)}</div>
              </div>
              <button type="button" class="link-btn" data-toast="已打开关联任务">查看任务</button>
            </div>`).join("")}
          </div>
        </section>` : ""}

        ${d.queue.length ? `<section class="mac-group">
          <div class="mac-group-title">验收队列<span>共 ${d.queue.length} 项</span></div>
          <div class="mac-list">
            ${d.queue.map(q => `<div class="mac-item">
              <div class="v1-row-main">
                <div class="v1-row-title">${esc(q.title)} ${q.needsBackground ? '<span class="tag warn">待选择</span>' : ""}</div>
                <div class="v1-row-sub">${esc(q.project)} · ${q.source} · ${q.mode} · 已等 ${fmtDur(q.waitMs)}${q.switchHint ? " · " + q.switchHint : ""}</div>
              </div>
              <div class="row-flex" style="flex:none">
                ${q.needsBackground ? `<button type="button" class="btn primary sm" data-cmd="background" data-qid="${esc(q.id)}">本次改用后台</button>` : ""}
                <button type="button" class="btn plain sm" data-cmd="cancel" data-qid="${esc(q.id)}">取消</button>
              </div>
            </div>`).join("")}
          </div>
        </section>` : ""}

        ${!d.slots.length && !d.foreground.length && !d.queue.length ? `<div class="empty">
          <strong>暂无后台验收任务</strong>
          <span>收到后台验收申请后，这里会显示运行进度和资源占用。</span>
        </div>` : ""}
      `;
    } else if (state.tab === "storage") {
      const multi = d.storage.projects.length > 1;
      body = `
        <div class="row-between">
          <span class="dim" style="font-size:12px">数据盘可用 <strong style="color:var(--text)">${fmtBytes(d.storage.freeBytes)}</strong> · 沿用原位置 · ${fmtTime(d.storage.checkedAt)} 统计</span>
          <button type="button" class="btn ghost sm" data-cmd="scan">${ICONS.refresh}刷新占用</button>
        </div>

        ${d.storage.projects.map(p => {
          const open = !multi || state.expandedStorage.has(p.key);
          return `<div class="mac-list">
            <button type="button" class="mac-item-btn" data-toggle-proj="${esc(p.key)}" aria-expanded="${open}">
              <div class="row-flex">
                <span style="display:inline-flex;transform:rotate(${open ? 90 : 0}deg);transition:transform 140ms;color:var(--text-faint)">${ICONS.chevronRight}</span>
                <strong style="font-size:13px">${esc(p.name)}</strong>
                <span class="mono faint" style="font-size:11.5px">Unity ${p.version}</span>
              </div>
              <span class="mono dim" style="font-size:12px">合计 ${fmtBytes(p.totalBytes)}</span>
            </button>
            ${open ? p.entries.map(e => storageEntryRow(e, "mac")).join("") : ""}
          </div>`;
        }).join("")}

        <div class="mac-list">
          <div class="mac-item" style="background:color-mix(in srgb,var(--well) 50%,var(--surface));min-height:40px;padding-block:9px">
            <strong style="font-size:12.5px">程序与数据</strong>
            <span class="faint" style="font-size:11.5px">插件版本 ${d.storage.version}</span>
          </div>
          ${d.storage.sys.map(e => storageEntryRow(e, "mac")).join("")}
        </div>
      `;
    } else {
      const rows = filteredHistory();
      body = `
        ${filterBar()}
        <div class="mac-list">
          ${rows.length ? rows.map(r => `<button type="button" class="mac-item-btn" data-run-detail="${esc(r.id)}">
            <div class="v1-row-main">
              <div class="v1-row-title"><i class="dot ${r.status === "ok" ? "ok" : r.status === "bad" ? "bad" : ""}"></i><span>${esc(r.title)}</span></div>
              <div class="v1-row-sub">${esc(r.project)} · ${r.source} · ${r.exec} · ${fmtDate(r.at)}</div>
            </div>
            <span class="status-inline ${r.status === "bad" ? "bad" : ""}">${esc(r.statusText)}</span>
          </button>`).join("") : `<div class="empty"><strong>没有符合筛选条件的记录</strong></div>`}
        </div>
      `;
    }

    return `<div class="v4-page">
      <section class="v4-top-card">
        <div class="v4-top-engine">
          <div class="row-flex" style="gap:11px">
            <div class="v4-logo">${ICONS.box}</div>
            <div>
              <div class="row-flex" style="gap:8px">
                <strong style="font-size:14px">后台 Unity</strong>
                <span class="status-inline ${d.paused ? "warn" : ""}">
                  <i class="dot ${d.paused ? "warn" : d.slots.some(s => s.state === "busy") ? "busy" : d.slots.length ? "ok" : ""}"></i>
                  ${d.paused ? "已暂停" : d.slots.length > 1 ? `${d.slots.length} 个实例` : d.slots[0]?.stateText || "未启动"}
                </span>
              </div>
              <div class="faint" style="font-size:12px">
                ${d.slots.length ? `内存 ${fmtBytes(totalMem())} · 等待 ${d.queue.length} 项${d.foreground.length ? ` · 前台借用 ${d.foreground.length} 项` : ""}` : `暂无后台进程 · 后台等待 ${d.queue.length} 项`}
              </div>
            </div>
          </div>
          <div class="row-flex">
            <button type="button" class="btn ${d.paused ? "primary" : "ghost"} sm" data-cmd="${d.paused ? "resume" : "pause"}">
              ${d.paused ? ICONS.play : ICONS.pause}${d.paused ? "恢复接单" : "暂停接单"}
            </button>
          </div>
        </div>

        ${showModesExpanded ? `<div class="v4-top-modes">
          <div class="row-flex" style="gap:18px">
            <div class="row-flex"><span>团队工单</span>${modeSeg("team")}</div>
            <div class="row-flex"><span>个人任务</span>${modeSeg("personal")}</div>
          </div>
          <span class="faint" style="font-size:11.5px">仅对本机新申请生效${state.tab !== "overview" ? ` · <button type="button" class="link-btn" data-toggle-v4modes>收起</button>` : ""}</span>
        </div>` : `<div class="v4-top-modes" style="padding-block:7px">
          <span class="dim" style="font-size:11.5px">验收方式：团队 <strong style="color:var(--text)">${d.settings.team === "background" ? "后台" : "前台"}</strong> · 个人 <strong style="color:var(--text)">${d.settings.personal === "background" ? "后台" : "前台"}</strong></span>
          <button type="button" class="link-btn" data-toggle-v4modes>修改 ›</button>
        </div>`}
      </section>

      <nav class="v4-tabs" role="tablist">
        <button type="button" role="tab" aria-selected="${state.tab === "overview"}" data-tab="overview">运行概况</button>
        <button type="button" role="tab" aria-selected="${state.tab === "storage"}" data-tab="storage">工程与存储（${totalGB} GB）</button>
        <button type="button" role="tab" aria-selected="${state.tab === "history"}" data-tab="history">运行记录（${d.history.length}）</button>
      </nav>

      ${body}
    </div>`;
  }

  /* ==========================================================================
     V5 · 工具条优先 + 清爽表格式清单（顶部极简 2 行，85% 面积给干净清单）
     ========================================================================== */
  function renderV5() {
    const d = state.data;
    const totalGB = (totalStorageBytes() / GB).toFixed(1);

    let body = "";
    if (state.tab === "overview") {
      const hasAny = d.slots.length || d.foreground.length || d.queue.length;
      body = `
        ${d.alert ? `<div class="notice bad"><span>${esc(d.alert.text)}</span></div>` : ""}
        ${hasAny ? `<table class="clean-table">
          <thead><tr><th>项目 / 任务</th><th>通道与状态</th><th style="text-align:right">内存 / 等待</th><th style="text-align:right">操作</th></tr></thead>
          <tbody>
            ${d.slots.map(s => `<tr>
              <td>
                <div style="font-weight:500">${esc(s.project)}${s.current ? ` <span class="dim" style="font-weight:400">· ${esc(s.current.title)}</span>` : ""}</div>
                <div class="faint" style="font-size:11.5px">${s.platform} · Unity ${s.version} · PID ${s.pid}</div>
              </td>
              <td><span class="status-inline"><i class="dot ${s.state === "busy" ? "busy" : s.state === "warn" ? "warn" : "ok"}"></i>${esc(s.stateText)}</span></td>
              <td class="mono" style="text-align:right">${fmtBytes(s.memBytes)}</td>
              <td style="text-align:right;white-space:nowrap">
                <button type="button" class="link-btn" style="margin-right:10px" data-slot-detail="${esc(s.id)}">明细</button>
                <button type="button" class="btn ghost sm" data-cmd="release" data-slot="${esc(s.id)}">${s.current ? "本轮后退出" : "释放"}</button>
                ${s.current ? `<button type="button" class="btn danger sm" style="margin-left:4px" data-cmd="stop" data-slot="${esc(s.id)}">停止</button>` : ""}
              </td>
            </tr>`).join("")}

            ${d.foreground.map(f => `<tr>
              <td>
                <div style="font-weight:500">${esc(f.project)} <span class="dim" style="font-weight:400">· ${esc(f.title)}</span></div>
                <div class="faint" style="font-size:11.5px">前台原工程借用（不托管）</div>
              </td>
              <td><span class="status-inline ${f.state === "warn" ? "warn" : ""}"><i class="dot ${f.state === "warn" ? "warn" : "ok"}"></i>${esc(f.statusText)}</span></td>
              <td class="dim" style="text-align:right">—</td>
              <td style="text-align:right"><button type="button" class="link-btn" data-toast="已打开关联任务">查看任务</button></td>
            </tr>`).join("")}

            ${d.queue.map(q => `<tr>
              <td>
                <div style="font-weight:500">${esc(q.project)} <span class="dim" style="font-weight:400">· ${esc(q.title)}</span></div>
                <div class="faint" style="font-size:11.5px">${q.switchHint || q.note || `${q.source} · ${q.mode}`}</div>
              </td>
              <td><span class="status-inline ${q.needsBackground ? "warn" : ""}">${q.needsBackground ? "等待确认方式" : "排队中"}</span></td>
              <td class="mono dim" style="text-align:right">${fmtDur(q.waitMs)}</td>
              <td style="text-align:right;white-space:nowrap">
                ${q.needsBackground ? `<button type="button" class="btn primary sm" style="margin-right:4px" data-cmd="background" data-qid="${esc(q.id)}">改用后台</button>` : ""}
                <button type="button" class="btn plain sm" data-cmd="cancel" data-qid="${esc(q.id)}">取消</button>
              </td>
            </tr>`).join("")}
          </tbody>
        </table>` : `<div class="empty"><strong>暂无活动或排队的验收任务</strong><span>收到新申请后会直接列在这里。</span></div>`}
      `;
    } else if (state.tab === "storage") {
      const multi = d.storage.projects.length > 1;
      body = `
        <div class="row-between">
          <span class="dim" style="font-size:12px">数据盘可用 <strong style="color:var(--text)">${fmtBytes(d.storage.freeBytes)}</strong> · 验收工程合计 ${totalGB} GB · 沿用原位置</span>
          <button type="button" class="btn ghost sm" data-cmd="scan">${ICONS.refresh}刷新占用</button>
        </div>
        ${d.storage.projects.map(p => {
          const open = !multi || state.expandedStorage.has(p.key);
          return `<div style="border-top:1px solid var(--divider)">
            <button type="button" class="v1-row clickable" style="border-bottom:0" data-toggle-proj="${esc(p.key)}" aria-expanded="${open}">
              <div class="row-flex">
                <span style="display:inline-flex;transform:rotate(${open ? 90 : 0}deg);transition:transform 140ms;color:var(--text-faint)">${ICONS.chevronRight}</span>
                <strong>${esc(p.name)}</strong>
                <span class="mono faint" style="font-size:11.5px">Unity ${p.version}</span>
              </div>
              <span class="mono">${fmtBytes(p.totalBytes)}</span>
            </button>
            ${open ? `<table class="clean-table" style="margin-bottom:8px">
              <tbody>${p.entries.map(e => `<tr>
                <td style="width:128px;font-weight:500">${esc(e.label)}</td>
                <td>${fmtPath(e.path)}</td>
                <td class="mono dim" style="width:92px;text-align:right">${e.bytes != null ? fmtBytes(e.bytes) : "—"}</td>
                <td style="width:68px;text-align:right;white-space:nowrap">
                  <button type="button" class="icon-btn" data-toast="已复制${esc(e.label)}路径" aria-label="复制">${ICONS.copy}</button>
                  <button type="button" class="icon-btn" data-toast="已打开${esc(e.label)}目录" aria-label="打开">${ICONS.folder}</button>
                </td>
              </tr>`).join("")}</tbody>
            </table>` : ""}
          </div>`;
        }).join("")}
        <div style="border-top:1px solid var(--divider);padding-top:10px">
          <div class="faint" style="font-size:11.5px;margin-bottom:4px">程序与数据 · 插件版本 ${d.storage.version}</div>
          <table class="clean-table">
            <tbody>${d.storage.sys.map(e => `<tr>
              <td style="width:128px;font-weight:500">${esc(e.label)}</td>
              <td>${fmtPath(e.path)}</td>
              <td class="mono dim" style="width:92px;text-align:right">${e.bytes != null ? fmtBytes(e.bytes) : "—"}</td>
              <td style="width:68px;text-align:right;white-space:nowrap">
                <button type="button" class="icon-btn" data-toast="已复制${esc(e.label)}路径" aria-label="复制">${ICONS.copy}</button>
                <button type="button" class="icon-btn" data-toast="已打开${esc(e.label)}目录" aria-label="打开">${ICONS.folder}</button>
              </td>
            </tr>`).join("")}</tbody>
          </table>
        </div>
      `;
    } else {
      const rows = filteredHistory();
      body = `
        ${filterBar()}
        ${rows.length ? `<table class="clean-table">
          <thead><tr><th>任务</th><th>项目</th><th>方式</th><th style="text-align:right">耗时</th><th style="text-align:right">结果</th></tr></thead>
          <tbody>${rows.map(r => `<tr class="is-click" data-run-detail="${esc(r.id)}">
            <td><div style="font-weight:500">${esc(r.title)}</div><div class="faint" style="font-size:11px">${fmtDate(r.at)} · ${r.source}</div></td>
            <td class="dim">${esc(r.project)}</td>
            <td class="dim">${esc(r.exec)} · ${r.mode}</td>
            <td class="mono dim" style="text-align:right">${fmtDur(r.durationMs)}</td>
            <td style="text-align:right"><span class="status-inline ${r.status === "bad" ? "bad" : ""}">${esc(r.statusText)}</span></td>
          </tr>`).join("")}</tbody>
        </table>` : `<div class="empty"><strong>没有匹配的运行记录</strong></div>`}
      `;
    }

    return `<div class="v5-wrap">
      <div class="v5-toolbar">
        <div class="row-flex" style="gap:10px">
          <span class="status-inline">
            <i class="dot ${d.paused ? "warn" : d.slots.some(s => s.state === "busy") ? "busy" : d.slots.length ? "ok" : ""}"></i>
            <strong style="color:var(--text)">${d.paused ? "已暂停接单" : d.slots.length ? `${d.slots.length} 个后台实例` : "未启动"}</strong>
          </span>
          <span class="dim" style="font-size:12px">${d.slots.length ? `内存 ${fmtBytes(totalMem())}` : "0 内存"}${d.foreground.length ? ` · 前台 ${d.foreground.length}` : ""} · 排队 ${d.queue.length}</span>
        </div>
        <button type="button" class="btn ${d.paused ? "primary" : "ghost"} sm" data-cmd="${d.paused ? "resume" : "pause"}">
          ${d.paused ? ICONS.play : ICONS.pause}${d.paused ? "恢复接单" : "暂停接单"}
        </button>
      </div>
      <div class="v5-subbar">
        <nav class="v5-tabs" role="tablist">
          <button type="button" role="tab" aria-selected="${state.tab === "overview"}" data-tab="overview">活动与队列</button>
          <button type="button" role="tab" aria-selected="${state.tab === "storage"}" data-tab="storage">目录与存储 (${totalGB}G)</button>
          <button type="button" role="tab" aria-selected="${state.tab === "history"}" data-tab="history">运行记录 (${d.history.length})</button>
        </nav>
        <div class="row-flex" style="gap:12px;padding:5px 0">
          <span class="dim" style="font-size:11.5px;display:inline-flex;align-items:center;gap:6px">团队 ${modeSeg("team")}</span>
          <span class="dim" style="font-size:11.5px;display:inline-flex;align-items:center;gap:6px">个人 ${modeSeg("personal")}</span>
        </div>
      </div>
      <div class="v5-body">${body}</div>
    </div>`;
  }

  /* ---------- 渲染 Chrome & 主体 ---------- */
  function renderChrome() {
    document.documentElement.dataset.theme = state.theme;
    document.getElementById("proto-stage").dataset.width = state.width;

    document.getElementById("version-tabs").innerHTML = VERSIONS.map(v => `<button type="button" class="proto-ver-btn" role="tab"
      aria-selected="${state.version === v.id}" data-ver="${v.id}"><span class="v-num">${v.code}</span>${v.name}</button>`).join("");

    const sSel = document.getElementById("scenario-select");
    sSel.innerHTML = SCENARIOS.map(s => `<option value="${s.id}" ${state.scenario === s.id ? "selected" : ""}>${s.label}</option>`).join("");

    const wSel = document.getElementById("width-select");
    wSel.innerHTML = WIDTHS.map(w => `<option value="${w.id}" ${state.width === w.id ? "selected" : ""}>${w.label}</option>`).join("");

    document.getElementById("theme-toggle").innerHTML = state.theme === "dark" ? ICONS.sun : ICONS.moon;
    document.getElementById("amo-updated-text").textContent = fmtTime(state.data.sampledAt) + " 更新";

    const cur = VERSIONS.find(v => v.id === state.version);
    document.getElementById("version-caption").textContent = `${cur.code} ${cur.name} — ${cur.caption}`;

    const d = state.data;
    document.getElementById("sidebar-caption").textContent = d.slots.length
      ? `侧栏摘要：Unity · ${d.slots.length} 实例 · ${fmtBytes(totalMem())}${d.queue.length ? ` · 等 ${d.queue.length}` : ""}`
      : `侧栏摘要：Unity · ${d.paused ? "已暂停" : "未启动"}`;
  }

  function render() {
    renderChrome();
    const mount = document.getElementById("app-mount");
    mount.innerHTML = [null, renderV1, renderV2, renderV3, renderV4, renderV5][state.version]();
  }

  /* ---------- Toast 与 确认弹窗 ---------- */
  function toast(msg) {
    const host = document.getElementById("toast-host");
    const el = document.createElement("div");
    el.className = "toast";
    el.textContent = msg;
    host.appendChild(el);
    setTimeout(() => { el.style.opacity = "0"; el.style.transition = "opacity 200ms"; }, 2000);
    setTimeout(() => el.remove(), 2300);
  }

  let onConfirmFn = null;
  const cDlg = document.getElementById("confirm-dialog");
  function askConfirm({ title, desc, action, danger, onOk }) {
    document.getElementById("confirm-title").textContent = title;
    document.getElementById("confirm-desc").textContent = desc;
    const okBtn = document.getElementById("confirm-ok");
    okBtn.textContent = action;
    okBtn.className = "btn " + (danger ? "danger-solid" : "primary");
    onConfirmFn = onOk;
    cDlg.showModal();
  }
  document.getElementById("confirm-cancel").onclick = () => cDlg.close();
  document.getElementById("confirm-ok").onclick = () => { const fn = onConfirmFn; onConfirmFn = null; cDlg.close(); if (fn) fn(); };
  document.getElementById("detail-close").onclick = () => document.getElementById("detail-dialog").close();

  /* ---------- 命令与交互 ---------- */
  function runCmd(cmd, slotId, qid) {
    const d = state.data;
    if (cmd === "pause") {
      d.paused = true;
      toast("已暂停后台接单");
      render();
    } else if (cmd === "resume") {
      d.paused = false;
      d.alert = null;
      toast("已恢复后台接单");
      render();
    } else if (cmd === "release") {
      const slot = d.slots.find(s => s.id === slotId);
      if (!slot) return;
      askConfirm({
        title: `退出「${slot.project}」后台实例？`,
        desc: slot.current ? "将等待本轮测试完成后退出并释放内存，原工程不受影响。" : "将释放该空闲后台实例占用的内存，原工程不受影响。",
        action: slot.current ? "本轮后退出" : "释放内存",
        danger: false,
        onOk() {
          if (!slot.current) {
            d.slots = d.slots.filter(s => s.id !== slotId);
            toast(`已释放 ${slot.project} 后台实例`);
          } else {
            slot.resident = false;
            slot.stateText = "本轮后退出";
            toast(`已预约 ${slot.project} 本轮结束后退出`);
          }
          render();
        },
      });
    } else if (cmd === "stop") {
      const slot = d.slots.find(s => s.id === slotId);
      if (!slot) return;
      askConfirm({
        title: `停止「${slot.project}」本轮验收？`,
        desc: `将取消「${slot.current?.title}」并暂停接单，其他排队项与原工程不受影响。`,
        action: "停止本轮",
        danger: true,
        onOk() {
          if (slot.current) {
            d.history.unshift({ ...slot.current, status: "dim", statusText: "已取消", durationMs: slot.current.elapsedMs, at: Date.now() });
            slot.current = null;
          }
          slot.state = "warn";
          slot.stateText = "已暂停";
          d.paused = true;
          toast("已停止本轮验收并暂停接单");
          render();
        },
      });
    } else if (cmd === "background") {
      const q = d.queue.find(x => x.id === qid);
      if (q) { q.needsBackground = false; q.note = "已改用后台排队，默认设置不变。"; toast("本次已改用后台验收"); render(); }
    } else if (cmd === "cancel") {
      const q = d.queue.find(x => x.id === qid);
      askConfirm({
        title: "取消这次排队申请？",
        desc: `仅取消「${q?.title}」，不影响其他验收。`,
        action: "取消申请",
        danger: true,
        onOk() { d.queue = d.queue.filter(x => x.id !== qid); toast("已取消排队"); render(); },
      });
    } else if (cmd === "scan") {
      d.storage.checkedAt = Date.now();
      toast("目录占用已刷新");
      render();
    }
  }

  document.addEventListener("click", e => {
    const el = e.target.closest("button, tr[data-run-detail]");
    if (!el) return;
    if (el.dataset.ver) { state.version = Number(el.dataset.ver); render(); return; }
    if (el.id === "theme-toggle") { state.theme = state.theme === "dark" ? "light" : "dark"; render(); return; }
    if (el.id === "amo-refresh-btn") { state.data.sampledAt = Date.now(); toast("状态已刷新"); render(); return; }
    if (el.id === "back-plugins-btn") { toast("返回「设置 → 插件管理」"); return; }
    if (el.id === "amo-close-btn") { toast("预览模式保持窗口开启"); return; }
    if (el.dataset.tab) { state.tab = el.dataset.tab; state.v2StorageKey = null; render(); return; }
    if (el.dataset.modeSrc) {
      const s = el.dataset.modeSrc, v = el.dataset.modeVal;
      if (state.data.settings[s] !== v) { state.data.settings[s] = v; toast(`${s === "team" ? "团队工单" : "个人任务"}默认已改为${v === "background" ? "后台" : "前台"}`); render(); }
      return;
    }
    if (el.dataset.cmd) { runCmd(el.dataset.cmd, el.dataset.slot, el.dataset.qid); return; }
    if (el.dataset.slotDetail) { openSlotDetail(el.dataset.slotDetail); return; }
    if (el.dataset.runDetail) { openRunDetail(el.dataset.runDetail); return; }
    if (el.dataset.toggleProj) {
      const k = el.dataset.toggleProj;
      if (state.expandedStorage.has(k)) state.expandedStorage.delete(k); else state.expandedStorage.add(k);
      render();
      return;
    }
    if (el.dataset.v2Drill !== undefined) { state.v2StorageKey = el.dataset.v2Drill || null; render(); return; }
    if (el.dataset.v3) { state.v3Focus = el.dataset.v3; render(); return; }
    if (el.dataset.toggleV4modes !== undefined) { state.v4ShowModes = !state.v4ShowModes; render(); return; }
    if (el.dataset.toast) { toast(el.dataset.toast); return; }
  });

  document.addEventListener("change", e => {
    if (e.target.id === "scenario-select") {
      state.scenario = e.target.value;
      state.data = makeScenario(state.scenario);
      state.v2StorageKey = null;
      state.v3Focus = state.data.slots[0]?.id || "queue";
      state.fProject = "";
      render();
    } else if (e.target.id === "width-select") {
      state.width = e.target.value;
      render();
    } else if (e.target.id === "filter-project") {
      state.fProject = e.target.value;
      render();
    } else if (e.target.id === "filter-status") {
      state.fStatus = e.target.value;
      render();
    }
  });

  document.addEventListener("input", e => {
    if (e.target.id === "history-search") {
      const pos = e.target.selectionStart;
      state.query = e.target.value;
      render();
      const next = document.getElementById("history-search");
      if (next) { next.focus(); next.setSelectionRange(pos, pos); }
    }
  });

  document.addEventListener("keydown", e => {
    if (e.target.closest("input, select, textarea")) return;
    if (e.key >= "1" && e.key <= "5") { state.version = Number(e.key); render(); }
    else if (e.key === "t" || e.key === "T") { state.theme = state.theme === "dark" ? "light" : "dark"; render(); }
  });

  render();
})();
