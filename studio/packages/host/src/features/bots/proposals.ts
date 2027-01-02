import { randomUUID } from "node:crypto";
import { BOT_TOPIC_PROPOSAL_GOAL_MAX, BOT_TOPIC_PROPOSAL_OPEN_LIMIT, BOT_TOPIC_PROPOSAL_SPLIT_MAX, BOT_TOPIC_PROPOSAL_TTL_MS, type BotTopicProposal, type Id } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import type { Store } from "../../store/store.js";
import { NOT_ONE_LINE } from "./suggestions.js";

const proposalsKey = (botId: string) => `bots.topicProposals:${botId}`;
/** Settled proposals are kept this long so their cards still show what happened; open ones until they expire. */
const SETTLED_MEMORY_MS = 30 * 86_400_000;
const KEPT_LIMIT = 50;

function text(value: unknown, label: string, max: number, singleLine = false): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || trimmed.length > max || (singleLine && NOT_ONE_LINE.test(trimmed))) throw new HostError("bad_request", `提案的${label}须为 1 到 ${max} 个字${singleLine ? "的一行" : ""}。`);
  return trimmed;
}

/** An open proposal past its time reads as expired; the stored record is left as it was. */
const view = (entry: BotTopicProposal, now: number): BotTopicProposal =>
  entry.status === "open" && now - Date.parse(entry.createdAt) >= BOT_TOPIC_PROPOSAL_TTL_MS ? { ...entry, status: "expired" } : entry;

export type BotTopicProposalFields = Required<Pick<BotTopicProposal, "operationId" | "workspaceId" | "workspaceName" | "topicTitle" | "goal" | "split" | "useWorktree" | "readOnly">>;

/**
 * Bot 开专题提案 (Bot 持卡 step 7, 2026-12-11, plans/bot-card-holder.md「Bot 自己开专题当主控」): what bot_topic_propose
 * filed, kept per Bot in kv and deleted with it. The person agrees on this fixed record; the chat text is never read again.
 * The same operationId files once: filing it again with the same content returns the record, with other content is refused.
 */
export class BotTopicProposals {
  constructor(private readonly store: Store, private readonly changed: () => void) {}

  /** `strict` refuses a damaged record instead of reading it as empty, so the next write does not wipe it. */
  private read(botId: Id, strict = false): BotTopicProposal[] {
    const row = this.store.getKv(proposalsKey(botId));
    if (!row) return [];
    try {
      const list = JSON.parse(row.value) as unknown;
      if (Array.isArray(list)) return list as BotTopicProposal[];
    } catch { /* reported below */ }
    if (strict) throw new HostError("conflict", "这个 Bot 的开专题提案记录已损坏，暂时不能写入。");
    return [];
  }

  private write(botId: Id, list: BotTopicProposal[], now: number): void {
    const open = list.filter((entry) => view(entry, now).status === "open");
    const settled = list.filter((entry) => view(entry, now).status !== "open" && now - Date.parse(entry.updatedAt) < SETTLED_MEMORY_MS)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const kept = [...open, ...settled.slice(0, Math.max(0, KEPT_LIMIT - open.length))];
    if (kept.length) this.store.setKv(proposalsKey(botId), JSON.stringify(kept));
    else this.store.deleteKv(proposalsKey(botId));
    this.changed();
  }

  /** The proposals filed in one chat of the Bot, newest first. */
  forSession(botId: Id, sessionId: Id, now = Date.now()): BotTopicProposal[] {
    return this.read(botId).filter((entry) => entry.sessionId === sessionId).map((entry) => view(entry, now)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(botId: Id, id: Id, now = Date.now()): BotTopicProposal {
    const found = this.read(botId).find((entry) => entry.id === id);
    if (!found) throw new HostError("not_found", "这份开专题提案已不存在。");
    return view(found, now);
  }

  /** By id alone, for the appointment source that names only the proposal. */
  find(botIds: readonly Id[], id: Id, now = Date.now()): BotTopicProposal {
    for (const botId of botIds) {
      const found = this.read(botId).find((entry) => entry.id === id);
      if (found) return view(found, now);
    }
    throw new HostError("not_found", "这份开专题提案已不存在。");
  }

  /** Checks the Bot's words; the project's existence and the Bot's standing are the caller's (they are checked again on agree). */
  fields(raw: Record<string, unknown>, workspace: { id: Id; name: string }): BotTopicProposalFields {
    const operationId = typeof raw.operationId === "string" && /^[\w-]{1,80}$/u.test(raw.operationId) ? raw.operationId : null;
    if (!operationId) throw new HostError("bad_request", "operationId 须为 1 到 80 个字母、数字、下划线或连字符。");
    if (raw.useWorktree !== undefined && typeof raw.useWorktree !== "boolean") throw new HostError("bad_request", "useWorktree 须为 true 或 false。");
    if (raw.readOnly !== undefined && typeof raw.readOnly !== "boolean") throw new HostError("bad_request", "readOnly 须为 true 或 false。");
    const readOnly = raw.readOnly !== false;
    if (!readOnly && raw.useWorktree === false) throw new HostError("bad_request", "提案中的项目修改需要使用独立工作树。");
    const goal = text(raw.goal, "目标", BOT_TOPIC_PROPOSAL_GOAL_MAX);
    return { operationId, workspaceId: workspace.id, workspaceName: workspace.name, topicTitle: text(raw.topicTitle, "专题名", 100, true),
      goal, split: text(raw.split, "拆分思路", BOT_TOPIC_PROPOSAL_SPLIT_MAX), readOnly, useWorktree: !readOnly || raw.useWorktree === true };
  }

  add(botId: Id, sessionId: Id, turnItemId: Id | undefined, fields: BotTopicProposalFields, now = Date.now()): { proposal: BotTopicProposal; repeated: boolean } {
    const list = this.read(botId, true);
    const same = list.find((entry) => entry.operationId === fields.operationId);
    if (same) {
      const changed = same.sessionId !== sessionId || (Object.keys(fields) as (keyof BotTopicProposalFields)[]).some((key) => key !== "workspaceName" &&
        (key === "readOnly" ? same.readOnly !== false : same[key]) !== fields[key]);
      if (changed) throw new HostError("conflict", `operationId「${fields.operationId}」已经用于另一份提案；新提案请换一个 operationId。`);
      return { proposal: view(same, now), repeated: true };
    }
    if (list.filter((entry) => view(entry, now).status === "open").length >= BOT_TOPIC_PROPOSAL_OPEN_LIMIT) {
      throw new HostError("conflict", `已有 ${BOT_TOPIC_PROPOSAL_OPEN_LIMIT} 份开专题提案等用户决定，先等用户处理再提。`);
    }
    const at = new Date(now).toISOString();
    const proposal: BotTopicProposal = { id: randomUUID(), botId, sessionId, ...(turnItemId ? { turnItemId } : {}), ...fields, status: "open", createdAt: at, updatedAt: at };
    this.write(botId, [proposal, ...list], now);
    return { proposal, repeated: false };
  }

  /** An open one only: a declined, expired or used proposal cannot be agreed or declined again. */
  assertOpen(proposal: BotTopicProposal): void {
    if (proposal.status === "open") return;
    const label = { accepted: "已经开过专题", declined: "已经拒绝", expired: "已过期（7 天没处理）" }[proposal.status];
    throw new HostError("conflict", `这份开专题提案${label}，不能再操作。`);
  }

  decline(botId: Id, id: Id, now = Date.now()): BotTopicProposal {
    return this.settle(botId, id, now, (entry) => { this.assertOpen(view(entry, now)); entry.status = "declined"; });
  }

  /** Records the topic built from it. Agreeing again (a retry after the build) keeps the first record. */
  accepted(botId: Id, id: Id, built: { taskId: Id; topicId: Id }, now = Date.now()): BotTopicProposal {
    return this.settle(botId, id, now, (entry) => {
      if (entry.status === "accepted") return;
      Object.assign(entry, { status: "accepted", taskId: built.taskId, topicId: built.topicId });
    });
  }

  clear(botId: Id): void {
    this.store.deleteKv(proposalsKey(botId));
  }

  private settle(botId: Id, id: Id, now: number, change: (entry: BotTopicProposal) => void): BotTopicProposal {
    const list = this.read(botId, true);
    const entry = list.find((row) => row.id === id);
    if (!entry) throw new HostError("not_found", "这份开专题提案已不存在。");
    const before = entry.status;
    change(entry);
    if (entry.status !== before) entry.updatedAt = new Date(now).toISOString();
    this.write(botId, list, now);
    return view(entry, now);
  }
}
