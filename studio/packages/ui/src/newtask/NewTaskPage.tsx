import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { readWorkflowPrefs, recommendedWorktreePermission } from "../lib/workflowPrefs.js";
import { showToast } from "../lib/toast.js";
import { BackButton } from "../shell/BackButton.js";
import { defaultBotPermission, supportsReadOnlyBotRuntime, type ModelProfile, type Session, type Task, type Topic, type Workspace } from "@amo-studio/protocol";
import { BotAvatar } from "../bots/BotAvatar.js";
import { botProfiles, useBots } from "../bots/roster.js";
import type { Scope } from "../board/Board.js";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { activeModel, effortLabel, sameOptions, useChoicesFor, useProfileChoices } from "../lib/choices.js";
import { isHiddenPick, samePick } from "../lib/recents.js";
import { pickable, pickFolder, shortModel } from "../lib/profiles.js";
import { StartingCover } from "../lib/StartingCover.js";
import { useSettings } from "../settings/useSettings.js";
import { PRIMARY_ENTER_LABELS, TODO_SHORTCUTS, useTaskEnter } from "../chat/inputPrefs.js";
import { FastToggle, Mark, nextEffort, pickLabel, RISKY_PERMISSIONS } from "../chat/pickers.js";
import { EffortPicker, useUltraGuard, withEffort } from "../chat/EffortPicker.js";
import { DSH_FULL_ACCESS, SandboxHint } from "../settings/SandboxHint.js";
import { draftText, LOCAL_LEAD_MODEL_REQUIRED, submitDraft, supportsLocalLead, useTaskDraft, type CreateTaskFromDraft, type TaskDraft, type WorktreeChoice } from "./draft.js";
import { Modal } from "../lib/Modal.js";
import { ModelDrawer, tilePicks } from "./ModelRow.js";
import { LeadWorktreeDialog, WorktreeDialog } from "./WorktreeDialog.js";
import { ChoicePicker } from "./ChoiceRow.js";
import { GROUP_HEADINGS } from "./choices.js";
import { useDraftChoices } from "./useDraftChoices.js";
import { MentionList, useComposerMentions } from "../attach/useMentions.js";
import { FileSelector } from "../attach/FileSelector.js";
import { PromptTemplateDialog } from "../attach/PromptTemplateDialog.js";
import { SubSessionDialog } from "../attach/SubSessionDialog.js";
import { subSessionSetups } from "../attach/mentions.js";
import { useAttachments } from "../attach/useAttachments.js";
import { AttachmentInput } from "../attach/AttachmentInput.js";
import { SlashMenu, useSlashCommands } from "../chat/cli/SlashMenu.js";
import type { ResourceInputHandle } from "../attach/ResourceInput.js";
import { resourceMessage, resourceTitle } from "../attach/inlineResources.js";
import { ComposerAddMenu } from "../attach/ComposerAddMenu.js";
import { IconBranch, IconCheck, IconChevronDown, IconFolder, IconHash, IconPlus, IconRead, IconRotateCcw, IconShield, IconWorktree, IconX } from "../chat/icons.js";
import { useRemote } from "../remote/remote.js";
import { RemoteDraft } from "./RemoteDraft.js";
import { remoteModeShown } from "./remoteTargets.js";
import { ResumePicker, SOURCE_LABEL } from "./ResumePicker.js";
import { relativeTime } from "../lib/status.js";
import type { OutsideSession } from "@amo-studio/protocol";
import { activateDraftGoal, existingGoalStart, GoalStartError, readPendingGoalStart, savePendingGoalStart } from "./goalStart.js";
import { goalCommand, supportsGoal } from "../chat/goalMode.js";
import { GoalTag } from "../chat/GoalTag.js";

/** 接续已有会话 runs on this profile only: the outside sessions are the local Claude Code login's. */
const CLAUDE_SUBSCRIPTION = "claude-subscription";
type DraftPicker = "project" | "topic" | "routing";

/** The same folder, case and slashes aside (Windows paths as the Host gives them). */
const sameDir = (a: string, b: string) => a.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase() === b.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();

interface NewTaskPageProps {
  link: HostLink;
  workspaces: readonly Workspace[];
  topics: readonly Topic[];
  tasks: readonly Task[];
  /** Sessions @ lists under their tasks. */
  sessions?: readonly Session[];
  profiles: readonly ModelProfile[];
  /** Where the page was opened from: preselects the project or the topic of a fresh draft. */
  scope: Scope;
  /** What "←" says: where it returns (看板 or 画布). */
  backLabel?: string;
  onBack(): void;
  /** `session` null: the task was only filed (放进待办). */
  onCreated(task: Task, session: Session | null): void;
  dialog?: { label: string; note: ReactNode; initial: Partial<TaskDraft>; create: CreateTaskFromDraft };
  /** 远程创建 (2026-10-29): opened in 「在别的设备上」 with this device picked (the remote page's 「在它上面新建任务」). */
  remoteDevice?: { account: string; device: string };
  /** A task created on another device: its copy here, once it has come. */
  onOpenRemote?(taskId: string, sessionId: string | null): void;
}

/**
 * 草稿任务页 (design/ui-directions/new-task.html): no dialog, the main area becomes an empty task. Projects and topics are
 * rows of chips (both may stay unpicked: no project runs in the common folder). The draft follows the shared composer shortcuts.
 */
export function NewTaskPage({ link, workspaces, topics, tasks, sessions = [], profiles, scope, backLabel = "看板", onBack, onCreated, dialog, remoteDevice, onOpenRemote }: NewTaskPageProps) {
  const { draft, update, reset } = useTaskDraft(profiles, dialog?.initial);
  const taskEnter = useTaskEnter(draft.text);
  const { todoShortcut } = taskEnter;
  // 「在这台电脑上 | 在别的设备上」 (4.1): shown with remote on, logged in, and a device that allowed this computer.
  const remote = useRemote(link);
  const [side, setSide] = useState<"here" | "remote">(remoteDevice ? "remote" : "here");
  const remoteShown = !dialog && remoteModeShown(remote);
  const remoteMode = remoteShown && side === "remote" && !!remote && !draft.executor;
  const rows = useDraftChoices({ draft, update, workspaces, topics, tasks });
  const projects = rows.projects;
  const [drawer, setDrawer] = useState(false);
  const [picking, setPicking] = useState<{ kind: DraftPicker; query: string } | null>(null);
  const [titleOpen, setTitleOpen] = useState(() => !!draft.title);
  const titleInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (draft.title) setTitleOpen(true);
  }, [draft.title]);
  const drawerProfiles = drawer ? pickable(profiles, draft.pick.profileId) : [];
  const drawerChoices = useChoicesFor(link, drawerProfiles.map(p => p.id));
  const modelButton = useRef<HTMLButtonElement>(null);
  const modelPickerId = useId();
  const [busy, setBusy] = useState(false);
  // 正在启动: the page is covered while the first session starts (filing in 待办 is quick).
  const [starting, setStarting] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [pendingGoal, setPendingGoal] = useState(() => dialog ? null : readPendingGoalStart());
  const input = useRef<ResourceInputHandle>(null);
  const routingButton = useRef<HTMLButtonElement>(null);
  // Images and files pasted, dropped or picked go with the first sentence (2026-10-19); they are not kept in the draft.
  const attach = useAttachments(link, { text: draft.text, insert: (text) => input.current?.insert(text) });
  const [dragging, setDragging] = useState(false);
  const settings = useSettings(link);
  const presets = settings?.presets ?? [];
  const botsEnabled = !dialog && settings?.botsEnabled !== false;
  const bots = useBots(link, botsEnabled);
  const executor = draft.executor;
  const topic = rows.topic;
  const localLead = !dialog && !!topic && !!draft.localLead;
  const routingConfig = settings?.routingConfig;
  const routingGroups = routingConfig?.groups ?? [];
  const routingGroup = routingGroups.find((group) => group.id === draft.routingGroupId);
  const defaultRoutingGroup = routingGroups.find((group) => group.id === routingConfig?.defaultGroupId);
  const defaultRoutingLabel = defaultRoutingGroup ? `默认（${defaultRoutingGroup.name}）` : "不指定";
  const routingLabel = routingGroup?.name ?? defaultRoutingLabel;
  const eligibleProfiles = botProfiles(profiles);
  const executorBots = bots.filter((bot) => bot.enabled && eligibleProfiles.some((p) => p.id === bot.profileId));
  const executorBot = executorBots.find((bot) => bot.id === executor?.id);
  const profileId = executor ? executorBot?.profileId ?? "" : draft.pick.profileId;
  const selectedModel = executor ? executorBot?.model ?? null : draft.pick.model;
  const { choices } = useProfileChoices(link, profileId);
  const model = choices ? activeModel(choices, selectedModel ? { model: selectedModel } : {}) : undefined;
  const profile = profiles.find((p) => p.id === profileId);
  const runtime = profile?.runtime;
  const defaultPermission = defaultBotPermission(runtime ?? "");
  const botPermission = executorBot?.permission ?? defaultPermission;
  const botPermissionLabel = choices?.permissions.find((p) => p.id === botPermission)?.label ?? (supportsReadOnlyBotRuntime(runtime ?? "") && botPermission === defaultPermission ? "只读" : botPermission);
  const botEffort = executorBot?.effort ?? model?.defaultEffort;
  const permission = draft.options.permission ?? choices?.defaultPermission;
  const ultra = useUltraGuard(runtime === "codex" && !localLead && !executor && !remoteMode ? draft.pick.profileId + "/" + model?.id : null,
    draft.options.effort ?? model?.defaultEffort, permission, model?.defaultEffort,
    effort => update({ options: withEffort(draft.options, effort) }), id => update({ options: { ...draft.options, permission: id } }));
  const fastProps = { fast: model?.fast, value: draft.options.fast ?? choices?.defaultFast, onChange: (fast: boolean) => update({ options: { ...draft.options, fast } }), disabled: busy };
  // 接续已有会话 (2026-11-05): the outside session picked; not kept in the draft (it may be taken on elsewhere meanwhile).
  const [resume, setResume] = useState<OutsideSession | null>(null);
  const [pickingResume, setPickingResume] = useState(false);
  const goalDisabled = busy || !!resume || !!executor || remoteMode || !supportsGoal(runtime);
  const continuous = runtime === "codex" && settings?.modelPrefs?.[profileId]?.continuousMode === true && !!model?.efforts.length && !resume && !executor && !remoteMode;
  const toggleGoal = () => {
    update({ goal: draft.goal ? undefined : { tokenBudget: "", roundBudget: "" } });
    setError("");
  };
  const subscription = profiles.find((p) => p.id === CLAUDE_SUBSCRIPTION && !p.hidden && !p.unavailable);
  const [worktreeSelection, setWorktreeSelection] = useState<{ workspaceId: string; choice: WorktreeChoice }>();
  const [worktreeDialog, setWorktreeDialog] = useState<string>();
  const [leadWorktreeDialog, setLeadWorktreeDialog] = useState(false);
  const worktreeWorkspace = !remoteMode && !resume && !localLead ? projects.find((p) => p.id === draft.projectId)?.id : undefined;
  const worktree = worktreeWorkspace && worktreeSelection?.workspaceId === worktreeWorkspace ? worktreeSelection.choice : undefined;
  const leadWorktreeAvailable = !dialog && !remoteMode && !resume && localLead && !!settings?.leadTrees;
  const leadWorktreeOn = leadWorktreeAvailable && draft.leadWorktree !== false;
  const leadBranchWorkspace = leadWorktreeAvailable && settings?.leadBranches ? projects.find((p) => p.id === draft.projectId)?.id : undefined;
  const leadBranch = leadBranchWorkspace ? draft.leadBranch : undefined;
  const switchesLeadBranch = !!leadBranch && !leadWorktreeOn;
  const worktreeActive = !!worktree || leadWorktreeOn;
  const autoRelaxedPerm = useRef<string | null>(null);
  useEffect(() => {
    if (executor || localLead || !choices) return;
    const enabled = readWorkflowPrefs().worktreeAutoPermission;
    if (worktree && enabled) {
      if (!draft.options.permission) {
        const rec = recommendedWorktreePermission(choices);
        if (rec) {
          autoRelaxedPerm.current = rec.id;
          update({ options: { ...draft.options, permission: rec.id } });
          showToast({ key: "wt-auto-perm", text: `独立工作树已自动切换权限为「${rec.label}」` });
        }
      }
    } else if (!worktree && autoRelaxedPerm.current && draft.options.permission === autoRelaxedPerm.current) {
      autoRelaxedPerm.current = null;
      const next = { ...draft.options };
      delete next.permission;
      update({ options: next });
    }
    // Only react when worktree isolation toggles or choices load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!worktree, choices?.defaultPermission, executor, localLead]);
  const localLeadUnavailable = executor ? "移除执行机器人后可新建主控任务。" : resume ? "取消接续后可新建主控任务。" : worktree ? "取消新建工作树后可新建主控任务。" : !supportsLocalLead(runtime) ? LOCAL_LEAD_MODEL_REQUIRED : "";

  useEffect(() => {
    if (worktreeWorkspace !== worktreeSelection?.workspaceId) setWorktreeSelection(undefined);
    if (worktreeWorkspace !== worktreeDialog) setWorktreeDialog(undefined);
    if (!leadWorktreeAvailable) setLeadWorktreeDialog(false);
  }, [worktreeWorkspace, worktreeSelection, worktreeDialog, leadWorktreeAvailable]);

  // A fresh draft starts where the page was opened from (in a topic, with its one preferred project); a draft with text
  // keeps its own choices.
  useEffect(() => {
    if (!dialog && !executor && !draft.text.trim()) {
      const projectId = scope.kind === "workspace" ? scope.id : null;
      update({ projectId, ...rows.topicPatch(scope.kind === "topic" ? scope.id : null, projectId) });
    }
    input.current?.focus();
    // Only when the page opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 找文件 from the @ list: the picked project's files.
  const [finding, setFinding] = useState<{ query: string } | null>(null);
  const canChooseExecutor = botsEnabled && !remoteMode && !resume && !draft.goal && !localLead;
  const canMentionExecutor = canChooseExecutor && executorBots.length > 0;

  // @ refers to a project, a task or one of its sessions, or (once a project is picked) a file, as in a session's
  // composer (2026-10-29); it never sets the task's own project or topic.
  const mentions = useComposerMentions({
    link,
    text: draft.text,
    setText: (text) => update({ text }),
    tasks,
    bots: canChooseExecutor ? executorBots : undefined,
    onChooseBot: (bot, text, caret) => {
      update({ executor: { id: bot.id, name: bot.name }, localLead: undefined, text });
      setDrawer(false);
      setError("");
      requestAnimationFrame(() => input.current?.setSelectionRange(caret, caret));
    },
    sessions,
    current: null,
    projects,
    projectsAlways: true,
    workspaceId: draft.projectId,
    picks: { value: new Map(Object.entries(draft.refs ?? {})), set: (next) => update({ refs: Object.fromEntries(next) }) },
    onFile: (path) => attach.addFiles([path]),
    onFind: (query) => setFinding({ query }),
    onMark: (ref) => attach.addRefs([ref]),
    inlineFiles: true,
    // 2026-11-05: the task's first session may start sub-sessions, so 开子会话… is offered here too.
    subsession: true,
  });
  const slash = useSlashCommands({ link, session: null, draft: { profileId, workspaceId: draft.projectId }, text: draft.text, setText: (text) => update({ text }), actions: mentions.actions,
    goal: goalDisabled ? undefined : { continuous, select: () => { if (!draft.goal) toggleGoal(); } },
    onComplete: (caret) => requestAnimationFrame(() => input.current?.setSelectionRange(caret, caret)) });

  const selectedProject = projects.find((w) => w.id === draft.projectId);
  const localProjectId = remoteMode ? undefined : selectedProject?.id;
  const [projectCheckout, setProjectCheckout] = useState<{ projectId: string; label: string }>();
  useEffect(() => {
    if (!localProjectId) return;
    let request = 0;
    const refresh = () => {
      const latest = ++request;
      void call(link, "GET /api/workspaces/:id/git-options", { id: localProjectId }).then(
        ({ git }) => {
          if (latest !== request) return;
          const label = git?.branch ? `当前分支 · ${git.branch}` : git?.head ? `分离 HEAD · ${git.head.slice(0, 7)}` : "";
          setProjectCheckout({ projectId: localProjectId, label });
        },
        () => { if (latest === request) setProjectCheckout(undefined); },
      );
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      request++;
      window.removeEventListener("focus", refresh);
    };
  }, [link, localProjectId]);
  const projectCheckoutLabel = projectCheckout?.projectId === localProjectId ? projectCheckout?.label : undefined;
  const worktreeLabel = worktree ? `${worktree.sparse === false ? "完整" : "稀疏"}工作树 · ${worktree.branch ?? "当前提交"}` : "";
  const worktreeWhere = worktree ? `（${worktreeLabel}）`
    : leadWorktreeOn && selectedProject ? `（共用工作树${leadBranch ? ` · ${leadBranch}` : ""}）`
    : leadBranch ? `（${leadBranch} 分支）`
    : projectCheckoutLabel ? `（${projectCheckoutLabel}）` : "";
  const where = `${draft.projectId ? `在 ${selectedProject?.name ?? "?"}${worktreeWhere} 里运行` : "不指定项目：在公共目录里运行"}${topic ? ` · 放进「${topic.title}」` : ""}`;
  const openPickerOnType = (kind: DraftPicker) => (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key.length === 1 && /\S/.test(e.key) && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      setPicking({ kind, query: e.key });
    }
  };
  const currentPicker = picking && {
    project: { noun: "项目", choices: rows.projectChoices, selected: draft.projectId, noneLabel: "不选", onPick: rows.pickProject },
    topic: { noun: "专题", choices: rows.topicChoices, selected: draft.topicId, noneLabel: "不选", onPick: rows.pickTopic },
    routing: {
      noun: "派工组",
      choices: routingGroups.map(({ id, name }) => ({ id, name, hint: "", group: "all" as const })),
      selected: routingGroup?.id ?? null,
      noneLabel: defaultRoutingLabel,
      onPick: (id: string | null) => update({ routingGroupId: id }),
    },
  }[picking.kind];

  async function submit(file: boolean) {
    if (busy) return;
    const command = goalDisabled ? null : goalCommand(draft.text);
    if (command !== null) {
      const patch = { text: command, goal: draft.goal ?? { tokenBudget: "", roundBudget: "" } };
      update(patch);
      if (!command) { setError(""); input.current?.focus(); return; }
      return submitTask({ ...draft, ...patch }, file);
    }
    return submitTask(draft, file);
  }

  async function submitTask(draft: TaskDraft, file: boolean) {
    if (localLead && localLeadUnavailable) return setError(localLeadUnavailable);
    if (executor && (!executorBot || !canChooseExecutor)) return setError("当前选择的执行机器人不可用，请移除后重新选择。");
    if (executor && file) return setError("选择执行机器人后请直接开始，移除机器人后可放进待办。");
    if (draft.goal && file) return setError("Goal 需要直接开始，不能放进待办；关闭 Goal 后可以存为待办。");
    if (worktree && file) return setError("新建工作树需要直接开始。取消新建工作树后可以放进待办。");
    if (switchesLeadBranch && file) return setError("在项目原目录切换分支需要直接开始任务。");
    if (resume && file) return setError("接续的会话不能放进待办：直接点「接续」，第一句话可以不写。");
    if (resume && draft.pick.profileId !== CLAUDE_SUBSCRIPTION) return setError("接续已有会话只能用 Claude 订阅：先在下面选回它。");
    if (!resume && !draft.text.trim() && (file || attach.empty)) return setError(file ? "写一句话再放进待办。" : "写一句话或添加图片、文件再开始。");
    if (!file && !profileId) return setError("先选一个模型。");
    // A 子会话设定 lives with the session it is sent to: a filed task has none yet (2026-11-05).
    if (file && Object.entries(draft.refs ?? {}).some(([name, r]) => r.kind === "subsession" && draft.text.includes(`@${name}`))) return setError("放进待办不带子会话设定：直接开始，或者先去掉 @子会话。");
    if (attach.uploading) return setError("图片还在上传，稍等一下。");
    if (attach.failed) return setError("有图片上传失败，请移除或重新添加后再试。");
    setBusy(true);
    if (!file) setStarting(resume ? "正在接续会话…" : `正在启动 ${executorBot?.name ?? shortModel(profile)}…`);
    setError("");
    try {
      const { text, ids: images } = resourceMessage(draftText(draft), attach.images);
      const setups = draft.refs ? subSessionSetups(draft.text, new Map(Object.entries(draft.refs))) : [];
      const { refs: _refs, ...rest } = draft;
      if (routingConfig && !routingGroup) delete rest.routingGroupId;
      // An older Host has no shared lead tree (2026-12-02): it is not offered the choice, so it gets none.
      if (!settings?.leadTrees) delete rest.leadWorktree;
      if (!leadBranch) delete rest.leadBranch;
      const title = rest.title.trim() || (resume ? resume.title : resourceTitle(draft.text)) || "";
      const created = await submitDraft(link, { ...rest, title, text, localLead, ...(executorBot ? { pick: { profileId, model: null }, options: {} } : {}) }, file, images, resume?.id, setups, runtime, worktree, dialog?.create);
      setResume(null);
      attach.reset();
      reset({ projectId: draft.projectId, topicId: draft.topicId });
      onCreated(created.task, created.session);
    } catch (err) {
      if (err instanceof GoalStartError) setPendingGoal(err.pending);
      const oldHost = file && attach.images.length > 0 && err instanceof HostApiError && err.message === "firstMessage must be text";
      setError(oldHost ? "当前运行的 Studio 后台还不支持把图片存进待办。草稿已保留，等会话结束后重启新版 Studio 再试。" : err instanceof Error ? err.message : String(err));
      setBusy(false);
      setStarting(null);
    }
  }

  async function recoverGoal(retry: boolean) {
    if (!pendingGoal || busy) return;
    setBusy(true);
    setError("");
    try {
      const created = await existingGoalStart(link, pendingGoal);
      if (retry) await activateDraftGoal(link, pendingGoal, true);
      else if (pendingGoal.onCanvas) await call(link, "PUT /api/tasks/:id/canvas", { id: pendingGoal.taskId }, { onCanvas: true });
      savePendingGoalStart(null);
      attach.reset();
      reset({ projectId: draft.projectId, topicId: draft.topicId });
      onCreated(created.task, created.session);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  /** A session picked in 接续已有会话: the task's name and project from it, the Claude subscription as the model. */
  function pickResume(s: OutsideSession) {
    setPickingResume(false);
    setResume(s);
    setError("");
    update({ title: s.title.slice(0, 100), goal: undefined, localLead: undefined, ...(subscription ? { pick: { profileId: subscription.id, model: null } } : {}) });
    if (s.workspaceId) rows.pickProject(s.workspaceId);
    requestAnimationFrame(() => input.current?.focus());
  }

  async function addProject(path?: string) {
    const dir = path ?? (await pickFolder());
    if (!dir) return;
    try {
      const ws = await call(link, "POST /api/workspaces", {}, { path: dir });
      rows.pickProject(ws.id);
    } catch (err) {
      setError(err instanceof HostApiError ? err.message : String(err));
    }
  }

  // Alt 1–6: quick model picks; Alt E: one effort up.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Not in 「在别的设备上」: its models are the other computer's.
      if (!e.altKey || e.ctrlKey || remoteMode || draft.executor || ultra.dialog) return;
      if (/^[1-6]$/.test(e.key)) {
        const t = tilePicks(profiles, draft.pick)[Number(e.key) - 1];
        if (t) {
          e.preventDefault();
          update({ pick: t });
        }
      } else if (e.key.toLowerCase() === "e" && model) {
        e.preventDefault();
        const next = nextEffort(model.efforts, draft.options.effort ?? model.defaultEffort);
        if (next) void ultra.effort(next);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [profiles, draft, model, update, remoteMode, ultra]);

  const wrap = (panel: ReactNode) => dialog
    ? <Modal portal label={dialog.label} className="draft-task-modal" busy={busy} closeOnBackdrop={false} onClose={onBack}>{panel}</Modal>
    : panel;

  if (pendingGoal) return wrap(
    <section className="draft-page" aria-label="新任务">
      <div className="page-head"><BackButton label={backLabel} onClick={onBack} /></div>
      <div className="draft-wrap"><div className="draft goal-content" data-testid="draft-goal-recovery">
        <h1 className="draft-ask">会话已创建，Goal 待确认</h1>
        <p className="draft-lede">目标已保留。重试只会使用这个会话，已有的目标和执行状态会保留。</p>
        <div className="goal-objective">{pendingGoal.goal.objective}</div>
        {error && <div className="form-error" role="alert">{error}</div>}
        <div className="goal-actions">
          <button className="btn-primary" disabled={busy} onClick={() => void recoverGoal(true)} data-testid="draft-goal-retry">{busy ? "正在处理…" : "重试开启 Goal"}</button>
          <button className="btn-ghost" disabled={busy} onClick={() => void recoverGoal(false)} data-testid="draft-goal-open">进入已建会话</button>
          <button className="link-btn" disabled={busy} onClick={() => { savePendingGoalStart(null); setPendingGoal(null); setError(""); }} data-testid="draft-goal-discard">保留会话，重新填写</button>
        </div>
      </div></div>
    </section>
  );

  return wrap(
    <section className="draft-page" aria-label="新任务">
      {ultra.dialog}
      <div className="page-head">
        {dialog ? <>
          <strong>{dialog.label}</strong>
          <span className="spacer" />
          <button type="button" className="btn-ghost small" disabled={busy} onClick={onBack}>取消</button>
        </> : <>
          <BackButton label={backLabel} onClick={onBack} />
          <span className="page-crumb">/ 新任务</span>
          <span className="spacer" />
          <span className="page-crumb">草稿自动保存，离开也不会丢</span>
        </>}
      </div>
      <div className="draft-wrap">
        <div className="draft">
          <div className="draft-head">
            <div className="draft-ask-row">
              <h1 className="draft-ask">要推进什么？</h1>
              <div className="draft-head-actions">
                {remoteShown && (
                  <span className="perm draft-side" role="group" aria-label="在哪台电脑上" data-testid="draft-side">
                    <button type="button" aria-pressed={!remoteMode} onClick={() => setSide("here")}>
                      在这台电脑上
                    </button>
                    <button type="button" aria-pressed={remoteMode} disabled={!!executor} title={executor ? "移除执行机器人后可切换设备" : undefined} onClick={() => { setSide("remote"); update({ goal: undefined, localLead: undefined }); }} data-testid="draft-side-remote">
                      在别的设备上
                    </button>
                  </span>
                )}
                {!remoteMode && subscription && (
                  <button type="button" className="btn-ghost small draft-resume-btn" disabled={!!executor} onClick={() => setPickingResume(true)} title={executor ? "移除执行机器人后可接续已有会话" : "把终端或 Claude 桌面版里开的 Claude 会话接过来，在这里接着做"} data-testid="draft-resume-open">
                    <IconRotateCcw />
                    <span>接续已有会话…</span>
                  </button>
                )}
              </div>
            </div>
            <p className="draft-lede">
              {remoteMode ? "任务建在你的另一台电脑上，会话在那边跑、用那边的模型账号；能选什么、要不要那边点同意，由它的「远程设置」定。" : "写下第一句话就能开始。项目、专题和模型都在下面，点一下就换。"}
            </p>
          </div>
          {dialog && <div className="draft-source">{dialog.note}</div>}

          {remoteMode ? (
            <RemoteDraft
              link={link}
              remote={remote}
              {...(remoteDevice ? { initialDevice: remoteDevice } : {})}
              tasks={tasks}
              draft={draft}
              update={update}
              onDone={() => reset({ projectId: draft.projectId, topicId: draft.topicId })}
              onOpenTask={(taskId, sessionId) => onOpenRemote?.(taskId, sessionId)}
            />
          ) : (
          <>
          {/* V1 layout: compact single-row context pills (项目 / 专题 / 自定义名称), reusing ChoicePicker for search & grouping. */}
          <div className="draft-where">
            <div className="draft-context-bar">
              <button
                type="button"
                className={selectedProject ? "draft-pill active" : "draft-pill"}
                aria-label={`项目：${selectedProject?.name ?? "不选"}`}
                aria-haspopup="dialog"
                title={selectedProject?.path ?? "不指定项目：在公共目录里运行"}
                onClick={() => setPicking({ kind: "project", query: "" })}
                onKeyDown={openPickerOnType("project")}
                data-testid="draft-project-pick"
              >
                <IconFolder />
                <span className="draft-pill-k">项目</span>
                <span className={selectedProject ? "draft-pill-v" : "draft-pill-v none"}>{selectedProject?.name ?? "不选"}</span>
                {selectedProject && rows.preferred.includes(selectedProject.id) && <span className="chip-tag">{GROUP_HEADINGS.topic}</span>}
                <IconChevronDown />
              </button>
              <button
                type="button"
                className={topic ? "draft-pill active" : "draft-pill"}
                aria-label={`专题：${topic?.title ?? "不选"}`}
                aria-haspopup="dialog"
                title={topic?.title ?? "不选专题"}
                onClick={() => setPicking({ kind: "topic", query: "" })}
                onKeyDown={openPickerOnType("topic")}
                data-testid="draft-topic-pick"
              >
                <IconHash />
                <span className="draft-pill-k">专题</span>
                <span className={topic ? "draft-pill-v" : "draft-pill-v none"}>{topic?.title ?? "不选"}</span>
                <IconChevronDown />
              </button>
              {!dialog && topic && (
                <label
                  className={localLead ? "draft-pill active draft-lead-pill" : "draft-pill draft-lead-pill"}
                  title={localLeadUnavailable || "主控任务：拆分任务、派工和验收"}
                >
                  <input
                    type="checkbox"
                    checked={localLead}
                    disabled={busy || !localLead && !!localLeadUnavailable}
                    onChange={(e) => { update({ localLead: e.target.checked }); setError(""); }}
                    data-testid="draft-lead"
                  />
                  <span className={localLead ? "draft-lead-check on" : "draft-lead-check"} aria-hidden="true">
                    {localLead && <IconCheck />}
                  </span>
                  <span className={localLead ? "draft-pill-v" : undefined}>主控任务</span>
                </label>
              )}
              {localLead && routingGroups.length > 0 && (
                <button ref={routingButton} type="button" className="draft-pill active"
                  aria-label={`主控派工组：${routingLabel}`} aria-haspopup="dialog" aria-expanded={picking?.kind === "routing"}
                  title={routingLabel} disabled={busy}
                  onClick={() => setPicking({ kind: "routing", query: "" })} onKeyDown={openPickerOnType("routing")}>
                  <span className="draft-pill-k">派工组</span>
                  <span className="draft-pill-v">{routingLabel}</span>
                  <IconChevronDown />
                </button>
              )}
              {!titleOpen && (
                <button
                  type="button"
                  className={draft.title ? "draft-pill active" : "draft-pill ghost"}
                  onClick={() => {
                    setTitleOpen(true);
                    requestAnimationFrame(() => titleInput.current?.focus());
                  }}
                  data-testid="draft-title-toggle"
                >
                  <IconPlus />
                  <span className={draft.title ? "draft-pill-v" : undefined}>{draft.title || "自定义名称"}</span>
                </button>
              )}
            </div>
            {!dialog && topic && localLead && localLeadUnavailable && (
              <div className="draft-lead-note">{localLeadUnavailable}</div>
            )}
            {titleOpen && (
              <div className="draft-title-drawer">
                <span className="draft-title-lab">名称</span>
                <input
                  ref={titleInput}
                  className="draft-title"
                  value={draft.title}
                  onChange={(e) => update({ title: e.target.value })}
                  placeholder="可不填，用第一句话当名字；之后随时可以改"
                  aria-label="任务名"
                  maxLength={100}
                />
                <button
                  type="button"
                  className="draft-title-close"
                  aria-label="收起任务名"
                  title="收起任务名"
                  onClick={() => setTitleOpen(false)}
                >
                  <IconX />
                </button>
              </div>
            )}
          </div>

          {resume && (
            <div className="draft-resume" data-testid="draft-resume">
              <div className="draft-resume-head">
                <span className="pick-lab">接续</span>
                <span className="draft-resume-title">{resume.title}</span>
                <span className="draft-resume-sub">
                  {SOURCE_LABEL[resume.source]} · {relativeTime(resume.lastModified)}
                </span>
                <button type="button" className="link-btn" onClick={() => setPickingResume(true)}>
                  换一个
                </button>
                <button type="button" className="link-btn" onClick={() => setResume(null)} data-testid="draft-resume-clear">
                  不接续了
                </button>
              </div>
              {(() => {
                const project = projects.find((w) => w.id === draft.projectId);
                if (project && sameDir(project.path, resume.cwd)) return null;
                return (
                  <span className="draft-resume-note" data-testid="draft-resume-where">
                    原来在 <code>{resume.cwd}</code> 里工作，接过来后在{project ? <>项目目录 <code>{project.path}</code></> : "公共目录"}里继续。
                    {!resume.workspaceId && (
                      <>
                        {" "}
                        <button type="button" className="link-btn" onClick={() => void addProject(resume.cwd)} data-testid="draft-resume-add-project">
                          把原目录添加为项目
                        </button>
                      </>
                    )}
                  </span>
                );
              })()}
              <span className="draft-resume-note">接过来的是一份副本，原会话不动。第一句话可以不写：不写就只接过来，等你发消息。</span>
            </div>
          )}

          <div
            className={dragging ? "draft-composer dropping" : "draft-composer"}
            onDragOver={(e) => {
              if (attach.onDragOver(e)) setDragging(true);
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
            }}
            onDrop={(e) => {
              setDragging(false);
              attach.onDrop(e);
            }}
          >
            {draft.goal && <div className="draft-goal" data-testid="draft-goal-options">
              {!continuous && <GoalTag disabled={busy} onCancel={toggleGoal} />}
              {(runtime === "codex" || runtime === "dsh") && <label>
                {runtime === "codex" ? "Token 预算" : "续跑轮数上限"}
                <input inputMode="numeric" placeholder="可选" value={runtime === "codex" ? draft.goal.tokenBudget : draft.goal.roundBudget}
                  onChange={e => update({ goal: { ...draft.goal!, [runtime === "codex" ? "tokenBudget" : "roundBudget"]: e.target.value } })} data-testid="draft-goal-budget" />
              </label>}
              {!supportsGoal(runtime) && <span className="form-error" role="alert">这个模型尚未接入 Goal，请取消目标或换一个模型。</span>}
              {attach.images.length > 0 && <span>目标暂不支持图片，可以引用文件。</span>}
            </div>}
            <AttachmentInput
              ref={input}
              attach={attach}
              value={draft.text}
              rows={3}
              aria-label="第一句话"
              placeholder={draft.goal ? "描述要完成的目标，含引用最多 4000 字。开始后会持续执行。" : resume ? "接过来后先说的话，可以不写。打 @ 引用项目、任务或文件。" : `比如：导入器遇到网络错误直接崩，给 fetch 加上失败重试，最多 3 次。打 @ ${canMentionExecutor ? "选择执行机器人，或" : ""}引用项目、任务或文件。`}
              onChange={(text) => {
                update({ text });
              }}
              onSelect={(selection) => { mentions.track(selection); slash.track(selection); }}
              mentions={mentions.names}
              skills={slash.skills}
              onOpenSkill={slash.openSkill}
              onKeyDown={(e) => {
                if (slash.onKeyDown(e)) return;
                if (mentions.onKeyDown(e)) return;
                const action = taskEnter.action(e);
                if (action) {
                  e.preventDefault();
                  if (!e.repeat) void submit(action === "todo");
                }
              }}
            />
            <MentionList mentions={mentions} />
            <SlashMenu slash={slash} inline />
            {!executor && drawer && <div className="draft-model-picker" id={modelPickerId} onKeyDown={e => {
              if (e.key === "Escape") { setDrawer(false); modelButton.current?.focus(); }
            }}>
              <ModelDrawer profiles={drawerProfiles} choices={drawerChoices} pick={draft.pick} onPick={(pick, isDefault) => {
                update({ pick: isDefault ? { ...pick, model: null } : pick });
                setDrawer(false);
                modelButton.current?.focus();
              }} />
            </div>}
            {/* DeepSeek · DSH with 工作区可写 in a project not set up for its sandbox (2026-10-23). */}
            <SandboxHint
              link={link}
              workspaceId={draft.projectId ?? workspaces.find((w) => w.builtin === "common")?.id}
              active={!localLead && runtime === "dsh" && (executor ? botPermission : permission) === "workspace-write"}
              onUseFull={executor ? undefined : () => update({ options: { ...draft.options, permission: DSH_FULL_ACCESS } })}
            />
            {!executor && presets.length > 0 && (
              <div className="cbar presets" role="group" aria-label="常用预设">
                <span className="pick-lab">预设</span>
                {presets
                  .filter((p) => !isHiddenPick(p.profileId, p.options.model) && profiles.some((x) => x.id === p.profileId && !x.hidden && !x.unavailable))
                  .map((p) => {
                    const pick = { profileId: p.profileId, model: p.options.model ?? null };
                    const { model: _model, ...rest } = p.options;
                    const active = samePick(pick, draft.pick) && sameOptions(rest, draft.options);
                    return (
                      <button key={p.id} type="button" className="chip small" aria-pressed={active} onClick={() => update({ pick, options: rest })} data-testid="preset-chip">
                        {p.name}
                      </button>
                    );
                  })}
              </div>
            )}
            <div className="cbar draft-foot">
              <div className="draft-foot-left draft-tools">
                <ComposerAddMenu attach={attach} fileInputId="draft-attach-input" disabled={busy} goal={{
                  detail: executor ? "移除执行机器人后可开启" : resume ? "接续后可在会话内开启" : draft.goal ? "已开启，点击关闭" : supportsGoal(runtime) ? "把第一句话作为持续目标" : "当前模型暂不支持",
                  action: goalDisabled ? undefined : () => {
                    toggleGoal();
                    setDrawer(false);
                    input.current?.focus();
                  },
                }} />
                <button
                  type="button"
                  className={worktreeActive || leadBranch ? "draft-worktree-btn active" : "round-btn attach draft-worktree-btn"}
                  aria-label="分支与工作树"
                  aria-haspopup="dialog"
                  aria-expanded={(!!worktreeWorkspace && worktreeDialog === worktreeWorkspace) || (leadWorktreeAvailable && leadWorktreeDialog)}
                  aria-pressed={worktreeActive}
                  title={worktree ? worktreeLabel : leadBranch ? `${leadBranch} · ${leadWorktreeOn ? "独立工作树" : "项目原目录"}` : leadWorktreeOn ? "独立工作树：Git 项目里主控和执行任务共用一棵工作树，主控只读" : leadWorktreeAvailable ? "独立工作树已关闭：主控和执行任务都在项目原目录" : worktreeWorkspace ? "分支与工作树" : resume ? "接续已有会话时无法设置分支与工作树" : localLead ? "主控任务使用当前项目，执行任务可以设置工作树" : "选择项目后可设置分支与工作树"}
                  disabled={busy || (!worktreeWorkspace && !leadWorktreeAvailable)}
                  onClick={() => {
                    if (leadWorktreeAvailable) setLeadWorktreeDialog(true);
                    else if (worktreeWorkspace) setWorktreeDialog(worktreeWorkspace);
                  }}
                  data-testid="draft-worktree-open"
                >
                  {worktreeActive || leadBranch ? (
                    <>
                      {worktreeActive ? <IconWorktree /> : <IconBranch />}
                      <span className="draft-worktree-label">{leadBranch ? (leadWorktreeOn ? `${leadBranch} · 独立工作树` : leadBranch) : leadWorktreeOn ? "独立工作树" : worktreeLabel}</span>
                    </>
                  ) : (
                    <IconBranch />
                  )}
                </button>
                <button
                  type="button"
                  className="draft-tool-btn draft-templates"
                  aria-label="提示词模板"
                  onClick={() => mentions.askTemplate(input.current?.selectionStart ?? draft.text.length)}
                  disabled={busy}
                  title="打开提示词模板，选择后插入第一句话"
                  data-testid="draft-templates"
                >
                  <IconRead />
                  <span>模板</span>
                </button>
                <span className="draft-foot-sep" aria-hidden="true" />
                {executor ? <>
                  <span className="bot-identity draft-executor" data-testid="draft-executor">
                    <BotAvatar name={executorBot?.name ?? executor.name} avatar={executorBot?.avatar} size={20} />
                    <span>{executorBot?.name ?? executor.name} 执行</span>
                    <button type="button" className="btn-ghost small" aria-label="移除执行机器人" disabled={busy} data-testid="draft-executor-clear" onClick={() => {
                      update({ executor: undefined });
                      setError("");
                      input.current?.focus();
                    }}>×</button>
                  </span>
                  {executorBot ? <span className="composer-permission" data-risky={RISKY_PERMISSIONS.has(botPermission) || botPermission === DSH_FULL_ACCESS || undefined}>
                    <IconShield />{[pickLabel(profile, model?.id ?? selectedModel, choices?.models).main, botEffort ? effortLabel(botEffort) : "", botPermissionLabel].filter(Boolean).join(" · ")}
                  </span> : <span className="drawer-note">执行机器人不可用</span>}
                </> : <>
                  <button ref={modelButton} type="button" className="seg-btn composer-model-pick" aria-expanded={drawer} aria-controls={drawer ? modelPickerId : undefined} title="选择模型" data-testid="all-models" onClick={() => setDrawer(!drawer)}>
                    <Mark profile={profile} small /><span>{pickLabel(profile, model?.id ?? draft.pick.model, choices?.models).main}</span><IconChevronDown />
                  </button>
                  {model?.fast && !model.efforts.length && <FastToggle {...fastProps} iconOnly />}
                  {model && model.efforts.length > 0 && (
                    <EffortPicker key={draft.pick.profileId + "/" + model.id} efforts={model.efforts} value={draft.options.effort ?? null} fallback={model.defaultEffort}
                      fastControl={<FastToggle {...fastProps} iconOnly />}
                      continuous={continuous ? { active: !!draft.goal, action: toggleGoal } : undefined}
                      modelLabel={pickLabel(profile, model.id, choices?.models).main} onChange={ultra.effort}
                      onOpen={() => setDrawer(false)} onModel={() => setDrawer(true)} />
                  )}
                  {localLead ? <span className="drawer-note" data-testid="draft-lead-permission">主控只读项目，具体修改交给执行任务</span> : choices ? (
                    <label className="composer-permission" data-risky={permission && (RISKY_PERMISSIONS.has(permission) || permission === DSH_FULL_ACCESS) || undefined}>
                      <IconShield /><select aria-label="权限" value={permission ?? ""} onChange={e => ultra.permission(e.target.value)}>
                        {choices.permissions.map(p => <option key={p.id} value={p.id} disabled={!!p.unavailable} title={p.unavailable ?? p.description}>{p.label}</option>)}
                      </select>
                    </label>
                  ) : (
                    <span className="drawer-note">正在读取这个模型的选项…</span>
                  )}
                </>}
              </div>
              <div className="draft-foot-right draft-actions">
                <button type="button" className="btn-ghost" onClick={() => void submit(true)} disabled={busy || !!executor || !!resume || !!worktree || switchesLeadBranch || !!draft.goal || !draft.text.trim() || attach.uploading || attach.failed} title={executor ? "移除执行机器人后可放进待办" : resume ? "接续的会话不能放进待办" : worktree ? "新建工作树需要直接开始" : switchesLeadBranch ? "在项目原目录切换分支需要直接开始" : draft.goal ? "关闭 Goal 后可以放进待办" : attach.uploading ? "图片正在上传" : attach.failed ? "请移除或重新添加上传失败的图片" : "保存第一句话和附件，稍后再开会话"} data-testid="draft-file">
                  放进待办 {todoShortcut !== "off" && <kbd>{TODO_SHORTCUTS[todoShortcut]}</kbd>}
                </button>
                <button type="button" className="btn-primary" onClick={() => void submit(false)} disabled={busy || !profileId || (!resume && !draft.text.trim() && attach.empty)} data-testid="draft-start">
                  {busy ? (resume ? "正在接续…" : "正在开始…") : resume ? "接续" : draft.goal ? "开始 Goal" : "开始"} <kbd aria-hidden="true">{PRIMARY_ENTER_LABELS[taskEnter.startKey]}</kbd>
                </button>
              </div>
            </div>
          </div>

          <div className="foot-hints">
            <span>
              <kbd>@</kbd>{canMentionExecutor ? "选择执行机器人，引用项目、任务、文件" : "引用项目、任务、文件"}
            </span>
            {!executor && <>
              <span><kbd>Alt 1–4</kbd>换常用模型</span>
              <span><kbd>Alt E</kbd>思考强度加一档</span>
            </>}
            <span className="foot-where" data-testid="scope-hint">
              <span className="draft-where-dot" aria-hidden="true" />
              {where}
            </span>
          </div>
          {error && (
            <span className="form-error" role="alert">
              {error}
            </span>
          )}
          </>
          )}
        </div>
      </div>
      {leadWorktreeAvailable && leadWorktreeDialog && (
        <LeadWorktreeDialog
          key={leadBranchWorkspace}
          link={link}
          workspaceId={leadBranchWorkspace}
          enabled={leadWorktreeOn}
          selectedBranch={leadBranch}
          onClose={() => setLeadWorktreeDialog(false)}
          onApply={(enabled, branch) => {
            update({ leadWorktree: enabled ? undefined : false, leadBranch: branch });
            setLeadWorktreeDialog(false);
            setError("");
          }}
        />
      )}
      {worktreeWorkspace && worktreeDialog === worktreeWorkspace && (
        <WorktreeDialog
          link={link}
          workspaceId={worktreeWorkspace}
          choice={worktree}
          onClose={() => setWorktreeDialog(undefined)}
          onApply={(choice) => {
            setWorktreeSelection(choice ? { workspaceId: worktreeWorkspace, choice } : undefined);
            setWorktreeDialog(undefined);
            setError("");
          }}
        />
      )}
      {finding && draft.projectId && (
        <FileSelector
          link={link}
          workspaceId={draft.projectId}
          initialQuery={finding.query}
          onPick={(path) => attach.addFiles([path])}
          onClose={() => {
            setFinding(null);
            requestAnimationFrame(() => input.current?.focus());
          }}
        />
      )}
      {mentions.askingTemplate && (
        <PromptTemplateDialog
          link={link}
          workspaceId={draft.projectId}
          projects={projects}
          onDone={(body) => {
            const caret = mentions.finishTemplate(body);
            requestAnimationFrame(() => {
              input.current?.focus();
              if (caret !== null) input.current?.setSelectionRange(caret, caret);
            });
          }}
        />
      )}
      {mentions.askingSubsession && (
        <SubSessionDialog
          link={link}
          profiles={profiles}
          defaultPick={draft.pick}
          notes={settings?.subsessionNotes ?? []}
          onDone={(spec) => {
            const caret = mentions.finishSubsession(spec);
            requestAnimationFrame(() => {
              input.current?.focus();
              if (caret !== null) input.current?.setSelectionRange(caret, caret);
            });
          }}
        />
      )}
      {picking && currentPicker && (
        <ChoicePicker
          {...currentPicker}
          initialQuery={picking.query}
          footerAction={picking.kind === "project" && window.amo?.pickDirectory ? (
            <button type="button" className="link-btn" onClick={() => { setPicking(null); void addProject(); }}>
              + 添加项目
            </button>
          ) : undefined}
          onPick={(id) => {
            currentPicker.onPick(id);
            setPicking(null);
            requestAnimationFrame(() => input.current?.focus());
          }}
          onClose={() => {
            setPicking(null);
            requestAnimationFrame(() => {
              if (picking.kind === "routing") routingButton.current?.focus();
              else input.current?.focus();
            });
          }}
        />
      )}
      {pickingResume && <ResumePicker link={link} projects={projects} projectId={draft.projectId} onPick={pickResume} onClose={() => setPickingResume(false)} />}
      {starting && <StartingCover label={starting} />}
    </section>
  );
}
