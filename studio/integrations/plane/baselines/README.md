# JellybeanUnity 锦标赛奖励弹窗回归基准

该基准用于从新建 Plane 工单开始，重复验证 Bot 接单、独立执行树、主控复审、共享 Unity 运行、验收交付和 Plane 回写。每单使用本轮生成的 NUnit、连续帧和视频。

- 已验证的项目基准为 `2b573f4fd92be6913624f8b973ce785131c8d2fd`，TALUO-39 通过的候选为 `968648ae56db02d37be752a1f957a5f6e344f23c`。
- [`jellybean-tournament-reward.patch`](jellybean-tournament-reward.patch) 只添加 `JellybeanUnity/Assets/Tests.meta` 和 `JellybeanUnity/Assets/Tests/PlayMode` 下的测试代码、程序集定义和元数据。
- 入口为 `MagicWarrior.Tests.PlayMode.TournamentsFinishedRewardTests.ReopensAndClosesTournamentRewards`。原验收环境为 Unity `6000.3.6f1`，Android 构建目标的 Editor PlayMode。夹具经现有 UIManager、Prefab、Animator 和实体逻辑运行，使用固定的离线输入。

## 跑一张新工单

1. 在 Plane 创建新工单，选择 JellybeanUnity 和独立工作树。将补丁和下面的七项检查交给总主控。
2. 执行卡在本单执行树根目录核对批准的 Git 基准及现有差异。先运行 `git apply --check <补丁绝对路径>`，成功后在同一执行树运行 `git apply <补丁绝对路径>`。检查差异仅含补丁中的测试范围。较新项目版本必须重新验证整轮行为。
3. 主控验收夹具后，用同一顺序填写 `acceptanceChecks`，以及上面的 `unityPlayModeTest` 完整方法名提交候选。Host 冻结并排队。主控收到通知后核对本轮运行 ID、七项断言及新视频，再报告本版判定。
4. 记录创建、接单、工作树和派工、候选提交、队列和 Unity、编码、主控报告及人工验收的起止。最终工程审批及发起人确认按 [Plane 工作流](../README.md) 执行。

### 验收断言顺序

1. 首次进场完成一次，弹窗可见，面板和按钮进入可交互稳定态。
2. 显示排名 3、奖励标题、体力 125 与钻石 27，两个条目的图标和数量已绑定。
3. 重复输入产生一次有效指针点击和一次关窗，离线奖励表现有两个粒子实体，实际货币刷新为零。
4. 入场途中触发关闭，不再收到进场完成，退出和关闭完成各发生一次。
5. 连续两轮开关保持同一弹窗实例，每轮都到达可领取状态并正确关闭。
6. 同一实例重开后排名刷新为 8，仅保留体力 319，旧奖励条目已移除。
7. 退出采样达到预期位置和透明度，最终弹窗隐藏、关闭射线检测并清理子条目。

这是离线弹窗回归，物理触控、系统返回键、独立遮罩点击和服务端结算需另行验收。

新场景搭建先用真实 Prefab 验证一次打开、操作、关闭，再补齐复杂断言和录像。共享树有锁或残留时等环境恢复后重试同一候选。候选自身有问题时，执行卡修复测试或业务后由主控重新提交候选。
