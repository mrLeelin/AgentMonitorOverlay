import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, ChevronDown, FileText, Quote, Reply, X } from "lucide-react";
import { acceptsBotMessages, type BotRequest, type BotReplyInput, type BotReplyReceipt, type ResponsibilityChain, type StudioBot } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { Markdown } from "../lib/markdown.js";
import { BotAvatar } from "./BotAvatar.js";
import "./BotReplyComposer.css";

type Choice = { title: string; hint: string; project?: string; bot?: StudioBot; target: BotReplyInput["target"] };
type Draft = { source: BotRequest; recipient: Choice; quote: boolean };
function original(source: BotRequest, bots: readonly StudioBot[]): Choice {
  return { title: source.botName, hint: "原会话", target: { kind: "original" }, bot: bots.find(b => b.id === source.botId) };
}

export function useBotReplyDraft(link: HostLink, sessionId: string | null, self: StudioBot | undefined, bots: readonly StudioBot[]) {
  const [draft, setDraft] = useState<Draft>();
  const [sent, setSent] = useState<{ origin: string; receipt: BotReplyReceipt; recipient: Choice }>();
  const current = draft?.source.sourceSessionId === sessionId && self ? draft : undefined;
  const pending = useRef(false);
  const attempt = useRef<{ key: string; id: string } | undefined>(undefined);
  const [sending, setSending] = useState(false);
  useEffect(() => { setDraft(undefined); setSent(undefined); }, [sessionId, self?.id]);
  return {
    current, sending,
    start: (source: BotRequest) => {
      if (!self || source.sourceSessionId !== sessionId || !source.sessionId) return;
      setDraft({ source, quote: true, recipient: original(source, bots) });
      setSent(undefined);
    },
    field: current && self && sessionId && <ReplyTarget key={current.source.id} draft={current} setDraft={setDraft} link={link} self={self} bots={bots} sessionId={sessionId} busy={sending}/>,
    receipt: sent?.origin === sessionId && sent ? sent : undefined,
    clearReceipt: () => setSent(undefined),
    async send(text: string, attachments: string[]) {
      if (!current || !self || !sessionId || pending.current) return false;
      const data = { sessionId, requestId: current.source.id, quote: current.quote, target: current.recipient.target, text, attachments };
      const key = JSON.stringify(data);
      if (key !== attempt.current?.key) attempt.current = { key, id: crypto.randomUUID() };
      pending.current = true;
      setSending(true);
      try {
        const receipt = await call(link, "POST /api/bots/:id/reply", { id: self.id }, { ...data, operationId: attempt.current!.id });
        setSent({ origin: sessionId, receipt, recipient: current.recipient });
        setDraft(d => d === current ? undefined : d);
        attempt.current = undefined;
        return true;
      } finally { pending.current = false; setSending(false); }
    },
  };
}

function Recipient({ choice }: { choice: Choice }) {
  return <>{choice.target.kind === "task" ? <FileText size={14}/> :
    <BotAvatar botId={choice.bot?.id} name={choice.title} avatar={choice.bot?.avatar} size={18}/>}
    <b title={choice.title}>{choice.title}</b><small>{choice.hint}</small></>;
}

export function ReplyReceipt({ sent, open, close }: { sent: NonNullable<ReturnType<typeof useBotReplyDraft>["receipt"]>; open(taskId: string, sessionId?: string): void; close(): void }) {
  const { receipt, recipient } = sent;
  return <div className="br-receipt" role="status">
    {receipt.queued ? "已排队" : recipient.target.kind === "task" ? "已追加" : "已发送"}
    <button type="button" className="link-btn" disabled={!receipt.taskId} onClick={() => receipt.taskId && open(receipt.taskId, receipt.sessionId)}>
      <Recipient choice={recipient.project ? { ...recipient, hint: recipient.project } : recipient}/><ArrowUpRight size={13}/>
    </button>
    <button type="button" className="round-btn" aria-label="关闭发送回执" onClick={close}><X size={13}/></button>
  </div>;
}

function ReplyTarget({ draft, setDraft, self, bots, link, busy, sessionId }: { draft: Draft; setDraft(value?: Draft): void; self: StudioBot; bots: readonly StudioBot[]; link: HostLink; busy: boolean; sessionId: string }) {
  const [open, setOpen] = useState(false);
  const [query, search] = useState("");
  const [preview, showPreview] = useState(false);
  const [chains, setChains] = useState<ResponsibilityChain[]>([]);
  const [error, setError] = useState(false);
  const { source, recipient, quote } = draft;
  useEffect(() => {
    if (!open) return;
    let active = true;
    setError(false); setChains([]);
    void call(link, "GET /api/responsibility/:kind/:id", { kind: "bot", id: self.id }).then(view => {
      if (active) setChains(view.chains.filter(c => c.contact.kind === "bot" && c.contact.sessionId === sessionId && !!c.followUp && !c.followUp.reopen));
    }, () => { if (active) setError(true); });
    return () => { active = false; };
  }, [open, self.id, sessionId, link]);
  const choices: Choice[] = [original(source, bots), ...chains.map(c => ({ title: c.nodes[0]!.title, project: c.nodes[0]!.project, hint: c.nodes[0]!.project + " · 补充到任务",
    target: { kind: "task" as const, taskId: c.rootId, revision: c.followUp!.revision } })),
    ...bots.filter(b => b.id !== self.id && acceptsBotMessages(b)).map(bot => ({ title: bot.name, hint: "主聊天", bot, target: { kind: "bot" as const, botId: bot.id } }))];
  const shown = choices.filter(row => (row.title + " " + row.hint).toLowerCase().includes(query.trim().toLowerCase()));
  return <div className="br-field" data-testid="reply-draft" onKeyDown={e => {
    if (e.key === "Escape") { e.stopPropagation(); if (open) setOpen(false); else if (preview) showPreview(false); else if (!busy) setDraft(); }
  }}>
    <button type="button" className="br-recipient" aria-label={"收件人 " + recipient.title} aria-expanded={open} disabled={busy} onClick={() => { setOpen(!open); search(""); showPreview(false); }}>
      <Reply size={14}/><Recipient choice={recipient}/><ChevronDown size={14}/>
    </button>
    <button type="button" className="br-quote" disabled={busy} aria-expanded={preview} onClick={() => { setOpen(false); showPreview(!preview); }}>
      <Quote size={13}/>{quote ? "查看引用" : "未附引用"}
    </button>
    <button type="button" aria-label="取消回复" className="round-btn" onClick={() => setDraft()} disabled={busy}><X size={14}/></button>
    {open && <div className="br-options" role="group" aria-label="选择收件人">
      <input className="field" autoFocus type="search" placeholder="搜索原会话、任务或机器人" aria-label="搜索收件人" value={query} onChange={e => search(e.target.value)}/>
      {shown.map(row => <button type="button" key={JSON.stringify(row.target)} disabled={busy} onClick={() => { setDraft({ ...draft, recipient: row }); setOpen(false); }}>
        <Recipient choice={row}/>
        {shown.some(other => other !== row && other.title === row.title && other.hint === row.hint) && <small>{(row.target.kind === "task" ? row.target.taskId : row.bot?.id)?.slice(-6)}</small>}
      </button>)}
      {!shown.length && <small>没有匹配的收件人</small>}
      {error && <small role="alert">未能读取最近任务，请重新打开列表。</small>}
    </div>}
    {preview && <div className="br-options"><div className="br-source"><BotAvatar botId={source.botId} name={source.botName} avatar={bots.find(b => b.id === source.botId)?.avatar} size={18}/>{source.botName} · 原回复</div>
      <div className="br-question"><strong>原问题</strong> {source.text}</div>
      <Markdown source={source.result ?? ""}/><button type="button" className="link-btn" disabled={busy} onClick={() => { setDraft({ ...draft, quote: !quote }); showPreview(false); }}>{quote ? "取消引用" : "附上引用"}</button>
    </div>}
  </div>;
}
