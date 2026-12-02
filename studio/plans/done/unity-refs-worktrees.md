状态：做完（2026-12-01）。

# Unity 工作树使用 ReFS

用户决定（2026-12-01），Unity 工程的独立工作树优先使用 ReFS，AMO 地址仍采用 `<仓库名>-amo-checkout-<UUID>\worktree`。工单派工、新任务和会话分支使用同一套卷选择规则。保留仓库内的相对项目路径，例如仓库下的 `JellybeanUnity` 子目录。

Windows 上优先使用匹配快照所在的可写固定 ReFS 卷，其次使用项目所在的 ReFS 卷，再按可用空间选择其他可写固定 ReFS 卷。跨卷时，真实工作树位于 ReFS 卷的 `AMO\Worktrees` 下，仓库旁的 AMO 目录通过 Windows 目录联接指到那里。Git 工具可能显示物理路径。没有合适的卷时，使用仓库旁的普通 Git 工作树。受管任务首次分配即保存物理位置和卷标识，重试使用同一位置。

写时复制使用仓库 `.agents/skills/unity-worktree-cow` 中的 Unity 官方 Skill。源码版 Host 直接找到项目内的脚本，Studio 安装包和便携包内也带上同一份 Skill。Host 从 Git for Windows 的 Bash 环境调用脚本。`AMO_STUDIO_UWT_SCRIPT` 可显式覆盖脚本路径，未找到内置脚本时也可用 PATH 上的 `uwt`。

在已导入且编辑器已关闭的 Unity 工程里先跑 `uwt doctor`，再用 `uwt seed` 生成快照。种子、快照和新工作树的数据位于同一 ReFS 卷。可用 `git config --local amo.unityCacheRoot <绝对路径>` 为仓库登记已有快照目录，Host 也读取 `UWT_CACHE_ROOT`，默认查 Git 公共目录内的 `uwt`。快照须匹配选定版本和仓库中的 Unity 项目位置。找不到适配的快照或工具时，在选定卷上正常执行 `git worktree add`。

AMO 用批准的完整 Git 提交创建工作树，`uwt new` 通过临时分支完成创建，核验后恢复为 detached HEAD 并回收该临时分支。目录已创建但写时复制没有完成的情况保留现场供核对。每份工作树拥有自己的 `Library`，ReFS 在首次写入共享块时分配副本。
