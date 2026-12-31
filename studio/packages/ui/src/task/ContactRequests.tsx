import { useEffect, useMemo, useState } from "react";
import { showResponsibilityMembers } from "./responsibilityNavigation.js";
import { dismissToast } from "../lib/toast.js";
import { ArrowUpRight, CircleAlert, ClipboardCheck } from "lucide-react";
import type { ModelProfile, ResponsibilityInbox, Session } from "@amo-studio/protocol";
import type { TranscriptDeliveryCard } from "../chat/deliveryTimeline.js";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { ResponsibilityRequestCard } from "./ResponsibilityRequests.js";

type Props = { link: HostLink; botId?: string | null; session?: Session | null; profiles: readonly ModelProfile[];
  onOpen(taskId: string, sessionId?: string): void; disabled: boolean };
type Operation = { at: string; taskId: string; sessionId: string; error?: string };

// These are local transcript decorations, never messages to a bot or instructions for a model.
export function useContactCards({ link, botId, session, profiles, onOpen, disabled }: Props) {
  const id = disabled ? undefined : botId;
  const sessionId = session?.id;
  const scope = useMemo(() => id && sessionId ? { kind: "bot", id, sessionId } : undefined, [link, id, sessionId]);
  const [ops, setOps] = useState<{ target: typeof scope; items: Record<string, Operation> }>();
  const [data, , reload] = useLiveResource<{ target: typeof scope; inbox?: ResponsibilityInbox } | null>({
    initial: null, reset: true,
    load: !scope ? null : () => call(link, "GET /api/responsibility/bot/:id/inbox/:sessionId", { id: scope.id, sessionId: scope.sessionId })
      .then(inbox => ({ target: scope, inbox }), () => ({ target: scope })),
    reloadDelay: 140,
    reloadOn: e => e.type === "data.purged" || e.type === "bots.changed" || e.type === "task.upserted" ||
      e.type === "decision.upserted" || e.type === "session.upserted" || e.type === "bot-lead.changed" ||
      e.type === "workspace.removed" || e.type === "workspace.upserted" || e.type === "topic.upserted" ||
      (e.type === "item.appended" || e.type === "item.updated") && (e.item.type === "approval" || e.item.type === "question" || e.item.type === "notice" && !!e.item.leadOperation),
  }, [scope]);
  useEffect(() => {
    if (!scope || data?.target !== scope || !data.inbox?.work.length) return;
    const visible = data.inbox.work.flatMap(({ root, node }) => [root.id, node.id]);
    for (const id of visible) dismissToast("responsibility:" + id);
    return showResponsibilityMembers(visible);
  }, [data, scope]);
  const cards = useMemo<TranscriptDeliveryCard[]>(() => {
    if (!scope || !data || data.target !== scope) return [];
    if (!data.inbox) return [{ id: "rc-failed", at: session!.createdAt, content: <button type="button" className="link-btn" onClick={reload}>未能读取待办，重新读取</button> }];
    const { work, records, issues } = data.inbox;
    const pending: TranscriptDeliveryCard[] = work.map(({ root, node, action }) => {
      const raw = action.request.kind === "decision" ? action.request.decision : action.request.item;
      return { id: "rc:" + raw.id, at: raw.createdAt, requestFor: root.id, pending: true,
        content: <section className="rc-contact" data-testid="contact-request" data-own={root.id === node.id} key={action.revision}>
          {root.id !== node.id && <header><strong>{root.title}</strong></header>}
          <ResponsibilityRequestCard {...{ link, action, scope, node, reload, onOpen, profiles }} onClose={reload}
            onOperation={(key, state, error) => setOps(previous => {
              const items = { ...(previous?.target === scope ? previous.items : {}) };
              if (state === "finished") delete items[key];
              else items[key] = { taskId: node.id, at: raw.createdAt, sessionId: raw.sessionId, error };
              return { target: scope, items };
            })}/>
        </section> };
    });
    const processed = new Set(records.map(r => r.id));
    const live = new Set(work.map(w => w.action.request.kind === "decision" ? w.action.request.decision.id : w.action.request.item.id));
    for (const [key, op] of Object.entries(ops?.target === scope ? ops.items : {})) {
      if (live.has(key) || processed.has(key)) continue;
      pending.push({ id: "rc:" + key, at: op.at, content: <button type="button" className="rc-chat-receipt" onClick={() => onOpen(op.taskId, op.sessionId)}>
        {op.error || "操作已批准，正在核对执行结果"} · 查看原会话</button> });
    }
    for (const r of records) if (!live.has(r.id)) pending.push({ id: "rc:" + r.id, at: r.at, requestFor: r.rootId,
      content: <button type="button" className="rc-chat-receipt" data-testid="contact-receipt" onClick={() => onOpen(r.taskId, r.sessionId)}>
        <ClipboardCheck size={15}/><span className="rc-receipt-title">{r.title}</span><b>{r.label} · {r.status}{r.answer && " · " + r.answer}</b><small>{r.statusNow}</small><ArrowUpRight size={13}/>
      </button> });
    for (const { node } of issues) pending.push({ id: "rc-issue:" + node.id, at: node.updatedAt,
      content: <button type="button" className="rc-chat-receipt rc-issue" onClick={() => onOpen(node.id, node.sessionId)}>
        <CircleAlert size={15}/><b>{node.title}</b><span>{node.issue}</span>核对原会话<ArrowUpRight size={13}/>
      </button> });
    return pending;
  }, [data, scope, ops, reload, profiles, onOpen, session?.createdAt]);
  return cards;
}
