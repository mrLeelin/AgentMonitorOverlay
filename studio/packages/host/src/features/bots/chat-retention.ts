import { botItemClosed, collectSubtreeIds, inTurn, type BotChatRetention, type Id, type Session } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import { HostError } from "../../core/shared.js";
import { SESSION_WORKTREE_SWITCH_PREFIX } from "../../store/kv-keys.js";
import type { BotsFeature } from "./service.js";

const DAY = 86_400_000;
const START = "bots.chatRetentionStart";
const retentionKey = (id: Id) => `bots.chatRetention:${id}`;

type Chat = { id: Id; taskId: Id; botId: Id; updated: string; archived: string | null; patrol: number; status: string };

/** Only the request that created the conversation identifies its purpose. A later mention, title or home reset cannot change that. */
export class ChatRetention {
  constructor(private readonly host: FeatureHost<"data" | "sessions">, private readonly bots: BotsFeature) {}

  private chats(botId?: Id): Chat[] {
    return this.host.store.db.prepare(`SELECT s.id, b.id AS botId, s.task_id AS taskId, s.updated_at AS updated, s.archived_at AS archived,
        json_extract(r.data,'$.duty') AS patrol, json_extract(r.data,'$.status') AS status
      FROM studio_bots b JOIN tasks t ON t.id=b.task_id JOIN sessions s ON s.task_id=t.id
      JOIN studio_bot_requests r ON r.session_id=s.id AND r.bot_id=b.id
      WHERE t.archived_at IS NULL AND json_extract(b.data,'$.deletedAt') IS NULL AND s.id IS NOT b.home_session_id
        AND s.kind='main' AND s.parent_id IS NULL AND s.started_by IS NULL AND s.runtime<>'remote'
        AND json_extract(r.data,'$.destination')='new' AND (json_extract(r.data,'$.direct')=1 OR json_extract(r.data,'$.duty')=1)
        AND json_extract(r.data,'$.group') IS NULL AND json_extract(r.data,'$.planningWorkspace') IS NULL
        AND json_extract(r.data,'$.peer') IS NULL AND r.source_session_id IS NULL
        ${botId === undefined ? "" : "AND b.id=?"}`).all(...(botId === undefined ? [] : [botId])) as Chat[];
  }

  private policy(chat: Chat, start: number, days: number | null): BotChatRetention {
    const preference = this.host.store.getKv(retentionKey(chat.id));
    if (preference && preference.value !== "temporary") return { kept: true };
    // Give pre-upgrade chats a full window. Removing a pin also restarts the clock.
    const from = Math.max(start, Date.parse(chat.archived ?? chat.updated), preference ? Date.parse(preference.updatedAt) : 0);
    if (!Number.isFinite(from)) return { kept: false };
    if (chat.archived) return days === null ? { kept: false } : { kept: false, deleteAt: from + days * DAY };
    const patrol = chat.patrol && chat.status === "completed" && !preference && Date.parse(chat.updated) >= start &&
      !this.host.store.findItems(chat.id, "user", { fromPerson: true }, { limit: 1 }).length;
    return { kept: false, archiveAt: patrol ? from : from + 7 * DAY };
  }

  list(botId: Id): Record<Id, BotChatRetention> {
    const start = Number(this.host.store.getKv(START)?.value ?? Date.now());
    const days = this.host.data.retention().taskRetentionDays;
    return Object.fromEntries(this.chats(botId).map(chat => [chat.id, this.policy(chat, start, days)]));
  }

  keep(botId: Id, id: Id, keep: unknown): BotChatRetention {
    if (typeof keep !== "boolean") throw new HostError("bad_request", "请选择是否长期保留。");
    if (!this.chats(botId).some(chat => chat.id === id)) throw new HostError("conflict", "只能设置这个机器人的临时聊天或巡视记录。");
    this.host.store.setKv(retentionKey(id), keep ? "keep" : "temporary");
    this.bots.publish({ type: "bots.changed" });
    return this.list(botId)[id]!;
  }

  private busy(s: Session): boolean {
    const { store, runtime, sessions } = this.host;
    return inTurn(s.status) || s.status === "awaiting-review" || !!s.pendingHandoff || !!s.wake || !!s.botLeadTerm ||
      !!s.goal && s.goal.status !== "complete" || !!runtime.hasPendingDispatch?.(s.id) || !!runtime.hasBackgroundWork?.(s.id, s.runtime) ||
      sessions.isInterrupting(s.id) || sessions.inbox.isDispatching(s.id) || !!store.getKv(SESSION_WORKTREE_SWITCH_PREFIX + s.id) ||
      !!store.listUnfinishedItems(s.id).length || ["held", "unsent"].some(delivery => store.findItems(s.id, "user", { delivery }, { limit: 1 }).length > 0);
  }

  sweep(now = Date.now()): void {
    const { store, data, runtime } = this.host;
    const start = Number(store.getKv(START)?.value ?? store.setKv(START, String(now)).value);
    const days = data.retention().taskRetentionDays;
    const due = this.chats().filter(chat => {
      const p = this.policy(chat, start, days);
      return (p.archiveAt ?? p.deleteAt ?? Infinity) <= now;
    });
    if (!due.length) return;
    const protectedIds = new Set(store.listDecisions({ state: "open" }).map(d => d.sessionId));
    const sources = store.db.prepare(`SELECT json_extract(l.source,'$.sessionId') AS id FROM studio_bot_lead_terms l
      JOIN tasks t ON t.id=l.task_id WHERE t.archived_at IS NULL AND json_extract(l.source,'$.kind')='user-message'
      UNION SELECT r.session_id FROM studio_bot_requests r JOIN studio_bot_workers w ON w.request_id=r.id
        JOIN tasks t ON t.id=w.task_id WHERE t.archived_at IS NULL
      UNION SELECT source_session_id FROM studio_bot_requests WHERE source_session_id IS NOT NULL
        AND (json_extract(data,'$.status') IN ('queued','running','waiting') OR
          (json_extract(data,'$.reportToSource')=1 AND json_extract(data,'$.reported') IS NULL))`).all() as { id: Id }[];
    for (const source of sources) protectedIds.add(source.id);
    const remove: { kind: "session"; id: Id }[] = [];
    const changed: Session[] = [];
    for (const botId of new Set(due.map(c => c.botId))) {
      try {
        const rows = due.filter(chat => chat.botId === botId);
        const all = store.listSessions({ taskId: rows[0]!.taskId });
        const byId = new Map(all.map(s => [s.id, s]));
        for (const id of this.bots.work.protectedChats(botId)) protectedIds.add(id);
        for (const item of this.bots.items.list(botId)) if (item.sessionId && !botItemClosed(item.status)) protectedIds.add(item.sessionId);
        for (const chat of rows) {
          if (!["completed", "failed", "stopped"].includes(chat.status)) continue;
          if (this.bots.topicProposals.forSession(botId, chat.id, now).some(p => p.status === "open" || p.taskId && !store.getTask(p.taskId)?.archivedAt)) continue;
          const tree = collectSubtreeIds(all, chat.id).map(id => byId.get(id)!);
          // Never take a user's independent fork with its parent, or purge a restored child.
          if (tree.some(s => protectedIds.has(s.id) || s.id !== chat.id && s.kind !== "sub" || this.busy(s) ||
            this.host.platformUnavailable(null, s.id) || (chat.archived ? !s.archivedAt : !s.archivedAt && s.writer !== "workbench"))) continue;
          if (chat.archived) remove.push({ kind: "session", id: chat.id });
          else {
            // A restored patrol becomes a normal temporary chat instead of disappearing on the next tick.
            if (chat.patrol) store.setKv(retentionKey(chat.id), "temporary");
            changed.push(...store.archiveSubtree(chat.id));
          }
        }
      } catch (error) { this.host.log(`Bot chat cleanup skipped ${botId}: ${String(error)}`); }
    }
    if (remove.length) {
      try { void data.batch(remove, true).catch(error => this.host.log(`Bot attachment cleanup failed: ${String(error)}`)); }
      catch (error) { this.host.log(`Bot chat purge skipped: ${String(error)}`); }
    }
    for (const session of changed) this.bots.publish({ type: "session.upserted", session });
    if (changed.length) void runtime.finishArchive?.(changed).catch(error => this.host.log(`Bot chat runtime cleanup failed: ${String(error)}`));
  }
}
