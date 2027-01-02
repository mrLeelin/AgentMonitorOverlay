import { supportsGoal, acceptsBotMessages } from "@amo-studio/protocol";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { EXECUTION_HINTS, EXECUTION_LABELS, executionModeRank, executionRule, modelExecution, sessionExecutionMode, type TaskExecutionChoice } from "@amo-studio/protocol";
import { ComposerPermission } from "../chat/PermissionPicker.js";
import { exactPermission, inheritedPermission } from "../chat/executionDisplay.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { showToast } from "../lib/toast.js";
import { BackButton } from "../shell/BackButton.js";
import { type ModelProfile, type Point, type Session, type Task, type Topic, type Workspace } from "@amo-studio/protocol";
import { CapabilityChips, capabilityChoices } from "../bots/CapabilityChips.js";
import { useBots, useBotGroups } from "../bots/roster.js";
import type { Scope } from "../board/Board.js";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { useFreshModels, activeModel, sameOptions, useChoicesFor, useProfileChoices } from "../lib/choices.js";
import { isHiddenPick, samePick } from "../lib/recents.js";
import { pickable, pickFolder, shortModel } from "../lib/profiles.js";
import { StartingCover } from "../lib/StartingCover.js";
import { useSettings } from "../settings/useSettings.js";
import { PRIMARY_ENTER_LABELS, TODO_SHORTCUTS, useTaskEnter } from "../chat/inputPrefs.js";
import { FastToggle, Mark, nextEffort, pickLabel } from "../chat/pickers.js";
import { EffortPicker, useUltraGuard, withEffort } from "../chat/EffortPicker.js";
import { SandboxHint } from "../settings/SandboxHint.js";
import { draftText, LOCAL_LEAD_MODEL_REQUIRED, submitDraft, supportsLocalLead, useTaskDraft, type CreateTaskFromDraft, type TaskDraft } from "./draft.js";
import { writeSessionDraft } from "../task/sessionDraft.js";
import { writeStoredJson } from "../lib/stored.js";
import { rememberInput } from "../task/inputHistory.js";
import { Modal } from "../lib/Modal.js";
import { ModelDrawer, tilePicks } from "./ModelRow.js";
import { LeadWorktreeDialog, WorktreeDialog } from "./WorktreeDialog.js";
import { useLeadCheckout } from "./useLeadCheckout.js";
import { WorktreeSettingsPending } from "../settings/worktreeSettings.js";
import { ChoicePicker } from "./ChoiceRow.js";
import { GROUP_HEADINGS } from "./choices.js";
import { useDraftChoices } from "./useDraftChoices.js";
import { MentionList, useComposerMentions } from "../attach/useMentions.js";
import { FileSelector } from "../attach/FileSelector.js";
import { PromptTemplateDialog } from "../attach/PromptTemplateDialog.js";
import { recipientSendKey, recipientSettings, sendBotRequests, useBotRecipients } from "../attach/useBotRecipients.js";
import { joinBotDrop } from "../bots/botDrag.js";
import { useAttachments } from "../attach/useAttachments.js";
import { AttachmentInput } from "../attach/AttachmentInput.js";
import { SlashMenu, useSlashCommands } from "../chat/cli/SlashMenu.js";
import type { ResourceInputHandle } from "../attach/ResourceInput.js";
import { resourceMessage, resourceTitle } from "../attach/inlineResources.js";
import { ComposerAddMenu } from "../attach/ComposerAddMenu.js";
import { IconBranch, IconCheck, IconChevronDown, IconFolder, IconHash, IconPlus, IconRead, IconRotateCcw, IconWorktree, IconX } from "../chat/icons.js";
import { ResumePicker, SOURCE_LABEL } from "./ResumePicker.js";
import { relativeTime } from "../lib/status.js";
import type { OutsideSession } from "@amo-studio/protocol";
import { activateDraftGoal, existingGoalStart, GoalStartError, readPendingGoalStart, savePendingGoalStart } from "./goalStart.js";
import { goalCommand } from "../chat/goalMode.js";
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
  canvasCenter?: Point;
  todoOnly?: boolean;
  participant?: { id: string; name: string };
  /** What "←" says: where it returns (看板 or 画布). */
  backLabel?: string;
  onBack(): void;
  /** `session` null: the task was only filed (放进待办). */
  onCreated(task: Task, session: Session | null): void;
  dialog?: { label: string; note: ReactNode; initial: Partial<TaskDraft>; create: CreateTaskFromDraft };
  /** A task created on another device: its copy here, once it has come. */
}

/**
 * 草稿任务页 (design/ui-directions/new-task.html): no dialog, the main area becomes an empty task. Projects and topics are
 * rows of chips (both may stay unpicked: no project runs in the common folder). The draft follows the shared composer shortcuts.
 */
export function NewTaskPage({ link, workspaces, topics, tasks, sessions = [], profiles, scope, todoOnly = false, canvasCenter, participant, backLabel = "看板", onBack, onCreated, dialog }: NewTaskPageProps) {
  const { draft, update, reset } = useTaskDraft(profiles, dialog?.initial);
  const taskEnter = useTaskEnter(draft.text);
  const { todoShortcut } = taskEnter;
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
  useFreshModels(link, drawerProfiles);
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
  const preferredGroups = useBotGroups(link);
  const capabilities = draft.capabilityBots ?? [];
  const hasCapabilities = capabilities.length > 0;
  const eligible = capabilityChoices(bots, projects.find(p => p.id === draft.projectId));
  const recipients = eligible.filter(acceptsBotMessages);
  const remaining = eligible.filter(bot => !capabilities.some(ref => ref.id === bot.id));
  const topic = rows.topic;
  const localLead = !dialog && !!topic && !!draft.localLead;
  const routingConfig = settings?.routingConfig;
  const routingGroups = routingConfig?.groups ?? [];
  const routingGroup = routingGroups.find((group) => group.id === draft.routingGroupId);
  const defaultRoutingGroup = routingGroups.find((group) => group.id === routingConfig?.defaultGroupId);
  const defaultRoutingLabel = defaultRoutingGroup ? `默认（${defaultRoutingGroup.name}）` : "不指定";
  const routingLabel = routingGroup?.name ?? defaultRoutingLabel;
  const profileId = draft.pick.profileId;
  const selectedModel = draft.pick.model;
  const { choices } = useProfileChoices(link, profileId);
  const model = choices ? activeModel(choices, selectedModel ? { model: selectedModel } : {}) : undefined;
  const profile = profiles.find((p) => p.id === profileId);
  const runtime = profile?.runtime;
  const [resume, setResume] = useState<OutsideSession | null>(null);
  const projectExecution = executionRule(settings?.executionPolicy, projects.find(p => p.id === draft.projectId));
  const draftExecutionChoice: TaskExecutionChoice = localLead ? "inherit" : draft.executionChoice ?? "inherit";
  const effectiveExecutionMode = draftExecutionChoice === "inherit" ? projectExecution?.mode : draftExecutionChoice;
  const grantScope = JSON.stringify([draft.projectId, projectExecution?.mode, settings?.executionPolicyRevision, profileId, localLead, !!resume]);
  const [confirmDraftExec, setConfirmDraftExec] = useState<{ mode: TaskExecutionChoice; scope: string }>();
  useEffect(() => { setConfirmDraftExec(undefined); }, [grantScope]);
  const inherited = inheritedPermission(runtime, choices, effectiveExecutionMode);
  const legacy = !localLead && draft.options.permission && (!effectiveExecutionMode || runtime && modelExecution(effectiveExecutionMode, runtime, draft.options.permission))
    ? draft.options.permission : undefined;
  const permission = legacy ?? inherited.id;
  const displayMode = legacy && runtime && effectiveExecutionMode ? modelExecution(effectiveExecutionMode, runtime, legacy)?.executionMode
    : legacy ? sessionExecutionMode({ permission: legacy }) : localLead ? effectiveExecutionMode : inherited.mode;
  const override = draftExecutionChoice !== "inherit" || !!legacy;
  const staleGrant = draftExecutionChoice !== "inherit" && draftExecutionChoice !== "read-only" &&
    (draft.executionProjectMode !== projectExecution?.mode || draft.executionPolicyRevision !== settings?.executionPolicyRevision);
  const following = inheritedPermission(runtime, choices, projectExecution?.mode);
  const selectedMode = !staleGrant && displayMode && displayMode !== "limited" ? displayMode : "";
  function changeExecution(next: TaskExecutionChoice, confirmed = false) {
    const target = next === "inherit" ? projectExecution?.mode ?? following.mode : next;
    const current = displayMode ?? effectiveExecutionMode;
    if (!confirmed && target !== "read-only" && (target === "full" || !target || (next === "inherit" && !projectExecution?.mode) || executionModeRank(target) > executionModeRank(current)
        || (next !== "inherit" && executionModeRank(next) > executionModeRank(projectExecution?.mode)))) {
      setConfirmDraftExec({ mode: next, scope: grantScope });
      return;
    }
    const { permission: _native, executionMode: _mode, standardPermissionPinned: _pin, ...options } = draft.options;
    update({
      options, executionChoice: next === "inherit" ? undefined : next,
      executionProjectMode: projectExecution?.mode, executionConfirmed: confirmed && next !== "inherit",
      executionPolicyRevision: next === "inherit" || next === "read-only" ? undefined : settings?.executionPolicyRevision,
      ...(target === "read-only" ? { worktreeSelection: undefined, leadBranch: undefined, ...(localLead ? { leadWorktree: false } : {}) } : {}),
    });
  }
  const ultra = useUltraGuard(runtime === "codex" && !localLead ? draft.pick.profileId + "/" + model?.id : null,
    draft.options.effort ?? model?.defaultEffort, permission, model?.defaultEffort,
    effort => update({ options: withEffort(draft.options, effort) }), () => changeExecution("full"));
  const fastProps = { fast: model?.fast, value: draft.options.fast ?? choices?.defaultFast, onChange: (fast: boolean) => update({ options: { ...draft.options, fast } }), disabled: busy };
  // 接续已有会话 (2026-11-05): the outside session picked; not kept in the draft (it may be taken on elsewhere meanwhile).
  const [pickingResume, setPickingResume] = useState(false);
  const goalDisabled = busy || (todoOnly && !draft.goal) || !!resume || hasCapabilities || !supportsGoal(runtime);
  const toggleGoal = () => {
    update({ goal: draft.goal ? undefined : { tokenBudget: "", roundBudget: "" } });
    setError("");
  };
  const subscription = profiles.find((p) => p.id === CLAUDE_SUBSCRIPTION && !p.hidden && !p.unavailable);
  const worktreeSelection = draft.worktreeSelection;
  const [worktreeDialog, setWorktreeDialog] = useState<string>();
  const [leadWorktreeDialog, setLeadWorktreeDialog] = useState(false);
  const worktreeWorkspace = !resume && !localLead && effectiveExecutionMode !== "read-only" ? projects.find((p) => p.id === draft.projectId)?.id : undefined;
  const worktreeProject = draft.projectId ? settings?.worktrees?.projects[draft.projectId] : undefined;
  const globalMode = settings?.worktrees?.checkoutMode;
  const worktree = worktreeWorkspace && worktreeSelection?.workspaceId === worktreeWorkspace ? worktreeSelection.choice : undefined;
  const selectedProject = projects.find((w) => w.id === draft.projectId);
  const leadCheckout = useLeadCheckout(link, settings, draft, localLead, selectedProject?.id);
  const checkoutBlocked = leadCheckout.blocked || !!worktree && !settings;
  const leadWorktreeAvailable = !dialog && !resume && localLead && effectiveExecutionMode !== "read-only" && !!settings?.leadTrees;
  const leadWorktreeOn = leadWorktreeAvailable && draft.leadWorktree !== false;
  const leadBranchWorkspace = leadWorktreeAvailable && settings?.leadBranches ? projects.find((p) => p.id === draft.projectId)?.id : undefined;
  const leadBranch = leadBranchWorkspace ? draft.leadBranch : undefined;
  const switchesLeadBranch = !!leadBranch && !leadWorktreeOn;
  const worktreeActive = !!worktree || leadWorktreeOn && !leadCheckout.inPlace && !leadCheckout.blocked;
  const localLeadUnavailable = resume ? "取消接续后可新建主控任务。" : worktree ? "取消新建工作树后可新建主控任务。" : !supportsLocalLead(runtime) ? LOCAL_LEAD_MODEL_REQUIRED : "";

  useEffect(() => {
    if (worktreeWorkspace !== worktreeDialog) setWorktreeDialog(undefined);
    if (!leadWorktreeAvailable) setLeadWorktreeDialog(false);
  }, [worktreeWorkspace, worktreeDialog, leadWorktreeAvailable]);

  // A fresh draft starts where the page was opened from (in a topic, with its one preferred project); a draft with text
  // keeps its own choices.
  useEffect(() => {
    if (!dialog && participant && scope.kind === "topic") {
      const fresh = !hasCapabilities && !draft.text.trim() && !draft.title.trim() && !draft.goal;
      const patch: Partial<TaskDraft> = fresh ? { projectId: null, ...rows.topicPatch(scope.id, null) } : {};
      const project = projects.find(p => p.id === (fresh ? patch.projectId : draft.projectId));
      if (!fresh && draft.topicId !== scope.id) {
        setError("有其他专题或未归专题的草稿，已原样保留。请先处理草稿，再从画布拖入机器人。");
      } else if (draft.goal || !botsEnabled || (project?.allowedBotIds && !project.allowedBotIds.includes(participant.id))) {
        if (fresh) update(patch);
        setError(draft.goal ? "Goal 草稿不能添加协作机器人。" : `当前项目不可用「${participant.name}」，请更换项目或机器人。`);
      } else if (!capabilities.some(ref => ref.id === participant.id)) {
        update({ ...patch, capabilityBots: [...capabilities, participant] });
      }
    } else if (!dialog && !hasCapabilities && !draft.text.trim() && !draft.worktreeSelection && !draft.leadBranch && !draft.leadCheckoutMode && draft.leadWorktree === undefined) {
      const projectId = scope.kind === "workspace" ? scope.id : null;
      update({ projectId, ...rows.topicPatch(scope.kind === "topic" ? scope.id : null, projectId) });
    }
    input.current?.focus();
    // Only when the page opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 找文件 from the @ list: the picked project's files.
  const [finding, setFinding] = useState<{ query: string } | null>(null);
  const canMentionCapability = botsEnabled && !resume && !draft.goal && eligible.length > 0;

  // @ refers to a project, a task or one of its sessions, or (once a project is picked) a file, as in a session's
  // composer (2026-10-29); it never sets the task's own project or topic.
  const mentions = useComposerMentions({
    link,
    text: draft.text,
    setText: (text) => update({ text }),
    tasks,
    bots: canMentionCapability ? recipients : undefined,
    capabilityHint: id => capabilities.some(ref => ref.id === id) ? "已加入" : undefined,
    onChooseBot: (bot, text) => {
      update({ capabilityBots: [...capabilities, { id: bot.id, name: bot.name }], text });
      setDrawer(false);
      setError("");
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
    routingConfig: localLead || draft.goal ? undefined : routingConfig,
  });
  const picked = mentions.bots(draft.text);
  const targets = useBotRecipients(link, recipients, picked, busy, { draft: draft.text, canDelegate: picked.length > 1, destinationsKey: "amo.botDestinations:new-task" });
  const slash = useSlashCommands({ link, session: null, draft: { profileId, workspaceId: draft.projectId }, text: draft.text, setText: mentions.change, actions: mentions.actions,
    goal: goalDisabled ? undefined : { select: () => { if (!draft.goal) toggleGoal(); } },
    onComplete: (caret) => requestAnimationFrame(() => input.current?.setSelectionRange(caret, caret)) });

  const projectCheckoutLabel = leadCheckout.label;
  const worktreeLabel = worktree ? !settings ? "等待读取工作树设置" : `${(worktree.sparse ?? (worktreeProject?.checkoutMode ?? globalMode) !== "full") ? "稀疏" : "完整"}工作树 · ${worktree.branch ?? "当前提交"}` : "";
  const worktreeWhere = worktree ? `（${worktreeLabel}）`
    : leadCheckout.inPlace ? "（原目录）"
    : worktreeActive && selectedProject ? `（共用工作树${leadBranch ? ` · ${leadBranch}` : ""}）`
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
    file = todoOnly || file;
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
    if (checkoutBlocked) return;
    if (staleGrant) return setError("默认权限已变化，请重新选择本任务的执行权限。");
    if (!file && !localLead && inherited.problem && !legacy) return setError(inherited.problem);
    if (localLead && localLeadUnavailable) return setError(localLeadUnavailable);
    if (capabilities.some(ref => !eligible.some(bot => bot.id === ref.id))) return setError("有协作机器人在当前项目不可用，请移除后再开始。");
    const routingIssue = mentions.routingError(draft.text);
    if (routingIssue || (draft.goal && mentions.routing(draft.text).length)) return setError(routingIssue ?? "目标模式不支持指定子会话派工组。");
    const { recipients, delegated } = targets;
    if (recipients.length) {
      if (file || !canMentionCapability) return setError("给机器人发消息需要直接开始普通任务。");
      if (targets.input.botMentions.length !== recipients.length) return setError("机器人已改名或不可用，请重新选择。");
      if (mentions.routing(draft.text).length) return setError("请将派工组提及另发。");
      if (!targets.requestText(draft.text)) return setError("请输入要交给机器人的事。");
    }
    if (draft.goal && file) return setError("Goal 需要直接开始，不能放进待办；关闭 Goal 后可以存为待办。");
    if (worktree && file) return setError("新建工作树需要直接开始。取消新建工作树后可以放进待办。");
    if (switchesLeadBranch && file) return setError("在项目原目录切换分支需要直接开始任务。");
    if (resume && file) return setError("接续的会话不能放进待办：直接点「接续」，第一句话可以不写。");
    if (resume && draft.pick.profileId !== CLAUDE_SUBSCRIPTION) return setError("接续已有会话只能用 Claude 订阅：先在下面选回它。");
    if (!resume && !draft.text.trim() && (file || attach.empty)) return setError(file ? "写一句话再放进待办。" : "写一句话或添加图片、文件再开始。");
    if (!file && !profileId) return setError("先选一个模型。");
    if (attach.uploading) return setError("图片还在上传，稍等一下。");
    if (attach.failed) return setError("有图片上传失败，请移除或重新添加后再试。");
    setBusy(true);
    if (!file) setStarting(resume ? "正在接续会话…" : `正在启动 ${shortModel(profile)}…`);
    setError("");
    try {
      const { text, ids: images } = resourceMessage(draftText(draft), attach.images);
      const { refs: _refs, ...rest } = draft;
      if (rest.executionChoice === "read-only") rest.executionProjectMode = projectExecution?.mode;
      if (!legacy) {
        rest.options = { ...rest.options };
        delete rest.options.permission;
      }
      if (routingConfig && !routingGroup) delete rest.routingGroupId;
      // An older Host has no shared lead tree (2026-12-02): it is not offered the choice, so it gets none.
      if (!settings?.leadTrees) delete rest.leadWorktree;
      else if (localLead) rest.leadWorktree = leadCheckout.leadWorktree;
      if (!leadBranch) delete rest.leadBranch;
      if (!leadBranchWorkspace || !globalMode || !leadWorktreeOn) delete rest.leadCheckoutMode;
      const title = rest.title.trim() || (resume ? resume.title : resourceTitle(draft.text)) || "";
      // 草稿会跨页面复用，点击位置只属于本次打开的专题。
      const center = scope.kind === "topic" && scope.id === draft.topicId ? canvasCenter : undefined;
      const at = Date.now();
      const created = await submitDraft(link, { ...rest, title: title || (recipients.length ? draft.text.trim().slice(0, 60) : ""), text: recipients.length ? "" : text, localLead, canvasCenter: center }, file, recipients.length ? [] : images, resume?.id, runtime, worktree, dialog?.create);
      if (created.session && recipients.length) {
        const sourceSessionId = created.session.id;
        const id = crypto.randomUUID();
        const picks = new Map(Object.entries(draft.refs ?? {}));
        try {
          if (delegated) await call(link, "POST /api/bot-mentions", {}, { id, sourceSessionId, text, recipients, ...(images.length ? { attachments: images } : {}) });
          else {
            const direct = recipients.length > 1 ? text : resourceMessage(mentions.preview(targets.requestText(draft.text)), attach.images).text;
            await sendBotRequests(link, id, recipients, direct, sourceSessionId, images);
          }
          rememberInput(sourceSessionId, draft.text, picks, { at, routing: { recipients, delegated }, ...(delegated ? { sent: text } : {}) });
        } catch (err) {
          // Keep the same receipt key and destinations when the new thread retries a partial send.
          writeSessionDraft(sourceSessionId, draft.text, at, false, "", picks);
          writeStoredJson("amo.botDestinations:" + sourceSessionId, recipientSettings(picked, recipients, delegated));
          writeStoredJson("amo.botSend:" + sourceSessionId, { id, key: recipientSendKey(sourceSessionId, draft.text, images, picked, recipients, delegated), resolved: true });
          showToast({ text: "任务已创建，机器人消息未确认送达。草稿已保留在新会话。" + String(err) });
        }
      } else if (created.session) rememberInput(created.session.id, draft.text, new Map(Object.entries(draft.refs ?? {})), { at, sent: text });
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
    update({ title: s.title.slice(0, 100), goal: undefined, localLead: undefined, worktreeSelection: undefined, ...(subscription ? { pick: { profileId: subscription.id, model: null } } : {}) });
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
      if (!e.altKey || e.ctrlKey || ultra.dialog) return;
      if (/^[1-6]$/.test(e.key)) {
        const t = tilePicks(profiles, draft.pick)[Number(e.key) - 1];
        if (t) {
          e.preventDefault();
          update({ pick: t });
        }
      } else if (e.key.toLowerCase() === "e" && model) {
        e.preventDefault();
        const next = nextEffort(model.efforts, draft.options.effort ?? model.defaultEffort, runtime === "codex");
        if (next) void ultra.effort(next);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [profiles, draft, model, update, ultra]);

  const wrap = (panel: ReactNode) => dialog
    ? <Modal portal label={dialog.label} className="draft-task-modal" busy={busy} closeOnBackdrop={false} onClose={onBack}>{panel}</Modal>
    : panel;

  if (pendingGoal) return wrap(
    <section className="draft-page" aria-label="新任务">
      <div data-dialog-grip={dialog ? "" : undefined} className="page-head"><BackButton label={backLabel} onClick={onBack} /></div>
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
      <div data-dialog-grip={dialog ? "" : undefined} className="page-head">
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
          <div data-dialog-grip={dialog ? "" : undefined} className="draft-head">
            <div className="draft-ask-row">
              <h1 className="draft-ask">{todoOnly ? "新建待办任务" : "要推进什么？"}</h1>
              <div className="draft-head-actions">
                {!todoOnly && subscription && (
                  <button type="button" className="btn-ghost small draft-resume-btn" disabled={hasCapabilities} onClick={() => setPickingResume(true)} title={hasCapabilities ? "移除协作机器人后可接续已有会话" : "把终端或 Claude 桌面版里开的 Claude 会话接过来，在这里接着做"} data-testid="draft-resume-open">
                    <IconRotateCcw />
                    <span>接续已有会话…</span>
                  </button>
                )}
              </div>
            </div>
            <p className="draft-lede">
              写下第一句话就能开始。项目、专题和模型都在下面，点一下就换。
            </p>
          </div>
          {dialog && <div className="draft-source">{dialog.note}</div>}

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
              {!dialog && (
                <label className={draft.requireUserReview ? "draft-pill active draft-lead-pill" : "draft-pill draft-lead-pill"}
                  title="提交最终交付后由我确认或退回。下级仍由直属主控验收。">
                  <input type="checkbox" checked={!!draft.requireUserReview} disabled={busy} data-testid="draft-personal-review"
                    onChange={e => update({ requireUserReview: e.target.checked || undefined })}/>
                  <span className={draft.requireUserReview ? "draft-lead-check on" : "draft-lead-check"} aria-hidden="true">
                    {draft.requireUserReview && <IconCheck/>}
                  </span>
                  <span className={draft.requireUserReview ? "draft-pill-v" : undefined}>本人验收</span>
                </label>
              )}
              {localLead && (botsEnabled && preferredGroups.length > 0 || !!draft.preferredBotGroupId) && (
                <label className="draft-pill" title="只有匹配工作且有资格的成员才会被优先推荐，不发群消息">
                  <select aria-label="优先从团队找人" disabled={busy} className="draft-bot-roster" value={draft.preferredBotGroupId ?? ""}
                    onChange={e => update({ preferredBotGroupId: e.target.value || undefined })}>
                    <option value="">优先从团队找人（可选）</option>
                    {draft.preferredBotGroupId && (!botsEnabled || !preferredGroups.some(g=>g.id===draft.preferredBotGroupId)) &&
                      <option value={draft.preferredBotGroupId} disabled>原团队不可用，请重新选择</option>}
                    {botsEnabled && preferredGroups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
                  </select>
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
            {leadCheckout.notice && <div className="draft-lead-note">{leadCheckout.notice}</div>}
            {worktree && !settings && <WorktreeSettingsPending link={link} />}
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
            {canMentionCapability && !busy && <div className="draft-bot-drop" {...joinBotDrop(remaining, id => {
              const bot = remaining.find(b => b.id === id);
              if (bot) update({ capabilityBots: [...capabilities, { id, name: bot.name }] });
            })}>＋ 拖到这里加入任务</div>}
            <CapabilityChips refs={capabilities} bots={eligible} disabled={busy} onRemove={id => {
              update({ capabilityBots: capabilities.filter(ref => ref.id !== id) });
              setError("");
              input.current?.focus();
            }} onAdd={id => {
              const bot = remaining.find(b => b.id === id);
              if (bot) update({ capabilityBots: [...capabilities, { id, name: bot.name }] });
              input.current?.focus();
            }} />
            {draft.goal && <div className="draft-goal" data-testid="draft-goal-options">
              <GoalTag disabled={busy} onCancel={toggleGoal} />
              {(runtime === "codex" || runtime === "dsh") && <label>
                {runtime === "codex" ? "Token 预算" : "续跑轮数上限"}
                <input inputMode="numeric" placeholder="可选" value={runtime === "codex" ? draft.goal.tokenBudget : draft.goal.roundBudget}
                  onChange={e => update({ goal: { ...draft.goal!, [runtime === "codex" ? "tokenBudget" : "roundBudget"]: e.target.value } })} data-testid="draft-goal-budget" />
              </label>}
              {!supportsGoal(runtime) && <span className="form-error" role="alert">这个模型尚未接入 Goal，请取消目标或换一个模型。</span>}
              {attach.images.length > 0 && <span>目标暂不支持图片，可以引用文件。</span>}
            </div>}
            {targets.menu}
            {targets.preview}
            <AttachmentInput
              {...targets.input}
              dropBot={busy ? undefined : mentions.dropBot}
              ref={input}
              attach={attach}
              value={draft.text}
              rows={3}
              aria-label="第一句话"
              placeholder={draft.goal ? "描述要完成的目标，含引用最多 4000 字。开始后会持续执行。" : resume ? "接过来后先说的话，可以不写。打 @ 引用项目、任务或文件。" : `比如：导入器遇到网络错误直接崩，给 fetch 加上失败重试，最多 3 次。打 @ ${canMentionCapability ? "给机器人发消息、添加协作，或" : ""}引用项目、任务或文件。`}
              onChange={mentions.change} mentionOffsets={mentions.offsets}
              onSelect={(selection) => { mentions.track(selection); slash.track(selection); }}
              mentions={mentions.names}
              mentionKinds={mentions.kinds} routingIds={mentions.routingIds}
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
            {drawer && <div className="draft-model-picker" id={modelPickerId} onKeyDown={e => {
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
              active={!localLead && runtime === "dsh" && permission === "workspace-write"}
            />
            {presets.length > 0 && (
              <div className="cbar presets" role="group" aria-label="常用预设">
                <span className="pick-lab">预设</span>
                {presets
                  .filter((p) => !isHiddenPick(p.profileId, p.options.model) && profiles.some((x) => x.id === p.profileId && !x.hidden && !x.unavailable))
                  .map((p) => {
                    const pick = { profileId: p.profileId, model: p.options.model ?? null };
                    const { model: _model, permission: _ignored, ...rest } = p.options;
                    const active = samePick(pick, draft.pick) && sameOptions(rest, draft.options);
                    return (
                      <button key={p.id} type="button" className="chip small" aria-pressed={active} onClick={() => update({ pick, options: { ...rest, permission: draft.options.permission } })} data-testid="preset-chip">
                        {p.name}
                      </button>
                    );
                  })}
              </div>
            )}
            <div className="cbar draft-foot">
              <div className="draft-foot-left draft-tools">
                <ComposerAddMenu attach={attach} fileInputId="draft-attach-input" disabled={busy} goal={{
                  detail: todoOnly && !draft.goal ? "待办任务暂不启动 Goal" : hasCapabilities ? "移除协作机器人后可开启" : resume ? "接续后可在会话内开启" : draft.goal ? "已开启，点击关闭" : supportsGoal(runtime) ? "把第一句话作为持续目标" : "当前模型暂不支持",
                  action: goalDisabled ? undefined : () => {
                    toggleGoal();
                    setDrawer(false);
                    input.current?.focus();
                  },
                }} />
                {!todoOnly && <button
                  type="button"
                  className={worktreeActive || leadBranch ? "draft-worktree-btn active" : "round-btn attach draft-worktree-btn"}
                  aria-label="分支与工作树"
                  aria-haspopup="dialog"
                  aria-expanded={(!!worktreeWorkspace && worktreeDialog === worktreeWorkspace) || (leadWorktreeAvailable && leadWorktreeDialog)}
                  aria-pressed={worktreeActive}
                  title={worktree ? worktreeLabel : leadCheckout.blocked ? "请先确认主控的工作目录" : leadCheckout.inPlace ? "当前项目没有可用提交，主控和执行卡将在原目录工作" : leadBranch ? `${leadBranch} · ${leadWorktreeOn ? "独立工作树" : "项目原目录"}` : leadWorktreeOn ? "主控和执行任务共用一棵独立工作树，执行权限不变" : leadWorktreeAvailable ? "独立工作树已关闭，主控和执行任务都在项目原目录" : worktreeWorkspace ? "分支与工作树" : resume ? "接续已有会话时无法设置分支与工作树" : localLead ? "主控任务使用当前项目，执行任务可以设置工作树" : "选择项目后可设置分支与工作树"}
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
                      <span className="draft-worktree-label">{leadBranch ? (worktreeActive ? `${leadBranch} · 独立工作树` : leadBranch) : leadWorktreeOn ? "独立工作树" : worktreeLabel}</span>
                    </>
                  ) : (
                    <IconBranch />
                  )}
                </button>}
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
                <button ref={modelButton} type="button" className="seg-btn composer-model-pick" aria-expanded={drawer} aria-controls={drawer ? modelPickerId : undefined} title="选择模型" data-testid="all-models" onClick={() => setDrawer(!drawer)}>
                  <Mark profile={profile} small /><span>{pickLabel(profile, model?.id ?? draft.pick.model, choices?.models).main}</span><IconChevronDown />
                </button>
                {model?.fast && !model.efforts.length && <FastToggle {...fastProps} iconOnly />}
                {model && model.efforts.length > 0 && (
                  <EffortPicker key={draft.pick.profileId + "/" + model.id} efforts={model.efforts} value={draft.options.effort ?? null} fallback={model.defaultEffort}
                    fastControl={<FastToggle {...fastProps} iconOnly />}
                    isGpt={runtime === "codex"} continuous={settings?.modelPrefs?.[profileId]?.continuousMode === true}
                    modelLabel={pickLabel(profile, model.id, choices?.models).main} onChange={ultra.effort}
                    onOpen={() => setDrawer(false)} onModel={() => setDrawer(true)} />
                )}
                {!localLead && <ComposerPermission testId="draft-execution-choice" label="新任务执行权限"
                  disabled={busy || !choices} value={selectedMode || undefined} risky={displayMode === "full"}
                  text={staleGrant ? "请重新选择权限" : !selectedMode ? inherited.label :
                    EXECUTION_LABELS[selectedMode] + (!override && projectExecution?.mode === selectedMode ? " · 全局默认" : "")}
                  available={mode => !!exactPermission(mode, runtime, choices)} onChange={mode => changeExecution(mode)} />}
                {!localLead && draft.executionConfirmed && (draftExecutionChoice === "standard" || draftExecutionChoice === "full") &&
                  executionModeRank(draftExecutionChoice) > executionModeRank(projectExecution?.mode) &&
                  <span className="drawer-note">例外可写</span>}
                {!localLead && override && <button type="button" className="link-btn" disabled={busy} data-testid="draft-execution-reset"
                  onClick={() => changeExecution("inherit")}>恢复跟随</button>}
                {localLead ? <span className="drawer-note" data-testid="draft-lead-permission">主控 · 协调与验收</span> : !legacy && (inherited.problem || inherited.narrowed) ?
                  <span className="drawer-note">{inherited.problem || "此渠道仅支持只读，换用兼容渠道后可开发"}</span> : null}
              </div>
              <div className="draft-foot-right draft-actions">
                <button type="button" className={todoOnly ? "btn-primary" : "btn-ghost"} onClick={() => void submit(true)} disabled={busy || checkoutBlocked || !!resume || !!worktree || switchesLeadBranch || !!draft.goal || !draft.text.trim() || attach.uploading || attach.failed} title={resume ? "接续的会话不能放进待办" : worktree ? "新建工作树需要直接开始" : switchesLeadBranch ? "在项目原目录切换分支需要直接开始" : draft.goal ? "关闭 Goal 后可以放进待办" : attach.uploading ? "图片正在上传" : attach.failed ? "请移除或重新添加上传失败的图片" : "保存第一句话和附件，稍后再开会话"} data-testid="draft-file">
                  放进待办 {todoOnly ? <kbd>{PRIMARY_ENTER_LABELS[taskEnter.startKey]}</kbd> : todoShortcut !== "off" && <kbd>{TODO_SHORTCUTS[todoShortcut]}</kbd>}
                </button>
                {!todoOnly && <button type="button" className="btn-primary" onClick={() => void submit(false)} disabled={busy || checkoutBlocked || !profileId || (!resume && !draft.text.trim() && attach.empty)} data-testid="draft-start">
                  {busy ? (resume ? "正在接续…" : "正在开始…") : resume ? "接续" : draft.goal ? "开始 Goal" : "开始"} <kbd aria-hidden="true">{PRIMARY_ENTER_LABELS[taskEnter.startKey]}</kbd>
                </button>}
              </div>
            </div>
          </div>

          <div className="foot-hints">
            <span>
              <kbd>@</kbd>{canMentionCapability ? "添加机器人，引用项目、任务、文件" : "引用项目、任务、文件"}{!localLead && !draft.goal && routingGroups.length > 0 ? "，选择派工组" : ""}
            </span>
            <span><kbd>Alt 1–4</kbd>换常用模型</span>
            <span><kbd>Alt E</kbd>思考强度加一档</span>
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
        </div>
      </div>
      {leadWorktreeAvailable && leadWorktreeDialog && (
        <LeadWorktreeDialog
          key={leadBranchWorkspace}
          link={link}
          workspaceId={leadBranchWorkspace}
          project={worktreeProject}
          globalMode={globalMode}
          selectedMode={draft.leadCheckoutMode}
          enabled={leadWorktreeOn}
          selectedBranch={leadBranch}
          onClose={() => setLeadWorktreeDialog(false)}
          onApply={(enabled, branch, leadCheckoutMode) => {
            update({ leadWorktree: enabled, leadBranch: branch, leadCheckoutMode });
            leadCheckout.retry();
            setLeadWorktreeDialog(false);
            setError("");
          }}
        />
      )}
      {worktreeWorkspace && worktreeDialog === worktreeWorkspace && (
        <WorktreeDialog
          link={link}
          workspaceId={worktreeWorkspace}
          project={worktreeProject}
          globalMode={globalMode}
          settingsPending={!settings}
          choice={worktree}
          onClose={() => setWorktreeDialog(undefined)}
          onApply={(choice) => {
            update({ worktreeSelection: choice ? { workspaceId: worktreeWorkspace, choice } : undefined });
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
            // The composer stays mounted. A delayed focus would steal the next picker's first keystroke.
            input.current?.focus();
          }}
          onClose={() => {
            setPicking(null);
            if (picking.kind === "routing") routingButton.current?.focus();
            else input.current?.focus();
          }}
        />
      )}
      {confirmDraftExec && confirmDraftExec.scope === grantScope && (
        <ConfirmDialog
          title={confirmDraftExec.mode === "inherit" ? "确认恢复跟随" : "确认提高新任务执行权限"}
          action="确认授权"
          danger={(confirmDraftExec.mode === "inherit" ? following.mode : confirmDraftExec.mode) === "full"}
          onCancel={() => setConfirmDraftExec(undefined)}
          onConfirm={() => {
            changeExecution(confirmDraftExec.mode, true);
            setConfirmDraftExec(undefined);
          }}
        >
          <div className="execution-preview-lines">
            <div>目标任务：{draft.title.trim() || "新建任务"}</div>
            <div>所属项目：{selectedProject?.name ?? "公共目录"}（当前默认：{projectExecution?.mode ? EXECUTION_LABELS[projectExecution.mode] : "沿用渠道默认"}）</div>
            <div>调整档位：{displayMode ? EXECUTION_LABELS[displayMode] : "渠道默认"} → {confirmDraftExec.mode === "inherit" ? following.label : EXECUTION_LABELS[confirmDraftExec.mode]}</div>
            <div>{confirmDraftExec.mode !== "inherit" ? EXECUTION_HINTS[confirmDraftExec.mode] : following.mode ? EXECUTION_HINTS[following.mode] : "渠道默认可能允许写入。"}</div>
            {!localLead && runtime === "codex" && (draft.options.effort ?? model?.defaultEffort) === "ultra" &&
              (confirmDraftExec.mode === "inherit" ? following.mode : confirmDraftExec.mode) === "full" &&
              <div>Ultra 深度推理将搭配完全访问，命令、联网和项目外文件修改无需逐次询问。</div>}
            <div>仅限本任务。派工时按执行者的权限自动安排，审核卡始终只读。</div>
          </div>
          {confirmDraftExec.mode !== "inherit" && <p>恢复跟随、改为只读、归档、转交或跨项目派工后例外失效。</p>}
        </ConfirmDialog>
      )}
      {pickingResume && <ResumePicker link={link} projects={projects} projectId={draft.projectId} onPick={pickResume} onClose={() => setPickingResume(false)} />}
      {starting && <StartingCover label={starting} />}
    </section>
  );
}
