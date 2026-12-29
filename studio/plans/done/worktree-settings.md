# 工作树设置与自动清理方案

状态：做完（2026-12-07）

## 用户决定（2026-12-07）

1. **参考 t3Code 完整落地工作树设置**：包含全局与项目级覆盖、创建策略（位置、从远程分支开始、子模块）、分支命名与前缀、以及全套自动清理策略与本地改动保护口径。
2. **分支模式**：支持根据首条消息/任务标题自动建分支（默认固定前缀 `amo`，生成如 `amo/add-search`），同时保留「分离 HEAD（不建分支）」和「无前缀（按首句命名）」作为可选项。
3. **入口整合**：合并在现有的「设置 → 数据与维护 → 工作树管理」页内，提供「工作树列表」和「工作树设置」两个视图，并保留/整合原有的 Plane 工单回收天数设置。

## 设计要点

### 1. 配置模型与存储

- 存储于 Host `kv` 表键 `settings:worktrees`（JSON），通过 `GET /api/settings` 的 `worktrees` 字段下发、`PUT /api/settings` 的 `worktrees` 字段更新。
- 全局配置项：
  - `location`: 自定义工作树根目录（非空时优先使用。留空时，新建全量树可以使用 ReFS 插件已分配的位置，否则沿用项目同级目录）。现有工作树不搬迁。
  - `startFromRemote`: 默认 `true`。未固定 commit 时，优先从基准分支跟踪的远程分支最新提交切出；未跟踪远程分支时尝试 `origin/<branch>`；均不存在时退回本地分支。
  - `submodules`: `"none" | "shallow" | "recursive"`（默认 `"none"`）。仅在工作树存在 `.gitmodules` 时执行对应初始化。
  - `branchNaming`: `"prefix" | "bare" | "detached"`（默认 `"prefix"`）。
  - `branchPrefix`: 默认 `"amo"`。如 `amo` 或 `amo/` 会生成 `amo/<slug>`，留空不加前缀。
  - `cleanup`:
    - `deleteOnSessionDelete`: 删除会话/任务时移除不再使用的工作树（默认 `false`）。
    - `deleteMerged`: 移除提交已包含在默认分支（或其他分支）的工作树（默认 `false`）。
    - `deleteInactive` + `inactiveDays`（默认 `false`，`8` 天）：闲置达到设定天数后移除工作树，保留分支与会话历史。
    - `deleteCompleted` + `completedDays`（默认 `false`，`8` 天，可设 `0` 天）：任务完成/归档或会话归档后经过设定天数移除。
    - `deleteUnchanged`: 移除相较默认分支没有新增提交的工作树（默认 `false`）。
    - `keepDirty`: `"any" | "uncommitted" | "tracked"`（默认 `"uncommitted"`）。
- 项目级覆盖 `projects[workspaceId]`：
  - 可覆盖 `startFromRemote`、`submodules`、`branchNaming`、`branchPrefix`。
  - 清理在项目级简化为 `autoCleanup`: `"inherit" | "enabled" | "disabled"`。

### 2. 创建工作树链路

2026-12-07，普通任务在「分支与工作树」开启独立工作树时默认稀疏检出，可切换为完整检出。稀疏模式下，Host 在首次检出前设置范围，包含项目说明和首句引用的项目内文件。会话可以用 Git 搜索整个提交，再追加需要的路径。Unity 资源修改适合在稀疏树进行，需要 Editor 验证时使用包含本次修改的完整工程和已有的 Library 缓存。

- 统一在 `createForkWorktree` 中接收解析后的项目工作树配置与首句/标题文本 `promptHint`：
  - 路径解析：`location` 非空时展开 `~` 并校验为绝对路径，在 `<location>/<repo>-amo-<suffix>/worktree` 创建；`location` 为空时按[可选 ReFS 分配](unity-refs-worktrees.md)决定位置。
  - 远程起点：轻量 `git fetch --no-tags`（8 秒超时，失败静默退回本地已有远端跟踪引用或本地分支）。
  - 分支创建：根据 `promptHint` 生成合法 kebab-case slug（兼容中文与重名冲突自动追加序号），以 `git worktree add -b <branch>` 创建；`detached` 模式保持 `--detach`。
  - 子模块初始化：按 `submodules` 执行 `git submodule update --init [--recursive]`。

### 3. 自动清理与本地改动保护

- 严格遵守安全边界：正在占用（活跃会话、终端、运行中后台、启动中会话、Unity Editor 占用）、被 Git 锁定、仍登记为项目根目录、或 Plane 未交付工单，一律不自动删除。
- 按 `keepDirty` 三档判断本地改动：
  - `any`：任何未提交、未跟踪或被 `.gitignore` 忽略的文件都阻止删除。
  - `uncommitted`：未提交修改和未跟踪文件阻止删除；仅剩被忽略文件（如 `.env`）允许清理。
  - `tracked`：仅已跟踪文件的修改阻止删除。
- 触发时机：
  - `data.purged` 事件（删除会话/任务）触发即时检查（受 `deleteOnSessionDelete` 控制）。
  - 任务完成/归档或会话归档且 `completedDays === 0` 时触发异步清理。
  - Host 后台定时巡检（启动 30 秒后首次，之后每 30 分钟一次）。
  - 手动触发接口 `POST /api/worktrees/cleanup`。
