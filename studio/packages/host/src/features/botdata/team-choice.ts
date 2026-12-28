import { botCanSeeProject, type BotGroup, type BotInput, type Id, type Task, type Workspace } from "@amo-studio/protocol";
import { assertHolderOffChain } from "../../core/bot-lead-access.js";
import { HostError } from "../../core/shared.js";
import { workspaceBotRefusal } from "../../store/workspace-bots.js";
import type { Store } from "../../store/store.js";
import { enabledExecutorBot } from "./data.js";
import { readBotPurpose } from "./files.js";

const preferenceKey = (id: Id) => `task.botGroupHint:${id}`;
function group(store: Store, id: Id): BotGroup | undefined {
  const row = store.db.prepare("SELECT data FROM studio_bot_groups WHERE id=?").get(id);
  return row && JSON.parse(String(row.data));
}

// Only identities are shared. New arrivals do not silently join an existing recommendation.
export function rememberGroup(store: Store, task: Task, id: Id) {
  const roster = group(store, id);
  if (!roster || !task.lead || task.managerTaskId) throw new HostError("conflict", "群组已变更或目标不是总主控，请重新选择。");
  store.setKv(preferenceKey(task.id), JSON.stringify({ id, memberIds: roster.memberIds }));
}

export function preferredMembers(store: Store, rootId?: Id | null) {
  const seen = new Set<Id>();
  for (let id = rootId; id && !seen.has(id); ) {
    seen.add(id);
    const task = store.getTask(id);
    if (!task?.lead || task.archivedAt) break;
    if (task.managerTaskId) { id = task.managerTaskId; continue; }
    const row = store.getKv(preferenceKey(id));
    if (!row) break;
    const saved = JSON.parse(row.value) as Pick<BotGroup,"id" | "memberIds">;
    const live = group(store, saved.id);
    return new Set(live?.memberIds.filter(member => saved.memberIds.includes(member)));
  }
  return new Set<Id>();
}

export function assignmentIssue(store: Store, manager: Id | null, project: Workspace | null | undefined, id: Id, bot: BotInput) {
  try { assertHolderOffChain(store, manager, id); } catch (e) {
    if (e instanceof HostError) return e.message;
    throw e;
  }
  if (!bot.enabled) return "机器人已停用。";
  const blocked = project && workspaceBotRefusal(store,project.id,id,bot.name);
  if (blocked) return blocked;
  if (!project || (project.builtin !== "common" && !botCanSeeProject({ id, preferences: bot.preferences }, project)))
    return "该机器人不在项目的可接卡名单或工作范围内。";
  // Respect explicit manual-only duties on profiles created before the structured preference existed.
  if (bot.preferences?.manualAssignmentOnly || /仅在本人点名|仅限本人点名|禁止自动(?:调用|派工)|不得自动调用/u.test(bot.purpose))
    return "仅限本人点名使用，请由本人在原卡选择。";
}

export function assertAutoMember(store: Store, manager: Id | null, projectId: Id, id: Id) {
  const bot = enabledExecutorBot(store, id);
  const purpose = readBotPurpose(store,id,bot.purpose);
  const reason = assignmentIssue(store, manager, store.getWorkspace(projectId), id, { ...bot, purpose });
  if (reason) throw new HostError("bad_request", reason);
  return bot;
}

export function collaborators(store: Store, manager: Id | null, workspaceId: Id, input: unknown) {
  if (!manager || !Array.isArray(input) || !input.length || input.length > 12 || input.some(id => typeof id !== "string" || !id.trim()))
    throw new HostError("bad_request", "派工协作请指定 1 至 12 位可用成员。");
  return [...new Set(input as Id[])].sort().map(id => ({ id, name: assertAutoMember(store,manager,workspaceId,id).name }));
}

/** Only explain literal matches. Chinese word pairs avoid needing a dictionary or another model turn. */
export function matchedTerms(query: string, subject: string) {
  const words = query.normalize("NFKC").toLowerCase().match(/[a-z0-9][a-z0-9_#+.-]+|\p{Script=Han}{2,}/gu) ?? [];
  const text = subject.normalize("NFKC").toLowerCase();
  const hits = new Set<string>();
  for (const word of words) {
    if (hits.size >= 5) break;
    if (!/^\p{Script=Han}/u.test(word)) {
      if (text.includes(word)) hits.add(word);
      continue;
    }
    for (let i = 0; i < word.length - 1 && hits.size < 5; i++) {
      let len = Math.min(12, word.length - i);
      while (len >= 2 && !text.includes(word.slice(i,i + len))) len--;
      if (len < 2) continue;
      const value = word.slice(i,i + len);
      if (!/^(实现|完成|任务|开发|需要|一个|制作|检查|验收|方案|设计|使用|调整|继续|这个|进行|修改|优化|功能|处理|项目|工作)$/u.test(value)) hits.add(value);
      i += len - 1;
    }
  }
  return [...hits];
}
