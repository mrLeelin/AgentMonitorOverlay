# DeepSeek API 直连

状态：做完（2026-11-29，源码实现及模拟接口验证完成，未调用真实模型，未发布或重启用户 Host）。

用户决定（2026-11-29）：保留现有 DeepSeek Harness 接入，在模型设置同一页新增可选的 API 直连。只保存官方 Key 就能运行，不要求安装桌面版或源码。

设置继续使用 `settings:dsh-source`，增加 `api`。内置渠道 `dsh-deepseek` 在该选择下为 `deepseek` runtime；桌面与源码仍使用 `dsh`。会话的 runtime 固定，选择切换后已有会话继续用原来的方式；第三方 DSH 渠道继续走 DSH。

直连用项目已有 Anthropic SDK 请求 `https://api.deepseek.com/anthropic`，不启动 CLI，不向子进程注入 Key。官方兼容说明：<https://api-docs.deepseek.com/guides/anthropic_api/>。检查只请求官方 `/models`，不发送生成请求。API 错误不自动重试，避免重复计费；凭据仍由 Windows 凭据管理器保存。

Studio 保存完整原生历史与工具结果，支持流式思考和回复、Flash 图片、排队、停止、重新发送及 Host 恢复。工具结果先保存再继续，Host 中断后不自动重做工具。读写工具和命令属于 Studio；只读时没有命令、写文件和写入 AMO 工具。完全访问不逐项审批，因此不提供名不副实的工作区沙箱。

本版提供只读 AMO 工具与无需审批的 AMO 工具；外部 MCP、分支、终端接管、原生 Goal 和自动压缩暂未接入，界面明确说明可见限制。

验证入口：`runtime/deepseek/*.test.ts` 覆盖 HTTP 流式、工具循环、只读、停止、排队、恢复、错误脱敏、持久选择与旧 DSH 共存；`e2e/studio/deepseek-api.spec.ts` 覆盖来源切换、Key 保存与设置截图。

验证证据：类型检查和构建通过；相关 75 条回归与 3 条导航索引检查通过；新增直连（含模拟 HTTP + AMO 身份工具）和原有两条 DSH 设置流程共 3 条 Electron 用例通过，深浅设置与直连会话截图在 `screenshots/studio/deepseek-api-*.png`。扩展跑 DSH 的整份 E2E 时，另两条旧用例未通过（排队输入框提示文字、子 agent 消息送达提示），未修改对应功能；排队输入框断言与当前 HEAD 的 `ThreadParts.tsx` 提示已不一致。未跑全仓库测试或真实模型验收。
