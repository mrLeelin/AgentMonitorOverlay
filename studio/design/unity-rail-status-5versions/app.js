(() => {
  const ICONS = {
    box: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg>',
    team: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><polyline points="16 11 18 13 22 9"/></svg>',
    board: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="9" y1="4" x2="9" y2="20"/><line x1="15" y1="4" x2="15" y2="20"/></svg>',
    folder: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9L9.6 3.9A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>',
    topic: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4h14v16l-7-4-7 4Z"/></svg>',
    gear: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6.9 1.5h2.2l.4 1.8 1.2.5 1.6-1 1.5 1.5-1 1.6.5 1.2 1.8.4v2.2l-1.8.4-.5 1.2 1 1.6-1.5 1.5-1.6-1-1.2.5-.4 1.8H6.9l-.4-1.8-1.2-.5-1.6 1-1.5-1.5 1-1.6-.5-1.2-1.8-.4V6.9l1.8-.4.5-1.2-1-1.6 1.5-1.5 1.6 1 1.2-.5Z"/><circle cx="8" cy="8" r="2.2"/></svg>',
    foldRight: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="2"/><line x1="6" y1="2.5" x2="6" y2="13.5"/><path d="M8.5 6.2 10.7 8 8.5 9.8"/></svg>',
    foldLeft: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="2"/><line x1="6" y1="2.5" x2="6" y2="13.5"/><path d="M10.5 6.2 8.3 8l2.2 1.8"/></svg>',
    sun: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>',
    moon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
    pause: '<svg viewBox="0 0 16 16" aria-hidden="true"><line x1="6" y1="3.5" x2="6" y2="12.5"/><line x1="10" y1="3.5" x2="10" y2="12.5"/></svg>',
    play: '<svg viewBox="0 0 16 16" aria-hidden="true"><polygon points="5 3.2 13 8 5 12.8 5 3.2" fill="currentColor" stroke="none"/></svg>',
    cog: '<svg class="spin" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="2.6"/><path d="M8 2v2M8 12v2M2 8h2M12 8h2M3.8 3.8l1.4 1.4M10.8 10.8l1.4 1.4M12.2 3.8l-1.4 1.4M5.2 10.8l-1.4 1.4"/></svg>',
    eye: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.8 8s2.3-4.2 6.2-4.2S14.2 8 14.2 8s-2.3 4.2-6.2 4.2S1.8 8 1.8 8Z"/><circle cx="8" cy="8" r="1.9" fill="currentColor" stroke="none"/></svg>',
  };

  /** 5 版彻底差异化的设计方案定义 */
  const VERSIONS = [
    {
      id: "a",
      key: "A",
      name: "同源光环",
      subtitle: "Bot 视觉家族统一版",
      desc: "与上方机器人头像共用「微框 + 状态光环 + 悬停 Dock 浮签」体系：静态细环=常驻就绪，旋转青绿弧=运行中，虚线+⏸=暂停，琥珀脉冲+!=等待处理。",
      chips: ["与 Bot 零违和", "动静区分就绪/运行", "悬停滑出 Dock 浮签", "右上排队数"],
      clickMode: "dock-or-settings",
      specs: [
        { title: "视觉语言", items: ["<strong>常驻就绪：</strong>静态低噪翠绿细环（不转）", "<strong>运行中：</strong>1.3s 顺滑旋转光弧 + 微 Bloom", "<strong>暂停 vs 阻塞：</strong>虚线环+⏸ 彻底区别于琥珀脉冲+!"] },
        { title: "交互方式", items: ["<strong>悬停：</strong>右侧滑出与 Bot 同款的 Dock 浮签，读阶段、内存与当前任务", "<strong>点击：</strong>直达「设置 → Unity 验收」（不增加额外层级）"] },
        { title: "最适合", items: ["追求整条左栏视觉高度统一的场景", "已经习惯看上方 Bot 光环判断忙闲的用户"] },
      ],
    },
    {
      id: "b",
      key: "B",
      name: "语义立方体",
      subtitle: "Icon-Native 变形 + 速控浮层",
      desc: "不套外环，让立方体自身变形承载语义（虚线空壳=未启动、实心内核=常驻、右下角阶段微标 ⚙/▶/◎=正在跑什么）；点击像 Host 绿点一样弹右侧速控面板。",
      chips: ["立方体自身表意", "右下阶段微标", "点击弹右侧速控卡", "不打断当前页面"],
      clickMode: "popover",
      specs: [
        { title: "图标语义", items: ["<strong>未启动：</strong>虚线空心线框（未实例化）", "<strong>常驻就绪：</strong>实线立方体 + 静态翡翠中心核", "<strong>运行中：</strong>脉冲核心 + 右下 ⚙编译 / ▶实测 / ◎核验微标"] },
        { title: "交互方式", items: ["<strong>悬停：</strong>轻量工具提示", "<strong>点击：</strong>弹出 312px 速控浮层，可就地暂停、释放、确认改用后台，无需离开看板/对话"] },
        { title: "最适合", items: ["想要极简轮廓但一眼看清具体阶段（编译/Play/画面）", "高频需要点「暂停 / 改用后台 / 释放」的用户"] },
      ],
    },
    {
      id: "c",
      key: "C",
      name: "遥测微仪",
      subtitle: "内存水位 + CPU 读数一目了然",
      desc: "把收起态升级为 38×44px 精密微型仪表块：不用悬停就能扫出常驻内存（4.6G）、运行负载（64%）与底部动态进度水位条；点击展开 15 分钟双曲线遥测卡。",
      chips: ["免悬停读内存/CPU", "贴底水位/流光条", "15 分钟实时曲线", "工程监控质感"],
      clickMode: "popover-metrics",
      specs: [
        { title: "读数编码", items: ["<strong>常驻就绪：</strong>直接显示常驻内存（如 4.6G）+ 静态水位槽", "<strong>运行中：</strong>切换为 CPU 占比（64%）+ 流动青绿光泽条", "<strong>异常/待处理：</strong>高对比文字（待定 / ERR）+ 满槽警示"] },
        { title: "交互方式", items: ["<strong>点击：</strong>展开遥测浮层，展示 15 分钟内存 & CPU Sparkline、PID 与一键释放"] },
        { title: "最适合", items: ["特别在意 Unity 后台内存与 CPU 占用的开发者", "希望不移鼠标就能确认常驻实例吃掉多少 GB"] },
      ],
    },
    {
      id: "d",
      key: "D",
      name: "侧缘灯柱",
      subtitle: "极简低噪 · 专注零打扰",
      desc: "借鉴 Linear / Arc 的左边缘状态灯柱：常驻就绪时退回沉稳浅白立方体 + 10px 静态电源小灯柱（不再一坨绿抢视线）；仅运行、等待处理与异常才拉长灯柱主动显性。",
      chips: ["平时极致克制", "左缘 3px 电源灯柱", "悬停胶囊带快捷按钮", "降噪首选"],
      clickMode: "dock-pill",
      specs: [
        { title: "分级显性", items: ["<strong>常驻就绪：</strong>10px 静态小绿柱，图标保持中性白（消除绿块视觉噪音）", "<strong>运行中：</strong>24px 垂直流光灯柱 + 柔翡翠微底", "<strong>等待处理：</strong>28px 琥珀灯柱 + ! 徽标强制吸引注意"] },
        { title: "交互方式", items: ["<strong>悬停：</strong>右侧滑出单行清爽胶囊；遇到待确认改用后台时，胶囊自带「改用后台」一键按钮", "<strong>点击：</strong>直达 Unity 控制台"] },
        { title: "最适合", items: ["讨厌侧栏常驻闪烁或强绿刺激视线的专注型用户", "希望「没事隐身、有事一眼跳出来」"] },
      ],
    },
    {
      id: "e",
      key: "E",
      name: "融合底座舱",
      subtitle: "Unity × Host 基础设施一体化",
      desc: "直击截图里「上面绿块 + 下面绿点」孤立撞车的痛点：将 Unity 与 Host 收纳进统一的系统底座舱，Unity 用横条电源灯、Host 用圆点几何区分，点击一个双栏浮层管全部后台。",
      chips: ["正面解决截图撞车", "横灯条 vs 圆点区分", "双栏统一后台浮层", "展开态成底座卡"],
      clickMode: "popover-pod",
      specs: [
        { title: "几何区分", items: ["<strong>Unity 上槽：</strong>立方体 + 底部 14px 电源横灯条（静亮=常驻，扫动=运行，虚线=暂停）", "<strong>Host 下槽：</strong>保留圆形绿点，上下收入同一圆角小舱，主次与归属一目了然"] },
        { title: "交互方式", items: ["<strong>点击任一槽：</strong>展开统一「本机后台」双栏浮层，顶部秒切 Unity 引擎 / Host 与额度"] },
        { title: "最适合", items: ["觉得截图中两个绿图标孤零零叠在一起很割裂的用户", "想把所有本机后台状态收口成一个秩序感强的系统区"] },
      ],
    },
  ];

  /** 10 个完全对应后端协议的真实状态（含 3 种运行子阶段） */
  const STATES = [
    {
      id: "idle",
      base: "idle",
      legacyTone: "ok",
      name: "常驻就绪",
      code: "idle",
      stage: "常驻就绪",
      legacyStage: "常驻就绪",
      shortVal: "4.6G",
      memGb: 4.6,
      memPct: 38,
      cpu: 1.2,
      pid: 81116,
      defaultQueue: 0,
      uptime: "已常驻 42 分 · 完成 3 轮",
      project: "JellybeanUnity",
      task: null,
      note: "编辑器热着待命，未执行任务。接到新验收可秒级复用，无需冷启动。",
      collideTag: "原版与运行中撞车",
      legacyPain: "静态绿块（与「正在跑 PlayMode」100% 相同）",
      colorVar: "var(--st-idle-text)",
      dotVar: "var(--st-idle)",
    },
    {
      id: "busy-play",
      base: "busy",
      subMode: "play",
      legacyTone: "ok",
      name: "PlayMode 验收中",
      code: "busy",
      stage: "PlayMode 中",
      legacyStage: "运行中",
      shortVal: "64%",
      memGb: 7.7,
      memPct: 68,
      cpu: 64,
      pid: 81116,
      defaultQueue: 2,
      uptime: "已运行 26s",
      project: "JellybeanUnity",
      task: "个人快照 · 物品格数量缩写 K/M 阈值校验",
      note: "正在隔离工程内运行 PlayMode 用例，同时队列还有任务等待；原版收起态既看不出在跑也看不到排队数。",
      collideTag: "原版与常驻撞车+丢排队",
      legacyPain: "静态绿块（看不出在跑，且 2 项排队完全隐藏）",
      colorVar: "var(--st-ok-bright)",
      dotVar: "var(--st-ok-bright)",
    },
    {
      id: "busy-compile",
      base: "busy",
      subMode: "compile",
      legacyTone: "ok",
      name: "后台编译中",
      code: "busy",
      stage: "编译中",
      legacyStage: "编译中",
      shortVal: "78%",
      memGb: 6.9,
      memPct: 60,
      cpu: 78,
      pid: 81116,
      defaultQueue: 1,
      uptime: "已编译 14s",
      project: "JellybeanUnity",
      task: "团队工单 TALUO-38 · 域重载与程序集编译",
      note: "CPU 峰值阶段，正在编译修改后的 C# 脚本程序集。",
      collideTag: "原版与常驻撞车",
      legacyPain: "静态绿块（高 CPU 占用无感知）",
      colorVar: "var(--st-ok-bright)",
      dotVar: "var(--st-ok-bright)",
    },
    {
      id: "busy-visual",
      base: "busy",
      subMode: "visual",
      legacyTone: "ok",
      name: "核验画面证据",
      code: "busy",
      stage: "核验画面",
      legacyStage: "核验画面",
      shortVal: "32%",
      memGb: 7.4,
      memPct: 64,
      cpu: 32,
      pid: 81116,
      defaultQueue: 0,
      uptime: "已运行 31s · 3 帧",
      project: "JellybeanUnity",
      task: "团队工单 TALUO-38 · 采集首次显示/刷新/重开画面",
      note: "正在捕获多步骤画面帧并核对 UI 渲染与数据绑定。",
      collideTag: "原版与常驻撞车",
      legacyPain: "静态绿块（无法感知正在截帧核验）",
      colorVar: "var(--st-ok-bright)",
      dotVar: "var(--st-ok-bright)",
    },
    {
      id: "blocked",
      base: "blocked",
      legacyTone: "warn",
      name: "等待处理",
      code: "blocked",
      stage: "等待确认后台",
      legacyStage: "等待选择验收方式",
      shortVal: "待定",
      memGb: 4.6,
      memPct: 38,
      cpu: 0.8,
      pid: 81116,
      defaultQueue: 1,
      uptime: "等待确认 3 分 · 需要操作",
      project: "JellybeanUnity",
      task: "原工程正在 Play 中，是否本次改用后台隔离工程？",
      note: "必须由人点一下确认才能继续（或常驻连续 3 次恢复失败需重试），需要最高优先级提醒。",
      collideTag: "原版与暂停撞车",
      legacyPain: "静态黄块（与手动「已暂停」一模一样，容易忽略）",
      colorVar: "var(--st-warn-text)",
      dotVar: "var(--st-warn)",
    },
    {
      id: "paused",
      base: "paused",
      legacyTone: "warn",
      name: "已暂停接单",
      code: "paused",
      stage: "已暂停接单",
      legacyStage: "已暂停接单",
      shortVal: "暂停",
      memGb: 0,
      memPct: 0,
      cpu: 0,
      pid: null,
      defaultQueue: 1,
      uptime: "手动暂停 · 1 项排队挂起",
      project: "JellybeanUnity",
      task: "恢复接单前不会自动启动后台 Unity",
      note: "用户主动按下的安全暂停，属于预期内静默态，不应该像「等待处理」一样焦虑闪烁。",
      collideTag: "原版与阻塞撞车",
      legacyPain: "静态黄块（看不出是主动暂停还是卡住报错）",
      colorVar: "var(--st-warn-text)",
      dotVar: "var(--st-pause-accent)",
    },
    {
      id: "starting",
      base: "starting",
      legacyTone: "brand",
      name: "常驻预热中",
      code: "starting",
      stage: "常驻预热中",
      legacyStage: "常驻预热中",
      shortVal: "预热",
      memGb: 2.4,
      memPct: 22,
      cpu: 41,
      pid: 81116,
      defaultQueue: 0,
      uptime: "正在连接 Pipeline · 18 秒",
      project: "JellybeanUnity",
      task: "正在核对隔离验收树并等待 Editor 就绪",
      note: "正在启动 Unity 进程或准备验收树/首次导入工程，处于过渡态。",
      collideTag: "原版与释放撞车",
      legacyPain: "静态蓝块（无过渡动效，且与「正在释放」相同）",
      colorVar: "var(--st-brand-text)",
      dotVar: "var(--st-brand)",
    },
    {
      id: "stopping",
      base: "stopping",
      legacyTone: "brand",
      name: "正在释放进程",
      code: "stopping",
      stage: "正在释放",
      legacyStage: "正在释放",
      shortVal: "释放",
      memGb: 5.1,
      memPct: 44,
      cpu: 9,
      pid: 81116,
      defaultQueue: 0,
      uptime: "正在安全退出 PID 81116",
      project: "JellybeanUnity",
      task: "等待收尾并归还约 5.1 GB 内存",
      note: "正在优雅关闭编辑器并释放内存锁，马上回到未启动态。",
      collideTag: "原版与预热撞车",
      legacyPain: "静态蓝块（分不清正在开机还是正在关机）",
      colorVar: "var(--st-stop-text)",
      dotVar: "var(--st-stop)",
    },
    {
      id: "error",
      base: "error",
      legacyTone: "bad",
      name: "异常 / 状态过期",
      code: "error",
      stage: "环境异常",
      legacyStage: "异常",
      shortVal: "ERR",
      memGb: 0,
      memPct: 0,
      cpu: 0,
      pid: null,
      defaultQueue: 0,
      uptime: "19:58:12 意外退出",
      project: "JellybeanUnity",
      task: "后台 Unity 初始化超时或编译环境损坏，请检查日志",
      note: "出现不可自愈错误或接口失联，需要明确红标警示。",
      collideTag: null,
      legacyPain: "静态红块（收起态无感叹号强化，无快捷重试入口）",
      colorVar: "var(--st-bad-text)",
      dotVar: "var(--st-bad)",
    },
    {
      id: "off",
      base: "off",
      legacyTone: "",
      name: "未启动",
      code: "off",
      stage: "验收记录",
      legacyStage: "验收记录",
      shortVal: "OFF",
      memGb: 0,
      memPct: 0,
      cpu: 0,
      pid: null,
      defaultQueue: 0,
      uptime: "未运行 · 历史 12 条验收记录",
      project: "JellybeanUnity",
      task: null,
      note: "未开启常驻且无运行中任务，0 内存占用；保留入口查看历史验收记录。",
      collideTag: null,
      legacyPain: "静态灰块（正常，但入口语义偏弱）",
      colorVar: "var(--text-dim)",
      dotVar: "var(--st-off)",
    },
  ];

  const byId = (arr, id) => arr.find((x) => x.id === id) || arr[0];

  /* 运行态 */
  const params = new URLSearchParams(location.search);
  const initVer = ["a", "b", "c", "d", "e"].includes((params.get("v") || "").toLowerCase())
    ? params.get("v").toLowerCase()
    : "a";

  const app = {
    version: initVer,
    stateId: "busy-play",
    compare: true,
    collapsed: true,
    theme: "dark",
    reducedMotion: false,
    standbyOn: true,
    queueOverride: null, // null -> use state's defaultQueue
    tourTimer: null,
    floatMode: null, // null | { kind: 'dock' | 'popover', podTab?: 'unity' | 'host', pinned?: boolean }
  };

  /* DOM refs */
  const $ = (id) => document.getElementById(id);
  const verTabs = $("ver-tabs");
  const compareBtn = $("compare-btn");
  const railBtn = $("rail-btn");
  const wideBtn = $("wide-btn");
  const tourBtn = $("tour-btn");
  const motionBtn = $("motion-btn");
  const themeBtn = $("theme-btn");
  const workspace = $("workspace");
  const legacyCol = $("legacy-col");
  const legacyFrame = $("legacy-frame");
  const nextFrame = $("next-frame");
  const stateMatrix = $("state-matrix");
  const specGrid = $("spec-grid");
  const floatLayer = $("float-layer");
  const toastHost = $("toast-host");

  function currentState() {
    const base = byId(STATES, app.stateId);
    const waiting = app.queueOverride !== null ? app.queueOverride : base.defaultQueue;
    const stage = base.base === "idle" && !app.standbyOn ? "空闲可复用" : base.stage;
    return { ...base, waiting, stage };
  }

  function formatMem(gb) {
    return gb > 0 ? gb.toFixed(1) + " GB" : "";
  }
  function formatMemShort(gb) {
    return gb > 0 ? gb.toFixed(1) + "G" : "";
  }

  function showToast(msg) {
    const el = document.createElement("div");
    el.className = "toast-item";
    el.textContent = msg;
    toastHost.appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity 180ms";
      setTimeout(() => el.remove(), 200);
    }, 2400);
  }

  /* ========================================================================
     方案 B 多态语义立方体 SVG 生成器
     ======================================================================== */
  function renderSemanticCube(st) {
    const base = st.base;
    if (base === "off") {
      return `<svg class="ub-cube" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" stroke-dasharray="2.6 2.4" opacity="0.82"/>
        <path d="m3.5 7.2 8.5 4.8 8.5-4.8M12 21.5V12" stroke-dasharray="2 2.4" opacity="0.52"/>
      </svg>`;
    }
    if (base === "idle") {
      return `<svg class="ub-cube" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/>
        <path d="m3.3 7 8.7 5 8.7-5M12 22V12" opacity="0.5"/>
        <polygon points="12 8.4 15.2 10.3 12 12.2 8.8 10.3" fill="currentColor" stroke="none" opacity="0.9"/>
      </svg>`;
    }
    if (base === "starting") {
      return `<svg class="ub-cube" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" stroke-dasharray="3 2" opacity="0.72"/>
        <path class="ub-fill-rise" d="M3.5 12.5 12 17.3l8.5-4.8V16a1.8 1.8 0 0 1-.9 1.56l-6.7 3.8a1.8 1.8 0 0 1-1.8 0l-6.7-3.8A1.8 1.8 0 0 1 3.5 16Z" fill="currentColor" stroke="none" opacity="0.48"/>
        <path d="M12 22V12"/>
      </svg>`;
    }
    if (base === "busy") {
      return `<svg class="ub-cube" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" stroke-width="1.85"/>
        <path d="m3.3 7 8.7 5 8.7-5M12 22V12" opacity="0.55"/>
        <polygon class="ub-core-busy" points="12 6.8 16.4 9.4 16.4 14.5 12 17.1 7.6 14.5 7.6 9.4" fill="currentColor" stroke="none" opacity="0.34"/>
        <circle class="ub-core-busy" cx="12" cy="12" r="2.2" fill="currentColor" stroke="none"/>
      </svg>`;
    }
    if (base === "paused") {
      return `<svg class="ub-cube" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" opacity="0.72"/>
        <path d="m3.3 7 8.7 5 8.7-5M12 22V12" opacity="0.4"/>
      </svg>`;
    }
    if (base === "blocked") {
      return `<svg class="ub-cube" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" stroke-width="1.85"/>
        <path d="m3.3 7 8.7 5 8.7-5M12 22V12" opacity="0.45"/>
        <path d="M12 6.4 17 9.3 12 12.2 7 9.3Z" fill="currentColor" stroke="none" opacity="0.35"/>
      </svg>`;
    }
    if (base === "stopping") {
      return `<svg class="ub-cube ub-stop-fade" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" stroke-dasharray="4 2"/>
        <path d="m3.3 7 8.7 5 8.7-5M12 22V12" opacity="0.45"/>
      </svg>`;
    }
    /* error */
    return `<svg class="ub-cube" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M20.5 7.7 13 3.4a2 2 0 0 0-2 0L3.5 7.7A2 2 0 0 0 2.5 9.4v5.2a2 2 0 0 0 1 1.7l7.5 4.3a2 2 0 0 0 2 0l7.5-4.3" stroke-width="1.85"/>
      <path d="m3.5 7.8 8.5 4.7 4-2.3M12 21V12.5" opacity="0.5"/>
      <path d="m14.5 11.5 5 5M19.5 11.5l-5 5" stroke-width="2"/>
    </svg>`;
  }

  function busyStageBadgeHtml(st) {
    if (st.base !== "busy") return "";
    const icon = st.subMode === "compile" ? ICONS.cog : st.subMode === "visual" ? ICONS.eye : ICONS.play;
    return `<span class="u-sub-badge stage" aria-hidden="true">${icon}</span>`;
  }

  function cornerBadgesHtml(st, { showStage = false, showPause = true } = {}) {
    let html = "";
    const hasAlert = st.base === "blocked" || st.base === "error";
    if (st.base === "blocked") html += `<span class="u-alert-pip warn" aria-hidden="true">!</span>`;
    if (st.base === "error") html += `<span class="u-alert-pip bad" aria-hidden="true">×</span>`;
    if (st.waiting > 0) {
      const cls = st.base === "paused" || st.base === "blocked" ? "is-warn" : "";
      const pos = hasAlert ? "is-left" : "";
      const txt = st.waiting > 9 ? "9+" : String(st.waiting);
      html += `<span class="u-q-pip ${cls} ${pos}" aria-hidden="true">${txt}</span>`;
    }
    if (showPause && st.base === "paused") {
      html += `<span class="u-sub-badge pause" aria-hidden="true">${ICONS.pause}</span>`;
    } else if (showStage && st.base === "busy") {
      html += busyStageBadgeHtml(st);
    }
    return html;
  }

  /* ========================================================================
     各版收起态 (48px) 控件 HTML 渲染
     ======================================================================== */
  function renderUnityRailControl(ver, st, interactive = true) {
    const tag = interactive ? "button" : "div";
    const typeAttr = interactive ? `type="button"` : "";
    const attr = interactive ? `data-unity-trigger="1" data-ver="${ver}"` : "";
    const title = `后台 Unity · ${st.stage}${st.memGb ? " · 内存 " + formatMem(st.memGb) : ""}${st.waiting ? " · 排队 " + st.waiting + " 项" : ""}`;

    if (ver === "legacy") {
      return `<${tag} ${typeAttr} class="nav-rail-btn u-legacy-rail" data-tone="${st.legacyTone}" title="${title}" aria-label="${title}" ${attr}>
        ${ICONS.box}
      </${tag}>`;
    }

    if (ver === "a") {
      return `<${tag} ${typeAttr} class="nav-rail-btn ua-rail" data-st="${st.base}" aria-label="${title}" ${attr}>
        <span class="ua-ring-wrap" aria-hidden="true">
          <span class="ua-ring-bloom"></span>
          <span class="ua-ring"></span>
        </span>
        <span class="ua-frame" aria-hidden="true">${ICONS.box}</span>
        ${cornerBadgesHtml(st)}
      </${tag}>`;
    }

    if (ver === "b") {
      return `<${tag} ${typeAttr} class="nav-rail-btn ub-rail" data-st="${st.base}" title="${title}" aria-label="${title}" ${attr}>
        ${renderSemanticCube(st)}
        ${cornerBadgesHtml(st, { showStage: true })}
      </${tag}>`;
    }

    if (ver === "c") {
      const val = st.base === "idle" && !app.standbyOn ? "空闲" : st.shortVal;
      const fillPct = st.base === "idle" ? st.memPct : st.base === "busy" ? Math.max(24, st.cpu) : 0;
      const meterStyle = st.base === "idle" || st.base === "busy" ? `style="width:${fillPct}%"` : "";
      return `<${tag} ${typeAttr} class="uc-rail" data-st="${st.base}" title="${title}" aria-label="${title}" ${attr}>
        <span class="uc-rail-icon" aria-hidden="true">${ICONS.box}</span>
        <span class="uc-rail-val">${val}</span>
        <span class="uc-meter" aria-hidden="true"><span class="uc-meter-fill" ${meterStyle}></span></span>
        ${cornerBadgesHtml(st, { showPause: false })}
      </${tag}>`;
    }

    if (ver === "d") {
      const liveDot = st.base === "busy" && st.waiting === 0 ? `<span class="ud-live-dot" aria-hidden="true"></span>` : "";
      return `<div class="ud-rail-wrap" data-st="${st.base}">
        <span class="ud-blade" aria-hidden="true"></span>
        <${tag} ${typeAttr} class="nav-rail-btn ud-rail" aria-label="${title}" ${attr}>
          ${ICONS.box}
          ${liveDot}
          ${cornerBadgesHtml(st)}
        </${tag}>
      </div>`;
    }

    /* ver === "e"：Unity × Host 基础设施融合舱 */
    return `<div class="ue-pod" role="group" aria-label="本机后台基础设施">
      <${tag} ${typeAttr} class="ue-slot-unity" data-st="${st.base}" title="${title}" aria-label="${title}" ${attr}>
        ${ICONS.box}
        <span class="ue-led" aria-hidden="true"><i></i></span>
        ${cornerBadgesHtml(st)}
      </${tag}>
      <div class="ue-pod-div" aria-hidden="true"></div>
      <${tag} ${typeAttr} class="ue-slot-host" title="Host 运行中 · 点击查看额度与余额" aria-label="Host 运行中" ${interactive ? `data-host-pod="1"` : ""}>
        <span class="dot" aria-hidden="true"></span>
      </${tag}>
    </div>`;
  }

  /* ========================================================================
     各版展开态 (224px) 控件 HTML 渲染
     ======================================================================== */
  function renderUnityExpandedControl(ver, st, interactive = true) {
    const tag = interactive ? "button" : "div";
    const typeAttr = interactive ? `type="button"` : "";
    const attr = interactive ? `data-unity-trigger="1" data-ver="${ver}"` : "";
    const mem = formatMemShort(st.memGb);

    if (ver === "legacy") {
      return `<${tag} ${typeAttr} class="u-legacy-exp" data-tone="${st.legacyTone}" ${attr}>
        ${ICONS.box}
        <strong>Unity</strong>
        <span>${st.legacyStage}</span>
        ${mem ? `<small>${mem}</small>` : ""}
        ${st.waiting > 0 ? `<b>${st.waiting}</b>` : ""}
      </${tag}>`;
    }

    if (ver === "a") {
      return `<${tag} ${typeAttr} class="ua-exp" data-st="${st.base}" ${attr}>
        <span class="ua-exp-orb ua-rail" data-st="${st.base}" aria-hidden="true">
          <span class="ua-ring"></span>
          <span class="ua-frame">${ICONS.box}</span>
        </span>
        <span class="ua-exp-copy">
          <span class="ua-exp-top">
            <strong>Unity</strong>
            <span class="ua-exp-stage" style="color:${st.colorVar}">${st.stage}</span>
          </span>
        </span>
        ${mem ? `<span class="ua-exp-meta">${mem}</span>` : ""}
        ${st.waiting > 0 ? `<span class="ua-exp-q">+${st.waiting}</span>` : ""}
      </${tag}>`;
    }

    if (ver === "b") {
      const showSub = st.base === "busy" || st.base === "blocked" || st.base === "error";
      return `<${tag} ${typeAttr} class="ub-exp" data-st="${st.base}" ${attr}>
        <span class="ub-exp-icon" style="color:${st.colorVar}" aria-hidden="true">
          ${renderSemanticCube(st)}
          ${st.base === "paused" ? `<span class="u-sub-badge pause">${ICONS.pause}</span>` : busyStageBadgeHtml(st)}
        </span>
        <span class="ub-exp-body">
          <span class="ub-exp-line1">
            <strong>Unity</strong>
            <span style="color:${st.colorVar}">${st.stage}</span>
            ${mem ? `<small>${mem}</small>` : ""}
            ${st.waiting > 0 ? `<span class="ua-exp-q">${st.waiting}</span>` : ""}
          </span>
          ${showSub && st.task ? `<span class="ub-exp-line2">${st.task}</span>` : ""}
        </span>
      </${tag}>`;
    }

    if (ver === "c") {
      const cpuBarColor = st.base === "busy" ? "var(--st-ok-bright)" : st.base === "starting" ? "var(--st-brand)" : "var(--border-strong)";
      const memBarColor = st.base === "error" ? "var(--st-bad)" : st.base === "blocked" ? "var(--st-warn)" : "var(--st-ok)";
      return `<${tag} ${typeAttr} class="uc-exp" data-st="${st.base}" ${attr}>
        <span class="uc-exp-top" style="color:${st.colorVar}">
          ${ICONS.box}
          <strong>Unity</strong>
          <span class="uc-stage">${st.stage}</span>
          ${st.waiting > 0 ? `<span class="ua-exp-q">${st.waiting}</span>` : `<span class="uc-exp-nums">${mem || "0G"}</span>`}
        </span>
        <span class="uc-exp-bars" aria-hidden="true">
          <span class="uc-bar-slot"><span>MEM</span><span class="uc-bar-track"><i style="width:${st.memPct}%;background:${memBarColor}"></i></span></span>
          <span class="uc-bar-slot"><span>CPU</span><span class="uc-bar-track"><i style="width:${Math.min(100, st.cpu)}%;background:${cpuBarColor}"></i></span></span>
        </span>
      </${tag}>`;
    }

    if (ver === "d") {
      return `<${tag} ${typeAttr} class="ud-exp" data-st="${st.base}" ${attr}>
        <span class="ud-blade" aria-hidden="true"></span>
        <span class="u-ico" style="color:${st.colorVar}">${ICONS.box}</span>
        <strong>Unity</strong>
        <span class="u-stg" style="color:${st.colorVar}">${st.stage}</span>
        ${mem ? `<small>${mem}</small>` : ""}
        ${st.waiting > 0 ? `<span class="ua-exp-q">${st.waiting}</span>` : ""}
      </${tag}>`;
    }

    /* ver === "e"：一体化后台底座卡 */
    return `<div class="ue-exp-card">
      <${tag} ${typeAttr} class="ue-exp-unity" data-st="${st.base}" ${attr}>
        <span class="u-ico" style="color:${st.colorVar}">${ICONS.box}</span>
        <strong>Unity</strong>
        <span class="u-stg" style="color:${st.colorVar}">${st.stage}</span>
        ${mem ? `<small>${mem}</small>` : ""}
        ${st.waiting > 0 ? `<span class="ua-exp-q">${st.waiting}</span>` : ""}
      </${tag}>
      <${tag} ${typeAttr} class="ue-exp-host" ${interactive ? `data-host-pod="1"` : ""}>
        <span class="dot" aria-hidden="true"></span>
        <span>Host 运行中</span>
        <small>剩 74%</small>
      </${tag}>
    </div>`;
  }

  /* ========================================================================
     拟真完整 AMO Studio 左侧栏框架（支持收起 48px 与展开 224px）
     ======================================================================== */
  function renderStudioFrame(ver, st) {
    const isPod = ver === "e";
    if (app.collapsed) {
      return `
        <nav class="studio-rail-shell is-collapsed" aria-label="模拟 AMO 左栏">
          <button type="button" class="nav-rail-btn" title="团队任务" tabindex="-1">${ICONS.team}<span class="nav-rail-pip red">3</span></button>
          <button type="button" class="nav-rail-btn is-active" title="全部任务" tabindex="-1">${ICONS.board}<span class="nav-rail-pip">12</span></button>
          <div class="nav-rail-sep"></div>
          <button type="button" class="nav-rail-btn" title="切换项目" tabindex="-1">${ICONS.folder}</button>
          <button type="button" class="nav-rail-btn" title="切换专题" tabindex="-1">${ICONS.topic}</button>
          <div class="nav-rail-sep"></div>
          <div class="mock-bot-btn" title="小企鹅 · 工作中">
            <span class="mock-bot-ring working" aria-hidden="true"></span>
            <span class="mock-bot-av b1">企</span>
          </div>
          <div class="mock-bot-btn" title="小海龟 · 需要你">
            <span class="mock-bot-ring help" aria-hidden="true"></span>
            <span class="mock-bot-av b2">龟</span>
          </div>
          <span class="nav-rail-spacer"></span>
          <div class="nav-rail-foot">
            ${renderUnityRailControl(ver, st, true)}
            ${isPod ? "" : `<button type="button" class="nav-rail-host" title="Host 运行中 · 点击查看额度与余额" tabindex="-1"><span class="dot" aria-hidden="true"></span></button>`}
            <button type="button" class="nav-rail-btn" title="设置" tabindex="-1">${ICONS.gear}</button>
          </div>
          <div class="nav-rail-bottom">
            <button type="button" class="nav-rail-btn" title="展开左栏" data-toggle-rail="1">${ICONS.foldRight}</button>
          </div>
        </nav>
        <div class="studio-canvas-mock" aria-hidden="true">
          <div class="mock-topbar"><span class="mock-tab active">看板</span><span class="mock-tab">画布</span></div>
          <div class="mock-card"><span class="mock-card-line"></span><span class="mock-card-line short"></span></div>
          <div class="mock-card"><span class="mock-card-line" style="width:68%"></span><span class="mock-card-line short"></span></div>
          <div class="mock-callout">
            <strong>${ver === "legacy" ? "当前痛点" : "状态读数"}</strong>
            ${ver === "legacy" ? st.legacyPain : `${st.stage}${st.memGb ? " · " + formatMem(st.memGb) : ""}${st.waiting ? " · 排队 " + st.waiting : ""}`}
          </div>
        </div>
      `;
    }

    return `
      <nav class="studio-rail-shell is-expanded" aria-label="模拟 AMO 展开左栏">
        <div class="exp-top">
          <div class="exp-row">${ICONS.team}<span>团队任务</span><span class="exp-cnt" style="color:#f87171">3</span></div>
          <div class="exp-row active">${ICONS.board}<span>全部任务</span><span class="exp-cnt">12</span></div>
        </div>
        <div class="exp-sec-head">项目</div>
        <div class="exp-top">
          <div class="exp-row">${ICONS.folder}<span>JellybeanUnity</span></div>
          <div class="exp-row">${ICONS.folder}<span>AmoStudio</span></div>
        </div>
        <div class="exp-sec-head">机器人</div>
        <div class="exp-bot-row"><span class="mock-bot-av b1" style="width:18px;height:18px;font-size:10px">企</span><span>小企鹅</span><small>工作中</small></div>
        <div class="exp-bot-row"><span class="mock-bot-av b2" style="width:18px;height:18px;font-size:10px">龟</span><span>小海龟</span><small style="color:var(--attention)">需要你</small></div>
        <span class="nav-rail-spacer"></span>
        ${renderUnityExpandedControl(ver, st, true)}
        ${isPod ? "" : `<div class="exp-foot-host"><span class="dot"></span><span>Host 运行中</span><small>剩 74%</small></div>`}
        <div class="exp-bottom">
          <span class="exp-bottom-btn">${ICONS.gear}<span>设置</span></span>
          <button type="button" class="nav-rail-btn" style="width:28px;height:28px" title="收起左栏" data-toggle-rail="1">${ICONS.foldLeft}</button>
        </div>
      </nav>
    `;
  }

  /* ========================================================================
     浮签 & 速控 Popover 渲染与定位
     ======================================================================== */
  function hideFloat() {
    app.floatMode = null;
    floatLayer.innerHTML = "";
  }

  function anchorPosition(el, kind) {
    const r = el.getBoundingClientRect();
    const left = Math.min(window.innerWidth - 324, Math.round(r.right + 10));
    if (kind === "dock") {
      return { left, top: Math.round(r.top + r.height / 2) };
    }
    const bottom = Math.max(14, Math.round(window.innerHeight - r.bottom - 12));
    return { left, bottom };
  }

  function sparklineSvg(st) {
    const memPts = st.base === "off" || st.base === "paused" || st.base === "error"
      ? [44, 44, 44, 44, 44, 44, 44, 44, 44, 44, 44, 44]
      : st.base === "idle"
      ? [29, 28, 28, 29, 28, 28, 28, 28, 29, 28, 28, 28]
      : st.base === "starting"
      ? [44, 43, 40, 37, 35, 34, 33, 32, 31, 30, 29, 28]
      : [28, 26, 22, 18, 16, 14, 15, 13, 12, 13, 12, 12];
    const cpuPts = st.base === "busy"
      ? [40, 32, 20, 14, 10, 18, 12, 9, 15, 11, 13, 12]
      : st.base === "starting"
      ? [42, 38, 28, 22, 26, 19, 24, 21, 23, 20, 22, 24]
      : [43, 43, 42, 43, 43, 42, 43, 43, 43, 42, 43, 43];
    const toPath = (arr) => arr.map((y, i) => `${i === 0 ? "M" : "L"}${(i * 23.6).toFixed(1)},${y}`).join(" ");
    return `<svg class="u-spark-svg" viewBox="0 0 260 48" preserveAspectRatio="none" aria-hidden="true">
      <line x1="0" y1="16" x2="260" y2="16" stroke="var(--divider)" stroke-dasharray="2 3" stroke-width="1"/>
      <line x1="0" y1="32" x2="260" y2="32" stroke="var(--divider)" stroke-dasharray="2 3" stroke-width="1"/>
      <path d="${toPath(memPts)}" stroke="var(--st-ok)" stroke-width="1.8" fill="none"/>
      <path d="${toPath(cpuPts)}" stroke="var(--st-brand)" stroke-width="1.5" fill="none" opacity="0.85"/>
    </svg>`;
  }

  function showFloat(el, kind, opts = {}) {
    const st = currentState();
    const ver = app.version;
    app.floatMode = { kind, podTab: opts.podTab || "unity", pinned: !!opts.pinned };
    const pos = anchorPosition(el, kind);

    if (kind === "dock") {
      if (ver === "d") {
        floatLayer.innerHTML = `<div class="u-dock-pill is-pill-d" style="left:${pos.left}px;top:${pos.top}px;border-color:color-mix(in srgb, ${st.dotVar} 45%, var(--border-strong))">
          <i style="width:7px;height:7px;border-radius:50%;background:${st.dotVar};flex:none"></i>
          <strong style="font-size:12px">后台 Unity</strong>
          <span style="font-size:11.5px;font-weight:600;color:${st.colorVar}">${st.stage}</span>
          ${st.memGb ? `<span style="font-family:var(--font-mono);font-size:11px;color:var(--text-dim)">${formatMem(st.memGb)}</span>` : ""}
          ${st.waiting > 0 ? `<span style="font-family:var(--font-mono);font-size:11px;color:var(--text-dim)">排队 ${st.waiting}</span>` : ""}
          ${st.base === "blocked" ? `<button type="button" class="u-dock-cta" data-pop-act="use-bg">改用后台</button>` : ""}
        </div>`;
      } else {
        floatLayer.innerHTML = `<div class="u-dock-pill" style="left:${pos.left}px;top:${pos.top}px;border-left-color:${st.dotVar}">
          <div class="u-dock-top">
            <strong>后台 Unity</strong>
            <span class="u-dock-state" style="color:${st.colorVar}">${st.stage}</span>
          </div>
          <div class="u-dock-meta">
            <span>${st.project}</span>
            ${st.memGb ? `<span>${formatMem(st.memGb)}</span>` : `<span>未占用内存</span>`}
            ${st.cpu > 0 ? `<span>CPU ${st.cpu}%</span>` : ""}
            ${st.waiting > 0 ? `<span>排队 ${st.waiting}</span>` : ""}
          </div>
          ${st.task ? `<div class="u-dock-task">${st.task}</div>` : `<div class="u-dock-task" style="color:var(--text-dim)">${st.uptime} · 点击打开控制台</div>`}
        </div>`;
      }
      bindFloatActions();
      return;
    }

    /* 快捷控制台 Popover (B / C / E 均可真实交互) */
    const podTab = app.floatMode.podTab;
    const isPod = ver === "e";
    const showMetrics = ver === "c";

    const hostBody = `
      <div class="u-pop-head">
        <div class="u-pop-head-left">
          <div class="u-pop-head-title"><i style="width:7px;height:7px;border-radius:50%;background:var(--running)"></i><span>Host 运行中</span></div>
          <div class="u-pop-head-sub">本地工作台后台服务 · 实时连接</div>
        </div>
        <span class="u-pop-pill" style="background:var(--st-ok-bg);color:var(--st-ok-text)">在线</span>
      </div>
      <div class="u-pop-body">
        <div class="u-pop-task">
          <strong>Claude 订阅（主账号）</strong>
          <span>5 小时窗口 剩 74% · 2h 14m 后重置</span>
        </div>
        <div class="u-pop-task">
          <strong>Codex 订阅</strong>
          <span>周窗口 剩 88% · 4d 6h 后重置</span>
        </div>
        <div class="u-pop-task">
          <strong>DeepSeek API 余额</strong>
          <span>¥ 88.10</span>
        </div>
      </div>
      <div class="u-pop-foot">
        <button type="button" class="u-pop-btn" data-pop-act="refresh-quota">刷新额度</button>
        <button type="button" class="u-pop-link" data-pop-act="open-settings">打开设置 →</button>
      </div>
    `;

    const pillBg = st.base === "error" ? "var(--st-bad-bg)" : st.base === "blocked" || st.base === "paused" ? "var(--st-warn-bg)" : st.base === "starting" || st.base === "stopping" ? "var(--st-brand-bg)" : st.base === "off" ? "var(--surface-3)" : "var(--st-ok-bg)";
    const unityBody = `
      <div class="u-pop-head">
        <div class="u-pop-head-left">
          <div class="u-pop-head-title"><span>${st.project}</span></div>
          <div class="u-pop-head-sub">${st.pid ? `PID ${st.pid} · ` : ""}${app.standbyOn ? "一直常驻" : "按需启动"} · ${st.uptime}</div>
        </div>
        <span class="u-pop-pill" style="background:${pillBg};color:${st.colorVar}">${st.stage}</span>
      </div>
      <div class="u-pop-body">
        ${st.base === "blocked" ? `<div class="u-pop-alert">
          <span><strong>需要确认：</strong>${st.task}</span>
          <div style="display:flex;gap:6px"><button type="button" class="u-pop-btn warn" data-pop-act="use-bg">本次改用后台</button><button type="button" class="u-pop-btn" data-pop-act="dismiss-block">继续等前台</button></div>
        </div>` : ""}
        ${st.base === "error" ? `<div class="u-pop-alert is-bad">
          <span><strong>异常：</strong>${st.task}</span>
          <div><button type="button" class="u-pop-btn" data-pop-act="rewarm">重新预热实例</button></div>
        </div>` : ""}
        ${st.task && st.base !== "blocked" && st.base !== "error" ? `<div class="u-pop-task">
          <strong>${st.stage}${st.waiting > 0 ? ` · 另有 ${st.waiting} 项排队` : ""}</strong>
          <span>${st.task}</span>
        </div>` : ""}
        <div class="u-pop-metrics">
          <div class="u-pop-metric"><span>私密内存</span><strong>${st.memGb ? formatMem(st.memGb) : "0 GB"}</strong></div>
          <div class="u-pop-metric"><span>CPU / 排队</span><strong>${st.cpu}% · ${st.waiting} 项</strong></div>
        </div>
        ${showMetrics ? `<div class="u-spark-box">
          <div class="u-spark-head"><span>15 分钟资源趋势</span><span><i style="color:var(--st-ok)">━</i> 内存 &nbsp;<i style="color:var(--st-brand)">━</i> CPU</span></div>
          ${sparklineSvg(st)}
        </div>` : ""}
      </div>
      <div class="u-pop-foot">
        ${st.base === "paused"
          ? `<button type="button" class="u-pop-btn primary" data-pop-act="resume">恢复接单</button>`
          : st.base === "off"
          ? `<button type="button" class="u-pop-btn primary" data-pop-act="rewarm">预热常驻</button>`
          : `<button type="button" class="u-pop-btn" data-pop-act="pause">暂停接单</button>`}
        ${st.pid && st.base !== "stopping" ? `<button type="button" class="u-pop-btn danger" data-pop-act="release">释放进程</button>` : ""}
        <button type="button" class="u-pop-link" data-pop-act="open-settings">控制台 →</button>
      </div>
    `;

    floatLayer.innerHTML = `<div class="u-popover" role="dialog" aria-label="后台 Unity 快捷控制台" style="left:${pos.left}px;bottom:${pos.bottom}px">
      ${isPod ? `<div class="u-pop-tabs" role="tablist">
        <button type="button" class="u-pop-tab" role="tab" aria-selected="${podTab === "unity"}" data-pod-tab="unity">Unity 引擎</button>
        <button type="button" class="u-pop-tab" role="tab" aria-selected="${podTab === "host"}" data-pod-tab="host">Host 与额度</button>
      </div>` : ""}
      ${isPod && podTab === "host" ? hostBody : unityBody}
    </div>`;
    bindFloatActions();
  }

  function bindFloatActions() {
    floatLayer.querySelectorAll("[data-pod-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const trigger = nextFrame.querySelector("[data-unity-trigger]");
        if (trigger) showFloat(trigger, "popover", { podTab: btn.dataset.podTab, pinned: true });
      });
    });
    floatLayer.querySelectorAll("[data-pop-act]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const act = btn.dataset.popAct;
        stopTour();
        if (act === "pause") {
          app.stateId = "paused";
          showToast("已暂停后台 Unity 接单");
          render();
          reopenPopoverIfPinned();
        } else if (act === "resume") {
          app.stateId = app.queueOverride > 0 ? "busy-play" : "idle";
          showToast("已恢复后台 Unity 接单");
          render();
          reopenPopoverIfPinned();
        } else if (act === "use-bg") {
          app.stateId = "busy-play";
          showToast("已确认本次改用后台隔离工程，开始 PlayMode 验收");
          render();
          reopenPopoverIfPinned();
        } else if (act === "dismiss-block") {
          app.stateId = "idle";
          showToast("已保留前台等待，后台保持常驻就绪");
          render();
          reopenPopoverIfPinned();
        } else if (act === "release") {
          app.stateId = "stopping";
          showToast("正在安全释放 PID 81116 并回收内存…");
          render();
          reopenPopoverIfPinned();
          setTimeout(() => {
            if (app.stateId === "stopping") {
              app.stateId = "off";
              showToast("已释放后台 Unity 进程");
              render();
              reopenPopoverIfPinned();
            }
          }, 1100);
        } else if (act === "rewarm") {
          app.stateId = "starting";
          showToast("开始预热 JellybeanUnity 常驻工程…");
          render();
          reopenPopoverIfPinned();
          setTimeout(() => {
            if (app.stateId === "starting") {
              app.stateId = "idle";
              showToast("常驻工程预热完成，已就绪");
              render();
              reopenPopoverIfPinned();
            }
          }, 1300);
        } else if (act === "refresh-quota") {
          showToast("已刷新 Claude / Codex / DeepSeek 额度");
        } else if (act === "open-settings") {
          hideFloat();
          showToast("→ 打开「设置 · Unity 验收控制台」");
        }
      });
    });
  }

  function reopenPopoverIfPinned() {
    if (!app.floatMode) return;
    const trigger = nextFrame.querySelector("[data-unity-trigger]");
    if (trigger) showFloat(trigger, app.floatMode.kind, { podTab: app.floatMode.podTab, pinned: true });
  }

  /* ========================================================================
     主渲染函数
     ======================================================================== */
  function render() {
    const ver = byId(VERSIONS, app.version);
    const st = currentState();

    document.documentElement.dataset.theme = app.theme;
    document.body.classList.toggle("reduced-motion", app.reducedMotion);
    workspace.classList.toggle("is-wide-rail", !app.collapsed && app.compare);

    /* 顶部 Tabs */
    verTabs.innerHTML = VERSIONS.map((v) => `
      <button type="button" class="proto-tab" role="tab" aria-selected="${v.id === app.version}" data-ver="${v.id}">
        <span class="tab-key">${v.key}</span>
        <span>${v.name}</span>
      </button>
    `).join("");

    verTabs.querySelectorAll(".proto-tab").forEach((b) => {
      b.addEventListener("click", () => {
        app.version = b.dataset.ver;
        hideFloat();
        try {
          const url = new URL(location.href);
          url.searchParams.set("v", app.version);
          history.replaceState(null, "", url);
        } catch { /* ignore in sandboxed/file origins */ }
        render();
      });
    });

    /* 工具栏按钮状态 */
    compareBtn.setAttribute("aria-pressed", String(app.compare));
    railBtn.setAttribute("aria-pressed", String(app.collapsed));
    wideBtn.setAttribute("aria-pressed", String(!app.collapsed));
    tourBtn.setAttribute("aria-pressed", String(!!app.tourTimer));
    motionBtn.setAttribute("aria-pressed", String(app.reducedMotion));
    themeBtn.innerHTML = app.theme === "dark" ? ICONS.sun : ICONS.moon;

    /* 方案说明带 */
    $("ribbon-badge").textContent = `方案 ${ver.key}`;
    $("ribbon-title").textContent = `${ver.name} · ${ver.subtitle}`;
    $("ribbon-desc").textContent = ver.desc;
    $("ribbon-chips").innerHTML = ver.chips.map((c) => `<span class="ribbon-chip">${c}</span>`).join("");

    /* 左栏舞台头 */
    $("stage-live-badge").innerHTML = `<i style="background:${st.dotVar}"></i><span style="color:${st.colorVar}">${st.name}</span>`;
    $("stage-hint").textContent = ver.id === "a" || ver.id === "d"
      ? "悬停图标滑出状态浮签 · 点击跳转控制台（或点右下角按钮定格预览）"
      : "点击图标弹出右侧快捷控制台，支持就地暂停 / 释放 / 改用后台";

    /* 左栏对照列 */
    legacyCol.hidden = !app.compare;
    $("legacy-pain-note").textContent = st.collideTag ? `⚠ ${st.collideTag}` : "仅基础颜色变化";
    $("next-col-tag").textContent = `方案 ${ver.key} · ${ver.name}`;
    $("next-col-note").textContent = app.collapsed ? "收起态 48px" : "展开态 224px";

    legacyFrame.innerHTML = app.compare ? renderStudioFrame("legacy", st) : "";
    nextFrame.innerHTML = renderStudioFrame(ver.id, st);

    /* 绑定左栏交互 */
    [legacyFrame, nextFrame].forEach((frame) => {
      frame.querySelectorAll("[data-toggle-rail]").forEach((btn) => {
        btn.addEventListener("click", () => {
          app.collapsed = !app.collapsed;
          hideFloat();
          render();
        });
      });
    });

    const nextTrigger = nextFrame.querySelector("[data-unity-trigger]");
    if (nextTrigger) {
      if (ver.id === "a" || ver.id === "d") {
        let leaveTimer = null;
        nextTrigger.addEventListener("mouseenter", () => {
          clearTimeout(leaveTimer);
          if (!app.floatMode?.pinned) showFloat(nextTrigger, "dock");
        });
        nextTrigger.addEventListener("mouseleave", () => {
          if (app.floatMode?.pinned) return;
          leaveTimer = setTimeout(() => {
            if (!floatLayer.matches(":hover")) hideFloat();
          }, 160);
        });
        nextTrigger.addEventListener("click", (e) => {
          e.stopPropagation();
          showToast(`方案 ${ver.key}：已跳转「设置 → Unity 验收」（悬停可先看浮签）`);
          showFloat(nextTrigger, "dock", { pinned: true });
        });
      } else {
        nextTrigger.addEventListener("click", (e) => {
          e.stopPropagation();
          if (app.floatMode?.kind === "popover" && app.floatMode.podTab === "unity") {
            hideFloat();
          } else {
            showFloat(nextTrigger, "popover", { podTab: "unity", pinned: true });
          }
        });
      }
    }

    const hostPod = nextFrame.querySelector("[data-host-pod]");
    if (hostPod) {
      hostPod.addEventListener("click", (e) => {
        e.stopPropagation();
        if (app.floatMode?.kind === "popover" && app.floatMode.podTab === "host") {
          hideFloat();
        } else {
          showFloat(hostPod, "popover", { podTab: "host", pinned: true });
        }
      });
    }

    const legacyTrigger = legacyFrame.querySelector("[data-unity-trigger]");
    if (legacyTrigger) {
      legacyTrigger.addEventListener("click", () => {
        showToast("现状原版：无速控浮层，直接切走并打开完整设置窗口");
      });
    }

    /* 微调条 */
    const activeQ = st.waiting;
    $("queue-pills").innerHTML = [0, 1, 2, 5].map((n) => `
      <button type="button" class="tweak-pill" aria-pressed="${activeQ === n}" data-q="${n}">${n}</button>
    `).join("");
    $("queue-pills").querySelectorAll(".tweak-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        app.queueOverride = Number(btn.dataset.q);
        render();
        reopenPopoverIfPinned();
      });
    });

    const standbyBtn = $("standby-toggle");
    standbyBtn.setAttribute("aria-pressed", String(app.standbyOn));
    standbyBtn.textContent = app.standbyOn ? "一直常驻：开" : "一直常驻：关";

    $("open-popover-btn").textContent = ver.id === "a" || ver.id === "d" ? "定格预览浮签" : "打开速控浮层";

    /* 右侧 10 态全矩阵 */
    stateMatrix.innerHTML = STATES.map((item) => {
      const sample = { ...item, waiting: item.defaultQueue, stage: item.base === "idle" && !app.standbyOn ? "空闲可复用" : item.stage };
      const selected = item.id === app.stateId;
      return `<div class="state-card" role="option" tabindex="0" aria-selected="${selected}" data-state-id="${item.id}">
        <div class="sc-head">
          <div class="sc-name-wrap">
            <span class="sc-name">${item.name}</span>
            <span class="sc-code">${item.code}</span>
          </div>
          ${item.collideTag ? `<span class="sc-collide">${item.collideTag}</span>` : ""}
        </div>
        <div class="sc-preview-strip">
          <div class="sc-rail-box" title="收起态 48px 效果">${renderUnityRailControl(ver.id, sample, false)}</div>
          <div class="sc-exp-box" title="展开态 224px 效果">${renderUnityExpandedControl(ver.id, sample, false)}</div>
        </div>
        <div class="sc-desc">${item.note}</div>
      </div>`;
    }).join("");

    stateMatrix.querySelectorAll(".state-card").forEach((card) => {
      const pick = () => {
        stopTour();
        app.stateId = card.dataset.stateId;
        app.queueOverride = null;
        render();
        reopenPopoverIfPinned();
      };
      card.addEventListener("click", pick);
      card.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(); }
      });
    });

    /* 设计规格卡片 */
    specGrid.innerHTML = ver.specs.map((sp) => `
      <article class="spec-card">
        <h3>${sp.title}</h3>
        <ul class="spec-list">${sp.items.map((li) => `<li>${li}</li>`).join("")}</ul>
      </article>
    `).join("");
  }

  /* ========================================================================
     巡演模式 & 全局工具栏事件
     ======================================================================== */
  const TOUR_ORDER = ["off", "starting", "idle", "busy-compile", "busy-play", "busy-visual", "blocked", "paused", "stopping", "error"];
  function stopTour() {
    if (app.tourTimer) {
      clearInterval(app.tourTimer);
      app.tourTimer = null;
      tourBtn.setAttribute("aria-pressed", "false");
    }
  }
  function toggleTour() {
    if (app.tourTimer) {
      stopTour();
      showToast("已停止状态巡演");
      return;
    }
    showToast("开始自动巡演 10 个 Unity 生命周期状态（每 2.1 秒切换）");
    app.queueOverride = null;
    app.tourTimer = setInterval(() => {
      const idx = TOUR_ORDER.indexOf(app.stateId);
      app.stateId = TOUR_ORDER[(idx + 1) % TOUR_ORDER.length];
      render();
      reopenPopoverIfPinned();
    }, 2100);
    tourBtn.setAttribute("aria-pressed", "true");
  }

  compareBtn.addEventListener("click", () => { app.compare = !app.compare; hideFloat(); render(); });
  railBtn.addEventListener("click", () => { app.collapsed = true; hideFloat(); render(); });
  wideBtn.addEventListener("click", () => { app.collapsed = false; hideFloat(); render(); });
  tourBtn.addEventListener("click", toggleTour);
  motionBtn.addEventListener("click", () => {
    app.reducedMotion = !app.reducedMotion;
    render();
    showToast(app.reducedMotion ? "已开启减少动态效果：检验纯静态辨识度" : "已恢复正常微动效");
  });
  themeBtn.addEventListener("click", () => { app.theme = app.theme === "dark" ? "light" : "dark"; render(); });
  $("standby-toggle").addEventListener("click", () => {
    app.standbyOn = !app.standbyOn;
    render();
    reopenPopoverIfPinned();
  });
  $("open-popover-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    const trigger = nextFrame.querySelector("[data-unity-trigger]");
    if (!trigger) return;
    if (app.floatMode) {
      hideFloat();
      return;
    }
    const kind = app.version === "a" || app.version === "d" ? "dock" : "popover";
    showFloat(trigger, kind, { podTab: "unity", pinned: true });
  });

  /* 点击空白关闭弹层 */
  document.addEventListener("click", (e) => {
    if (!app.floatMode) return;
    if (floatLayer.contains(e.target) || e.target.closest("[data-unity-trigger], [data-host-pod], #open-popover-btn")) return;
    hideFloat();
  });

  /* 键盘快捷键 */
  document.addEventListener("keydown", (e) => {
    if (e.target.matches("input, textarea, select")) return;
    const k = e.key.toLowerCase();
    const map = { "1": "a", "2": "b", "3": "c", "4": "d", "5": "e", a: "a", b: "b", c: "c", d: "d", e: "e" };
    if (map[k]) {
      app.version = map[k];
      hideFloat();
      render();
    } else if (k === "v") {
      app.compare = !app.compare;
      hideFloat();
      render();
    } else if (k === "w") {
      app.collapsed = !app.collapsed;
      hideFloat();
      render();
    } else if (k === "t") {
      app.theme = app.theme === "dark" ? "light" : "dark";
      render();
    } else if (k === "p") {
      toggleTour();
    } else if (k === "escape") {
      hideFloat();
    }
  });

  render();
})();
