import type { Id, ResponsibilityEntry, StudioBot, StateSnapshot } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import type { View } from "../shell/views.js";

const event = "amo:open-responsibility";
const visible = new Set<ReadonlySet<Id>>();
const deliveryViews = new Set<ReadonlySet<Id>>();

export function showDeliveryReviews(ids: ReadonlySet<Id>) {
  deliveryViews.add(ids);
  return () => { deliveryViews.delete(ids); };
}
export const viewingDelivery = (id: Id) => Array.from(deliveryViews).some(view => view.has(id));

export function showResponsibilityMembers(ids: string[]) {
  const members = new Set(ids);
  visible.add(members);
  return () => { visible.delete(members); };
}

export const viewingResponsibility = (taskId: string) => Array.from(visible).some(members => members.has(taskId));
let pending: { kind: string; id: Id; sessionId?: Id; root: Id; requestId?: Id; at: number } | undefined;

/** Re-read the contact at click time. A long-lived notification may predate a transfer or a group deletion. */
export async function openResponsibility(link: HostLink, taskId: Id, state: Pick<StateSnapshot, "sessions">, bots: readonly StudioBot[], setView: (view: View) => void, requestId?: Id) {
  const { chains } = await call(link, "GET /api/responsibility/:kind/:id", { kind: "task", id: taskId });
  // An ordinary task can also be the contact for separate collaboration roots. Inbox priority must not retarget a click.
  const chain = chains.find(c => c.nodes.some(n => n.id === taskId)) ?? chains[0];
  if (!chain) return setView({ kind: "task", taskId, nav: Date.now() });
  const { contact, rootId } = chain;
  const show = (entry: Pick<ResponsibilityEntry, "kind" | "id">, view: View) => {
    // An already mounted chat can handle this click only when it is the intended conversation.
    // Group and order entries each have their own id, including when several orders share one bot.
    const sessionId = view.kind === "task" && (entry.kind === "bot" || entry.kind === "task") ? view.sessionId : undefined;
    pending = { kind: entry.kind, id: entry.id, sessionId, root: rootId, requestId, at: Date.now() };
    window.dispatchEvent(new Event(event));
    if (pending) setView(view);
  };
  if (contact.kind === "group") return show(contact, { kind: "bots", groupId: contact.id });
  if (contact.kind === "task") return show(contact, { kind: "task", taskId: contact.id, sessionId: contact.sessionId ?? (contact.id === rootId ? chain.nodes[0]?.sessionId : undefined), nav: Date.now() });
  if (contact.kind === "bot" || contact.kind === "order") {
    const session = state.sessions.find(s => s.id === contact.sessionId && !s.archivedAt);
    const bot = bots.find(b => contact.kind === "bot" ? b.id === contact.id : session?.taskId && b.taskId === session.taskId);
    if (bot?.taskId && session?.taskId === bot.taskId)
      return show(contact, { kind: "task", taskId: bot.taskId, sessionId: session.id, botWorkspace: bot.id, back: { kind: "bots", botId: bot.id }, nav: Date.now() });
    if (contact.kind === "bot" && bot) return show(contact, { kind: "bots", botId: bot.id, chat: "empty-home", nav: Date.now() });
  }
  show({ kind: "task", id: rootId }, { kind: "task", taskId: rootId, sessionId: chain.nodes[0]?.sessionId, nav: Date.now() });
}

export function watchResponsibility(kind: string, id: string, show: (root: Id, requestId?: Id) => void, sessionId?: Id) {
  const receive = () => {
    if (!pending || pending.kind !== kind || pending.id !== id || pending.sessionId && pending.sessionId !== sessionId || Date.now() - pending.at > 15000) return;
    const { root, requestId } = pending;
    pending = undefined;
    if (requestId) show(root, requestId);
    else show(root);
  };
  receive();
  window.addEventListener(event, receive);
  return () => window.removeEventListener(event, receive);
}
