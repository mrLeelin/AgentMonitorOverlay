import { planeTicketChatJobId, type FocusIndex, type GroupPrompt, type PlaneBotAttention } from "@amo-studio/protocol";
import type { HostState } from "../host/useHostState.js";
import { call } from "../host/client.js";
import { sharedLive } from "../host/shared.js";
import { useOpenDecisions } from "../collab/DecisionPanel.js";
import { usePendingProposals } from "../planning/ProposalsPanel.js";
import { useTaskPlans } from "../taskplans/TaskPlans.js";
import { useRelays } from "../relays/Relays.js";
import { useWaitingQuestionList } from "../canvas/useCallouts.js";
import { useSettings } from "../settings/useSettings.js";
import { automationAccess } from "../bots/automationAccess.js";
import { unseenSessions, useSessionSeen, withGrants } from "../lib/sessionSeen.js";
import { usePrerequisites } from "../task/prerequisites.js";
import { workbenchEntries } from "../shell/entries.js";
import { useResourceQueues } from "../resources/ResourceQueue.js";
import { useGorillaAttention } from "./gorillaAttention.js";
import { useBots } from "../bots/roster.js";
import { checkCategory, useCheckAttention } from "./checkAttention.js";
import type { LeadReviewAttention } from "./leadAttention.js";
import { isToReview } from "./FocusEntry.js";
import { replyNeedsPerson } from "./managedAttention.js";
import { focusPrompts } from "./owners.js";

const offline = { url: "", token: "" };
const indexFeed = (counts: boolean) => sharedLive<FocusIndex>(link => ({
  load: () => call(link, "GET /api/responsibility/focus", {}, undefined, counts ? { counts:"1" } : undefined),
  reloadDelay: 160,
  reloadOn: e => e.type === "task.upserted" || e.type === "session.upserted" || e.type === "bots.changed" ||
    e.type === "bot-groups.changed" || e.type === "bot-lead.changed" || e.type === "data.purged" || e.type === "settings.updated" ||
    e.type === "workspace.upserted" || e.type === "workspace.removed" || e.type === "topic.upserted" ||
    (e.type === "item.appended" || e.type === "item.updated") && (e.item.type === "approval" || e.item.type === "question" || e.item.type === "notice" && !!e.item.leadOperation),
}));
const useIndex = indexFeed(false);
const useCounts = indexFeed(true);
const useTeamPrompts = sharedLive<GroupPrompt[]>(link => ({
  load: () => call(link, "GET /api/responsibility/group-prompts"),
  reloadDelay: 180,
  reloadOn: e => e.type === "bot-group-posts.changed" || e.type === "bot-groups.changed" || e.type === "bots.changed" ||
    e.type === "data.purged" || e.type === "workspace.upserted" || e.type === "workspace.removed" || e.type === "settings.updated" || e.type === "task.upserted",
}));

/** Workbench and floating window count the same outstanding requests, independently of unread messages. */
export function useFocusInbox(host: HostState, jobs: readonly PlaneBotAttention[], reviews: readonly LeadReviewAttention[], countsOnly = false) {
  const state = host.kind === "ready" ? host.state : null;
  const source = host.kind === "ready" ? host.link : null;
  const link = source ?? offline;
  const settings = useSettings(link);
  const botsEnabled = settings?.botsEnabled !== false;
  const bots = useBots(link, botsEnabled);
  const full = useIndex(countsOnly ? offline : link);
  const counts = useCounts(countsOnly ? link : offline);
  const index = countsOnly ? counts : full;
  const team = useTeamPrompts(botsEnabled ? link : offline) ?? [];
  const queues = useResourceQueues(source, workbenchEntries(settings).unity);
  const decisions = useOpenDecisions(link);
  const pending = usePendingProposals(link);
  const proposals = settings?.disabledFeatures.includes("planning") ? [] : pending;
  const plans = useTaskPlans(link).filter(p => p.state === "open");
  const relays = useRelays(link).filter(r => r.state === "pending");
  const gorilla = useGorillaAttention(source, settings);
  const questions = useWaitingQuestionList(source);
  const canvasAsks = Object.entries(questions).filter(([id]) => state?.topics.some(t => t.id === id && !t.archivedAt))
    .map(([topicId, q]) => ({ topicId, ...q })).sort((a,b) => a.first.createdAt.localeCompare(b.first.createdAt));
  const prerequisites = new Set(Object.values(usePrerequisites(link) ?? {}).flat());
  const prompts = focusPrompts(state, decisions, jobs, index, prerequisites, reviews);
  const { waiting, asks, planeNeeds, planeWorkers, leadReviews, deliveries, requests } = prompts;
  const checks = useCheckAttention(botsEnabled && automationAccess(settings).checks ? source : null, state, leadReviews, planeWorkers);
  const extra = checks.extra.filter(([e]) => !deliveries.some(d => d.key === e?.key));
  const seen = useSessionSeen();
  const seenData = state ? withGrants(seen, state.tasks, state.sessions) : seen;
  const unseen = state ? unseenSessions(state.sessions, seenData).filter(s => !planeWorkers.has(s.taskId ?? "")) : [];
  const botTasks = new Set(bots.flatMap(bot => bot.taskId ? [bot.taskId] : []));
  const chatReplies = unseen.filter(s => botsEnabled && !!s.taskId && botTasks.has(s.taskId) && s.writer === "workbench" &&
    !s.botConversation && !planeTicketChatJobId(s.id) && (s.status === "idle" || s.status === "completed"));
  const finished = state ? unseen.filter(s => !chatReplies.includes(s) && !queues.sessions.has(s.id) && !waiting.includes(s) && !checks.duplicates(s) &&
    !requests.some(r => r.sessionId === s.id) && !deliveries.some(d => d.task.id === s.taskId) &&
    replyNeedsPerson(s, state.tasks, state.sessions, botsEnabled ? bots : undefined)) : [];
  const list = [...waiting, ...finished];
  const keys = [
    ...list.map(s => "s:" + s.id + ":" + s.status), ...requests.map(r => "item:" + r.itemId + ":" + r.version),
    ...asks.map(d => "d:" + d.id), ...team.map(p => "team:" + p.groupId + ":" + p.postId + ":" + p.version),
    ...planeNeeds.map(j => "order:" + j.id + ":" + (j.pendingOperation ? "operation" : j.state)),
    ...extra.map(([e]) => e!.key), ...deliveries.map(d => d.key), ...leadReviews.map(r => "result:" + r.resultId),
    ...queues.failures.map(e => "resource:" + e.failure!.id), ...gorilla.map(g => "gorilla:" + g.target.kind + ":" + g.target.id),
    ...proposals.map(p => "proposal:" + p.id), ...plans.map(p => "plan:" + p.id), ...relays.map(r => "relay:" + r.id),
    ...canvasAsks.flatMap(q => Array.from({ length: q.count }, (_,i) => "canvas:" + q.first.id + ":" + i)),
  ];
  const reviewKeys = new Set([...list.filter(s => isToReview(s, waiting)).map(s => "s:" + s.id + ":" + s.status),
    ...extra.filter(rows => checkCategory(rows) === "待验收").map(([e]) => e!.key), ...deliveries.map(d => d.key),
    ...leadReviews.map(r => "result:" + r.resultId), ...planeNeeds.filter(j => j.state === "review" && !j.pendingOperation).map(j => "order:" + j.id + ":" + j.state)]);
  const quiet = new Set(extra.filter(rows => rows.every(e => e.seen)).map(([e]) => e!.key));
  return { ...prompts, index, team, bots, botsEnabled, queues, checks: { ...checks, extra }, gorilla, proposals, plans, relays, canvasAsks,
    list, chatReplies, finished, seenData, keys: keys.filter(k => !quiet.has(k)), needs: state ? keys.length : 0, reviewKeys };
}
