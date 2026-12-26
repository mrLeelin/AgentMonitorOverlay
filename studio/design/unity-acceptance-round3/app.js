/* ==========================================================================
   AMO Studio · Unity 验收 全新 3 版设计方案（第 3 轮）
   A 四宫格总控（原生 AMO 插件/工作树同源）
   B 按项目聚合（以 Unity 项目为单元，进程/队列/存储/历史各归其主）
   C 舞台卡 + 三联抽屉（一屏零滚屏压迫感，首屏只留核心动作）
   ========================================================================== */

(function () {
  "use strict";

  const GB = 1024 ** 3;
  const MB = 1024 ** 2;
  const KB = 1024;
  const NOW = new Date("2026-12-26T18:55:49+08:00").getTime();

  const ICONS = {
    box: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg>',
    pulse: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>',
    layers: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/></svg>',
    drive: '<svg viewBox="0 0 24 24" aria-hidden="true"><line x1="22" x2="2" y1="12" y2="12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/><line x1="6" x2="6.01" y1="16" y2="16"/><line x1="10" x2="10.01" y1="16" y2="16"/></svg>',
    history: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/></svg>',
    users: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    user: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>',
    pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/></svg>',
    play: '<svg viewBox="0 0 24 24" aria-hidden="true"><polygon points="6 3 20 12 6 21 6 3"/></svg>',
    refresh: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>',
    copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>',
    folder: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/></svg>',
    right: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>',
    sun: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>',
    moon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>',
    sliders: '<svg viewBox="0 0 24 24" aria-hidden="true"><line x1="21" x2="14" y1="4" y2="4"/><line x1="10" x2="3" y1="4" y2="4"/><line x1="21" x2="12" y1="12" y2="12"/><line x1="8" x2="3" y1="12" y2="12"/><line x1="21" x2="16" y1="20" y2="20"/><line x1="12" x2="3" y1="20" y2="20"/><line x1="14" x2="14" y1="2" y2="6"/><line x1="8" x2="8" y1="10" y2="14"/><line x1="16" x2="16" y1="18" y2="22"/></svg>',
  };

  const VERSIONS = [
    { id: "A", name: "四宫格总控", note: "方案 A · 对齐 AMO 工作树管理与插件管理的原生 2×2 卡片语言，点哪张卡下方专注看哪一项" },
    { id: "B", name: "按项目聚合", note: "方案 B · 打破「概况/存储/记录」割裂，每个 Unity 项目一张独立完整卡片，进程、目录、记录各归其主" },
    { id: "C", name: "舞台卡 + 抽屉", note: "方案 C · 顶部运行舞台 + 三联抽屉入口，存储/记录/曲线按需滑出，多进程场景下首屏也不丢焦" },
  ];

  const SCENARIOS = [
    { id: "multi", label: "场景：多项目 + 多进程（3 工程）" },
    { id: "busy", label: "场景：单项目运行中 + 排队" },
    { id: "off", label: "场景：未启动（原图同款）" },
    { id: "alert", label: "场景：内存预警 + 已暂停" },
  ];

  function makeSeries(baseGB, delta) {
    return Array.from({ length: 24 }, (_, i) => (i === 10 || i === 11) ? null : Number((baseGB + Math.sin(i * 0.5) * 0.32 + (i > 14 ? delta : 0)).toFixed(2)));
  }

  function makeData(scenario) {
    const sys = [
      { label: "验收插件", bytes: 2.8 * KB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\packages\\host\\dist\\plugins\\packages\\unity.js" },
      { label: "后台运行器", bytes: 11.8 * KB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\packages\\host\\dist\\features\\unity\\shared-process.js" },
      { label: "插件数据", bytes: null, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity" },
      { label: "公共框架", bytes: 10.7 * KB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\test-framework" },
    ];

    const projJelly = {
      key: "jelly", name: "JellybeanUnity", version: "6000.3.6f1", platform: "Windows", totalBytes: 22.2 * GB,
      dirs: [
        { label: "Unity Editor", bytes: 275.9 * KB, path: "E:\\UnityEngine\\Engine\\Installs_location\\6000.3.6f1\\Editor\\Unity.exe" },
        { label: "验收工作树", bytes: null, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\99c3d5866e3cc4b3c5d43cd4\\worktree" },
        { label: "Unity 工程", bytes: 4.7 * GB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\99c3d5866e3cc4b3c5d43cd4\\worktree\\JellybeanUnity" },
        { label: "Library 缓存", bytes: 6.4 * GB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\99c3d5866e3cc4b3c5d43cd4\\worktree\\JellybeanUnity\\Library" },
        { label: "验收证据", bytes: 8.9 * GB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\99c3d5866e3cc4b3c5d43cd4\\evidence" },
        { label: "程序集镜像", bytes: 1.6 * GB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\99c3d5866e3cc4b3c5d43cd4\\assemblies-stable" },
        { label: "中断缓存备份", bytes: 0.6 * GB, partial: true, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\99c3d5866e3cc4b3c5d43cd4\\interrupted-library" },
      ],
    };

    const projGun = {
      key: "gun", name: "GunBeanUnity", version: "6000.3.2f1", platform: "Android", totalBytes: 14.8 * GB,
      dirs: [
        { label: "Unity Editor", bytes: 274.2 * KB, path: "E:\\UnityEngine\\Engine\\Installs_location\\6000.3.2f1\\Editor\\Unity.exe" },
        { label: "验收工作树", bytes: null, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\44a8e190b7c12d0f8e1a2b3c\\worktree" },
        { label: "Unity 工程", bytes: 3.2 * GB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\44a8e190b7c12d0f8e1a2b3c\\worktree\\GunBeanUnity" },
        { label: "Library 缓存", bytes: 5.1 * GB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\44a8e190b7c12d0f8e1a2b3c\\worktree\\GunBeanUnity\\Library" },
        { label: "验收证据", bytes: 5.2 * GB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\44a8e190b7c12d0f8e1a2b3c\\evidence" },
        { label: "程序集镜像", bytes: 1.3 * GB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\44a8e190b7c12d0f8e1a2b3c\\assemblies-stable" },
      ],
    };

    const projLobby = {
      key: "lobby", name: "LobbyProto", version: "6000.2.8f1", platform: "Windows", totalBytes: 9.1 * GB,
      dirs: [
        { label: "Unity Editor", bytes: 271.5 * KB, path: "E:\\UnityEngine\\Engine\\Installs_location\\6000.2.8f1\\Editor\\Unity.exe" },
        { label: "验收工作树", bytes: null, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\c10f7d3a92e51b8460aa91e2\\worktree" },
        { label: "Unity 工程", bytes: 2.4 * GB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\c10f7d3a92e51b8460aa91e2\\worktree\\LobbyProto" },
        { label: "Library 缓存", bytes: 3.6 * GB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\c10f7d3a92e51b8460aa91e2\\worktree\\LobbyProto\\Library" },
        { label: "验收证据", bytes: 3.1 * GB, path: "E:\\Project\\Tools\\AmoStudio\\studio\\.data\\plane-unity\\c10f7d3a92e51b8460aa91e2\\evidence" },
      ],
    };

    const baseHistory = [
      { id: "run-084", project: "JellybeanUnity", title: "TALUO-35 · 商店未出现时设置红点排查", source: "团队", exec: "后台常驻", mode: "画面验收", commit: "8f4c92a1e", tone: "green", status: "已完成", dur: "41 秒", at: "18:33", peak: "4.3 GB", method: "Shop.RedDotTests.VerifyShopHiddenAndReopen", timings: "冻结 1s · 预检 3s · 同步 3s · 导入 7s · 测试 21s · 编码 3s" },
      { id: "run-083", project: "JellybeanUnity", title: "倒计时字体与截断样式自检", source: "个人", exec: "后台按次 · 快照", mode: "PlayMode", commit: "a4d81c209", tone: "green", status: "已完成", dur: "28 秒", at: "18:09", peak: "3.6 GB", method: "HUD.TimerFontTests.CheckShortAndLongLabel", note: "仅供当前个人任务检查，不能用于正式交付。" },
      { id: "run-081", project: "JellybeanUnity", title: "TALUO-32 · 装备合成批量分解引用清理", source: "团队", exec: "后台常驻", mode: "画面验收", commit: "7b19e3c04", tone: "red", status: "失败", dur: "1 分 5 秒", at: "17:27", peak: "4.8 GB", method: "Bag.CraftBatchTests.VerifyCleanupAfterMelt", note: "候选版本问题：CHECK #3 断言失败，分解后残留 1 条未释放对象引用。" },
      { id: "run-079", project: "JellybeanUnity", title: "背包筛选器 Prefab 静态绑定检查", source: "个人", exec: "前台", mode: "EditMode", commit: "5e02b91fa", tone: "", status: "已交还原工程", dur: "12 秒", at: "16:41", method: "Bag.FilterPrefabBindingTests.VerifyIcons" },
      { id: "run-076", project: "JellybeanUnity", title: "TALUO-31 · 重新登录后建造界面恢复", source: "团队", exec: "后台 · 复用证据", mode: "画面验收", commit: "9c11d4e82", tone: "green", status: "已完成", dur: "2 秒", at: "15:45", note: "复用运行 run-074，未启动 Unity。" },
      { id: "run-071", project: "JellybeanUnity", title: "TALUO-29 · 战斗结算数值溢出仅编译", source: "团队", exec: "后台按次", mode: "编译", commit: "1f88c2a53", tone: "", status: "已取消", dur: "—", at: "13:47", note: "用户取消排队申请。" },
    ];

    const extraHistory = [
      { id: "run-082", project: "GunBeanUnity", title: "GB-18 · 水面滚动波浪贴图与怪物图层核验", source: "团队", exec: "后台常驻", mode: "画面验收", commit: "6a30f218c", tone: "green", status: "已完成", dur: "29 秒", at: "17:55", peak: "3.0 GB", method: "Water.WaveLayerOrderTests.VerifyMobAboveWater" },
      { id: "run-078", project: "LobbyProto", title: "LP-09 · 大厅房间列表虚拟滚动复用测试", source: "个人", exec: "前台", mode: "EditMode", commit: "b204e91a5", tone: "", status: "已交还原工程", dur: "11 秒", at: "16:21", method: "Lobby.RoomPoolTests.VerifyRecycleBind" },
      { id: "run-075", project: "GunBeanUnity", title: "GB-14 · Android 构建宏下武器弹道边界", source: "团队", exec: "后台按次", mode: "PlayMode", commit: "9088ca12f", tone: "red", status: "失败", dur: "56 秒", at: "15:19", peak: "3.1 GB", note: "Android 平台分支缺少弹道池上限校验。" },
    ];

    const projects = scenario === "multi" ? [projJelly, projGun, projLobby] : [projJelly];
    const history = scenario === "multi" ? [baseHistory[0], baseHistory[1], extraHistory[0], baseHistory[2], baseHistory[3], extraHistory[1], baseHistory[4], extraHistory[2], baseHistory[5]] : baseHistory;

    const d = {
      paused: false,
      settings: { team: "background", personal: scenario === "off" ? "background" : "foreground" },
      freeBytes: 88.1 * GB,
      version: "1.0.0",
      checkedAt: "18:55:49",
      alert: null,
      sys,
      projects,
      history,
      slots: [],
      foreground: [],
      queue: [],
    };

    if (scenario === "off") return d;

    if (scenario === "alert") {
      d.paused = true;
      d.alert = "系统可用物理内存仅剩 1.4 GB（接近 1.0 GB 中止红线），已暂停常驻保活并停止接新单。";
      d.slots = [{
        id: "slot-1", project: "JellybeanUnity", platform: "Windows", version: "6000.3.6f1",
        state: "paused", stateText: "已暂停", tone: "amber", pid: 14820, runnerPid: 9412,
        mem: 5.74 * GB, peak: 6.18 * GB, cpu: 54.2, gpu: 28.4, availMem: 1.38 * GB, availCommit: 780 * MB,
        uptime: "1 小时 8 分", task: null, sub: "采样已过期 · 请核对后台进程或先释放内存",
        series: makeSeries(4.9, 0.7),
        procs: [
          { role: "Editor", name: "Unity.exe", pid: 14820, mem: 4.86 * GB, cpu: 41.0 },
          { role: "导入", name: "UnityAssetImportWorker0.exe", pid: 19012, mem: 580 * MB, cpu: 9.4 },
          { role: "编译", name: "VBCSCompiler.exe", pid: 18304, mem: 310 * MB, cpu: 3.8 },
        ],
      }];
      d.queue = [{ id: "q-42", project: "JellybeanUnity", title: "TALUO-42 · 好友列表滚动复用绑定检查", source: "团队", mode: "画面验收", wait: "2 分 25 秒", note: "恢复接单且可用内存回到 4.0 GB 以上后自动继续。" }];
      return d;
    }

    d.slots = [{
      id: "slot-1", project: "JellybeanUnity", platform: "Windows", version: "6000.3.6f1",
      state: "busy", stateText: "PlayMode 测试中", tone: "cyan", pid: 14820, runnerPid: 9412,
      mem: 3.82 * GB, peak: 4.46 * GB, cpu: 34.6, gpu: 18.2, availMem: scenario === "multi" ? 9.2 * GB : 11.4 * GB, availCommit: scenario === "multi" ? 6.4 * GB : 8.6 * GB,
      uptime: "36 分钟", task: "TALUO-39 · 赛季商店刷新与弹窗重建画面验收", sub: "已运行 48 秒 · 常驻模式 · Windows",
      series: makeSeries(2.8, 0.85),
      procs: [
        { role: "Editor", name: "Unity.exe", pid: 14820, mem: 3.12 * GB, cpu: 21.4 },
        { role: "编译", name: "VBCSCompiler.exe", pid: 18304, mem: 412 * MB, cpu: 7.8 },
        { role: "导入", name: "UnityAssetImportWorker0.exe", pid: 19012, mem: 238 * MB, cpu: 4.2 },
        { role: "编码", name: "ffmpeg-gif.exe", pid: 19440, mem: 64 * MB, cpu: 1.2 },
      ],
    }];

    d.queue = [
      { id: "q-41", project: "JellybeanUnity", title: "TALUO-41 · 背包道具排序与分页复用回归", source: "团队", mode: "PlayMode", wait: "38 秒", note: "同工程，将直接复用常驻实例免冷启动。" },
      { id: "q-21", project: "JellybeanUnity", title: "个人快照 · 限时礼包价格字体换行自检", source: "个人", mode: "画面验收", wait: "1 分 36 秒", needsBackground: true, note: "前台原工程正在播放且本次需要画面证据；本次改用后台不影响默认设置。" },
    ];

    if (scenario === "multi") {
      d.slots.push({
        id: "slot-2", project: "GunBeanUnity", platform: "Android", version: "6000.3.2f1",
        state: "idle", stateText: "常驻空闲", tone: "green", pid: 22610, runnerPid: 9488,
        mem: 2.14 * GB, peak: 3.45 * GB, cpu: 1.4, gpu: 0.4, availMem: 9.2 * GB, availCommit: 6.4 * GB,
        uptime: "28 分钟", task: null, sub: "已完成 4 轮 · 已空闲 3 分 12 秒 · Android",
        series: makeSeries(2.15, -0.05),
        procs: [
          { role: "Editor", name: "Unity.exe", pid: 22610, mem: 1.98 * GB, cpu: 1.1 },
          { role: "编译", name: "VBCSCompiler.exe", pid: 22904, mem: 164 * MB, cpu: 0.3 },
        ],
      });
      d.foreground = [
        { id: "fg-1", project: "JellybeanUnity", title: "背包筛选器 EditMode 快速核验", state: "原工程运行中 · 14 秒", tone: "green", path: "E:\\Project\\JellybeanUnity" },
        { id: "fg-2", project: "LobbyProto", title: "匹配大厅 Prefab 静态绑定检查", state: "等待退出播放 · 1 分 14 秒", tone: "amber", path: "E:\\Project\\LobbyProto" },
      ];
      d.queue.push({
        id: "q-45", project: "LobbyProto", title: "LP-45 · 匹配倒计时断线重连画面验收", source: "团队", mode: "画面验收", wait: "21 秒",
        note: "跨工程切换：将先释放空闲常驻的 GunBeanUnity，再冷启动 LobbyProto (6000.2.8f1)。",
      });
    }
    return d;
  }

  const qs = new URLSearchParams(location.search);
  const state = {
    ver: ["A", "B", "C"].includes((qs.get("v") || "").toUpperCase()) ? qs.get("v").toUpperCase() : "A",
    scenario: SCENARIOS.some(s => s.id === qs.get("s")) ? qs.get("s") : "multi",
    theme: qs.get("theme") === "light" ? "light" : "dark",
    aPanel: qs.get("panel") || "instances", // instances | queue | storage | history
    aStorageKey: "jelly",
    bExpanded: {}, // { [projKey]: "dirs" | "history" | null }
    bShowSys: false,
    bShowModes: false,
    query: "",
    fProj: "",
    drawer: null, // null | { kind: "metrics", slotId? } | { kind: "storage", projKey? } | { kind: "history", proj? } | { kind: "run", runId }
    data: null,
  };
  state.data = makeData(state.scenario);

  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  function fmtBytes(v) {
    if (v == null || !Number.isFinite(v)) return "—";
    const u = ["B", "KB", "MB", "GB", "TB"];
    let i = 0, n = v;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return (i === 0 ? Math.round(n) : n.toFixed(1)) + " " + u[i];
  }
  function fmtPath(p) {
    const parts = p.split("\\");
    if (parts.length <= 3) return `<code class="path"><span class="p1">${esc(p)}</span></code>`;
    return `<code class="path" title="${esc(p)}"><span class="p0">${esc(parts.slice(0, -2).join("\\"))}\\</span><span class="p1">${esc(parts.slice(-2).join("\\"))}</span></code>`;
  }
  const totalMem = () => state.data.slots.reduce((s, x) => s + x.mem, 0);
  const totalStorage = () => state.data.projects.reduce((s, p) => s + p.totalBytes, 0);

  function segMode(src) {
    const cur = state.data.settings[src];
    return `<div class="seg" role="group" aria-label="${src === "team" ? "团队工单" : "个人任务"}验收方式">
      <button type="button" aria-pressed="${cur === "background"}" data-mode-src="${src}" data-mode-val="background">后台验收</button>
      <button type="button" aria-pressed="${cur === "foreground"}" data-mode-src="${src}" data-mode-val="foreground">前台验收</button>
    </div>`;
  }

  function dirRow(item) {
    const size = item.bytes != null ? `${item.partial ? "至少 " : ""}${fmtBytes(item.bytes)}` : "";
    return `<div class="card-row" style="padding:11px 16px">
      <div class="card-row-text" style="flex:1">
        <strong style="font-size:12.5px">${esc(item.label)}${size ? `<span class="mono faint" style="font-weight:400;font-size:11.5px">${size}</span>` : ""}</strong>
        ${fmtPath(item.path)}
      </div>
      <div class="row" style="gap:3px;flex:none">
        <button type="button" class="icon-btn" title="复制路径" aria-label="复制路径" data-toast="已复制${esc(item.label)}路径">${ICONS.copy}</button>
        <button type="button" class="icon-btn" title="打开目录" aria-label="打开目录" data-toast="已打开${esc(item.label)}目录">${ICONS.folder}</button>
      </div>
    </div>`;
  }

  /* ==========================================================================
     方案 A · 四宫格总控（原生 AMO 设置页 2×2 KPI 卡片 + 聚焦实体网格）
     ========================================================================== */
  function renderA() {
    const d = state.data;
    const totalGB = (totalStorage() / GB).toFixed(1);
    const pendingConfirm = d.queue.filter(q => q.needsBackground).length;
    const activeCount = d.slots.length + d.foreground.length;

    const kpis = `<div class="kpi-grid" role="tablist" aria-label="Unity 验收总览">
      <button type="button" class="kpi-card" role="tab" aria-pressed="${state.aPanel === "instances"}" data-a-panel="instances">
        <span class="icon-badge ${state.aPanel === "instances" ? "cyan-solid" : "cyan"}">${ICONS.pulse}</span>
        <div class="kpi-body">
          <div class="kpi-num-row"><strong class="kpi-num">${activeCount}</strong><span class="kpi-unit">个活动实例</span></div>
          <span class="kpi-sub">${d.slots.length ? `后台 ${fmtBytes(totalMem())}${d.foreground.length ? ` · 前台借用 ${d.foreground.length}` : ""}` : "暂无运行中的进程"}</span>
        </div>
      </button>

      <button type="button" class="kpi-card" role="tab" aria-pressed="${state.aPanel === "queue"}" data-a-panel="queue">
        <span class="icon-badge ${state.aPanel === "queue" ? "cyan-solid" : "amber"}">${ICONS.layers}</span>
        <div class="kpi-body">
          <div class="kpi-num-row"><strong class="kpi-num">${d.queue.length}</strong><span class="kpi-unit">项排队</span></div>
          <span class="kpi-sub">${pendingConfirm ? `${pendingConfirm} 项待确认是否改用后台` : d.queue.length ? "按序等待后台释放" : "当前队列为空"}</span>
        </div>
      </button>

      <button type="button" class="kpi-card" role="tab" aria-pressed="${state.aPanel === "storage"}" data-a-panel="storage">
        <span class="icon-badge ${state.aPanel === "storage" ? "cyan-solid" : "purple"}">${ICONS.drive}</span>
        <div class="kpi-body">
          <div class="kpi-num-row"><strong class="kpi-num">${totalGB}</strong><span class="kpi-unit">GB · ${d.projects.length} 工程</span></div>
          <span class="kpi-sub">数据盘可用 ${fmtBytes(d.freeBytes)} · 沿用原位置</span>
        </div>
      </button>

      <button type="button" class="kpi-card" role="tab" aria-pressed="${state.aPanel === "history"}" data-a-panel="history">
        <span class="icon-badge ${state.aPanel === "history" ? "cyan-solid" : "green"}">${ICONS.history}</span>
        <div class="kpi-body">
          <div class="kpi-num-row"><strong class="kpi-num">${d.history.length}</strong><span class="kpi-unit">条记录</span></div>
          <span class="kpi-sub">已完成 ${d.history.filter(r => r.tone === "green").length} · 失败 ${d.history.filter(r => r.tone === "red").length}</span>
        </div>
      </button>
    </div>`;

    let panel = "";
    if (state.aPanel === "instances") {
      panel = `
        ${d.slots.length ? `<div>
          <div class="sec-head"><h3>受管后台进程</h3><span>由插件独立托管，不影响你的原工程</span></div>
          <div class="two-col-cards">
            ${d.slots.map(s => `<article class="entity-card">
              <div class="between" style="align-items:flex-start">
                <div class="row" style="gap:11px">
                  <span class="icon-badge sm ${s.tone === "cyan" ? "cyan" : s.tone === "green" ? "green" : "amber"}">${ICONS.box}</span>
                  <div>
                    <strong style="font-size:14px">${esc(s.project)}</strong>
                    <div class="faint" style="font-size:11.5px">Unity ${s.version} · ${s.platform}</div>
                  </div>
                </div>
                <span class="pill ${s.tone}">${esc(s.stateText)}</span>
              </div>
              <p class="dim" style="font-size:12px">${esc(s.task || s.sub)}</p>
              <div class="entity-foot">
                <button type="button" class="amo-btn plain sm" data-drawer="metrics" data-slot="${esc(s.id)}">${fmtBytes(s.mem)} · 曲线与进程 ›</button>
                <div class="row" style="gap:6px">
                  <button type="button" class="amo-btn ghost sm" data-cmd="release" data-slot="${esc(s.id)}">${s.task ? "本轮后退出" : "释放"}</button>
                  ${s.task ? `<button type="button" class="amo-btn danger sm" data-cmd="stop" data-slot="${esc(s.id)}">停止</button>` : ""}
                </div>
              </div>
            </article>`).join("")}
          </div>
        </div>` : `<div class="empty-card"><strong>暂无后台验收进程</strong><span>收到后台验收请求时自动按需启动，空闲不占内存。</span></div>`}

        ${d.foreground.length ? `<div>
          <div class="sec-head"><h3>前台原工程借用</h3><span>仅借用已打开的原工程，不提供停止或释放</span></div>
          <div class="card-group">
            ${d.foreground.map(f => `<div class="card-row">
              <div class="card-row-lead">
                <span class="icon-badge sm ${f.tone}">${ICONS.layers}</span>
                <div class="card-row-text">
                  <strong>${esc(f.project)} <span class="pill ${f.tone}">${esc(f.state)}</span></strong>
                  <span>${esc(f.title)} · ${esc(f.path)}</span>
                </div>
              </div>
              <button type="button" class="amo-btn ghost sm" data-toast="已打开关联任务">查看任务</button>
            </div>`).join("")}
          </div>
        </div>` : ""}

        <div>
          <div class="sec-head"><h3>默认验收方式</h3><span>仅对本机新申请生效</span></div>
          <div class="card-group">
            <div class="card-row">
              <div class="card-row-lead">
                <span class="icon-badge sm cyan">${ICONS.users}</span>
                <div class="card-row-text"><strong>团队工单</strong><span>后台在独立验收工程执行，不打断原工程编辑</span></div>
              </div>
              ${segMode("team")}
            </div>
            <div class="card-row">
              <div class="card-row-lead">
                <span class="icon-badge sm purple">${ICONS.user}</span>
                <div class="card-row-text"><strong>个人任务</strong><span>前台借用已打开原工程，播放或编译时自动让行</span></div>
              </div>
              ${segMode("personal")}
            </div>
          </div>
        </div>
      `;
    } else if (state.aPanel === "queue") {
      panel = d.queue.length ? `
        <div class="card-group">
          ${d.queue.map(q => `<div class="card-row">
            <div class="card-row-lead">
              <span class="icon-badge sm ${q.needsBackground ? "amber" : "neutral"}">${ICONS.layers}</span>
              <div class="card-row-text">
                <strong>${esc(q.title)} <span class="pill ${q.needsBackground ? "amber" : ""}">${esc(q.project)}</span></strong>
                <span>${esc(q.note)} · 已等待 ${esc(q.wait)}</span>
              </div>
            </div>
            <div class="row" style="flex:none">
              ${q.needsBackground ? `<button type="button" class="amo-btn primary sm" data-cmd="bg" data-qid="${esc(q.id)}">本次改用后台</button>` : ""}
              <button type="button" class="amo-btn ghost sm" data-cmd="cancel" data-qid="${esc(q.id)}">取消</button>
            </div>
          </div>`).join("")}
        </div>
      ` : `<div class="empty-card"><strong>等待队列为空</strong><span>目前没有排队中的验收申请。</span></div>`;
    } else if (state.aPanel === "storage") {
      const sel = d.projects.find(p => p.key === state.aStorageKey) || d.projects[0];
      panel = `
        ${d.projects.length > 1 ? `<div class="two-col-cards" style="grid-template-columns:repeat(${Math.min(3, d.projects.length)},minmax(0,1fr))">
          ${d.projects.map(p => `<button type="button" class="kpi-card" style="padding:13px 15px" aria-pressed="${sel.key === p.key}" data-a-proj="${esc(p.key)}">
            <div class="kpi-body">
              <strong style="font-size:13.5px">${esc(p.name)}</strong>
              <span class="kpi-sub">Unity ${p.version} · <b style="color:var(--text)">${fmtBytes(p.totalBytes)}</b></span>
            </div>
          </button>`).join("")}
        </div>` : ""}
        <div>
          <div class="sec-head"><h3>${esc(sel.name)} 本机目录</h3><span>合计 ${fmtBytes(sel.totalBytes)} · 不含 Unity Editor 安装</span></div>
          <div class="card-group">${sel.dirs.map(dirRow).join("")}</div>
        </div>
        <div>
          <div class="sec-head"><h3>程序与数据（全局共用）</h3><span>插件版本 ${d.version}</span></div>
          <div class="card-group">${d.sys.map(dirRow).join("")}</div>
        </div>
      `;
    } else {
      const rows = filterRuns();
      panel = `
        ${historySearchBar()}
        <div class="card-group">
          ${rows.length ? rows.map(r => `<div class="card-row" style="cursor:pointer" data-drawer="run" data-run="${esc(r.id)}">
            <div class="card-row-lead">
              <span class="icon-badge sm ${r.tone || "neutral"}">${ICONS.history}</span>
              <div class="card-row-text">
                <strong>${esc(r.title)}</strong>
                <span>${esc(r.project)} · ${r.source} · ${r.exec} · ${r.mode} · ${r.at}</span>
              </div>
            </div>
            <div class="row" style="flex:none">
              <span class="mono faint" style="font-size:11.5px">${esc(r.dur)}</span>
              <span class="pill ${r.tone}">${esc(r.status)}</span>
            </div>
          </div>`).join("") : `<div class="empty-card" style="border:0"><strong>没有符合条件的运行记录</strong></div>`}
        </div>
      `;
    }

    return `
      ${d.alert ? `<div class="alert-strip red"><span>${esc(d.alert)}</span><button type="button" class="amo-btn primary sm" data-cmd="resume">恢复接单</button></div>` : ""}
      ${kpis}
      ${panel}
    `;
  }

  /* ==========================================================================
     方案 B · 按项目聚合（Project-Centric Hub）
     每个 Unity 项目一张独立完整卡片：进程、前台、队列、目录、记录全在自家卡内
     ========================================================================== */
  function renderB() {
    const d = state.data;

    return `
      ${d.alert ? `<div class="alert-strip red"><span>${esc(d.alert)}</span><button type="button" class="amo-btn primary sm" data-cmd="resume">恢复接单</button></div>` : ""}

      <!-- 顶部极简全局控制带 -->
      <section class="b-top-strip">
        <div class="row" style="gap:10px">
          <span class="icon-badge sm ${d.paused ? "amber" : d.slots.length ? "cyan" : "neutral"}">${ICONS.sliders}</span>
          <div>
            <strong style="font-size:13px">默认验收方式：团队 ${d.settings.team === "background" ? "后台" : "前台"} · 个人 ${d.settings.personal === "background" ? "后台" : "前台"}</strong>
            <div class="faint" style="font-size:11.5px">已登记 ${d.projects.length} 个项目 · 共占 ${(totalStorage() / GB).toFixed(1)} GB · 磁盘可用 ${fmtBytes(d.freeBytes)}</div>
          </div>
        </div>
        <button type="button" class="amo-btn ghost sm" data-toggle-bmodes>${state.bShowModes ? "收起设置" : "修改方式"}</button>
      </section>

      ${state.bShowModes ? `<div class="card-group">
        <div class="card-row">
          <div class="card-row-lead"><span class="icon-badge sm cyan">${ICONS.users}</span><div class="card-row-text"><strong>团队工单</strong><span>仅对本机新申请生效</span></div></div>
          ${segMode("team")}
        </div>
        <div class="card-row">
          <div class="card-row-lead"><span class="icon-badge sm purple">${ICONS.user}</span><div class="card-row-text"><strong>个人任务</strong><span>仅对本机新申请生效</span></div></div>
          ${segMode("personal")}
        </div>
      </div>` : ""}

      <!-- 每个 Unity 项目一张完整工作卡 -->
      ${d.projects.map(p => {
        const slot = d.slots.find(s => s.project === p.name);
        const fgs = d.foreground.filter(f => f.project === p.name);
        const qs = d.queue.filter(q => q.project === p.name);
        const runs = d.history.filter(r => r.project === p.name);
        const sub = state.bExpanded[p.key] || null;

        return `<article class="proj-hub-card ${slot ? "is-live" : ""}">
          <div class="proj-hub-head">
            <div class="row" style="gap:12px">
              <span class="icon-badge ${slot ? (slot.tone === "cyan" ? "cyan-solid" : slot.tone) : "neutral"}">${ICONS.box}</span>
              <div>
                <div class="row" style="gap:8px">
                  <strong style="font-size:15px">${esc(p.name)}</strong>
                  <span class="pill ${slot ? slot.tone : ""}">${slot ? esc(slot.stateText) : "未启动"}</span>
                  ${fgs.length ? `<span class="pill green">前台借用 ${fgs.length}</span>` : ""}
                </div>
                <div class="dim" style="font-size:12px;margin-top:2px">
                  Unity ${p.version} · ${p.platform}${slot ? ` · 内存 ${fmtBytes(slot.mem)} · PID ${slot.pid}` : ""} · 存储 ${fmtBytes(p.totalBytes)}
                </div>
              </div>
            </div>
            <div class="row" style="gap:6px">
              ${slot ? `<button type="button" class="amo-btn ghost sm" data-cmd="release" data-slot="${esc(slot.id)}">${slot.task ? "本轮后退出" : "释放内存"}</button>` : ""}
              ${slot?.task ? `<button type="button" class="amo-btn danger sm" data-cmd="stop" data-slot="${esc(slot.id)}">停止本轮</button>` : ""}
            </div>
          </div>

          ${(slot?.task || fgs.length || qs.length) ? `<div class="proj-hub-mid">
            ${slot?.task ? `<div class="proj-mid-row">
              <span class="proj-mid-main"><strong style="color:var(--primary)">后台执行中</strong> · ${esc(slot.task)}</span>
              <span class="proj-mid-side faint" style="font-size:11.5px">${esc(slot.sub)}</span>
            </div>` : ""}
            ${fgs.map(f => `<div class="proj-mid-row">
              <span class="proj-mid-main"><strong>前台原工程</strong> · ${esc(f.title)} <span class="dim">（${esc(f.state)}）</span></span>
              <button type="button" class="amo-btn plain sm proj-mid-side" data-toast="已打开关联任务">查看任务</button>
            </div>`).join("")}
            ${qs.map(q => q.needsBackground ? `<div class="alert-strip" style="padding:9px 12px">
              <div style="min-width:0;flex:1"><strong style="font-size:12px">${esc(q.title)}</strong><div class="dim" style="font-size:11.5px">${esc(q.note)}</div></div>
              <div class="row" style="gap:6px;flex:none">
                <button type="button" class="amo-btn primary sm" data-cmd="bg" data-qid="${esc(q.id)}">本次改用后台</button>
                <button type="button" class="amo-btn ghost sm" data-cmd="cancel" data-qid="${esc(q.id)}">取消</button>
              </div>
            </div>` : `<div class="proj-mid-row">
              <span class="proj-mid-main dim">排队中 · ${esc(q.title)} <span class="faint">（${esc(q.note)}）</span></span>
              <button type="button" class="amo-btn plain sm proj-mid-side" data-cmd="cancel" data-qid="${esc(q.id)}">取消</button>
            </div>`).join("")}
          </div>` : ""}

          <div class="proj-hub-foot">
            <div class="proj-link-group">
              <button type="button" class="amo-btn ${sub === "dirs" ? "primary" : "ghost"} sm" data-b-sub="${esc(p.key)}:dirs">${ICONS.folder}目录与缓存 (${p.dirs.length})</button>
              <button type="button" class="amo-btn ${sub === "history" ? "primary" : "ghost"} sm" data-b-sub="${esc(p.key)}:history">${ICONS.history}运行记录 (${runs.length})</button>
              ${slot ? `<button type="button" class="amo-btn ghost sm" data-drawer="metrics" data-slot="${esc(slot.id)}">${ICONS.pulse}资源曲线</button>` : ""}
            </div>
            <span class="faint" style="font-size:11.5px">${runs[0] ? `最近：${runs[0].at} ${runs[0].status}` : "暂无记录"}</span>
          </div>

          ${sub === "dirs" ? `<div class="proj-sub-pane"><div class="card-group">${p.dirs.map(dirRow).join("")}</div></div>` : ""}
          ${sub === "history" ? `<div class="proj-sub-pane"><div class="card-group">
            ${runs.map(r => `<div class="card-row" style="padding:10px 14px;cursor:pointer" data-drawer="run" data-run="${esc(r.id)}">
              <div class="card-row-text"><strong style="font-size:12.5px">${esc(r.title)}</strong><span>${r.source} · ${r.exec} · ${r.mode} · ${r.at}</span></div>
              <span class="pill ${r.tone}">${esc(r.status)}</span>
            </div>`).join("")}
          </div></div>` : ""}
        </article>`;
      }).join("")}

      <!-- 全局插件程序区（收在最底，不占首屏） -->
      <div class="card-group">
        <div class="card-row" style="cursor:pointer" data-toggle-bsys>
          <div class="card-row-lead">
            <span class="icon-badge sm neutral">${ICONS.drive}</span>
            <div class="card-row-text"><strong>程序与公共框架（全局共用）</strong><span>插件版本 ${d.version} · 共 4 项本机路径 · 卸载保留验收数据</span></div>
          </div>
          <span class="dim" style="font-size:12px">${state.bShowSys ? "收起" : "展开 ›"}</span>
        </div>
        ${state.bShowSys ? d.sys.map(dirRow).join("") : ""}
      </div>
    `;
  }

  /* ==========================================================================
     方案 C · 舞台卡 + 三联抽屉（一屏零滚屏压迫感）
     日常高频（启停/前后台/当前任务/待确认）全在首屏；存储/记录/曲线由抽屉承接
     ========================================================================== */
  function renderC() {
    const d = state.data;
    const totalGB = (totalStorage() / GB).toFixed(1);
    const hasBusy = d.slots.some(s => s.state === "busy");
    const heroTitle = d.paused ? "后台已暂停接单" : hasBusy ? `${d.slots.length} 个后台实例运行中` : d.slots.length ? "后台常驻空闲" : "后台 Unity 未启动";
    const heroTone = d.paused ? "amber" : hasBusy ? "cyan-solid" : d.slots.length ? "green" : "neutral";
    const pendingItems = d.queue.filter(q => q.needsBackground);
    const normalQueue = d.queue.filter(q => !q.needsBackground);

    return `
      ${d.alert ? `<div class="alert-strip red"><span>${esc(d.alert)}</span><button type="button" class="amo-btn primary sm" data-cmd="resume">恢复接单</button></div>` : ""}

      <!-- 1. 顶部运行舞台卡 -->
      <section class="c-stage">
        <div class="c-stage-top">
          <div class="row" style="gap:14px">
            <span class="icon-badge lg ${heroTone}">${ICONS.box}</span>
            <div class="c-stage-title">
              <h2>${heroTitle}</h2>
              <p>${d.slots.length ? `内存 ${fmtBytes(totalMem())} · 等待 ${d.queue.length} 项${d.foreground.length ? ` · 前台借用 ${d.foreground.length} 项` : ""}` : "按需自动启动，当前未占用内存与 CPU"} · 磁盘可用 ${fmtBytes(d.freeBytes)}</p>
            </div>
          </div>
          <button type="button" class="amo-btn ${d.paused ? "primary" : "ghost"}" data-cmd="${d.paused ? "resume" : "pause"}">
            ${d.paused ? ICONS.play : ICONS.pause}${d.paused ? "恢复接单" : "暂停接单"}
          </button>
        </div>

        <!-- 点击整张卡切换前后台，优雅替代枯燥小开关 -->
        <div class="c-mode-cards">
          <button type="button" class="c-mode-tile" data-mode-src="team" data-mode-val="${d.settings.team === "background" ? "foreground" : "background"}">
            <div class="row" style="gap:11px">
              <span class="icon-badge sm cyan">${ICONS.users}</span>
              <div>
                <strong style="font-size:13px">团队工单</strong>
                <div class="faint" style="font-size:11.5px">${d.settings.team === "background" ? "独立验收树自动执行" : "借用原工程（受限需确认）"}</div>
              </div>
            </div>
            <span class="pill cyan">${d.settings.team === "background" ? "后台验收" : "前台验收"}</span>
          </button>

          <button type="button" class="c-mode-tile" data-mode-src="personal" data-mode-val="${d.settings.personal === "background" ? "foreground" : "background"}">
            <div class="row" style="gap:11px">
              <span class="icon-badge sm purple">${ICONS.user}</span>
              <div>
                <strong style="font-size:13px">个人任务</strong>
                <div class="faint" style="font-size:11.5px">${d.settings.personal === "background" ? "独立验收树 · 支持个人快照" : "借用原工程，播放时自动让行"}</div>
              </div>
            </div>
            <span class="pill cyan">${d.settings.personal === "background" ? "后台验收" : "前台验收"}</span>
          </button>
        </div>
      </section>

      <!-- 2. 此刻需要你决定的事（有才显示，平时零噪音） -->
      ${pendingItems.map(q => `<div class="alert-strip">
        <div class="row" style="gap:11px;min-width:0;flex:1">
          <span class="icon-badge sm amber">${ICONS.layers}</span>
          <div style="min-width:0;flex:1">
            <strong style="font-size:13px">${esc(q.project)} · ${esc(q.title)}</strong>
            <div class="dim" style="font-size:12px">${esc(q.note)}</div>
          </div>
        </div>
        <div class="row" style="gap:6px;flex:none">
          <button type="button" class="amo-btn primary sm" data-cmd="bg" data-qid="${esc(q.id)}">本次改用后台</button>
          <button type="button" class="amo-btn ghost sm" data-cmd="cancel" data-qid="${esc(q.id)}">取消</button>
        </div>
      </div>`).join("")}

      <!-- 3. 三联抽屉入口卡（始终固定在首屏，不被活动列表挤出视口） -->
      <section class="c-quick-grid" aria-label="深入查看">
        <button type="button" class="c-quick-tile" data-drawer="storage">
          <span class="icon-badge sm purple">${ICONS.drive}</span>
          <div class="c-quick-body">
            <div class="c-quick-val">${totalGB} GB</div>
            <div class="c-quick-label"><span>工程与存储 · ${d.projects.length} 工程</span>${ICONS.right}</div>
          </div>
        </button>

        <button type="button" class="c-quick-tile" data-drawer="history">
          <span class="icon-badge sm green">${ICONS.history}</span>
          <div class="c-quick-body">
            <div class="c-quick-val">${d.history.length} 条</div>
            <div class="c-quick-label"><span>运行记录与诊断</span>${ICONS.right}</div>
          </div>
        </button>

        <button type="button" class="c-quick-tile" data-drawer="metrics">
          <span class="icon-badge sm cyan">${ICONS.pulse}</span>
          <div class="c-quick-body">
            <div class="c-quick-val">${d.slots.length ? fmtBytes(totalMem()) : "0 B"}</div>
            <div class="c-quick-label"><span>资源曲线与进程</span>${ICONS.right}</div>
          </div>
        </button>
      </section>

      <!-- 4. 此刻活动（多项目/多进程时按需展示） -->
      ${(d.slots.length || d.foreground.length || normalQueue.length) ? `<div>
        <div class="sec-head"><h3>此刻活动</h3><span>${d.slots.length} 后台 · ${d.foreground.length} 前台借用 · ${normalQueue.length} 排队</span></div>
        <div class="card-group">
          ${d.slots.map(s => `<div class="card-row" style="padding:12px 16px">
            <div class="card-row-lead">
              <span class="icon-badge sm ${s.tone}">${ICONS.box}</span>
              <div class="card-row-text">
                <strong>${esc(s.project)} <span class="pill ${s.tone}">${esc(s.stateText)}</span></strong>
                <span>${esc(s.task || s.sub)} · ${fmtBytes(s.mem)}</span>
              </div>
            </div>
            <div class="row" style="flex:none;gap:6px">
              <button type="button" class="amo-btn ghost sm" data-cmd="release" data-slot="${esc(s.id)}">${s.task ? "本轮后退出" : "释放"}</button>
              ${s.task ? `<button type="button" class="amo-btn danger sm" data-cmd="stop" data-slot="${esc(s.id)}">停止</button>` : ""}
            </div>
          </div>`).join("")}
          ${d.foreground.map(f => `<div class="card-row" style="padding:12px 16px">
            <div class="card-row-lead">
              <span class="icon-badge sm ${f.tone}">${ICONS.layers}</span>
              <div class="card-row-text">
                <strong>${esc(f.project)} <span class="pill">${esc(f.state)}</span></strong>
                <span>前台原工程借用 · ${esc(f.title)}</span>
              </div>
            </div>
            <button type="button" class="amo-btn plain sm" data-toast="已打开关联任务">查看任务</button>
          </div>`).join("")}
          ${normalQueue.map(q => `<div class="card-row" style="padding:12px 16px">
            <div class="card-row-lead">
              <span class="icon-badge sm neutral">${ICONS.history}</span>
              <div class="card-row-text">
                <strong>${esc(q.project)} · ${esc(q.title)}</strong>
                <span>排队中 · ${esc(q.note)}</span>
              </div>
            </div>
            <button type="button" class="amo-btn plain sm" data-cmd="cancel" data-qid="${esc(q.id)}">取消</button>
          </div>`).join("")}
        </div>
      </div>` : ""}
    `;
  }

  /* ---------- 抽屉渲染（供 A/B/C 共用，不给首屏添负担） ---------- */
  function filterRuns() {
    const q = state.query.trim().toLowerCase();
    return state.data.history.filter(r => (!state.fProj || r.project === state.fProj) && (!q || (r.title + r.project + r.commit).toLowerCase().includes(q)));
  }

  function historySearchBar() {
    const projs = [...new Set(state.data.history.map(r => r.project))];
    return `<div class="search-bar">
      <input type="search" id="h-search" placeholder="搜索任务、工程或提交号…" value="${esc(state.query)}" aria-label="搜索运行记录">
      ${projs.length > 1 ? `<select id="h-proj" aria-label="筛选项目">
        <option value="">全部项目</option>
        ${projs.map(p => `<option value="${esc(p)}" ${state.fProj === p ? "selected" : ""}>${esc(p)}</option>`).join("")}
      </select>` : ""}
    </div>`;
  }

  function buildSvgCurve(series) {
    const W = 440, H = 72, max = Math.max(1, ...series.filter(v => v != null)) * 1.15;
    const segs = []; let cur = [];
    series.forEach((v, i) => {
      if (v == null) { if (cur.length) { segs.push(cur); cur = []; } return; }
      cur.push(`${(i / (series.length - 1) * W).toFixed(1)} ${(H - 6 - (H - 12) * v / max).toFixed(1)}`);
    });
    if (cur.length) segs.push(cur);
    const d = segs.filter(s => s.length >= 2).map(s => "M" + s.join(" L")).join(" ");
    return `<div class="chart-mini">
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><line x1="0" y1="6" x2="${W}" y2="6" stroke="var(--divider)" stroke-dasharray="3 4"/><line x1="0" y1="${H - 6}" x2="${W}" y2="${H - 6}" stroke="var(--divider)"/><path d="${d}" fill="none" stroke="var(--primary)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg>
      <div class="chart-mini-axis"><span>15 分钟前</span><span>上限 ${max.toFixed(1)} GB（断档不插值）</span><span>刚刚</span></div>
    </div>`;
  }

  function renderDrawer() {
    const layer = document.getElementById("drawer-layer");
    if (!state.drawer) { layer.hidden = true; return; }
    layer.hidden = false;
    const d = state.data;
    const titleEl = document.getElementById("drawer-title");
    const subEl = document.getElementById("drawer-sub");
    const bodyEl = document.getElementById("drawer-body");

    if (state.drawer.kind === "metrics") {
      const slot = d.slots.find(s => s.id === state.drawer.slotId) || d.slots[0];
      titleEl.textContent = slot ? `${slot.project} · 资源与进程` : "资源与进程";
      subEl.textContent = slot ? `Unity ${slot.version} · ${slot.platform} · PID ${slot.pid}` : "当前无后台进程运行";
      bodyEl.innerHTML = slot ? `
        ${d.slots.length > 1 ? `<div class="row">${d.slots.map(s => `<button type="button" class="amo-btn ${s.id === slot.id ? "primary" : "ghost"} sm" data-drawer="metrics" data-slot="${esc(s.id)}">${esc(s.project)} (${fmtBytes(s.mem)})</button>`).join("")}</div>` : ""}
        <div class="kpi-grid">
          <div class="card-group" style="padding:12px 14px"><span class="faint" style="font-size:11px">专用工作集</span><div style="font-size:19px;font-weight:700" class="mono">${fmtBytes(slot.mem)}</div></div>
          <div class="card-group" style="padding:12px 14px"><span class="faint" style="font-size:11px">峰值 / CPU / GPU</span><div style="font-size:15px;font-weight:700" class="mono">${fmtBytes(slot.peak)} · ${slot.cpu}% · ${slot.gpu}%</div></div>
        </div>
        <div class="card-group" style="padding:13px 15px">
          <div class="between" style="margin-bottom:6px"><strong style="font-size:12px">最近 15 分钟内存</strong><span class="faint" style="font-size:11px">已运行 ${slot.uptime}</span></div>
          ${buildSvgCurve(slot.series)}
        </div>
        <dl class="kv">
          <dt>系统可用内存</dt><dd>${fmtBytes(slot.availMem)} <span class="faint">（启动 4 GB · 红线 1 GB）</span></dd>
          <dt>可用提交额度</dt><dd>${fmtBytes(slot.availCommit)} <span class="faint">（启动 2 GB · 红线 512 MB）</span></dd>
        </dl>
        <div class="card-group" style="padding:10px 14px">
          <table class="clean-tbl">
            <thead><tr><th>角色</th><th>程序</th><th>PID</th><th style="text-align:right">内存</th><th style="text-align:right">CPU</th></tr></thead>
            <tbody>${slot.procs.map(p => `<tr><td>${p.role}</td><td class="mono dim">${esc(p.name)}</td><td class="mono dim">${p.pid}</td><td class="mono" style="text-align:right">${fmtBytes(p.mem)}</td><td class="mono dim" style="text-align:right">${p.cpu}%</td></tr>`).join("")}</tbody>
          </table>
        </div>
      ` : `<div class="empty-card"><strong>暂无后台进程</strong><span>启动后台验收后可查看 15 分钟曲线与进程树。</span></div>`;
    } else if (state.drawer.kind === "storage") {
      titleEl.textContent = "工程与存储";
      subEl.textContent = `数据盘可用 ${fmtBytes(d.freeBytes)} · 已登记 ${d.projects.length} 个工程 · 共 ${(totalStorage() / GB).toFixed(1)} GB`;
      bodyEl.innerHTML = `
        <div class="between"><span class="faint" style="font-size:12px">沿用原位置 · ${d.checkedAt} 统计</span><button type="button" class="amo-btn ghost sm" data-cmd="scan">${ICONS.refresh}刷新占用</button></div>
        ${d.projects.map(p => `<div>
          <div class="sec-head"><h3>${esc(p.name)} · Unity ${p.version}</h3><span>合计 ${fmtBytes(p.totalBytes)}</span></div>
          <div class="card-group">${p.dirs.map(dirRow).join("")}</div>
        </div>`).join("")}
        <div>
          <div class="sec-head"><h3>程序与数据（全局）</h3><span>v${d.version}</span></div>
          <div class="card-group">${d.sys.map(dirRow).join("")}</div>
        </div>
      `;
    } else if (state.drawer.kind === "history") {
      const rows = filterRuns();
      titleEl.textContent = "运行记录";
      subEl.textContent = `共 ${d.history.length} 条记录 · 点击条目查看诊断`;
      bodyEl.innerHTML = `
        ${historySearchBar()}
        <div class="card-group">
          ${rows.map(r => `<div class="card-row" style="padding:11px 14px;cursor:pointer" data-drawer="run" data-run="${esc(r.id)}">
            <div class="card-row-text"><strong style="font-size:12.5px">${esc(r.title)}</strong><span>${esc(r.project)} · ${r.exec} · ${r.at}</span></div>
            <span class="pill ${r.tone}">${esc(r.status)}</span>
          </div>`).join("")}
        </div>
      `;
    } else if (state.drawer.kind === "run") {
      const r = d.history.find(x => x.id === state.drawer.runId);
      if (!r) return;
      titleEl.textContent = r.title;
      subEl.textContent = `${r.project} · ${r.source} · ${r.exec} · ${r.mode}`;
      bodyEl.innerHTML = `
        ${r.note ? `<div class="alert-strip ${r.tone === "red" ? "red" : ""}"><span>${esc(r.note)}</span></div>` : ""}
        <dl class="kv">
          <dt>运行编号</dt><dd class="mono">${esc(r.id)}</dd>
          <dt>结果与耗时</dt><dd>${esc(r.status)} · ${esc(r.dur)}</dd>
          <dt>候选提交</dt><dd class="mono">${esc(r.commit)}</dd>
          ${r.method ? `<dt>测试方法</dt><dd class="mono">${esc(r.method)}</dd>` : ""}
          ${r.timings ? `<dt>阶段耗时</dt><dd>${esc(r.timings)}</dd>` : ""}
          ${r.peak ? `<dt>内存峰值</dt><dd class="mono">${esc(r.peak)}</dd>` : ""}
        </dl>
        <div class="row">
          <button type="button" class="amo-btn ghost sm" data-toast="已打开关联任务">查看任务</button>
          <button type="button" class="amo-btn ghost sm" data-toast="已打开证据目录">${ICONS.folder}打开证据目录</button>
        </div>
      `;
    }
  }

  /* ---------- 顶栏 & 主渲染 ---------- */
  function render() {
    document.documentElement.dataset.theme = state.theme;
    document.getElementById("ver-tabs").innerHTML = VERSIONS.map(v => `<button type="button" class="proto-tab" role="tab" aria-selected="${state.ver === v.id}" data-ver="${v.id}"><b>${v.id}</b>${v.name}</button>`).join("");
    const sel = document.getElementById("scenario-sel");
    sel.innerHTML = SCENARIOS.map(s => `<option value="${s.id}" ${state.scenario === s.id ? "selected" : ""}>${s.label}</option>`).join("");
    document.getElementById("theme-btn").innerHTML = state.theme === "dark" ? ICONS.sun : ICONS.moon;
    document.getElementById("ver-note").textContent = VERSIONS.find(v => v.id === state.ver).note;

    const d = state.data;
    document.getElementById("head-actions").innerHTML = `
      ${state.ver !== "C" ? `<button type="button" class="amo-btn ${d.paused ? "primary" : "ghost"} sm" data-cmd="${d.paused ? "resume" : "pause"}">${d.paused ? ICONS.play : ICONS.pause}${d.paused ? "恢复接单" : "暂停接单"}</button>` : ""}
      <button type="button" class="amo-btn ghost sm" data-cmd="scan">${ICONS.refresh}刷新状态</button>
    `;

    const mount = document.getElementById("mount");
    mount.innerHTML = state.ver === "A" ? renderA() : state.ver === "B" ? renderB() : renderC();
    renderDrawer();
  }

  /* ---------- 交互、弹窗与 Toast ---------- */
  function toast(text) {
    const host = document.getElementById("toast-host");
    const el = document.createElement("div");
    el.className = "toast";
    el.textContent = text;
    host.appendChild(el);
    setTimeout(() => { el.style.opacity = "0"; el.style.transition = "opacity 200ms"; }, 2000);
    setTimeout(() => el.remove(), 2300);
  }

  let cfAction = null;
  const cfDlg = document.getElementById("confirm-dlg");
  function confirmBox({ title, desc, okText, danger, onOk }) {
    document.getElementById("cf-title").textContent = title;
    document.getElementById("cf-desc").textContent = desc;
    const btn = document.getElementById("cf-ok");
    btn.textContent = okText;
    btn.className = "amo-btn " + (danger ? "danger-solid" : "primary");
    cfAction = onOk;
    cfDlg.showModal();
  }
  document.getElementById("cf-cancel").onclick = () => cfDlg.close();
  document.getElementById("cf-ok").onclick = () => { const fn = cfAction; cfAction = null; cfDlg.close(); if (fn) fn(); };
  document.getElementById("drawer-close").onclick = () => { state.drawer = null; renderDrawer(); };
  document.getElementById("drawer-mask").onclick = () => { state.drawer = null; renderDrawer(); };

  function runCmd(cmd, slotId, qid) {
    const d = state.data;
    if (cmd === "pause") { d.paused = true; toast("已暂停后台接单"); render(); }
    else if (cmd === "resume") { d.paused = false; d.alert = null; toast("已恢复后台接单"); render(); }
    else if (cmd === "scan") { d.checkedAt = new Date().toTimeString().slice(0, 8); toast("状态与目录占用已刷新"); render(); }
    else if (cmd === "bg") {
      const q = d.queue.find(x => x.id === qid);
      if (q) { q.needsBackground = false; q.note = "本次已改用后台，默认设置不变。"; toast("本次已改用后台验收"); render(); }
    } else if (cmd === "cancel") {
      const q = d.queue.find(x => x.id === qid);
      confirmBox({ title: "取消这次排队申请？", desc: `仅取消「${q?.title}」，不影响其他任务。`, okText: "取消申请", danger: true, onOk() { d.queue = d.queue.filter(x => x.id !== qid); toast("已取消排队"); render(); } });
    } else if (cmd === "release") {
      const s = d.slots.find(x => x.id === slotId);
      if (!s) return;
      confirmBox({
        title: `退出「${s.project}」后台实例？`,
        desc: s.task ? "将等待本轮测试完成后退出并释放内存，原工程不受影响。" : "将释放该空闲后台实例占用的内存，原工程不受影响。",
        okText: s.task ? "本轮后退出" : "释放内存",
        danger: false,
        onOk() {
          if (!s.task) { d.slots = d.slots.filter(x => x.id !== slotId); toast(`已释放 ${s.project} 后台实例`); }
          else { s.stateText = "本轮后退出"; toast(`已预约 ${s.project} 本轮后退出`); }
          render();
        },
      });
    } else if (cmd === "stop") {
      const s = d.slots.find(x => x.id === slotId);
      if (!s) return;
      confirmBox({
        title: `停止「${s.project}」本轮验收？`,
        desc: `将取消「${s.task}」并暂停接单，其他排队项与原工程不受影响。`,
        okText: "停止本轮",
        danger: true,
        onOk() { s.task = null; s.state = "paused"; s.stateText = "已暂停"; s.tone = "amber"; d.paused = true; toast("已停止本轮验收并暂停接单"); render(); },
      });
    }
  }

  document.addEventListener("click", e => {
    const el = e.target.closest("button, [data-drawer], [data-toggle-bsys]");
    if (!el) return;
    if (el.dataset.ver) { state.ver = el.dataset.ver; state.drawer = null; render(); return; }
    if (el.id === "theme-btn") { state.theme = state.theme === "dark" ? "light" : "dark"; render(); return; }
    if (el.id === "crumb-back") { toast("返回「设置 → 插件管理」"); return; }
    if (el.dataset.aPanel) { state.aPanel = el.dataset.aPanel; render(); return; }
    if (el.dataset.aProj) { state.aStorageKey = el.dataset.aProj; render(); return; }
    if (el.dataset.bSub) {
      const [k, mode] = el.dataset.bSub.split(":");
      state.bExpanded[k] = state.bExpanded[k] === mode ? null : mode;
      render();
      return;
    }
    if (el.dataset.toggleBmodes !== undefined) { state.bShowModes = !state.bShowModes; render(); return; }
    if (el.dataset.toggleBsys !== undefined) { state.bShowSys = !state.bShowSys; render(); return; }
    if (el.dataset.modeSrc) {
      const src = el.dataset.modeSrc, val = el.dataset.modeVal;
      if (state.data.settings[src] !== val) { state.data.settings[src] = val; toast(`${src === "team" ? "团队工单" : "个人任务"}默认已改为${val === "background" ? "后台验收" : "前台验收"}`); render(); }
      return;
    }
    if (el.dataset.cmd) { runCmd(el.dataset.cmd, el.dataset.slot, el.dataset.qid); return; }
    if (el.dataset.drawer) { state.drawer = { kind: el.dataset.drawer, slotId: el.dataset.slot, runId: el.dataset.run }; renderDrawer(); return; }
    if (el.dataset.toast) { toast(el.dataset.toast); return; }
  });

  document.addEventListener("change", e => {
    if (e.target.id === "scenario-sel") {
      state.scenario = e.target.value;
      state.data = makeData(state.scenario);
      state.aStorageKey = "jelly";
      state.bExpanded = {};
      state.drawer = null;
      render();
    } else if (e.target.id === "h-proj") {
      state.fProj = e.target.value;
      render();
    }
  });

  document.addEventListener("input", e => {
    if (e.target.id === "h-search") {
      const pos = e.target.selectionStart;
      state.query = e.target.value;
      render();
      const next = document.getElementById("h-search");
      if (next) { next.focus(); next.setSelectionRange(pos, pos); }
    }
  });

  document.addEventListener("keydown", e => {
    if (e.target.closest("input, select")) return;
    const k = e.key.toUpperCase();
    if (k === "1" || k === "A") { state.ver = "A"; state.drawer = null; render(); }
    else if (k === "2" || k === "B") { state.ver = "B"; state.drawer = null; render(); }
    else if (k === "3" || k === "C") { state.ver = "C"; state.drawer = null; render(); }
    else if (k === "T") { state.theme = state.theme === "dark" ? "light" : "dark"; render(); }
    else if (e.key === "Escape" && state.drawer) { state.drawer = null; renderDrawer(); }
  });

  render();
})();
