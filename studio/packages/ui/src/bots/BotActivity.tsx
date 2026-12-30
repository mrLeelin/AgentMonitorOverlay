import { createContext, useContext, useEffect, useMemo, useRef, type ReactNode } from "react";
import { readNotifyPrefs } from "../lib/sessionNotify.js";
import { dismissToast, showToast } from "../lib/toast.js";
import { workAlerts } from "./workDisplay.js";
import { viewingDelivery, viewingResponsibility } from "../task/responsibilityNavigation.js";
import type { BotSidebarData, DecisionRequest, PlaneBotAttention, Session, Task } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import type { useLeadWorkStatus } from "../focus/leadAttention.js";
import { replyNeedsPerson } from "../focus/managedAttention.js";
import { unseenSessions, useSessionSeen, withGrants } from "../lib/sessionSeen.js";
import { useActiveSkin } from "../lib/skin.js";
import { needsPerson } from "../lib/status.js";
import { unreadBotHomes, useBots } from "./roster.js";
import { BOT_NAV_STATUS_LABELS, botNavStatusDetails, botNavTickets } from "./botNavStatus.js";

const EMPTY_SIDEBAR: BotSidebarData = { previews: {}, workers: [] };
export const statusLabels = BOT_NAV_STATUS_LABELS;

type Inputs = {
  enabled: boolean;
  link: HostLink; live: boolean; tasks: readonly Task[]; sessions: readonly Session[];
  decisions: readonly DecisionRequest[]; leadWork: ReturnType<typeof useLeadWorkStatus>; planeJobs: readonly PlaneBotAttention[];
};

// The sidebar and the team overview must count the same sessions, workers and tickets, even when the sidebar is folded.
function useActivityData({ enabled, link, live, tasks, sessions, decisions, leadWork, planeJobs }: Inputs) {
  const bots = useBots(link, enabled);
  const seen = useSessionSeen();
  const { maxSegments } = useActiveSkin().botStatus;
  const [detail] = useLiveResource<BotSidebarData>({
    initial: EMPTY_SIDEBAR, reset: true,
    load: enabled && live ? () => call(link, "GET /api/bots/sidebar") : null,
    reloadOn: (event): boolean => event.type === "bots.changed" || event.type === "data.purged" || event.type === "workspace.upserted" ||
      event.type === "workspace.removed" || event.type === "topic.upserted" ||
      (event.type === "task.upserted" && !event.task.botId) ||
      event.type === "bot-lead.changed" || event.type === "checklist.upserted" || event.type === "task.note.added" ||
      event.type === "decision.upserted" ||
      ((event.type === "item.appended" || event.type === "item.updated") &&
        (event.item.type === "approval" || event.item.type === "question" || event.item.type === "notice" && !!event.item.leadOperation)) ||
      (event.type === "session.upserted" && !!event.session.taskId && (bots.some(bot => bot.taskId === event.session.taskId) ||
        tracked.has(event.session.taskId))) ||
      ((event.type === "item.appended" || event.type === "item.updated") && (event.item.type === "turn" ||
        event.item.type === "tool" && event.item.name === "update_plan" || event.item.type === "agent" && !event.item.streaming && event.item.markdown.trimStart().startsWith("```amo-plan")) &&
        sessions.some(s => s.id === event.item.sessionId && !!s.taskId && tracked.has(s.taskId))) ||
      (event.type === "item.appended" && event.item.type === "agent" && event.item.streaming === false && sessions.some((session) =>
        session.id === event.item.sessionId && !!session.taskId && bots.some((bot) => bot.taskId === session.taskId))),
    reloadDelay: 250,
  }, [link.url, link.token, live, enabled]);
  const tracked = useMemo(() => new Set(Object.values(detail.work ?? {}).flatMap(rows => rows.map(r => r.taskId))), [detail.work]);
  const tasksById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const seenData = useMemo(() => withGrants(seen, tasks, sessions), [seen, tasks, sessions]);
  const unseen = useMemo(() => unseenSessions(sessions, seenData), [sessions, seenData]);
  const unseenReplies = useMemo(() => new Set(unreadBotHomes(bots, tasksById, unseen).map(({ session }) => session.id)), [bots, tasksById, unseen]);
  const reviewSessionIds = useMemo(
    () => new Set(unseen.filter((session) => !needsPerson(session.status) && replyNeedsPerson(session, tasks, sessions, bots)).map((session) => session.id)),
    [unseen, tasks, sessions, bots],
  );
  const ticketsByTask = useMemo(() => botNavTickets(planeJobs), [planeJobs]);
  if (!enabled) return null;
  const statusDetails = botNavStatusDetails(tasks, sessions, detail.workers, decisions, leadWork, planeJobs, ticketsByTask, maxSegments, reviewSessionIds);
  return { detail, tasksById, unseenReplies, ticketsByTask, statusDetails, reviews: leadWork.reviews };
}

const ActivityContext = createContext<ReturnType<typeof useActivityData> | null>(null);
export function BotActivityProvider({ children, activeBot, activeTask, openWork, ...inputs }: Inputs & {
  children: ReactNode; activeBot?: string; activeTask?: string; openWork(id: string): void;
}) {
  const value = useActivityData(inputs);
  const last = useRef<Map<string, string> | null>(null);
  const work = value?.detail.work;
  const open = useRef(openWork);
  open.current = openWork;
  useEffect(() => {
    const before = last.current;
    if (!work || !inputs.live) { last.current = null; return; }
    const alerts = workAlerts(work);
    last.current = new Map(alerts.map(a => [a.card.taskId, a.key]));
    if (!before) return;
    for (const id of before.keys()) if (!last.current.has(id)) dismissToast("bot-work:" + id);
    if (!readNotifyPrefs().inApp) return;
    for (const { card, key, label, ids } of alerts) {
      if (card.taskId === activeTask || activeBot && ids.includes(activeBot) || viewingResponsibility(card.taskId) ||
          key === "等你验收" && viewingDelivery(card.taskId)) { dismissToast("bot-work:" + card.taskId); continue; }
      if (key === before.get(card.taskId) || key === "等你处理") continue;
      showToast({ key: "bot-work:" + card.taskId, text: `${label} · ${card.title}`,
        action: { label: "查看任务", onClick: () => open.current(card.taskId) } });
    }
  }, [work, inputs.live, activeBot, activeTask]);
  return <ActivityContext.Provider value={value}>{children}</ActivityContext.Provider>;
}

export function useBotActivity() {
  const value = useContext(ActivityContext);
  if (!value) throw new Error("Missing BotActivityProvider");
  return value;
}
