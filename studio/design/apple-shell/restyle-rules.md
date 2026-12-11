# 页面样式迁移规则（苹果方向，2026-12-11）

外框（`styles/base.css`、`styles/controls.css`、`styles/workbench.css`、`styles/motion.css`、`shell/shell.css`、`board/nav.css`、`board/board.css`）已经按 `index.html` 原型改好。其余页面的样式表按下面的规则逐个过一遍。

## 硬性约束

- **只改 CSS**，不改 `.tsx`/`.ts`。选择器、类名、`data-*` 都不改名、不删。
- **不隐藏任何东西**：不新增 `display: none`、`visibility: hidden`、`opacity: 0`（悬停才出现的次要操作按钮除外，用 `opacity`，不用 `display`）。原版的功能和入口一个都不能少。
- **不加会改变位置或尺寸的入场动画**。测试一打开就读位置和尺寸。对话框、面板、行只用 `opacity` 淡入。弹出菜单和气泡可以用 `wb-pop-in`（从 0.96 缩放），但必须把 `transform-origin` 设在锚点那一角。宽度、`flex-basis`、`grid-template-columns` 都不加过渡。
- 不动 `@media (prefers-color-scheme)`/`[data-theme]` 的切换结构。颜色优先用变量；确实需要深浅两套的固定颜色，用 `light-dark(浅, 深)`。
- 不跑构建和测试（主会话统一跑）。

## 设计变量（base.css）

- 字号只用 `--fs-cap` 11、`--fs-sm` 12、`--fs-body` 13.5、`--fs-title` 15、`--fs-h2` 20、`--fs-h1` 26。原来写死的 12px/13px/14px 换成最近的变量。小标题不要再用 `letter-spacing: .1em`（`--ls-label` 现在是 .02em）。
- 圆角：`--r-s` 5、`--r-m` 7（控件）、`--r-l` 12（卡片）、`--r-xl` 14（浮层、对话框）。
- 底色：`--bg` 页面、`--panel` 卡片和内容面、`--panel-raised` 次一级面、`--panel-float` 浮层、`--menu-bg` 菜单。
- 灰填充（苹果的 fill）：`--fill`（按下/悬停加深）、`--fill-2`（普通按钮、输入胶囊、空状态底）。透明行悬停用 `--hover`。
- 线：`--divider`（分隔线，1px）、`--border`、`--border-strong`（输入框边）。
- 阴影：`--shadow-card`（卡片：0.5px 描边加轻投影，替代 1px 边框）、`--shadow-hover`（卡片悬停）、`--shadow-float`（菜单、气泡、对话框）。
- 文字：`--text`、`--text-dim`（次要）、`--text-faint`（更弱）。强调色 `--primary`；填充按钮用 `--action-fill`。
- 状态：`--running`/`--running-text`（绿）、`--attention`/`--attention-bg`（橙）、`--error*`、`--danger*`、`--completed-text`（紫）。
- 焦点环：`outline: 3px solid var(--focus-ring); outline-offset: 1px`（行内的焦点用 `2px … -2px`）。
- 动效：`--t-fast` 140ms、`--t-base` 220ms、`--t-slow` 380ms；`--ease-out`、`--spring`。

## 做法

1. **卡片、面板、分组**：`border: 1px solid var(--border)` 改成 `border: 1px solid transparent`（或 0）加 `box-shadow: var(--shadow-card)`，圆角用 `--r-l`。可点的卡片悬停用 `--shadow-hover`。
2. **浮层**（菜单、气泡、下拉、弹出面板）：`border: 0; border-radius: var(--r-xl) 或 --r-l; background: var(--menu-bg) 或 --panel-float; box-shadow: var(--shadow-float)`。
3. **按钮**只有三种：强调（`.btn-primary`，已在 controls.css）、普通（`--fill-2` 底，悬停 `--fill`，无边框）、文字按钮（透明，悬停 `--hover`）。页面里自定义的描边按钮改成普通或文字按钮。
4. **分段控件、标签页**：容器 `background: var(--fill-2); padding: 2px; border-radius: var(--r-m)`，当前项 `background: var(--seg-thumb); box-shadow: var(--seg-thumb-shadow); color: var(--text)`，不要强调色字。
5. **列表、行**：行高 28–32px，悬停 `--hover`，选中 `--selected`，选中的字仍是 `--text`（图标可以用 `--primary`）。分组标题 `--fs-cap`、600、`--text-faint`。
6. **输入框**：`border: 1px solid var(--border-strong); border-radius: var(--r-m); background: var(--panel)`，聚焦时 `border-color` 半透明强调色加 `box-shadow: 0 0 0 3px var(--focus-ring)`。搜索框用 `--fill-2` 胶囊、无边框。
7. **徽标、计数、标签**：圆角胶囊（`border-radius: 999px` 或 `--r-s`），淡色底加同色字（例如 `background: color-mix(in srgb, var(--primary) 14%, transparent); color: var(--primary)`），不要描边。数字用 `font-variant-numeric: tabular-nums`，不要等宽字体（真正的代码、路径、ID、分支名才用 `--font-code`）。
8. **分隔**：2px 粗线、虚线一律去掉，换成 1px `--divider` 或留白；空状态用 `--fill-2` 底的圆角块，不用虚线框（拖放目标的虚线可以保留）。
9. **标题**：`font-family: var(--font-display)` 保留，字重 600–650，负字距 `-.01em`。
10. **过渡**：`transition: background var(--t-fast), color var(--t-fast)`；循环动画只留给"正在运行"的状态点（`motion-breathe`）和已有的加载转圈。
