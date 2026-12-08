# 猩球办公项目看板接入 AMO 团队任务

> 状态：已实现猩球原页嵌入、单钥匙自动保存「团队任务设置」及右键接入标准 Bot 工单流程。2026-12-08 用户定：彻底删除历史 Plane 看板与内嵌视图代码；「团队任务设置」仅保留单把猩球机器人钥匙（自动保存）；保留 Bot 工单，将猩球卡片右键派工接入标准两步「交给 Bot」向导，按单选择机器人、本地项目与是否开启独立工作树。真实猩球项目联调待用户在源码版加载并试派一张单。

## 结论

左栏「团队任务」在 Electron 网页视图中加载猩球办公原页，跟随 Studio 的实际明暗主题。原页禁止跨站 iframe，独立网页视图使用猩球的官方登录及独立浏览会话。拖动、编辑、评论和分配负责人按猩球账号的原有权限执行。「查看原单」用项目和任务 ID 打开原页详情。「团队任务设置」仅管理唯一一把猩球机器人钥匙，验证后自动保存到 Windows 凭据管理器并展示已授权看板；历史 Plane 看板入口与界面代码已删除。 [猩球办公接入说明](https://workbench.dxx.cn/ai/api/board/files/BOARD.md) · [内嵌网页实现](../packages/app/src/team-gorilla-view.ts) · [猩球办公 Host 接入](../packages/host/src/features/teamtasks/gorilla-board.ts) · [团队任务设置](../packages/ui/src/teamtasks/GorillaSettingsDialog.tsx)

右键卡片选择「交给 AMO Bot…」后，若尚未连接猩球机器人钥匙则先引导连接并自动衔接；已连接时直接打开标准两步「交给 Bot」向导（`PlaneBotIntakeDialog`），按单选择接单机器人、本地 Git 项目、起始分支与是否开启独立工作树（不记忆全局接单绑定、取消后台自动查收）。点击「开始接单」前由 Host 校验卡片、机器人和 Git 基准，再以猩球网页登录身份更新原单负责人，最后接入 `PlaneBotJobs` 领单、建主控专题、在 Bots 侧栏与工单页展示并在人工验收后提交猩球待验收。 [猩球看板宿主页面](../packages/ui/src/teamtasks/NativeGorillaBoard.tsx) · [Bot 工单后端](../packages/host/src/features/teamtasks/plane-bot-jobs.ts)

## 猩球办公已开放的能力

| 场景 | 接口和权限 |
| --- | --- |
| 查看任务 | `list_projects` 返回可见项目和列，`list_tasks` 可按列和关键词筛选项目内任务，`get_task` 返回详情、评论、变更记录和项目成员。HTTP 文档中的任务列表接口面向派给机器人的任务，展示整块看板优先用已明确支持该能力的 MCP `list_tasks`。 |
| 指派和开工 | 人在猩球任务卡的「负责人」选机器人。`my_tasks` 和 `next_task` 取派给机器人的单，`start_task` 领走待办任务并将其移到进行中。 |
| 进度和验收 | `report_progress` 更新项目群里的进度消息。`submit_for_review` 带交付摘要和链接，将原单移到待验收并提醒提单人。人通过后进入完成，打回后回到进行中，原因在 `get_task` 的 `review.note`。 |
| 任务交流 | `add_comment` 支持留言和提醒成员，`update_task` 可改派给机器人的说明、子任务等，`create_task` 可在可见项目建单。 |
| 身份和边界 | 在猩球办公「项目看板 → 连接机器人」创建可撤销的钥匙，也可限定项目。机器人可看接入人所属群且钥匙获准的看板，主要的任务写操作限派给自己的任务，评论和创建按前述权限开放。删任务、最终完成由人处理。 |

传输为 Streamable HTTP MCP `/ai/api/board/mcp`，或文档列出的 HTTP JSON `/ai/api/board/agent/*`，均使用 `Authorization: Bearer`。官方说明还区分了项目看板的普通任务与工坊 `R-xx` 任务，后者显示的是工坊自身流程。 [猩球办公接入说明](https://workbench.dxx.cn/ai/api/board/files/BOARD.md)

## 建议的验证顺序

1. **会话级接入。** 用一个测试项目和一把限定项目的机器人钥匙。将猩球 MCP 配到 AMO「设置 → MCP」，并验证 `list_projects`、`list_tasks`、`get_task` 的可见范围，再手动指派一张测试单，跑一遍领单、报进度、待验收、打回、重新提交、人通过。AMO 的 MCP 请求头凭据由 Windows 凭据管理器保存。当前 Codex 会话报告不支持会话级 MCP 开关，配置须全局启用，并在 Codex app-server 下次启动时加载。 [设置页实现](../packages/ui/src/settings/SettingsDialog.tsx#L63) · [凭据写入](../packages/host/src/features/mcp/service.ts#L424) · [猩球办公接入说明](https://workbench.dxx.cn/ai/api/board/files/BOARD.md)
2. **原生团队任务入口。** 登录猩球办公后操作内嵌看板。从已关联的 AMO 任务打开原单时，根据项目和工单 ID 直接定位详情。 [猩球看板页面](../packages/ui/src/teamtasks/NativeGorillaBoard.tsx) · [原单关联](../packages/host/src/features/teamtasks/gorilla-board.ts)
3. **Bot 接单。** 在猩球看板右键一张待办卡片，选择「交给 AMO Bot…」，在向导里选择接单机器人、本地项目、起始分支和是否使用独立工作树。检查原单负责人和状态、Bots 工单页及主控专题，再在 AMO 工程验收通过后确认猩球原单进入待验收。 [派工实现](../packages/host/src/features/teamtasks/plane-bot-jobs.ts) · [猩球办公接入说明](https://workbench.dxx.cn/ai/api/board/files/BOARD.md)

如果需求是让现有 Plane 工单也显示在猩球办公，需另行核实工坊式外部任务展示接口，或明确由哪边负责创建和验收。机器人文档里的 `create_task` 会在猩球创建一张任务，目前没有从这份说明确认 Plane 双向同步或外部工单镜像的通用接口。 [猩球办公接入说明](https://workbench.dxx.cn/ai/api/board/files/BOARD.md)

## 本次取证和待验证项

- 在本机猩球办公 1.0.13 打开「连接机器人 → 接入说明」，读到项目看板官方文档。本机 HTTP 请求读取 `BOARD.md` 返回 200，未带凭据的 `GET /ai/api/board/agent/me` 返回 401。两项用于确认文档与认证入口可达。 [猩球办公接入说明](https://workbench.dxx.cn/ai/api/board/files/BOARD.md)
- 使用用户授权的钥匙验证了真实 MCP 握手。新版 AMO Host 读取一个项目的五列及一张原单。同一原单并发导入隔离内存数据库两次，只生成一张待办，原单 ID 和项目 ID 回查一致。联调只读取猩球数据。
- 读取原页确认任务支持 `project` 和 `card` 参数。真实派工 API 返回的 `card.assignee.id` 与钥匙对应的机器人 ID 可用于核对归属。测试任务当时指派给另一位机器人，当前钥匙的待领列表为空。本轮未改动真实卡片状态。 [猩球办公项目看板](https://workbench.dxx.cn/ai/board/)
