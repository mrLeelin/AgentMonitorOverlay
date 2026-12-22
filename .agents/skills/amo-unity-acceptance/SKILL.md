---
name: amo-unity-acceptance
description: Prepare, queue, and diagnose PlayMode acceptance for AMO Studio Gorilla work items using a sparse execution tree and the shared full Unity project.
---

# AMO Studio 共享 Unity 验收

1. **固定条件与首屏门禁。** 用 `team_task_get` 读取原单和批准范围。将每项要求写成可观察的断言，记录目标对象、状态、预期值或容差，以及在哪一帧或哪段时间读取，并把真实需要复用的工程入口（如正式窗口基类、配置与公用组件路径）一并固定。总主控把同一顺序交给主实现执行卡。涉及界面或完整玩法链路时，首轮先从正式入口验收同分辨率首屏图（允许美术占位，禁止假入口或单独场景拖 Prefab 截静图），对齐布局方向后再补齐完整玩法与动效。共享稀疏树只追加需要修改的路径。
2. **准备单场景用例并先过本地预编译。** 在执行树内沿用项目现有的 PlayMode 测试程序集，用一个可筛选的 `[UnityTest]` 加载真实示例场景和业务组件，固定输入与初始状态。首次接入从未跑通的新界面时，先写最小「开窗 → 核心操作 → 关窗」探针验证离线依赖，再补齐全部业务断言。验证过渡时逐次采样，验证终态时等到预期状态并设超时。记录真实 UI 文本、可见性、布局或状态值。动态绑定用两组不同的夹具输入驱动正式入口，分别断言最终显示，并按适用情况覆盖刷新、关闭重开和列表复用。**Host 启动契约与自包含隔离**：Studio 共享 Unity 验收直接在当前本机用户的共享全量验收树以 `-batchmode -runTests -testPlatform PlayMode -testFilter <完整方法名>` 启动 `Unity.exe`，仅额外注入 `AMO_UNITY_EVIDENCE_DIR`、`AMO_UNITY_RUN_ID`、`AMO_UNITY_COMMIT`，**不提供**独立 Windows 用户、系统断网或外部启动脚本包装器；测试必须在 C# 夹具内拦截网络和登录，存档使用内存替身或测试专用键。对位、模拟奖励和异常数据只从夹具注入，禁止临时改正式代码、配置、资源或真实 `PlayerPrefs`。即使测试中断也不得污染真实数据。禁止依赖外部启动器、独立 Windows 账号、标记文件或自定义环境变量，也不要为此向用户提问。**提交交付前务必运行本地 Unity Roslyn 预编译与 `.meta` GUID 校验**：从 AMO Studio 的 `studio/` 运行 `node scripts/unity-precompile-check.mjs <测试.asmdef路径>`（可用 `--unity-project` 指定完整工程或共享验收树；若当前沙箱限制 Node 启动子进程，加 `--emit-rsp` 生成响应文件再由 shell 直接运行返回的 `powershellCommand`），0 错误通过后再交付，避免把低级编译/引用错误拖进共享 Unity 排队。把完整的 `命名空间.类型.方法` 和断言对应关系交给总主控。
3. **输出同一轮的证据。** 基于真实渲染保存 `AMO_UNITY_EVIDENCE_DIR/frames/frame-0000.png` 起的画面（需要关联运行标识时直接读取 `AMO_UNITY_RUN_ID` 和 `AMO_UNITY_COMMIT`）。在 60 Hz 模拟中每四帧取样一次。`frame-index.tsv` 前三列为 `index\tunityFrame\tseconds`，序号从 0 连续递增，相对时间为 `index / 15`。画面就绪时打印一次 `AMO_UNITY_RUN_READY`，然后按顺序打印每项 `AMO_UNITY_CHECK {"index":1,"passed":true,"observed":"首帧实际显示 999.9K"}`。`observed` 使用对象实际读值，`index` 从 1 开始，全部记录后打印一次 `AMO_UNITY_RUN_COMPLETE`。
4. **提交候选。** 总主控先审核执行卡的源码、测试入口、预编译和 GUID 证据。核对本任务的新增文件和差异，确认没有写死的样例、调试分支、测试资源引用或强制覆盖进入正式路径。发现残留先清除并复测。此时 PlayMode 各项填 `unverified`。Host 只能在主控验收执行卡并提交候选后生成 runId、NUnit 和录像。在主控的 `task_submit_result` 填有序 `acceptanceChecks` 和完整 `unityPlayModeTest`。Host 冻结后排队，串行复用共享全量工程及其 Library。让出回合等结果通知。旧 Editor 静态入口用 `team_unity_verification` 的 `start`。
5. **核对本轮。** 等待验收期间，用 `task_message(purpose=inquiry)` 向执行卡只读取证。收到通知后用 `team_unity_verification(action=status)` 核对候选提交、运行 ID、失败阶段和实测。涉及动态 UI 时核对两组输入及各自实际显示值，截图或独立子控件测试不能单独证明绑定正确。需要细节时用 `action=log` 读取同轮日志或 NUnit。
   - **验收环境失败。** 保留候选和 SHA。每轮启动前由 Host 确认验收 Editor 已退出，直接清理登记的共享验收树并恢复冻结提交，只复用 `Library` 导入缓存。主控用 `status` 和 `log` 核对失败点。若 Host 仍报目录、锁或清理错误，把运行 ID、候选 SHA 和具体错误交给 Host 管理方。环境恢复后用 `action=start` 复测原候选，核对返回的 SHA 和新运行 ID，再等待 Host 通知。
   - **编译、候选预检或业务断言失败。** 用 `report` 记录实际失败项。用失败候选的 `git ls-tree` 核对 Git 根目录相对路径，已有文件填 `repairPaths`，确实要新增的文件填 `newRepairPaths`。若保存后的路径有误，用 `correct-repair-paths` 带失败 `runId` 和两份完整路径列表更正。Host 保留原报告，并自动恢复真正包含返工改动的误退候选。
6. **原树修复。** 已接工单始终允许修复完成条件涉及的生产缺陷。让原执行卡修复相关代码、Prefab、资源或配置，检查实际差异后提交新候选，不另开并行补丁卡或验证卡抢占共享工作树与验收队列。Host 拦截只改无关文件的候选。连续复现同一失败后重新定位原因，核对实际修复再启动验收。变更项目、基准或业务需求时才提请决策。当前候选的测试和回放满足工单条件后，交给用户最终验收。

排障时从 AMO Studio 的 `studio/` 运行 `node scripts/review-unity-evidence.mjs <运行目录> <候选完整提交> <完成条件数>`。脚本复核已有 NUnit、断言和帧索引，给出可从产物读取的耗时。共享验收树复核结论和人工审批状态以 Studio 里的同一运行记录为准。
