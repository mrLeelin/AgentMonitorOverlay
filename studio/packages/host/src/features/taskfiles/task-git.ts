import { execFile } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { HostError } from "../../core/shared.js";
import { writeAsync, type AmoTool, type McpCaller } from "../../mcp/tool-kit.js";
import type { FeatureHost } from "../../core/feature.js";
import { orderDirectory, workOrder } from "../../store/work-order.js";
import { currentMessagePurpose } from "../../runtime/message-purpose.js";
import { isManagedPeer, taskExecutionPermission } from "../../store/task-execution-permission.js";
import { taskOwnership } from "../../store/task-ownership.js";
import { isTaskEffectivelyReadOnly } from "../../store/execution-policy.js";
import { reviewRoot, withinReviewPath } from "../repository/review-repository.js";

const run = promisify(execFile);
const schema = z.object({
  action: z.enum(["stage", "commit"]),
  paths: z.array(z.string().min(1).max(1024)).min(1).max(200),
  force: z.boolean().optional(),
  message: z.string().trim().min(1).max(4000).optional(),
}).strict();
const denied = (message: string) => new HostError("read_only", message);

// Never accept a repository, flags, wildcard pathspecs or directory from the model.
export function checkFile(root: string, file: string) {
  const parts = file.split("/");
  if (/[\\:*?"<>|\x00-\x1f]/.test(file) || parts.some(p => !p || /[. ]$/.test(p) || /^\.git$/i.test(p))) {
    throw denied("只接受以 / 分隔的项目相对文件路径。");
  }
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return; // A deleted tracked file is checked against the index below.
    if (stat.isSymbolicLink()) throw denied("不能暂存链接或经过链接的路径。");
  }
  if (!lstatSync(path).isFile()) throw denied("请逐个列出文件，不能传目录。");
}

export function taskGitTools(service: FeatureHost<"botLeads" | "taskPlans" | "worktrees">, caller: McpCaller | null): AmoTool[] {
  const session = caller && service.store.getSession(caller.sessionId);
  if (!session?.taskId) return [];
  const task = service.store.getTask(session.taskId);
  // 2026-12-28: Coordinating leads never stage/commit Git directly; read-only tasks are always blocked.
  if (!task || task.lead || taskExecutionPermission(service.store, session.taskId) !== "workspace-write" || isTaskEffectivelyReadOnly(service.store, session.taskId)) return [];
  if (session.options.permission === "read-only" || isManagedPeer(service.store, session) || workOrder(service.store, session.taskId)?.originalDirectory !== undefined) return [];
  return [{
    name: "task_git", title: "暂存文件或本地提交",
    description: "Only in work or reopen turns on a writable execution card, stage explicit project-relative paths in the assigned tree. Never stage in notification, inquiry or read-only tasks. Use force only for explicitly needed ignored files. For a user-requested local commit, first stage, then pass action=commit, the same paths and message. No push. Plane jobs only stage in independent worktrees.",
    inputSchema: schema.shape, readOnly: false, autoApprove: true,
    run: args => writeAsync(caller, async c => {
      const parsed = schema.safeParse(args);
      if (!parsed.success) throw new HostError("bad_request", "请指定 stage 或 commit 和具体文件清单。");
      const { action, paths, force, message } = parsed.data;
      if (action === "commit" && (!message || force || message.includes("\0"))) throw new HostError("bad_request", "本地提交需要提交说明，不支持强制提交。");
      const { store } = service;
      const authorize = () => {
        const purpose = currentMessagePurpose(store, c.sessionId);
        if (purpose !== "work" && purpose !== "reopen") throw denied("请在工作回合操作 Git。");
        const s = store.getSession(c.sessionId);
        if (s && isManagedPeer(store, s)) throw denied("协作会话只读，由执行主会话处理本卡文件。");
        const task = s?.taskId && store.getTask(s.taskId);
        const directory = orderDirectory(store, s?.taskId ?? null);
        if (!s || !task || task.id !== session.taskId || task.remote || task.archivedAt || task.column === "done" || s.archivedAt || s.writer !== "workbench" || s.kind !== "main" ||
            s.workspaceId !== task.workspaceId || directory.isolated) throw denied("只有本机当前任务的主会话可以操作 Git。");
        if (isTaskEffectivelyReadOnly(store, task.id)) throw denied("当前任务为只读，禁止暂存或提交 Git。");
        if (task.lead) throw denied("主控不直接暂存或提交 Git，请交由有写权限的执行卡处理。");
        service.botLeads.assertOrdinarySession(s.id);
        if (s.options.permission === "read-only" || !task.managerTaskId || taskExecutionPermission(store, task.id) !== "workspace-write") throw denied("此执行卡没有写权限。");
        const owned = taskOwnership(store, task.id)?.ownedPaths;
        const order = directory.order;
        const sharedUnity = order?.sharedCheckout;
        const covers = (owner: string, path: string) => owner === path || !(sharedUnity && owner.endsWith(".meta")) && path.startsWith(owner.replace(/\/$/, "") + "/");
        if (owned?.length && paths.some(path => !owned.some(owner => covers(owner, path)))) throw denied("文件超出本卡派工范围。");
        if (order && (action === "commit" || order.originalDirectory !== undefined)) throw denied("猩球工单只能在独立工作树暂存验收文件，由交付流程生成版本。");
        const workspace = store.getWorkspace(s.workspaceId);
        if (!workspace || workspace.archivedAt) throw denied("找不到当前任务的可用项目。");
        const cwd = s.cwd ?? workspace.path;
        const trees = service.taskPlans.worktrees;
        service.worktrees.assertAvailable(cwd);
        trees.assertStartable(task.id, cwd);
        if (relative(workspace.path, cwd) && !trees.view(task.id).worktree) throw denied("会话目录不是当前任务的工作树。");
        for (const file of paths) checkFile(cwd, file);
        return realpathSync(cwd);
      };
      const cwd = authorize();
      const git = async (...argv: string[]) => {
        try {
          const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
          for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"]) Reflect.deleteProperty(env, key);
          const result = await run("git", ["--literal-pathspecs", "-c", "core.fsmonitor=false", ...argv], { cwd, env, windowsHide: true, timeout: 60000, maxBuffer: 4194304 });
          return result.stdout;
        } catch (err) {
          throw new HostError("conflict", String((err as { stderr?: string }).stderr || "Git 操作失败，请先核对暂存区和 HEAD。").slice(0, 1600));
        }
      };
      const files = async (...args: string[]) => (await git(...args, "-z", "--", ...paths)).split("\0").filter(Boolean);
      const root = realpathSync((await git("rev-parse", "--show-toplevel")).trim());
      const prefix = relative(root, cwd);
      if (prefix) {
        // Only the verified shared checkout can mirror a nested registration. No commits or wider path grants.
        const order = workOrder(store, session.taskId);
        if (action !== "stage" || !order?.sharedCheckout || !taskOwnership(store, session.taskId)?.ownedPaths?.length ||
            !withinReviewPath(root, cwd) || prefix !== relative(reviewRoot(order.projectPath), realpathSync(order.projectPath)))
          throw denied("请使用与登记项目一致的共享执行目录或 Git 工作树根目录。");
      }
      const allowed = new Set(paths);
      const tracked = await files("ls-files", "--cached");
      if (tracked.some(p => !allowed.has(p))) throw denied("路径包含其他已跟踪文件，请逐个列出文件。");
      const staged = () => files("diff", "--relative", "--cached", "--no-renames", "--name-only");
      const before = await staged();
      const edited = await files("diff", "--relative", "--no-renames", "--name-only");
      if (edited.some(p => before.includes(p)) || before.some(p => !tracked.includes(p) && lstatSync(join(cwd, p), { throwIfNoEntry: false }))) {
        // The shared order freezer reads the worker filesystem through its own index. Keep partial staging intact
        // and stage any remaining untracked/non-partial paths without raising a spurious read-only error.
        if (action === "stage" && workOrder(store, session.taskId)?.sharedCheckout && edited.every(p => tracked.includes(p)) && before.every(p => tracked.includes(p))) {
          const partialTracked = edited.filter(p => before.includes(p));
          const toStage = paths.filter(p => !partialTracked.includes(p));
          if (toStage.length) {
            if (authorize() !== cwd) throw denied("工作树已变更。");
            await git("add", "--sparse", ...(force ? ["-f"] : []), "--", ...toStage);
          }
          return {
            staged: await staged(),
            keptPartialStaging: partialTracked,
            note: "已保留原暂存。共享工单冻结会读取工作区最新内容，无需重复暂存已跟踪文件；其他文件已按清单处理，确认改动归属后可直接提交交付。",
          };
        }
        throw denied("文件有部分暂存的改动，请先核对暂存区。");
      }
      if (action === "commit" && (before.length !== allowed.size || before.some(p => !allowed.has(p)))) throw denied("请先暂存清单中的所有文件。");
      if (authorize() !== cwd) throw denied("工作树已变更。");
      if (action === "stage") {
        await git("add", "--sparse", ...(force ? ["-f"] : []), "--", ...paths);
        return { staged: await staged() };
      }
      await git("commit", "--only", "-m", message!, "--", ...paths);
      return { commit: (await git("rev-parse", "HEAD")).trim(), paths };
    }),
  }];
}
