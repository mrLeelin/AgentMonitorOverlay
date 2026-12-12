import type { BotDeliveryStat, ModelProfile, StudioBot, Task, TaskHolderBot } from "@amo-studio/protocol";
import { botProfiles } from "../bots/roster.js";
import { shortModel } from "../lib/profiles.js";

// Bot 持卡 step 2 (2026-12-11, plans/bot-card-holder.md): what the card shows of its holder and who may take it over.
// Lead cards keep their own term display and 更换机器人 (LeadWorkflow); these helpers are for execution cards only.

/** The Bot holding an execution card. A lead card's holderBot is its term, which the lead views show themselves. */
export function executionHolder(task: Task | undefined): TaskHolderBot | undefined {
  return task && !task.lead && !task.remote ? task.holderBot : undefined;
}

/** The model the card runs: the person's change when there is one, else the holder Bot's own. */
export function holderModel(task: Task, bots: readonly StudioBot[], profiles: readonly ModelProfile[]): string {
  const profile = (id: string) => profiles.find((p) => p.id === id);
  const override = task.modelOverride?.to;
  if (override) return override.model ?? shortModel(profile(override.profileId));
  const holder = task.holderBot;
  if (!holder) return "";
  const bot = bots.find((b) => b.id === holder.id);
  return bot?.model ?? shortModel(profile(bot?.profileId ?? holder.profileId));
}

/**
 * How a lead put the holder on the card (step 3, 2026-12-11): 主控派 when it dispatched the card to that Bot,
 * 主控换 when it switched holders later (a lead switch saves source lead with a later generation). 路线指派 (step 4)
 * when the lead's 派工组 route hands that kind of work to the Bot. Undefined otherwise.
 */
export function holderSourceLabel(task: Task): "主控派" | "主控换" | "路线指派" | undefined {
  if (!executionHolder(task)) return undefined;
  if (task.holderSource === "route") return "路线指派";
  if (task.holderSource !== "lead") return undefined;
  return (task.holderGeneration ?? 1) > 1 ? "主控换" : "主控派";
}

/** The hover text of the source mark: a route's reason is the route itself (派工组「X」· 行为名), a lead's is why. */
export function holderSourceTitle(by: NonNullable<ReturnType<typeof holderSourceLabel>>, reason: string | undefined): string | undefined {
  if (!reason) return undefined;
  if (by === "路线指派") return reason;
  return `${by === "主控派" ? "派工" : "换人"}理由：${reason}`;
}

/** Why this card cannot change holder now (the Host refuses the same), or undefined when it can. */
export function holderSwitchBlock(task: Task): string | undefined {
  if (task.archivedAt) return "已归档的卡不能换持卡人。";
  if (task.remote) return "远程任务的副本不能换持卡人。";
  if (task.lead) return "主控卡请用「更换机器人」。";
  if (task.column === "review" || task.column === "done") return "待验收或已完成的卡不能换持卡人。请先退回或重新开工，再换。";
  return undefined;
}

/** The execution cards a Bot holds and has not finished (not archived, not done), newest first. */
export function heldTasks(botId: string, tasks: readonly Task[]): Task[] {
  return tasks.filter((t) => !t.archivedAt && t.column !== "done" && executionHolder(t)?.id === botId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** A Bot's 接受 and 退回 counts for its execution cards in one project. */
export function projectRecord(rows: readonly BotDeliveryStat[], workspaceId: string): { accepted: number; returned: number } {
  return rows.filter((row) => row.workspaceId === workspaceId && !row.lead)
    .reduce((sum, row) => ({ accepted: sum.accepted + row.accepted, returned: sum.returned + row.returned }), { accepted: 0, returned: 0 });
}

/**
 * 换持卡人's record line for a Bot (step 6, plans/bot-card-holder.md 界面 4): its reviews in this card's project, from
 * the deliveries' own record (交付统计的口径), and the cards it holds now. Lead-term rows count apart from execution work.
 */
export function holderRecordText(rows: readonly BotDeliveryStat[], workspaceId: string, held: number): string {
  const { accepted, returned } = projectRecord(rows, workspaceId);
  const record = accepted || returned ? `这个工程验收 ${accepted} 次、退回 ${returned} 次` : "这个工程还没有验收记录";
  return `${record} · 手上 ${held} 张没结束的卡`;
}

/** Why a Bot cannot take this card, or undefined when it can. */
export function holderCandidateBlock(bot: StudioBot, task: Task, tasks: readonly Task[], profiles: readonly ModelProfile[]): string | undefined {
  if (!bot.enabled) return "已停用";
  if (!botProfiles(profiles).some((p) => p.id === bot.profileId)) return "模型渠道当前不可用";
  if (bot.id === task.holderBot?.id) return "已经持有这张卡";
  const manager = task.managerTaskId ? tasks.find((t) => t.id === task.managerTaskId) : undefined;
  if (manager?.botLead?.kind === "appointed" && manager.botLead.term.botId === bot.id) return "是这张卡的直属主控，没法验收自己的交付";
  return undefined;
}
