import { readOnlyBotPermission, type Id, type Session, type Task, type TaskPlan } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { GROUP_COLLABORATION_PREFIX } from "../../store/kv-keys.js";
import type { Store } from "../../store/store.js";
import { taskExecutionPermission } from "../../store/task-execution-permission.js";
import { taskOwnership } from "../../store/task-ownership.js";
import { assertBotTaskEnabled, cardPermission } from "../botdata/data.js";
import { assertAutoMember } from "../botdata/team-choice.js";

type GroupGrant = {
  mode: "collaborate" | "relay"; groupId: Id; postId: Id;
  autoCorrection?: { sourceId: Id; checkId: Id; checkTaskId: Id; decisionId?: Id };
};

export function groupGrant(store: Store, managerId: Id): GroupGrant | undefined {
  const raw = store.getKv(GROUP_COLLABORATION_PREFIX + managerId)?.value;
  if (!raw) return;
  try {
    const grant: GroupGrant = JSON.parse(raw);
    if ((grant.mode === "collaborate" || grant.mode === "relay") && grant.groupId && grant.postId) return grant;
  } catch { /* Missing or unreadable confirmation cannot authorize automatic work. */ }
}

// Group work uses ordinary accepted plans. A failed read-only result is a correction request
// only for a single, explicit implementation prerequisite on that same plan.
export function groupCheckScope(store: Store, plan: TaskPlan, manager: Task, check: Task, source: Task, managerSession?: Id, worker?: Session) {
  const grant = groupGrant(store, manager.id);
  const entry = (id: Id) => plan.tasks.find(t => t.key === plan.created?.find(c => c.taskId === id)?.key);
  const review = entry(check.id), build = entry(source.id);
  const owner = taskOwnership(store, source.id);
  if (!grant || plan.fromSessionId !== managerSession || plan.topicId !== manager.topicId || plan.team ||
      !review?.holderBotId || review.holderBotId !== check.holderBot?.id || review.phase !== "review" ||
      review.executionPermission !== "read-only" || taskOwnership(store, check.id)?.phase !== "review" ||
      !build?.holderBotId || build.holderBotId !== source.holderBot?.id || build.holderBotId === review.holderBotId ||
      review.dependsOn.length !== 1 || review.dependsOn[0] !== build.key ||
      (build.phase !== "impl" && build.phase !== "prod-fix") || owner?.phase !== build.phase ||
      !build.ownedPaths?.length || JSON.stringify(build.ownedPaths) !== JSON.stringify(owner.ownedPaths) ||
      build.executionPermission !== "workspace-write" || taskExecutionPermission(store, source.id) !== "workspace-write" ||
      !worker || worker.writer !== "workbench" || worker.holderRetired || worker.workspaceId !== source.workspaceId ||
      worker.profileId !== source.holderBot.profileId || !worker.options.permission || worker.options.permission === readOnlyBotPermission(worker.runtime))
    throw new HostError("conflict", "群聊分工、执行权限或复验责任已变化，请主控核对。");
  const permission = cardPermission(store, source.id, worker.runtime);
  if (permission && permission !== worker.options.permission) throw new HostError("conflict", "执行会话的项目授权已变化。");
  for (const task of [source, check]) {
    assertBotTaskEnabled(store, task.id);
    const bot = assertAutoMember(store, manager.id, manager.workspaceId, task.holderBot!.id);
    if (bot.profileId !== task.holderBot!.profileId || bot.preferences?.autonomousWork === false)
      throw new HostError("conflict", "机器人渠道或自主工作权限已变化。");
  }
  return [grant.mode, grant.groupId, grant.postId, plan.id, review.key, build.key, build.ownedPaths,
    source.holderGeneration, source.holderBot.id, worker.id, worker.options, worker.cwd];
}
