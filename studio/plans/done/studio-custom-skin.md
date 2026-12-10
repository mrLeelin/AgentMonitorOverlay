# AMO Studio 自定义外观与皮肤方案

状态：做完（2026-12-10）。原型：`plans/done/studio-appearance-prototype.html`。独立安装的 Reviewer、便签沿用皮肤（原第三阶段）没做，要做时再开。

## 1. 目标与设计原则

用户希望 AMO Studio 提供高自由度的「自定义外观 / 皮肤系统」：既可以一键套用精心调校的预设，也能通过分页编辑器精细定制整套工作台（配色、背景材质与壁纸、排版与阅读体验、形态与附加 CSS）。

- **2026-12-10 用户决定**：4 个维度的全部设置项均纳入方案，采用 Tab 分页组织，保证功能丰富但界面清爽。
- **2026-12-10 用户决定**：皮肤作用到 Studio 的所有窗口（工作台、Focus、Studio 里打开的 Reviewer 页面），不只是工作台；按这份全量原型实现（苹果风格原型只做了一半，没采用，放在 `plans/later/studio-appearance-apple.md`）。

设计遵循四条原则：

1. **默认省心，进阶放开**：普通用户点预设或选一个主色就能出效果；进阶用户切到对应 Tab 可调到分区底色、状态色、字体字号、背景图与附加 CSS。
2. **双态同源 + 允许分态微调**：每套皮肤默认自动推导深色与浅色两套可读配色，同时支持开启「深浅独立微调」覆盖某一模式下的局部底色。
3. **所见即所得与可读性保底**：右侧双态预览直接覆盖工作台、对话、代码块、状态标与画布；同时实时显示链接/正文 WCAG 对比度徽章，并支持一键映射到真实工作台窗口实时看效果。
4. **轻量安全、零侵入**：本机前端配置与样式注入，不改 Host 业务接口；附加 CSS 严格限定在工作台作用域并提供一键安全清除，防止写坏样式导致界面不可用。

---

## 2. 入口与信息架构

### 2.1 快速切换（留在「设置 → 界面 → 外观」）
- 保留现有的「主题（跟随系统 / 浅色 / 深色）」卡片。
- 紧跟下方增加一行「当前皮肤」快捷卡片条（内置预设 + 已保存自定义皮肤，点击即刻切换），末尾附「自定义皮肤…」按钮。

### 2.2 皮肤编辑器（独立宽页「通用 → 外观皮肤」，`layout: "editor"`）
- **顶部栏**：标题、导入/导出 JSON、新建皮肤、「同步预览到当前窗口」开关。
- **皮肤库横条**：5 套内置预设 + 用户的自定义皮肤缩略卡（展示底色、侧栏、品牌条与链接高亮色）。
- **左栏（编辑区，宽 350–380px，4 个分页 Tab）**：
  1. **配色**
     - 皮肤名称、品牌主色（预设色点 + 自选色盘）
     - 底色基调（纯黑 / 炭灰 / 冷灰 / 暖灰 / 护眼暗绿）
     - 分区底色微调（可选覆盖深色或浅色下的：侧栏底色、对话区底色、画布底色与网格点）
     - 状态语义色（运行中 `--running`、待处理 `--attention`、已完成 `--completed-text`、文字选中高亮 `::selection`）
  2. **背景与层次**
     - 背景材质：纯色 / 微妙品牌光晕（Ambient Glow）/ 点阵纹理 / 自定义背景图（本地图片）
     - 背景图调节：不透明度、模糊度（0–24px）、暗化/柔化遮罩强度（确保前景文字可读）
     - 面板层次：扁平 / 轻投影 / 微妙毛玻璃（配合光晕或背景图时开启 `backdrop-filter`）
     - 边框显眼度：极隐 / 标准 / 清晰
  3. **阅读与对话**
     - 文件链接配色：「独立色相」或「跟随品牌色」+ 链接基础色 + 亮度滑杆（0–100%）
     - 字体：界面字体（系统默认 / 无衬线 / 纸感衬线标题）、代码字体（JetBrains Mono / Cascadia Mono / Consolas / 自定义字体名）
     - 阅读舒适度：对话正文字号（12–16px）、行距（紧凑 1.45 / 标准 1.6 / 宽松 1.8）、正文与代码对比度（标准 / 高对比）
     - 聊天气泡风格：品牌淡色 / 中性灰 / 极简边框 / 渐变微光
     - 代码块风格：柔和融底 / 独立深底 / 清晰边框
  4. **形态与进阶**
     - 圆角：直角 0px / 利落 4px / 标准 7px / 圆润 12px / 胶囊 16px
     - 界面密度：紧凑 / 标准 / 舒展
     - 过渡动效：柔和过渡 / 利落无延迟
     - 附加 CSS 片段：面向高阶用户的局部 CSS 覆盖框（附「临时禁用」和「清空」按钮）
- **右栏（实时预览区）**：
  - 顶部切换「深浅对比 / 仅深色 / 仅浅色」。
  - 预览画布集中展示 AMO Studio 的核心视觉元素：顶栏、侧栏导航与带状态点的任务卡、对话区（气泡、`Doc/ai/WindowPatterns.md` 文件链接、行内代码、代码块、输入框）以及画布缩略格。
  - 顶部实时显示链接与正文的 WCAG 对比度徽章（`AAA` / `AA` / 偏低告警）。
- **底部栏**：状态提示 + 删除（仅自定义皮肤） + 撤销未保存修改 + 保存并应用。编辑内置预设时保存自动另存为副本。

---

## 3. 内置预设皮肤

| 预设名 | 品牌主色 | 深色底色基调 | 浅色底色基调 | 材质与风格 |
|---|---|---|---|---|
| **AMO 默认** | 靛蓝 `#5b7cfa` | 纯黑 `#040405` / 对话 `#000000` | 冷白 `#f8f9fb` | 纯色、标准圆角，与现有 Carbon & Indigo 一致 |
| **纸感编辑部** | 墨蓝 `#3d6cb9` | 暖炭 `#181411` | 暖纸 `#efede8` | 衬线标题、利落圆角，延续早期编辑部气质 |
| **深海青** | 亮青 `#1aabbc` | 深冷灰 `#0d141b` | 冰蓝白 `#f4f8fb` | 品牌光晕 + 亮青链接，通透利落 |
| **森林苔** | 翠绿 `#2ea873` | 暗苔绿 `#0d1512` | 淡雾绿 `#f3f7f4` | 点阵纹理、护眼柔和 |
| **暖琥珀** | 琥珀 `#d98a2b` | 深咖灰 `#181411` | 奶白 `#fbf7f0` | 高对比正文、圆润舒展，适合夜间长文 |

---

## 4. 数据结构与技术实现

### 4.1 皮肤数据结构 (`SkinConfig`)

```ts
export type SkinBaseTone = "black" | "carbon" | "cool" | "warm" | "forest";
export type SkinSurfaceBg = "solid" | "glow" | "dots" | "image";
export type SkinPanelStyle = "flat" | "elevated" | "glass";
export type SkinBorderLevel = "subtle" | "standard" | "crisp";
export type SkinBubbleStyle = "tinted" | "neutral" | "outline" | "gradient";
export type SkinCodeStyle = "blended" | "card" | "bordered";
export type SkinFontPreset = "system" | "sans" | "editorial";
export type SkinMonoPreset = "jetbrains" | "cascadia" | "consolas" | "custom";
export type SkinDensity = "compact" | "standard" | "comfortable";
export type SkinMotion = "smooth" | "snappy";

export interface SkinSurfaceOverrides {
  navBg?: string;
  chatBg?: string;
  canvasBg?: string;
  canvasDot?: string;
}

export interface SkinConfig {
  id: string;
  name: string;
  // 1. 配色
  brand: string;
  base: SkinBaseTone;
  overrides?: {
    dark?: SkinSurfaceOverrides;
    light?: SkinSurfaceOverrides;
  };
  statusColors: {
    running: string;
    attention: string;
    completed: string;
    selection?: string;
  };
  // 2. 背景与层次
  surfaceBg: SkinSurfaceBg;
  bgImageId?: string;        // 指向 IndexedDB 中的本地图片 blob，不直接塞进 localStorage
  bgOpacity: number;         // 0..100
  bgBlur: number;            // 0..24 (px)
  bgScrim: number;           // 0..85 (%) 暗化/柔化遮罩
  panelStyle: SkinPanelStyle;
  borderLevel: SkinBorderLevel;
  // 3. 阅读与对话
  linkMode: "brand" | "custom";
  linkColor: string;
  linkBrightness: number;    // 0..100
  uiFont: SkinFontPreset;
  codeFont: SkinMonoPreset;
  customCodeFont?: string;
  chatFontSize: number;      // 12..16 (px)
  chatLineHeight: 1.45 | 1.6 | 1.8;
  contrast: "standard" | "high";
  bubble: SkinBubbleStyle;
  codeStyle: SkinCodeStyle;
  // 4. 形态与进阶
  radius: 0 | 4 | 7 | 12 | 16;
  density: SkinDensity;
  motion: SkinMotion;
  customCss?: string;
  customCssEnabled?: boolean;
}
```

### 4.2 样式注入、存储与安全边界
- **CSS 变量注入**：新增 `packages/ui/src/lib/skin.ts`，通过纯函数 `compileSkinCss(skin)` 生成 `.studio-workbench { ... }` 变量覆盖（复用 `workbench.css` 的 `light-dark(...)` 体系，覆盖颜色、圆角、字号、行距、字体、边框、阴影、画布与背景层样式），写入 `<style id="amo-skin-vars">`。
- **本地图片存储**：`localStorage` 仅存轻量 JSON（`amo.skin.active`、`amo.skin.custom`）；自定义背景图存入浏览器 `IndexedDB`（`amo-skin-assets`），上传时自动压缩至合理分辨率（如最大边 1920px，WebP/JPEG），避免占满配额或拖慢窗口启动。导出 JSON 时默认不内联大图，提示仅导出配色与参数。
- **附加 CSS 安全兜底**：写入独立 `<style id="amo-skin-custom">`，编辑器内提供「暂停附加 CSS」开关；若界面通过 URL 参数或安全恢复键打开设置，可一键关闭附加 CSS。
- **跨窗口同步**：沿用 `packages/ui/src/lib/theme.ts` 的 `storage` 事件模式，主窗口与 Focus 悬浮窗实时同步。

---

## 5. 实现（2026-12-10）

- `packages/ui/src/lib/skin.ts`：数据结构、5 套预设、`deriveSkin`（深浅两套颜色，主色/链接/正文对比度保底）、`compileSkinCss`（`:root[data-skin]` 下的变量覆盖；对话区 `.thread-col` 在 workbench.css 里写死的颜色、设置窗口的 `--settings-*` 一起接上）、存储（`amo.skin.active` / `amo.skin.custom`）、跨窗口同步、附加 CSS 暂停键 Ctrl+Alt+Shift+K（`amo.skin.cssPaused`）。「AMO 默认」不写任何覆盖。
- `packages/ui/src/lib/skinWallpaper.ts`：壁纸压到最长边 1920px 的 WebP，存 IndexedDB `amo-skin-assets`；保存或删除皮肤时清掉没人用的图。
- `packages/ui/src/settings/AppearancePage.tsx` / `SkinPreview.tsx` / `appearance.css`：「设置 → 通用 → 外观皮肤」编辑页（四个分页、深浅预览、导入导出、同步到当前窗口），「设置 → 界面」的皮肤快捷卡。
- 光晕、点阵、壁纸只画在工作台（`body.studio-workbench::before`）：Focus 和桌宠的窗口是透明的。
- 验证：`lib/skin.test.ts`（推导、对比度、CSS 生成、存储容错），`e2e/studio/skins.spec.ts`（快捷切换、预设另存副本、删除回默认、壁纸压缩与重开后还在、暂停键）。
