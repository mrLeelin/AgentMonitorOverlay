import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { BotRequest, SessionItem, StudioBot } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { BotAvatar, TranscriptBots } from "./BotAvatar.js";
import { IconChevronRight, IconOpenWindow, IconReply } from "../chat/icons.js";
import { Markdown } from "../lib/markdown.js";
import { RequestLeadActions } from "./LeadConversation.js";
import type { LeadDirectory } from "./LeadAppointment.js";
import { onHostEvent, onHostReconnect } from "../host/events.js";

export function useBotRequests(link: HostLink, sessionId: string | null, lastReplyId?: string) {
  const [stored, setStored] = useState<{ source: string; rows: BotRequest[] }>();
  const [revision, refresh] = useState(0);
  const rows = stored?.source === sessionId ? stored?.rows ?? [] : [];
  const pending = rows.some((row) => ["queued", "running", "waiting"].includes(row.status));
  useEffect(() => {
    if (!sessionId) return;
    let current = true;
    const load = () => { void call(link, "GET /api/bot-requests", {}, undefined, { sourceSessionId: sessionId }).then((rows) => { if (current) setStored({ source: sessionId, rows }); }).catch(() => {}); };
    load();
    const interval = pending ? setInterval(load, 1500) : undefined;
    const offEvent = onHostEvent((event) => { if (event.type === "bot-lead.changed" || event.type === "bots.changed") load(); });
    const offReconnect = onHostReconnect(load);
    return () => { current = false; clearInterval(interval); offEvent(); offReconnect(); };
  }, [link.url, link.token, sessionId, pending, revision, lastReplyId]);
  return { rows, refresh: () => refresh((n) => n + 1) };
}

export const BOT_REQUEST_STATUS: Record<BotRequest["status"], string> = { queued: "排队中", running: "处理中", waiting: "等待你的回复", completed: "已完成", stopped: "已停止", failed: "失败" };

type FollowUp = (row: BotRequest, text: string, id: string) => Promise<void>;

export const BotConversation = createContext<{ rows: readonly BotRequest[]; onFollowUp?: FollowUp; leadDirectory?: LeadDirectory; onChanged?(): void; messageAction?(item: Extract<SessionItem, { type: "user" }>): React.ReactNode;
  onReply?(row: BotRequest): void;
  collaborations?: ReadonlyMap<string, React.ReactNode>;
  /** Under the reply of one turn: a Bot chat's 开专题提案 cards (announced when the turn exists). */
  turnAction?(turnId: string | undefined, latest: boolean): React.ReactNode }>({ rows: [] });

/** Agent-dispatched replies already have an inbox item. Direct sends only have a request record. */
export function withBotReplies(items: readonly SessionItem[], rows: readonly BotRequest[]): readonly SessionItem[] {
  const ids = new Set(items.map((item) => item.id));
  const notices: SessionItem[] = [];
  for (const row of rows) {
    const id = `bot-reply:${row.id}`;
    if (!row.sourceSessionId || ids.has(id) || row.reported) continue;
    notices.push({ type: "notice", id, sessionId: row.sourceSessionId, seq: 0, createdAt: row.settledAt ?? row.createdAt, level: "info", message: row.text });
  }
  if (!notices.length) return items;
  notices.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const merged: SessionItem[] = [];
  let i = 0;
  for (const item of items) {
    while (i < notices.length && notices[i]!.createdAt < item.createdAt) merged.push(notices[i++]!);
    merged.push(item);
  }
  return merged.concat(notices.slice(i));
}

export function BotReply({ item }: { item: SessionItem }) {
  const { rows, onFollowUp, leadDirectory, onChanged, onReply } = useContext(BotConversation);
  const bots = useContext(TranscriptBots);
  const [followUpOpen, setFollowUpOpen] = useState(false);
  const letter = item.type === "user" && item.botLetter?.kind === "reply" ? item.botLetter : undefined;
  const row = rows.find((r) => item.id === `bot-reply:${r.id}` || r.id === letter?.peerRequestId);
  // Older letters outlive the request list's 100-row window. Their first line includes the original subject.
  let subject = row?.text;
  if (!subject && letter && item.type === "user" && item.text.startsWith("【Bot 回信】")) {
    try {
      const payload = JSON.parse(item.text.split("\n", 1)[0]!.slice("【Bot 回信】".length));
      if (typeof payload.question === "string") subject = payload.question;
    } catch { /* The saved letter alone still supplies its sender and answer. */ }
  }
  const name = row?.botName ?? letter?.heading.replace(/ · [^·]+$/, "") ?? "Bot";
  const bot = row && bots.find(b => b.id === row.botId);
  const result = row?.result ?? letter?.text;
  const status = letter?.peerStage === "accepted" ? "已接单" : letter?.peerStage === "progress" ? "进度回报"
    : letter?.peerStage === "completed" ? "已回报结果" : row ? BOT_REQUEST_STATUS[row.status] : "回信";
  const tone = row?.status ?? (letter?.peerStage === "accepted" || letter?.peerStage === "progress" ? "running" : "completed");
  const canFollowUp = !!(row?.sessionId && row.status === "completed" && bot?.enabled && (onFollowUp || onReply));
  const canOpenSession = !!(row?.taskId && row.sessionId);
  const hasFooter = canFollowUp || canOpenSession || !!(row && leadDirectory);
  return <details className="bot-inline-reply" data-testid="bot-request" data-status={tone}>
    <summary>
      {onReply && canOpenSession && <button type="button" className="br-jump" aria-label={"打开原会话 " + name} onClick={e => {
        e.preventDefault(); e.stopPropagation(); leadDirectory?.onTask(row!.taskId!, row!.sessionId!);
      }}/>}
      <BotAvatar botId={row?.botId ?? bot?.id} name={name} avatar={bot?.avatar} size={20} />
      <strong className="bot-reply-name">{name}</strong>
      <span className="bot-reply-badge">{status}</span>
      {row?.peer && <span className="bot-reply-peer">{row.peer.kind === "handoff" ? "交接" : "提问"}</span>}
      {subject && <span className="bot-reply-subject">{subject}</span>}
      {onReply && canFollowUp && <button type="button" className="br-inline-reply" aria-label={"回复 " + name} onClick={e => {
        e.preventDefault(); e.stopPropagation(); onReply(row!);
      }}><IconReply/>回复</button>}
      <span className="bot-reply-chevron" title="展开或收起详情" aria-hidden="true"><IconChevronRight /></span>
    </summary>
    <div className="bot-reply-body">
      {row && <div className="bot-reply-context"><span className="bot-reply-context-label">原请求</span><span className="bot-reply-context-text">{row.text}</span></div>}
      {result && <div className="bot-reply-content"><Markdown source={result} /></div>}
      {!onReply && canFollowUp && followUpOpen && onFollowUp && <BotFollowUp row={row!} send={onFollowUp} onClose={() => setFollowUpOpen(false)} />}
      {hasFooter && !onReply && <div className="bot-reply-footer">
        {canFollowUp && !followUpOpen && <button type="button" className="btn-ghost small bot-reply-btn-primary" onClick={() => setFollowUpOpen(true)}><IconReply />追问 {row.botName}</button>}
        {row && leadDirectory && <RequestLeadActions directory={leadDirectory} row={row} onChanged={onChanged} />}
        {canOpenSession && <button type="button" className="btn-ghost small bot-reply-btn-open" onClick={() => void window.amo?.openInWorkbench?.({ taskId: row.taskId!, sessionId: row.sessionId! })}>打开 Bot 会话<IconOpenWindow /></button>}
      </div>}
    </div>
  </details>;
}

function BotFollowUp({ row, send, onClose }: { row: BotRequest; send: FollowUp; onClose(): void }) {
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const attempt = useRef<{ text: string; id: string } | null>(null);
  async function submit() {
    const message = text.trim();
    if (!message || pending) return;
    if (attempt.current?.text !== message) attempt.current = { text: message, id: crypto.randomUUID() };
    setPending(true);
    setError("");
    try {
      await send(row, message, attempt.current.id);
      setText(""); onClose(); attempt.current = null;
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setPending(false); }
  }
  return <form className="bot-followup" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
    <textarea autoFocus className="field" aria-label={`追问 ${row.botName}`} placeholder={`继续追问 ${row.botName}…`} maxLength={20000} rows={2} value={text} disabled={pending}
      onChange={(e) => setText(e.target.value)}
      onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void submit(); } }} />
    <div className="bot-followup-actions">
      <button type="submit" className="btn-primary small" disabled={pending || !text.trim()}>发送追问</button>
      <button type="button" className="btn-ghost small" disabled={pending} onClick={onClose}>收起</button>
    </div>
    {error && <div className="form-error" role="alert">{error}</div>}
  </form>;
}

export function BotRequestList({ rows, bots, onOpen, leadDirectory, onChanged, timeline }: { timeline?: boolean; rows: readonly BotRequest[]; bots: readonly StudioBot[]; onOpen?: (taskId: string, sessionId: string) => void; leadDirectory?: LeadDirectory; onChanged?(): void }) {
  if (!rows.length) return null;
  const avatars = new Map(bots.map((bot) => [bot.id, bot.avatar]));
  return <section className="bot-requests" aria-label="Bot 请求">
    {[...rows].reverse().map((row) => {
      const firstLine = row.text.split(/\r\n?|\n/, 1)[0] ?? "";
      return <article key={row.id} className="bot-request" data-testid="bot-request" data-status={row.status}>
        <div className="bot-request-heading"><strong className="bot-identity"><BotAvatar botId={row.botId} name={row.botName} avatar={avatars.get(row.botId)} />@{row.botName}</strong><span className="bot-request-status" role="status">{BOT_REQUEST_STATUS[row.status]}</span></div>
        {timeline && <small className="settings-hint">{row.sourceSessionId ? "关联任务请求" : "直接请求"}　{new Date(row.createdAt).toLocaleString("zh-CN", { hour12: false })}
          {row.settledAt && "　·　用时 " + (Math.max(0, Date.parse(row.settledAt) - Date.parse(row.createdAt)) / 1000).toFixed(1) + " 秒"}</small>}
        {firstLine !== row.text || firstLine.length > 120
          ? <details className="bot-request-details"><summary>{firstLine.length > 120 ? `${firstLine.slice(0, 119)}…` : firstLine}</summary><div className="bot-request-result">{row.text}</div></details>
          : <div className="bot-request-text">{row.text}</div>}
        {row.result && <details className="bot-request-details"><summary>{row.status === "failed" ? "失败原因" : "查看结论"}</summary><div className="bot-request-result">{row.result}</div></details>}
        {(row.taskId && row.sessionId || leadDirectory) && <div className="bot-request-actions">
          {row.taskId && row.sessionId && <button type="button" className="btn-ghost small bot-request-open" onClick={() => {
            if (onOpen) onOpen(row.taskId!, row.sessionId!);
            else void window.amo?.openInWorkbench?.({ taskId: row.taskId!, sessionId: row.sessionId! });
          }}>打开 Bot 会话 ↗</button>}
          {leadDirectory && <RequestLeadActions directory={leadDirectory} row={row} onChanged={onChanged} />}
        </div>}
      </article>;
    })}
  </section>;
}
