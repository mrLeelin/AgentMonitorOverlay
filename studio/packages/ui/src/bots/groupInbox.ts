import { useEffect, useRef, useState } from "react";
import type { BotGroup, BotGroupPost } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { sharedLive } from "../host/shared.js";
import { readStoredJson, writeStoredJson } from "../lib/stored.js";
import { useStoredIds } from "../lib/storedIds.js";

type GroupActivity = BotGroup & { latestMessageAt?: string };
const useActivity = sharedLive<GroupActivity[]>(link => ({
  load: () => call(link, "GET /api/bot-groups", {}, undefined, { activity: "1" }),
  reloadDelay: 100,
  reloadOn: e => e.type === "bot-group-posts.changed" || e.type === "bot-groups.changed" || e.type === "data.purged",
}));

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
  const unread = groups.filter(g => manual.has("group:" + g.id) || (g.latestMessageAt ?? "") > (seen.groups[g.id] ?? seen.since))
    .sort((a, b) => (b.latestMessageAt ?? "").localeCompare(a.latestMessageAt ?? ""));
  function clear(group: GroupActivity) {
    if (group.latestMessageAt) markSeen(group.id, group.latestMessageAt);
    if (manual.has("group:" + group.id)) manual.toggle("group:" + group.id);
  }
  return { groups, unread, manual, clear };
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
