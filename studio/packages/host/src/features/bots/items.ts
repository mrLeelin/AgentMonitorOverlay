import { randomUUID } from "node:crypto";
import { BOT_ITEM_COMMENT_LIMIT, BOT_ITEM_LINK_LIMIT, BOT_ITEM_OPEN_LIMIT, BOT_ITEM_OPTION_LIMIT, BOT_ITEM_STATUSES, BOT_ITEM_STATUS_LABEL, botItemClosed, type BotItem, type BotItemAsk, type BotItemStatus, type Id } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import type { Store } from "../../store/store.js";
import { NOT_ONE_LINE } from "./suggestions.js";

const itemsKey = (botId: string) => `bots.items:${botId}`;
/** A done or canceled item stays on the home page (folded) this long. */
export const BOT_ITEM_MEMORY_MS = 14 * 86_400_000;

interface Saved { next: number; items: BotItem[] }

/** Needs-you first: it is what the person can unblock. */
const ORDER: Record<BotItemStatus, number> = { needs_you: 0, working: 1, waiting: 2, planned: 3, done: 4, canceled: 5 };

function field(value: unknown, label: string, max: number, singleLine = false): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || trimmed.length > max || (singleLine && NOT_ONE_LINE.test(trimmed))) throw new HostError("bad_request", `事项的${label}须为 1 到 ${max} 个字${singleLine ? "的一行" : ""}。`);
  return trimmed;
}

/** An optional text: undefined leaves it, "" clears it. */
function optional(value: unknown, label: string, max: number): string | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && !value.trim()) return null;
  return field(value, label, max);
}

function status(value: unknown): BotItemStatus {
  // Orca's CLI says in-progress for working; either is understood.
  const name = value === "in-progress" || value === "in_progress" ? "working" : value === "needs-you" ? "needs_you" : value;
  if (!BOT_ITEM_STATUSES.includes(name as BotItemStatus)) throw new HostError("bad_request", `事项状态只能是 ${BOT_ITEM_STATUSES.join("、")}。`);
  return name as BotItemStatus;
}

// Web links or project paths only: another scheme (javascript:, file:) is nothing the home page should open.
const SCHEME = /^([a-z][a-z0-9+.-]+):/iu;

function link(raw: unknown): string {
  const value = field(raw, "相关链接", 500, true);
  const scheme = SCHEME.exec(value)?.[1]?.toLowerCase();
  if (scheme && scheme !== "http" && scheme !== "https") throw new HostError("bad_request", "相关链接只能是 http(s) 网址或项目里的路径。");
  return value;
}

function links(raw: unknown, previous: string[]): string[] {
  if (!Array.isArray(raw)) throw new HostError("bad_request", "相关链接须为列表。");
  const merged = [...new Set([...previous, ...raw.map(link)])];
  if (merged.length > BOT_ITEM_LINK_LIMIT) throw new HostError("bad_request", `一个事项最多 ${BOT_ITEM_LINK_LIMIT} 个相关链接。`);
  return merged;
}

function ask(raw: unknown): BotItemAsk {
  const data = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const options = data.options === undefined ? [] : data.options;
  if (!Array.isArray(options) || options.length > BOT_ITEM_OPTION_LIMIT) throw new HostError("bad_request", `提问最多 ${BOT_ITEM_OPTION_LIMIT} 个选项。`);
  return { question: field(data.question, "问题", 500), options: [...new Set(options.map((option) => field(option, "选项", 100, true)))] };
}

const name = (item: BotItem) => `事项 #${item.number}`;
/** A closed item is kept for the memory window from when it closed; a later comment does not extend it. */
const expired = (item: BotItem, now: number) => botItemClosed(item.status) && now - Date.parse(item.closedAt ?? item.updatedAt) >= BOT_ITEM_MEMORY_MS;

/**
 * Bot 事项 (2026-12-10): per Bot in the kv table like the suggestions. The Bot adds and moves its items with bot_item_add /
 * bot_item_set under Orca's rules (waiting says what it waits on, a cancel says why, only needs-you asks, a closed item
 * changes only once reopened, one the person canceled stays closed for the Bot); the person answers, comments, closes or
 * reopens on the home page.
 */
export class BotItems {
  constructor(private readonly store: Store, private readonly changed: () => void) {}

  /** `strict` refuses a damaged record instead of reading it as empty, so the next write does not wipe it. */
  private read(botId: Id, strict = false): Saved {
    const row = this.store.getKv(itemsKey(botId));
    if (!row) return { next: 1, items: [] };
    try {
      const saved = JSON.parse(row.value) as Saved;
      if (saved && Array.isArray(saved.items) && Number.isSafeInteger(saved.next)) return saved;
    } catch { /* reported below */ }
    if (strict) throw new HostError("conflict", "这个 Bot 的事项记录已损坏，暂时不能写入。");
    return { next: 1, items: [] };
  }

  private write(botId: Id, saved: Saved, now: number): void {
    // Closed items fall off after the memory window; open ones always stay (at most BOT_ITEM_OPEN_LIMIT).
    saved.items = saved.items.filter((item) => !expired(item, now));
    this.store.setKv(itemsKey(botId), JSON.stringify(saved));
    this.changed();
  }

  private item(saved: Saved, ref: unknown): BotItem {
    const item = typeof ref === "number" ? saved.items.find((entry) => entry.number === ref)
      : typeof ref === "string" ? saved.items.find((entry) => entry.id === ref || `${entry.number}` === ref.replace(/^#/u, "")) : undefined;
    if (!item) throw new HostError("not_found", "这个事项不存在，或者已经结束很久被清掉了。");
    return item;
  }

  private assertRoom(saved: Saved): void {
    if (saved.items.filter((item) => !botItemClosed(item.status)).length >= BOT_ITEM_OPEN_LIMIT) {
      throw new HostError("conflict", `已有 ${BOT_ITEM_OPEN_LIMIT} 个没结束的事项，先结束或取消一些再新建。`);
    }
  }

  private touch(item: BotItem, now: number, expectedVersion: unknown): void {
    if (expectedVersion !== undefined && expectedVersion !== item.version) throw new HostError("conflict", `${name(item)} 已经被改过（现在是第 ${item.version} 版），请重新读一下再改。`);
    item.version += 1;
    item.updatedAt = new Date(now).toISOString();
  }

  private comment(item: BotItem, by: "bot" | "person", text: string, now: number): void {
    const comments = [...item.comments, { by, text, at: new Date(now).toISOString() }];
    // Over the limit the Bot's own oldest notes go first, so its notes cannot push the person's answers out.
    while (comments.length > BOT_ITEM_COMMENT_LIMIT) {
      const bot = comments.findIndex((entry) => entry.by === "bot");
      comments.splice(bot === -1 ? 0 : bot, 1);
    }
    item.comments = comments;
  }

  /** Open items by what needs the person first, then the recently closed ones. */
  list(botId: Id, now = Date.now()): BotItem[] {
    return this.read(botId).items.filter((item) => !expired(item, now))
      .sort((a, b) => ORDER[a.status] - ORDER[b.status] || b.updatedAt.localeCompare(a.updatedAt));
  }

  add(botId: Id, sessionId: Id | null, raw: Record<string, unknown>, now = Date.now()): BotItem {
    const title = field(raw.title, "标题", 80, true);
    const description = optional(raw.description, "描述", 4000) ?? undefined;
    const doneMeans = optional(raw.doneMeans, "完成标准", 1000) ?? undefined;
    const initial = raw.status === undefined ? "planned" : status(raw.status);
    if (initial !== "planned" && initial !== "working") throw new HostError("bad_request", "新事项只能是计划中或进行中，其他状态请建好后用 bot_item_set 改。");
    const saved = this.read(botId, true);
    this.assertRoom(saved);
    const at = new Date(now).toISOString();
    const item: BotItem = { id: randomUUID(), botId, number: saved.next, title, ...(description ? { description } : {}), ...(doneMeans ? { doneMeans } : {}),
      status: initial, links: raw.links === undefined ? [] : links(raw.links, []), comments: [], sessionId, version: 1, createdAt: at, updatedAt: at };
    saved.next += 1;
    saved.items.push(item);
    this.write(botId, saved, now);
    return item;
  }

  /** The Bot's own change to one of its items. */
  set(botId: Id, raw: Record<string, unknown>, now = Date.now()): BotItem {
    const saved = this.read(botId, true);
    const item = this.item(saved, raw.item);
    const next = raw.status === undefined ? item.status : status(raw.status);
    const title = raw.title === undefined ? undefined : field(raw.title, "标题", 80, true);
    const description = optional(raw.description, "描述", 4000);
    const doneMeans = optional(raw.doneMeans, "完成标准", 1000);
    const comment = raw.comment === undefined ? undefined : field(raw.comment, "评论", 2000);
    const fieldChange = title !== undefined || description !== undefined || doneMeans !== undefined || raw.links !== undefined || raw.ask !== undefined || raw.waitNote !== undefined || raw.reason !== undefined;
    if (raw.status === undefined && !fieldChange && comment === undefined) throw new HostError("bad_request", `没有要改的内容：请给 ${name(item)} 新的状态、字段或评论。`);
    const reopening = botItemClosed(item.status) && !botItemClosed(next);
    if (botItemClosed(item.status)) {
      if (reopening && item.canceledBy === "person") throw new HostError("conflict", `${name(item)} 是用户取消的，不能自己重开；需要的话在聊天里问用户。`);
      if (!reopening && (fieldChange || raw.status !== undefined)) throw new HostError("conflict", `${name(item)} 已${BOT_ITEM_STATUS_LABEL[item.status]}，要改先把状态改回 planned 或 working 重开。`);
    }
    if (reopening && next !== "planned" && next !== "working") throw new HostError("bad_request", `重开 ${name(item)} 只能改回 planned 或 working。`);
    if (reopening) this.assertRoom(saved);
    if (item.status === "needs_you" && next === "waiting") throw new HostError("conflict", `${name(item)} 在等用户决定，不能改成等外部；用户回答后会回到进行中，也可以先改回 working。`);
    const waitNote = raw.waitNote === undefined ? undefined : field(raw.waitNote, "等待原因", 200, true);
    if (waitNote !== undefined && next !== "waiting") throw new HostError("bad_request", "只有等外部（waiting）的事项写等待原因。");
    if (next === "waiting" && item.status !== "waiting" && waitNote === undefined) throw new HostError("bad_request", "改成等外部（waiting）时要写 waitNote：一行说清在等什么、什么会让你接着做，例如「等 CI #47 跑完，值守会叫醒我」。");
    const reason = raw.reason === undefined ? undefined : field(raw.reason, "取消理由", 500);
    if (reason !== undefined && next !== "canceled") throw new HostError("bad_request", "只有取消（canceled）时写取消理由。");
    if (next === "canceled" && item.status !== "canceled" && reason === undefined) throw new HostError("bad_request", "取消事项要写 reason，说明为什么不做了。");
    const question = raw.ask === undefined ? undefined : ask(raw.ask);
    if (question && next !== "needs_you") throw new HostError("bad_request", "只有等你决定（needs_you）的事项能附带提问。");
    if (next === "needs_you" && !question && !(item.status === "needs_you" && item.ask)) throw new HostError("bad_request", "改成等你决定（needs_you）时要带 ask：写清要用户决定什么，可以给几个选项。");

    this.touch(item, now, raw.expectedVersion);
    if (title !== undefined) item.title = title;
    if (description !== undefined) { if (description === null) delete item.description; else item.description = description; }
    if (doneMeans !== undefined) { if (doneMeans === null) delete item.doneMeans; else item.doneMeans = doneMeans; }
    if (raw.links !== undefined) item.links = links(raw.links, item.links);
    this.move(item, next, "bot");
    if (waitNote !== undefined) item.waitNote = waitNote;
    if (reason !== undefined) item.reason = reason;
    if (question) item.ask = question;
    if (comment !== undefined) this.comment(item, "bot", comment, now);
    this.write(botId, saved, now);
    return item;
  }

  /** A status change, clearing what belonged to the old one. */
  private move(item: BotItem, next: BotItemStatus, by: "bot" | "person"): void {
    if (next === item.status) return;
    if (item.status === "waiting") delete item.waitNote;
    if (item.status === "needs_you") delete item.ask;
    if (item.status === "canceled") { delete item.reason; delete item.canceledBy; }
    if (botItemClosed(item.status)) delete item.closedAt;
    if (next === "canceled") item.canceledBy = by;
    if (botItemClosed(next)) item.closedAt = item.updatedAt;
    item.status = next;
  }

  /** Checks an answer before it is sent to the Bot; nothing is written, so a failed send leaves the item waiting on the person. */
  answerable(botId: Id, id: Id, raw: Record<string, unknown>): { item: BotItem; text: string } {
    const item = this.item(this.read(botId, true), id);
    if (item.status !== "needs_you") throw new HostError("conflict", `${name(item)} 现在不在等你回答。`);
    if (raw.expectedVersion !== undefined && raw.expectedVersion !== item.version) throw new HostError("conflict", `${name(item)} 已经被改过，请看一下最新的内容再回答。`);
    return { item, text: field(raw.text, "回答", 4000) };
  }

  /**
   * Records an answer the Bot has been sent: kept as the person's comment, and the item goes back to working. Should the
   * Bot have moved the item meanwhile, the answer is still kept, the status left as the Bot set it.
   */
  answer(botId: Id, id: Id, text: string, now = Date.now()): BotItem {
    const saved = this.read(botId, true);
    const item = this.item(saved, id);
    // The same answer sent twice (two clicks racing) is recorded once.
    const last = item.comments.at(-1);
    if (item.status !== "needs_you" && last?.by === "person" && last.text === text) return item;
    this.touch(item, now, undefined);
    if (item.status === "needs_you") this.move(item, "working", "person");
    this.comment(item, "person", text, now);
    this.write(botId, saved, now);
    return item;
  }

  /** The person's note on an item; it does not wake the Bot, which reads it with the item. */
  note(botId: Id, id: Id, raw: Record<string, unknown>, now = Date.now()): BotItem {
    const saved = this.read(botId, true);
    const item = this.item(saved, id);
    const text = field(raw.text, "评论", 2000);
    this.touch(item, now, raw.expectedVersion);
    this.comment(item, "person", text, now);
    this.write(botId, saved, now);
    return item;
  }

  /** The person closes (done, or canceled with an optional reason) or reopens an item. */
  setStatus(botId: Id, id: Id, raw: Record<string, unknown>, now = Date.now()): BotItem {
    const saved = this.read(botId, true);
    const item = this.item(saved, id);
    const next = status(raw.status);
    if (next === "waiting" || next === "needs_you") throw new HostError("bad_request", "等外部和等你决定由 Bot 设置；你可以把事项标完成、取消或重开。");
    if (next === item.status) throw new HostError("conflict", `${name(item)} 已经是${BOT_ITEM_STATUS_LABEL[next]}。`);
    const reason = next === "canceled" ? optional(raw.reason, "取消理由", 500) ?? undefined : undefined;
    if (botItemClosed(item.status) && !botItemClosed(next)) this.assertRoom(saved);
    this.touch(item, now, raw.expectedVersion);
    this.move(item, next, "person");
    if (reason) item.reason = reason;
    this.write(botId, saved, now);
    return item;
  }

  clear(botId: Id): void {
    this.store.deleteKv(itemsKey(botId));
  }
}
