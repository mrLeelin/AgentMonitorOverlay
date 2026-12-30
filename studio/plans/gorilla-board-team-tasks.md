# 猩球办公项目看板接入 AMO 团队任务

> 状态：已实现猩球原页嵌入、单钥匙自动保存「团队任务设置」及右键接入标准 Bot 工单流程。2026-12-08 用户定：彻底删除历史 Plane 看板与内嵌视图代码；「团队任务设置」仅保留单把猩球机器人钥匙（自动保存）；保留 Bot 工单，将猩球卡片右键派工接入标准两步「交给 Bot」向导，按单选择机器人、本地项目与是否开启独立工作树。2026-12-10 真实看板两单自动接入、独立专题和主控、交付回写及猩球最终验收已实测。原卡打回后需要从 Studio 工单提交反馈才能继续。右键向导待真实单复验。

2026-12-09 移除 Plane 接入。接单、提问、原单读取、交付和最终验收通过猩球办公完成。已有本地任务和聊天保留。

## 结论

左栏「团队任务」在 Electron 网页视图中加载猩球办公原页，跟随 Studio 的实际明暗主题。独立网页视图使用猩球的官方登录及独立浏览会话。拖动、编辑、评论和分配负责人按猩球账号的原有权限执行。「查看原单」用项目和任务 ID 打开原页详情。「团队任务设置」打开「设置 → 平台接入 → 猩球办公 → 团队任务」，可开关左栏入口及管理看板机器人钥匙。验证通过的钥匙自动保存到 Windows 凭据管理器，同时展示已授权看板。 [猩球办公接入说明](https://workbench.dxx.cn/ai/api/board/files/BOARD.md) · [内嵌网页实现](../packages/app/src/platforms/gorilla/board-view.ts) · [猩球办公 Host 接入](../packages/host/src/features/gorilla/board.ts) · [团队任务设置](../packages/ui/src/platforms/gorilla/BoardSettings.tsx)

右键卡片选择「交给 AMO Bot…」后，若尚未连接猩球机器人钥匙则先引导连接并自动衔接；已连接时直接打开标准两步「交给 Bot」向导（`PlaneBotIntakeDialog`），按单选择接单机器人、本地 Git 项目、起始分支与是否开启独立工作树（不记忆全局接单绑定、取消后台自动查收）。点击「开始接单」前由 Host 校验卡片、机器人和 Git 基准，再以猩球网页登录身份更新原单负责人，最后接入 `PlaneBotJobs` 领单、建主控专题、在 Bots 侧栏与工单页展示并在人工验收后提交猩球待验收。 [猩球看板宿主页面](../packages/ui/src/teamtasks/NativeGorillaBoard.tsx) · [Bot 工单后端](../packages/host/src/features/teamtasks/plane-bot-jobs.ts)

## 工单专属聊天（2026-12-09 用户定）

每张已接工单有一个专属 Bot 聊天和一个执行专题。接单后先创建聊天，获执行名额后为同一张单建立专题。用户平时在专属聊天里问进度、讨论和反馈，明确的修改要求由机器人转给专题的总主控。已有未归档工单在 Host 加载时补齐聊天。主聊天继续用于机器人的日常对话和工单总览。

## 接单提问（2026-12-09 用户定）

- 只有原单本身没写清的事（需求、规格、缺的 Figma 链接或素材）才评论到原单（`decision_request` 的 `audience: "plane-requester"`）。原单已经给了、只是要在本机操作的事（打开已知的 Figma 文件或插件、连接 Relay、启动 Unity、本机登录或权限）只有本机用户能处理，走默认的本地提问，Bot 状态显示「需要你」。这一条只靠提示词约束，Host 不拦：它分不清一个问题是不是本机的事。
- 评论只 @ 验收人，即卡片的 `requester`（没有时取 `kind` 为 `person` 的 `createdBy`，缺 `kind` 的不算）。负责人是机器人自己，不 @。拿不到验收人 id 时不发评论，报错。2026-12-09 用户定：每道题最多发两次。最后一次读卡、核对提问还有效后，真正发评论之前先在 `planeDelivery` 记下验收人和发送时间（`sentAt`），重发时同时记下 `reposted`。断网、超时、4xx 或 5xx 都占用一次，Host 重启也继续按记录查原单。每次发送后先查五分钟，期间界面显示「正在核对猩球原单上的提问评论」。第一次还是找不到才重发一次，两次都找不到就提示到原单核对并在 Studio 答复。收到回执或任一次读卡看到编号就记为已确认（`confirmed`），即使答复乱序也保留确认。已确认的评论找不到时提示到 Studio 答复，原评论重新出现后恢复收答。卡片换提单人，重发仍 @ 原验收人。记录发送时间和验收人都不会立即补跑一轮。
- 机器人评论的最后一行是「（提问编号：dec-…）」，按这一行认评论，正文里引用的编号不算。看到过这个编号的提问不会重发，新问题也不会拿到旧问题的答复。旧版已标为发出的提问也按已确认处理。
- 机器人提问之后，只有被 @ 的验收人在这张卡上的新评论算答复，到机器人下一条评论为止。前后按原单返回的评论顺序算，不按时间重排（缺时间的旧评论会被排到最后，冒充答复）。猩球文档没写明评论按从旧到新返回（12-09 实测是），所以要靠时间核对（2026-12-09 用户定收紧）：能解析的时间和返回顺序对不上，或者回复没带时间、时间不晚于提问时，都不自动收答，这次提问标成同步失败，提示到原单核对后在 Studio 里直接回答。真实接口每条评论都带 `createdAt`，平时碰不到。第一条回复到了再等 60 秒，把这段时间里的几条合在一起，交回总主控会话后自动继续（用户选的方案 B）。超过 2000 字时截断，并注明「后面的内容见原单评论」。其他人和机器人自己的评论不算。
- 同一张卡一次只在原单上问一个问题，前一个答完才发下一个；否则第二个问题的评论会截断第一个问题的回复范围。
- 发评论前，在最后一次读卡之后再确认一次提问还有效、Host 没停，避免提问已被回答时还发出评论。Host 关闭时第一步就停轮询。
- 旧 Plane 原单的提问通道已随历史 Plane 接入一起删除（2026-12-09 用户确认不保留）。
- 定时读卡片用共用的 `TeamBoardPoller`（`packages/host/src/features/teamtasks/team-board-poller.ts`），避免重入，Host 停止时退出。一轮还在跑时，定时器跳过本次检查，提问和配置变更可触发补跑。2026-12-14 用户确定让 Studio 作为一个团队统一接单。「团队任务」统一管理看板与连接、Studio 接单和内部分配。先由 Studio 确定接单范围、本地项目和分支，再分配主控，见 [自动接单](studio-bots.md#自动接单)。
- 2026-12-09 只读核对过真实接口：`get_task` 返回 `card.requester { id, name }`、`card.createdBy { id, kind, name }`，评论的 `author { id, kind, name }` 和 `createdAt`（ISO 字符串）；`POST tasks/{id}/comments` 接受 `{ text, mentions: [id] }`。 [猩球办公接入说明](https://workbench.dxx.cn/ai/api/board/files/BOARD.md)

## 猩球办公已开放的能力

### 普通任务会话的评论和附件（2026-12-30）

启用团队任务并连接看板机器人后，使用 `team_task_get({ticket:"#编号"})` 或传入 `cd_…` 工单 ID，核对返回的项目、编号和标题。已关联原单的任务只能指定对应工单。省略 ticket 仍沿用原单读取方式，本地待办的桌面登录态只用于读取。

- 本人授权后，`team_task_comment({target,text,mentions})` 发文字评论。target 直接使用查询结果中的同名对象，可选的 mentions 填项目成员 ID。
- `team_task_upload({target,path})` 从当前会话工作目录上传一个现有文件。机器人须为直接负责人。图片支持 PNG、JPEG、GIF、WebP，最大 20 MB。视频支持 MP4、WebM，最大 100 MB。
- 两个工具分别请求确认。猩球机器人接口将文件放在工单附件区，评论只传文字和提醒成员。上传成功后可以在评论中说明文件名。回执不明时先回读工单核实，不自动重试。受管工单保留提问与交付流程。

### 看板机器人接口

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
2. **原生团队任务入口。** 登录猩球办公后操作内嵌看板。从已关联的 AMO 任务打开原单时，根据项目和工单 ID 直接定位详情。 [猩球看板页面](../packages/ui/src/teamtasks/NativeGorillaBoard.tsx) · [原单关联](../packages/host/src/features/gorilla/board.ts)
3. **Bot 接单。** 在猩球看板右键一张待办卡片，选择「交给 AMO Bot…」，在向导里选择接单机器人、本地项目、起始分支和是否使用独立工作树。检查原单负责人和状态、Bots 工单页及主控专题，再在 AMO 工程验收通过后确认猩球原单进入待验收。 [派工实现](../packages/host/src/features/teamtasks/plane-bot-jobs.ts) · [猩球办公接入说明](https://workbench.dxx.cn/ai/api/board/files/BOARD.md)

## 2026-12-10 专用工单实测

使用真实猩球看板、运行中的 AMO Host 和 AmoStudio 基准 `835d869471550d52d3edb3c4ea30b481427f2224`。同一专用 Bot「猩球专用验收 1210-R1」使用 `gpt-6-luna`、低思考，自动接单限定当前看板、标题 `[AMO-E2E-1210-R1]` 和验收人李林。确认两单接入后关闭专用 Bot 的自动接单。测试内容是只读算式核验。

| 猩球原单 | 自动领单时间（UTC+8） | Studio 专题 | 工单聊天 | 总主控任务与会话 |
| --- | --- | --- | --- | --- |
| [#6 交付与退回](https://workbench.dxx.cn/ai/board/?project=pj_slfclnsphfcca07&card=cd_pkcqopbd5610de81) | 19:46:45 | `tp-b1729824-c5ed-4608-ad45-38540d73b1e4` | `s-plane-ticket-167bcc70-d8b4-4e99-977c-e54808a712d1` | `task-3e80e13e-375b-41ff-9c40-2f8107390023` / `s-lead-20aec04a-6a70-4ebd-ab3d-c52513deceaf` |
| [#7 独立专题](https://workbench.dxx.cn/ai/board/?project=pj_slfclnsphfcca07&card=cd_gnuyr7mvtsg1861) | 19:47:05 | `tp-64b2fc35-4cd2-46b7-b533-42eb8942a843` | `s-plane-ticket-4e3605c3-29de-48ab-a385-523a8b3b3371` | `task-a103b235-95af-4ba8-a629-14d16118562d` / `s-lead-51a11692-58a6-437a-bf3b-d9a6f72e8d8a` |

- #6 首轮 Studio 通过 `result-30d8017d-4472-4fd9-8376-9d940342c137`，19:48:24 写回待验收，猩球交付记录 `cm_tfjncnackmyy3833`。在猩球原卡点「打回」，原单返回进行中，退回记录 `cm_pbt3dekqvipc8d39`，要求重交 `AMO-E2E-A-V2` 并补逆算证据。
- 原卡打回后 Studio 保持首轮已回写状态。当前回查只同步最终通过。将原卡退回意见原文从同一 Studio 工单的反馈入口转入后，首轮结果变为 `returned`，原专题和根任务继续工作，原主控会话收到消息 `lead-input-3bf870f1-74f9-46c4-8e15-873dee692f47`。
- #6 原主控会话提交 `AMO-E2E-A-V2`（`result-ad4b18f2-74c3-4a1f-b793-9c047462a24d`），19:50:44 第二次回写，随后在猩球点「通过」。原卡位于「完成」，Studio 保存 `gorilla-done:result-ad4b18f2-74c3-4a1f-b793-9c047462a24d`。首轮和第二轮回写均可查询。
- #7 首次根交付将直属交付 ID 抄错，Studio 验收返回 409。通过 Studio 退回，原主控更正后沿用原执行卡重新提交 `result-5f41bafc-00ed-4597-ba6f-45f65f053e32`，19:51:14 写回。猩球通过后原卡位于「完成」，Studio 保存 `gorilla-done:result-5f41bafc-00ed-4597-ba6f-45f65f053e32`。两卡的专题、根任务和会话 ID 在接单与最终验收的快照中一致。

保留原卡、专题和会话。分阶段的 Host 状态、交付、回写凭据及原卡反馈观察记录见本机 `studio/.data/common/gorilla-e2e-1210-r1.jsonl`。


## 本次取证和待验证项

- 在本机猩球办公 1.0.13 打开「连接机器人 → 接入说明」，读到项目看板官方文档。本机 HTTP 请求读取 `BOARD.md` 返回 200，未带凭据的 `GET /ai/api/board/agent/me` 返回 401。两项用于确认文档与认证入口可达。 [猩球办公接入说明](https://workbench.dxx.cn/ai/api/board/files/BOARD.md)
- 使用用户授权的钥匙验证了真实 MCP 握手。新版 AMO Host 读取一个项目的五列及一张原单。同一原单并发导入隔离内存数据库两次，只生成一张待办，原单 ID 和项目 ID 回查一致。联调只读取猩球数据。
- 读取原页确认任务支持 `project` 和 `card` 参数。真实派工 API 返回的 `card.assignee.id` 与钥匙对应的机器人 ID 可用于核对归属。测试任务当时指派给另一位机器人，当前钥匙的待领列表为空。本轮未改动真实卡片状态。 [猩球办公项目看板](https://workbench.dxx.cn/ai/board/)
