import { useEffect, useMemo, useRef, useState } from "react";
import type { BotGroup, BotGroupPost, ResponsibilityRoutes } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { sharedLive } from "../host/shared.js";
import { readStoredJson, writeStoredJson } from "../lib/stored.js";
import { useStoredIds } from "../lib/storedIds.js";
import { markSeen as markDeliveriesSeen, useSeenDeliveries } from "../task/deliverySeen.js";

type GroupActivity = BotGroup & { latestMessageAt?: string };
const useActivity = sharedLive<GroupActivity[]>(link => ({
  load: () => call(link, "GET /api/bot-groups", {}, undefined, { activity: "1" }),
  reloadDelay: 100,
  reloadOn: e => e.type === "bot-group-posts.changed" || e.type === "bot-groups.changed" || e.type === "data.purged",
}));

type Delivery = ResponsibilityRoutes["GET /api/responsibility/delivered"]["res"][number];
const useDelivered = sharedLive<Delivery[]>(link => ({
  load: () => call(link, "GET /api/responsibility/delivered"),
  reloadDelay: 200,
  reloadOn: e => e.type === "bots.changed" || e.type === "bot-groups.changed" || e.type === "data.purged" ||
    e.type === "workspace.upserted" || e.type === "workspace.removed" || e.type === "topic.upserted" || e.type === "task.upserted",
}));

/** Feed the existing chat dots. Historical work stays available in the inbox without relighting the whole directory. */
function startDeliveryNotices() {
  const key = "amo.delivery.noticesSince";
  const saved = readStoredJson(key);
  if (typeof saved === "string") return saved;
  const since = new Date().toISOString();
  writeStoredJson(key, since);
  return since;
}

export function unreadDeliveries(rows: readonly Delivery[], seen: ReadonlySet<string>, since: string) {
  return rows.filter(row => row.createdAt > since && !seen.has(row.resultId)).sort((a,b) => b.createdAt.localeCompare(a.createdAt));
}

const SEEN = "amo.botGroups.seen";
const CHANGED = "amo:group-seen";
type Seen = { since: string; groups: Record<string, string> };

function readSeen(): Seen {
  const data = readStoredJson(SEEN) as Partial<Seen> | undefined;
  if (typeof data?.since === "string" && data.groups && typeof data.groups === "object") return data as Seen;
  // 首次启用不把全部历史讨论当成新消息。
  const initial = { since: new Date().toISOString(), groups: {} };
  writeStoredJson(SEEN, initial);
  return initial;
}

function markSeen(id: string, at: string) {
  const seen = readSeen();
  if (at <= (seen.groups[id] ?? seen.since)) return;
  seen.groups[id] = at;
  writeStoredJson(SEEN, seen);
  window.dispatchEvent(new Event(CHANGED));
}

function latestMessage(posts: readonly BotGroupPost[]) {
  let at = "";
  for (const post of posts) {
    if (post.author && post.createdAt > at) at = post.createdAt;
    for (const r of post.replies) {
      if (r.status === "completed" && r.result?.trim() && r.settledAt && r.settledAt > at) at = r.settledAt;
    }
  }
  return at;
}

// Opening a conversation acknowledges its first page. If left open while away, only acknowledge
// later messages on the next interaction, never on an automatic refresh.
export function useReadGroup(id: string, posts: readonly BotGroupPost[] | null) {
  const opened = useRef(false);
  const at = posts && latestMessage(posts);
  useEffect(() => {
    if (at === null) return;
    if (!opened.current) {
      opened.current = true;
      if (at) markSeen(id, at);
      return;
    }
    if (!at) return;
    const mark = () => {
      if (document.visibilityState === "visible" && document.hasFocus()) markSeen(id, at);
    };
    const events = ["focus", "pointerdown", "keydown", "wheel"];
    for (const event of events) window.addEventListener(event, mark);
    return () => { for (const event of events) window.removeEventListener(event, mark); };
  }, [id, at]);
}

export function useGroupInbox(link: HostLink) {
  const groups = useActivity(link) ?? [];
  const [since] = useState(startDeliveryNotices);
  const delivered = useDelivered(link);
  const read = useSeenDeliveries();
  const deliveries = useMemo(() => unreadDeliveries(delivered ?? [], read, since), [delivered, read, since]);
  const botDeliveries = deliveries.filter(r => r.kind === "bot");
  // A deliberate "mark read" applies to exactly these versions. Navigation alone never does.
  function markDeliveries(kind: Delivery["kind"], id: string) {
    markDeliveriesSeen(...deliveries.filter(r => r.kind === kind && r.id === id).map(r => r.resultId));
  }
  const manual = useStoredIds("amo.bots.unread");
  const [seen, setSeen] = useState(readSeen);
  useEffect(() => {
    const refresh = () => setSeen(readSeen());
    const storage = (e: StorageEvent) => { if (e.key === SEEN || e.key === null) refresh(); };
    window.addEventListener("storage", storage);
    window.addEventListener(CHANGED, refresh);
    return () => {
      window.removeEventListener("storage", storage);
      window.removeEventListener(CHANGED, refresh);
    };
  }, []);
  const unread = groups.flatMap(g => {
    const deliveryAt = deliveries.find(r => r.kind === "group" && r.id === g.id)?.createdAt;
    const messageAt = g.latestMessageAt ?? "";
    if (!deliveryAt && !manual.has("group:" + g.id) && messageAt <= (seen.groups[g.id] ?? seen.since)) return [];
    const unreadChat = manual.has("group:" + g.id) || messageAt > (seen.groups[g.id] ?? seen.since);
    return [{...g, unreadChat, deliveryAt, activityAt: deliveryAt && deliveryAt > messageAt ? deliveryAt : messageAt}];
  }).sort((a, b) => b.activityAt.localeCompare(a.activityAt));
  function clear(group: GroupActivity) {
    if (group.latestMessageAt) markSeen(group.id, group.latestMessageAt);
    if (manual.has("group:" + group.id)) manual.toggle("group:" + group.id);
  }
  return { groups, unread, manual, clear, botDeliveries, deliveries, markDeliveries };
}

// Reuse the shell's show-only command. The workbench owns navigation, including closing any open dialog.
const channel = (url: string) => new BroadcastChannel("amo.focus.group:" + url);
export function openGroupFromFocus(url: string, id: string) {
  const out = channel(url);
  out.postMessage(id);
  out.close();
  void window.amo?.openInWorkbench?.({ show: true });
}

export function listenForGroupJump(url: string, open: (id: string) => void) {
  const incoming = channel(url);
  incoming.onmessage = ({ data }) => { if (typeof data === "string" && data) open(data); };
  return () => incoming.close();
}
