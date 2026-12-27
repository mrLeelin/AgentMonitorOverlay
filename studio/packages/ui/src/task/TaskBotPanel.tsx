import { useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { isCommon, type BotDeliveryStat, type BotLeadControlInput, type BotProjectNote, type Id, type ModelProfile, type Session, type StudioBot, type Task, type Workspace } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { capabilityChoices } from "../bots/CapabilityChips.js";
import { TaskReminder } from "../bots/TaskReminder.js";
import { BotAvatar } from "../bots/BotAvatar.js";
import { botSource, joinBotDrop } from "../bots/botDrag.js";
import type { LeadDirectory } from "../bots/LeadAppointment.js";
import { LeadHistory, LegacyLeadBindingDialog, ReplaceLeadDialog } from "../bots/LeadLifecycle.js";
import { leadRunLabel, localLeadSession } from "../bots/LeadWorkflow.js";
import { IconClock, IconPause, IconPeople, IconPlus } from "../chat/icons.js";
import { ActionMenu } from "../lib/ActionMenu.js";
import { Modal } from "../lib/Modal.js";
import { TaskModelPill } from "../lib/TaskModels.js";
import type { TaskModelBadge } from "../lib/task-models.js";
import { COLUMN_NAMES, SESSION_LOOK } from "../lib/status.js";
import { HolderSwitchDialog } from "./HolderTag.js";
import { botResponsibleTasks, executionHolder, holderOriginSummary, holderSwitchBlock, projectRecord } from "./holder.js";
import { LeadProgressPanel } from "./LeadProgress.js";
import type { RootDeliveryHook } from "./RootDeliveryReview.js";
import "./task-bot-panel.css";

const BLOCKER = {
  turn: "等待当前回合结束",
  "background-command": "等待后台命令结束",
  terminal: "等待收回终端",
  approval: "有原生审批或提问待处理",
  "unsent-message": "有未发送的消息",
} as const;

const errorText = (err: unknown) => err instanceof HostApiError || err instanceof Error ? err.message : String(err);

function formatShortTime(ts?: string | null): string {
  if (!ts) return "";
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  return sameDay
    ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : `${date.getMonth() + 1}/${date.getDate()} ${date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

function ProjectNoteModal({ link, bot, workspaceName, workspaceId, onClose }: { link: HostLink; bot: StudioBot; workspaceName: string; workspaceId: Id; onClose(): void }) {
  const titleId = useId();
  const [error, setError] = useState("");
  const [note] = useLiveResource<{ text: string } | null>({
    initial: null,
    load: () => { setError(""); return call(link, "GET /api/bots/:id/project-notes/:workspaceId", { id: bot.id, workspaceId }); },
    onError: (err) => setError(errorText(err)),
    reloadOn: (event) => event.type === "bot-files.changed",
    reloadDelay: 150,
  }, [link.url, link.token, bot.id, workspaceId]);
  return (
    <Modal labelledBy={titleId} className="tbp-note-modal" testId="task-bot-note-modal" onClose={onClose}>
      <h2 id={titleId} className="modal-title">{bot.name} · {workspaceName} 工程笔记</h2>
      <p className="side-note">开工时自动带入此工程笔记；仅已验收的交付经验会写入这里。</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      {!error && !note && <p className="side-note" role="status">正在读取工程笔记…</p>}
      {note && <pre className="tbp-note-pre">{note.text || "（当前笔记为空）"}</pre>}
      <div className="lead-actions">
        <button type="button" className="btn-ghost" onClick={onClose}>关闭</button>
      </div>
    </Modal>
  );
}

function MemberInfo({ bot, name, onOpen }: {
  bot: StudioBot | undefined; name: string; onOpen: ((id: Id) => void) | undefined;
}) {
  const content = <>
    <BotAvatar botId={bot?.id} name={name} avatar={bot?.avatar} size={28} />
    <span className="tbp-quick-info">
      <strong>{name}</strong>
      <span title={bot?.purpose}>{bot ? bot.purpose || "未填写职责" : "当前不可用"}</span>
    </span>
    <span className="tbp-pill">协作</span>
  </>;
  if (!bot || !onOpen) return content;
  const label = `打开 ${name} 的工位`;
  return <button type="button" className="tbp-member-open" aria-label={label} title={label} onClick={() => onOpen(bot.id)}>{content}</button>;
}

/**
 * Unified task sidebar「机器人」panel (2026-12-16, plans/task-bot-panel-prototype.html):
 * replaces the lead-only sidebar card so both lead Bots and execution-card holder Bots share one place showing
 * (1) who continuously holds this card and what context it carries, (2) contextual return-to-active-session only when
 * browsing another session, and (3) the reverse list of all live tasks held by that Bot.
 */
export function TaskBotPanel({
  link, task, sessions, tasks, workspaces, profiles, bots, model, directory, botsEnabled = true, currentSessionId,
  rootDelivery, waiting,
  onSelectSession, onOpenTask, onOpenBot, onAppendWork, onChooseUpgrade, onRepair, onError,
}: {
  link: HostLink;
  task: Task;
  sessions: readonly Session[];
  tasks: readonly Task[];
  workspaces: readonly Workspace[];
  profiles: readonly ModelProfile[];
  model?: TaskModelBadge;
  bots: readonly StudioBot[];
  directory?: LeadDirectory;
  botsEnabled?: boolean;
  currentSessionId: Id | null;
  rootDelivery?: RootDeliveryHook;
  waiting?: Record<Id, Id[]> | null;
  onSelectSession(sessionId: Id): void;
  onOpenTask(taskId: Id, sessionId?: Id): void;
  onOpenBot?(botId: Id): void;
  onAppendWork?(): void;
  onChooseUpgrade?(): void;
  onRepair?(): void;
  onError(text: string): void;
}) {
  const [choosing, setChoosing] = useState(false);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [leadDialog, setLeadDialog] = useState<"replace" | "legacy" | "history">();
  const [holderDialog, setHolderDialog] = useState<{ off: boolean }>();
  const [noteOpen, setNoteOpen] = useState(false);
  const [heldScope, setHeldScope] = useState<"all" | "topic">("all");
  const [showAllDirect, setShowAllDirect] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; trigger: HTMLButtonElement }>();
  const attempted = useRef<{ key: string; operationId: Id } | undefined>(undefined);
  const inFlight = useRef(false);

  const own = useMemo(
    () => sessions.filter((s) => s.taskId === task.id).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [sessions, task.id],
  );
  const projected = task.botLead;
  const localLead = !!task.lead && task.leadMode === "local" && !projected;
  const isLeadCard = !!projected || localLead;
  const localSession = localLead ? localLeadSession(task, sessions) : undefined;
  const term = projected?.kind === "appointed" ? projected.term : undefined;
  const handoff = projected?.kind === "pending-upgrade" ? projected : projected?.kind === "appointed" ? projected.handoff : undefined;
  const legacy = projected?.kind === "legacy" && projected.state === "needs-bot" ? projected : null;

  const execHolder = executionHolder(task);
  const pendingSwitch = task.holderSwitch;
  const activeBotId = term?.botId ?? execHolder?.id ?? undefined;
  const activeBot = activeBotId ? bots.find((b) => b.id === activeBotId) : undefined;
  const live = !task.archivedAt;

  const needStats = botsEnabled && !!activeBotId;
  const [stats] = useLiveResource<{ botId: string; rows: BotDeliveryStat[] }[]>({
    initial: [],
    load: needStats ? () => call(link, "GET /api/bots/delivery-stats") : null,
    reloadOn: (event) => event.type === "bots.changed",
    reloadDelay: 150,
  }, [link.url, link.token, needStats]);

  // Fetch project notes list for the active Bot to show whether this project has a note.
  const [projectNotes] = useLiveResource<BotProjectNote[]>({
    initial: [],
    load: activeBotId && botsEnabled ? () => call(link, "GET /api/bots/:id/project-notes", { id: activeBotId }) : null,
    reloadOn: (event) => event.type === "bot-files.changed" || event.type === "bots.changed",
    reloadDelay: 150,
  }, [link.url, link.token, activeBotId, botsEnabled]);

  const workspace = workspaces.find((w) => w.id === task.workspaceId);
  const workspaceName = !workspace ? "当前工程" : isCommon(workspace) ? "公共" : workspace.name;
  const currentProjectNote = projectNotes.find((n) => n.workspaceId === task.workspaceId);
  const directTasks = useMemo(
    () => task.lead ? tasks.filter((t) => !t.archivedAt && !t.remote && t.managerTaskId === task.id) : [],
    [tasks, task.id, task.lead],
  );
  const managerTask = task.managerTaskId ? tasks.find((t) => t.id === task.managerTaskId) : undefined;
  const managerLeadTerm = managerTask?.botLead?.kind === "appointed" ? managerTask.botLead.term : undefined;

  async function leadControl(input: Omit<Extract<BotLeadControlInput, { action: "cancel-handoff" }>, "operationId"> | Omit<Extract<BotLeadControlInput, { action: "retry-start" | "pause" | "resume" }>, "operationId">) {
    if (inFlight.current) return;
    const key = JSON.stringify(input);
    if (attempted.current?.key !== key) attempted.current = { key, operationId: crypto.randomUUID() };
    inFlight.current = true; setBusy(true); setError("");
    try {
      await call(link, "POST /api/tasks/:id/bot-lead/control", { id: task.id }, { ...input, operationId: attempted.current.operationId });
      attempted.current = undefined;
    } catch (err) {
      setError(err instanceof HostApiError && err.details?.reason === "stale-term" ? "主控状态已变化，请核对当前状态。" : errorText(err));
    } finally { inFlight.current = false; setBusy(false); }
  }

  async function cancelHolderSwitch() {
    if (!pendingSwitch || busy) return;
    setBusy(true); setError("");
    try {
      await call(link, "POST /api/tasks/:id/holder/cancel", { id: task.id }, { operationId: pendingSwitch.operationId });
    } catch (err) {
      const msg = errorText(err);
      setError(msg);
      onError(msg);
    } finally { setBusy(false); }
  }

  async function changeMember(change: { add: Id } | { remove: Id }) {
    if (busy) return;
    setBusy(true); setError("");
    try {
      await call(link, "PATCH /api/tasks/:id/capabilities", { id: task.id }, change);
      setChoosing(false);
      setQuery("");
    } catch (err) {
      const msg = errorText(err);
      setError(msg);
      onError(msg);
    } finally { setBusy(false); }
  }

  const members = (task.capabilityBots ?? []).filter(member => member.id !== activeBotId);
  const history = task.botParticipation?.filter(member => member.workspaceId === task.workspaceId) ?? [];
  const former = history.filter(row => row.id !== activeBotId && !members.some(member => member.id === row.id));
  const eligible = capabilityChoices(botsEnabled ? bots : [], workspace);
  const candidates = eligible.filter(bot => bot.id !== activeBotId && !members.some(member => member.id === bot.id));
  const editable = live && !pendingSwitch && !task.remote && !task.botId;
  const reminder = botsEnabled && <TaskReminder key={task.id} link={link} task={task} workspace={workspace} bots={bots} disabled={busy}/>;
  const roster = activeBotId && !members.length && !former.length && !(editable && candidates.length) ? null :
    <section className="tbp-section" aria-label="协作机器人" data-testid="task-participants"
    {...(editable && !busy ? { "data-bot-join": "", ...joinBotDrop(candidates, add => void changeMember({ add })) } : {})}>
    <div className="tbp-section-head">
      <span className="tbp-section-title">协作机器人<span className="tbp-count">{members.length}</span></span>
      {editable && candidates.length > 0 && <button type="button" className="btn-ghost small" aria-expanded={choosing} disabled={busy}
        onClick={() => { setChoosing(!choosing); setQuery(""); }}>{choosing ? "收起" : "＋ 添加协作"}</button>}
    </div>
    <div className="tbp-section-body">
      <div className="tbp-quick-list">
        {members.map(ref => {
          const bot = eligible.find(b => b.id === ref.id);
          const name = bot?.name ?? ref.name;
          return <div key={ref.id} className="tbp-member" data-testid="task-participant" {...(bot ? botSource(bot) : {})}>
            <MemberInfo bot={bot} name={name} onOpen={onOpenBot} />
            {editable && <button type="button" className="btn-ghost small" disabled={busy} aria-label={`移除${name}`} title="下一轮移除，保留协作记录" onClick={() => void changeMember({ remove: ref.id })}>×</button>}
          </div>;
        })}
      </div>
      <p className="side-note tbp-member-note">添加协作，借用机器人的职责、经验和技能。下一轮生效，沿用当前模型和权限，不单独开工。{isLeadCard && "派工和验收仍由主控处理。"}</p>
      {editable && choosing && candidates.length > 0 && <>
        {candidates.length > 4 && <input aria-label="搜索协作机器人" placeholder="搜索机器人" value={query} onChange={e => setQuery(e.target.value)} />}
        <div className="tbp-quick-list">
          {candidates.filter(bot => bot.name.toLowerCase().includes(query.trim().toLowerCase())).map(bot =>
            <button key={bot.id} type="button" className="tbp-quick-item" {...botSource(bot)} disabled={busy} aria-label={`添加${bot.name}协作`} onClick={() => void changeMember({ add: bot.id })}>
              <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={24} />
              <span className="tbp-quick-info"><strong>{bot.name}</strong><span>{bot.purpose}</span></span>
              <span className="tbp-pill">协作</span>
            </button>)}
        </div>
      </>}
      {!!former.length && <details className="side-note"><summary>曾协作 · {former.length}</summary>
        {former.map(member => <div key={member.id}><BotAvatar botId={member.id} name={member.name} avatar={bots.find(bot => bot.id === member.id)?.avatar} size={16}/> {member.name} · {member.resultId ? "已提交交付" : "计入本版交付"}</div>)}
      </details>}
    </div>
  </section>;

  // Active session for contextual return strip (hide return button when user is already in that session!)
  const activeSession = isLeadCard
    ? sessions.find((s) => s.id === (term?.sessionId ?? localSession?.id))
    : own.find((s) => !s.archivedAt);
  const showReturnStrip = !!activeSession && currentSessionId !== activeSession.id;

  // Render reverse "Tasks held by this Bot" card (shared by lead Bot & execution Bot)
  const renderHeldTasksSection = (botId: Id, botName: string) => {
    const allHeld = botResponsibleTasks(botId, tasks);
    const hasTopicFilter = !!task.topicId && allHeld.some((c) => c.topicId !== task.topicId);
    const effectiveScope = hasTopicFilter ? heldScope : "all";
    const visible = effectiveScope === "topic" ? allHeld.filter((c) => c.topicId === task.topicId) : allHeld;
    const botRows = stats.find((s) => s.botId === botId)?.rows ?? [];
    const { accepted, returned } = projectRecord(botRows, task.workspaceId);
    const leadRecord = botRows.filter((row) => row.workspaceId === task.workspaceId && row.lead)
      .reduce((sum, row) => ({ accepted: sum.accepted + row.accepted, returned: sum.returned + row.returned }), { accepted: 0, returned: 0 });
    const showRecord = isLeadCard && (leadRecord.accepted || leadRecord.returned) && !(accepted || returned) ? leadRecord : { accepted, returned };
    return (
      <section className="tbp-section" aria-label={`${botName}负责的任务`} data-testid="task-bot-held-tasks">
        <div className="tbp-section-head">
          <span className="tbp-section-title">
            <span><BotAvatar botId={botId} name={botName} avatar={activeBot?.avatar} size={16}/> {botName} 负责的任务</span>
            <span className="tbp-count">{allHeld.length}</span>
          </span>
          {hasTopicFilter && (
            <div className="tbp-filter" role="group" aria-label="筛选负责的任务">
              <button type="button" aria-pressed={effectiveScope === "all"} onClick={() => setHeldScope("all")}>全部</button>
              <button type="button" aria-pressed={effectiveScope === "topic"} onClick={() => setHeldScope("topic")}>本专题</button>
            </div>
          )}
        </div>
        <div className="tbp-section-body">
          <div className="tbp-stats">
            <span>本工程交付战绩</span>
            {showRecord.accepted || showRecord.returned
              ? <span>验收 <strong>{showRecord.accepted}</strong> · 退回 <strong>{showRecord.returned}</strong></span>
              : <span>暂无验收记录</span>}
          </div>
          {visible.length > 0 ? (
            <div className="tbp-held-list">
              {visible.slice(0, 8).map((card) => {
                const isCur = card.id === task.id;
                const cardWs = workspaces.find((w) => w.id === card.workspaceId);
                const cardWsName = !cardWs ? "已移除工程" : isCommon(cardWs) ? "公共" : cardWs.name;
                const cardIsLead = !!card.lead && card.botLead?.kind === "appointed" && card.botLead.term.botId === botId;
                const sw = card.holderSwitch;
                const badgeText = isCur ? "当前"
                  : sw && sw.state !== "failed" ? "切换中"
                    : sw?.state === "failed" ? "切换失败"
                      : cardIsLead ? (card.managerTaskId ? "中控" : "带队")
                        : COLUMN_NAMES[card.column];
                const badgeTone = isCur ? "current"
                  : sw?.state === "failed" ? "failed"
                    : cardIsLead ? "lead"
                      : card.column === "doing" ? "doing"
                        : card.column === "review" ? "review" : undefined;
                return (
                  <button
                    key={card.id}
                    type="button"
                    className="tbp-held-row"
                    data-current={isCur ? "true" : undefined}
                    onClick={() => { if (!isCur) onOpenTask(card.id); }}
                  >
                    <span className="tbp-held-main">
                      <span className="tbp-held-title" title={card.title || "未命名任务"}>{card.title || "未命名任务"}</span>
                      <span className="tbp-held-sub">
                        <span className="tbp-held-sub-tail">{cardWsName} · {cardIsLead ? leadRunLabel(card, sessions) || COLUMN_NAMES[card.column] : COLUMN_NAMES[card.column]}</span>
                      </span>
                    </span>
                    <span className="tbp-badge" data-tone={badgeTone}>{badgeText}</span>
                  </button>
                );
              })}
            </div>
          ) : (
            <p className="side-note" style={{ margin: 0 }}>当前筛选下没有未完成的任务。</p>
          )}
        </div>
        {onOpenBot && activeBot && (
          <button type="button" className="tbp-foot-link" onClick={() => onOpenBot(botId)}>
            <span>打开机器人工位</span>
            <span aria-hidden="true">→</span>
          </button>
        )}
      </section>
    );
  };

  // Render carried context & continuity section (shared by lead Bot & execution Bot)
  const renderContextSection = (bot: StudioBot | undefined) => {
    const skills = bot?.skills ?? [];
    const recentSessions = own.slice(0, 3);
    return (
      <section className="tbp-section" aria-label="任务使用的资料">
        <div className="tbp-section-head">
          <span className="tbp-section-title"><span>任务使用的资料</span></span>
          <span className="side-note" style={{ fontSize: 11 }}>跨轮保留</span>
        </div>
        <div className="tbp-section-body">
          {model && (
            <div className="tbp-carry-row">
              <span className="tbp-carry-k">{activeSession ? "运行模型" : "模型配置"}</span>
              <span className="tbp-carry-v">
                <TaskModelPill model={model} />
                {task.modelOverride
                  ? <span className="tbp-pill" data-tone="attention" title="人调整了这张卡的模型，仍由当前机器人负责">人工改</span>
                  : null}
              </span>
            </div>
          )}
          {bot && (
            <div className="tbp-carry-row">
              <span className="tbp-carry-k">工程笔记</span>
              <span className="tbp-carry-v">
                {currentProjectNote
                  ? <button type="button" className="link-btn" style={{ fontSize: 12 }} onClick={() => setNoteOpen(true)}>{workspaceName} · {currentProjectNote.length} 字</button>
                  : <span className="side-note" style={{ fontSize: 11 }}>暂无（验收后自动沉淀）</span>}
              </span>
            </div>
          )}
          {skills.length > 0 && (
            <div className="tbp-carry-row">
              <span className="tbp-carry-k">已载技能</span>
              <div className="tbp-skills">
                {skills.slice(0, 3).map((sk) => <span key={sk.id} className="tbp-skill" title={sk.label}>{sk.name}</span>)}
                {skills.length > 3 && <span className="tbp-skill">+{skills.length - 3}</span>}
              </div>
            </div>
          )}
          {recentSessions.length > 0 && (
            <div className="tbp-trace" aria-label="本卡会话轨迹">
              {recentSessions.map((ses) => {
                const isLive = !ses.archivedAt;
                const statusLabel = ses.archivedAt ? "已归档" : SESSION_LOOK[ses.status].label;
                return (
                  <div key={ses.id} className="tbp-trace-item" data-active={isLive && ses.status === "running" ? "true" : undefined}>
                    <div className="tbp-trace-head">
                      <strong title={ses.title || "未命名会话"}>{ses.title || (ses.kind === "main" ? "主会话" : "子会话")}</strong>
                      <span className="tbp-trace-time">{formatShortTime(ses.updatedAt)}</span>
                    </div>
                    <span className="tbp-trace-desc">
                      {statusLabel}{ses.id === currentSessionId ? " · 当前正在查看" : ""}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>
    );
  };

  /* ══════════════════════════════════════════════════════════════
     Branch A: Lead Card (Appointed Bot Lead, Local Read-Only Lead, Pending Upgrade, Legacy)
     ══════════════════════════════════════════════════════════════ */
  if (isLeadCard) {
    const termRef = term ? { termId: term.termId, generation: term.generation } : null;
    const controllable = live && term?.state === "active";
    const role = task.managerTaskId ? "中控" : "总主控";
    const statusText = live ? leadRunLabel(task, sessions) : "历史主控";
    const runState = live ? term?.state === "handing-off" ? "handing-off" : term?.runState ?? projected?.kind ?? localSession?.status ?? "pending" : "historical";
    const dotState = runState === "running" ? "running"
      : runState === "failed" ? "failed"
        : runState === "paused" || runState === "handing-off" || runState === "pending-upgrade" || runState === "needs-reconciliation" ? "attention"
          : undefined;
    const reason = term?.reason ?? (projected?.kind === "pending-upgrade" ? projected.reason : legacy?.issue);
    const pauseAction = controllable && botsEnabled && termRef && term?.runState !== "paused"
      ? { label: "暂停主控", icon: <IconPause />, disabled: busy, run: () => void leadControl({ action: "pause", expectedTerm: termRef }) }
      : undefined;
    const replaceAction = controllable && botsEnabled && directory
      ? { label: "更换机器人", icon: <IconPeople />, run: () => setLeadDialog("replace") }
      : undefined;
    const historyAction = term && directory
      ? { label: "任期记录", icon: <IconClock />, run: () => setLeadDialog("history") }
      : undefined;
    const botHomeAction = activeBot && onOpenBot
      ? { label: "打开机器人工位", run: () => onOpenBot(activeBot.id) }
      : undefined;
    const hasMenu = !!(replaceAction || historyAction || botHomeAction);

    const directDone = directTasks.filter((t) => t.column === "done").length;
    const directReview = directTasks.filter((t) => t.column === "review").length;
    const directDoing = directTasks.filter((t) => t.column === "doing").length;
    const directTodo = directTasks.length - directDone - directReview - directDoing;
    const hasActiveChildren = directTasks.some((t) => t.column !== "done");

    return (
      <section className="tbp" aria-label="主控运行状态" data-testid="task-bot-panel">
        {showReturnStrip && activeSession && (
          <div className="tbp-return" role="status" data-testid="task-bot-return">
            <div className="tbp-return-copy">
              <strong>当前正在查看其他会话</strong>
              <span>最新安排在主控会话里</span>
            </div>
            <button type="button" className="btn-primary small" onClick={() => onSelectSession(activeSession.id)}>回到主控会话</button>
          </div>
        )}

        <div className="tbp-card" data-kind={handoff ? "switching" : "lead"}>
          <div className="tbp-head">
            <div className="tbp-top">
              {term && <BotAvatar botId={term.botId} name={term.name} avatar={term.avatar} size={36} />}
              <div className="tbp-identity">
                <div className="tbp-name-row">
                  <strong className="tbp-name">{term ? term.name : role}</strong>
                  <span className="tbp-role-tag" data-lead="true">{term ? `${role} · 只读带队` : "本地只读主控"}</span>
                </div>
                {activeBot?.purpose && <p className="tbp-purpose">{activeBot.purpose.split("\n")[0]}</p>}
                {localLead && live && <p className="tbp-purpose">只读项目，负责拆解执行卡并验收交付。</p>}
              </div>
            </div>

            <div className="tbp-states">
              <div className="tbp-state-cell">
                <div className="tbp-state-label">任务状态</div>
                <div className="tbp-state-val">
                  <span>{COLUMN_NAMES[task.column]}{hasActiveChildren ? "（下辖推进中）" : ""}</span>
                </div>
              </div>
              <div className="tbp-state-cell">
                <div className="tbp-state-label">主控回合</div>
                <div className="tbp-state-val" role="status">
                  <span className="tbp-dot" data-state={dotState} aria-hidden="true" />
                  <span>{statusText}</span>
                </div>
              </div>
            </div>
          </div>

          {handoff && (
            <div className="tbp-notice-box" role="status">
              <div className="tbp-notice-head">
                <span>{projected?.kind === "pending-upgrade" ? "等待安全交接为主控" : "正在交接主控任期"}</span>
                {handoff.blockers.length > 0 && <span>不打断当前回合</span>}
              </div>
              {!!handoff.blockers.length && (
                <ul className="lead-handoff-blockers">
                  {handoff.blockers.map((blocker, index) => (
                    <li key={`${blocker.kind}:${blocker.sessionId}:${index}`}>
                      <button type="button" className="link-btn" onClick={() => onOpenTask(task.id, blocker.sessionId)}>
                        {BLOCKER[blocker.kind]} · {sessions.find((item) => item.id === blocker.sessionId)?.title || "打开原会话"}
                      </button>
                      {blocker.kind === "unsent-message" && (
                        <>
                          {" "}
                          <button type="button" className="link-btn" onClick={() => {
                            setError("");
                            void call(link, "DELETE /api/sessions/:id/items/:itemId/queued", { id: blocker.sessionId, itemId: blocker.itemId }, undefined, { retain: "lead-handoff" })
                              .catch((err: unknown) => setError(errorText(err)));
                          }}>留作主控交接</button>
                          {" "}
                          <button type="button" className="link-btn" onClick={() => {
                            setError("");
                            void call(link, "DELETE /api/sessions/:id/items/:itemId/queued", { id: blocker.sessionId, itemId: blocker.itemId })
                              .catch((err: unknown) => setError(errorText(err)));
                          }}>取消待发消息</button>
                        </>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {live && (
                <div className="tbp-notice-actions">
                  <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void leadControl({ action: "cancel-handoff", expectedTerm: termRef, handoffOperationId: handoff.operationId })}>取消此次切换</button>
                </div>
              )}
            </div>
          )}

          {reason && <p className="tbp-side-note" role="status">{reason}</p>}
          {legacy?.summary && <p className="tbp-side-note">{legacy.summary}</p>}
          {projected && live && !botsEnabled && <p className="tbp-side-note">在「设置 → 工具与自动化 → Bots」启用后可继续管理这棵树。</p>}

          <div className="tbp-rels">
            <div className="tbp-rel">
              <span className="tbp-rel-k">权限边界</span>
              <span className="tbp-rel-detail">只读项目 · 验收者与执行者分离</span>
            </div>
            {managerTask && (
              <div className="tbp-rel">
                <span className="tbp-rel-k">直属上级</span>
                <span className="tbp-rel-v">
                  {managerLeadTerm && <BotAvatar botId={managerLeadTerm.botId} name={managerLeadTerm.name} avatar={managerLeadTerm.avatar} size={15} />}
                  <button type="button" className="link-btn" style={{ fontSize: 11.5 }} onClick={() => onOpenTask(managerTask.id)}>
                    {managerLeadTerm ? `${managerLeadTerm.name} · 总主控` : managerTask.title || "直属主控"}
                  </button>
                </span>
              </div>
            )}
          </div>

          {rootDelivery?.isRoot && (rootDelivery.error || (rootDelivery.childLatest.length > 0 && rootDelivery.workflow.rootTaskId === rootDelivery.root?.id)) ? (
            <LeadProgressPanel delivery={rootDelivery} sessions={sessions} waiting={waiting ?? null} onOpen={onOpenTask} />
          ) : directTasks.length > 0 && (
            <div className="tbp-fleet" data-testid="task-bot-fleet">
              <div className="tbp-fleet-head">
                <span>下辖直属任务</span>
                <strong>
                  {[directDoing && `${directDoing} 进行中`, directReview && `${directReview} 待审阅`, directDone && `${directDone} 完成`].filter(Boolean).join(" · ") || `${directTodo} 待办`} / 共 {directTasks.length}
                </strong>
              </div>
              <div className="tbp-fleet-bar" aria-hidden="true">
                {directDone > 0 && <span className="tbp-fleet-seg-done" style={{ flex: directDone }} />}
                {directReview > 0 && <span className="tbp-fleet-seg-review" style={{ flex: directReview }} />}
                {directDoing > 0 && <span className="tbp-fleet-seg-doing" style={{ flex: directDoing }} />}
                {directTodo > 0 && <span style={{ flex: directTodo }} />}
              </div>
              <div className="tbp-fleet-list">
                {(showAllDirect ? directTasks : directTasks.slice(0, 4)).map((sub) => {
                  const subHolder = sub.botLead?.kind === "appointed" ? sub.botLead.term : executionHolder(sub);
                  const tone = sub.column === "doing" ? "doing" : sub.column === "review" ? "review" : undefined;
                  return (
                    <button key={sub.id} type="button" className="tbp-fleet-item" onClick={() => onOpenTask(sub.id)}>
                      {subHolder && <BotAvatar botId={"botId" in subHolder ? subHolder.botId : subHolder.id} name={subHolder.name} avatar={subHolder.avatar} size={16} />}
                      <span className="tbp-fleet-item-title" title={sub.title || "未命名任务"}>{sub.title || "未命名任务"}</span>
                      <span className="tbp-badge" data-tone={tone}>{COLUMN_NAMES[sub.column]}</span>
                    </button>
                  );
                })}
                {directTasks.length > 4 && (
                  <button type="button" className="link-btn" style={{ fontSize: 11.5, alignSelf: "flex-start" }} onClick={() => setShowAllDirect(!showAllDirect)}>
                    {showAllDirect ? "收起下辖任务" : `查看全部 ${directTasks.length} 项直属任务`}
                  </button>
                )}
              </div>
            </div>
          )}

          <div className="tbp-actions">
            {onAppendWork && (
              <button type="button" className="btn-primary small with-icon" onClick={onAppendWork}>
                <IconPlus />追加工作
              </button>
            )}
            {pauseAction && (
              <button type="button" className="btn-ghost small" disabled={pauseAction.disabled} onClick={pauseAction.run}>{pauseAction.label}</button>
            )}
            {controllable && botsEnabled && termRef && term?.runState === "paused" && (
              <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void leadControl({ action: "resume", expectedTerm: termRef })}>恢复主控</button>
            )}
            {controllable && botsEnabled && termRef && term && (term.runState === "failed" || term.runState === "needs-reconciliation") && (
              <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void leadControl({ action: "retry-start", expectedTerm: termRef })}>重试启动</button>
            )}
            {legacy && live && botsEnabled && !legacy.issue && task.lead && directory && (
              <button type="button" className="btn-primary small" onClick={() => setLeadDialog("legacy")}>绑定机器人</button>
            )}
            {legacy && live && botsEnabled && !task.lead && !legacy.issue && onChooseUpgrade && (
              <button type="button" className="btn-primary small" onClick={onChooseUpgrade}>选择机器人继续交接</button>
            )}
            {legacy?.issue && live && (
              <button type="button" className="link-btn" onClick={onRepair ?? (() => onOpenTask(task.id))}>打开管理关系</button>
            )}
            {hasMenu && (
              <button
                type="button"
                className="btn-ghost lead-run-more tbp-actions-more"
                aria-label="主控更多操作"
                title="主控更多操作"
                aria-haspopup="menu"
                aria-expanded={!!menu}
                onClick={(event) => {
                  const trigger = event.currentTarget;
                  const bounds = trigger.getBoundingClientRect();
                  setMenu(menu ? undefined : { x: bounds.right, y: bounds.bottom + 4, trigger });
                }}
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="8" r="1" /><circle cx="8" cy="8" r="1" /><circle cx="12.5" cy="8" r="1" /></svg>
              </button>
            )}
          </div>
          {onAppendWork && live && (
            <p className="tbp-side-note">当前对话可直接问进度；新增正式需求请点「追加工作」。</p>
          )}
        </div>

        {error && <span className="form-error" role="alert">{error}</span>}
        {roster}
        {reminder}
        {renderContextSection(activeBot)}
        {term && renderHeldTasksSection(term.botId, term.name)}

        {menu && hasMenu && createPortal(
          <ActionMenu
            label="主控更多操作"
            at={menu}
            trigger={menu.trigger}
            focus
            alignEnd
            groups={[[replaceAction, historyAction], [botHomeAction]]}
            onClose={() => {
              if (document.activeElement?.closest(".action-menu")) menu.trigger.focus({ preventScroll: true });
              setMenu(undefined);
            }}
          />,
          document.body,
        )}
        {leadDialog === "replace" && directory && term && <ReplaceLeadDialog directory={directory} task={task} term={term} canReopen={projected?.kind === "appointed" && projected.canReopen} onClose={() => setLeadDialog(undefined)} />}
        {leadDialog === "legacy" && directory && <LegacyLeadBindingDialog directory={directory} task={task} onClose={() => setLeadDialog(undefined)} />}
        {leadDialog === "history" && directory && <LeadHistory directory={directory} task={task} onClose={() => setLeadDialog(undefined)} />}
        {noteOpen && activeBot && <ProjectNoteModal link={link} bot={activeBot} workspaceName={workspaceName} workspaceId={task.workspaceId} onClose={() => setNoteOpen(false)} />}
      </section>
    );
  }

  /* ══════════════════════════════════════════════════════════════
     Branch B: Execution Card Held by a Bot (or Pending Holder Switch)
     ══════════════════════════════════════════════════════════════ */
  const switchBlocked = holderSwitchBlock(task);
  const running = own.some((s) => !s.archivedAt && s.status === "running");

  if (execHolder || pendingSwitch) {
    const origin = holderOriginSummary(task);
    const isPending = !!pendingSwitch && pendingSwitch.state !== "failed";
    const isFailed = pendingSwitch?.state === "failed";
    const liveSes = own.find((s) => !s.archivedAt);
    const turnText = isPending
      ? (pendingSwitch.state === "starting" ? "已换好，启动中" : "等待本轮结束交接")
      : isFailed ? "切换失败"
        : liveSes ? SESSION_LOOK[liveSes.status].label
          : "等待开工";
    const dotState = isPending ? "attention" : isFailed ? "failed" : liveSes?.status === "running" ? "running" : undefined;

    const noteAction = activeBot && currentProjectNote ? { label: "查看本工程笔记", run: () => setNoteOpen(true) } : undefined;
    const botHomeAction = activeBot && onOpenBot ? { label: "打开机器人工位", run: () => onOpenBot(activeBot.id) } : undefined;
    const removeAction = execHolder && !isPending
      ? { label: "改由模型执行", run: () => setHolderDialog({ off: true }), disabled: !!switchBlocked, title: switchBlocked, danger: true }
      : undefined;
    const hasMenu = !!(botHomeAction || noteAction || removeAction);

    return (
      <section className="tbp" aria-label="负责机器人" data-testid="task-bot-panel">
        {showReturnStrip && activeSession && (
          <div className="tbp-return" role="status" data-testid="task-bot-return">
            <div className="tbp-return-copy">
              <strong>当前正在查看历史 / 子会话</strong>
              <span>可以返回当前执行会话</span>
            </div>
            <button type="button" className="btn-primary small" onClick={() => onSelectSession(activeSession.id)}>回到执行会话</button>
          </div>
        )}

        <div className="tbp-card" data-kind={isPending ? "switching" : "worker"}>
          <div className="tbp-head">
            <div className="tbp-top">
              {execHolder && <BotAvatar botId={execHolder.id} name={execHolder.name} avatar={execHolder.avatar} size={36} />}
              <div className="tbp-identity">
                <div className="tbp-name-row">
                  <strong className="tbp-name">{execHolder?.name ?? "当前由模型执行"}</strong>
                  {execHolder && <span className="tbp-role-tag">负责</span>}
                </div>
                {activeBot?.purpose && <p className="tbp-purpose">{activeBot.purpose.split("\n")[0]}</p>}
              </div>
            </div>

            <div className="tbp-states">
              <div className="tbp-state-cell">
                <div className="tbp-state-label">任务状态</div>
                <div className="tbp-state-val"><span>{COLUMN_NAMES[task.column]}</span></div>
              </div>
              <div className="tbp-state-cell">
                <div className="tbp-state-label">当前会话</div>
                <div className="tbp-state-val" role="status">
                  <span className="tbp-dot" data-state={dotState} aria-hidden="true" />
                  <span>{turnText}</span>
                </div>
              </div>
            </div>
          </div>

          {pendingSwitch && (
            <div className="tbp-notice-box" data-tone={isFailed ? "danger" : undefined} role="status">
              <div className="tbp-notice-head">
                <span>
                  {isFailed ? "交接失败" : pendingSwitch.state === "starting" ? "已交接" : "待交接"} → {pendingSwitch.to
                    ? <><BotAvatar botId={pendingSwitch.to.id} name={pendingSwitch.to.name} avatar={pendingSwitch.to.avatar} size={16}/> {pendingSwitch.to.name}</> : "改由模型执行"}
                </span>
                {!isFailed && <span>{pendingSwitch.state === "starting" ? "启动中" : "不打断当前回合"}</span>}
              </div>
              {pendingSwitch.reason && <div>理由：{pendingSwitch.reason}</div>}
              {isFailed && pendingSwitch.error && <div>{pendingSwitch.error}</div>}
              <div className="tbp-notice-actions">
                <button
                  type="button"
                  className="btn-ghost small"
                  disabled={busy || pendingSwitch.state === "starting"}
                  onClick={() => void cancelHolderSwitch()}
                >
                  {isFailed ? "清除失败记录" : "取消切换"}
                </button>
              </div>
            </div>
          )}

          <div className="tbp-rels">
            {execHolder && <div className="tbp-rel">
              <span className="tbp-rel-k">交办方式</span>
              <span className="tbp-rel-v">
                <span className="tbp-pill">{origin.badge}</span>
                {origin.detail && <span className="tbp-rel-detail" title={origin.detail}>{origin.detail}</span>}
              </span>
            </div>}
            {managerTask && (
              <div className="tbp-rel">
                <span className="tbp-rel-k">直属主控</span>
                <span className="tbp-rel-v">
                  {managerLeadTerm && <BotAvatar botId={managerLeadTerm.botId} name={managerLeadTerm.name} avatar={managerLeadTerm.avatar} size={15} />}
                  <button type="button" className="link-btn" style={{ fontSize: 11.5 }} onClick={() => onOpenTask(managerTask.id)}>
                    {managerLeadTerm ? `${managerLeadTerm.name} · ${managerTask.managerTaskId ? "中控" : "总主控"}` : managerTask.title || "直属主控"}
                  </button>
                  <span className="tbp-rel-detail">验收</span>
                </span>
              </div>
            )}
          </div>

          {!isPending && (
            <div className="tbp-actions">
              <button
                type="button"
                className="btn-ghost small"
                disabled={!!switchBlocked}
                title={switchBlocked}
                onClick={() => setHolderDialog({ off: false })}
              >
                {execHolder ? "更换负责机器人…" : "交给机器人…"}
              </button>
              {hasMenu && (
                <button
                  type="button"
                  className="btn-ghost lead-run-more tbp-actions-more"
                  aria-label="负责机器人更多操作"
                  title="负责机器人更多操作"
                  aria-haspopup="menu"
                  aria-expanded={!!menu}
                  onClick={(event) => {
                    const trigger = event.currentTarget;
                    const bounds = trigger.getBoundingClientRect();
                    setMenu(menu ? undefined : { x: bounds.right, y: bounds.bottom + 4, trigger });
                  }}
                >
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="8" r="1" /><circle cx="8" cy="8" r="1" /><circle cx="12.5" cy="8" r="1" /></svg>
                </button>
              )}
            </div>
          )}
        </div>

        {error && <span className="form-error" role="alert">{error}</span>}
        {roster}
        {reminder}
        {renderContextSection(activeBot)}
        {execHolder && renderHeldTasksSection(execHolder.id, execHolder.name)}

        {menu && hasMenu && createPortal(
          <ActionMenu
            label="负责机器人更多操作"
            at={menu}
            trigger={menu.trigger}
            focus
            alignEnd
            groups={[[botHomeAction, noteAction], [removeAction]]}
            onClose={() => {
              if (document.activeElement?.closest(".action-menu")) menu.trigger.focus({ preventScroll: true });
              setMenu(undefined);
            }}
          />,
          document.body,
        )}
        {holderDialog && <HolderSwitchDialog link={link} task={task} tasks={tasks} bots={bots} profiles={profiles} takeOff={holderDialog.off} running={running} onClose={() => setHolderDialog(undefined)} />}
        {noteOpen && activeBot && <ProjectNoteModal link={link} bot={activeBot} workspaceName={workspaceName} workspaceId={task.workspaceId} onClose={() => setNoteOpen(false)} />}
      </section>
    );
  }

  return <section className="tbp" aria-label="任务机器人" data-testid="task-bot-panel">
    {roster}
    {reminder}
    {editable && !task.managerTaskId && botsEnabled && bots.some(bot => bot.enabled) && <details className="tbp-section">
      <summary className="tbp-section-title">更多操作</summary>
      <div className="tbp-section-body"><button type="button" className="btn-ghost small" disabled={!!switchBlocked || busy} title={switchBlocked}
        onClick={() => setHolderDialog({ off: false })}>交给机器人…</button>
        <p className="side-note">{switchBlocked ?? "由选中的机器人负责，保留原任务和历史。"}</p></div>
    </details>}
    {holderDialog && <HolderSwitchDialog link={link} task={task} tasks={tasks} bots={bots} profiles={profiles} running={running} onClose={() => setHolderDialog(undefined)} />}
    {error && <span className="form-error" role="alert">{error}</span>}
  </section>;
}
