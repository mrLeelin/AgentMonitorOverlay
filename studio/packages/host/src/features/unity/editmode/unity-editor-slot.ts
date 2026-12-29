import { discoverTests, checkChanges, type Change } from "./discovery.js";
import { installCommands, journalKey, resumeInjection, planInjection, stagingFile, verifyDestination, type Injection } from "./injection.js";
import { EditorPermits } from "./permit.js";
import { editorConflicts, editorLocks } from "./editor-resources.js";
import { editorInstance } from "../../unityproject/unity-project.js";
import { probeEditor, type EditorAvailability } from "./editor-idle.js";
import { importCommands } from "./prepare.js";
import { commandTimes, compilePath, compileTime, inputReader, publishInputs, observedRun, revokeInputs, evidencePath, planDigest } from "./exchange.js";
import { freezeSamples, type Planned } from "../../verification/samples.js";
import type { PhaseTimes } from "../../verification/editor-usage.js";
import { randomUUID } from "node:crypto";
import { localGit } from "../../checkout/snapshot.js";
import { relative } from "node:path";
import { editorProject, hasUnityEditorProject, taskProjects } from "../project.js";
import type { Id, UnityConsoleRun } from "@amo-studio/protocol";
import type { unityRoute } from "../acceptance-settings.js";
import { foregroundRuns, type ForegroundRoute } from "../foreground.js";
import { HostError } from "../../../core/shared.js";
import { pluginAccepting, pluginEnabled } from "../../../plugins/ports.js";
import type { Store } from "../../../store/store.js";
import { checkAdvice, DIAGNOSIS_MS, holdAdvice, HOLD_REPORT_MS, HOLD_WARNING_MS, STAGE_LABEL, type EditorCheck, type EditorProgress, type EditorStage, type TestOutcome } from "./policy.js";
import { editModeCommands } from "./unity-editmode.js";
import { resourceCaller } from "../../verification/resource-caller.js";
import { ResourceQueue, type QueueHost, type QueueTicket } from "../../verification/resource-queue.js";
import { sameScope, type Receipt, type ReuseScope, type Run, type Sample } from "../../verification/resource-receipts.js";

// Keep the existing storage and message namespace. Older pending offers are still validated by Host.
const QUEUE_KEY = "unity-editor-slots";
const RECOVERY_KEY = "unity-editor-recovery";
const backgroundOnly = "此任务选择了后台验收，未申请原工程 Editor。请用 team_unity_verification 核对本次候选，不要自行切换验收方式。";
export const UNITY_PROVIDER = "unity-editor";
type Preparation = { acceptance?: ForegroundRoute; checkIdle?: boolean; sameDisplayReason?: string; injection?: Injection; plannedSamples?: Planned[]; changes?: Change[]; testMethod?: string; purpose?: "compile" | "inspect"; reuseScope?: ReuseScope };
type Options = Preparation & { preferReuse?: boolean; newTest?: { targetFile: string; sha256: string }; targetFile?: string; outcome?: TestOutcome; stage?: EditorStage; inspectionId?: string; runId?: string; samples?: Sample[] };
type EditorState = Preparation & Partial<ReturnType<typeof editorLocks>> & {
  waitForEditor?: boolean;
  initial?: string; initialContext?: string; timings?: PhaseTimes; observations?: Sample[];
  run?: Run; check?: EditorCheck; reminded?: boolean;
  holdWarning?: boolean; holdReport?: boolean; yieldWarning?: boolean; progress?: EditorProgress;
};
type Ticket = QueueTicket & EditorState;
type Action = "discover" | "begin" | "status" | "acquire" | "progress" | "result" | "retest" | "release" | "cancel" | "confirm" | "reuse";

export const UNITY_EDITOR_GUIDANCE = [
  "打包验证（Addressables、AssetBundle、播放器）只允许在前台进行，含测试或辅助方法间接调用。先核对前台权限、原工程版本和输出隔离，再用 unity_editor_slot 申请已有 EditMode 用例。无法满足时报告阻塞，不提交后台或改道重试。",
  "如有 team_unity_verification，可先用 action=plan 申明 checks。逻辑预检仅适用于可信、无副作用、无 Unity 依赖的 C# 静态方法。logic.sources 填相对源码，logic.cases 指定 method、args、expected。独立运行返回脚本后逐项核对，不能代替 EditMode 或正式验收。",
  "先用 team_unity_verification(action=plan) 或 status 核对本次验收方式。后台验收由 AMO 管理隔离树，不得占用原工程、绕过排队或自启 Unity。在后台验证本任务未提交文件时，用 snapshotPaths 只列本轮所需改动，资源迁移要列出新旧路径。其他文件沿用 HEAD，不为验收提交或纳入别人的文件。",
  "个人后台只验已提交业务可填 businessSource=head，与 snapshotPaths 二选一。缺少 EditMode 用例时可把单个独立测试写到 Git 根下 UnityTests/EditMode/，用 testSource={file,assemblyReferences} 单独声明，method 填 C# 完整方法名。不要把它放进 snapshotPaths 或原工程 Assets。预检后可带回 testSource.sha256 锁定源码。团队正式交付仍按原流程。",
  "只有前台验收才可借用用户已打开的对应 Editor。仅限短时只读核查、编译和已有 EditMode 测试。原工程未打开、无法核实、播放、暂停或编译时让行。不启动游戏、不停止游戏、不切换 PlayMode、不抢焦点、不登录真实账号、不逐步点击或反复 eval 探查。",
  "先离线核对已有 Test 的隔离性、程序集和依赖，能预编译就先检查。用合成样本调用正式绑定，批量断言并清理。禁止为验收写入 Assets、安装、注入或覆盖原工程文件。无法覆盖的场景要标明，不放宽正式条件。",
  "混合工程先用 unity_editor_slot(action=discover, targetFile=工作区相对业务脚本路径) 定位。原项目可写执行主会话用 acquire 携带完整 testMethod 申请。仅编译或检查已有文件时只填 purpose=compile 或 inspect 及可选 projectPath，不附 changes。排队时做独立工作或结束本轮，唤醒后再次 acquire。canClaim 只表示可重新申请。放弃用 cancel。",
  "动态 UI 优先使用已有参数化用例。acquire 带 reuseScope 和 plannedSamples（至少两组不同 input 和独立 expected，同显需 sameDisplayReason）。核对现场安全后用 begin 绑定版本，执行返回脚本，不能改写正式数据。",
  "仅 acquired 后核对工程、版本、已打开的实例和场景。可使用回执中 editMode.powershell 一次跑测，不另启 Unity。仅编译或短时只读核查用 purpose=compile 或 inspect。",
  "若 inspectionOnly=true，只读核对差异、未保存场景、测试和弹窗，确认安全才用 confirm 携带 inspectionId 并再次 acquire。无法确认时交还并报告。",
  "复查已准备好的同卡用例，acquire 可带 preferReuse=true 和相同的 testMethod、reuseScope、样本。收到 reused 直接使用回执，不占用编辑器。未命中仍按正常流程申请。明确要求复测时不要开启。",
  "同卡复查可用 reuse 携带 testMethod 和 reuseScope（entry、sampleVersion、environment 含编辑器版本及构建目标）。首次 acquire 附同样参数，按脚本输出的 runId 与 testMethod 回报通过，动态绑定由 Host 读取本轮原始实测，使用返回的 samples 原样交付，禁止实测回填预期。正常交还后才能引用 testEvidence.editModeRunId，换版或换入口须复测。",
  "拿到测试结果立即用 result 回报 outcome。通过填 passed，业务失败填 failed，先存证、恢复后 release，再离线排查。现场不安全填 blocked。入口小错或缺证填 retryable，申请 retest，仅 retestGranted=true 时复测一次并再次回报 result。额外排查限 2 分钟，有人等待优先交还。",
  "status 查占用和等待数。占用满 5 分钟检查进展，满 10 分钟用 progress 回报 stage，有人等优先交还。不中断编译或测试，保护未保存现场，不代点弹窗。恢复后 release，本轮结束占用失效。",
].join("");

const discovered = new WeakMap<Store, Map<Id, { scope: string; project: string }>>();
function scopeOf(owner: NonNullable<ReturnType<typeof resourceCaller>>) {
  return JSON.stringify([owner.assignment, owner.task.title, owner.task.description, owner.task.firstMessage]);
}
function rememberTarget(store: Store, sessionId: Id, project: string) {
  const owner = resourceCaller(store, sessionId);
  if (!owner) return;
  let targets = discovered.get(store);
  if (!targets) discovered.set(store, targets = new Map());
  if (targets.size >= 256) targets.delete(targets.keys().next().value!);
  targets.set(sessionId, { scope: scopeOf(owner), project });
}

export function needsEditorDiscovery(store: Store, sessionId: Id) {
  const owner = resourceCaller(store, sessionId);
  try { return !!owner && !hasUnityEditorProject(owner.path, owner.task) && taskProjects(owner.path, owner.task, true).length > 0; }
  catch { return false; }
}

export function canUseUnityEditorSlot(store: Store, sessionId: Id): boolean {
  const owner = resourceCaller(store, sessionId);
  if (!owner) return false;
  if (hasUnityEditorProject(owner.path, owner.task)) return true;
  const target = discovered.get(store)?.get(sessionId);
  if (target?.scope !== scopeOf(owner)) return false;
  try { return editorProject(owner.path, target.project) === target.project; }
  catch { return false; }
}

const discoveryHint = "工程目标尚未确定。需要原项目 Unity 验证时，先用 unity_editor_slot(action=discover, targetFile=工作区相对业务脚本路径) 核对工程。未取得 acquired 不得操作编辑器。";

export function editorAccess(store: Store, sessionId: Id, route?: ForegroundRoute) {
  const session = store.getSession(sessionId);
  const workspace = session && store.getWorkspace(session.workspaceId);
  if (workspace && session?.cwd && relative(workspace.path, session.cwd))
    return { state: "worktree", message: "当前工作树不能借用原项目编辑器。核对完整候选提交，未提交改动需逐项声明本任务的快照路径。保留现场，未经授权不提交。" };
  if (route?.mode === "background" && (canUseUnityEditorSlot(store, sessionId) || needsEditorDiscovery(store, sessionId)))
    return { state: "background", message: "当前设置为后台验收，不能占用原工程。用 team_unity_verification 检查本轮版本和所需的隔离测试。" };
  if (canUseUnityEditorSlot(store, sessionId))
    return { state: "original", tool: "unity_editor_slot", message: "前台验收只借用已打开的对应 Editor。检查、编译或已有 EditMode 用例通过 unity_editor_slot 申请。只有 acquired 后才能操作，完成恢复后 release。正式 PlayMode 和画面要求仍需独立核实，不能用前台回执替代。" };
  if (needsEditorDiscovery(store, sessionId))
    return { state: "discover", tool: "unity_editor_slot", message: discoveryHint };
  return { state: "unavailable", message: "当前会话不符合原项目可写主会话或工程识别条件。请核对权限、任务范围和工程标记，不绕过排队直接运行。" };
}

export class UnityEditorSlots extends ResourceQueue<EditorState, Options> {
  private readonly permits = new EditorPermits();
  private readonly reading = new Map<string, ReturnType<typeof probeEditor>>();
  private readonly probes = new Map<string, { id: string; pid: number; offer?: string; status?: EditorAvailability; misses?: number; at: number; pending?: Promise<void> }>();
  baseline?: (project: string, files: string[]) => string | undefined;
  prepareSnapshots?: (project: string, allowedList: Array<string[] | undefined>) => Promise<{ head: string | null; versions: Array<string | undefined> }>;

  private planDraft(sessionId: Id, options: Options): Options {
    const { newTest: draft, ...rest } = options;
    if (!draft) return options;
    const { testMethod, reuseScope } = options;
    if (!testMethod || !reuseScope) throw new HostError("bad_request", "新增测试须提供完整方法名与版本范围。");
    const owner = this.owner(sessionId);
    const saved = this.host.store.getKv(journalKey(owner.task.id, owner.path, draft.targetFile, testMethod));
    const original: Injection | undefined = saved ? JSON.parse(saved.value) : undefined;
    if (original && editorProject(owner.path, original.project) !== original.project) throw new HostError("conflict", "原工程已变化。");
    const injection = original ? resumeInjection(original, draft.sha256) : planInjection(owner.path, sessionId, draft.targetFile, testMethod, draft.sha256);
    return { ...rest, injection, changes: [...(options.changes ?? []), ...injection.files.map(({ path, before, after, generatedGuid }) => ({ path, before, after, generatedGuid }))] };
  }

  private async prepareVersions(sessionId: Id, action: Action, projectPath: string | undefined, options: Options) {
    const owner = this.owner(sessionId);
    const tickets: Ticket[] = JSON.parse(this.host.store.getKv(QUEUE_KEY)?.value ?? "[]");
    let project = projectPath ? editorProject(owner.path, projectPath) : options.injection?.project;
    const current = tickets.find(t => t.sessionId === sessionId && (!project || project === t.project));
    if (action === "acquire" && !current?.reuseScope && !options.reuseScope) return;
    if (action === "release" && !current?.run?.passed) return;
    project ??= current?.project;
    const files = (current?.changes ?? options.changes)?.map(f => f.path);
    if (!project) {
      const target = discovered.get(this.host.store)?.get(sessionId);
      const candidates = taskProjects(owner.path, owner.task);
      if (candidates.length === 1) project = editorProject(owner.path, candidates[0]);
      else if (target?.scope === scopeOf(owner)) project = editorProject(owner.path, target.project);
    }
    if (!project) return;
    const prepared = await this.prepareSnapshots!(project, files?.length ? [undefined, files] : [undefined]).catch(() => undefined);
    if (action === "acquire" && current?.attemptId && !current.acquired && !this.pendingAttempt(current.attemptId))
      throw new HostError("conflict", "检查期间排队已取消或会话已变化，请核对任务。");
    if (!prepared?.head || !Array.isArray(prepared.versions)) return;
    const { head, versions } = prepared;
    const fileKey = JSON.stringify(files);
    return (path: string, allowed?: string[]) => {
      if (project !== path || (allowed?.length && JSON.stringify(allowed) !== fileKey)) return;
      const version = versions[allowed?.length ? 1 : 0];
      // The worker reads HEAD before computing both snapshots. A checkout can change between those reads.
      if (typeof version !== "string" || !version.startsWith(head + "/")) return;
      return localGit(path, "rev-parse", "--verify", "HEAD^{commit}") === head ? version : undefined;
    };
  }

  /** Missing evidence must not synchronously rescan the project or prevent a safe release. */
  async withPreparedSnapshot<T>(sessionId: Id, action: Action, projectPath: string | undefined, options: Options, run: () => T): Promise<T> {
    if (!this.prepareSnapshots || !["acquire", "begin", "result", "retest", "release", "reuse"].includes(action)) return run();
    return this.usingSnapshot(await this.prepareVersions(sessionId, action, projectPath, options).catch(() => undefined), run);
  }

  // Only install the request's readers for a synchronous queue operation. Other sessions can run during the idle probe.
  private usingSnapshot<T>(read: ((path: string, allowed?: string[]) => string | undefined) | undefined, run: () => T): T {
    const origVersion = this.version;
    const origBaseline = this.baseline;
    this.version = read ?? (() => undefined);
    this.baseline = read ?? (() => undefined);
    try {
      return run();
    } finally {
      this.version = origVersion;
      this.baseline = origBaseline;
    }
  }

  constructor(host: QueueHost, private readonly readRoute: typeof unityRoute) {
    super(host, { provider: UNITY_PROVIDER,
      guide: { version: 14, tool: "unity_editor_slot", text: UNITY_EDITOR_GUIDANCE, applies: canUseUnityEditorSlot, preview: hasUnityEditorProject, worktreeProject: hasUnityEditorProject, legacyReceipts: true,
        discovery: { applies: needsEditorDiscovery, text: discoveryHint, version: 1 } }, label: "编辑器", activity: "verification", queueKey: QUEUE_KEY, recoveryKey: RECOVERY_KEY,
      wakePrefix: "i-unity-editor-slot-", lifetime: "turn", legacyReceipts: true, resolve: editorProject,
      wake: name => `【编辑器排队】已轮到本会话，请在 2 分钟内重新调用 unity_editor_slot(action=acquire) 核实。多工程时请指定对应的 projectPath（${name}）。只有收到 acquired 后才可继续原授权范围的操作，结束恢复后 release。不再需要请 cancel。`,
      queued: "仅做独立准备，避免改动共享工程触发重新编译。可结束本轮等自动唤醒，收到通知后重新 acquire，返回 acquired 前不要操作 Editor。不再需要请 cancel。" });
  }

  routeFor(sessionId: Id): ForegroundRoute | undefined {
    const store = this.host.store, id = store.getSession(sessionId)?.taskId;
    return id ? this.readRoute(store, id) : undefined;
  }

  private storedTickets(): Ticket[] {
    return JSON.parse(this.host.store.getKv(QUEUE_KEY)?.value ?? "[]");
  }

  currentRoute(sessionId: Id, project: string) {
    return this.storedTickets().find(ticket => ticket.sessionId === sessionId && ticket.project === project && !ticket.failure)?.acceptance;
  }

  consoleRuns(): UnityConsoleRun[] {
    return foregroundRuns(this.host.store, this.entries(), this.storedTickets());
  }

  hasAcquiredTickets() { return this.storedTickets().some(ticket => ticket.acquired && !ticket.failure); }

  override retry(failureId: string): void {
    if (!pluginAccepting(this.host.store, "unity")) throw new HostError("read_only", "Unity 验收已停止接单。");
    const session = this.entries().find(entry => entry.failure?.id === failureId)?.sessionId;
    if (session && this.routeFor(session)?.mode === "background") throw new HostError("conflict", backgroundOnly);
    super.retry(failureId);
  }

  protected prepare({ acceptance, checkIdle, testMethod, purpose, reuseScope, plannedSamples, sameDisplayReason, changes, injection }: Options, prior?: Ticket): Preparation {
    // Freeze per project, not per session. A waiting ticket for one project cannot authorize a second.
    if (acceptance) {
      if (prior?.injection || prior?.changes) throw new HostError("conflict", "旧申请包含写入原工程的步骤，请保护现场，先安全交还或取消。");
      if (!prior || prior.failure) {
        if (acceptance.mode !== "foreground") throw new HostError("conflict", backgroundOnly);
      } else {
        if (prior.acceptance && prior.acceptance.source !== acceptance.source) throw new HostError("conflict", "任务归属已变化，先安全交还或取消原申请。");
        acceptance = prior.acceptance ?? { ...acceptance, mode: "foreground", revision: 0 };
      }
    }
    const plan = plannedSamples && freezeSamples(plannedSamples, sameDisplayReason);
    if ((plan || changes) && (!testMethod || !reuseScope)) throw new HostError("bad_request", "输入和改动清单需要同时提供用例与复用范围。");
    if (prior && (plan && prior.sameDisplayReason !== sameDisplayReason || plan && JSON.stringify(plan) !== JSON.stringify(prior.plannedSamples) ||
        changes && JSON.stringify(changes) !== JSON.stringify(prior.changes))) throw new HostError("conflict", "本轮预期和改动清单已冻结。");
    const frozen = { acceptance, checkIdle: acceptance ? true : prior?.checkIdle ?? checkIdle, sameDisplayReason: prior?.sameDisplayReason ?? sameDisplayReason, injection: prior?.injection ?? injection, plannedSamples: prior?.plannedSamples ?? plan, changes: prior?.changes ?? changes };
    if (testMethod && purpose) throw new HostError("bad_request", "测试填 testMethod，单独编译或核查才填 purpose。");
    if (prior && (testMethod || purpose) && (prior.testMethod && prior.testMethod !== testMethod || prior.purpose && prior.purpose !== purpose ||
        reuseScope && !sameScope(prior.reuseScope, reuseScope))) {
      throw new HostError("conflict", "本次排队已绑定其他用例或用途。请先恢复并交还编辑器或取消原排队。");
    }
    if (!testMethod && !purpose) {
      if (prior?.testMethod || prior?.purpose) return { ...frozen, testMethod: prior.testMethod, purpose: prior.purpose, reuseScope: prior.reuseScope };
      if (prior?.acquired || prior?.messageId) return {}; // A pre-test-method ticket can only inspect or release.
      throw new HostError("bad_request", "请先离线准备 EditMode 用例，填写完整 testMethod 再排队。仅编译或短时只读核查可填 purpose=compile 或 inspect。");
    }
    return { ...frozen, testMethod, purpose, reuseScope: reuseScope ?? prior?.reuseScope };
  }

  protected conflicts() { return editorConflicts(); }

  protected operation(holder: Ticket) {
    return holder.purpose ?? (holder.progress?.stage === "compiling" ? "compile" as const : undefined);
  }

  private probeKey(session: string, project: string) { return JSON.stringify([session, project]); }

  private readAvailability(project: string, pid: number) {
    const key = JSON.stringify([project, pid]);
    let reading = this.reading.get(key);
    if (!reading) {
      reading = probeEditor(project, pid).finally(() => this.reading.delete(key));
      this.reading.set(key, reading);
    }
    return reading;
  }

  protected readyReminder(ticket: Ticket, seconds: number) {
    if (!pluginAccepting(this.host.store, "unity")) return;
    if (ticket.checkIdle) return `【编辑器可重新申请】本回合优先保留 ${seconds} 秒，请立即用 unity_editor_slot(action=acquire) 重新核实。只有返回 acquired 后才可以继续。无需使用时请 cancel。`;
  }

  protected deferred(ticket: Ticket) {
    if (!pluginAccepting(this.host.store, "unity")) return { note: "Unity 验收已停止接单。" };
    if (!ticket.checkIdle || !ticket.acceptance && ticket.purpose === "inspect" || !ticket.attemptId) return;
    const { project, sessionId, attemptId: id } = ticket;
    const key = this.probeKey(sessionId, project), last = this.probes.get(key);
    const pid = editorInstance(project);
    if (!ticket.acceptance && pid === undefined && last?.id !== id && !ticket.waitForEditor) return;
    ticket.waitForEditor = true;
    // A refresh does not end the last observed block. Avoid two queue writes
    // per background probe while playback or compilation continues.
    const reason = last?.id === id && last.pid === pid && (ticket.waitReason === "playing" || ticket.waitReason === "compiling" || ticket.waitReason === "refreshing" || ticket.waitReason === "unsaved")
      ? ticket.waitReason : undefined;
    const check = { checking: true, reason, note: "正在确认原工程 Editor 状态，未占用编辑器。结束本轮后等待通知。" };
    if (last?.id === id && last.pid === pid) {
      if (last.pending) return check;
      if (last.offer === ticket.messageId && Date.now() - last.at < 3000) {
        if (last.status === "ready") return;
        if (last.status === "unsaved") return { reason: last.status, note: "原工程有未保存的场景或预制体。等待用户处理，禁止代为保存、丢弃或关闭。" };
        const status = last.status === "playing" ? "正在播放或暂停" : last.status === "refreshing" ? "正在刷新资源" : "正在编译";
        return { reason: last.status, note: status + "，未占用编辑器。结束本轮后，空闲会自动通知重新申请。" };
      }
    }
    for (const [k, p] of this.probes) if (!p.pending && !this.pendingAttempt(p.id)) this.probes.delete(k);
    const probe: NonNullable<typeof last> = { id, pid: pid ?? 0, offer: ticket.messageId, at: Date.now() };
    this.probes.set(key, probe);
    probe.pending = Promise.resolve().then(async () => {
      if (!this.pendingAttempt(id)) return;
      const status = pid ? await this.readAvailability(project, pid) : "unknown";
      if (!this.pendingAttempt(id) || this.probes.get(key) !== probe) return;
      probe.at = Date.now();
      const sameInstance = !!pid && editorInstance(project) === pid;
      // Keep the original wait reason for two more queue polls. Only a fresh ready reply can grant access.
      if (sameInstance && status === "unreachable" && (reason === "compiling" || reason === "refreshing") && (last?.misses ?? 0) < 2) {
        probe.misses = (last?.misses ?? 0) + 1;
        probe.status = reason;
        return;
      }
      probe.status = status === "unreachable" ? "unknown" : status;
      if (probe.status === "unknown" || !sameInstance) {
        probe.status = "unknown";
        this.rejectPending(id, "原工程 Editor 实例、编译或未保存状态无法确认。请核对现有实例和 CLI 后重新申请。");
      }
    }).finally(() => {
      probe.pending = undefined;
      if (this.probes.get(key) === probe && !this.pendingAttempt(id)) this.probes.delete(key);
      if (probe.status && probe.status !== "unknown") this.schedule();
    });
    return check;
  }

  async acquireWhenIdle(sessionId: Id, projectPath: string | undefined, options: Options) {
    if (!pluginAccepting(this.host.store, "unity")) throw new HostError("read_only", "Unity 验收插件已停用或正在收尾。");
    this.checkNewInputs(sessionId, options);
    const turn = () => this.host.store.findItems(sessionId, "turn", { state: "running" }, { newest: true, limit: 1 })[0]?.id;
    const originalTurn = turn();
    // Freeze the same generated file list for the worker and the queue. Grant still checks the on-disk destination.
    if (options.newTest) options = this.planDraft(sessionId, options);
    // A queued request can reclaim its original frozen inputs with just action=acquire.
    const needsSnapshot = !!this.prepareSnapshots && !!(options.reuseScope || this.hasTicket(sessionId));
    // A second scan after the probe can outlast the 3-second ready window on every claim.
    const read = needsSnapshot ? await this.prepareVersions(sessionId, "acquire", projectPath, options) : undefined;
    const claim = (path: string | undefined, inputs?: Options) => {
      if (originalTurn !== turn()) throw new HostError("conflict", "检查期间会话已变化，请核对任务。");
      const run = () => this.request(sessionId, "acquire", path, inputs);
      return needsSnapshot ? this.usingSnapshot(read, run) : run();
    };
    const reply = claim(projectPath, { ...options, checkIdle: true });
    if (reply.state !== "queued" || !("project" in reply)) return reply;
    const probe = this.probes.get(this.probeKey(sessionId, reply.project));
    if (!probe?.pending) return reply;
    await probe.pending;
    if (probe.status === "unknown") throw new HostError("conflict", "原工程 Editor 实例、编译或未保存状态无法确认，未启动测试。请核对现有实例和 Unity CLI。");
    if (!this.pendingAttempt(probe.id)) throw new HostError("conflict", "检查期间排队已取消或会话已变化，请核对任务。");
    return claim(reply.project);
  }

  protected grant(t: Ticket): void {
    const key = this.probeKey(t.sessionId, t.project), probe = this.probes.get(key), locks = editorLocks(t.project);
    if (t.acceptance && (!locks.heldPid || probe?.id !== t.attemptId || probe?.pid !== locks.heldPid || probe.status !== "ready"))
      throw new HostError("conflict", "原工程 Editor 已关闭或实例变化，未取得使用权。");
    this.probes.delete(key);
    Object.assign(t, locks);
    if (t.taskId && t.testMethod) this.receipts.invalidate(t.taskId, t.project, t.testMethod);
  }

  protected released(t: Ticket): Receipt | undefined {
    if (t.acceptance && t.run?.passed) {
      // A missing Editor or a changed owner invalidates a receipt but must never strand the lease.
      try {
        if (!t.heldPid || t.heldPid !== editorInstance(t.project) || this.routeFor(t.sessionId)?.source !== t.acceptance.source) return;
      } catch { return; }
    }
    if (t.run?.passed && t.testMethod && t.reuseScope && t.run.version && t.run.version === this.version?.(t.project)) {
      return { project: t.project, method: t.testMethod, sessionId: t.sessionId, assignment: t.assignment, run: t.run, scope: t.reuseScope };
    }
  }

  protected endedTicket(t: Ticket) {
    this.permits.revoke(t.attemptId);
    if (t.plannedSamples && t.run) revokeInputs(t.project, t.run.id);
  }

  protected usage(t: Ticket) {
    return { progress: t.progress, check: t.check, timings: t.timings, ...(t.acceptance && {
      unity: { id: t.attemptId, source: t.acceptance.source, revision: t.acceptance.revision, operation: t.purpose ?? "editmode" },
    }) };
  }

  private bind(holder: Ticket, retry: boolean) {
    const { project, testMethod, changes = [], plannedSamples: plan } = holder;
    if (!holder.initial || !testMethod || !holder.taskId || holder.check && !retry || holder.run && !retry)
      throw new HostError("conflict", "本轮尚未准备完毕或已启动，禁止重复跑测。");
    const context = this.context(holder.taskId);
    checkChanges(project, changes, "after");
    if (holder.attemptId && changes.some(f => /\.(cs|asmdef|asmref)$/i.test(f.path))) {
      (holder.timings ??= {}).compileMs = compileTime(project, holder.attemptId);
    }
    const version = this.version?.(project);
    const rest = changes.length ? this.baseline?.(project, changes.map(f => f.path)) : version;
    if (!version || rest !== holder.initial || holder.initialContext !== context || retry && version !== holder.run?.version)
      throw new HostError("conflict", "准备后工程或任务依据发生额外变化，请保护现场并重新申请。");
    checkChanges(project, changes, "after");
    if (retry) this.endedTicket(holder);
    else this.permits.revoke(holder.attemptId);
    if (holder.injection) this.host.store.deleteKv(journalKey(holder.taskId, this.owner(holder.sessionId).path, holder.injection.targetFile, testMethod));
    const run = { id: randomUUID(), context, version, sameDisplayReason: holder.sameDisplayReason, planDigest: plan && planDigest(plan) };
    if (plan) publishInputs(project, run.id, testMethod, plan);
    holder.run = run;
    holder.timings = { ...holder.timings, boundAt: holder.timings?.boundAt ?? Date.now() };
  }

  protected nextReminder(t: Ticket): number {
    if (!t.acquired) return Infinity;
    const hold = t.since === undefined || t.holdReport ? Infinity : t.since + (t.holdWarning ? HOLD_REPORT_MS : HOLD_WARNING_MS);
    return Math.min(hold, t.check && !t.reminded ? t.check.resultAt + DIAGNOSIS_MS : Infinity);
  }

  protected reminder(t: Ticket, waiting: number, now: number): string | undefined {
    const hold = holdAdvice(t.since, t.progress, waiting, now);
    const messages: string[] = [];
    if (hold.heldMs !== null && hold.heldMs >= HOLD_REPORT_MS && !t.holdReport) {
      t.holdWarning = t.holdReport = true;
      if (hold.stageRequired) messages.push("已占用编辑器 10 分钟。请立即用 unity_editor_slot(action=progress,stage=当前阶段) 说明进度，可填 compiling、testing、collecting、restoring 或 blocked。");
    } else if (hold.heldMs !== null && hold.heldMs >= HOLD_WARNING_MS && !t.holdWarning) {
      t.holdWarning = true;
      messages.push("已占用编辑器 5 分钟。请检查测试进度，仍在编译或测试时等它完成，分析和改代码放到交还后。");
    }
    if (hold.shouldYield && !t.yieldWarning) {
      t.yieldWarning = true;
      messages.push("已有其他卡等待。请完成正在进行的编译或测试，优先安全交还，不再启动新测试。");
    }
    if (t.check && !t.reminded && now >= t.check.resultAt + DIAGNOSIS_MS) {
      t.reminded = true;
      messages.push("收到首次实测结果已满 2 分钟。请完成正在运行的测试，勿继续现场排查。");
    }
    if (messages.length) return messages.join("") +
      `当前有 ${waiting} 张其他卡等待。保存证据、恢复本次改动后 release，勿强行停止或处理用户未保存的场景。`;
  }

  private matchingReceipt(sessionId: Id, projectPath: string | undefined, options: Options) {
    const { testMethod, reuseScope } = options;
    if (!reuseScope || !testMethod) throw new HostError("bad_request", "请填写同一用例 testMethod 和 reuseScope。");
    const context = this.owner(sessionId);
    const project = editorProject(context.path, projectPath);
    const found = this.receipts.find(context.task.id, r => r.project === project && r.method === testMethod &&
      sameScope(r.scope, reuseScope) && r.run.sameDisplayReason === options.sameDisplayReason && r.run.planDigest === (options.plannedSamples && planDigest(freezeSamples(options.plannedSamples, options.sameDisplayReason))));
    if (!found) return { state: "miss", note: "没有相同环境、样本和入口的测试回执，请按需排队。" };
    try { this.checkReceipt(context.task.id, sessionId, found.run.id, reuseScope.entry); }
    catch (error) {
      if (error instanceof HostError && error.code === "conflict") return { state: "miss", note: error.message };
      throw error;
    }
    return { state: "reused", mode: "EditMode", receipt: { provider: this.provider, runId: found.run.id }, testMethod, runId: found.run.id, version: found.run.version, scope: found.scope, sameDisplayReason: found.run.sameDisplayReason, samples: found.run.samples };
  }

  private checkNewInputs(sessionId: Id, options: Options) {
    const route = this.routeFor(sessionId);
    if (!route) return;
    if (options.changes || options.newTest || options.injection)
      throw new HostError("read_only", "前台验收仅限检查、编译和已有 EditMode 用例，不能安装脚本或写入原工程。请保留现场。");
    if (route.mode !== "foreground" && (!this.hasTicket(sessionId) || options.preferReuse)) throw new HostError("conflict", backgroundOnly);
    return route;
  }

  request(sessionId: Id, action: Action, projectPath?: string, options: Options = {}) {
    if ((action === "acquire" || action === "reuse") && !pluginAccepting(this.host.store, "unity"))
      throw new HostError("read_only", "Unity 验收插件已停用或正在收尾。");
    if (!pluginEnabled(this.host.store, "unity")) throw new HostError("read_only", "Unity 验收插件已停用。");
    if (action === "acquire" && options.purpose && (options.changes || options.newTest || options.injection || options.plannedSamples || options.reuseScope || options.preferReuse))
      throw new HostError("bad_request", "单独检查或编译不接收改动和测试计划。已有测试请移除 purpose 并提供 testMethod。");
    const { testMethod, stage } = options;
    if (options.preferReuse && (action !== "acquire" || options.changes || options.newTest || options.purpose || options.injection || !options.reuseScope || !testMethod))
      throw new HostError("bad_request", "优先复用仅适用于准备好的同卡用例，请提供 testMethod 和 reuseScope。前台验收不允许安装测试。");
    if (action === "acquire") options = { ...options, acceptance: this.checkNewInputs(sessionId, options) };
    if (action === "reuse" && this.routeFor(sessionId)?.mode === "background") throw new HostError("conflict", backgroundOnly);
    let outcome = options.outcome;
    if (action === "acquire" && projectPath && needsEditorDiscovery(this.host.store, sessionId)) {
      const owner = this.owner(sessionId);
      const target = discovered.get(this.host.store)?.get(sessionId);
      if (target?.scope === scopeOf(owner) && editorProject(owner.path, projectPath) !== target.project)
        throw new HostError("conflict", "申请的工程与已确认的业务脚本不一致。");
    }
    if ((action === "acquire" || action === "reuse") && !projectPath && !this.hasTicket(sessionId) && needsEditorDiscovery(this.host.store, sessionId)) {
      const owner = this.owner(sessionId);
      const target = discovered.get(this.host.store)?.get(sessionId);
      if (target?.scope !== scopeOf(owner))
        throw new HostError("conflict", "混合仓库先用 discover 核对本次业务脚本，不能自动选取工程。");
      projectPath = target.project;
    }
    if (action === "acquire" && options.newTest) options = this.planDraft(sessionId, options);
    if (action === "acquire" && options.injection) {
      const owner = this.owner(sessionId);
      const { injection } = options;
      if (projectPath && editorProject(owner.path, projectPath) !== injection.project) throw new HostError("conflict", "目标脚本与编辑器工程不一致。");
      projectPath = injection.project;
    }
    if ((action === "acquire" || action === "reuse") && !projectPath && !this.hasTicket(sessionId)) {
      const owner = this.owner(sessionId);
      const candidates = taskProjects(owner.path, owner.task);
      if (candidates.length === 1) projectPath = candidates[0];
    }
    if (action === "discover") {
      const { path } = this.owner(sessionId);
      if (!options.targetFile) throw new HostError("bad_request", "请从任务差异选择要验证的业务脚本。");
      const acceptance = this.routeFor(sessionId);
      if (!acceptance && testMethod) {
        const owner = this.owner(sessionId);
        const saved = this.host.store.getKv(journalKey(owner.task.id, owner.path, options.targetFile, testMethod));
        if (saved) {
          const original: Injection = JSON.parse(saved.value);
          if (editorProject(path, original.project) !== original.project) throw new HostError("conflict", "原工程已变化。");
          rememberTarget(this.host.store, sessionId, original.project);
          return { state: undefined, kind: "resume", projectPath: original.project, stagingFile: original.staged, sha256: original.files.at(-1)?.after,
            note: "用原 newTest 和原用例重新申请。核对中断现场后只补齐清单缺失文件。" };
        }
      }
      const location = discoverTests(path, options.targetFile, testMethod);
      rememberTarget(this.host.store, sessionId, location.projectPath);
      if (acceptance) {
        const note = acceptance.mode === "background" ? backgroundOnly : "仅可核查已有的 EditMode 入口，不新增测试文件或修改原工程。";
        return location.kind === "create"
          ? { state: undefined, acceptance, projectPath: location.projectPath, target: location.target, kind: "inspect", reason: "未找到已存在的测试程序集。", note }
          : { state: undefined, ...location, acceptance, verify: note };
      }
      return { state: undefined, ...location, inputReader, stagingFile: testMethod && location.kind !== "inspect" ? stagingFile(location.projectPath, sessionId, testMethod) : undefined };
    }
    if (action === "reuse" || options.preferReuse && !this.hasTicket(sessionId)) {
      const receipt = this.matchingReceipt(sessionId, projectPath, options);
      if (action === "reuse" || receipt.state === "reused") return receipt;
    }
    return this.operate(sessionId, action, projectPath, options, (holder, waitingCount, inspect, report) => {
      const { project } = holder, now = Date.now();
      if (["acquire", "begin", "retest"].includes(action) || action === "result" && outcome === "passed") {
        const route = this.routeFor(sessionId);
        if (route && (holder.changes || holder.injection || !holder.heldPid || holder.heldPid !== editorInstance(project) ||
            holder.acceptance && holder.acceptance.source !== route.source))
          throw new HostError("conflict", "本轮的原工程权限或 Editor 实例已变化，请安全交还后重新申请。");
      }
      if (action === "confirm") {
        this.confirm(holder, options.inspectionId);
        return { inspectionOnly: false, note: "现场已确认。再次 acquire 获取本轮测试脚本。" };
      }
      if (inspect) {
        if (action === "result" || action === "retest") throw new HostError("conflict", "请先核对上次异常交还的现场。");
        return { waitingCount, inspectionOnly: true, inspectionId: holder.attemptId,
          note: "上次占用异常结束。本轮仅可只读检查工程差异、未保存场景、测试状态和弹窗，不得编译或跑测。确认安全后用 confirm 携带 inspectionId，不安全时交还并报告，不替他人清理。" };
      }
      if (action === "progress") {
        if (!stage) throw new HostError("bad_request", "请用 stage 说明当前阶段。");
        if (holder.progress?.stage !== stage || holdAdvice(holder.since, holder.progress, waitingCount, now).stageRequired) {
          holder.progress = { stage, at: now };
          ((holder.timings ??= {}).stages ??= {})[stage] ??= now;
          if (holder.since !== undefined && now - holder.since >= HOLD_REPORT_MS) {
            report(`编辑器已占用 ${Math.floor((now - holder.since) / 60_000)} 分钟，当前阶段为${STAGE_LABEL[stage]}。另有 ${waitingCount} 张卡等待。`);
          }
        }
      }
      const hold = holdAdvice(holder.since, holder.progress, waitingCount, now);
      const controlled = !!(holder.plannedSamples || holder.changes);
      if (controlled && action === "acquire" && !holder.initial) {
        if (holder.injection) {
          if (holder.injection.project !== project) throw new HostError("conflict", "测试草稿不属于当前工程。");
          verifyDestination(this.owner(sessionId).path, holder.injection, holder.testMethod!);
        }
        const files = holder.changes ?? [];
        checkChanges(project, files, "before");
        holder.initial = files.length ? this.baseline?.(project, files.map(f => f.path)) : this.version?.(project);
        if (!holder.initial) throw new HostError("conflict", "无法建立完整的测试版本基线，未开始写入。");
        if (holder.injection) {
          const key = journalKey(holder.taskId!, this.owner(sessionId).path, holder.injection.targetFile, holder.testMethod!);
          this.host.store.setKv(key, JSON.stringify(holder.injection));
        }
        holder.initialContext = this.context(holder.taskId!);
        holder.timings = { preparedAt: Date.now() };
      }
      if (action === "begin") {
        if (!controlled || hold.stageRequired || hold.shouldYield || holder.progress && holder.progress.stage !== "compiling")
          throw new HostError("conflict", "本轮不能开始测试，请核对占用、准备清单和现场。");
        this.bind(holder, false);
      }
      if (action === "result") {
        if (!outcome) throw new HostError("bad_request", "请填写本次实测结果。");
        if (!holder.testMethod && (outcome === "passed" || outcome === "retryable")) throw new HostError("bad_request", "仅编译或核查不能记作测试通过或复测。请交还后携带 EditMode 用例重新申请。");
        const check = holder.check;
        if ((controlled || holder.acceptance) && outcome !== "passed" && holder.run && holder.testMethod) {
          try {
            holder.timings = { ...holder.timings, ...commandTimes(project, holder.run.id, holder.testMethod, false) };
          } catch { /* A missing CLI record must not prevent reporting an interruption. */ }
        }
        if (outcome === "passed" && (holder.reuseScope || holder.acceptance) && (!holder.run || options.runId !== holder.run.id || testMethod !== holder.testMethod)) {
          throw new HostError("conflict", "请使用本次 EditMode 实测脚本输出的 runId 和 testMethod 回报结果。");
        }
        if ((controlled || holder.acceptance) && !holder.plannedSamples && holder.run && outcome === "passed" && holder.run.passed === undefined)
          holder.timings = { ...holder.timings, ...commandTimes(project, holder.run.id, holder.testMethod!) };
        if ((controlled || holder.acceptance) && options.samples) throw new HostError("bad_request", "实测值须由本轮测试生成。");
        if (holder.plannedSamples && outcome === "passed" && holder.run && holder.run.passed === undefined) {
          const { samples, commandMs, caseMs } = observedRun(project, holder.run.id, holder.testMethod!, holder.plannedSamples);
          holder.observations = samples;
          holder.timings = { ...holder.timings, commandMs, caseMs };
          if (samples.some(s => s.display !== s.expected)) outcome = "failed";
        }
        if (outcome === "passed" && holder.reuseScope && options.samples &&
            (new Set(options.samples.map(s => s.input)).size < 2 || options.samples.some(s => s.expected !== s.display))) {
          throw new HostError("bad_request", "请核对两组不同输入和完整显示值。实际与预期不符应回报 failed。");
        }
        if (!check) holder.check = { resultAt: now, outcome };
        else if (check.retestAt !== undefined && check.retestResultAt === undefined) {
          check.retestResultAt = now;
          check.retestOutcome = outcome;
        } else if ((check.retestOutcome ?? check.outcome) !== outcome) {
          throw new HostError("conflict", "本次结果已记录。请保留原始结果，只有获准复测后才能回报第二次结果。");
        }
      }
      let retestGranted = false;
      if (action === "retest" && holder.check && !hold.stageRequired && checkAdvice(holder.check, waitingCount, now).canRetest) {
        if (controlled) this.bind(holder, true);
        holder.check.retestAt = now;
        retestGranted = true;
      }
      const taskId = holder.taskId!;
      if (holder.testMethod && (holder.reuseScope || holder.acceptance)) {
        if (!controlled && ((!holder.run && action === "acquire" && !holder.check && !hold.stageRequired && !hold.shouldYield) || retestGranted)) {
          holder.run = { id: randomUUID(), version: holder.reuseScope ? this.version?.(project) : undefined, context: this.context(taskId) };
        }
        if (holder.reuseScope && action === "result" && outcome === "passed" && holder.run && holder.run.passed === undefined) {
          holder.run.passed = !!holder.run.version && holder.run.context === this.context(taskId) && holder.run.version === this.version?.(project);
          if (holder.run.passed) holder.run.samples = holder.observations ?? options.samples;
        }
      }
      if (action === "result" || retestGranted) this.permits.revoke(holder.attemptId);
      const permit = () => {
        const id = holder.attemptId;
        if (!id) throw new HostError("conflict", "旧版占用没有编号，请交还后重新申请。");
        return this.permits.issue(id, () => this.isCurrentHolder(id) && (!holder.acceptance ||
          !!holder.heldPid && holder.heldPid === editorInstance(project) && this.routeFor(sessionId)?.source === holder.acceptance.source));
      };
      const advice = checkAdvice(holder.check, waitingCount, now);
      if (!holder.testMethod && !holder.check) {
        advice.next = holder.purpose ?? "inspect";
        advice.note = "本次仅限" + (holder.purpose === "compile" ? "编译" : "短时只读核查") + "，不启动游戏或逐步探查，完成后立即恢复并交还。功能验证先准备 EditMode 用例。";
      }
      if (!holder.check && holder.progress && holder.progress.stage !== "compiling") {
        advice.next = holder.progress.stage === "blocked" ? "protect" : "finish";
        advice.note = "当前阶段为" + STAGE_LABEL[holder.progress.stage] + "。请勿重复启动，完成已有测试并取证，保护用户现场，安全后交还。";
      }
      if (hold.stageRequired || hold.shouldYield) {
        advice.canRetest = false;
        if (hold.stageRequired) {
          advice.next = "progress";
          advice.note = "已占用满 10 分钟。请用 progress 和 stage 说明当前阶段，已完成可直接回报结果并安全交还。";
        } else if (!holder.check && advice.next !== "protect") {
          advice.next = "finish";
          advice.note = "仅完成已在进行的编译或测试，保存证据并恢复现场。";
        }
        if (hold.shouldYield) advice.note += "有其他卡等待，请优先安全交还，不再开始新测试。";
      }
      if (controlled && !holder.run && !holder.check && advice.next === "run") {
        const compile = action === "acquire" && holder.attemptId && holder.changes?.some(f => /\.(cs|asmdef|asmref)$/i.test(f.path))
          ? importCommands(project, holder.attemptId, compilePath(project, holder.attemptId), holder.changes, permit()) : undefined;
        return { ...hold, ...advice, next: "begin", changes: holder.changes, compile,
          install: holder.injection && action === "acquire" ? installCommands(holder.injection, permit()) : undefined,
          note: holder.acceptance ? "核对已打开的实例、未保存内容、弹窗和活动测试。确认可安全运行已有用例后调用 begin，不能写入或安装测试。"
            : "核对实例、未保存内容、弹窗和活动测试。仅按清单写入，新增测试执行 install 一次。安装失败或中断时禁止重跑旧脚本，现场安全后 release，由原任务重新 discover 并 acquire 续装。写完执行返回的 compile 脚本一次（如有）。确认本次导入、编译和用例可见后调用 begin。" };
      }
      return { ...hold, ...advice,
        ...(holder.acceptance && action === "acquire" && holder.attemptId && advice.next === "compile" && {
          compile: importCommands(project, holder.attemptId, compilePath(project, holder.attemptId), [], permit(), holder.heldPid ?? undefined),
          note: "先核对现有场景、未保存内容、活动测试和弹窗。确认安全后仅运行本轮 compile 脚本一次，核对结果后交还。不启动游戏。",
        }),
        ...(holder.observations && { samples: holder.observations, sameDisplayReason: holder.sameDisplayReason, outcome: holder.check?.retestOutcome ?? holder.check?.outcome }),
        ...(holder.run?.passed === false && { reuseReason: "版本或任务依据已变化，无法复用。" }), ...(action === "retest" && { retestGranted }),
        ...(holder.reuseScope && { reusableAfterRelease: !!holder.run?.passed }),
        ...(holder.testMethod && !hold.stageRequired && !hold.shouldYield && (advice.next === "run" && (controlled ? action === "begin" : action === "acquire") || retestGranted) && {
          editMode: editModeCommands(project, holder.testMethod, holder.check && holder.check.resultAt + DIAGNOSIS_MS, holder.run?.id,
            (controlled || holder.acceptance) && holder.run ? evidencePath(project, holder.run.id) : undefined, !!holder.plannedSamples, permit(),
            holder.acceptance ? holder.heldPid ?? undefined : undefined),
        }) };
    });
  }
}
