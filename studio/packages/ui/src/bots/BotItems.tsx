import { useState } from "react";
import { BOT_ITEM_STATUS_LABEL, botItemClosed, type BotItem, type BotItemStatus, type StudioBot } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { relativeTime } from "../lib/status.js";
import { showToast } from "../lib/toast.js";

/**
 * The Bot's items, reloaded whenever a Bot changes (the Host publishes bots.changed on every item write). null until the
 * first answer, so the home page does not flash 「还没有事项」 while they load.
 */
export function useBotItems(link: HostLink, botId: string) {
  const [rows, , reload] = useLiveResource<readonly BotItem[] | null>({
    initial: null,
    load: () => call(link, "GET /api/bots/:id/items", { id: botId }),
    reloadOn: (event) => event.type === "bots.changed",
    reloadDelay: 150,
  }, [link.url, link.token, botId]);
  return [rows, reload] as const;
}

const GROUPS: readonly { label: string; statuses: readonly BotItemStatus[] }[] = [
  { label: "等你决定", statuses: ["needs_you"] },
  { label: "进行中", statuses: ["working", "planned"] },
  { label: "等外部", statuses: ["waiting"] },
];

/**
 * What the person has under way on one card: drafts, the open details, a request out, and a cancel being confirmed — held
 * as the item version it was asked on, so the box closes once the item changes (the Bot closing and reopening it meanwhile
 * must not bring it back by itself).
 */
interface CardState { answer: string; note: string; reason: string; more: boolean; canceling: number | null; busy: boolean }
const BLANK: CardState = { answer: "", note: "", reason: "", more: false, canceling: null, busy: false };
type Patch = (next: Partial<CardState>) => void;

/**
 * Bot 事项 (2026-12-10): what the Bot keeps track of for the person, by what it needs from them. Items waiting on the person
 * come first with their question; done and canceled ones stay folded for two weeks.
 */
export function BotItemList({ link, bot, items, reload, onOpenChat }: {
  link: HostLink; bot: StudioBot; items: readonly BotItem[]; reload(): void; onOpenChat(sessionId: string): void;
}) {
  // Kept here by item id rather than in each card: a card moves to another group when the Bot changes its status, React
  // mounts it anew there, and a half-written answer or an open 详情 would be lost (review of 2026-12-10).
  const [cards, setCards] = useState<Readonly<Record<string, CardState>>>({});
  const closed = items.filter((item) => botItemClosed(item.status));
  const card = (item: BotItem) => <BotItemCard key={item.id} link={link} bot={bot} item={item} reload={reload} onOpenChat={onOpenChat}
    state={cards[item.id] ?? BLANK} set={(next) => setCards((cur) => ({ ...cur, [item.id]: { ...(cur[item.id] ?? BLANK), ...next } }))} />;
  return <>
    {GROUPS.map(({ label, statuses }) => {
      const rows = items.filter((item) => statuses.includes(item.status));
      return rows.length ? <div key={label} className="bot-item-group" role="group" aria-label={label}>
        <h4>{label}<span>{rows.length}</span></h4>
        {rows.map(card)}
      </div> : null;
    })}
    {!!closed.length && <details className="bot-item-group bot-item-closed">
      <summary>最近结束<span>{closed.length}</span></summary>
      {closed.map(card)}
    </details>}
  </>;
}

function BotItemCard({ link, bot, item, reload, onOpenChat, state, set }: {
  link: HostLink; bot: StudioBot; item: BotItem; reload(): void; onOpenChat(sessionId: string): void; state: CardState; set: Patch;
}) {
  const { busy } = state;
  const closed = botItemClosed(item.status);
  const n = `#${item.number}`;
  const params = { id: bot.id, itemId: item.id };
  async function act(run: () => Promise<unknown>, done?: Partial<CardState>) {
    set({ busy: true });
    try { await run(); set({ busy: false, ...done }); }
    catch (error) {
      set({ busy: false });
      // The Host tells a Bot to read the item again; the person only needs to know the card was refreshed under them.
      const stale = error instanceof HostApiError && error.code === "conflict" && /已经被改过/u.test(error.message);
      showToast({ text: stale ? `${n} 刚被更新，已刷新，请再确认一下。` : error instanceof Error ? error.message : String(error), error: true });
    }
    finally { reload(); }
  }
  const reply = (text: string) => act(() => call(link, "POST /api/bots/:id/items/:itemId/answer", params, { text, expectedVersion: item.version }), { answer: "" });
  const move = (status: BotItemStatus, reason?: string) => act(() => call(link, "POST /api/bots/:id/items/:itemId/status", params, { status, ...(reason ? { reason } : {}), expectedVersion: item.version }),
    status === "canceled" ? { canceling: null, reason: "" } : undefined);
  const comment = () => act(() => call(link, "POST /api/bots/:id/items/:itemId/comment", params, { text: state.note.trim(), expectedVersion: item.version }), { note: "" });
  const paused = bot.enabled ? undefined : `「${bot.name}」已暂停，继续它之后才能回答`;
  return <article className="bot-item" data-status={item.status} aria-label={`${n} ${item.title}`}>
    <header>
      <span className="bot-item-number">{n}</span>
      <strong>{item.title}</strong>
      <span className="bot-item-status">{BOT_ITEM_STATUS_LABEL[item.status]}</span>
      <time dateTime={item.updatedAt}>{relativeTime(item.updatedAt)}</time>
    </header>
    {item.doneMeans && <p className="bot-item-line"><span>完成标准</span>{item.doneMeans}</p>}
    {item.status === "waiting" && item.waitNote && <p className="bot-item-line"><span>在等</span>{item.waitNote}</p>}
    {item.status === "canceled" && <p className="bot-item-line"><span>{item.canceledBy === "person" ? "你取消了" : "Bot 取消了"}</span>{item.reason ?? ""}</p>}
    {item.status === "needs_you" && <div className="bot-item-ask">
      {item.ask && <p>{item.ask.question}</p>}
      {paused && <p className="bot-item-paused">{paused}</p>}
      {!!item.ask?.options.length && <div className="bot-item-options">
        {item.ask.options.map((option) => <button key={option} type="button" className="btn-ghost small" disabled={busy || !!paused} title={paused}
          aria-label={`回答 ${n}：${option}`} onClick={() => void reply(option)}>{option}</button>)}
      </div>}
      <textarea className="field" rows={2} aria-label={`回答 ${n}`} placeholder={item.ask?.options.length ? "或者写下你的回答" : "写下你的回答"} value={state.answer} maxLength={4000}
        onChange={(event) => set({ answer: event.target.value })} />
      <button type="button" className="btn-primary small" disabled={busy || !state.answer.trim() || !!paused} title={paused ?? `发给 ${bot.name}，它会接着做`}
        aria-label={`发送对 ${n} 的回答`} onClick={() => void reply(state.answer.trim())}>回答</button>
    </div>}
    <details className="bot-item-more" open={state.more} onToggle={(event) => { const open = event.currentTarget.open; if (open !== state.more) set({ more: open }); }}>
      <summary>详情{!!item.comments.length && <span>{item.comments.length} 条记录</span>}</summary>
      {item.description && <p className="bot-item-description">{item.description}</p>}
      {!!item.links.length && <ul className="bot-item-links">{item.links.map((entry) => <li key={entry}>
        {/^https?:\/\//iu.test(entry) && window.amo?.openExternal
          ? <button type="button" className="link-btn" title={entry} onClick={() => void window.amo?.openExternal?.(entry)}>{entry}</button>
          : <code title={entry}>{entry}</code>}
      </li>)}</ul>}
      {!!item.comments.length && <ol className="bot-item-comments">{item.comments.map((entry, index) => <li key={`${entry.at}-${entry.by}-${index}`} data-by={entry.by}>
        <span>{entry.by === "person" ? "你" : bot.name} · {relativeTime(entry.at)}</span><p>{entry.text}</p>
      </li>)}</ol>}
      <div className="bot-item-note">
        <textarea className="field" rows={2} aria-label={`给 ${n} 留言`} placeholder="留一句话，Bot 下次看事项时会读到" value={state.note} maxLength={2000} onChange={(event) => set({ note: event.target.value })} />
        <button type="button" className="btn-ghost small" disabled={busy || !state.note.trim()} aria-label={`给 ${n} 留言`} onClick={() => void comment()}>留言</button>
      </div>
    </details>
    {state.canceling === item.version && !closed
      // A canceled item stays closed for the Bot, so the cancel is confirmed first; the reason is shown on the card and read by the Bot.
      ? <div className="bot-item-note">
        <textarea className="field" rows={2} aria-label={`取消 ${n} 的原因`} placeholder="为什么不做了（可以不填）" value={state.reason} maxLength={500} onChange={(event) => set({ reason: event.target.value })} />
        <div className="bot-item-actions">
          <button type="button" className="btn-primary small" disabled={busy} aria-label={`确认取消 ${n}`} onClick={() => void move("canceled", state.reason.trim())}>确认取消</button>
          <button type="button" className="btn-ghost small" disabled={busy} onClick={() => set({ canceling: null })}>不取消了</button>
        </div>
      </div>
      : <div className="bot-item-actions">
        {item.sessionId && <button type="button" className="link-btn" aria-label={`打开 ${n} 的聊天`} onClick={() => onOpenChat(item.sessionId!)}>打开聊天</button>}
        {closed
          ? <button type="button" className="btn-ghost small" disabled={busy} aria-label={`重开 ${n}`} onClick={() => void move("planned")}>重开</button>
          : <>
            <button type="button" className="btn-ghost small" disabled={busy} aria-label={`标完成 ${n}`} onClick={() => void move("done")}>标完成</button>
            <button type="button" className="btn-ghost small" disabled={busy} aria-label={`取消 ${n}`} onClick={() => set({ canceling: item.version })}>取消</button>
          </>}
      </div>}
  </article>;
}
