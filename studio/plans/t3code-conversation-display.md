# 补齐会话内容展示、交互与任务排列

> 状态：待确认。2026-12-08 用户希望把 T3 Code 在对话中展示多种内容的能力带进 AMO Studio，并补图明确「任务排列」指一轮对话中任务清单、思考和文件改动一起展示。新增截图作为工作过程的首批验收样例。

## 对话内要能做什么

用户在任务会话里说「给我看五个设计方案」，模型发布后，这一轮出现可直接查看的预览。用户可以在消息里切换示例、放大成品，或者打开源文件。再打开历史会话时，同一条消息仍能找到对应成品。代码改动、测试证据、媒体和工具结果也各有合适的查看和操作方式。

## 能力对照

以本机安装过的 T3 Code v0.1.15（提交 `4a68c84103da3859d8b363a009216590b1b795ed`）为基线。本表以源码和官方文档为证据；AMO 的「已有」指在当前工作区找到实现。截图里的卡片具体由什么生成，仍需原始消息确认。[发布版](https://github.com/pingdotgg/t3code/releases/tag/v0.1.15)

| 能力 | T3 Code | 当前 AMO 与计划 |
| --- | --- | --- |
| **HTML 成品** | 模型可发布独立 HTML 预览，图表、原型、设计方案等直接进入会话，可展开。 [官方说明](https://github.com/pingdotgg/t3code/blob/v0.1.15/docs/user/html-renders.md) | HTML 已可在独立查看器渲染和批注；消息中尚无与一次回复关联、可回看的 HTML 结果条目。首批补齐。 |
| **文件、差异和查看包** | 工具结果与时间线相连，可以点文件、查看已查看的图像以及改动。 [工具结果](https://github.com/pingdotgg/t3code/blob/v0.1.15/apps/web/src/components/chat/TimelineWorkEntryRow.tsx) | 已有文件快速查看、差异、Reviewer、`review_open` 和 `view_open`。工具行可重开已保存的查看包。首批补一条有内容摘要、重点文件和定位动作的会话结果卡，复用原有包和 Reviewer。 |
| **图表、公式、表格** | Markdown 支持 Mermaid、数学公式和表格等富内容。 [Markdown 渲染](https://github.com/pingdotgg/t3code/blob/v0.1.15/apps/web/src/components/ChatMarkdown.tsx) | 已有标题、列表、代码和表格；在当前会话 Markdown 渲染器未找到 Mermaid 图和公式渲染。优先接 Mermaid，再按样例补公式，保留源码查看能力。 |
| **图片、音频、视频** | 助手回复可显示图片，也有音频、视频的内嵌播放器。 [回复媒体](https://github.com/pingdotgg/t3code/blob/v0.1.15/apps/web/src/components/ChatMarkdown.tsx#L1790) | 用户附图和工具图已能预览；助手 Markdown 图片在普通会话中没有图片解析上下文，通常显示为链接。已有视频文件查看及任务证据播放器。先补助手回复中的图片，再复用已有媒体入口承接明确的音视频附件。 |
| **命令、读文件、搜索和 MCP 输入输出** | 按类型显示工具活动和细节，工具图片有专门的显示条目。 [工作条目](https://github.com/pingdotgg/t3code/blob/v0.1.15/apps/web/src/components/chat/TimelineWorkEntryRow.tsx) | AMO 已显示读文件、搜索、命令流式输出、差异、工具图片和通用 MCP 输入输出。对照各模型实际事件，优先补已有数据却只显示为一段文本的结果。 |
| **思考、计划、子会话、审批和提问** | 同一时间线有工作分组、计划、审批及其他事件。 [时间线](https://github.com/pingdotgg/t3code/blob/v0.1.15/apps/web/src/components/chat/MessagesTimeline.tsx) | AMO 已有轮次展开、结构化计划、子会话跳转、用户提问和审批。验收这些条目与新增内容能共存；以实际模型产生的事件决定能显示哪些状态。 |
| **引用来源与历史定位** | 支持助手回复引用、在线程里的搜索与定位。 [引用](https://github.com/pingdotgg/t3code/blob/v0.1.15/apps/web/src/components/chat/AssistantCitationChip.tsx) · [查找](https://github.com/pingdotgg/t3code/blob/v0.1.15/apps/web/src/components/chat/ThreadFindProvider.tsx) | AMO 已有文件行号、批注回跳、书签和会话查找。新增结果要能从所属轮次重新打开。跨会话引用待确认哪些模型或 AMO 操作能提供可验证的来源，再补消息级定位。 |
| **交互式 MCP App** | 工具可返回应用界面，在调用下面显示；应用可经受控接口发消息或调用工具。 [官方说明](https://github.com/pingdotgg/t3code/blob/v0.1.15/docs/user/html-renders.md) · [上游组件](https://github.com/pingdotgg/t3code/blob/v0.1.15/apps/web/src/components/chat/McpAppFrame.tsx) | 已有 MCP 工具管理和工具结果展示。当前 Codex 的展示映射以输入、文本结果、状态等为主；在 AMO 会话协议中未找到独立 App 条目或交互桥。单独安排接入，从一条真实结构化结果验证到 UI、权限和历史回看。 |

## 任务排列

### 一轮对话里的工作过程

参考用户补图，展开一轮就能顺着读到「已工作 1 分 42 秒 → 思考摘要 → 任务 1/4 · 当前步骤 → 四条执行步骤 → 后续思考 → 改动文件」。其中 `1/4` 表示已完成一条、共四条，当前步骤另用状态标记。文件项可以打开原文件；已有差异数据时可直接看本次改动。

- AMO 已有 `ExecutionPlanCard`，会按步骤顺序显示总数和完成数；`turns.ts` 已把最新计划放入一轮的过程行，现有视图会把部分相邻思考和工具记录折成分组。首批复用这些能力，确保展开本轮后，可在同一层看到计划前后的思考、计划和文件改动。普通工具日志仍可按需展开。
- 运行中就地更新清单，保留当前步骤和已完成标记。结束、停止和失败后保留真实进度，历史轮次可重开阅读。用现有记录 ID 与顺序定位；展示时间时使用条目真实时间。不同模型仅显示已经收到的内容，计划与文件之间只有在事件提供关联时才标为同一步。
- AMO 当前把同一 Codex 轮次的计划更新写回同一条记录。首批用原位置展示最新状态，保持实时进度与刷新后结果一致。如果还需要按时间回看「何时从 1/4 变成 2/4」，再给实际发生的计划更新保存独立历史。旧轮次只展示已经留存的数据。

### 侧栏和看板的后续扩展

T3 Code 的任务以线程为单位，可置顶和拖动排序，也能按项目放进可折叠的文件夹。运行中的线程可单独折叠，需要输入、出错或完成后重新进入活跃区。v0.1.15 的项目分组模式会停用活跃线程拖动和运行中分区。 [侧栏说明](https://github.com/pingdotgg/t3code/blob/v0.1.15/docs/user/thread-sidebar.md#sidebar-layout-and-organization)

- **侧栏的任务列表。** AMO 已有「收件箱 / 运行中」，项目和专题也已有置顶、折叠及排序。建议从现有侧栏扩展任务列表，可选查看全部、当前项目或当前专题，支持任务置顶、同组拖动和折叠记忆。「需要处理」继续读会话的审批、提问、验收和错误状态，折叠任务组时仍能直达对应会话。一个任务有多个子会话时，列表用一个任务入口汇总，展开可找到需要处理的会话。
- **看板的卡片顺序。** AMO 现有「待办 → 进行中 → 待审阅 → 完成」四列，列内默认按最近更新，可按专题分组。建议增加列内手动排序，沿用现有跨列流转。拖动排序只记录显示位置，审批、依赖和验收由现有任务规则决定。首版把手动顺序作为本机偏好，刷新和切换项目后恢复。

## 从结果继续工作

- **版本和批注回传。首批补齐。** 会话中的 HTML 成品默认回看当时发布的版本。原文件后来改名或重做，旧消息仍指向旧版；另有明确的「打开当前文件」。能在预览或差异中标注具体位置，把批注带回原会话。模型提交新版后，用户能从原批注回到旧版，也能定位新版。AMO 的 Reviewer 已能把批注「发到对话」，新增结果卡沿用这条回传路径，并保存正确的来源轮次和版本。 [T3 Code 的 HTML 预览](https://github.com/pingdotgg/t3code/blob/v0.1.15/docs/user/html-renders.md) · [差异批注](https://github.com/pingdotgg/t3code/blob/v0.1.15/docs/user/diffs.md#inline-review-comments)
- **全局搜索和定位。随后补齐。** AMO 的全局搜索目前按任务、会话名称、项目、专题和 ID 查找，已有会话内查找。建议也能搜历史消息和结果标题，按项目或状态筛选，点击命中后直接展开对应轮次并定位原消息或结果。索引只读取当前用户可访问的会话。 [T3 Code 的查找与引用](https://github.com/pingdotgg/t3code/blob/v0.1.15/docs/user/thread-sidebar.md#find-and-reference-work)
- **并排查看与继续操作。随后补齐。** 对话旁可打开文件、Diff、成品或子会话，主会话保留草稿和阅读位置。处理完另一件任务后可以回到原处。AMO 已有右侧文件快看、会话树和独立 Reviewer，可从这些入口接入。现有排队、立即发送和重发纳入回归，并核对用户能看到消息究竟是待发送、已送达还是未送达。 [T3 Code 的并排会话](https://github.com/pingdotgg/t3code/blob/v0.1.15/docs/user/thread-sidebar.md#open-a-thread-beside-the-one-you-are-in) · [进行中的追问](https://github.com/pingdotgg/t3code/blob/v0.1.15/docs/user/composer.md#send-while-the-agent-is-working)
- **多任务处理的补充项。** 记录「稍后处理、快速切到下一项、从某一轮开分支」的需求。AMO 已有会话分支，Host 接口也接受指定轮次，界面接入前核对模型支持和工作树状态。回到历史轮次并恢复磁盘文件、会话内浏览器与终端、PR 关联属于各自的功能，分别验证后再决定范围。 [T3 Code 的任务操作](https://github.com/pingdotgg/t3code/blob/v0.1.15/docs/user/thread-sidebar.md#settle-snooze-and-archive) · [消息操作](https://github.com/pingdotgg/t3code/blob/v0.1.15/docs/user/composer.md)

## 接入顺序

1. **先做出补图中的工作过程样例。** 用一条包含思考、四步计划、第二段思考和文件改动的真实事件序列，验证一轮内能否按事件顺序读懂。改动集中在 `turns.ts`、`Transcript.tsx`、`ExecutionPlanCard.tsx` 和 `ProcessRows.tsx`。Codex 的计划更新已有隔离测试，可扩展它来验证同轮顺序。
2. **把模型产出的 HTML 和已有查看包直接显示在会话。** 先做一条明确的发布路径，用同一轮生成的五个设计方案验收。HTML 以这次发布的文档或受控附件引用进入时间线，挂在原会话、轮次和消息上。直接预览、放大、打开文件或看源码。首版只接会话有权读取的显式资源。预览使用隔离文档，跨窗口操作走 AMO 已有入口。查看包继续使用已有 `packId`，会话卡只负责摘要和定位。
3. **补富内容和工具详情。** 沿 AMO 现有 `Markdown`、`ProcessRows` 和文件预览扩展 Mermaid、助手图片及可用的音视频预览。先对照 Codex、Claude 的真实事件确认哪里有结构化数据，再核对 DSH、Pi、Antigravity 能送出哪些内容。没有相应事件时用现有文本或文件入口，只展示实际可用的动作。
4. **接入有真实来源的 MCP App。** 先选一个提供 UI 资源和结构化结果的 MCP 服务，验证模型渠道是否能回传。给 App 独立的时间线条目和会话绑定的交互桥。读取、发消息和写入操作沿现有会话权限校验。旧会话或已停止的运行可回看可用内容，交互能力以实际连接为准。

侧栏与看板排序作为后续可独立推进的扩展，用 `ScopeNav.tsx`、`AgentInboxNav.tsx` 和 `Board.tsx` 验证同一批任务的组织方式，沿用 `navOrder.ts` 的本机偏好模式。

会话入口沿用 `Thread.tsx` 和 `Transcript.tsx`，轮次沿用 `SessionItem` 与 `buildTranscript`。文件、差异、批注继续走 `FilePreview`、`RenderedReview` 和 Reviewer。需要 Host 支持的新结果随事件和历史一起保存，以现有会话权限提供资源，并让旧记录按原逻辑显示。T3 Code 的展示组件和状态、附件服务有依赖，可从 [时间线入口](https://github.com/pingdotgg/t3code/blob/v0.1.15/apps/web/src/components/chat/ThreadTimeline.tsx) 和 [HTML 预览组件](https://github.com/pingdotgg/t3code/blob/v0.1.15/apps/web/src/components/chat/HtmlRenderFrame.tsx) 评估哪些纯展示逻辑可以直接用。复用源码时保留 MIT 声明，使用 AMO 的品牌与主题。[MIT 许可证](https://github.com/pingdotgg/t3code/blob/v0.1.15/LICENSE) · [品牌政策](https://github.com/pingdotgg/t3code/blob/v0.1.15/TRADEMARK.md)

## 验收

- **一轮工作过程。** 依次发出思考、`1/4` 计划、第二段思考和修改文件事件，确认步骤为一条完成、一条进行中、两条待开始。随后更新到 `2/4`，清单原位更新，前后记录的顺序和文件入口保持正确；分别验收完成和停止，再刷新打开历史轮次。用补图对照同层信息是否完整，并实际点击文件及本轮差异。
- **首批必验。** 在隔离 Windows Electron 的真实任务会话入口，发一条带批注图片的需求。模型发布 HTML 成品后，用户能在消息内看、切换、放大和打开源文件，再点该轮查看包进入正确的文件和差异。在预览中标注第二个方案并发回原会话，核对模型收到的批注指向旧版的正确位置。生成新版并移动原文件后，刷新及切走再回来，原消息仍能打开发布时的版本。缺失的资源明确显示原因。
- **按能力逐项验收。** 每种新增结果各有一个真实数据样例，走「模型或工具返回 → AMO 记录 → 当前会话可操作 → 历史可回看」。先用可重复的模拟事件验保存和展示，再用支持该能力的真实模型或工具验来源。用旧会话覆盖待审批、待回答、停止和错误，核对原操作仍可达。
- **验证隔离和兼容。** 长会话上翻时不被新结果推走，书签、查找和批注仍定位原处。HTML 不接触 AMO 会话接口或凭据；MCP App 的动作限于绑定会话和实际权限，失败后不重复提交。交付时按已验证的模型和内容类型报告实际覆盖。
- **验证任务排列。** 置顶、同组拖动、折叠后刷新，再切换项目核对恢复。用普通任务和有子会话的主控任务验证：待处理事项可从列表进入正确会话，排序后已有依赖与任务状态正确，跨列操作仍走原有校验。再用一轮真实计划更新核对步骤顺序、完成数及停止后的状态。
