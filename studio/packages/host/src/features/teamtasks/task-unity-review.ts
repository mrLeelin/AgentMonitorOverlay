import { realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { isCommon } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { isPlaneBotWorker, planeManagedScope, planeSelfTestOwner } from "../../store/plane-bot.js";
import type { Store } from "../../store/store.js";
import { reviewGit, reviewRef, reviewRoot, withinReviewPath } from "./plane-original-review-git.js";
import type { UnityCandidate } from "./plane-unity-review.js";
import { hasUnityEditorProject } from "../unity/project.js";
import { resolveUnityLayout } from "./plane-unity-layout.js";

const conflict = (message: string) => new HostError("conflict", message);
function taskSession(store: Store, sessionId: string) {
  const session = store.getSession(sessionId);
  const task = session?.taskId ? store.getTask(session.taskId) : undefined;
  const workspace = task && store.getWorkspace(task.workspaceId);
  if (!session || !task || !workspace || session.workspaceId !== workspace.id || isCommon(workspace) ||
      task.lead || task.archivedAt || task.remote || session.botLeadTerm || session.archivedAt || session.kind === "sub" ||
      session.runtime === "remote" || session.writer !== "workbench" || workspace.archivedAt ||
      task.topicId && store.getTopic(task.topicId)?.archivedAt !== null || planeSelfTestOwner(store, task.id) ||
      isPlaneBotWorker(store, task.id) || planeManagedScope(store, task.id)) return;
  return { task, session, workspace };
}

export function canVerifyTaskUnity(store: Store, sessionId: string): boolean {
  const target = taskSession(store, sessionId);
  return !!target && hasUnityEditorProject(target.workspace.path);
}

export function taskUnityCandidate(store: Store, sessionId: string) {
  const context = taskSession(store, sessionId);
  if (!context) throw new HostError("read_only", "请从要验证的任务自己的本地执行会话发起。");
  const { task, session, workspace } = context;
  const path = workspace.path, cwd = session.cwd ?? path;
  let root: string, commit: string, base: string, changes: string[];
  try {
    root = reviewRoot(cwd);
    const registered = reviewRoot(path);
    const common = (dir: string) => realpathSync(reviewGit(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim());
    const mapped = join(registered, relative(root, realpathSync(cwd)));
    if (relative(common(registered), common(root)) || !withinReviewPath(realpathSync(path), mapped)) {
      throw conflict("会话工作目录与本任务登记的 Git 项目不匹配。请回到该任务的执行目录。");
    }
    const head = reviewRef(root);
    if (!head) throw conflict("此任务的执行目录还没有可以验证的 Git 提交。");
    commit = head;
    const registeredHead = reviewRef(registered);
    const forkBase = registeredHead && registeredHead !== commit ? reviewGit(root, ["merge-base", commit, registeredHead]).trim() : null;
    base = forkBase && forkBase !== commit ? forkBase : reviewRef(root, "HEAD^") ?? commit;
    changes = reviewGit(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal", "--ignore-submodules=none"]).split("\0").filter(Boolean);
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw conflict("无法核对本任务执行目录的 Git 版本，请检查项目与工作树后再试。");
  }
  if (!resolveUnityLayout(path, commit)) throw conflict("本任务登记项目在当前提交中没有 Unity 工程。");
  // A project introduced by the current commit has no earlier Unity layout to compare against.
  if (!resolveUnityLayout(path, base)) base = commit;
  const candidate = { jobId: `local-task:${task.id}:${workspace.id}`, taskId: task.id, path, base, item: task.title, resultId: "commit:" + commit, commit,
    executionSessionId: session.id, workspaceId: workspace.id } satisfies UnityCandidate;
  return { candidate, changes, mayStart: session.options.permission !== "plan" && session.options.permission !== "read-only" };
}
