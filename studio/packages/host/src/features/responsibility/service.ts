import { botCanSeeProject, checkingDelivery, planeTicketChatId, responsibilityForest, type BotInput, type DeliveryTimelineEntry, type Id, type ResponsibilityBadge, type ResponsibilityChain, type ResponsibilityEntry,
  type ResponsibilityNode, type ResponsibilitySource, type ResponsibilityView, type Task, type TaskResult, type Workspace } from "@amo-studio/protocol";
import { HostError, sessionMoving } from "../../core/shared.js";
import type { FeatureHost } from "../../core/feature.js";
import { contacts, transferContact, type ContactRecord } from "../../store/responsibility.js";
import { isolatedOrderOwner, isOrderOwnedTask, orderContacts } from "../../store/work-order-identity.js";
import { deliveredVersion, deliveryPictures, deliveryRows } from "../../store/task-results.js";
import { leadScopeIssue } from "../../core/bot-lead-access.js";
import { botsEnabled } from "../botdata/data.js";
import { leadDependents } from "../orchestration/filing.js";
import { bindAction, changed, respond, revision, type ResponseHost } from "./requests.js";
import { pendingRequests } from "../../store/pending-requests.js";

export type ResponsibilityHost = FeatureHost<"botLeads" | "bots" | "config" | "orchestration" | "sessions" | "tasks">;

const same = (a: ResponsibilityEntry, b: Pick<ResponsibilityEntry, "kind" | "id">) => a.kind === b.kind && a.id === b.id;
const taskEntry = (id: Id): ResponsibilityEntry => ({ kind: "task", id });
function plain(entry: ResponsibilityEntry): ResponsibilityEntry {
  switch (entry.kind) {
    case "group": return { kind: entry.kind, id: entry.id, postId: entry.postId };
    case "bot": return { kind: entry.kind, id: entry.id, sessionId: entry.sessionId };
    case "order": return { kind: entry.kind, id: entry.id, itemId: entry.itemId, projectId: entry.projectId, sessionId: entry.sessionId };
    case "task": return { kind: "task", id: entry.id, sessionId: entry.sessionId };
  }
}

function status(task: Task, result?: TaskResult) {
  if (task.archivedAt) return "完成并归档";
  if (checkingDelivery(result)) return "核对交付中";
  if (task.column === "done") return result?.state === "accepted" ? "已验收" : result?.state === "delivered" ? result.recognizedAt ? "已认可" : "已交付" : "已完成";
  if (task.column === "review") return task.managerTaskId ? "等直属主控验收" : result?.state === "submitted" ? "待确认交付" : "待查看";
  if (result?.state === "returned" && !result.reopened && !result.withdrawn) return result.chatRevision ? "已提出修改" : "已退回";
  return task.column === "todo" ? "待开始" : "等待进展";
}

const activityLabel = { "awaiting-person": "等你处理", "awaiting-manager": "等主控处理", running: "进行中", issue: "需关注" };

/** One desktop snapshot. Resolve current scope anew for every decision, including changes since the card was shown. */
export class ResponsibilitySnapshot {
  private readonly forest;
  private readonly records;
  private readonly projects;
  private readonly orders;
  private readonly decisions;
  private readonly roster = new Map<Id, BotInput & { id: Id; taskId?: Id; homeSessionId?: Id }>();
  private readonly groups = new Map<Id, { name: string; memberIds: Set<Id>; hasPolicy: boolean }>();

  constructor(private readonly host: ResponsibilityHost, private readonly queuedSessionId?: Id) {
    const { store } = host;
    this.forest = responsibilityForest(store.listTasks());
    this.records = contacts(store);
    this.projects = new Map(store.listWorkspaces().map(p => [p.id, p]));
    this.decisions = store.listDecisions({ state: "open" });
    this.orders = orderContacts(store);
    if (botsEnabled(store)) {
      for (const row of store.db.prepare("SELECT id, data, task_id, home_session_id FROM studio_bots WHERE json_valid(data)").all()) {
        const data: BotInput & { deletedAt?: string } = JSON.parse(String(row.data));
        if (data.deletedAt) continue;
        this.roster.set(String(row.id), { ...data, id: String(row.id), taskId: row.task_id as string || undefined, homeSessionId: row.home_session_id as string || undefined });
      }
    }
  }

  private canSee(botId: Id, projects: readonly (Workspace | undefined)[]) {
    const bot = this.roster.get(botId);
    return !!bot?.enabled && projects.every(project => !!project && botCanSeeProject(bot, project));
  }

  private source(entry: ResponsibilityEntry, root: Task, projects: (Workspace | undefined)[]): ResponsibilitySource {
    const { store } = this.host;
    if (entry.kind === "order") {
      const chat = store.getSession(planeTicketChatId(entry.id));
      return { ...entry, label: "原团队工单", sessionId: chat && !chat.archivedAt ? chat.id : undefined };
    }
    if (entry.kind === "bot") {
      const bot = this.roster.get(entry.id);
      const chat = entry.sessionId && store.getSession(entry.sessionId);
      return { ...entry, label: bot?.name ?? "原机器人", ...(bot ? { bot: { id: bot.id, name: bot.name, avatar: bot.avatar } } : {}),
        sessionId: chat && chat.taskId === bot?.taskId && !chat.archivedAt ? chat.id : bot?.homeSessionId,
        ...(!this.canSee(entry.id, projects) ? { unavailable: "原机器人已停用、移除或失去项目权限。" } : {}) };
    }
    if (entry.kind === "group") {
      if (this.roster.size && !this.groups.has(entry.id)) {
        try {
          const group = this.host.bots.group(entry.id);
          this.groups.set(group.id, { name: group.name, hasPolicy: !!group.policy, memberIds: new Set(this.host.bots.groupRoster(group).map(b => b.id)) });
        } catch (error) {
          if (!(error instanceof HostError && error.code === "not_found")) throw error;
        }
      }
      const group = this.groups.get(entry.id);
      const visible = group && (root.holderBot ? group.memberIds.has(root.holderBot.id) && this.canSee(root.holderBot.id, projects)
        : [...group.memberIds].some(id => this.canSee(id, projects)));
      return { ...entry, label: group?.name ?? "原群组", ...(!visible ? { unavailable: "原群组已移除或当前成员无法负责这项工作。" } : {}) };
    }
    const original = this.forest.byId.get(entry.id);
    const session = entry.sessionId && store.getSession(entry.sessionId);
    const unavailable = !original || !!original.archivedAt || original.workspaceId !== root.workspaceId || !!this.forest.invalid.get(original.id);
    return { kind: "task", id: entry.id, label: original?.title || "原任务",
      sessionId: session && session.taskId === entry.id && !session.archivedAt ? session.id : undefined,
      ...(unavailable ? { unavailable: "原任务已归档、转移项目或不可用。" } : {}) };
  }

  private resolve(root: Task, order: ResponsibilityEntry | undefined, scope: string, id: Id, pendingTasks?: ReadonlySet<Id>) {
    const { store } = this.host;
    const tasks = this.forest.tree(root.id);
    const broken = this.forest.invalid.get(root.id) ?? leadScopeIssue(store, root, false);
    const active = tasks.filter(t => !t.archivedAt);
    const projectIds = new Set(active.map(t => t.workspaceId));
    // The Focus index needs session scope only for pending requests that may predate a project move.
    const selected = pendingTasks ? active.filter(t => pendingTasks.has(t.id)) : active;
    const live = (selected.length ? store.sessionsForTasks(selected.map(t => t.id)) : [])
      .filter(s => !s.holderRetired && s.runtime !== "remote" && s.writer !== "archived");
    const pending = pendingRequests(store, live, this.decisions);
    const priorWorkspaceSession = new Map<Id, Id>();
    const sessions = new Map<Id, typeof live>();
    // Moving a card only changes the workspace for future sessions. Keep the old request in its
    // actual conversation, and never make a new project a way back into an unavailable old one.
    for (const s of live) {
      if (!s.taskId) continue;
      let list = sessions.get(s.taskId);
      if (!list) sessions.set(s.taskId, list = []);
      list.push(s);
      if (s.workspaceId !== this.forest.byId.get(s.taskId)?.workspaceId && pending.has(s.id)) {
        pending.delete(s.id);
        projectIds.add(s.workspaceId);
        priorWorkspaceSession.set(s.taskId, s.id);
      }
    }
    const projects = [...projectIds].map(key => this.projects.get(key));
    const record = this.records.get(root.id);
    const origin = this.source(order ?? record?.origin ?? taskEntry(root.id), root, projects);
    const transferred = !order && record?.transfers?.at(-1)?.to;
    const intended = transferred ? this.source(transferred, root, projects) : origin;
    const fallback = broken ?? intended.unavailable;
    const local = this.source(taskEntry(root.id), root, projects);
    const contact = fallback ? local : intended;
    if (scope === "task" ? this.forest.roots.get(isolatedOrderOwner(store, id) ?? id) !== root.id && !same(contact, { kind: "task", id })
      : contact.kind !== scope || contact.id !== id) return;
    return { tasks, broken, sessions, pending, priorWorkspaceSession, projects, record, origin, fallback, local, contact };
  }

  private chain(root: Task, order: ResponsibilityEntry | undefined, scope: string, id: Id, badge?: Pick<ResponsibilityBadge, "requestKind">, originalPost?: Id): ResponsibilityChain | undefined {
    const { store } = this.host;
    const route = this.resolve(root, order, scope, id);
    if (!route) return;
    const { tasks, broken, sessions, pending, priorWorkspaceSession, projects, record, origin, fallback, local, contact } = route;
    const chain: ResponsibilityChain = { rootId: root.id, origin, contact, nodes: [], actions: [] };
    if (!badge && record?.transfers?.length) chain.transfers = record.transfers.map(t => {
      const bot = t.to.kind === "bot" && this.roster.get(t.to.id);
      const label = t.label || (bot && bot.name) || (t.to.kind === "task" && this.forest.byId.get(t.to.id)?.title)
        || (same(t.to, origin) && !origin.unavailable && origin.label) || t.to.id;
      return { ...t, label, ...(bot ? { avatar: bot.avatar } : {}) };
    });
    const policy = !order && !broken && this.host.tasks.deliveryMode(root);
    if (policy) chain.mode = policy.mode;
    else if (!order && !broken && !root.lead) chain.mode = "auto";
    const paths = new Map<Id, string>();
    const scopeRevision = revision([plain(origin), plain(contact), record?.transfers, root.id, root.holderBot?.id, root.holderGeneration, root.workspaceId, root.topicId, fallback]);
    if (!badge && !order && !broken && scope === "task") {
      const choices = [local, origin];
      if (root.holderBot) choices.push(this.source({ kind: "bot", id: root.holderBot.id }, root, projects));
      const targets = choices.filter((choice, i) => !choice.unavailable && !same(contact, choice) && choices.findIndex(c => same(c, choice)) === i);
      if (targets.length) chain.transfer = { revision: revision([scopeRevision, targets.map(plain)]), targets };
    }
    for (const [i, task] of tasks.entries()) {
      const parentId = i ? task.managerTaskId ?? undefined : undefined;
      const path = badge ? "" : revision([parentId ? paths.get(parentId) : scopeRevision, task.id, task.topicId, task.workspaceId, task.holderBot?.id, task.holderGeneration,
        task.holderSwitch, store.getKv("execution.epoch:" + task.id)?.value]);
      paths.set(task.id, path);
      const all = sessions.get(task.id) ?? [];
      const moving = all.find(sessionMoving);
      const latest = !badge || task.column === "review" || (!i && task.lead && task.column === "done") ? this.host.tasks.latestDelivery(task.id) : undefined;
      const term = task.lead && task.holderBot ? this.host.botLeads.currentTerm(task.id) : null;
      // Opening a second conversation must not move the link to a different executor's transcript.
      const source = term?.sessionId ?? (!task.lead && latest && !latest.withdrawn && !latest.reopened && latest.submittedByBotId === task.holderBot?.id ? latest.sessionId : undefined);
      const main = (source && all.find(s => s.id === source && s.workspaceId === task.workspaceId)) ||
        moving || all.find(s => s.kind === "main" && !s.startedBy) || all[0];
      const project = this.projects.get(task.workspaceId);
      const blocked = this.host.platformUnavailable(task.id) || !project || !!project.archivedAt || !!task.archivedAt || !!task.holderSwitch || term?.state === "handing-off";
      const actions = blocked || broken || badge ? [] : all.flatMap(s => (pending.get(s.id) ?? []).map(req => bindAction(task, s, path, req)));
      const count = blocked || broken ? 0 : all.reduce((n, s) => n + (pending.get(s.id)?.length ?? 0), 0);
      if (count && badge && !badge.requestKind) {
        const first = all.map(s => pending.get(s.id)?.[0]).find(Boolean);
        if (first) badge.requestKind = first.kind === "question" && first.item.source === "plan-review" ? "plan" : first.kind;
      }
      const holder = task.holderBot;
      const originalSession = priorWorkspaceSession.get(task.id);
      let issue = !i ? fallback : undefined;
      if (originalSession) issue = (issue ?? "") + "有待办仍在切换项目前的会话中，请打开原会话核对。";
      if (!issue && latest?.state === "submitted") issue = latest.autoFinish?.issue;
      if (!issue && !task.archivedAt && task.column !== "done") {
        if (blocked) issue = "正在交接或原平台不可用，请在原任务核对。";
        else if (holder && !this.roster.get(holder.id)?.enabled) issue = "持卡机器人已停用，请在原任务更换负责人。";
        else if (term && ["failed", "needs-reconciliation", "paused"].includes(term.runState)) issue = term.reason || (term.runState === "paused" ? "主控已暂停" : "主控未能继续，请在原任务恢复或更换负责人。");
        else if (!moving && main) {
          const turn = store.latestWorkTurn(main.id);
          if (turn?.state === "failed" || main.status === "error") issue = turn?.error?.slice(0, 280) || "本轮执行失败，请查看原会话。";
          else if (turn?.state === "interrupted" || main.status === "interrupted") issue = "工作已中断，请在原任务继续。";
          else if (latest?.state === "returned" && !latest.chatRevision && !latest.reopened && !latest.withdrawn) issue = latest.review?.slice(0, 280);
        }
      }
      const internal = this.decisions.some(d => d.taskId === task.id && d.routedToTaskId);
      const activity = count ? "awaiting-person" : internal ? "awaiting-manager" : moving ? "running" : issue ? "issue" : undefined;
      const executor = (actions.length ? all.find(s => s.id === requestSession(actions[0]!.request)) : undefined) ?? main;
      const node: ResponsibilityNode = {
        id: task.id, parentId, title: task.title || "未命名任务", project: this.projects.get(task.workspaceId)?.name ?? "原项目", lead: !!task.lead,
        ...(holder ? { bot: { id: holder.id, name: holder.name, avatar: holder.avatar } } : {}),
        ...(!badge && executor ? { model: { profileId: executor.profileId, options: { model: executor.options.model, effort: executor.options.effort, fast: executor.options.fast } } } : {}),
        ...(!badge && !i && !order && !broken && !blocked ? { requirement: task.originBrief?.goal || task.description || undefined } : {}),
        sessionId: originalSession ?? (actions.length ? requestSession(actions[0]!.request) : main?.id),
        column: task.column, updatedAt: main && main.updatedAt > task.updatedAt ? main.updatedAt : task.updatedAt, issue,
        activity, status: activity ? activityLabel[activity] :
          !latest && (task.column === "review" && (policy || task.managerTaskId) || policy && !task.lead && task.column === "doing" && main) ? "尚未提交交付" : status(task, latest),
        ...(task.archivedAt ? { archived: true } : {}), pending: count,
      };
      chain.nodes.push(node);
      chain.actions.push(...actions);
      if (!badge && !i && !order && !task.lead && !policy && !moving && !issue && main && (task.column === "done" || task.column === "review")) {
        const turn = store.findItems(main.id, "turn", {}, { newest: true, limit: 1 })[0];
        if (turn?.type === "turn" && turn.state === "completed" && (!turn.messagePurpose || turn.messagePurpose === "work" || turn.messagePurpose === "reopen")) {
          const reply = store.findItems(main.id, "agent", {}, { newest: true, limit: 1 })[0];
          if (reply?.type === "agent" && !reply.streaming && reply.seq > turn.seq && main.workspaceId === task.workspaceId)
            chain.replyPreview = reply.markdown.length > 480 ? reply.markdown.slice(0, 480) + "…" : reply.markdown;
        }
      }
      if (!i && latest && !latest.withdrawn && !latest.reopened) {
        chain.outcome = { id: latest.id, summary: latest.summary, verification: latest.verification, status: status(task, latest),
          ...(latest.recognizedAt && { recognizedAt:latest.recognizedAt }),
          ...(policy && task.column === "review" && latest.state === "submitted" && (!latest.autoFinish || latest.autoFinish.issue) ? { pendingReview: true, issue: latest.autoFinish?.issue } : {}),
          ...(policy && task.column === "done" && latest.state === "delivered" && !latest.botDelivery && leadDependents(store, task).length ? { supplement: true } : {}) };
      }
      // Active group coordinators and groups with a policy use GroupWork's preview, one-off confirmation and knowledge checks.
      const direct = scope !== "group" || this.host.config.featureOn("botGroupWork") && (
        originalPost ? contact.kind==="group" && contact.postId===originalPost && !record?.transfers?.length && task.column==="doing" :
        !this.groups.get(id)?.hasPolicy && (!task.lead || task.column !== "doing"));
      if (!badge && !i && !order && !broken && !blocked && direct && task.column !== "todo" && latest?.state !== "submitted" &&
          (!holder || this.canSee(holder.id, [this.projects.get(task.workspaceId)]))) {
        const mains = all.filter(s => !s.archivedAt && !s.parentId && !s.startedBy && s.kind === "main" && s.writer === "workbench" && s.workspaceId === task.workspaceId);
        // A completed delivery identifies its author. Never substitute a different live session if that author retired.
        const delivered = task.column === "done" && latest && !latest.withdrawn && !latest.reopened;
        const target = task.lead ? this.host.orchestration.teamSession(task.id) : delivered ? source : undefined;
        const receiver = target ? mains.find(s => s.id === target) : !task.lead && !delivered && mains.length === 1 ? mains[0] : undefined;
        // A paused inbox keeps its original recipient. The inbox/runtime decide when a persisted message can run.
        if (receiver && (receiver.id === this.queuedSessionId || ["idle", "completed", "running"].includes(receiver.status) && !this.host.sessions.inbox.isPaused(receiver.id))) {
          // A private card parked in Review without a submitted version can still take a normal work input.
          const reopen = task.column === "done" || task.column === "review" && (scope!=="bot" || !!latest);
          chain.followUp = { sessionId: receiver.id, reopen,
            revision: revision([path, receiver.id, receiver.runtime, receiver.profileId, receiver.runtimeRef, receiver.options, receiver.cwd, term?.termId, task.column, latest?.id, latest?.state]) };
        }
      }
    }
    return chain;
  }

  private *candidates(kind: string, id: Id) {
    if (!["bot", "group", "order", "task"].includes(kind)) throw new HostError("bad_request", "请选择任务、机器人、群组或团队工单。");
    const owner = kind === "task" ? isolatedOrderOwner(this.host.store, id) ?? id : id;
    const rootId = kind === "task" ? this.forest.roots.get(owner) : undefined;
    for (const task of this.forest.byId.values()) {
      if (task.archivedAt || this.forest.roots.get(task.id) !== task.id) continue;
      const order = this.orders.get(task.id);
      if (kind !== "task" || task.id !== rootId) {
        const record = this.records.get(task.id);
        const contact = order ?? record?.transfers?.at(-1)?.to ?? record?.origin;
        if (contact?.kind !== kind || contact.id !== id) continue;
      }
      yield { task, order };
    }
  }

  focusContacts(requests?: readonly {taskId:Id}[]) {
    const pendingTasks = requests && new Set([...requests.map(r => r.taskId), ...this.decisions.flatMap(d => d.taskId ? [d.taskId] : [])]);
    const rows: { rootId: Id; contact: ResponsibilityEntry }[] = [];
    for (const rootId of new Set([...this.records.keys(), ...this.orders.keys()])) {
      const root = this.forest.byId.get(rootId);
      if (!root || root.archivedAt || this.forest.roots.get(rootId) !== rootId) continue;
      const route = this.resolve(root, this.orders.get(rootId), "task", rootId, pendingTasks);
      if (route) rows.push({ rootId, contact: plain(route.contact) });
    }
    return rows;
  }

  deliveredChats() {
    const {store}=this.host;
    const rows:{kind:"bot"|"group";id:Id;sessionId?:Id;resultId:Id;createdAt:string}[]=[];
    for (const [taskId,record] of this.records) {
      const entry=record.transfers?.at(-1)?.to ?? record.origin;
      if (entry.kind!=="bot" && entry.kind!=="group") continue;
      const task=this.forest.byId.get(taskId);
      if (!task || task.column!=="done" || this.forest.roots.get(taskId)!==taskId || this.orders.has(taskId)) continue;
      const current=deliveredVersion(store,taskId);
      if (!current || current.workspaceId!==task.workspaceId) continue;
      const contact=this.deliveryContact(task,entry.kind,entry.id);
      if (!contact) continue;
      rows.push({kind:entry.kind,id:entry.id,...(contact.kind==="bot" && {sessionId:contact.sessionId}),
        resultId:current.resultId,createdAt:current.createdAt});
    }
    return rows;
  }

  private deliveryContact(task:Task,kind:string,id:Id) {
    const project=this.projects.get(task.workspaceId);
    if (task.archivedAt || task.managerTaskId || task.remote || !project || project.archivedAt ||
        !this.host.tasks.deliveryMode(task) || isOrderOwnedTask(this.host.store,task.id)) return;
    const route=this.resolve(task,undefined,kind,id);
    return route && !route.broken && !route.contact.unavailable ? route.contact : undefined;
  }

  deliveries(kind: string, id: Id): DeliveryTimelineEntry[] {
    if (kind === "order") return [];
    const { store } = this.host;
    const entries: DeliveryTimelineEntry[] = [];
    for (const { task, order } of this.candidates(kind, id)) {
      if (order) continue;
      const reports = deliveryRows(store, task.id);
      if (!reports.length) continue;
      const contact=this.deliveryContact(task,kind,id);
      if (!contact) continue;
      const project=this.projects.get(task.workspaceId)!;
      // A worker can navigate to its root through the chain, but its own transcript cannot host the root report.
      if (kind === "task" && task.id !== id && !same(contact, { kind, id })) continue;
      const contactSessionId = contact.kind === kind && contact.id === id && contact.kind !== "group" ? contact.sessionId : undefined;
      for (const { botId, botName, ...row } of reports) {
        // The currently visible project is not permission to expose reports from a previous project.
        if (!row.workspaceId) {
          const submitted = store.getSession(row.sessionId);
          if (submitted?.taskId !== task.id || submitted.runtime === "remote") continue;
          row.workspaceId = submitted.workspaceId;
        }
        if (row.workspaceId !== task.workspaceId) continue;
        const bot = botId ? this.roster.get(botId) : undefined;
        const current = row.latest && !row.withdrawn && !row.reopened;
        entries.push({
          ...row, contactSessionId, title: task.title || "未命名任务", project: project.name,
          ...(botId ? { bot: { id: botId, name: botName || bot?.name || "原机器人", avatar: bot?.avatar } } : {}),
          ...(current && task.column === "review" && row.state === "submitted" && !row.checking ? { pendingReview: true } : {}),
          ...(current && task.column === "done" && row.state === "delivered" && !row.botDelivery && leadDependents(store, task).length ? { supplement: true } : {}),
        });
      }
    }
    return entries.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  // Image bytes stay out of frequently refreshed lists and group posts. Check
  // the same contact, workspace and version as the visible card on every load.
  deliveryImages(kind: string, id: Id, resultId: Id) {
    const row = this.deliveries(kind, id).find(r => r.id === resultId && r.latest && !r.withdrawn && !r.reopened && r.hasImages);
    return row ? deliveryPictures(this.host.store, row.taskId, row.id, row.sessionId) : [];
  }

  badge(kind: string, id: Id): ResponsibilityBadge {
    const info: Pick<ResponsibilityBadge, "requestKind"> = {};
    const { chains } = this.read(kind, id, info);
    const rows = chains.flatMap(c => c.nodes);
    const reviewCount = chains.filter(c => c.outcome?.pendingReview || c.outcome?.supplement).length;
    return { ...info, members: rows.map(row => row.id), reviewCount, pending: rows.reduce((n, row) => n + row.pending, 0) + reviewCount,
      issues: rows.filter(row => row.issue).length };
  }

  view(kind: string, id: Id, badge = false): ResponsibilityView {
    return this.read(kind, id, badge ? {} : undefined);
  }

  // An automatic supplement is bound to the public input of one original commission.
  // Never expose this capability through the generic group follow-up route.
  groupContinuation(groupId: Id, originalPost: Id) {
    const roots = [...this.candidates("group",groupId)].filter(({task})=>{
      const origin=this.records.get(task.id)?.origin;
      return origin?.kind==="group" && origin.id===groupId && origin.postId===originalPost;
    });
    if (roots.length!==1) return;
    const {task,order}=roots[0]!;
    if (order || !task.holderBot || task.holderSwitch || task.managerTaskId || task.remote) return;
    return this.chain(task,order,"group",groupId,undefined,originalPost);
  }

  private read(kind: string, id: Id, badge?: Pick<ResponsibilityBadge, "requestKind">): ResponsibilityView {
    const chains: ResponsibilityChain[] = [];
    for (const { task, order } of this.candidates(kind, id)) {
      const chain = this.chain(task, order, kind, id, badge);
      if (chain) chains.push(chain);
    }
    const rank = (c: ResponsibilityChain) => c.actions.length ? 3 : c.outcome?.pendingReview || c.outcome?.supplement ? 2 : c.nodes.some(n => n.issue) ? 1 : 0;
    if (!badge) chains.sort((a, b) => rank(b) - rank(a) || b.nodes[0]!.updatedAt.localeCompare(a.nodes[0]!.updatedAt));
    return { chains };
  }

  transfer(id: Id, expected: unknown, target: Record<string, unknown>, reason: unknown) {
    const chain = this.view("task", id).chains.find(c => c.rootId === id);
    if (!chain?.transfer || chain.rootId !== id || expected !== chain.transfer.revision) throw changed();
    const to = chain.transfer.targets.find(t => t.id === target.id && t.kind === target.kind);
    if (!to) throw changed();
    if (typeof reason !== "string" || !reason.trim() || reason.length > 500) throw new HostError("bad_request", "请填写 1–500 字的转交原因。");
    const record: ContactRecord = this.records.get(id) ?? { origin: taskEntry(id) };
    transferContact(this.host.store, id, record, plain(to), reason.trim(), to.label);
    this.host.publish({ type: "task.upserted", task: this.host.requireTask(id) });
  }
}

function requestSession(req: ResponsibilityChain["actions"][number]["request"]) {
  return req.kind === "decision" ? req.decision.sessionId : req.item.sessionId;
}

const inFlight = new WeakMap<ResponsibilityHost, Set<string>>();
export async function respondAtEntry(host: ResponsibilityHost & ResponseHost, kind: string, id: Id, taskId: unknown, expected: unknown, input: Record<string, unknown>) {
  const action = new ResponsibilitySnapshot(host).view(kind, id).chains.flatMap(c => c.actions).find(a => a.taskId === taskId && a.revision === expected);
  if (!action || host.stopping) throw changed();
  host.assertPlatformAvailable(action.taskId);
  const key = action.request.kind === "decision" ? action.request.decision.id : action.request.item.id;
  let busy = inFlight.get(host);
  if (!busy) inFlight.set(host, busy = new Set());
  if (busy.has(key)) throw changed();
  busy.add(key);
  try { await respond(host, action, input); }
  finally { busy.delete(key); }
}
