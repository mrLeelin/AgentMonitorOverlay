import { movableDialog } from "../lib/dialogMove.js";
import { useEffect, useRef, useState } from "react";
import { useSettings } from "../settings/useSettings.js";
import { EXECUTION_HINTS, EXECUTION_LABELS, executionModeRank, executionRule, modelExecution, sessionExecutionMode, type TaskExecutionMode } from "@amo-studio/protocol";
import { ComposerPermission } from "../chat/PermissionPicker.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { exactPermission, inheritedPermission } from "../chat/executionDisplay.js";
import type { ModelProfile, Session, Task, Topic, Workspace } from "@amo-studio/protocol";
import { HostApiError, type HostLink } from "../host/client.js";
import { activeModel, useProfileChoices } from "../lib/choices.js";
import { samePick } from "../lib/recents.js";
import { EffortBars, FastToggle } from "../chat/pickers.js";
import { MentionList, useComposerMentions } from "../attach/useMentions.js";
import { capabilityChoices } from "../bots/CapabilityChips.js";
import { useBots } from "../bots/roster.js";
import { ResourceInput, type ResourceInputHandle } from "../attach/ResourceInput.js";
import { LOCAL_LEAD_MODEL_REQUIRED, submitDraft, supportsLocalLead, useTaskDraft } from "./draft.js";
import { ModelRow, tilePicks } from "./ModelRow.js";
import { ChoicePicker } from "./ChoiceRow.js";
import { GROUP_HEADINGS } from "./choices.js";
import { resourceSpans, resourceText } from "../attach/inlineResources.js";
import { useDraftChoices } from "./useDraftChoices.js";
import { useLeadCheckout } from "./useLeadCheckout.js";
import { readPendingGoalStart } from "./goalStart.js";
import { PRIMARY_ENTER_LABELS, TODO_SHORTCUTS, useTaskEnter } from "../chat/inputPrefs.js";

/**
 * 快速启动条 (Ctrl N, design/ui-directions/new-task.html): start from anywhere — the prompt, the topic and the
 * project — with the model and effort below. It writes the same draft as the draft task page (Ctrl+Shift+N opens that
 * page). 2026-10-29: the topic and the project are two small pickers (the topic's preferred project picked with it);
 * @ refers to projects, tasks and sessions as on the page, and # is plain text.
 */
export function QuickStart({
  link,
  workspaces,
  topics,
  tasks = [],
  sessions = [],
  profiles,
  onClose,
  onExpand,
  onCreated,
}: {
  link: HostLink;
  workspaces: readonly Workspace[];
  topics: readonly Topic[];
  tasks?: readonly Task[];
  sessions?: readonly Session[];
  profiles: readonly ModelProfile[];
  onClose(): void;
  /** Continue on the draft task page. */
  onExpand(): void;
  onCreated(task: Task, session: Session | null): void;
}) {
  const { draft, update, reset } = useTaskDraft(profiles);
  const taskEnter = useTaskEnter(draft.text);
  const { todoShortcut } = taskEnter;
  const rows = useDraftChoices({ draft, update, workspaces, topics, tasks });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [picking, setPicking] = useState<"topic" | "project" | null>(null);
  const input = useRef<ResourceInputHandle>(null);
  const settings = useSettings(link);
  const { choices } = useProfileChoices(link, draft.pick.profileId);
  const model = choices ? activeModel(choices, draft.pick.model ? { model: draft.pick.model } : {}) : undefined;
  const runtime = profiles.find((profile) => profile.id === draft.pick.profileId)?.runtime;
  const canLead = supportsLocalLead(runtime);
  const bots = useBots(link, settings?.botsEnabled !== false);
  const project = rows.projects.find((w) => w.id === draft.projectId);
  const projectMode = executionRule(settings?.executionPolicy, project)?.mode;
  const limit = draft.executionChoice && draft.executionChoice !== "inherit" ? draft.executionChoice : projectMode;
  const inherited = inheritedPermission(runtime, choices, limit);
  const chosen = draft.localLead ? limit : draft.options.permission && runtime && limit
    ? modelExecution(limit, runtime, draft.options.permission)?.executionMode ?? inherited.mode
    : sessionExecutionMode(draft.options) ?? inherited.mode;
  const scope = JSON.stringify([draft.projectId, draft.pick.profileId, draft.localLead, chosen, settings?.executionPolicyRevision]);
  const [pending, setPending] = useState<{ mode: TaskExecutionMode; scope: string }>();
  function selectMode(mode: TaskExecutionMode, confirmed = false) {
    if (!confirmed && mode !== "read-only" && (mode === "full" || executionModeRank(mode) > executionModeRank(chosen) || executionModeRank(mode) > executionModeRank(projectMode))) {
      setPending({ mode, scope });
      return;
    }
    const { permission, executionMode, standardPermissionPinned, ...options } = draft.options;
    update({ options, executionChoice: mode === projectMode ? undefined : mode, executionProjectMode: projectMode,
      executionConfirmed: confirmed && mode !== projectMode, executionPolicyRevision: settings?.executionPolicyRevision,
      ...(mode === "read-only" ? { worktreeSelection: undefined, leadBranch: undefined } : {}) });
    setPending(undefined);
  }
  // Choosing the first capability takes the same draft to the full page, where all references are visible.
  const mentions = useComposerMentions({
    bots: capabilityChoices(bots, project),
    onChooseBot: (bot, text) => update({ capabilityBots: [{ id: bot.id, name: bot.name }], text }),
    link,
    text: draft.text,
    setText: (text) => update({ text }),
    tasks,
    sessions,
    current: null,
    projects: rows.projects,
    projectsAlways: true,
    workspaceId: null,
    picks: { value: new Map(Object.entries(draft.refs ?? {})), set: (next) => update({ refs: Object.fromEntries(next) }) },
    onFile: () => {},
    onFind: () => {},
    // Template selection is available on the full page.
    templates: false,
    routingConfig: draft.localLead || draft.goal ? undefined : settings?.routingConfig,
  });
  useEffect(() => input.current?.focus(), []);
  // The quick bar cannot show an independent task checkout or a switch of the original branch.
  const needsFullPage = !!draft.executionConfirmed && draft.executionPolicyRevision !== settings?.executionPolicyRevision || !!draft.worktreeSelection || (draft.leadWorktree === false && !!draft.leadBranch) ||
    mentions.bots(draft.text).length > 0 || resourceSpans(draft.text).length > 0 || !!draft.capabilityBots?.length || !!draft.goal || !!readPendingGoalStart();
  // The full page displays the selected capabilities, resource previews and upload state.
  useEffect(() => { if (needsFullPage) onExpand(); }, [needsFullPage, onExpand]);

  const topic = rows.topic;
  const leadCheckout = useLeadCheckout(link, settings, draft, !!topic && !!draft.localLead);

  async function submit(file: boolean) {
    if (needsFullPage) return onExpand();
    if (!file && !draft.localLead && inherited.problem) return setError(inherited.problem);
    if (busy || leadCheckout.blocked) return;
    const issue = mentions.routingError(draft.text);
    if (issue) return setError(issue);
    if (!draft.text.trim()) return setError("写一句话再开始。");
    setBusy(true);
    setError("");
    try {
      const created = await submitDraft(link, { ...draft, executionProjectMode: projectMode, localLead: !!topic && !!draft.localLead, leadWorktree: leadCheckout.leadWorktree }, file, [], undefined, runtime);
      reset();
      onCreated(created.task, created.session);
    } catch (err) {
      setError(err instanceof HostApiError ? err.message : String(err));
      setBusy(false);
    }
  }

  const closePicker = () => {
    setPicking(null);
    requestAnimationFrame(() => input.current?.focus());
  };

  return (
    <div className="quick-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={movableDialog} className="quick" role="dialog" aria-label="快速新任务">
        <div data-dialog-grip="" className="quick-in">
          <span className="quick-spark" aria-hidden="true">
            ✳
          </span>
          <ResourceInput
            ref={input}
            value={needsFullPage ? resourceText(draft.text) : draft.text}
            resources={[]}
            aria-label="快速新任务"
            placeholder="一句话开始新任务，@ 添加机器人或引用项目、任务"
            onChange={mentions.change} mentionOffsets={mentions.offsets}
            onSelect={mentions.track}
            mentions={mentions.names}
            mentionKinds={mentions.kinds} routingIds={mentions.routingIds}
            onKeyDown={(e) => {
              if (mentions.onKeyDown(e)) return;
              if (e.key === "Escape") {
                e.preventDefault();
                onClose();
              } else if (e.key.toLowerCase() === "n" && e.ctrlKey && e.shiftKey) {
                e.preventDefault();
                onExpand();
              } else if (e.key === "Tab") {
                // Tab walks the 常用 tiles.
                e.preventDefault();
                const tiles = tilePicks(profiles, draft.pick);
                const i = tiles.findIndex((t) => samePick(t, draft.pick));
                const next = tiles[(i + (e.shiftKey ? tiles.length - 1 : 1)) % tiles.length];
                if (next) update({ pick: next });
              } else {
                const action = taskEnter.action(e);
                if (!action) return;
                e.preventDefault();
                if (!e.repeat) void submit(action === "todo");
              }
            }}
          />
        </div>
        <div className="quick-picks">
          <button type="button" className="quick-pick" aria-label={`专题：${topic?.title ?? "不选"}`} onClick={() => setPicking("topic")} data-testid="quick-topic">
            <span className="quick-pick-lab">专题</span>
            <span className={topic ? "quick-pick-value" : "quick-pick-value none"}>{topic?.title ?? "不选"}</span>
            <span aria-hidden="true">▾</span>
          </button>
          <button type="button" className="quick-pick" aria-label={`项目：${project?.name ?? "不选"}`} onClick={() => setPicking("project")} data-testid="quick-project">
            <span className="quick-pick-lab">项目</span>
            <span className={project ? "quick-pick-value" : "quick-pick-value none"}>{project?.name ?? "不选"}</span>
            {project && rows.preferred.includes(project.id) && <span className="chip-tag">{GROUP_HEADINGS.topic}</span>}
            <span aria-hidden="true">▾</span>
          </button>
          {draft.localLead ? <span className="quick-pick-value">主控 · 协调与验收</span> :
            <ComposerPermission label="快速新任务执行权限" testId="quick-execution" disabled={busy || !choices}
              text={chosen ? EXECUTION_LABELS[chosen] : inherited.label} value={chosen} risky={chosen === "full"}
              available={mode => !!exactPermission(mode, runtime, choices)} onChange={selectMode} />}
          {topic && <label className="quick-pick quick-lead" title={canLead ? "主控负责派工和验收，不直接修改项目文件" : LOCAL_LEAD_MODEL_REQUIRED}>
            <input type="checkbox" checked={!!draft.localLead} disabled={busy || (!draft.localLead && !canLead)} onChange={(e) => { update({ localLead: e.target.checked }); setError(""); }} data-testid="quick-lead" />
            主控任务
          </label>}
        </div>
        {topic && draft.localLead && !canLead && <span className="form-error quick-error" role="status">{LOCAL_LEAD_MODEL_REQUIRED}</span>}
        {leadCheckout.notice && <div className="quick-error">{leadCheckout.notice}</div>}
        <MentionList mentions={mentions} inline />
        {error && (
          <span className="form-error quick-error" role="alert">
            {error}
          </span>
        )}
        <div className="quick-foot">
          <ModelRow link={link} profiles={profiles} pick={draft.pick} onPick={(pick) => update({ pick })} drawer={false} small />
          {model && model.efforts.length > 0 && (
            <EffortBars key={draft.pick.profileId + "/" + model.id} continuous={runtime === "codex" ? settings?.modelPrefs?.[draft.pick.profileId]?.continuousMode === true : undefined} efforts={model.efforts} value={draft.options.effort ?? null} fallback={model.defaultEffort} onChange={(effort) => update({ options: { ...draft.options, effort } })} small />
          )}
          <FastToggle fast={model?.fast} value={draft.options.fast ?? choices?.defaultFast} onChange={(fast) => update({ options: { ...draft.options, fast } })} small />
          <span className="quick-hints">
            <button type="button" className="link-btn" onClick={() => void submit(false)} disabled={busy || leadCheckout.blocked}>
              <kbd aria-hidden="true">{PRIMARY_ENTER_LABELS[taskEnter.startKey]}</kbd>开始
            </button>
            <button type="button" className="link-btn" onClick={() => void submit(true)} disabled={busy || leadCheckout.blocked}>
              {todoShortcut !== "off" && <kbd>{TODO_SHORTCUTS[todoShortcut]}</kbd>}放进待办
            </button>
            <span>
              <kbd>Tab</kbd>换模型
            </span>
            <button type="button" className="link-btn" onClick={onExpand}>
              <kbd>Ctrl ⇧ N</kbd>展开
            </button>
          </span>
        </div>
      </div>
      {pending?.scope === scope && <ConfirmDialog title="确认提高新任务执行权限" action="确认授权"
        onCancel={() => setPending(undefined)} onConfirm={() => selectMode(pending.mode, true)} danger={pending.mode === "full"}>
        <p>本次新任务将使用{EXECUTION_LABELS[pending.mode]}。{EXECUTION_HINTS[pending.mode]}</p>
      </ConfirmDialog>}
      {picking && (
        <ChoicePicker
          noun={picking === "topic" ? "专题" : "项目"}
          choices={picking === "topic" ? rows.topicChoices : rows.projectChoices}
          selected={picking === "topic" ? draft.topicId : draft.projectId}
          noneLabel="不选"
          onPick={(id) => {
            if (picking === "topic") rows.pickTopic(id);
            else rows.pickProject(id);
            closePicker();
          }}
          onClose={closePicker}
        />
      )}
    </div>
  );
}
