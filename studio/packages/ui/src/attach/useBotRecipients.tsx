import { useEffect, useState } from "react";
import { botMentionNames } from "@amo-studio/protocol";
import { BotAvatar } from "../bots/BotAvatar.js";
import type { BotRecipient, BotRequest, Session, StudioBot } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { ContextMenu } from "../lib/ContextMenu.js";
import { readStoredJson, writeStored, writeStoredJson } from "../lib/stored.js";
import { mentionAtOffset, type MentionBinding, type MentionPick } from "./mentions.js";

type Address = { id: string; name: string; binding: MentionBinding };
type RecipientSettings = { destinations: Record<string, string>; delegated?: boolean; selection?: string };
const addressKey = (pick: Address) => JSON.stringify([pick.id, pick.binding.key]);
const selectionKey = (picks: readonly Address[]) => JSON.stringify(picks.map(addressKey).sort());

export function selectedAddresses(picks: ReadonlyMap<string, MentionPick>): Address[] {
  return [...picks].flatMap(([name, pick]) => pick.kind === "bot" && pick.binding ?
    [{ id: pick.id, name, binding: pick.binding }] : []).sort((a,b) => a.binding.at - b.binding.at);
}

export function requestText(text: string, picked: readonly Address[]) {
  let body = text;
  for (const { name, binding } of [...picked].sort((a,b) => b.binding.at - a.binding.at)) {
    if (binding.recalled || !mentionAtOffset(text, name, binding.at)) continue;
    body = body.slice(0, binding.at) + body.slice(binding.at + name.length + 1);
  }
  return body.trim();
}

export function recipientSettings(picked: readonly Address[], recipients: readonly BotRecipient[], delegated: boolean): RecipientSettings {
  const destinations: Record<string, string> = {};
  for (const pick of picked) {
    const destination = recipients.find(row => row.botId === pick.id)?.destination;
    if (destination) destinations[addressKey(pick)] = typeof destination === "string" ? destination : destination.sessionId;
  }
  return { selection: selectionKey(picked), destinations, delegated };
}

function readSettings(key?: string): RecipientSettings {
  const saved = key && readStoredJson(key) as Partial<RecipientSettings>;
  return saved && typeof saved.destinations === "object" && saved.destinations && typeof saved.selection === "string"
    ? { selection: saved.selection, destinations: saved.destinations, delegated: saved.delegated !== false } : { destinations: {} };
}

export function recipientSendKey(sessionId: string, text: string, attachments: readonly string[], picked: readonly Address[], recipients: readonly BotRecipient[], delegated: boolean) {
  return JSON.stringify([sessionId, text, attachments, selectionKey(picked), recipients, delegated]);
}

export function RecipientNotice({ text, bots, bound, pick, plain, disabled }: {
  text: string; bots: readonly StudioBot[]; bound: readonly {id:string}[];
  pick?: (id:string, name:string) => void; plain: () => void; disabled: boolean;
}) {
  const names = text.includes("@") ? botMentionNames(text, bots.map(b => b.name)) : [];
  const missing = bots.filter(b => names.includes(b.name) && !bound.some(t => t.id === b.id) && text.includes("@" + b.name));
  if (!missing.length) return null;
  return <div className="composer-notice bot-recipient-warning" role="status">
    {bound.length ? "只发给已选收件人。" : "仅发送文字时只发给当前会话。"}以下机器人尚未收到请求。
    {missing.map(bot => <button key={bot.id} aria-label={"选择收件人 · "+bot.name} className="link-btn" type="button" disabled={!pick || disabled} onClick={() => pick?.(bot.id, bot.name)}><BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={18}/>选择收件人 · {bot.name}</button>)}
    {!bound.length && <button type="button" className="link-btn" disabled={disabled} onClick={plain}>仅发送文字</button>}
  </div>;
}

/** New chats have no source session yet. Both composers offer the same destinations on a picked Bot. */
export function useBotRecipients(link: HostLink, available: readonly StudioBot[], picked: readonly Address[], sending: boolean, {
  sessionId, canDelegate = false, destinationsKey, draft,
}: { sessionId?: string | null; canDelegate?: boolean; destinationsKey?: string; draft?: string }) {
  destinationsKey ??= sessionId ? "amo.botDestinations:" + sessionId : undefined;
  const selection = selectionKey(picked);
  const [stored, setStored] = useState(() => ({ key: destinationsKey, settings: readSettings(destinationsKey) }));
  const settings = stored.key === destinationsKey ? stored.settings : readSettings(destinationsKey);
  const destinations = Object.fromEntries(picked.map(pick => [pick.id, settings.destinations[addressKey(pick)]]));
  const delegate = settings.selection !== selection || settings.delegated !== false;
  const recalled = picked.some(pick => pick.binding.recalled);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [chats, setChats] = useState<Session[]>([]);
  const selected = picked.flatMap(pick => {
    const bot = available.find(bot => bot.id === pick.id && bot.name === pick.name);
    return bot ? [bot] : [];
  });
  const current = selected.find((bot) => bot.id === menu?.id);
  const currentId = current?.id;
  function save(next: RecipientSettings) {
    setStored({ key: destinationsKey, settings: next });
    if (destinationsKey) writeStoredJson(destinationsKey, next);
  }
  function chooseDestination(botId: string, destination: string) {
    const pick = picked.find(p => p.id === botId);
    if (pick) save({ selection, delegated: delegate, destinations: { ...settings.destinations, [addressKey(pick)]: destination } });
  }
  useEffect(() => {
    setMenu(null);
    if (stored.key !== destinationsKey) setStored({ key: destinationsKey, settings: readSettings(destinationsKey) });
    if (!picked.length && !draft && destinationsKey) writeStored(destinationsKey, null);
  }, [sessionId, destinationsKey, selection]);
  useEffect(() => {
    setChats([]);
    if (!currentId) return;
    let active = true;
    void call(link, "GET /api/bots/:id/chats", { id: currentId }).then((rows) => {
      if (active) setChats(rows.filter((chat) => !chat.archivedAt));
    }).catch(() => {});
    return () => { active = false; };
  }, [link, currentId, sessionId]);

  return {
    restore(picks: ReadonlyMap<string, MentionPick>, recipients: readonly BotRecipient[], delegated: boolean) {
      setMenu(null);
      save(recipientSettings(selectedAddresses(picks), recipients, delegated));
    },
    picked, recalled,
    delegated: canDelegate && delegate,
    preview: !recalled && selected.length > 1 && <details className="bot-dispatch">
      <summary>{canDelegate && delegate ? "由当前 AI 根据整条消息协调" : "每位收件人都会收到完整消息"} · 查看收件人</summary>
      {selected.map(bot => <div key={bot.id}><BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={16}/> {bot.name}</div>)}
    </details>,
    recipients: recalled ? [] : picked.map(({ id }): BotRecipient => {
      const target = destinations[id] ?? "home";
      return { botId: id, destination: target === "home" || target === "new" ? target : { sessionId: target } };
    }),
    requestText: (text: string) => requestText(draft ?? text, picked),
    input: { botMentions: selected.map(({ id, name, avatar }) => ({ id, name, avatar })), onBotSettings: setMenu },
    menu: menu && current && <ContextMenu at={menu} label="Bot 发送设置" className="bot-send-menu" onClose={() => setMenu(null)}>
      {canDelegate && <label><input autoFocus type="checkbox" checked={delegate} onChange={(e) => {
        save({ selection, destinations: settings.destinations, delegated: e.target.checked });
      }} disabled={sending} />由当前 AI 转交</label>}
      <label><span>目标聊天</span>
        <select className="field" autoFocus={!canDelegate} value={destinations[current.id] ?? "home"} onChange={(e) => chooseDestination(current.id, e.target.value)} disabled={sending}>
          <option value="home">主聊天</option><option value="new">新建聊天</option>
          {chats.filter((chat) => chat.id !== current.homeSessionId).map((chat) => <option key={chat.id} value={chat.id}>{chat.title || "未命名聊天"}</option>)}
        </select>
      </label>
    </ContextMenu>,
  };
}

export async function sendBotRequests(link: HostLink, id: string, recipients: readonly BotRecipient[], text: string, sourceSessionId?: string, attachments?: string[]) {
  let first: BotRequest | undefined;
  const key = "amo.botReceipts:" + id;
  const saved = readStoredJson(key);
  const receipts = new Map<string, BotRequest>();
  if (Array.isArray(saved)) for (const row of saved) {
    const index = recipients.findIndex(r=>r.botId===row?.botId);
    if (index>=0 && row.id===id+"-"+index && ["queued","running","waiting","completed"].includes(row.status)) receipts.set(row.botId,row);
  }
  for (const [i, target] of recipients.entries()) {
    try {
      const request = receipts.get(target.botId) ?? await call(link, "POST /api/bots/:id/requests", { id: target.botId }, { id: `${id}-${i}`, ...(sourceSessionId ? { sourceSessionId } : {}), ...(attachments?.length ? { attachments } : {}), text, destination: target.destination });
      if (request.status === "failed" || request.status === "stopped" || (!sourceSessionId && !request.sessionId)) throw new Error(request.result || "Bot 请求未送达。");
      receipts.set(target.botId, request);
      // Persist identifiers only. The transcript and request body already belong to Host.
      writeStoredJson(key, [...receipts.values()].map(({ id, botId, sessionId, status }) => ({ id, botId, sessionId, status })));
      first ??= request;
    } catch (error) {
      throw new Error(`已收到 ${receipts.size}/${recipients.length} 份请求回执，未确认的收件人可重试。${error instanceof Error ? error.message : String(error)}`);
    }
  }
  writeStored(key, null);
  return first;
}
