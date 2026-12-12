import type { BotDeliveryStat, Id, Task, TaskResult } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";

const statsKey = (botId: string) => `bots.stats:${botId}`;
/** Rows kept per Bot: a Bot works in a handful of projects with one or two models, so this only bounds a damaged record. */
const ROW_LIMIT = 200;

const sameRow = (a: BotDeliveryStat, b: Omit<BotDeliveryStat, "accepted" | "returned" | "lastAt">) =>
  a.workspaceId === b.workspaceId && (a.profileId ?? null) === (b.profileId ?? null) && (a.model ?? null) === (b.model ?? null)
  && (a.routeKey ?? null) === (b.routeKey ?? null) && !!a.lead === !!b.lead;

/** Totals of some rows (one project's, or all of them). */
export function deliveryTotals(rows: readonly BotDeliveryStat[], workspaceId?: Id): { accepted: number; returned: number } {
  return rows.filter((row) => !workspaceId || row.workspaceId === workspaceId)
    .reduce((sum, row) => ({ accepted: sum.accepted + row.accepted, returned: sum.returned + row.returned }), { accepted: 0, returned: 0 });
}

/**
 * 交付统计 (Bot 持卡 step 6, 2026-12-11; plans/bot-card-holder.md 交付统计的口径). The review itself counts here, inside its
 * transaction, once per delivery: a result is reviewed only from submitted. The automatic returns (manager changed,
 * work restarted, shared Unity check failed) never pass through, so they are not counted. Kept in kv per Bot and
 * deleted with it, like the 待确认经验.
 */
export class BotDeliveryStats {
  constructor(private readonly store: Store, private readonly changed: () => void) {}

  rows(botId: Id): BotDeliveryStat[] {
    const row = this.store.getKv(statsKey(botId));
    if (!row) return [];
    try {
      const list = JSON.parse(row.value) as unknown;
      return Array.isArray(list) ? list as BotDeliveryStat[] : [];
    } catch { return []; }
  }

  all(botIds: readonly Id[]): { botId: Id; rows: BotDeliveryStat[] }[] {
    return botIds.map((botId) => ({ botId, rows: this.rows(botId) })).filter((entry) => entry.rows.length);
  }

  /** One review of a delivery a Bot submitted. A delivery without a submitting Bot is not a Bot's record. */
  record(task: Task, result: TaskResult): void {
    const botId = result.submittedByBotId ?? result.submittedByLead?.botId;
    if (!botId || (result.state !== "accepted" && result.state !== "returned")) return;
    const key = {
      workspaceId: task.workspaceId,
      ...(result.profileId ? { profileId: result.profileId } : {}),
      ...(result.model !== undefined ? { model: result.model } : {}),
      ...(result.routeKey ? { routeKey: result.routeKey } : {}),
      ...(task.lead ? { lead: true as const } : {}),
    };
    const rows = this.rows(botId);
    const at = result.updatedAt ?? new Date().toISOString();
    const found = rows.find((row) => sameRow(row, key));
    const row = found ?? { ...key, accepted: 0, returned: 0, lastAt: at };
    if (result.state === "accepted") row.accepted += 1; else row.returned += 1;
    row.lastAt = at;
    const next = found ? rows : [row, ...rows];
    next.sort((a, b) => b.lastAt.localeCompare(a.lastAt));
    this.store.setKv(statsKey(botId), JSON.stringify(next.slice(0, ROW_LIMIT)));
    this.changed();
  }

  clear(botId: Id): void {
    this.store.deleteKv(statsKey(botId));
  }
}
