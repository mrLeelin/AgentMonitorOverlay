# Plane 团队任务接入

Studio 左栏「团队任务」现在打开猩球办公。已关联的 Plane 工单仍可在 Studio 处理，并可通过「打开原单」跳到浏览器查看。

复测接单、真实 Unity 运行及验收时，可以复用 [JellybeanUnity 锦标赛奖励弹窗回归基准](baselines/README.md)，每张新工单生成自己的实测证据。

## 准备 Plane

1. 从对应的 Plane v1.5.0 源码生成覆盖目录。

   ```sh
   python /path/to/amo/studio/integrations/plane/prepare_overlay.py --source /path/to/plane-v1.5.0 --output /path/to/studio-plane-overlay
   ```

2. 在 `plane.env` 里设置 `AMO_PLANE_OVERLAY_DIR` 为覆盖目录的绝对路径。新看板使用 Plane 项目权限，可读取自定义状态。
3. 将此覆盖叠加到已有 Compose 配置，更新 Plane 的 `api` 服务。沿用原工作区和数据卷。此前部署过 Studio 工作流覆盖的环境也需要重新生成整个覆盖目录，以恢复 Plane 自带的创建和状态更新行为。

   ```sh
   docker compose --env-file plane.env -f docker-compose.yml -f /path/to/amo/studio/integrations/plane/compose.studio.yml up -d --no-deps --force-recreate api
   ```

## 在 Studio 使用

从已关联的 Studio 任务，或侧栏机器人名下的工单摘要，进入既有工单。机器人在每张工单的专属专题带队，并提醒你到工程中验收。接单时选择的本地工程和工作树方式会沿用到返工。

工程验收通过后，Plane 将原单移到项目的「待验收」或「待审核」，记录这一轮交付，并给原单发起人发送验收通知。项目需要配置验收状态。发起人对当前交付单独评论「验收通过」或「验收成功」，原单进入 Done（完成）或 Cancelled（已取消），原单已归档，或 Studio 确认原项目已找不到原单，满足任一项即可在机器人对话中打开工单，点击「归档工单专题」。这个操作只归档 Studio 内的专题、画布、任务和会话。原单仍可编辑且发起人尚未确认交付时，可以在归档前通过机器人主聊天跟进评论或发起返工。接单和工程验收流程需要支持对应接口的 Plane API 覆盖层。

接单后，现任总主控用 `decision_request` 并显式指定 `audience: "plane-requester"` 请求发起人补充信息或确认需求。Studio 会在 Plane 原单发表评论并发送站内通知。发起人按评论中的 `回复 <提问编号>：你的答复` 格式留言，Host 在后台检测并把答复送回原主控会话。默认提问留在 Studio，项目、Git 基准和授权确认也在 Studio 处理。用编号可以区分同一工单里的多个问题。工作台关闭时，运行中的 Host 仍会检查。需要支持提问的 Plane API 覆盖层。

Studio 将已有的 Plane 连接和所选项目保存在本机数据目录的 `plane-team-board.json`。令牌使用 Windows DPAPI 加密，由 Host 发起 API 请求。

「设置 → 高级设置 → 功能开关 → 团队任务」是本机开关。初次以当前账号的已有团队看板配置为准。关闭后收起团队入口并停用原单读取，已保存的连接和个人任务原单关联可在重新开启后继续使用。

已有关联的 Studio 任务会提示会话在开工前调用 `plane_task_get`。工具从当前任务定位原单，返回实时详情和父项，以及子项、关联项、评论、活动、文件、链接各列表。列表带 `nextOffset` 时，可用对应的 `section` 和 `offset` 继续读取。长说明用 `section: "description"` 续读。长评论用 `section: "comment"` 并带上 `commentId` 和偏移量续读。按需用 `plane_task_file` 读取原单附件或上传的内嵌图片。更新部署时需要同时更新 Plane API 覆盖文件和 Studio Host。
