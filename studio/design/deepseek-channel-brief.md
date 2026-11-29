# 设计简报：设置 → 模型与渠道 → DeepSeek

状态：进行中（2026-11-29，人给的截图是现在的样子，要求「设计一下这个界面，先出 html」）。

要做的东西：`studio/design/deepseek-channel-preview.html`，一个单文件样稿（HTML + CSS + 少量原生 JS，双击 `file://` 就能看），展示这一页重排之后的样子。这是给人评审的排版方案，定了之后才实现到 React。

边界：不改 `studio/packages/` 里任何源码，不提交 git，不写 CHANGELOG，不打包，不重启 Studio。样稿之外只留 4 张截图；临时渲染脚本用完删掉。

**按顺序干活**：先照「内容清单」和「设计决定」把 HTML 写出来（不要先通读代码），再读源码核对窗口外壳的细节，最后校验。别把第一轮花在读文件上。

## 内容清单（文字照这里用）

来自人给的截图 + `packages/ui/src/settings/` 里的真实实现。

**头部**
- 名称 `DeepSeek`
- 副标题 `DeepSeek 官方 · 支持 API 直连、DSH 桌面版和源码克隆`
- 复选框 `在模型选择里隐藏`
- 小按钮 `余额 ¥32.52`（点一下先显示「查询中…」，再回来）

**运行方式**（现在的标签是「来源」）
- 三个选项：`API 直连` / `桌面版（自动找）` / `源码克隆`
- `现在用的是 API 直连`，右侧 `检查`
- 检查结果 `API Key 可用 · 已连接官方模型列表（未调用模型）`

**API Key**
- 状态 `Key 已保存` / 空状态 `还没有 Key`
- 占位符 `填新的 Key 替换现在的`；空状态 `sk-…（DeepSeek 开放平台的 API Key）`
- `保存`（primary，输入为空时 disabled）/ `删除`（只有已保存时出现）
- 说明 `存在 Windows 凭据管理器里，仅由 Studio 请求 DeepSeek 官方接口时使用。`
- 桌面版/源码克隆时这句换成 `存在 Windows 凭据管理器里，只在启动 DSH 时交给它。`

**型号顺序和默认**
- 提示一 `拖动调整各处列出的顺序，也可以选中一行按 Alt ↑ / Alt ↓。设成默认的型号，新会话没选型号时用它；只影响之后新开的会话。`
- 提示二 `隐藏的型号会从选择列表里移除，可在下面恢复。`
- 两行：`DeepSeek Flash`（默认）、`DeepSeek V4 Pro`；每行 `隐藏`
- 隐藏后下面出现 `已隐藏的型号` 区块，行里按钮 `显示`
- `默认思考强度` = `最高`（选项 `跟随型号自己的默认`、`最高`）
- `默认权限` = `使用默认（只读）`（选项 `只读`、`完全访问`）
- 右下 `恢复型号顺序和默认`

**自动压缩点**
- API 直连：`API 直连暂不自动压缩。上下文过长时，请新建会话并附上前一段工作的摘要。`
- 桌面版/源码克隆：`DSH 自己管理：上下文到模型窗口的 80% 时自动压缩，Studio 不能改。`

**桌面版 / 源码克隆（空状态就够，别编版本号和真实路径）**
- 位置输入框占位 `桌面版装在哪个文件夹，例如 D:\Apps\DeepSeek Harness` / `例如 G:\PROJECT\deepseek-harness`
- `选择文件夹…` + `保存`
- 登录方式两个单选：`DSH 桌面版的账号` / `API Key`
- 账号没登录：`桌面版还没有登录 DeepSeek 账号：打开 DeepSeek Harness 桌面版登录一次，再回来点「重新检测」。` + `重新检测`
- 源码更新提示 `更新：在源码目录运行 git pull、pnpm install、pnpm run build:artifacts，再点「检查」。`

## 读代码只为核对外壳（第二步再做）

- `packages/ui/src/styles/base.css`：设计令牌，深浅两套，样稿照抄 `:root` 和 `[data-theme="light"]`。
- `packages/ui/src/styles/controls.css`：`.btn-primary/.btn-ghost/.field/.modal`。
- `packages/ui/src/settings/settings.css` 约 91–215 行：设置窗口外壳、左侧导航、`.models-layout/.models-nav/.models-detail/.channel-*/.model-order`。
- `packages/ui/src/settings/{ModelsPage,ChannelsSection,DshSection,ModelDefaultsSection,AutoCompactSection}.tsx`：这一页真实的结构、文案、交互。
- `packages/ui/src/chat/icons.tsx`：线图标路径，照抄进 `<symbol>` sprite（viewBox 0 0 16 16，stroke 1.4）。
- `packages/ui/src/chat/pickers.tsx` 的 `profileMark` 和 `chat/pickers.css` 的 `.mark`：渠道小方块（DS `#3f5f8f`、G `#3b6b58`、Z `#5b5470`、C `#9a5b3c`、Pi `#66548c`）。
- 字体用本地包，不引网络字体：`../node_modules/@fontsource-variable/{noto-sans-sc,noto-serif-sc,jetbrains-mono}/index.css`（相对 `studio/design/`）。

## 设计决定（照这个做；有异议在报告里说，别默默换方向）

模式是 Operate（设置页）。**继承现有世界**：深色 `--bg #111316`、`--panel #181b1f`、`--panel-raised #1f2328`、发丝线 `--border #2b3036` / `--divider #22262b`、2–4px 圆角、Noto Sans SC 13/12.5px、小节标题用 Noto Serif SC、强调色 `--primary #7fb2ff` 只用于选中/主按钮/焦点。浅色主题同一套变量，也要能看。

1. 顶部做成「渠道记录头」：40px `DS` 方块（`#3f5f8f` 底、等宽 13px 白字）+ 名字 `DeepSeek`（16/600）+ 副标题 12.5px；右上「在模型选择里隐藏」，其下右对齐「余额 ¥32.52」小按钮（3px 圆角，不是药丸；悬停边框变 `--border-strong`）。
2. 正文最大宽 680px（窗口拉宽时右侧留白），3–4 个小节：每节上方一条 `--border` 发丝线、`padding-top: 20px`、`margin-top: 22px`；衬线小标题 15/700，标题下留白 10px（节上留白明显大于标题下）。
3. 「运行方式」= 单选表：三行 `( ) 名称 —— 一句说明`，行间 1px `--divider`，悬停 `--tint`，整行是 label，不要 chip。说明：`不装 DeepSeek Harness，Studio 直接请求官方接口` / `用本机装好的 DeepSeek Harness，它自己更新` / `用你自己拉下来、构建的 DSH 源码`。
4. 两段长说明改成「规格表」（`<dl>`，标签列 84px，行距 7px）。API 直连 → `支持`：`流式回复 · 读写文件 · 执行命令 · AMO 工具 · 图片（Flash）· 消息排队`；`暂不支持`：`外部 MCP · 分支 · 终端接管 · 自动压缩`（值用 `--text-dim`）；`权限`：`默认只读；要改工程，在会话里选「完全访问」，执行工具不逐项审批`。桌面版/源码克隆 → `支持`：`DSH 原生的上下文和工具 · 消息排队 · 图片（看型号）`；`暂不支持`：`分支 · 终端接管`。这一段是改版核心：限制要三秒内找到。
5. 状态行放本节末尾：`现在用的是 <b>API 直连</b>` + 右侧 ghost 按钮 `检查`；下一行结果 `✓ API Key 可用 · 已连接官方模型列表（未调用模型）`（对勾是 SVG，绿色 `--running`；文字 12.5px `--text-dim`）。点「检查」→ 按钮变「检查中…」并禁用，约 750ms 后出结果。
6. 「API Key」小节：一行状态 = 绿点 + `Key 已保存` + 同说明（12.5px dim，可换行）；下面一行输入框 + `保存` + `删除`。空状态：灰点（`--muted-dot`）+ `还没有 Key`、占位符换成 `sk-…（DeepSeek 开放平台的 API Key）`、`删除` 隐藏、检查结果不显示。桌面版/源码克隆时这节标题改「登录」，先给两个单选，选账号显示未登录提示 + `重新检测`，选 Key 显示 Key 块。
7. 「型号顺序和默认」：整块一个 1px 边框、`--r-m` 圆角的列表（不是每行一张卡），行高 38px，列 = 拖拽点（SVG 六点，`--grip`）+ 序号（等宽 11px，`--text-faint`）+ 名称 13/600 + 「默认」单选（label 文字就是 `默认`）+ `隐藏` 文字按钮（悬停才给边框）。行间 `--divider`，悬停 `--tint`，键盘焦点 `outline-offset: -2px`。隐藏后行消失、出现在下方「已隐藏的型号」（衬线 13.5/700 小标题；行底 `--panel-raised`；按钮 `显示`）；只剩一个可见型号时「隐藏」disabled，title `每个渠道至少保留一个可选型号`；隐藏了默认那个就把默认挪到第一个可见型号。
8. 两个默认项：标签列 84px + 原生 `<select class="field">`，行距 10px；`恢复型号顺序和默认` 右对齐 ghost small。
9. 「自动压缩点」只留标题 + 一句说明（文字随运行方式切换），不造控件。
10. 窗口外壳照现有代码写（不属于这次重新设计）：默认 1000×720、宽版 1240×820；左栏（标题「设置」、搜索框、分组：通用 / 模型与会话（展开：模型与渠道 选中、子会话、提示词模板、额度、用量统计）/ 工具与自动化 / 高级设置 / 数据与维护）；页头「模型与渠道」；渠道列表（支持的渠道：GPT、GLM、Claude、DeepSeek（选中）、Pi；第三方：+ Codex 方案 / + Claude 方案 / + DSH 方案；快速选择、常用预设）。
11. 预览条在窗口外面（不伪装成 App UI）：`设计样稿` 标签 + `设置 › 模型与渠道 › DeepSeek`；主题 `深色/浅色`；窗口 `1000×720 / 1240×820`；Key `已保存/还没有`；下面一行小字说明「只有 DeepSeek 这一页重新排过；余额、型号和检查结果取自截图；运行方式、Key、型号都可以点」。
12. 交互（原生 JS，不引依赖）：运行方式切换（规格表、检查结果、自动压缩文字、左侧列表 DeepSeek 那行的副标题跟着变：API 直连 → `API 直连`，其他 → `DSH`）、勾「在模型选择里隐藏」时左侧那行变灰并加 ` · 已隐藏`、Key 保存/删除、检查的加载态、余额查询态、型号默认单选、隐藏/显示、恢复。
13. 绝对不要：01/02/03 序号标题、标题上方的小标签（kicker/eyebrow）、单边竖条装饰、嵌套卡片、emoji 或文字符号当图标（拖拽点、对勾、箭头都用 `icons.tsx` 那种路径自己画 SVG）、跑 prettier。中文具体直白。

## 校验（评审的人看不到图片，以量出来的数据为准）

1. 用仓库已有的 Playwright（`studio` 里 `@playwright/test` 的 `chromium`，浏览器已装）写临时 `.mjs`（放 `studio/design/`，用完删）：打开 `file:///D:/AiAgents/AgentMonitorOverlay/studio/design/deepseek-channel-preview.html`，等 `document.fonts.ready`，在 {深色, 浅色} × {1000×720, 1240×820} 四个组合截图到 `studio/design/deepseek-channel-<theme>-<size>.png`，并打印：
   - 有没有横向溢出：`documentElement.scrollWidth <= clientWidth`，`.settings-modal`、`.settings-page-content`、`.models-detail`、`.channel-page` 内没有元素右边界超出父容器；
   - 关键文字与背景的实际对比度（正文、12.5px 提示、占位符、序号）≥ 4.5:1，标题 ≥ 3:1；
   - 可点目标高度 ≥ 24px；Tab 走一遍 `:focus-visible` 有可见轮廓；
   - 两种窗口尺寸下切到「桌面版」「源码克隆」都不溢出。
2. 跑一次检测器：`& C:\Users\Lin\.agents\skills\impeccable\scripts\impeccable.cmd detect --json studio/design/deepseek-channel-preview.html`，机械能修的修掉，剩下的写进报告。
3. 别跑 `npm run verify`、别构建、别打包。PowerShell 语法；含反斜杠的脚本写进文件再跑，不要 `node -e`；写中文文件用编辑工具，不要 shell 重定向。

## 报告

文件路径、4 张截图路径、量到的数据（对比度、溢出、断点表现）、检测器还剩什么、和这份简报不一样的地方及原因、没能验证的部分。最后说明没改源码、没提交。
