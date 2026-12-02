---
name: amo-unity-acceptance
description: Prepare, queue, and diagnose PlayMode acceptance for AMO Studio Plane work items using a sparse execution tree and the shared full Unity project.
---

# AMO Studio 共享 Unity 验收

1. **固定条件。** 用 `plane_task_get` 读取原单和批准范围。将每项要求写成可观察的断言，记录目标对象、状态、预期值或容差，以及在哪一帧或哪段时间读取。总主控把同一顺序交给执行卡。共享稀疏树只追加需要修改的路径。
2. **准备单场景用例。** 在执行树内沿用项目现有的 PlayMode 测试程序集，用一个可筛选的 `[UnityTest]` 加载真实示例场景和业务组件，固定输入与初始状态。验证过渡时逐次采样，验证终态时等到预期状态并设超时。记录真实 UI 文本、可见性、布局或状态值。把完整的 `命名空间.类型.方法` 和断言对应关系交给总主控。
3. **输出同一轮的证据。** 基于真实渲染保存 `AMO_UNITY_EVIDENCE_DIR/frames/frame-0000.png` 起的画面。在 60 Hz 模拟中每四帧取样一次。`frame-index.tsv` 前三列为 `index\tunityFrame\tseconds`，序号从 0 连续递增，相对时间为 `index / 15`。画面就绪时打印一次 `AMO_UNITY_RUN_READY`，然后按顺序打印每项 `AMO_UNITY_CHECK {"index":1,"passed":true,"observed":"首帧实际显示 999.9K"}`。`observed` 使用对象实际读值，`index` 从 1 开始，全部记录后打印一次 `AMO_UNITY_RUN_COMPLETE`。
4. **提交候选。** 总主控收齐并审核下级交付。在 `task_submit_result` 填写有序的 `acceptanceChecks`、实际已有的验证证据和 `unityPlayModeTest` 完整名字。Host 冻结候选后自动排队，并串行复用共享全量工程及其 Library。让出回合等结果通知。延续旧 Editor 静态入口时用 `plane_unity_verification` 的 `start`。
5. **核对本轮。** 收到通知后用 `plane_unity_verification` 的 `status` 读候选提交、测试入口、运行 ID、状态与实测。确认所有条件和帧证据与工单对应后，用 `report` 记录本轮判定。对于失败，先区分场景断言、编译或导入、环境与候选工作树拦截，再修复对应原因。环境恢复后可用 `start` 和同一测试重跑。回放与测试满足本版工单时，请用户做最终验收。

排障时从 AMO Studio 的 `studio/` 运行 `node scripts/review-unity-evidence.mjs <运行目录> <候选完整提交> <完成条件数>`。脚本复核已有 NUnit、断言和帧索引，给出可从产物读取的耗时。共享验收树复核结论和人工审批状态以 Studio 里的同一运行记录为准。
