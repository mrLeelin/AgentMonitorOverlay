import type {
  DecisionRequest,
  ModelProfile,
  PlaneBotAttention,
  ProfileChoices,
  ResponsibilitySignal,
  ScheduleProposal,
  Session,
  StudioBot,
  Task,
  Topic,
  Workspace,
} from "@amo-studio/protocol";
import { attentionLabels, type Attention } from "../board/navTasks.js";
import { managementRoot } from "@amo-studio/protocol";
import { modelBadge, type TaskModelBadge } from "../lib/task-models.js";
import { needsPerson, SESSION_LOOK } from "../lib/status.js";
import { planeBotArchiveReason, planeBotNeedsAttention, planeBotNeedsReplan, planeBotTaskIds } from "../teamtasks/planeBotAttention.js";
import { planeBotStatus } from "../teamtasks/PlaneBot.js";

export type ActivityOwner =
  | { key: string; kind: "lead"; id: string; name: string }
  | { key: string; kind: "bot"; id: string; name: string; avatar?: string | null };

export type ActivityTarget =
  | { kind: "task"; taskId: string; sessionId?: string }
  | { kind: "responsibility"; taskId: string }
  | { kind: "topic"; topicId: string }
  | { kind: "proposal"; proposalId: string }
  | { kind: "peer"; peerId: string; place: unknown };

export interface TopBarPendingItem {
  id: string;
  /** Highest-priority category shown on the row badge. */
  kind: Attention;
  /** All attention categories that apply to this item (for filtering without double-counting). */
  kinds: readonly Attention[];
  kindLabel: string;
  title: string;
  detail: string;
  where: string;
  cta: string;
  updatedAt: string;
  owner?: ActivityOwner;
  target: ActivityTarget;
}

export interface TopBarRunningItem {
  id: string;
  session: Session;
  title: string;
  where: string;
  updatedAt: string;
  owner?: ActivityOwner;
  model: TaskModelBadge;
  target: ActivityTarget;
}

export interface TopBarOwnerSummary {
  owner: ActivityOwner;
  count: number;
}

export interface PeerNoticeInput {
  id: string;
  peer: string;
  peerName: string;
  title: string;
  detail: string;
  place: unknown;
}

export interface TopBarActivityInput {
  tasks: readonly Task[];
  signals?: readonly ResponsibilitySignal[];
  prerequisites?: Readonly<Record<string, readonly string[]>> | null;
  sessions: readonly Session[];
  workspaces: readonly Workspace[];
  topics: readonly Topic[];
  decisions: readonly DecisionRequest[];
  proposals: readonly ScheduleProposal[];
  planeJobs: readonly PlaneBotAttention[];
  bots: readonly StudioBot[];
  profiles: readonly ModelProfile[];
  choices: ReadonlyMap<string, ProfileChoices | null>;
  peerNotices?: readonly PeerNoticeInput[];
  paired?: boolean;
  showRunning?: boolean;
}

export interface TopBarActivityData {
  pending: TopBarPendingItem[];
  running: TopBarRunningItem[];
  counts: { all: number; issue: number; decision: number; review: number };
  owners: TopBarOwnerSummary[];
}

const KIND_PRIORITY: Record<Attention, number> = { issue: 0, decision: 1, review: 2 };

function ctaFor(kind: Attention, status?: Session["status"] | null): string {
  if (kind === "issue") return "看报错";
  if (kind === "review") return "去审阅";
  if (status === "awaiting-approval") return "去批准";
  return "去回答";
}

function ownerForTask(
  task: Task,
  liveTasks: ReadonlyMap<string, Task>,
  botsById: ReadonlyMap<string, StudioBot>,
): ActivityOwner | undefined {
  const term = task.botLead?.kind === "appointed" ? task.botLead.term : undefined;
  const rawBot = task.holderBot ?? task.executorBot ?? (term && { id: term.botId, name: term.name, avatar: term.avatar });
  if (rawBot) {
    const known = botsById.get(rawBot.id);
    return {
      key: `bot/${rawBot.id}`,
      kind: "bot",
      id: rawBot.id,
      name: rawBot.name || known?.name || "机器人",
      avatar: rawBot.avatar ?? known?.avatar ?? null,
    };
  }
  const manager = task.managerTaskId ? liveTasks.get(task.managerTaskId) : task.lead ? task : undefined;
  if (manager) {
    return {
      key: `lead/${manager.id}`,
      kind: "lead",
      id: manager.id,
      name: manager.title || "未命名主控",
    };
  }
  return undefined;
}

function planeJobKind(job: PlaneBotAttention): Attention {
  if (planeBotArchiveReason(job)) return "decision";
  if (job.unityEnvironment) return "issue";
  if (planeBotNeedsReplan(job)) return "decision";
  if (job.state === "failed") return "issue";
  return job.state === "review" ? "review" : "decision";
}

/**
 * Unifies all pending attention signals (approvals, questions, reviews, errors, managed/bot tasks,
 * schedule proposals, topic canvas sessions, and optional cross-device reminders) alongside live running
 * sessions for the TopBar dual-segment activity pill and wide triage dropdown (2026-12-27, Version 1).
 */
export function buildTopBarActivity(input: TopBarActivityInput): TopBarActivityData {
  const {
    tasks,
    sessions,
    workspaces,
    topics,
    decisions,
    proposals,
    planeJobs,
    bots,
    profiles,
    choices,
    peerNotices = [],
    paired = false,
    showRunning = true,
  } = input;

  const liveTasks = new Map(tasks.filter((t) => !t.archivedAt && !t.botId).map((t) => [t.id, t]));
  const prerequisites = new Set(Object.entries(input.prerequisites ?? {}).flatMap(([id, ids]) => {
    const waiting = liveTasks.get(id);
    return waiting && !waiting.remote && waiting.column !== "done" ? ids : [];
  }));
  const wsById = new Map(workspaces.map((w) => [w.id, w]));
  const topicById = new Map(topics.filter((t) => !t.archivedAt).map((t) => [t.id, t]));
  const botsById = new Map(bots.map((b) => [b.id, b]));
  const archivedSessions = new Set<string>();
  const signals = new Map(input.signals?.map(s => [s.taskId, s]));
  const sessionsByTask = new Map<string, Session[]>();

  for (const s of sessions) {
    if (s.archivedAt) {
      archivedSessions.add(s.id);
      continue;
    }
    if (!s.taskId || !liveTasks.has(s.taskId)) continue;
    const list = sessionsByTask.get(s.taskId) ?? [];
    list.push(s);
    sessionsByTask.set(s.taskId, list);
  }

  const openDecisionsByTask = new Map<string, DecisionRequest>();
  for (const d of decisions) {
    if (d.state !== "open" || !d.taskId || d.audience === "plane-requester" || d.routedToTaskId && liveTasks.get(d.routedToTaskId)?.lead || archivedSessions.has(d.sessionId)) continue;
    if (!openDecisionsByTask.has(d.taskId)) openDecisionsByTask.set(d.taskId, d);
  }

  const pending: TopBarPendingItem[] = [];
  const byRoot = new Map<string, TopBarPendingItem>();
  const workers = planeBotTaskIds(planeJobs);
  const botsByTaskId = new Map(bots.filter((b) => b.taskId).map((b) => [b.taskId!, b]));

  // 1. Gorilla / Plane bot work orders needing attention.
  for (const job of planeJobs) {
    if (!planeBotNeedsAttention(job)) continue;
    const operationRoot = job.pendingOperation && (job.rootTaskId ?? job.taskId);
    const kind = operationRoot ? "decision" : planeJobKind(job);
    const bot = botsByTaskId.get(job.botTaskId);
    const botId = bot?.id ?? job.botTaskId;
    const item: TopBarPendingItem = {
      id: `plane/${job.id}`,
      kind,
      kinds: [kind],
      kindLabel: attentionLabels[kind],
      title: `${job.item.number} · ${job.item.title}`,
      detail: operationRoot ? "等待你批准操作" : planeBotStatus(job),
      where: "团队工单",
      cta: operationRoot ? "查看责任链" : kind === "issue" ? "看报错" : kind === "review" ? "去审阅" : "去处理",
      updatedAt: "",
      owner: {
        key: `bot/${botId}`,
        kind: "bot",
        id: botId,
        name: job.botName || bot?.name || "机器人",
        avatar: job.botAvatar ?? bot?.avatar ?? null,
      },
      target: operationRoot ? { kind: "responsibility", taskId: operationRoot }
        : { kind: "task", taskId: job.botTaskId, sessionId: job.botSessionId ?? undefined },
    };
    if (operationRoot) byRoot.set(operationRoot, item);
    pending.push(item);
  }

  // 2. Local live tasks (deduplicated once per task).
  for (const task of liveTasks.values()) {
    if (workers.has(task.id)) continue;
    const list = sessionsByTask.get(task.id) ?? [];
    const primarySessions = list.filter((s) => s.kind !== "sub");
    const term = task.botLead?.kind === "appointed" ? task.botLead.term : undefined;
    const owner = ownerForTask(task, liveTasks, botsById);
    const openDecision = openDecisionsByTask.get(task.id);
    const signal = signals.get(task.id);
    const signalSession = signal && list.find(s => s.id === signal.sessionId && !s.holderRetired);
    const root = task.managerTaskId ? managementRoot(id => liveTasks.get(id), task.id) : null;

    const issueSession = primarySessions.find((s) => s.status === "error" || s.status === "interrupted")
      ?? list.find((s) => s.status === "error" || s.status === "interrupted");
    const approvalSession = primarySessions.find((s) => s.status === "awaiting-approval")
      ?? list.find((s) => s.status === "awaiting-approval");
    const answerSession = primarySessions.find((s) => s.status === "awaiting-answer")
      ?? list.find((s) => s.status === "awaiting-answer");
    const reviewSession = primarySessions.find((s) => s.status === "awaiting-review")
      ?? list.find((s) => s.status === "awaiting-review");

    const kinds: Attention[] = [];
    if (term?.runState === "failed" || term?.runState === "needs-reconciliation" || issueSession) {
      kinds.push("issue");
    }
    if (openDecision || approvalSession || answerSession || signalSession) {
      kinds.push("decision");
    }
    const managedOrBot = Boolean(owner);
    const supplement = !root && !task.remote && task.lead && task.column === "done" && task.finalDelivery?.delivered && !task.finalDelivery.adoptionPending && prerequisites.has(task.id);
    if (
      reviewSession || supplement
      || (!root && !task.finalDelivery?.checking && (managedOrBot || task.personalReview) && (task.column === "review" || Boolean(task.finalDelivery?.pendingId) || Boolean(task.commissionedReview)))
      || (!root && paired && task.column === "review" && !task.remote && !task.finalDelivery?.checking)
    ) {
      kinds.push("review");
    }

    if (!kinds.length) continue;

    const kind = kinds[0]!;
    const focusSession = kind === "issue"
      ? issueSession
      : kind === "decision"
        ? (approvalSession ?? answerSession ?? signalSession ?? primarySessions.find((s) => s.id === openDecision?.sessionId))
        : reviewSession;

    // Fallback to the latest human-facing session if no specific session matched.
    const recentHuman = primarySessions.reduce<Session | undefined>(
      (last, s) =>
        s.startedBy || s.reportTo || s.botConversation || s.botLeadTerm || s.holderRetired || (last && last.updatedAt >= s.updatedAt)
          ? last
          : s,
      undefined,
    );
    const targetSession = focusSession ?? recentHuman;

    const topic = task.topicId ? topicById.get(task.topicId) : undefined;
    const ws = wsById.get(task.workspaceId);
    const where = topic?.title || ws?.name || "";

    let detail = "";
    if (kind === "issue") {
      if (term?.runState === "needs-reconciliation") detail = "带队状态待核对";
      else if (term?.runState === "failed") detail = "带队执行失败";
      else detail = issueSession ? SESSION_LOOK[issueSession.status].label : "执行异常";
    } else if (kind === "decision") {
      detail = openDecision?.question || (signalSession ? signal?.kind === "question" ? "等待你回答" : "等待你批准操作" : focusSession ? SESSION_LOOK[focusSession.status].label : "等待你确认");
    } else {
      detail = supplement ? "其他任务等待你补验本版交付" : task.finalDelivery?.pendingId
        ? "已提交最终交付，待你验收"
        : task.commissionedReview
          ? "委托审阅待你确认"
          : reviewSession
            ? SESSION_LOOK[reviewSession.status].label
            : "待审阅";
    }

    const updatedAt = focusSession?.updatedAt || recentHuman?.updatedAt || task.updatedAt || "";

    if (root || task.responsibilityLinked || task.lead && !task.managerTaskId && !task.remote && !workers.has(task.id)) {
      const contact = root ?? task;
      const current = byRoot.get(contact.id);
      if (current) {
        current.kinds = [...new Set([...current.kinds, ...kinds])];
        if (KIND_PRIORITY[kind] < KIND_PRIORITY[current.kind]) {
          current.kind = kind;
          current.kindLabel = attentionLabels[kind];
          current.detail = detail;
        }
        if (updatedAt > current.updatedAt) current.updatedAt = updatedAt;
        continue;
      }
      const item: TopBarPendingItem = {
        id: contact.id, kind, kinds, kindLabel: attentionLabels[kind], title: contact.title || "未命名任务",
        detail, where, cta: "查看责任链", updatedAt, owner: ownerForTask(contact, liveTasks, botsById),
        target: { kind: "responsibility", taskId: contact.id },
      };
      byRoot.set(contact.id, item);
      pending.push(item);
      continue;
    }

    pending.push({
      id: task.id,
      kind,
      kinds,
      kindLabel: attentionLabels[kind],
      title: task.title || targetSession?.title || "未命名任务",
      detail,
      where,
      cta: ctaFor(kind, focusSession?.status),
      updatedAt,
      owner,
      target: { kind: "task", taskId: task.id, sessionId: targetSession?.id },
    });
  }

  // 3. Topic-level sessions (no taskId) needing person or in error/interrupted state.
  for (const s of sessions) {
    if (s.archivedAt || s.kind === "sub" || s.taskId || !s.topicId) continue;
    const isIssue = s.status === "error" || s.status === "interrupted";
    const isNeeds = needsPerson(s.status);
    if (!isIssue && !isNeeds) continue;
    const topic = topicById.get(s.topicId);
    if (!topic) continue;
    const kind: Attention = isIssue ? "issue" : s.status === "awaiting-review" ? "review" : "decision";
    pending.push({
      id: `topic/${s.id}`,
      kind,
      kinds: [kind],
      kindLabel: attentionLabels[kind],
      title: s.title || topic.title,
      detail: SESSION_LOOK[s.status].label,
      where: `专题 · ${topic.title}`,
      cta: ctaFor(kind, s.status),
      updatedAt: s.updatedAt ?? "",
      target: { kind: "topic", topicId: topic.id },
    });
  }

  // 4. Pending schedule proposals.
  for (const proposal of proposals) {
    pending.push({
      id: `proposal/${proposal.id}`,
      kind: "decision",
      kinds: ["decision"],
      kindLabel: attentionLabels.decision,
      title: proposal.prompt,
      detail: "调度提案 · 等待批准",
      where: "调度",
      cta: "去批准",
      updatedAt: "",
      target: { kind: "proposal", proposalId: proposal.id },
    });
  }

  // 5. Cross-device peer notices (when paired with other computers).
  for (const notice of peerNotices) {
    pending.push({
      id: `peer/${notice.id}`,
      kind: "decision",
      kinds: ["decision"],
      kindLabel: "跨设备",
      title: notice.title,
      detail: notice.detail,
      where: notice.peerName,
      cta: "去处理",
      updatedAt: "",
      target: { kind: "peer", peerId: notice.peer, place: notice.place },
    });
  }

  pending.sort((a, b) => {
    const p = KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind];
    if (p !== 0) return p;
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  // Collect deduplicated owners who currently have pending items.
  const ownerMap = new Map<string, TopBarOwnerSummary>();
  for (const item of pending) {
    if (!item.owner) continue;
    const cur = ownerMap.get(item.owner.key);
    if (cur) cur.count += 1;
    else ownerMap.set(item.owner.key, { owner: item.owner, count: 1 });
  }
  const owners = [...ownerMap.values()].sort((a, b) => b.count - a.count || a.owner.name.localeCompare(b.owner.name, "zh-CN"));

  // Running sessions (live, non-archived, non-subagent).
  const running: TopBarRunningItem[] = [];
  if (showRunning) {
    for (const s of sessions) {
      if (s.archivedAt || s.kind === "sub" || s.status !== "running") continue;
      const task = s.taskId ? liveTasks.get(s.taskId) : undefined;
      if (s.taskId && !task) continue;
      const topic = s.topicId ? topicById.get(s.topicId) : task?.topicId ? topicById.get(task.topicId) : undefined;
      if (!task && !topic) continue;
      const ws = task ? wsById.get(task.workspaceId) : undefined;
      const owner = task ? ownerForTask(task, liveTasks, botsById) : undefined;
      const badge = modelBadge(
        { profileId: s.profileId, options: s.options, runtime: s.runtime, archivedAt: s.archivedAt },
        profiles,
        choices.get(s.profileId),
      );
      running.push({
        id: s.id,
        session: s,
        title: task?.title || s.title || "未命名会话",
        where: topic?.title || ws?.name || "",
        updatedAt: s.updatedAt ?? "",
        owner,
        model: badge,
        target: task
          ? { kind: "task", taskId: task.id, sessionId: s.id }
          : { kind: "topic", topicId: topic!.id },
      });
    }
    running.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  const counts = {
    all: pending.length,
    issue: pending.filter((p) => p.kinds.includes("issue")).length,
    decision: pending.filter((p) => p.kinds.includes("decision")).length,
    review: pending.filter((p) => p.kinds.includes("review")).length,
  };

  return { pending, running, counts, owners };
}
