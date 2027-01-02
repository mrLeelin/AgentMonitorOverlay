---
name: amo-unity-acceptance
description: Prepare and diagnose AMO Studio personal and team Unity Test acceptance, external test framework versions, background input and visual evidence without installing framework files into the Unity project.
---

# AMO Studio 共享 Unity 验收

## 先分流，再执行

- 先看个人 `team_unity_verification(action=status)` 或 `plan` 的 `acceptance`。团队、个人设置独立，机器人不能代替用户更改。前台只借用原工程已打开的 Editor，用 `unity_editor_slot(action=acquire)` 申请 `purpose=compile`、`purpose=inspect` 或已有 `testMethod`。不安装、不注入、不切换用户场景或分支。
- 原工程 `queued` 看 `waitReason` 和 `canClaim`。工作中收到可领取提醒或空闲时被唤醒，都要再次申请。只有 `acquired` 才能操作。长时间播放、暂停和编译都让行。
- 个人共享测试有源码时在 `plan` 附主方法的 `playModeFile`（相对 Git 根，含工程目录），沿用返回的 `shared.startFields` 启动。团队用交付时登记的文件。共享 `outcome.waitReason=preflight` 时已有运行号，尚无正式排位。只读预检通过后才排队。查 `checkout` 和 `position` 判断树排位，`externalEditor` 等该树的 Editor 退出。不要重复提交。预编译入口未声明文件时 `sourcePreflight=undeclared`，如实记录未做源码核验。

1. 个人本地主会话、工单总主控可用 `team_unity_verification(action=plan)`。将所需项目全部列在 `checks` 中，支持 source、editmode、compile、test、visual。先看 blocked。规划本身不排队、不启动进程、不产生验收回执。只做源码检查可选 source。编译、NUnit、画面按最完整的需要规划同一轮，工单逐项验收，视觉与交互保留真实画面。
2. 只针对已审查、无副作用、不依赖 Unity API 的独立静态方法，可传 `logic={sources:[工作目录相对 .cs 路径],cases:[{method:类型.方法,args:[参数],expected:预期}]}`。只支持 int32、bool 和 string。由执行者在分配目录用独立 Windows PowerShell 进程运行返回的 logic.powershell，单次编译多个输入。脚本执行本地代码，没有沙箱。禁止执行未核对源码、文件或网络写入、真实存档、静态初始化有副作用的逻辑。主控不得越权运行。检查 sources 摘要和每条 input、expected、actual、passed。编译器或依赖不兼容时回到对应的正式测试。禁止用替身改写被测业务。预检不等于 Unity 或业务验收。
3. 前台获权后按返回的脚本、样本和回执规则操作并交还。播放、暂停、编译、未保存场景、PID 或版本无法核对时让行。后台共享申请若 `waitReason=foreground`，等待用户在 Unity 验收插件中选择本次改后台或取消。`paused` 等用户恢复。严禁自行启动、重启或关闭 Editor。
4. 个人按 `status` 核对完整 `commit` 和 `dirtyPaths`。可先 `action=precheck` 做三态离线检查，未知和已通过都不能替代 Unity 实测。`plan`、`precheck` 和 `start` 可通过 `snapshotPaths` 只声明本轮需要的 Git 根相对文件。其余文件用 HEAD，不加入无关修改。移动资源须列新旧路径，已跟踪的 .meta 变更须单列。提供 `method` 和对应的 `editModeFile` 或 `playModeFile` 核对冻结源码，忽略目录中的本地文件不能用于隔离验收。用 `runId` 查询 `ephemeral` 及 `matchesWorkingTree`，后者只核对所选范围和基线。快照禁止正式交付或跨任务复用。干净提交和团队正式候选仍核对提交号，不自行建树。
5. 后台 `mode=editmode` 跑已有 EditMode，`test` 跑纯 PlayMode，`visual` 跑逐项断言和截图。纯测试明确无需图形时才传 `noGraphics=true`。Host 负责选择常驻或按次批处理，新增验收禁用依赖普通可见窗口的静态入口。组件测试从空测试场景加载真实对象，使用合成数据，禁止触碰真实玩家数据。

## 个人后台独立 EditMode 用例

个人任务已获准补测试但不能改原工程时，将可信的单个 UTF-8 测试文件写到 Git 根的 `UnityTests/EditMode/` 下，避免覆盖其他任务的用例。在 `plan`、`precheck` 和 `start` 上用 `testSource={file,assemblyReferences}` 单独指定 Git 根相对路径和所需的程序集名称。`method` 和 `additionalTests` 使用源码中的完整 C# 名称，不加运行器前缀。不能同时填 `editModeFile`、`playModeFile`，也不要在 `snapshotPaths` 中列独立用例。

业务版本只用当前提交时填 `businessSource=head`。若本轮有未提交业务改动，改填 `snapshotPaths`，二者互斥。预检后可将返回的 `testSource.sha256` 填入原请求，锁定启动时的测试文件。Host 在临时快照生成 Editor 测试程序集，原工作树无需 .meta 或 .asmdef。用运行号核对 NUnit 真实用例数、断言及环境恢复。个人结果不替代团队验收。详见[验收手册](../../../studio/docs/unity-acceptance.md)。

## 个人和团队共用的插件框架

静态步骤可用已有适配器的 `Session.Screenshot(label, png)`，每个步骤一张真实 PNG，也可以由原生夹具在 `AMO_UNITY_EVIDENCE_DIR/frames` 从 `frame-0000.png` 起连续编号。单图不需要清单，2 至 32 张独立截图在证据根目录写 `screenshots.json`，内容为按序排列的步骤名称数组。连续动作使用 `Frame` 和 `frame-index.tsv`，不要混合两种格式。查看 `screenshotPaths` 全部图片，独立截图的 `videoRanges` 以 0 为首张编号，单步可填相同起止序号。不得把无效的连续帧索引改写为静态截图通过验收。

个人任务需要真正重复执行时，在明确要求复测的 `start` 上使用 `rerun=true`，不与 `reuse` 共用。运行中同一申请仍会返回原运行号。核对新运行号、独立 NUnit、`outcome.report.execution`、进程号和环境状态。普通状态查询不触发复测。

1. 先用 `team_unity_verification(action=status)` 核对候选、要求和已有入口。公共测试库由 AMO Unity 验收插件提供。首次准备或内容版本更新时安装，同版校验摘要并复用，每个新进程仍须加载。禁止向 Unity 工程、执行树、验收树或交付添加框架、样本、DLL、包配置和程序集引用。禁止修改 Git 忽略规则。原工程只复用已有离线 EditMode 用例，不用 `newTest`、`install`、`changes` 安装或探测框架。
2. 自动 PlayMode 运行向已有适配器提供 `AMO_UNITY_KIT_DLL` 和身份字段。已有适配器加载 `Amo.Unity.Test.Session`，按主用例全名创建会话，提供日志和清理回调。用虚拟设备执行 `Probe` 和 `Gesture`，读取实际坐标、按下和命中结果。`Frame` 接收真实渲染的 PNG，`Check` 顺序断言，通过后调用 `Complete`，异常也须释放。没有现成适配器时不向工程添加引导脚本，不改配置。已有原生测试可以按原契约运行，不能据此宣称框架已加载。
3. 依赖框架时个人启动传 `requireFramework=true`，团队总主控提交传 `unityRequireFramework=true`。核对 `outcome.framework` 的版本、required、loaded 与运行或复用来源。缺少入口、加载或清理回执均视为未验证，不能取消必需条件重试。个人显式选 `mode=auto` 时无方法只编译、有方法跑 NUnit、有画面条件时走画面。需要截图或 GIF 时可直接选 `mode=visual`。团队按批准要求运行，不能降低验证级别。
4. 视觉验收只用本版真实截图或 GIF，不录屏、不要求视频。交互每步在提交前明确 `videoStep` 和可观察变化。`videoStep` 和 `videoRanges` 是保留的协议名，单张图使用 `first=0`、`last=0`。按实际帧核对 `videoRanges`、`outcome.visualAudit.warnings` 和关键区域。大面积高亮、纯色或步骤无明显变化须逐段查看。缺图、空场景、操作没送达或漏步应退回。合法淡入、静态展示等在 `visualReview` 写明起止帧和依据。没有告警不证明画面正确。失焦、锁屏和真机触控分别记录。
5. `additionalTests`（团队提交用 `unityAdditionalTests`）只放独立完整 NUnit 方法名。批量画面只由主方法上报，NUnit output 与日志逐行一致。双方明确允许的同工作区离线测试才可用 `reuse` 或 `unityReuse`，逐步画面不跨任务复用。解析异常时可在文末命令后加 `--recheck` 只读核查已结束的运行，保留原结论，画面验收缺少截图或 GIF、有效断言或来源证明不得通过。

## 共享工单的既有测试入口

由主控读取原单、批准范围、相关源码与依赖后决定验收方式。用 `team_unity_verification(action=plan)` 查看入口，局部验证在 checks 选 editmode，完整启动、跨场景、跨系统或依赖真实运行时生命周期时选 test。需要画面或交互时加 visual。规划不启动 Unity，不改变验收范围。

简单工单一张可写执行卡。按原单填写 `unityScope`，mode 取 `shared.runner`，reason 说明选择依据。completionCriteria 每项一行，实测项标 `[共享实测]`。visualSteps 记录需要画面的行号，从 1 起计所有非空行。把基准、已核实的源码、正式入口、隔离目录及工具用法一并传给执行卡。按用途核对 fixtures.recommendations 和 alternatives 的提交、文件、方法与依赖，旧结果不能替代本版实测。

局部验证先查 `amo_guide({section:"unity-editmode"})`。在 shared.file 编写单个 NUnit 测试，提交 unityEditModeTest 的 file、method、assemblyReferences。可按需填 uiKit 为 shared.uiKit 返回的摘要。Host 仅在冻结测试程序集加入预览工具、UGUI 引用和元数据。UiPreview.Run 提供隔离预览、真实 Prefab、射线点击、截图、断言与清理。已有相同测试时只补缺失步骤。窗口依赖管理器时经项目正式开关入口和对象池管理，不能绕过注册与回收。纯逻辑不使用 uiKit，无画面与交互要求时才填 logicOnly=true。

旧候选缺少入口且 status.canReworkEntry 为真时，用 action=rework-entry 传当前 resultId、commit，收到 returned 后重开原卡补测，保留业务改动。

项目要求零改动时，只读核对下文涉及的已有测试、程序集和资源。如果没有相应入口，报告缺口。下文新增或修复夹具、暂存文件的步骤仅适用于另行允许修改该项目的任务，不能用于安装公共框架。

1. **固定验收条件。** 从正式入口验证本单要求的界面状态与操作。逐项记录预期、实测和必要图片，动态绑定至少两组不同输入，对照各字段最终显示，按需覆盖刷新、关闭重开与列表复用。视觉优化对比同条件的修改前后图。只按需追加稀疏路径。
2. **仅完整 PlayMode 流程需要下面的场景准备。** 在执行树内先核对目标版本的 `.amo/acceptance.json`。临时夹具仅放在 `fixturePaths` 指定的专用目录，路径以仓库根为准。旧工程只有在目标版本明确忽略唯一的专用测试目录且该目录没有已跟踪文件时才可沿用。无法确认时先核实配置，不能自选目录。禁止把正式资源放入专用目录或从正式资源引用夹具。沿用项目现有的 PlayMode 测试程序集，用一个可筛选的 `[UnityTest]` 加载真实示例场景和业务组件，固定输入与初始状态。首次接入从未跑通的新界面时，先写最小「开窗 → 核心操作 → 关窗」探针验证离线依赖，再补齐全部业务断言。验证过渡时逐次采样，验证终态时等到预期状态并设超时。记录真实 UI 文本、可见性、布局或状态值。动态绑定用两组不同的夹具输入驱动正式入口，分别断言最终显示，并按适用情况覆盖刷新、关闭重开和列表复用。**Host 启动契约与自包含隔离**：Studio 共享 Unity 验收在共享全量树使用 `-batchmode` 运行，同一进程中的每轮须取得独立的 NUnit 结果，除插件框架变量外，提供 `AMO_UNITY_EVIDENCE_DIR`、`AMO_UNITY_RUN_ID`、`AMO_UNITY_COMMIT`，**不提供**独立 Windows 用户、系统断网或外部启动脚本包装器；测试必须在 C# 夹具内拦截网络和登录，存档使用内存替身或测试专用键。对位、模拟奖励和异常数据只从夹具注入，禁止临时改正式代码、配置、资源或真实 `PlayerPrefs`。即使测试中断也不得污染真实数据。禁止依赖外部启动器、独立 Windows 账号、标记文件或自定义环境变量，也不要为此向用户提问。**提交交付前务必运行本地 Unity Roslyn 预编译与 `.meta` GUID 校验**：从 AMO Studio 的 `studio/` 运行 `node scripts/unity-precompile-check.mjs <测试.asmdef路径>`（可用 `--unity-project` 指定完整工程或共享验收树；若当前沙箱限制 Node 启动子进程，加 `--emit-rsp` 生成响应文件再由 shell 直接运行返回的 `powershellCommand`），0 错误通过后再交付，避免把低级编译/引用错误拖进共享 Unity 排队。把完整的 `命名空间.类型.方法` 和断言对应关系交给总主控。
3. **输出同一轮的证据。** 基于真实渲染保存 `AMO_UNITY_EVIDENCE_DIR/frames/frame-0000.png` 起的画面（需要关联运行标识时直接读取 `AMO_UNITY_RUN_ID` 和 `AMO_UNITY_COMMIT`）。单张截图不需要帧索引。独立多步截图在证据根目录用 screenshots.json 列出有序步骤名，使用 UiPreview 时由工具写出清单和运行回执，无需重复编写。需要展示连续动作时由 Host 将多张 PNG 直接合成 GIF，此时在 60 Hz 模拟中每四帧取样一次。`frame-index.tsv` 前三列为 `index\tunityFrame\tseconds`，序号从 0 连续递增，相对时间为 `index / 15`。画面就绪时打印一次 `AMO_UNITY_RUN_READY`，然后按顺序打印每项 `AMO_UNITY_CHECK {"index":1,"passed":true,"observed":"首帧实际显示 999.9K"}`。动态绑定项的 `observed` 填序列化的 JSON 字符串，包含与 `binding.entry` 一致的 `entry` 及 `samples` 数组。至少两组不同输入，每组包含字符串 `input`、`expected`、`display`，从父界面正式绑定后的对象逐项读取图标、数量等所有相关值。每项 `observed` 最多 1800 字符。其他项的 `observed` 使用对象实际读值，`index` 从 1 开始，全部记录后打印一次 `AMO_UNITY_RUN_COMPLETE`。
4. **提交候选。** 实现卡按 requiredChecks 提交原始 requiredId 和 criterion，实测项保留 unverified、deferTo=shared 与必要的 videoStep。检查隔离、差异和正式绑定。动态项附 testEvidence.isolation、diffReview、binding.entry 和待实测的 binding.samples，非绑定项说明 nonBindingReason。单卡可在主控汇总前提前实测，pending 时结束回合。主控按 status 核对冻结版本、实测和每张原图。返回 reportFields 时用原 resultId 和 runId 调一次 report，写明结论和必要的 videoRanges。多张独立图按 screenshotPaths 顺序逐张查看，起止用从 0 开始的图片序号。通过后自动汇总。多卡或没有提前运行时，主控保留原条件和顺序，去除下级 requiredId，按冻结模式提交同一入口，等待正式验证。
5. **核对本轮。** 等待验收期间，用 `task_message(purpose=inquiry)` 向执行卡只读取证。收到通知后用 `team_unity_verification(action=status)` 核对候选提交、运行 ID、失败阶段和实测。涉及动态 UI 时核对两组输入及各自实际显示值，截图或独立子控件测试不能单独证明绑定正确。需要细节时用 `action=log` 读取同轮日志或 NUnit。
   - **验收环境失败。** 保留候选和 SHA。每轮启动前由 Host 确认验收 Editor 已退出，直接清理登记的共享验收树并恢复冻结提交，只复用 `Library` 导入缓存。主控用 `status` 和 `log` 核对失败点。若 Host 仍报目录、锁或清理错误，把运行 ID、候选 SHA 和具体错误交给 Host 管理方。环境恢复后用 `action=start` 复测原候选，核对返回的 SHA 和新运行 ID，再等待 Host 通知。
   - **编译、候选预检或业务断言失败。** 已自动退回时原卡先按本轮入口、逐项回执、异常栈和诊断图定位，已过断言不能覆盖清理失败。诊断图不能作为通过证据。必需资料缺失才交主控。需要主控报告时用 `report` 记录实际失败项。用失败候选的 `git ls-tree` 核对 Git 根目录相对路径，已有文件填 `repairPaths`，确实要新增的文件填 `newRepairPaths`。若保存后的路径有误，用 `correct-repair-paths` 带失败 `runId` 和两份完整路径列表更正。Host 保留原报告，并自动恢复真正包含返工改动的误退候选。
6. **原树修复。** 已接工单始终允许修复完成条件涉及的生产缺陷。让原执行卡修复相关代码、Prefab、资源或配置，检查实际差异后提交新候选，不另开并行补丁卡或验证卡抢占共享工作树与验收队列。Host 拦截只改无关文件的候选。连续复现同一失败后重新定位原因，核对实际修复再启动验收。变更项目、基准或业务需求时才提请决策。当前候选的测试和回放满足工单条件后，交给用户最终验收。

排障时从 AMO Studio 的 `studio/` 运行 `node scripts/review-unity-evidence.mjs <运行目录> <候选完整提交> <完成条件数>`。脚本复核已有 NUnit、断言和帧索引，给出可从产物读取的耗时。共享验收树复核结论和人工审批状态以 Studio 里的同一运行记录为准。

对解析或编码失败、没有图片产物且原始帧完整的序列帧运行，追加 `--recheck --reencode`。先核验完整方法、所有附加用例、主方法输出、断言和帧索引，再另存诊断图片到 Studio 的 `test-results`。不会重新启动 Unity、改原始证据或替代人工审批。
