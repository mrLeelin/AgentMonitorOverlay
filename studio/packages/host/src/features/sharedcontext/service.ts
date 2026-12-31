import { managementRoot, projectTaskContextHint, retainsDelivery, type BotLeadTerm, type BotLeadTermRef, type ContextApplyInput, type ContextBasis, type ContextReceipt, type ContextResolution, type ContextSaveInput, type ContextSubmissionInput, type Id, type Session, type SharedContext, type SharedContextView, type Task, type TaskContextBinding, type TaskResult } from "@amo-studio/protocol";
import { Feature } from "../../core/feature.js";
import { taskResults } from "../../store/task-results.js";
import { isLocalLeadSession } from "../../core/bot-lead-access.js";
import { managesTask } from "../../core/role.js";
import { HostError, textPage, textPreview } from "../../core/shared.js";
import { recordReferenceRead } from "../../store/communication.js";
import { newId } from "../../store/store.js";
import { CONTEXT_BINDING_PREFIX as BINDING_KEY, CONTEXT_PREREQUISITES_PREFIX as PREREQUISITES_KEY } from "../../store/kv-keys.js";

const CONTEXT_KEY = "shared-context:";
const RECEIPTS_KEY = "context-receipts:";
const REPLACED_PREREQUISITES_KEY = "context-replaced-prerequisites:";
const at = () => new Date().toISOString();
const same = (a: ContextBasis | undefined | null, b: ContextBasis | undefined | null) => (!a && !b) || (!!a && !!b && a.contextId === b.contextId && a.version === b.version);

export type AcceptedPrerequisiteCheck = (dependentId: Id, prerequisiteId: Id) => TaskResult | undefined;

interface PrerequisiteEvaluation {
  taskAt(id: Id): Task | undefined;
  rootAt(id: Id): Id | null;
  contextAt(id: Id): SharedContext;
  resultsAt(id: Id): TaskResult[];
  ownerOf(resultId: Id): Task | undefined;
  current: Map<TaskResult, Id>;
}

/** Requirements are independent of ordinary topic documents and never inferred from canvas proximity. */
export class SharedContextFeature extends Feature {
  currentTerm?: (taskId: Id) => BotLeadTerm | null;
  assertManagementSession?: (sessionId: Id, expectedTerm?: BotLeadTermRef) => BotLeadTerm;

  private read<T>(key: string, fallback: T): T { return JSON.parse(this.store.getKv(key)?.value ?? JSON.stringify(fallback)) as T; }
  private saveValue(key: string, value: unknown): void { this.store.setKv(key, JSON.stringify(value)); }
  private root(taskId: Id): Id | null { return managementRoot(id => this.store.getTask(id), taskId)?.id ?? null; }
  private managementPath(taskId: Id): Id[] {
    const path: Id[] = [], seen = new Set<Id>();
    let task = this.store.getTask(taskId);
    while (task && !seen.has(task.id)) { seen.add(task.id); path.push(task.id); task = task.managerTaskId ? this.store.getTask(task.managerTaskId) : undefined; }
    return path;
  }
  private actor(sessionId: Id): Id {
    const s = this.requireSession(sessionId), task = s.taskId ? this.requireTask(s.taskId) : null;
    if (!task || task.archivedAt || task.remote || s.kind !== "main" || s.archivedAt || s.writer === "archived" || !this.root(task.id)) throw new HostError("read_only", "需要有效管理树中的本地主会话。");
    if (task.topicId) this.requireLiveTopic(task.topicId);
    this.assertLeadSession(s, task);
    return task.id;
  }
  private assertLeadSession(session: Session, task: Task): void {
    if (!task.lead && !session.botLeadTerm) return;
    if (isLocalLeadSession(this.store, session)) return;
    if (!this.assertManagementSession) throw new HostError("read_only", "当前主控任期无法校验。");
    this.assertManagementSession(session.id);
  }
  private reader(sessionId: Id): Id {
    const s = this.requireSession(sessionId), task = s.taskId ? this.requireTask(s.taskId) : null;
    if (!task || task.archivedAt || task.remote || s.kind === "sub" || s.archivedAt || s.writer === "archived") throw new HostError("read_only", "需要有效的本地任务会话。");
    return task.id;
  }
  private owner(sessionId: Id, rootTaskId: Id): void {
    const taskId = this.actor(sessionId);
    if (taskId !== rootTaskId || this.root(rootTaskId) !== rootTaskId || !this.requireTask(taskId).lead) throw new HostError("read_only", "只有这张管理树的根主控可以维护和发布共同需求。");
  }
  private context(id: Id, tasks = this.store.listTasks()): SharedContext {
    for (const task of tasks) {
      const value = this.read<SharedContext | null>(CONTEXT_KEY + task.id, null);
      if (value?.id === id) return value;
    }
    throw new HostError("not_found", "共同需求不存在。");
  }
  binding(taskId: Id): TaskContextBinding | null { return this.read<TaskContextBinding | null>(BINDING_KEY + taskId, null); }
  private valid(binding: TaskContextBinding, taskAt = (id: Id) => this.store.getTask(id), liveTopic = (id: Id) => {
    const topic = this.store.getTopic(id);
    return !!topic && !topic.archivedAt;
  }, contextAt = (id: Id) => this.read<SharedContext | null>(CONTEXT_KEY + id, null)): boolean {
    if (binding.invalidatedAt) return false;
    let task = taskAt(binding.taskId);
    if (!task || (task.topicId && !liveTopic(task.topicId))) return false;
    const seen = new Set<Id>();
    let sourceValid = false;
    for (const id of binding.managementPath) {
      if (!task || task.id !== id || !retainsDelivery(task) || seen.has(id)) return false;
      seen.add(id);
      if (task.id === binding.appliedByTaskId) sourceValid = !!task.lead;
      if (!task.managerTaskId) break;
      const manager = taskAt(task.managerTaskId);
      if (!manager?.lead || manager.topicId !== task.topicId || (!task.topicId && manager.workspaceId !== task.workspaceId)) return false;
      task = manager;
    }
    if (!sourceValid || seen.size !== binding.managementPath.length || !task?.lead || task.id !== binding.rootTaskId || task.managerTaskId) return false;
    const context = contextAt(binding.rootTaskId);
    return context?.id === binding.contextId && context.versions.some((v) => v.version === binding.version);
  }
  receipts(sessionId: Id): ContextReceipt[] { return this.read<ContextReceipt[]>(RECEIPTS_KEY + sessionId, []); }
  watch(): void {
    // A transfer followed by a transfer back must not resurrect a notice from the previous ownership period.
    const reconcile = () => {
      const affected: Id[] = [];
      for (const task of this.store.listTasks()) {
        const binding = this.binding(task.id);
        if (binding && !binding.invalidatedAt && !this.valid(binding)) {
          this.saveValue(BINDING_KEY + task.id, { ...binding, invalidatedAt: at() });
          affected.push(task.id);
        }
      }
      for (const taskId of affected) this.changed(taskId);
    };
    this.host.observe((e) => { if (e.type === "task.upserted" || e.type === "topic.upserted") reconcile(); });
    reconcile();
  }
  projectTask(task: Task): Task {
    if (task.archivedAt || task.remote) return task;
    const binding = this.binding(task.id), validBinding = !!binding && this.valid(binding);
    const receipts = validBinding ? this.store.listSessions({ taskId: task.id }).flatMap((session) => this.receipts(session.id)) : [];
    return { ...task, contextHint: projectTaskContextHint({ binding, validBinding, receipts }) };
  }
  projectTasks(tasks: readonly Task[], sessions: readonly Session[]): Task[] {
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const liveTopics = new Set(this.store.listTopics().filter((topic) => !topic.archivedAt).map((topic) => topic.id));
    const sessionsByTask = new Map<Id, Id[]>();
    for (const s of sessions) {
      if (!s.taskId) continue;
      const ids = sessionsByTask.get(s.taskId) ?? [];
      ids.push(s.id);
      sessionsByTask.set(s.taskId, ids);
    }
    const contexts = new Map<Id, SharedContext | null>();
    const contextAt = (id: Id) => {
      if (!contexts.has(id)) contexts.set(id, this.read<SharedContext | null>(CONTEXT_KEY + id, null));
      return contexts.get(id) ?? null;
    };
    return tasks.map((task) => {
      if (task.archivedAt || task.remote) return task;
      const binding = this.binding(task.id), validBinding = !!binding && this.valid(binding, (id) => byId.get(id), (id) => liveTopics.has(id), contextAt);
      const receipts = validBinding ? (sessionsByTask.get(task.id) ?? []).flatMap((id) => this.receipts(id)) : [];
      return { ...task, contextHint: projectTaskContextHint({ binding, validBinding, receipts }) };
    });
  }
  get(taskId: Id): SharedContextView {
    this.requireTask(taskId);
    const binding = this.binding(taskId), rootId = this.root(taskId);
    // Unbound siblings do not acquire a context just because the root has one.
    const context = binding ? this.read<SharedContext | null>(CONTEXT_KEY + binding.rootTaskId, null) : rootId === taskId ? this.read<SharedContext | null>(CONTEXT_KEY + taskId, null) : null;
    return { context, binding, validBinding: !!binding && this.valid(binding), receipts: this.store.listSessions({ taskId }).flatMap((s) => this.receipts(s.id)), prerequisiteResultIds: this.prerequisites(taskId) };
  }
  getForSession(sessionId: Id, taskId?: Id, section?: "required" | "draft" | "history") {
    const ownId = this.reader(sessionId), id = taskId ?? ownId;
    if (id !== ownId && !managesTask(this.host, sessionId, id)) throw new HostError("read_only", "只能读取本任务和明确受管任务的共同需求。");
    const view = this.get(id);
    const binding = view.validBinding ? view.binding : null;
    const isRoot = this.root(id) === id;
    const context = binding || (view.context?.rootTaskId === id && isRoot) ? view.context : null;
    if (!context) return { ...view, context: null };
    const selected = section ?? (binding ? "required" : "draft");
    const versions = selected === "history" ? context.versions : context.versions.filter((v) => selected === "required" && v.version === binding?.version);
    if (id === ownId && binding && versions.some((v) => v.version === binding.version) && !this.deliveredReceipt(sessionId, binding)) {
      this.patchReceipt(sessionId, binding, { deliveredAt: at() });
    }
    const { draft, ...metadata } = context;
    for (const version of versions) recordReferenceRead(this.store, sessionId, "context", `${context.id}/v${version.version}`, version.body);
    // An executor needs its own receipt, not every old conversation's adoption history on every read.
    const receipts = selected === "required" && id === ownId ? this.receipts(sessionId).filter(r => r.requirementId === binding?.id)
      : this.store.listSessions({ taskId: id }).flatMap((s) => this.receipts(s.id));
    return { ...view, context: { ...metadata, versions, ...(selected !== "required" && isRoot ? { draft } : {}) }, receipts };
  }

  /** Section reads are for targeted checks, never proof of having been supplied a complete version. */
  readSection(sessionId: Id, input: { taskId?: Id; section: "outline" | "chapter"; bindingId?: Id; chapter?: number; offset?: number; limit?: number }) {
    const own = this.reader(sessionId), taskId = input.taskId ?? own;
    if (taskId !== own && !managesTask(this.host, sessionId, taskId)) throw new HostError("read_only", "只能读取本任务和明确受管任务的共同需求。");
    const view = this.get(taskId);
    const binding = view.binding;
    const version = view.context?.versions.find(v => v.version === binding?.version);
    if (!binding || !view.validBinding || !version) throw new HostError("read_only", "此任务没有有效的共同需求绑定。");
    const offset = input.offset ?? 0;
    if ((input.section === "chapter" || offset || input.bindingId) && input.bindingId !== binding.id) {
      throw new HostError("conflict", "请用当前目录的 bindingId 读取，换版后先重新获取目录。");
    }
    const basis = { bindingId: binding.id, contextId: binding.contextId, version: binding.version };
    const body = version.body;
    const headings = [...body.matchAll(/^(?:#{1,6}[ \t]+([^\r\n]+)|【([^】\r\n]+)】[ \t]*\r?$)/gm)]
      .map(m => ({ start: m.index, title: textPreview((m[1] ?? m[2]!).trim(), 80) }));
    if (headings[0]?.start !== 0) headings.unshift({ start: 0, title: "正文" });
    const bounds = (index: number) => headings[index + 1]?.start ?? body.length;
    if (input.section === "outline") {
      if (!Number.isSafeInteger(offset) || offset < 0 || offset >= headings.length) throw new HostError("bad_request", "目录位置无效。");
      const chapters = headings.slice(offset, offset + 40).map((h,i) => ({ chapter: offset + i + 1, title: h.title, length: bounds(offset + i) - h.start }));
      const end = offset + chapters.length;
      return { ...basis, chapters, nextOffset: end < headings.length ? end : null };
    }
    const index = (input.chapter ?? 0) - 1, entry = headings[index];
    if (!Number.isInteger(index) || !entry) throw new HostError("bad_request", "请填写目录中对应的 chapter 编号。");
    const page = textPage(body.slice(entry.start, bounds(index)), offset, input.limit);
    recordReferenceRead(this.store, sessionId, "context", `${binding.contextId}/v${binding.version}/${index + 1}`, page.text);
    return { ...basis, chapter: index + 1, ...page };
  }
  save(sessionId: Id, input: ContextSaveInput): SharedContext {
    this.owner(sessionId, input.rootTaskId);
    if (typeof input.title !== "string" || !input.title.trim() || input.title.length > 200 || typeof input.body !== "string" || !input.body.trim() || input.body.length > 100_000 || typeof input.changeNote !== "string" || !input.changeNote.trim() || input.changeNote.length > 10_000 || !Array.isArray(input.sources) || !input.sources.length || input.sources.length > 100 || input.sources.some((s) => !s || !["user_requirement", "lead_agreement", "suggestion"].includes(s.kind) || typeof s.source !== "string" || !s.source.trim() || s.source.length > 4000)) throw new HostError("bad_request", "请提供标题、正文、变更说明和有效来源性质（用户明确要求、主控约定或建议）。");
    let next!: SharedContext;
    this.store.transaction(() => {
      const current = this.read<SharedContext | null>(CONTEXT_KEY + input.rootTaskId, null);
      if (!Number.isInteger(input.baseRevision) || input.baseRevision !== (current?.revision ?? 0)) throw new HostError("conflict", "共同需求已变化，请重新读取并合并草稿。");
      next = { id: current?.id ?? newId("context"), rootTaskId: input.rootTaskId, title: input.title.trim(), revision: (current?.revision ?? 0) + 1, currentVersion: current?.currentVersion ?? null, versions: current?.versions ?? [], draft: { body: input.body, changeNote: input.changeNote.trim(), sources: input.sources.map((s) => ({ kind: s.kind, source: s.source.trim() })) } };
      this.saveValue(CONTEXT_KEY + input.rootTaskId, next);
    });
    this.changed(input.rootTaskId);
    return next;
  }
  publishVersion(sessionId: Id, contextId: Id, baseRevision: number): SharedContext {
    let next!: SharedContext;
    this.store.transaction(() => {
      const current = this.context(contextId);
      this.owner(sessionId, current.rootTaskId);
      if (!Number.isInteger(baseRevision) || current.revision !== baseRevision) throw new HostError("conflict", "共同需求已变化，请重新读取草稿后发布。");
      const version = (current.currentVersion ?? 0) + 1;
      next = { ...current, revision: current.revision + 1, currentVersion: version, versions: [...current.versions, { ...current.draft, version, publishedAt: at(), publishedBySessionId: sessionId }] };
      this.saveValue(CONTEXT_KEY + current.rootTaskId, next);
    });
    this.changed(next.rootTaskId);
    return next;
  }
  apply(sessionId: Id, input: ContextApplyInput): TaskContextBinding[] {
    const actorId = this.actor(sessionId), context = this.context(input.contextId);
    if (!this.requireTask(actorId).lead || this.root(actorId) !== context.rootTaskId || !Array.isArray(input.taskIds) || !input.taskIds.length || input.taskIds.length > 200 || !context.versions.some((v) => v.version === input.version)) throw new HostError("bad_request", "请选择已发布版本和明确受影响的受管任务。");
    const bindings: TaskContextBinding[] = [];
    this.store.transaction(() => {
      const evaluation=this.prerequisiteEvaluation();
      const selected=new Set(input.taskIds);
      for (const taskId of new Set(input.taskIds)) {
        const task = this.requireTask(taskId);
        if (!managesTask(this.host, sessionId, taskId) || this.root(taskId) !== context.rootTaskId) throw new HostError("read_only", "不能跨管理树绑定共同需求。");
        if (task.column === "done") throw new HostError("conflict", "已完成任务保留原交付依据；如需升级，请先明确重新开始该任务。");
        // Check both the live dependency graph and the frozen start receipts.
        // Do this before publishing any notification, even when the caller retries.
        const dependencies = new Set(task.topicId ? (this.store.getCanvas(task.topicId)?.edges ?? []).filter(e=>e.kind==="depends" && e.to===taskId).map(e=>e.from) : []);
        for (const resultId of this.prerequisites(taskId)) {
          const owner=evaluation.ownerOf(resultId);
          if (!owner) throw new HostError("conflict","前置交付记录缺失，未更改共同需求。请先核对原任务。");
          dependencies.add(owner.id);
        }
        for (const dependency of dependencies) {
          if (selected.has(dependency)) continue;
          const problem=this.prerequisiteIssue(taskId,dependency,input);
          if (problem) throw new HostError("conflict",problem+" 本次没有更改任何绑定。请先重开受影响的前置任务，统一绑定后按原顺序重新验收。");
        }
        const previous = this.binding(taskId);
        if (previous && same(previous, input) && this.valid(previous)) { bindings.push(previous); continue; }
        const binding: TaskContextBinding = { id: newId("requirement"), taskId, rootTaskId: context.rootTaskId, managementPath: this.managementPath(taskId), contextId: context.id, version: input.version, appliedAt: at(), appliedByTaskId: actorId, appliedBySessionId: sessionId };
        this.saveValue(BINDING_KEY + taskId, binding);
        bindings.push(binding);
      }
    });
    for (const b of bindings) this.changed(b.taskId);
    return bindings;
  }
  adopt(sessionId: Id, basis: ContextBasis): ContextReceipt {
    const taskId = this.reader(sessionId), binding = this.binding(taskId);
    this.assertLeadSession(this.requireSession(sessionId), this.requireTask(taskId));
    if (!binding || !this.valid(binding) || !same(binding, basis)) throw new HostError("conflict", "声明采用的版本不等于任务当前明确要求，或管理归属已变化。");
    const receipt = this.receipts(sessionId).find((r) => r.requirementId === binding.id);
    if (!receipt?.deliveredAt || receipt.taskId !== taskId || receipt.rootTaskId !== binding.rootTaskId) throw new HostError("conflict", "请先用 context_get 读取完整共同需求，再声明采用。");
    return this.patchReceipt(sessionId, binding, { adoptedAt: receipt.adoptedAt ?? at() });
  }
  private versionData(binding: TaskContextBinding): string {
    const context = this.context(binding.contextId), version = context.versions.find((v) => v.version === binding.version)!;
    return JSON.stringify({ contextId: context.id, rootTaskId: context.rootTaskId, ...version });
  }
  taskContext(taskId: Id): string {
    const binding = this.binding(taskId);
    if (!binding) return "";
    if (!this.valid(binding)) return "【共同需求绑定已失效】管理归属已变化；不要应用旧通知，请联系当前主控明确绑定。";
    return this.reference(binding);
  }
  private referenceHeader(binding: TaskContextBinding): string {
    const basis = { contextId: binding.contextId, version: binding.version };
    return `[AMO_SHARED_CONTEXT:${binding.id}]\n共同需求轻量引用。任务要求 v${binding.version}。\n${JSON.stringify(basis)}`;
  }
  private reference(binding: TaskContextBinding, receipt?: ContextReceipt): string {
    const ids = this.prerequisites(binding.taskId);
    const prerequisites = ids.length > 4 ? `前置引用见 task_get({taskId:"${binding.taskId}",section:"prerequisites"})。` : ids.length ? `前置 resultId：${ids.join("、")}。` : "";
    // Keep the binding and the exact frozen prerequisites even after adoption: a newer upstream result may already exist.
    if (receipt?.adoptedAt) return `[AMO_SHARED_CONTEXT:${binding.id}]\n已采用 v${binding.version}，复核用 context_get。${prerequisites}`;
    const instruction = receipt?.deliveredAt ? "本会话已收到正文，核对后用 context_adopt 声明采用。" : "用 context_get 读取本任务冻结的业务要求，核对后用 context_adopt 声明采用。";
    return `${this.referenceHeader(binding)}\n${instruction}${prerequisites}`;
  }
  sessionContext(sessionId: Id): string {
    const s = this.store.getSession(sessionId);
    if (!s?.taskId || s.runtime === "remote") return "";
    const binding = this.binding(s.taskId);
    if (!binding || !this.valid(binding)) return this.taskContext(s.taskId);
    const receipts = this.receipts(sessionId);
    const receipt = receipts.find(r => r.requirementId === binding.id && r.taskId === binding.taskId && r.rootTaskId === binding.rootTaskId);
    const text = this.reference(binding, receipt);
    if (receipt?.notifiedAt || receipt?.deliveredAt) return text;
    const previous = receipts.findLast(r => r.contextId === binding.contextId && r.rootTaskId === binding.rootTaskId && r.taskId === binding.taskId && r.adoptedAt);
    if (!previous || previous.version === binding.version) return text;
    const context = this.read<SharedContext | null>(CONTEXT_KEY + binding.rootTaskId, null);
    const change = context?.versions.find(v => v.version === binding.version)?.changeNote;
    // The publisher's note describes this release, not necessarily the entire diff from an older or rolled-back basis.
    return change ? `${text}\n上次采用 v${previous.version}。本版变更说明（仅供参考）${JSON.stringify(textPreview(change, 160))}` : text;
  }
  /** Native Goals need the frozen body once as well; a fork has its own provision receipt, like an ordinary session. */
  goalContext(sessionId: Id): string {
    const s = this.store.getSession(sessionId), binding = s?.taskId ? this.binding(s.taskId) : null;
    return s && s.runtime !== "remote" && binding && this.valid(binding) && !this.deliveredReceipt(sessionId, binding) ? this.taskContext(binding.taskId) : "";
  }
  private deliveredReceipt(sessionId: Id, binding: TaskContextBinding): ContextReceipt | undefined {
    return this.receipts(sessionId).find((r) => r.requirementId === binding.id && r.taskId === binding.taskId && r.rootTaskId === binding.rootTaskId && r.deliveredAt);
  }
  pendingNotifications(sessionId: Id): Array<{ id: Id; text: string }> {
    const s = this.store.getSession(sessionId), binding = s?.taskId ? this.binding(s.taskId) : null;
    if (!s || s.kind !== "main" || s.archivedAt || s.writer === "archived" || !binding || !this.valid(binding) || this.receipts(sessionId).some((r) => r.requirementId === binding.id && (r.notifiedAt || r.deliveredAt))) return [];
    return [{ id: `i-context-${binding.id}-${sessionId}`, text: this.sessionContext(sessionId) }];
  }
  markQueued(sessionId: Id, notificationId: Id): void {
    const s = this.store.getSession(sessionId), b = s?.taskId ? this.binding(s.taskId) : null;
    if (b && this.valid(b) && notificationId === `i-context-${b.id}-${sessionId}`) {
      const old = this.receipts(sessionId).find((r) => r.requirementId === b.id);
      this.patchReceipt(sessionId, b, { queuedAt: old?.queuedAt ?? at() });
    }
  }
  markDelivered(sessionId: Id, text: string): void {
    const s = this.store.getSession(sessionId), b = s?.taskId ? this.binding(s.taskId) : null;
    if (!b || !this.valid(b) || !text.includes(`[AMO_SHARED_CONTEXT:${b.id}]\n`)) return;
    const old = this.receipts(sessionId).find((r) => r.requirementId === b.id);
    // Already frozen inbox rows from earlier Hosts may still deliver the complete immutable version.
    if (!old?.deliveredAt && text.includes("不可变版本数据（完整 JSON）：\n") && text.includes(this.versionData(b))) this.patchReceipt(sessionId, b, { deliveredAt: at() });
    else if (!old?.notifiedAt && !old?.deliveredAt && text.includes(this.referenceHeader(b))) this.patchReceipt(sessionId, b, { notifiedAt: at() });
  }
  validateMessage(sessionId: Id, itemId: Id): boolean {
    const s = this.store.getSession(sessionId), b = s?.taskId ? this.binding(s.taskId) : null;
    const item = this.store.getItem(itemId);
    if (item?.type === "user" && item.delivery === "expired") return false;
    const tokens = item?.type === "user" ? [...item.text.matchAll(/^\[AMO_SHARED_CONTEXT:([^\]]+)\]\r?$/gm)].map((m) => m[1]) : [];
    // Every queued producer carries the same frozen block; stale ordinary relays must not survive a transfer either.
    if (tokens.length && (!b || !this.valid(b) || tokens.some((id) => id !== b.id))) return false;
    if (!itemId.startsWith("i-context-")) return true;
    return !!b && this.valid(b) && itemId === `i-context-${b.id}-${sessionId}`;
  }
  private patchReceipt(sessionId: Id, binding: TaskContextBinding, patch: Partial<ContextReceipt>): ContextReceipt {
    const receipts = this.receipts(sessionId), old = receipts.find((r) => r.requirementId === binding.id);
    const next: ContextReceipt = { contextId: binding.contextId, version: binding.version, requirementId: binding.id, taskId: binding.taskId, rootTaskId: binding.rootTaskId, sessionId, ...old, ...patch };
    if (JSON.stringify(old) === JSON.stringify(next)) return next;
    this.saveValue(RECEIPTS_KEY + sessionId, [...receipts.filter((r) => r.requirementId !== binding.id), next]);
    if (patch.notifiedAt || patch.deliveredAt || patch.adoptedAt) this.changed(binding.taskId);
    return next;
  }
  prerequisites(taskId: Id): Id[] { return this.read<Id[]>(PREREQUISITES_KEY + taskId, []); }
  setPrerequisites(taskId: Id, resultIds: Id[]): void { this.requireTask(taskId); this.saveValue(PREREQUISITES_KEY + taskId, [...new Set(resultIds)]); }
  recordReplacedSession(sessionId: Id, resultIds: readonly Id[]): void {
    if (!this.store.getKv(REPLACED_PREREQUISITES_KEY + sessionId)) this.saveValue(REPLACED_PREREQUISITES_KEY + sessionId, resultIds);
  }
  private assertCurrentSession(sessionId: Id): void {
    if (this.store.getKv(REPLACED_PREREQUISITES_KEY + sessionId)) throw new HostError("conflict", "这段会话保留前置换版前的执行历史，请使用任务当前会话。");
  }
  /**
   * A prerequisite done again and accepted anew (2026-11-17, plans/done/task-dependencies.md): unbound tasks that started on one
   * of its earlier deliveries now name this one, so their own can be accepted (an accepted one shows outdated until
   * redone). Before, they kept the old id, and no delivery of theirs could ever be accepted. A bound task keeps its frozen
   * evidence: its manager restarts it explicitly, as before.
   */
  refreshPrerequisites(taskId: Id, resultId: Id): void {
    const older = new Set(this.results(taskId).map((r) => r.id).filter((id) => id !== resultId));
    if (!older.size) return;
    for (const task of this.store.listTasks()) {
      const ids = this.prerequisites(task.id);
      if (!this.binding(task.id) && ids.some((id) => older.has(id))) this.setPrerequisites(task.id, ids.map((id) => (older.has(id) ? resultId : id)));
    }
  }
  validatePlanBasis(sessionId: Id, basis: ContextBasis): void {
    const actor = this.actor(sessionId), context = this.context(basis.contextId);
    if (!this.requireTask(actor).lead || this.root(actor) !== context.rootTaskId || !context.versions.some((v) => v.version === basis.version)) throw new HostError("read_only", "派工的共同需求必须来自本管理树的已发布版本。");
  }
  /**
   * A dependency may cross management trees, but does not confer management or shared-requirement authority. Unbound
   * work may retain a same-topic prerequisite named by an explicit line or its real frozen start evidence; merely
   * citing another task's result in a submission cannot create that relationship (2026-11-17).
   */
  isPrerequisiteInScope(taskId: Id, prerequisiteTaskId: Id): boolean {
    return this.prerequisiteInScope(taskId, prerequisiteTaskId, this.prerequisiteEvaluation());
  }

  private prerequisiteInScope(taskId: Id, prerequisiteTaskId: Id, evaluation: PrerequisiteEvaluation): boolean {
    const task = evaluation.taskAt(taskId), prerequisite = evaluation.taskAt(prerequisiteTaskId);
    if (!task || !prerequisite || taskId === prerequisiteTaskId || !retainsDelivery(task) || !retainsDelivery(prerequisite)) return false;
    const root = evaluation.rootAt(taskId), prerequisiteRoot = evaluation.rootAt(prerequisiteTaskId);
    if (root && root === prerequisiteRoot) return true;
    if (this.binding(taskId) || !root || !prerequisiteRoot || !task.topicId || task.topicId !== prerequisite.topicId) return false;
    const topic = this.store.getTopic(task.topicId);
    if (!topic || topic.archivedAt) return false;
    if (this.store.getCanvas(task.topicId)?.edges.some((e) => e.kind === "depends" && e.from === prerequisiteTaskId && e.to === taskId)) return true;
    const expected = new Set(this.prerequisites(taskId));
    return evaluation.resultsAt(prerequisiteTaskId).some((r) => expected.has(r.id));
  }
  isPrerequisiteCurrent(taskId: Id, result: TaskResult): boolean {
    const binding = this.binding(taskId);
    if (!binding) return true;
    if (!this.valid(binding)) return false;
    const effective = result.contextResolution?.requiredBasis ?? result.contextBasis;
    return same(binding, effective);
  }
  prerequisiteIssue(taskId:Id, prerequisiteId:Id, required:ContextBasis|null=this.binding(taskId)):string|undefined {
    if (!required) return;
    const prior=this.store.getTask(prerequisiteId);
    if (!prior || this.root(taskId)!==this.root(prerequisiteId)) return;
    const result=this.results(prerequisiteId).at(-1);
    const accepted=prior.column==="done" && result?.state==="accepted";
    const basis=accepted ? result.contextResolution?.requiredBasis ?? result.contextBasis : this.binding(prerequisiteId);
    if (same(required,basis) || !accepted && !basis) return;
    return "前置任务「"+prior.title.slice(0,60)+"」"+(accepted ? "已按原要求验收" : "仍使用旧版要求")+"，尚未按共同需求 v"+required.version+" 验收。";
  }
  /** Resolve the latest acceptable deliveries of the same prerequisite tasks, including non-canvas plans. */
  startPrerequisites(taskId: Id): Id[] | null {
    const binding = this.binding(taskId);
    if (!binding) return null; // Old unbound tasks keep their existing entry behavior.
    if (!this.valid(binding)) throw new HostError("conflict", "共同需求归属已变化，请由当前主控重新明确绑定后启动。");
    const task = this.requireTask(taskId);
    const dependencyIds = task.topicId ? (this.store.getCanvas(task.topicId)?.edges ?? []).filter((e) => e.kind === "depends" && e.to === taskId).map((e) => e.from) : [];
    // Plans outside a topic have no canvas edges; their persisted start evidence still defines prerequisites.
    for (const id of this.prerequisites(taskId)) {
      const owner = this.store.listTasks().find((t) => this.results(t.id).some((r) => r.id === id));
      if (!owner) throw new HostError("conflict", "前置交付依据不存在，不能启动依赖任务。");
      dependencyIds.push(owner.id);
    }
    const resultIds: Id[] = [];
    for (const id of new Set(dependencyIds)) {
      const dependency = this.store.getTask(id), result = dependency ? this.results(id).at(-1) : undefined;
      if (!dependency || !retainsDelivery(dependency) || dependency.column !== "done" || !result || result.state !== "accepted" || result.managerTaskId !== (dependency.managerTaskId ?? null) || !this.isPrerequisiteInScope(taskId, id) || !this.isResultCurrent(id, result) || !this.isPrerequisiteCurrent(taskId, result)) throw new HostError("conflict", "前置任务尚无归属及需求版本有效的已验收交付，不能启动依赖任务。");
      resultIds.push(result.id);
    }
    return resultIds;
  }

  /** Also used by direct/manual runtime entry, so the queued-plan scheduler is not a bypassable gate. */
  assertStartable(taskId: Id, freeze = false, sessionId?: Id): void {
    if (sessionId) this.assertCurrentSession(sessionId);
    const resultIds = this.startPrerequisites(taskId);
    if (!resultIds) return;
    if (freeze) this.setPrerequisites(taskId, resultIds);
    else if (this.prerequisites(taskId).some((id) => !resultIds.includes(id))) throw new HostError("conflict", "启动时的前置交付依据已失效，请由主控安排重新开始并核对前置结果。");
  }
  private results(taskId: Id): TaskResult[] { return taskResults(this.store, taskId); }

  private prerequisiteEvaluation(): PrerequisiteEvaluation {
    let taskRows: Task[] | undefined;
    const tasks = () => taskRows ??= this.store.listTasks();
    let byId: Map<Id, Task> | undefined;
    let owners: Map<Id, Task> | undefined;
    const roots = new Map<Id, Id | null>(), results = new Map<Id, TaskResult[]>(), contexts = new Map<Id, SharedContext>();
    const resultsAt = (id: Id) => {
      let records = results.get(id);
      if (!records) {
        records = this.results(id);
        results.set(id, records);
      }
      return records;
    };
    return {
      taskAt(id) {
        byId ??= new Map(tasks().map((task) => [task.id, task]));
        return byId.get(id);
      },
      rootAt(id) {
        if (!roots.has(id)) roots.set(id, managementRoot(tasks(), id, { includeCompletedArchives: true })?.id ?? null);
        return roots.get(id) ?? null;
      },
      contextAt: (id) => {
        let context = contexts.get(id);
        if (!context) {
          context = this.context(id, tasks());
          contexts.set(id, context);
        }
        return context;
      },
      resultsAt,
      ownerOf(id) {
        if (!owners) {
          owners = new Map();
          for (const task of tasks()) for (const result of resultsAt(task.id)) {
            if (!owners.has(result.id)) owners.set(result.id, task);
          }
        }
        return owners.get(id);
      },
      current: new Map(),
    };
  }

  /** Reuse evidence within one synchronous check. The next request must see any review or ownership changes. */
  acceptedPrerequisiteCheck(): AcceptedPrerequisiteCheck {
    const evaluation = this.prerequisiteEvaluation();
    return (dependentId, prerequisiteId) => {
      const dep = evaluation.taskAt(prerequisiteId);
      if (!dep || !retainsDelivery(dep) || dep.column !== "done") return undefined;
      const result = evaluation.resultsAt(dep.id).at(-1);
      if (result?.state !== "accepted" || result.managerTaskId !== (dep.managerTaskId ?? null)) return undefined;
      return this.prerequisiteInScope(dependentId, dep.id, evaluation)
        && this.validateResult(dep.id, result, evaluation, new Set())
        && this.isPrerequisiteCurrent(dependentId, result) ? result : undefined;
    };
  }

  captureBasis(sessionId: Id, input: ContextSubmissionInput = {}): Pick<TaskResult, "contextBasis" | "prerequisiteResultIds" | "contextMismatch"> {
    this.assertCurrentSession(sessionId);
    const taskId = this.reader(sessionId), binding = this.binding(taskId);
    const adoptedReceipts = this.receipts(sessionId).filter((r) => r.adoptedAt && r.taskId === taskId);
    const adopted = adoptedReceipts.find((r) => r.requirementId === binding?.id) ?? adoptedReceipts.sort((a, b) => b.adoptedAt!.localeCompare(a.adoptedAt!) || (b.deliveredAt ?? "").localeCompare(a.deliveredAt ?? "") || a.requirementId.localeCompare(b.requirementId))[0];
    const basis = input.contextBasis ?? (adopted ? { contextId: adopted.contextId, version: adopted.version } : undefined);
    if (basis && (!Number.isInteger(basis.version) || basis.version < 1 || typeof basis.contextId !== "string")) throw new HostError("bad_request", "交付依据版本无效。");
    if (input.prerequisiteResultIds && (!Array.isArray(input.prerequisiteResultIds) || input.prerequisiteResultIds.some((id) => typeof id !== "string") || input.prerequisiteResultIds.length > 200)) throw new HostError("bad_request", "前置交付依据必须是 resultId 列表。");
    const ids = input.prerequisiteResultIds ?? this.prerequisites(taskId);
    const result = { ...(basis ? { contextBasis: basis } : {}), ...(ids.length ? { prerequisiteResultIds: [...new Set(ids)] } : {}) };
    const issues = this.issues(taskId, { ...result, sessionId });
    return { ...result, ...(issues.length ? { contextMismatch: issues.join("；") } : {}) };
  }
  private issues(taskId: Id, result: Pick<TaskResult, "contextBasis" | "prerequisiteResultIds"> & Partial<Pick<TaskResult, "sessionId">>): string[] {
    const binding = this.binding(taskId), issues: string[] = [];
    if (binding && !this.valid(binding)) issues.push("共同需求绑定的管理归属已失效");
    if (!same(binding, result.contextBasis)) issues.push("实际交付版本与任务要求版本不一致");
    const problem = this.basisProblem(taskId, result.sessionId, result.contextBasis);
    if (problem) issues.push(problem);
    if (binding && result.sessionId && !this.receipts(result.sessionId).some((r) => r.adoptedAt && same(r, result.contextBasis))) issues.push("执行会话尚未声明采用实际交付依据版本");
    const expected = this.prerequisites(taskId), actual = result.prerequisiteResultIds ?? [];
    if (expected.some((id) => !actual.includes(id))) issues.push("缺少启动时要求的前置 resultId");
    for (const id of actual) {
      const owner = this.store.listTasks().find((t) => this.results(t.id).some((r) => r.id === id));
      const latest = owner ? this.results(owner.id).at(-1) : undefined;
      if (!owner || !retainsDelivery(owner) || owner.column !== "done" || latest?.id !== id || latest.managerTaskId !== (owner.managerTaskId ?? null) || latest.state !== "accepted" || !this.isResultCurrent(owner.id, latest) || !this.isPrerequisiteCurrent(taskId, latest) || !this.isPrerequisiteInScope(taskId, owner.id)) issues.push(`前置交付 ${id} 已失效或不属于有效依赖范围`);
    }
    return issues;
  }
  /** Existence and actual provision are authorization facts, never a reviewer's waivable version difference. */
  private basisProblem(taskId: Id, sessionId: Id | undefined, basis: ContextBasis | undefined, evaluation?: PrerequisiteEvaluation): string | null {
    if (!basis) return this.binding(taskId) ? "缺少可核验的实际需求版本依据" : null;
    let context: SharedContext;
    try { context = evaluation ? evaluation.contextAt(basis.contextId) : this.context(basis.contextId); } catch { return "实际需求版本不存在"; }
    if (!context.versions.some((v) => v.version === basis.version)) return "实际需求版本不存在";
    if (context.rootTaskId !== (evaluation ? evaluation.rootAt(taskId) : this.root(taskId))) return "实际需求版本来源不属于当前管理树";
    if (!sessionId || this.store.getSession(sessionId)?.taskId !== taskId || !this.receipts(sessionId).some((r) => r.sessionId === sessionId && r.taskId === taskId && r.rootTaskId === context.rootTaskId && r.deliveredAt && same(r, basis))) return "实际需求版本从未向该任务的交付会话提供";
    return null;
  }
  isResultCurrent(taskId: Id, result: TaskResult): boolean {
    return this.validateResult(taskId, result, this.prerequisiteEvaluation(), new Set());
  }

  staleDeliveries(results: readonly TaskResult[]): Id[] {
    const latest = new Map(results.map(result => [result.taskId, result]));
    const evaluation = this.prerequisiteEvaluation();
    return [...latest.values()].filter(r => (r.state === "accepted" || r.state === "submitted" || r.state === "delivered") &&
      !this.validateResult(r.taskId, r, evaluation, new Set())).map(r => r.id);
  }

  private validateResult(taskId: Id, result: TaskResult, evaluation: PrerequisiteEvaluation, seen: ReadonlySet<Id>): boolean {
    if (seen.has(taskId)) return false;
    if (evaluation.current.get(result) === taskId) return true;
    const binding = this.binding(taskId);
    if (binding && !this.valid(binding)) return false;
    if (this.basisProblem(taskId, result.sessionId, result.contextBasis, evaluation)) return false;
    const resolved = !!result.contextResolution?.explanation.trim() && same(binding, result.contextResolution.requiredBasis);
    if (!same(binding, result.contextBasis) && !resolved) return false;
    const ids = result.prerequisiteResultIds ?? [];
    if (this.prerequisites(taskId).some((id) => !ids.includes(id))) return false;
    const path = new Set(seen).add(taskId);
    for (const id of ids) {
      const owner = evaluation.ownerOf(id);
      const latest = owner ? evaluation.resultsAt(owner.id).at(-1) : undefined;
      if (!owner || !retainsDelivery(owner) || owner.column !== "done" || latest?.id !== id || latest.state !== "accepted" || latest.managerTaskId !== (owner.managerTaskId ?? null) || !this.prerequisiteInScope(taskId, owner.id, evaluation) || !this.validateResult(owner.id, latest, evaluation, path) || (!this.isPrerequisiteCurrent(taskId, latest) && !resolved)) return false;
    }
    // In a legacy cycle, rejection can depend on the current path. Reuse only fully validated results.
    evaluation.current.set(result, taskId);
    return true;
  }
  assertAcceptable(taskId: Id, result: TaskResult, explanation?: string): ContextResolution | undefined {
    const problem = this.basisProblem(taskId, result.sessionId, result.contextBasis);
    if (problem) throw new HostError("conflict", `${problem}，不能通过 contextExplanation 豁免。请提供真实且已向本任务会话提供的已发布版本依据。`);
    const issues = this.issues(taskId, result);
    if (!issues.length) return undefined;
    const expected = this.prerequisites(taskId), actual = result.prerequisiteResultIds ?? [];
    if (expected.some((id) => !actual.includes(id))) throw new HostError("conflict", "缺少真实启动所需的前置 resultId，不能通过版本差异说明接受。");
    for (const id of actual) {
      const owner = this.store.listTasks().find((t) => this.results(t.id).some((r) => r.id === id));
      const latest = owner ? this.results(owner.id).at(-1) : undefined;
      if (!owner || !retainsDelivery(owner) || owner.column !== "done" || latest?.id !== id || latest.state !== "accepted" || latest.managerTaskId !== (owner.managerTaskId ?? null) || !this.isPrerequisiteInScope(taskId, owner.id) || !this.isResultCurrent(owner.id, latest)) throw new HostError("conflict", `前置交付 ${id} 不是有效依赖范围内的有效已验收结果，不能通过差异说明接受。`);
    }
    if (typeof explanation !== "string" || !explanation.trim() || explanation.length > 10_000) throw new HostError("conflict", `${issues.join("；")}。请退回更新、明确调整任务要求版本，或提供 contextExplanation 说明差异不影响接受。`);
    const binding = this.binding(taskId);
    // Ownership cannot be waived as a content difference.
    if (binding && !this.valid(binding)) throw new HostError("conflict", "管理归属失效不能通过差异说明接受，请先重新绑定。");
    return { explanation: explanation.trim(), ...(binding ? { requiredBasis: { contextId: binding.contextId, version: binding.version } } : {}) };
  }
  private changed(taskId: Id): void { this.publish({ type: "task.upserted", task: this.requireTask(taskId) }); }
}
