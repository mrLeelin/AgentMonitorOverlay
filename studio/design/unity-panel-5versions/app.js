(() => {
  const THUMBS = window.UNITY_THUMBS || { first: "", refresh: "", reopen: "" };

  const ICONS = {
    check: '<svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>',
    checkCircle: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m9 12 2 2 4-4"/></svg>',
    alertCircle: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
    info: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
    warn: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
    x: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>',
    expand: '<svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>',
    chevronRight: '<svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>',
    chevronLeft: '<svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg>',
    download: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
    copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    folder: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>',
    external: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>',
    compare: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/></svg>',
    clock: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/></svg>',
    cpu: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3"/></svg>',
    sun: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>',
    moon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
    image: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>',
    table: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="3" y1="10" x2="21" y2="10"/><line x1="9" y1="4" x2="9" y2="20"/></svg>',
    terminal: '<svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>',
    layers: '<svg viewBox="0 0 24 24" aria-hidden="true"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>',
  };

  const VERSIONS = [
    {
      id: "1", key: "1", name: "视觉影棚分屏",
      subtitle: "左 60% 验收画布与实测表 · 右 40% 检核与遥测",
      desc: "彻底告别窄侧栏挤压：左侧放大展示验收画面（内置单图/双图对比）并直连 9 组绑定数据对照表，右侧集中呈现 5 项核验、耗时条与环境参数。",
      chips: ["左图右数双栏", "内置双图对比", "9 组数据同屏对照", "固定底栏"],
    },
    {
      id: "2", key: "2", name: "导航分栏工作台",
      subtitle: "左纵导航 + 右宽屏零滚动 · 与 AMO 设置窗同源",
      desc: "左侧 228px 固定结论徽章与 4 项导航（总览与画面 / 数据与断言 / 耗时与资源 / 环境与路径），每页一屏看完，全宽路径与甘特瀑布图舒展不折行。",
      chips: ["四页零滚动", "全宽甘特瀑布图", "路径完整不折行", "数据异常筛选"],
    },
    {
      id: "3", key: "3", name: "瑞士双页质检单",
      subtitle: "Swiss Broadsheet · 通栏 5 列核验 + 零套娃灰框",
      desc: "像展开的 A4 横向精密质检报告：顶部通栏 5 列一字排开彻底消灭孤儿格，下方 1px 中轴分左右双页展示编号画板、实测表与技术规格。",
      chips: ["通栏 5 列 0 孤儿", "彻底去灰框套娃", "双页印刷秩序", "极客排印"],
    },
    {
      id: "4", key: "4", name: "Bento 宽屏驾驶舱",
      subtitle: "12 栅格非对称积木 · 一屏尽收全貌",
      desc: "上排结论主卡+耗时/内存三联积木，中排 7:5 视觉画廊与绑定数据并立，底排全宽环境快拷胶囊条，打开面板第一眼即掌握 100% 信息。",
      chips: ["12 栅格一屏全览", "非对称视觉节奏", "环境快拷胶囊", "磨砂玻璃底栏"],
    },
    {
      id: "5", key: "5", name: "横向流水线检视台",
      subtitle: "顶部 4 步交互步进条 + 下方双栏联动主舞台",
      desc: "顶部横向串起「预检同步 → Unity 执行 → 画面与数据 → 恢复归档」4 个真实阶段卡片，点哪一步下面宽屏主舞台即聚焦该步证据，右侧常驻全局摘要。",
      chips: ["4 阶段横向步进", "离线提示归位", "右侧常驻总览", "排障最直觉"],
    },
  ];

  const SCENARIOS = [
    {
      id: "snapshot-pass", label: "个人快照 · 全部通过（截图原数据）", tone: "ok",
      title: "给我设计一个任务 我想要试试 后台验收的功能 对于这个工程。",
      project: "JellybeanUnity", source: "个人任务", ephemeral: true, result: "已完成",
      verdict: "个人快照检查通过", stamp: "PASS 5/5",
      executionShort: "复用常驻进程 · PID 81116 · 收尾时保留", pid: "81116", processKeep: "收尾时保留",
      outcomes: [
        { key: "nunit", short: "NUnit", label: "NUnit 用例", state: "passed", value: "1/1", full: "1 / 1 通过" },
        { key: "assert", short: "断言", label: "业务断言", state: "passed", value: "1/1", full: "1 / 1 通过" },
        { key: "binding", short: "绑定", label: "绑定数据", state: "passed", value: "9/9", full: "9 / 9 匹配" },
        { key: "visual", short: "画面", label: "画面证据", state: "passed", value: "3张", full: "通过" },
        { key: "env", short: "环境", label: "环境恢复", state: "passed", value: "通过", full: "通过" },
      ],
      offlineNote: "离线检查未覆盖全部变更。已核对 1 份 .meta，离线编译 0 个程序集。编译配置、程序集或包可能变化，需由 Unity 重新解析依赖。",
      scopeNote: "仅供当前个人任务检查，不能用于正式交付。",
      diagnosticPics: false,
      pictures: [
        { label: "首次显示", src: THUMBS.first, note: "首次进入界面，3 组范围数量正确渲染" },
        { label: "刷新复用", src: THUMBS.refresh, note: "对象池刷新轮换顺序后文案无串位" },
        { label: "关闭重开", src: THUMBS.reopen, note: "关闭面板并重开后格式保持一致" },
      ],
      check: {
        index: 1, entry: "ItemGridInternal.UpdateData", matched: 9, total: 9,
        samples: [
          { round: "首次显示", input: "[999, 1000]", expected: "999-1K", display: "999-1K" },
          { round: "首次显示", input: "[1050, 1600]", expected: "1.05K-1.6K", display: "1.05K-1.6K" },
          { round: "首次显示", input: "[10000, 1050000]", expected: "10K-1.05M", display: "10K-1.05M" },
          { round: "刷新复用", input: "[1050, 1600]", expected: "1.05K-1.6K", display: "1.05K-1.6K" },
          { round: "刷新复用", input: "[10000, 1050000]", expected: "10K-1.05M", display: "10K-1.05M" },
          { round: "刷新复用", input: "[999, 1000]", expected: "999-1K", display: "999-1K" },
          { round: "关闭重开", input: "[10000, 1050000]", expected: "10K-1.05M", display: "10K-1.05M" },
          { round: "关闭重开", input: "[999, 1000]", expected: "999-1K", display: "999-1K" },
          { round: "关闭重开", input: "[1050, 1600]", expected: "1.05K-1.6K", display: "1.05K-1.6K" },
        ],
      },
      files: [
        { key: "nunit", label: "NUnit 报告", file: "tests.xml", ext: "XML", size: "14.2 KB" },
        { key: "log", label: "Editor 日志", file: "editor.log", ext: "LOG", size: "386 KB" },
      ],
      runId: "25b6f980-edb3-4c5a-a864-63f064b3ed61",
      projectDir: "E:\\Project\\Tools\\AmoStudio\\studio\\data\\plane-unity\\99c3d5866e3cc4b3c5d43cd4\\worktree\\JellybeanUnity",
      editorPath: "E:\\UnityEngine\\Engine\\Installs_location\\6000.3.6f1\\Editor\\Unity.exe",
      editorVersion: "Unity 6000.3.6f1",
      method: "UnityTests.PlayMode.MagicWarrior.Tests.PlayMode.ItemGridVisualTests.RenderAmounts",
      commit: "0b263b6ded01e93c45627461a7622fb1af8bd795",
      executionMode: "申请后台 · 实际后台",
      queuedAt: "2026/12/27 19:55:15", startedAt: "2026/12/27 19:55:21", finishedAt: "2026/12/27 19:55:49",
      wallDuration: "34s", testDuration: "592ms", peakMemory: "7.7 GB", failureStage: "", reusedFrom: "",
      evidenceDir: "E:\\Project\\Tools\\AmoStudio\\studio\\data\\plane-unity\\99c3d5866e3cc4b3c5d43cd4\\runs\\25b6f980-edb3-4c5a-a864-63f064b3ed61",
      timings: [
        { name: "预检等待", ms: 49000, text: "49 秒", color: "#f5b942", group: "prep" },
        { name: "预检", ms: 1000, text: "1 秒", color: "#fb923c", group: "prep" },
        { name: "排队", ms: 8, text: "8 毫秒", color: "#94a3b8", group: "prep" },
        { name: "同步", ms: 3000, text: "3 秒", color: "#60a5fa", group: "prep" },
        { name: "框架", ms: 1, text: "1 毫秒", color: "#818cf8", group: "run" },
        { name: "Editor", ms: 25000, text: "25 秒", color: "#2ad1b2", group: "run" },
        { name: "测试", ms: 592, text: "592 毫秒", color: "#4ade80", group: "run" },
        { name: "编码", ms: 157, text: "157 毫秒", color: "#a78bfa", group: "verify" },
      ],
    },
    {
      id: "team-fail", label: "正式验收 · 断言失败（压测告警态）", tone: "bad",
      title: "修复物品格数量缩写在大数复用后未刷新千分位的问题",
      project: "JellybeanUnity", source: "团队工单", ephemeral: false, result: "失败",
      verdict: "验收未通过", stamp: "FAIL 3/5",
      executionShort: "后台常驻 · PID 81116 · 收尾时保留", pid: "81116", processKeep: "收尾时保留",
      outcomes: [
        { key: "nunit", short: "NUnit", label: "NUnit 用例", state: "failed", value: "0/1", full: "未通过" },
        { key: "assert", short: "断言", label: "业务断言", state: "failed", value: "2/3", full: "2 / 3 通过" },
        { key: "binding", short: "绑定", label: "绑定数据", state: "failed", value: "8/9", full: "8 / 9 匹配" },
        { key: "visual", short: "画面", label: "画面证据", state: "passed", value: "3张", full: "通过" },
        { key: "env", short: "环境", label: "环境恢复", state: "passed", value: "通过", full: "通过" },
      ],
      offlineNote: "候选版本断言失败：第 5 组刷新复用后文案仍为旧值 10K-1.0M，与预期 10K-1.05M 不一致。已保留诊断截图与完整 Editor 日志。",
      scopeNote: "", diagnosticPics: true,
      pictures: [
        { label: "首次显示", src: THUMBS.first, note: "首次渲染正常" },
        { label: "刷新复用（异常帧）", src: THUMBS.refresh, note: "第 2 格复用后未触发格式化更新" },
        { label: "关闭重开", src: THUMBS.reopen, note: "重开后恢复正常" },
      ],
      check: {
        index: 1, entry: "ItemGridInternal.UpdateData", matched: 8, total: 9,
        samples: [
          { round: "首次显示", input: "[999, 1000]", expected: "999-1K", display: "999-1K" },
          { round: "首次显示", input: "[1050, 1600]", expected: "1.05K-1.6K", display: "1.05K-1.6K" },
          { round: "首次显示", input: "[10000, 1050000]", expected: "10K-1.05M", display: "10K-1.05M" },
          { round: "刷新复用", input: "[1050, 1600]", expected: "1.05K-1.6K", display: "1.05K-1.6K" },
          { round: "刷新复用", input: "[10000, 1050000]", expected: "10K-1.05M", display: "10K-1.0M" },
          { round: "刷新复用", input: "[999, 1000]", expected: "999-1K", display: "999-1K" },
          { round: "关闭重开", input: "[10000, 1050000]", expected: "10K-1.05M", display: "10K-1.05M" },
          { round: "关闭重开", input: "[999, 1000]", expected: "999-1K", display: "999-1K" },
          { round: "关闭重开", input: "[1050, 1600]", expected: "1.05K-1.6K", display: "1.05K-1.6K" },
        ],
      },
      files: [
        { key: "nunit", label: "NUnit 报告", file: "tests.xml", ext: "XML", size: "18.9 KB" },
        { key: "log", label: "Editor 日志", file: "editor.log", ext: "LOG", size: "512 KB" },
      ],
      runId: "91d4a7c2-7f10-4b22-910c-0c4a82a19f02",
      projectDir: "E:\\Project\\Tools\\AmoStudio\\studio\\data\\plane-unity\\99c3d5866e3cc4b3c5d43cd4\\worktree\\JellybeanUnity",
      editorPath: "E:\\UnityEngine\\Engine\\Installs_location\\6000.3.6f1\\Editor\\Unity.exe",
      editorVersion: "Unity 6000.3.6f1",
      method: "UnityTests.PlayMode.MagicWarrior.Tests.PlayMode.ItemGridVisualTests.RenderAmounts",
      commit: "84a19f02b9c71e84512a7e330c44ab1092e8f110",
      executionMode: "申请后台 · 实际后台",
      queuedAt: "2026/12/27 18:11:16", startedAt: "2026/12/27 18:11:20", finishedAt: "2026/12/27 18:12:04",
      wallDuration: "48s", testDuration: "714ms", peakMemory: "8.1 GB", failureStage: "候选版本", reusedFrom: "",
      evidenceDir: "E:\\Project\\Tools\\AmoStudio\\studio\\data\\plane-unity\\99c3d5866e3cc4b3c5d43cd4\\runs\\91d4a7c2-7f10-4b22-910c-0c4a82a19f02",
      timings: [
        { name: "预检", ms: 2400, text: "2.4 秒", color: "#fb923c", group: "prep" },
        { name: "同步", ms: 4800, text: "4.8 秒", color: "#60a5fa", group: "prep" },
        { name: "Editor", ms: 38000, text: "38 秒", color: "#2ad1b2", group: "run" },
        { name: "测试", ms: 714, text: "714 毫秒", color: "#f87171", group: "run" },
        { name: "编码", ms: 220, text: "220 毫秒", color: "#a78bfa", group: "verify" },
      ],
    },
    {
      id: "reused-light", label: "复用证据 · 无图精简态", tone: "info",
      title: "主界面背包首次打开复用池性能回归（无代码树变化）",
      project: "JellybeanUnity", source: "个人任务", ephemeral: false, result: "已完成",
      verdict: "已复用同版本实测证据", stamp: "CACHED",
      executionShort: "复用证据 · 未启动 Unity", pid: "", processKeep: "零进程开销",
      outcomes: [
        { key: "nunit", short: "NUnit 用例", label: "NUnit 用例", state: "passed", value: "3/3", full: "3 / 3 通过" },
        { key: "assert", short: "业务断言", label: "业务断言", state: "passed", value: "3/3", full: "3 / 3 通过" },
        { key: "env", short: "环境恢复", label: "环境恢复", state: "passed", value: "通过", full: "通过" },
      ],
      offlineNote: "当前候选代码树指纹与历史运行 51c0e8b3 一致，已安全复用既有测试报告与校验记录，节省约 32 秒启动耗时。",
      scopeNote: "", diagnosticPics: false, pictures: [], check: null,
      files: [{ key: "nunit", label: "NUnit 报告", file: "tests.xml", ext: "XML", size: "9.4 KB" }],
      runId: "51c0e8b3-309a-414b-9e87-912ac3d02f81",
      projectDir: "E:\\Project\\Tools\\AmoStudio\\studio\\data\\plane-unity\\99c3d5866e3cc4b3c5d43cd4\\worktree\\JellybeanUnity",
      editorPath: "E:\\UnityEngine\\Engine\\Installs_location\\6000.3.6f1\\Editor\\Unity.exe",
      editorVersion: "Unity 6000.3.6f1",
      method: "UnityTests.PlayMode.MagicWarrior.Tests.PlayMode.BagPoolBenchmarkTests.OpenFirstFrame",
      commit: "51c0e8b391a04bc29f3312084d7203198c240019",
      executionMode: "申请后台 · 复用证据，未启动 Unity",
      queuedAt: "2026/12/27 16:40:22", startedAt: "2026/12/27 16:40:22", finishedAt: "2026/12/27 16:40:22",
      wallDuration: "<1s", testDuration: "复用", peakMemory: "0 MB", failureStage: "", reusedFrom: "25b6f980-edb3-4c5a-a864-63f064b3ed61",
      evidenceDir: "E:\\Project\\Tools\\AmoStudio\\studio\\data\\plane-unity\\99c3d5866e3cc4b3c5d43cd4\\runs\\51c0e8b3-309a-414b-9e87-912ac3d02f81",
      timings: [
        { name: "预检", ms: 180, text: "180 毫秒", color: "#2ad1b2", group: "prep" },
        { name: "排队", ms: 4, text: "4 毫秒", color: "#94a3b8", group: "prep" },
      ],
    },
  ];

  const state = {
    version: "1",
    scenario: "snapshot-pass",
    theme: "dark",
    p1Pic: 0,
    p1Compare: false,
    p2Tab: "overview",
    p2OnlyBad: false,
    p4PathsOpen: false,
    p5Step: 2, // 0..3; default 2 (画面与数据核验) so visual evidence greets the user immediately
    lbIndex: 0,
    lbPinned: null,
  };

  const $ = (sel, root = document) => root.querySelector(sel);
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const splitMethod = full => { const p = full.split("."); const fn = p.pop() || ""; const cls = p.pop() || ""; return { ns: p.join("."), cls, fn, short: cls ? `${cls}.${fn}` : fn }; };
  const shortTime = dt => (dt || "").split(" ")[1] || dt || "";
  const curScenario = () => SCENARIOS.find(s => s.id === state.scenario) || SCENARIOS[0];

  function showToast(text) {
    const host = $("#toast-host");
    const el = document.createElement("div");
    el.className = "toast-item";
    el.innerHTML = `${ICONS.check}<span>${esc(text)}</span>`;
    host.appendChild(el);
    setTimeout(() => el.remove(), 2100);
  }
  function copyText(text, label) {
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).catch(() => {});
    showToast(`已复制${label ? " " + label : ""}：${text.length > 34 ? text.slice(0, 34) + "…" : text}`);
  }

  function renderObsTable(check, onlyBad = false) {
    if (!check) return '<div style="padding:18px;text-align:center;color:var(--text-faint);font-size:12px">本轮无绑定数据对比记录。</div>';
    const rows = onlyBad ? check.samples.filter(s => s.expected !== s.display) : check.samples;
    if (!rows.length) return '<div style="padding:18px;text-align:center;color:var(--ok-ink);font-size:12px">所有 9 组实测结果均与预期一致，无异常项。</div>';
    return `<table class="obs-table">
      <thead><tr><th>轮次</th><th>输入参数</th><th>预期显示</th><th>实测渲染</th></tr></thead>
      <tbody>${rows.map(r => {
        const bad = r.expected !== r.display;
        return `<tr><td class="dim">${esc(r.round)}</td><td>${esc(r.input)}</td><td>${esc(r.expected)}</td><td class="${bad ? "bad" : "ok"}">${esc(r.display)}</td></tr>`;
      }).join("")}</tbody>
    </table>`;
  }

  function renderTimingBar(timings) {
    const total = timings.reduce((a, t) => a + t.ms, 0) || 1;
    const w = timings.map(t => Math.max(t.ms / total * 100, 1.8));
    const sw = w.reduce((a, b) => a + b, 0);
    return `<div class="bar-track">${timings.map((t, i) => `<div class="bar-seg" style="width:${(w[i] / sw * 100).toFixed(2)}%;background:${t.color}" title="${esc(t.name)}：${esc(t.text)}"></div>`).join("")}</div>
      <div class="bar-legend">${timings.map(t => `<span class="bar-leg"><i style="background:${t.color}"></i>${esc(t.name)} <b>${esc(t.text)}</b></span>`).join("")}</div>`;
  }

  /* ========================================================================
     方案 1 · 视觉影棚分屏（左 60% 大画布+实测表 / 右 40% 检核与遥测）
     ======================================================================== */
  function render1(s) {
    const m = splitMethod(s.method);
    const vIco = s.tone === "bad" ? ICONS.alertCircle : s.tone === "info" ? ICONS.layers : ICONS.checkCircle;
    const idx = Math.min(state.p1Pic, Math.max(0, s.pictures.length - 1));
    return `
      <header class="p1-head">
        <div class="p1-head-left">
          <div class="p1-emblem ${s.tone}">${vIco}</div>
          <div class="p1-titles">
            <h3 title="${esc(s.title)}">${esc(s.title)}</h3>
            <div class="p1-sub">
              <strong style="color:var(--text)">${esc(s.project)}</strong>
              <span>·</span><span>${esc(s.source)}</span>
              ${s.ephemeral ? '<span class="tag-pill warn">个人快照</span>' : ""}
              <span>·</span><span>${esc(s.executionShort)}</span>
            </div>
          </div>
        </div>
        <div class="p1-head-right">
          <span class="tag-pill ${s.tone}">${vIco}${esc(s.verdict)}</span>
          <button type="button" class="close-x" data-toast="独立面板关闭入口（Esc 同样可关闭）" aria-label="关闭面板">${ICONS.x}</button>
        </div>
      </header>

      <div class="p1-grid">
        <div class="p1-left scroll">
          ${s.pictures.length ? `
            <section class="p1-stage-card">
              <div class="p1-stage-bar">
                <strong>${s.diagnosticPics ? "诊断画面" : "验收画面"} · <span class="mono" style="color:var(--text-dim)">0${idx + 1}/0${s.pictures.length} ${esc(s.pictures[idx].label)}</span></strong>
                <div class="foot-grp">
                  ${s.pictures.length > 1 ? `<button type="button" class="u-btn ghost sm" data-p1-compare="1" style="${state.p1Compare ? "color:var(--primary);background:var(--primary-soft)" : ""}">${ICONS.compare}${state.p1Compare ? "返回单图" : "双图对比"}</button>` : ""}
                  <button type="button" class="u-btn ghost sm" data-open-pic="${idx}">${ICONS.expand}全屏放大</button>
                </div>
              </div>
              <div class="p1-stage-view" data-open-pic="${idx}">
                ${state.p1Compare && s.pictures.length > 1 ? `
                  <div class="p1-compare-grid">
                    <figure><img src="${s.pictures[0].src}" alt="${esc(s.pictures[0].label)}"><figcaption>01 · ${esc(s.pictures[0].label)}</figcaption></figure>
                    <figure><img src="${s.pictures[idx === 0 ? 1 : idx].src}" alt="${esc(s.pictures[idx === 0 ? 1 : idx].label)}"><figcaption>0${(idx === 0 ? 1 : idx) + 1} · ${esc(s.pictures[idx === 0 ? 1 : idx].label)}</figcaption></figure>
                  </div>
                ` : `<img src="${s.pictures[idx].src}" alt="${esc(s.pictures[idx].label)}">`}
              </div>
              <div class="p1-strip">
                ${s.pictures.map((p, i) => `<button type="button" class="p1-thumb ${i === idx ? "is-active" : ""}" data-p1-pic="${i}">
                  <img src="${p.src}" alt="${esc(p.label)}">
                  <span>0${i + 1} ${esc(p.label)}</span>
                </button>`).join("")}
              </div>
            </section>
          ` : `<div class="callout info">${ICONS.info}<div><strong class="callout-lead" style="color:var(--info)">本轮未重新截屏</strong><span class="callout-sub">${esc(s.offlineNote)}</span></div></div>`}

          <section class="p1-table-card">
            <div class="p1-table-head">
              <strong>绑定数据实测 · <code style="font-weight:500;color:var(--text-dim)">${esc(s.check ? s.check.entry : "无")}</code></strong>
              ${s.check ? `<span class="tag-pill ${s.check.matched < s.check.total ? "bad" : "ok"}">${s.check.matched} / ${s.check.total} 匹配</span>` : ""}
            </div>
            ${renderObsTable(s.check)}
          </section>
        </div>

        <aside class="p1-right scroll">
          <div class="p1-box">
            ${s.outcomes.map(o => `<div class="p1-check-row ${o.state === "failed" ? "bad" : ""}">
              ${o.state === "failed" ? ICONS.alertCircle : ICONS.checkCircle}
              <span>${esc(o.label)}</span>
              <strong>${esc(o.full)}</strong>
            </div>`).join("")}
          </div>

          ${(s.scopeNote || s.offlineNote) ? `
            <div class="callout ${s.tone === "bad" ? "bad" : ""}">
              ${s.tone === "bad" ? ICONS.alertCircle : ICONS.warn}
              <div>
                ${s.scopeNote ? `<span class="callout-lead">${esc(s.scopeNote)}</span>` : ""}
                ${s.offlineNote ? `<span class="callout-sub">${esc(s.offlineNote)}</span>` : ""}
              </div>
            </div>
          ` : ""}

          <div class="p1-box" style="padding:11px 12px;display:flex;flex-direction:column;gap:9px">
            <div class="p1-kpis">
              <div class="p1-kpi"><span>墙钟耗时</span><strong>${esc(s.wallDuration)}</strong></div>
              <div class="p1-kpi"><span>纯测试</span><strong>${esc(s.testDuration)}</strong></div>
              <div class="p1-kpi"><span>内存峰值</span><strong>${esc(s.peakMemory)}</strong></div>
            </div>
            ${renderTimingBar(s.timings)}
          </div>

          <div class="p1-box">
            <dl class="p1-meta">
              <dt>测试方法</dt><dd><span class="mono ell" title="${esc(s.method)}">${esc(m.cls)}.<span class="method-hi">${esc(m.fn)}</span></span><button type="button" class="copy-btn" data-copy="${esc(s.method)}" data-copy-label="测试方法">${ICONS.copy}</button></dd>
              <dt>提交版本</dt><dd><code>${esc(s.commit.slice(0, 10))}</code><button type="button" class="copy-btn" data-copy="${esc(s.commit)}" data-copy-label="完整 SHA">${ICONS.copy}</button></dd>
              <dt>Unity</dt><dd><code>${esc(s.editorVersion)}</code><button type="button" class="copy-btn" data-copy="${esc(s.editorPath)}" data-copy-label="Editor 路径">${ICONS.copy}</button></dd>
              <dt>执行时刻</dt><dd><span class="mono">${shortTime(s.queuedAt)} → ${shortTime(s.finishedAt)}</span></dd>
              <dt>运行编号</dt><dd><code class="ell">${esc(s.runId)}</code><button type="button" class="copy-btn" data-copy="${esc(s.runId)}" data-copy-label="运行编号">${ICONS.copy}</button></dd>
              <dt>工程目录</dt><dd><code class="ell" title="${esc(s.projectDir)}">${esc(s.projectDir)}</code><button type="button" class="copy-btn" data-copy="${esc(s.projectDir)}" data-copy-label="工程目录">${ICONS.copy}</button></dd>
            </dl>
          </div>
        </aside>
      </div>

      <footer class="p1-foot">
        <div class="foot-grp">
          ${s.files.map(f => `<button type="button" class="u-btn sm" data-dl="${esc(f.file)}">${ICONS.download}${esc(f.label)} <span class="mono" style="color:var(--text-faint)">${esc(f.file)}</span></button>`).join("")}
        </div>
        <div class="foot-grp">
          <button type="button" class="u-btn sm" data-toast="已在资源管理器打开证据目录">${ICONS.folder}打开证据目录</button>
          <button type="button" class="u-btn solid sm" data-toast="已打开任务详情">${ICONS.external}查看任务</button>
        </div>
      </footer>
    `;
  }

  /* ========================================================================
     方案 2 · 导航分栏工作台（左 228px 导航栏 + 右零滚动宽屏内容区）
     ======================================================================== */
  function render2(s) {
    const vIco = s.tone === "bad" ? ICONS.alertCircle : s.tone === "info" ? ICONS.layers : ICONS.checkCircle;
    const passedCount = s.outcomes.filter(o => o.state === "passed").length;
    const maxMs = Math.max(...s.timings.map(t => t.ms), 1);

    let mainBody = "";
    if (state.p2Tab === "overview") {
      mainBody = `
        <div class="p2-rail-5" style="grid-template-columns:repeat(${s.outcomes.length},minmax(0,1fr))">
          ${s.outcomes.map(o => `<div class="p2-rail-cell ${o.state === "failed" ? "bad" : ""}">
            <span>${esc(o.label)}</span>
            <strong>${o.state === "failed" ? ICONS.alertCircle : ICONS.check}${esc(o.full)}</strong>
          </div>`).join("")}
        </div>

        ${(s.scopeNote || s.offlineNote) ? `
          <div class="callout ${s.tone === "bad" ? "bad" : ""}">
            ${s.tone === "bad" ? ICONS.alertCircle : ICONS.warn}
            <div>
              ${s.scopeNote ? `<span class="callout-lead">${esc(s.scopeNote)}</span>` : ""}
              ${s.offlineNote ? `<span class="callout-sub">${esc(s.offlineNote)}</span>` : ""}
            </div>
          </div>
        ` : ""}

        ${s.pictures.length ? `
          <div style="display:flex;flex-direction:column;gap:10px">
            <div style="display:flex;align-items:center;justify-content:space-between">
              <strong style="font-size:13px">${s.diagnosticPics ? "诊断画面" : "验收画面"} · ${s.pictures.length} 张</strong>
              ${s.pictures.length > 1 ? `<button type="button" class="u-btn sm" data-open-compare="0">${ICONS.compare}双图并排对比</button>` : ""}
            </div>
            <div class="p2-gallery-3">
              ${s.pictures.map((p, i) => `<button type="button" class="p2-pic-card" data-open-pic="${i}">
                <div class="p2-pic-canvas"><span class="p2-pic-idx">0${i + 1}</span><img src="${p.src}" alt="${esc(p.label)}"></div>
                <div class="p2-pic-meta"><strong>${esc(p.label)}${ICONS.expand}</strong><span>${esc(p.note)}</span></div>
              </button>`).join("")}
            </div>
          </div>
        ` : ""}

        <div class="p2-files">
          ${s.files.map(f => `<div class="p2-file-card">
            <div class="p2-ext">${esc(f.ext)}</div>
            <div style="flex:1;min-width:0"><strong style="display:block;font-size:12.5px">${esc(f.label)}</strong><span class="mono" style="font-size:11px;color:var(--text-faint)">${esc(f.file)} · ${esc(f.size)}</span></div>
            <button type="button" class="u-btn sm" data-dl="${esc(f.file)}">${ICONS.download}下载</button>
          </div>`).join("")}
        </div>
      `;
    } else if (state.p2Tab === "data") {
      mainBody = `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
          <div>
            <strong style="font-size:13.5px">检查 ${s.check ? s.check.index : 1} · <code style="color:var(--primary)">${esc(s.check ? s.check.entry : "无绑定检查")}</code></strong>
            <p style="font-size:11.5px;color:var(--text-dim);margin-top:2px">完整对比输入参数、预期文案与 Unity 实测渲染结果</p>
          </div>
          ${s.check ? `<div class="foot-grp">
            <button type="button" class="u-btn sm ${!state.p2OnlyBad ? "primary" : ""}" data-p2-filter="all">全部 (${s.check.total})</button>
            <button type="button" class="u-btn sm ${state.p2OnlyBad ? "primary" : ""}" data-p2-filter="bad">仅看异常 (${s.check.total - s.check.matched})</button>
          </div>` : ""}
        </div>
        <div class="p1-table-card">${renderObsTable(s.check, state.p2OnlyBad)}</div>
      `;
    } else if (state.p2Tab === "timing") {
      mainBody = `
        <div class="p1-kpis" style="grid-template-columns:repeat(4,minmax(0,1fr))">
          <div class="p1-kpi" style="background:var(--panel)"><span>申请时间</span><strong>${shortTime(s.queuedAt)}</strong></div>
          <div class="p1-kpi" style="background:var(--panel)"><span>开始执行</span><strong>${shortTime(s.startedAt)}</strong></div>
          <div class="p1-kpi" style="background:var(--panel)"><span>结束完成</span><strong>${shortTime(s.finishedAt)}</strong></div>
          <div class="p1-kpi" style="background:var(--panel)"><span>内存峰值</span><strong>${esc(s.peakMemory)}</strong></div>
        </div>
        <section class="p2-wf">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
            <strong>8 阶段耗时瀑布图</strong>
            <span class="mono" style="font-size:11.5px;color:var(--text-dim)">墙钟 ${esc(s.wallDuration)} · 纯测试 ${esc(s.testDuration)}</span>
          </div>
          ${s.timings.map(t => `<div class="p2-wf-row">
            <span style="color:var(--text-dim)">${esc(t.name)}</span>
            <div class="p2-wf-track"><div class="p2-wf-fill" style="width:${Math.max(2, t.ms / maxMs * 100).toFixed(1)}%;background:${t.color}"></div></div>
            <span class="p2-wf-val">${esc(t.text)}</span>
          </div>`).join("")}
        </section>
        <div class="p2-files">
          ${s.files.map(f => `<div class="p2-file-card">
            <div class="p2-ext">${esc(f.ext)}</div>
            <div style="flex:1;min-width:0"><strong style="display:block;font-size:12.5px">${esc(f.label)}</strong><span class="mono" style="font-size:11px;color:var(--text-faint)">${esc(f.file)} · ${esc(f.size)}</span></div>
            <button type="button" class="u-btn sm" data-dl="${esc(f.file)}">${ICONS.download}下载</button>
          </div>`).join("")}
        </div>
      `;
    } else {
      const envRows = [
        ["运行编号", s.runId],
        ["测试方法", s.method],
        ["提交版本", s.commit],
        ["执行方式", `${s.executionMode}（${s.executionShort}）`],
        ["Unity Editor", s.editorPath],
        ["工程目录", s.projectDir],
        ["证据目录", s.evidenceDir],
      ];
      mainBody = `
        <div class="p2-env-list">
          ${envRows.map(([k, v]) => `<div class="p2-env-row">
            <span class="p2-env-k">${esc(k)}</span>
            <span class="p2-env-v">${esc(v)}</span>
            <button type="button" class="copy-btn" data-copy="${esc(v)}" data-copy-label="${esc(k)}">${ICONS.copy}复制</button>
          </div>`).join("")}
        </div>
      `;
    }

    return `
      <div class="p2-shell">
        <aside class="p2-rail">
          <div class="p2-verdict ${s.tone}">
            <div class="p2-verdict-top">
              <span style="color:${s.tone === "bad" ? "var(--bad-ink)" : s.tone === "info" ? "var(--info)" : "var(--ok-ink)"}">${vIco}</span>
              <strong>${esc(s.verdict)}</strong>
            </div>
            <div class="p2-verdict-sub">${esc(s.executionShort)}</div>
            <div class="p2-verdict-meta">
              <span class="tag-pill ${s.tone}">${passedCount}/${s.outcomes.length} 项</span>
              <span class="tag-pill">${esc(s.wallDuration)}</span>
              <span class="tag-pill">${esc(s.peakMemory)}</span>
            </div>
          </div>

          <nav class="p2-nav" role="tablist" aria-label="报告分区">
            <button type="button" class="p2-nav-btn" role="tab" aria-selected="${state.p2Tab === "overview"}" data-p2-tab="overview">${ICONS.image}<span>总览与画面</span><span class="p2-nav-count">${s.pictures.length} 张</span></button>
            <button type="button" class="p2-nav-btn" role="tab" aria-selected="${state.p2Tab === "data"}" data-p2-tab="data">${ICONS.table}<span>数据与断言</span><span class="p2-nav-count">${s.check ? `${s.check.matched}/${s.check.total}` : "—"}</span></button>
            <button type="button" class="p2-nav-btn" role="tab" aria-selected="${state.p2Tab === "timing"}" data-p2-tab="timing">${ICONS.clock}<span>耗时与产物</span><span class="p2-nav-count">${esc(s.wallDuration)}</span></button>
            <button type="button" class="p2-nav-btn" role="tab" aria-selected="${state.p2Tab === "env"}" data-p2-tab="env">${ICONS.terminal}<span>环境与路径</span><span class="p2-nav-count">${esc(s.commit.slice(0, 7))}</span></button>
          </nav>

          <div class="p2-rail-foot">
            <button type="button" class="u-btn solid sm" data-toast="已打开所属任务">${ICONS.external}查看所属任务</button>
            <button type="button" class="u-btn sm" data-toast="已在资源管理器打开证据目录">${ICONS.folder}打开证据目录</button>
          </div>
        </aside>

        <section class="p2-main">
          <header class="p2-main-head">
            <div style="min-width:0">
              <div class="p1-sub" style="margin-bottom:3px">
                <strong style="color:var(--text)">${esc(s.project)}</strong><span>·</span><span>${esc(s.source)}</span>
                ${s.ephemeral ? '<span class="tag-pill warn">个人快照</span>' : ""}
                <span>·</span><span class="mono">${esc(s.queuedAt)}</span>
              </div>
              <h3>${esc(s.title)}</h3>
            </div>
            <button type="button" class="close-x" data-toast="独立面板关闭入口（Esc 同样可关闭）" aria-label="关闭">${ICONS.x}</button>
          </header>
          <div class="p2-main-body scroll">${mainBody}</div>
        </section>
      </div>
    `;
  }

  /* ========================================================================
     方案 3 · 瑞士双页质检报告（Broadsheet Dossier）
     ======================================================================== */
  function render3(s) {
    const m = splitMethod(s.method);
    return `
      <div class="p3-stripe ${s.tone}"></div>
      <header class="p3-head">
        <div style="min-width:0">
          <div class="p3-serial">VERIFICATION REPORT · RUN ${esc(s.runId.slice(0, 8))} · ${esc(s.project)} · ${esc(s.source)} · ${shortTime(s.queuedAt)}–${shortTime(s.finishedAt)}</div>
          <h3>${esc(s.title)}</h3>
        </div>
        <div class="foot-grp" style="flex:none">
          <span class="p3-stamp ${s.tone}">${esc(s.stamp)}</span>
          <button type="button" class="close-x" data-toast="独立面板关闭入口（Esc 同样可关闭）" aria-label="关闭">${ICONS.x}</button>
        </div>
      </header>

      <div class="p3-strip" style="grid-template-columns:repeat(${s.outcomes.length},minmax(0,1fr))">
        ${s.outcomes.map((o, i) => `<div class="p3-strip-cell ${o.state === "failed" ? "bad" : ""}">
          <span><i class="mono" style="font-style:normal;color:var(--text-faint);margin-right:5px">0${i + 1}</i>${esc(o.label)}</span>
          <strong>${esc(o.full)}</strong>
        </div>`).join("")}
      </div>

      <div class="p3-spread p3-shell">
        <div class="p3-col scroll">
          <div style="display:flex;flex-direction:column;gap:10px">
            <div class="p3-sec-head">
              <span class="p3-sec-tag">01 / VISUAL EVIDENCE (${s.pictures.length})</span>
              ${s.pictures.length > 1 ? `<button type="button" class="copy-btn" style="color:var(--primary)" data-open-compare="0">${ICONS.compare}并排对比</button>` : ""}
            </div>
            ${s.pictures.length ? `
              <div class="p3-plates">
                ${s.pictures.map((p, i) => `<button type="button" class="p3-plate" data-open-pic="${i}">
                  <img src="${p.src}" alt="${esc(p.label)}">
                  <span class="p3-plate-cap"><span>${esc(p.label)}</span><i>FIG.0${i + 1}</i></span>
                </button>`).join("")}
              </div>
            ` : '<p style="font-size:12px;color:var(--text-dim)">本轮复用既有证据，无新增截屏。</p>'}
          </div>

          <div style="display:flex;flex-direction:column;gap:10px">
            <div class="p3-sec-head">
              <span class="p3-sec-tag">02 / BINDING OBSERVATIONS · ${esc(s.check ? s.check.entry : "NONE")}</span>
              ${s.check ? `<span class="mono" style="font-size:11px;color:${s.check.matched < s.check.total ? "var(--bad-ink)" : "var(--ok-ink)"}">${s.check.matched}/${s.check.total} MATCHED</span>` : ""}
            </div>
            <div style="border:1px solid var(--border)">${renderObsTable(s.check)}</div>
          </div>
        </div>

        <div class="p3-col scroll">
          ${(s.scopeNote || s.offlineNote) ? `
            <div style="display:flex;flex-direction:column;gap:8px">
              <div class="p3-sec-head"><span class="p3-sec-tag">03 / SCOPE &amp; OFFLINE NOTES</span><span class="mono" style="font-size:11px;color:var(--text-dim)">${esc(s.executionShort)}</span></div>
              <div class="p3-marginalia ${s.tone === "bad" ? "bad" : ""}">
                ${s.scopeNote ? `<div><b>范围限定：</b>${esc(s.scopeNote)}</div>` : ""}
                ${s.offlineNote ? `<div>${esc(s.offlineNote)}</div>` : ""}
              </div>
            </div>
          ` : ""}

          <div style="display:flex;flex-direction:column;gap:10px">
            <div class="p3-sec-head"><span class="p3-sec-tag">04 / TIMING &amp; MEMORY TELEMETRY</span><span class="mono" style="font-size:11px;color:var(--text-faint)">${esc(s.queuedAt.split(" ")[0])}</span></div>
            <div class="p3-kpis">
              <div class="p3-kpi"><span>墙钟耗时</span><strong>${esc(s.wallDuration)}</strong></div>
              <div class="p3-kpi"><span>纯测试</span><strong>${esc(s.testDuration)}</strong></div>
              <div class="p3-kpi"><span>内存峰值</span><strong>${esc(s.peakMemory)}</strong></div>
            </div>
            ${renderTimingBar(s.timings)}
          </div>

          <div style="display:flex;flex-direction:column;gap:8px">
            <div class="p3-sec-head"><span class="p3-sec-tag">05 / TECHNICAL SPECIFICATION</span><span class="mono" style="font-size:11px;color:var(--text-faint)">${esc(s.editorVersion)}</span></div>
            <dl class="p3-specs">
              <dt>测试方法</dt><dd><span>${esc(m.cls)}.<b class="method-hi">${esc(m.fn)}</b></span><button type="button" class="copy-btn" data-copy="${esc(s.method)}" data-copy-label="测试方法">${ICONS.copy}</button></dd>
              <dt>提交哈希</dt><dd><span>${esc(s.commit)}</span><button type="button" class="copy-btn" data-copy="${esc(s.commit)}" data-copy-label="提交 SHA">${ICONS.copy}</button></dd>
              <dt>运行编号</dt><dd><span>${esc(s.runId)}</span><button type="button" class="copy-btn" data-copy="${esc(s.runId)}" data-copy-label="运行编号">${ICONS.copy}</button></dd>
              <dt>工程目录</dt><dd><span>${esc(s.projectDir)}</span><button type="button" class="copy-btn" data-copy="${esc(s.projectDir)}" data-copy-label="工程目录">${ICONS.copy}</button></dd>
              <dt>证据目录</dt><dd><span>${esc(s.evidenceDir)}</span><button type="button" class="copy-btn" data-copy="${esc(s.evidenceDir)}" data-copy-label="证据目录">${ICONS.copy}</button></dd>
            </dl>
          </div>
        </div>
      </div>

      <footer class="p3-foot">
        <div class="foot-grp">
          ${s.files.map(f => `<button type="button" class="u-btn ghost sm" style="color:var(--primary)" data-dl="${esc(f.file)}">${ICONS.download}<span class="mono">${esc(f.file)}</span> (${esc(f.label)})</button>`).join("")}
        </div>
        <div class="foot-grp">
          <button type="button" class="u-btn sm" data-toast="已打开证据目录">${ICONS.folder}证据目录</button>
          <button type="button" class="u-btn primary sm" data-toast="已跳转至任务">查看任务</button>
        </div>
      </footer>
    `;
  }

  /* ========================================================================
     方案 4 · Bento 宽屏驾驶舱（12 栅格一屏全览）
     ======================================================================== */
  function render4(s) {
    const m = splitMethod(s.method);
    const vIco = s.tone === "bad" ? ICONS.alertCircle : s.tone === "info" ? ICONS.layers : ICONS.checkCircle;
    return `
      <header class="p4-head">
        <div class="p4-head-left">
          <span class="tag-pill ${s.tone}">${vIco}${esc(s.result)}</span>
          <strong style="white-space:nowrap">${esc(s.project)}</strong>
          <span style="color:var(--text-faint)">·</span>
          <h3 title="${esc(s.title)}">${esc(s.title)}</h3>
          ${s.ephemeral ? '<span class="tag-pill warn">个人快照</span>' : ""}
        </div>
        <button type="button" class="close-x" data-toast="独立面板关闭入口（Esc 同样可关闭）" aria-label="关闭">${ICONS.x}</button>
      </header>

      <div class="scroll">
        <div class="p4-grid">
          <!-- Row 1: 6 + 3 + 3 -->
          <section class="bento bento-hero ${s.tone} span-6">
            <div>
              <div style="display:flex;align-items:center;gap:8px;margin-bottom:3px">
                <span style="color:${s.tone === "bad" ? "var(--bad-ink)" : s.tone === "info" ? "var(--info)" : "var(--ok-ink)"}">${vIco}</span>
                <strong style="font-size:15.5px">${esc(s.verdict)}</strong>
              </div>
              <p class="bento-kpi-sub">${esc(s.executionShort)} · ${shortTime(s.queuedAt)} → ${shortTime(s.finishedAt)}</p>
            </div>
            <div class="bento-pills">
              ${s.outcomes.map(o => `<span class="bento-pill ${o.state === "failed" ? "bad" : ""}">
                ${o.state === "failed" ? ICONS.alertCircle : ICONS.check}<span>${esc(o.short)} ${esc(o.value)}</span>
              </span>`).join("")}
            </div>
          </section>

          <section class="bento span-3">
            <div class="bento-head"><span style="font-size:11.5px;color:var(--text-faint)">墙钟耗时</span>${ICONS.clock}</div>
            <div class="bento-kpi-val">${esc(s.wallDuration)}</div>
            <div class="bento-kpi-sub">测试 ${esc(s.testDuration)} · Editor ${esc((s.timings.find(t => t.name === "Editor") || { text: "跳过" }).text)}</div>
          </section>

          <section class="bento span-3">
            <div class="bento-head"><span style="font-size:11.5px;color:var(--text-faint)">内存峰值</span>${ICONS.cpu}</div>
            <div class="bento-kpi-val">${esc(s.peakMemory)}</div>
            <div class="bento-kpi-sub">${esc(s.executionMode)}</div>
          </section>

          <!-- Row 2: 7 (Visual Gallery + Timing) + 5 (Notice + Binding Data Table) -->
          <section class="bento span-7">
            <div class="bento-head">
              <strong>${s.pictures.length ? `${s.diagnosticPics ? "诊断画面" : "验收画面"} · ${s.pictures.length} 张` : "阶段耗时与产物"}</strong>
              <div class="foot-grp">
                ${s.pictures.length > 1 ? `<button type="button" class="u-btn sm" data-open-compare="0">${ICONS.compare}并排对比</button>` : ""}
                ${s.files.map(f => `<button type="button" class="u-btn ghost sm" data-dl="${esc(f.file)}">${ICONS.download}${esc(f.label)}</button>`).join("")}
              </div>
            </div>
            ${s.pictures.length ? `
              <div class="p2-gallery-3">
                ${s.pictures.map((p, i) => `<button type="button" class="p2-pic-card" data-open-pic="${i}">
                  <div class="p2-pic-canvas"><span class="p2-pic-idx">0${i + 1}</span><img src="${p.src}" alt="${esc(p.label)}"></div>
                  <div class="p2-pic-meta"><strong>${esc(p.label)}${ICONS.expand}</strong></div>
                </button>`).join("")}
              </div>
            ` : ""}
            <div style="padding-top:6px;border-top:1px solid var(--divider);display:flex;flex-direction:column;gap:8px">
              ${renderTimingBar(s.timings)}
            </div>
          </section>

          <section class="bento span-5" style="gap:9px">
            ${(s.scopeNote || s.offlineNote) ? `
              <div class="callout ${s.tone === "bad" ? "bad" : ""}" style="padding:8px 10px">
                ${s.tone === "bad" ? ICONS.alertCircle : ICONS.warn}
                <div>
                  ${s.scopeNote ? `<span class="callout-lead">${esc(s.scopeNote)}</span>` : ""}
                  ${s.offlineNote ? `<span class="callout-sub">${esc(s.offlineNote)}</span>` : ""}
                </div>
              </div>
            ` : ""}
            <div class="bento-head">
              <strong>绑定数据 · <code style="font-weight:500;color:var(--text-dim)">${esc(s.check ? s.check.entry : "无")}</code></strong>
              ${s.check ? `<span class="tag-pill ${s.check.matched < s.check.total ? "bad" : "ok"}">${s.check.matched}/${s.check.total}</span>` : ""}
            </div>
            <div class="scroll" style="max-height:192px;border:1px solid var(--border);border-radius:9px">
              ${renderObsTable(s.check)}
            </div>
          </section>

          <!-- Row 3: 12 (Quick-copy environment bar) -->
          <section class="bento span-12">
            <div class="bento-head">
              <strong>运行环境与路径</strong>
              <button type="button" class="copy-btn" style="color:var(--primary)" data-p4-paths="1">${state.p4PathsOpen ? "收起完整路径" : "展开完整路径（3 项）"}</button>
            </div>
            <div class="bento-chips">
              <button type="button" class="bento-chip" data-copy="${esc(s.method)}" data-copy-label="测试方法"><span>方法</span><b>${esc(m.short)}</b>${ICONS.copy}</button>
              <button type="button" class="bento-chip" data-copy="${esc(s.commit)}" data-copy-label="版本 SHA"><span>SHA</span><b>${esc(s.commit.slice(0, 8))}</b>${ICONS.copy}</button>
              <button type="button" class="bento-chip" data-copy="${esc(s.editorPath)}" data-copy-label="Editor 路径"><b>${esc(s.editorVersion)}</b>${ICONS.copy}</button>
              <button type="button" class="bento-chip" data-copy="${esc(s.runId)}" data-copy-label="运行编号"><span>RUN</span><b>${esc(s.runId.slice(0, 8))}</b>${ICONS.copy}</button>
            </div>
            ${state.p4PathsOpen ? `
              <div class="p2-env-list" style="margin-top:4px">
                <div class="p2-env-row"><span class="p2-env-k">工程目录</span><span class="p2-env-v">${esc(s.projectDir)}</span><button type="button" class="copy-btn" data-copy="${esc(s.projectDir)}" data-copy-label="工程目录">${ICONS.copy}复制</button></div>
                <div class="p2-env-row"><span class="p2-env-k">Editor 路径</span><span class="p2-env-v">${esc(s.editorPath)}</span><button type="button" class="copy-btn" data-copy="${esc(s.editorPath)}" data-copy-label="Editor 路径">${ICONS.copy}复制</button></div>
                <div class="p2-env-row"><span class="p2-env-k">证据目录</span><span class="p2-env-v">${esc(s.evidenceDir)}</span><button type="button" class="copy-btn" data-copy="${esc(s.evidenceDir)}" data-copy-label="证据目录">${ICONS.copy}复制</button></div>
              </div>
            ` : ""}
          </section>
        </div>
      </div>

      <footer class="p4-foot">
        <span style="font-size:11.5px;color:var(--text-dim)">点击任意画面可放大或双图对比 · 点击环境胶囊即可复制</span>
        <div class="foot-grp">
          <button type="button" class="u-btn sm" data-toast="已打开证据目录">${ICONS.folder}打开证据目录</button>
          <button type="button" class="u-btn solid sm" data-toast="已打开任务详情">${ICONS.external}查看任务</button>
        </div>
      </footer>
    `;
  }

  /* ========================================================================
     方案 5 · 横向流水线检视台（顶部 4 步交互步进条 + 下方双栏联动主舞台）
     ======================================================================== */
  function render5(s) {
    const m = splitMethod(s.method);
    const prepT = s.timings.filter(t => t.group === "prep");
    const runT = s.timings.filter(t => t.group === "run");
    const verT = s.timings.filter(t => t.group === "verify");
    const fmtG = arr => { const sum = arr.reduce((a, b) => a + b.ms, 0); return !sum ? "跳过" : sum >= 1000 ? `${(sum / 1000).toFixed(sum >= 10000 ? 0 : 1)}s` : `${sum}ms`; };

    const steps = [
      { idx: 0, title: "1. 预检与同步", sub: s.offlineNote && s.tone !== "bad" ? "离线部分覆盖" : "工作树已就绪", dur: fmtG(prepT), tone: s.offlineNote ? (s.tone === "bad" ? "bad" : "warn") : "ok" },
      { idx: 1, title: "2. Unity 后台执行", sub: s.pid ? `复用常驻 PID ${s.pid}` : "复用证据跳过", dur: fmtG(runT), tone: s.tone },
      { idx: 2, title: "3. 画面与数据核验", sub: s.pictures.length ? `${s.pictures.length} 张画面 · ${s.check ? `${s.check.matched}/${s.check.total}` : "通过"}` : "无新增画面", dur: fmtG(verT), tone: s.check && s.check.matched < s.check.total ? "bad" : "ok" },
      { idx: 3, title: "4. 恢复与路径归档", sub: s.ephemeral ? "个人快照 · 保留进程" : s.processKeep, dur: "通过", tone: "ok" },
    ];
    const step = steps[state.p5Step] || steps[2];

    let stageHtml = "";
    if (state.p5Step === 0) {
      stageHtml = `
        <div><strong style="font-size:14px">阶段 1 · 准备与离线预检</strong><p style="font-size:12px;color:var(--text-dim);margin-top:2px">提交 <code>${esc(s.commit.slice(0, 10))}</code> 在进入 Unity 队列前的预检与工作树同步详情</p></div>
        ${s.offlineNote ? `<div class="callout ${s.tone === "bad" ? "bad" : ""}">${s.tone === "bad" ? ICONS.alertCircle : ICONS.warn}<div><span class="callout-lead">预检说明</span><span class="callout-sub">${esc(s.offlineNote)}</span></div></div>` : ""}
        <div class="p2-wf">
          <strong style="font-size:12px">本阶段子耗时（共 ${fmtG(prepT)}）</strong>
          ${prepT.map(t => `<div class="p2-wf-row"><span>${esc(t.name)}</span><div class="p2-wf-track"><div class="p2-wf-fill" style="width:${Math.max(4, t.ms / (Math.max(...prepT.map(x => x.ms), 1)) * 100).toFixed(1)}%;background:${t.color}"></div></div><span class="p2-wf-val">${esc(t.text)}</span></div>`).join("")}
        </div>
        <div class="p2-env-list">
          <div class="p2-env-row"><span class="p2-env-k">提交哈希</span><span class="p2-env-v">${esc(s.commit)}</span><button type="button" class="copy-btn" data-copy="${esc(s.commit)}" data-copy-label="版本 SHA">${ICONS.copy}复制</button></div>
          <div class="p2-env-row"><span class="p2-env-k">工程目录</span><span class="p2-env-v">${esc(s.projectDir)}</span><button type="button" class="copy-btn" data-copy="${esc(s.projectDir)}" data-copy-label="工程目录">${ICONS.copy}复制</button></div>
        </div>
      `;
    } else if (state.p5Step === 1) {
      stageHtml = `
        <div><strong style="font-size:14px">阶段 2 · Unity 后台执行</strong><p style="font-size:12px;color:var(--text-dim);margin-top:2px">${esc(s.editorVersion)} · ${esc(s.executionShort)}</p></div>
        <div class="p1-kpis">
          <div class="p1-kpi" style="background:var(--panel)"><span>Editor 耗时</span><strong>${esc((s.timings.find(t => t.name === "Editor") || { text: "跳过" }).text)}</strong></div>
          <div class="p1-kpi" style="background:var(--panel)"><span>纯测试执行</span><strong>${esc(s.testDuration)}</strong></div>
          <div class="p1-kpi" style="background:var(--panel)"><span>内存峰值</span><strong>${esc(s.peakMemory)}</strong></div>
        </div>
        <div class="p2-env-list">
          <div class="p2-env-row"><span class="p2-env-k">测试入口</span><span class="p2-env-v">${esc(m.ns)}.${esc(m.cls)}.<b class="method-hi">${esc(m.fn)}</b></span><button type="button" class="copy-btn" data-copy="${esc(s.method)}" data-copy-label="测试方法">${ICONS.copy}复制</button></div>
          <div class="p2-env-row"><span class="p2-env-k">Editor 路径</span><span class="p2-env-v">${esc(s.editorPath)}</span><button type="button" class="copy-btn" data-copy="${esc(s.editorPath)}" data-copy-label="Editor 路径">${ICONS.copy}复制</button></div>
        </div>
        <div class="p2-files">
          ${s.files.map(f => `<div class="p2-file-card"><div class="p2-ext">${esc(f.ext)}</div><div style="flex:1;min-width:0"><strong style="display:block;font-size:12.5px">${esc(f.label)}</strong><span class="mono" style="font-size:11px;color:var(--text-faint)">${esc(f.file)} · ${esc(f.size)}</span></div><button type="button" class="u-btn sm" data-dl="${esc(f.file)}">${ICONS.download}下载</button></div>`).join("")}
        </div>
      `;
    } else if (state.p5Step === 2) {
      stageHtml = `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
          <div><strong style="font-size:14px">阶段 3 · 画面取证与数据核验</strong><p style="font-size:12px;color:var(--text-dim);margin-top:2px">点击任意截图可全屏放大或双图并排对照</p></div>
          ${s.pictures.length > 1 ? `<button type="button" class="u-btn sm" data-open-compare="0">${ICONS.compare}双图对比</button>` : ""}
        </div>
        ${s.pictures.length ? `
          <div class="p2-gallery-3">
            ${s.pictures.map((p, i) => `<button type="button" class="p2-pic-card" data-open-pic="${i}">
              <div class="p2-pic-canvas"><span class="p2-pic-idx">0${i + 1}</span><img src="${p.src}" alt="${esc(p.label)}"></div>
              <div class="p2-pic-meta"><strong>${esc(p.label)}${ICONS.expand}</strong></div>
            </button>`).join("")}
          </div>
        ` : '<div class="callout info"><span>本轮复用既有证据，无新增画面。</span></div>'}
        <div class="p1-table-card">
          <div class="p1-table-head"><strong>${esc(s.check ? `检查 ${s.check.index} · ${s.check.entry}` : "数据核验")}</strong>${s.check ? `<span class="tag-pill ${s.check.matched < s.check.total ? "bad" : "ok"}">${s.check.matched}/${s.check.total} 匹配</span>` : ""}</div>
          ${renderObsTable(s.check)}
        </div>
      `;
    } else {
      stageHtml = `
        <div><strong style="font-size:14px">阶段 4 · 环境恢复与证据归档</strong><p style="font-size:12px;color:var(--text-dim);margin-top:2px">运行结束后工作树状态已核对，常驻进程按策略处理</p></div>
        ${s.scopeNote ? `<div class="callout">${ICONS.warn}<div><span class="callout-lead">证据使用范围</span><span class="callout-sub">${esc(s.scopeNote)}</span></div></div>` : ""}
        <div class="p2-env-list">
          <div class="p2-env-row"><span class="p2-env-k">运行编号</span><span class="p2-env-v">${esc(s.runId)}</span><button type="button" class="copy-btn" data-copy="${esc(s.runId)}" data-copy-label="运行编号">${ICONS.copy}复制</button></div>
          <div class="p2-env-row"><span class="p2-env-k">时间跨度</span><span class="p2-env-v">${esc(s.queuedAt)} → ${esc(s.startedAt)} → ${esc(s.finishedAt)}</span><span></span></div>
          <div class="p2-env-row"><span class="p2-env-k">证据目录</span><span class="p2-env-v">${esc(s.evidenceDir)}</span><button type="button" class="copy-btn" data-copy="${esc(s.evidenceDir)}" data-copy-label="证据目录">${ICONS.copy}复制</button></div>
          <div class="p2-env-row"><span class="p2-env-k">工程目录</span><span class="p2-env-v">${esc(s.projectDir)}</span><button type="button" class="copy-btn" data-copy="${esc(s.projectDir)}" data-copy-label="工程目录">${ICONS.copy}复制</button></div>
        </div>
      `;
    }

    return `
      <header class="p5-head">
        <div style="min-width:0;display:flex;align-items:center;gap:10px">
          <span class="tag-pill ${s.tone}">${esc(s.verdict)}</span>
          <h3 title="${esc(s.title)}">${esc(s.title)}</h3>
        </div>
        <div class="foot-grp" style="flex:none">
          <span class="mono" style="font-size:11.5px;color:var(--text-dim)">${shortTime(s.queuedAt)} → ${shortTime(s.finishedAt)} (${esc(s.wallDuration)})</span>
          <button type="button" class="close-x" data-toast="独立面板关闭入口（Esc 同样可关闭）" aria-label="关闭">${ICONS.x}</button>
        </div>
      </header>

      <nav class="p5-stepper" role="tablist" aria-label="验收执行流水线">
        ${steps.map(st => `<button type="button" class="p5-step-btn" role="tab" aria-selected="${state.p5Step === st.idx}" data-p5-step="${st.idx}">
          <div class="p5-step-top">
            <span class="p5-step-dot ${st.tone}">${st.tone === "bad" ? ICONS.x : st.tone === "warn" ? ICONS.info : ICONS.check}</span>
            <span class="p5-step-dur">${esc(st.dur)}</span>
          </div>
          <strong>${esc(st.title)}</strong>
          <small>${esc(st.sub)}</small>
        </button>`).join("")}
      </nav>

      <div class="p5-body">
        <section class="p5-stage scroll">${stageHtml}</section>
        <aside class="p5-aside scroll">
          <strong style="font-size:12px;color:var(--text-dim)">本次运行总览</strong>
          <div class="p1-box">
            ${s.outcomes.map(o => `<div class="p1-check-row ${o.state === "failed" ? "bad" : ""}">
              ${o.state === "failed" ? ICONS.alertCircle : ICONS.checkCircle}
              <span>${esc(o.label)}</span>
              <strong>${esc(o.full)}</strong>
            </div>`).join("")}
          </div>
          <div class="p1-box" style="padding:10px 12px;display:flex;flex-direction:column;gap:8px">
            <div style="display:flex;justify-content:space-between;font-size:11.5px"><span style="color:var(--text-dim)">全流程耗时分布</span><strong class="mono">${esc(s.peakMemory)}</strong></div>
            ${renderTimingBar(s.timings)}
          </div>
          ${s.scopeNote ? `<div class="callout" style="padding:8px 10px">${ICONS.warn}<span class="callout-sub" style="color:var(--warn-ink)">${esc(s.scopeNote)}</span></div>` : ""}
          <div class="foot-grp">
            ${s.files.map(f => `<button type="button" class="u-btn sm" style="flex:1" data-dl="${esc(f.file)}">${ICONS.download}${esc(f.label)}</button>`).join("")}
          </div>
        </aside>
      </div>

      <footer class="p1-foot">
        <div class="foot-grp">
          <button type="button" class="u-btn sm" ${state.p5Step === 0 ? "disabled" : ""} data-p5-step="${Math.max(0, state.p5Step - 1)}">${ICONS.chevronLeft}上一阶段</button>
          <button type="button" class="u-btn sm" ${state.p5Step === 3 ? "disabled" : ""} data-p5-step="${Math.min(3, state.p5Step + 1)}">下一阶段${ICONS.chevronRight}</button>
          <span style="font-size:11.5px;color:var(--text-faint);margin-left:4px">当前：${esc(step.title)}</span>
        </div>
        <div class="foot-grp">
          <button type="button" class="u-btn sm" data-toast="已打开证据目录">${ICONS.folder}证据目录</button>
          <button type="button" class="u-btn solid sm" data-toast="已打开所属任务">${ICONS.external}查看任务</button>
        </div>
      </footer>
    `;
  }

  /* ---------- 主渲染与事件 ---------- */
  function renderTopBar() {
    $("#ver-tabs").innerHTML = VERSIONS.map(v => `<button type="button" class="proto-tab" role="tab" aria-selected="${state.version === v.id}" data-ver="${v.id}"><span class="tab-key">${v.key}</span><span>${v.name}</span></button>`).join("");
    const sel = $("#scenario-sel");
    if (!sel.options.length) sel.innerHTML = SCENARIOS.map(s => `<option value="${s.id}">${esc(s.label)}</option>`).join("");
    sel.value = state.scenario;
    $("#theme-btn").innerHTML = state.theme === "dark" ? ICONS.sun : ICONS.moon;

    const ver = VERSIONS.find(v => v.id === state.version) || VERSIONS[0];
    $("#ribbon-badge").textContent = `方案 ${ver.key}`;
    $("#ribbon-title").textContent = `${ver.name}（${ver.subtitle}）`;
    $("#ribbon-desc").textContent = ver.desc;
    $("#ribbon-chips").innerHTML = ver.chips.map(c => `<span class="ribbon-chip">${esc(c)}</span>`).join("");
    $("#foot-status").textContent = `独立居中面板 1080×740 · ${state.theme === "dark" ? "碳黑翡翠青深色" : "清爽浅色"}`;
  }

  function renderPanel() {
    const s = curScenario();
    const renderers = { "1": render1, "2": render2, "3": render3, "4": render4, "5": render5 };
    const mount = $("#panel-mount");
    mount.className = `panel-shell ver-${state.version}`;
    mount.innerHTML = (renderers[state.version] || render1)(s);
  }

  function renderAll() {
    document.documentElement.dataset.theme = state.theme;
    renderTopBar();
    renderPanel();
  }

  function openLightbox(index, compareMode = false) {
    const pics = curScenario().pictures;
    if (!pics.length) return;
    state.lbIndex = index;
    state.lbPinned = compareMode && pics.length > 1 ? index : null;
    if (compareMode && pics.length > 1) state.lbIndex = (index + 1) % pics.length;
    updateLightbox();
    const dlg = $("#lightbox");
    if (!dlg.open) dlg.showModal();
  }
  function updateLightbox() {
    const pics = curScenario().pictures;
    if (!pics.length) return;
    const cur = pics[state.lbIndex] || pics[0];
    const isCmp = state.lbPinned !== null && pics.length > 1;
    $("#lb-title").textContent = isCmp ? `并排对比 · 固定「${pics[state.lbPinned].label}」与「${cur.label}」` : `${cur.label} — ${cur.note || ""}`;
    $("#lb-counter").textContent = `${state.lbIndex + 1} / ${pics.length}`;
    const cmpBtn = $("#lb-compare");
    cmpBtn.hidden = pics.length < 2;
    cmpBtn.setAttribute("aria-pressed", String(isCmp));
    cmpBtn.textContent = isCmp ? "返回单图" : "并排对比";
    $("#lb-canvas").innerHTML = isCmp
      ? `<div class="lb-pair"><figure><img src="${pics[state.lbPinned].src}" alt="${esc(pics[state.lbPinned].label)}"><figcaption>0${state.lbPinned + 1} · ${esc(pics[state.lbPinned].label)}</figcaption></figure><figure><img src="${cur.src}" alt="${esc(cur.label)}"><figcaption>0${state.lbIndex + 1} · ${esc(cur.label)}</figcaption></figure></div>`
      : `<img src="${cur.src}" alt="${esc(cur.label)}">`;
  }
  function shiftLightbox(delta) {
    const pics = curScenario().pictures;
    if (pics.length < 2) return;
    let next = (state.lbIndex + pics.length + delta) % pics.length;
    if (state.lbPinned !== null && next === state.lbPinned && pics.length > 2) next = (next + pics.length + delta) % pics.length;
    state.lbIndex = next;
    updateLightbox();
  }

  document.addEventListener("click", e => {
    const ver = e.target.closest("[data-ver]");
    if (ver) { state.version = ver.dataset.ver; renderAll(); return; }
    const copyEl = e.target.closest("[data-copy]");
    if (copyEl) { e.preventDefault(); copyText(copyEl.dataset.copy, copyEl.dataset.copyLabel); return; }
    const picBtn = e.target.closest("[data-open-pic]");
    if (picBtn) { openLightbox(Number(picBtn.dataset.openPic) || 0, false); return; }
    const cmpBtn = e.target.closest("[data-open-compare]");
    if (cmpBtn) { openLightbox(Number(cmpBtn.dataset.openCompare) || 0, true); return; }
    const dl = e.target.closest("[data-dl]");
    if (dl) { e.preventDefault(); showToast(`已触发下载：${dl.dataset.dl}`); return; }
    const toastEl = e.target.closest("[data-toast]");
    if (toastEl) { showToast(toastEl.dataset.toast); return; }

    const p1Pic = e.target.closest("[data-p1-pic]");
    if (p1Pic) { state.p1Pic = Number(p1Pic.dataset.p1Pic) || 0; renderPanel(); return; }
    if (e.target.closest("[data-p1-compare]")) { state.p1Compare = !state.p1Compare; renderPanel(); return; }
    const p2Tab = e.target.closest("[data-p2-tab]");
    if (p2Tab) { state.p2Tab = p2Tab.dataset.p2Tab; renderPanel(); return; }
    const p2Filter = e.target.closest("[data-p2-filter]");
    if (p2Filter) { state.p2OnlyBad = p2Filter.dataset.p2Filter === "bad"; renderPanel(); return; }
    if (e.target.closest("[data-p4-paths]")) { state.p4PathsOpen = !state.p4PathsOpen; renderPanel(); return; }
    const p5Step = e.target.closest("[data-p5-step]");
    if (p5Step && !p5Step.disabled) { state.p5Step = Number(p5Step.dataset.p5Step); renderPanel(); return; }
  });

  $("#scenario-sel").addEventListener("change", e => {
    state.scenario = e.target.value;
    state.p1Pic = 0; state.p1Compare = false; state.p2OnlyBad = false;
    state.p5Step = state.scenario === "reused-light" ? 0 : 2;
    renderAll();
  });
  $("#theme-btn").addEventListener("click", () => { state.theme = state.theme === "dark" ? "light" : "dark"; renderAll(); });

  $("#lb-close").addEventListener("click", () => $("#lightbox").close());
  $("#lightbox").addEventListener("click", e => { if (e.target === $("#lightbox")) $("#lightbox").close(); });
  $("#lb-prev").addEventListener("click", () => shiftLightbox(-1));
  $("#lb-next").addEventListener("click", () => shiftLightbox(1));
  $("#lb-compare").addEventListener("click", () => {
    const pics = curScenario().pictures;
    if (pics.length < 2) return;
    if (state.lbPinned !== null) state.lbPinned = null;
    else { state.lbPinned = state.lbIndex; state.lbIndex = (state.lbIndex + 1) % pics.length; }
    updateLightbox();
  });
  $("#lb-download").addEventListener("click", () => {
    const cur = curScenario().pictures[state.lbIndex];
    if (cur) showToast(`已保存验收原图：${cur.label}.png`);
  });

  window.addEventListener("keydown", e => {
    if (e.target.matches("input, select, textarea")) return;
    if ($("#lightbox").open) {
      if (e.key === "ArrowLeft") { e.preventDefault(); shiftLightbox(-1); }
      if (e.key === "ArrowRight") { e.preventDefault(); shiftLightbox(1); }
      return;
    }
    const k = e.key.toLowerCase();
    if (["1", "2", "3", "4", "5"].includes(k) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      state.version = k;
      renderAll();
    } else if (k === "t" && !e.ctrlKey && !e.metaKey) {
      state.theme = state.theme === "dark" ? "light" : "dark";
      renderAll();
    }
  });

  renderAll();
})();
