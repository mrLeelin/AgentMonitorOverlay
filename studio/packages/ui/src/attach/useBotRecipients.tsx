import { useEffect, useState } from "react";
import { botMentionNames } from "@amo-studio/protocol";
import { BotAvatar } from "../bots/BotAvatar.js";
import type { BotRecipient, BotRequest, Session, StudioBot } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { ContextMenu } from "../lib/ContextMenu.js";
import { readStoredJson, writeStored, writeStoredJson } from "../lib/stored.js";
import { mentionSpans } from "./mentions.js";
import { botDispatch } from "./botDispatch.js";

/** A discussion has no assignment preview, even when several recipients were picked. */
export const discussionOnly = (text: string) => /(?:只|仅|仅作|只做|先)(?:讨论|咨询|交流|聊聊|提供建议)|(?:不用|不要|禁止|无需|不)(?:新建|建立|创建|开)(?:任何)?(?:任务|卡片|卡|工单)/u.test(text);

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
export function useBotRecipients(link: HostLink, available: readonly StudioBot[], picked: readonly { id: string; name: string }[], sending: boolean, {
  sessionId, canDelegate = false, destinationsKey, draft,
}: { sessionId?: string | null; canDelegate?: boolean; destinationsKey?: string; draft?: string }) {
  destinationsKey ??= sessionId ? "amo.botDestinations:" + sessionId : undefined;
  const dispatch = draft && picked.length > 1 ? botDispatch(draft, picked) : undefined;
  const [destinations, setDestinations] = useState<Record<string, string>>(() => {
    const saved = destinationsKey && readStoredJson(destinationsKey);
    return saved && typeof saved === "object" ? Object.fromEntries(Object.entries(saved).filter(([, value]) => typeof value === "string")) : {};
  });
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [delegate, setDelegate] = useState(true);
  const [chats, setChats] = useState<Session[]>([]);
  const selected = available.filter((bot) => picked.some((pick) => pick.id === bot.id && pick.name === bot.name));
  const current = selected.find((bot) => bot.id === menu?.id);
  const currentId = current?.id;
  const empty = !picked.length;
  const hasMention = draft?.includes("@");
  function chooseDestination(botId: string, destination: string) {
    const next = { ...destinations, [botId]: destination };
    setDestinations(next);
    if (destinationsKey) writeStoredJson(destinationsKey, next);
  }
  useEffect(() => {
    setMenu(null);
    const saved = destinationsKey && readStoredJson(destinationsKey);
    setDestinations(saved && typeof saved === "object" ? Object.fromEntries(Object.entries(saved).filter(([, v]) => typeof v === "string")) : {});
    setDelegate(!destinationsKey || readStoredJson(destinationsKey + ":delegate") !== false);
  }, [sessionId, destinationsKey]);
  useEffect(() => {
    if (!empty || hasMention) return;
    setMenu(null);
    setDestinations({});
    if (destinationsKey) {
      writeStored(destinationsKey, null);
      writeStored(destinationsKey + ":delegate", null);
    }
    setDelegate(true);
  }, [empty, destinationsKey, hasMention]);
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
    restore(recipients: readonly BotRecipient[], delegated: boolean) {
      setMenu(null);
      setDestinations(Object.fromEntries(recipients.map(({ botId, destination }) =>
        [botId, typeof destination === "string" ? destination : destination.sessionId])));
      setDelegate(delegated);
    },
    delegated: canDelegate && delegate && !dispatch,
    dispatch,
    preview: dispatch?.error ? <div className="form-error" role="alert">{dispatch.error}</div> : dispatch?.messages &&
      <details className="bot-dispatch"><summary>按标签直接分发给 {picked.length} 个机器人 · 查看内容</summary>
        {picked.map(bot => <div key={bot.id}><BotAvatar botId={bot.id} name={bot.name} avatar={available.find(b => b.id === bot.id)?.avatar} size={16}/><strong>{bot.name}　</strong>{dispatch.messages.get(bot.id)}</div>)}
      </details>,
    recipients: picked.map(({ id }): BotRecipient => {
      const target = destinations[id] ?? "home";
      return { botId: id, destination: target === "home" || target === "new" ? target : { sessionId: target } };
    }),
    requestText: (text: string) => mentionSpans(text, picked.map((bot) => bot.name)).filter((part) => !part.mention).map((part) => part.text).join("").trim(),
    input: { botMentions: selected.map(({ id, name, avatar }) => ({ id, name, avatar })), onBotSettings: setMenu },
    menu: menu && current && <ContextMenu at={menu} label="Bot 发送设置" className="bot-send-menu" onClose={() => setMenu(null)}>
      {canDelegate && !dispatch && <label><input autoFocus type="checkbox" checked={delegate} onChange={(e) => {
        setDelegate(e.target.checked);
        if (destinationsKey) writeStoredJson(destinationsKey + ":delegate", e.target.checked);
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

export async function sendBotRequests(link: HostLink, id: string, recipients: readonly BotRecipient[], text: string, sourceSessionId?: string, messages?: ReadonlyMap<string, string>) {
  let first: BotRequest | undefined;
  const key = "amo.botReceipts:" + id;
  const saved = readStoredJson(key);
  const receipts = new Map<string, BotRequest>();
  if (Array.isArray(saved)) for (const row of saved) {
    const index = recipients.findIndex(r=>r.botId===row?.botId);
    if (index>=0 && row.id===id+"-"+index && ["queued","running","waiting","completed"].includes(row.status)) receipts.set(row.botId,row);
  }
  if (messages && recipients.some(target => !messages.get(target.botId))) throw new Error("请检查每个机器人的消息。");
  for (const [i, target] of recipients.entries()) {
    try {
      const request = receipts.get(target.botId) ?? await call(link, "POST /api/bots/:id/requests", { id: target.botId }, { id: `${id}-${i}`, ...(sourceSessionId ? { sourceSessionId } : {}), text: messages ? messages.get(target.botId)! : text, destination: target.destination });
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
