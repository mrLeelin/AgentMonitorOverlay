---
name: amo-unity-acceptance
description: Prepare, queue, and diagnose PlayMode acceptance for AMO Studio Plane work items using a sparse execution tree and the shared full Unity project.
---

# AMO Studio 共享 Unity 验收

1. **固定条件。** 用 `plane_task_get` 读取原单和批准范围。将每项要求写成可观察的断言，记录目标对象、状态、预期值或容差，以及在哪一帧或哪段时间读取。总主控把同一顺序交给执行卡。共享稀疏树只追加需要修改的路径。
2. **准备单场景用例并先过本地预编译。** 在执行树内沿用项目现有的 PlayMode 测试程序集，用一个可筛选的 `[UnityTest]` 加载真实示例场景和业务组件，固定输入与初始状态。首次接入从未跑通的新界面时，先写最小「开窗 → 核心操作 → 关窗」探针验证离线依赖，再补齐全部业务断言。验证过渡时逐次采样，验证终态时等到预期状态并设超时。记录真实 UI 文本、可见性、布局或状态值。**提交交付前务必运行本地 Unity Roslyn 预编译与 `.meta` GUID 校验**：从 AMO Studio 的 `studio/` 运行 `node scripts/unity-precompile-check.mjs <测试.asmdef路径>`（可用 `--unity-project` 指定完整工程或共享验收树；若当前沙箱限制 Node 启动子进程，加 `--emit-rsp` 生成响应文件再由 shell 直接运行返回的 `powershellCommand`），0 错误通过后再交付，避免把低级编译/引用错误拖进共享 Unity 排队。把完整的 `命名空间.类型.方法` 和断言对应关系交给总主控。
3. **输出同一轮的证据。** 基于真实渲染保存 `AMO_UNITY_EVIDENCE_DIR/frames/frame-0000.png` 起的画面。在 60 Hz 模拟中每四帧取样一次。`frame-index.tsv` 前三列为 `index\tunityFrame\tseconds`，序号从 0 连续递增，相对时间为 `index / 15`。画面就绪时打印一次 `AMO_UNITY_RUN_READY`，然后按顺序打印每项 `AMO_UNITY_CHECK {"index":1,"passed":true,"observed":"首帧实际显示 999.9K"}`。`observed` 使用对象实际读值，`index` 从 1 开始，全部记录后打印一次 `AMO_UNITY_RUN_COMPLETE`。
4. **提交候选。** 总主控先审核执行卡的源码、测试入口、预编译和 GUID 证据。此时 PlayMode 各项填 `unverified`。Host 只能在主控验收执行卡并提交候选后生成 runId、NUnit 和录像。在主控的 `task_submit_result` 填有序 `acceptanceChecks` 和完整 `unityPlayModeTest`。Host 冻结后排队，串行复用共享全量工程及其 Library。让出回合等结果通知。旧 Editor 静态入口用 `plane_unity_verification` 的 `start`。
5. **核对本轮。** 等待验收期间，用 `task_message(purpose=inquiry)` 向执行卡只读取证。收到通知后用 `plane_unity_verification(action=status)` 读候选提交、运行 ID、状态和实测。用 `action=log` 读取同轮日志或 NUnit。失败先区分断言、编译、环境与候选预检。环境恢复后用 `start` 复测同一候选。其他失败用 `report` 记录实际失败项。用失败候选的 `git ls-tree` 核对 Git 根目录相对路径，已有文件填 `repairPaths`，确实要新增的文件填 `newRepairPaths`。若保存后的路径有误，用 `correct-repair-paths` 带失败 `runId` 和两份完整路径列表更正。Host 保留原报告，并自动恢复真正包含返工改动的误退候选。
6. **原树修复。** 已接工单始终允许修复完成条件涉及的生产缺陷。让原执行卡修复相关代码、Prefab、资源或配置，检查实际差异后提交新候选。Host 拦截只改无关文件的候选。连续复现同一失败后重新定位原因，核对实际修复再启动验收。变更项目、基准或业务需求时才提请决策。当前候选的测试和回放满足工单条件后，交给用户最终验收。

排障时从 AMO Studio 的 `studio/` 运行 `node scripts/review-unity-evidence.mjs <运行目录> <候选完整提交> <完成条件数>`。脚本复核已有 NUnit、断言和帧索引，给出可从产物读取的耗时。共享验收树复核结论和人工审批状态以 Studio 里的同一运行记录为准。
