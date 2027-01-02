import { useLayoutEffect, useRef, useState } from "react";
import { acceptsBotMessages, composeTodoOpening, sessionRoutingMention, splitAnnotationRefs, splitFileRefItems, type NewSessionInput, type RoutingConfig, type Session, type StudioBot, type Task, type Workspace } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { AttachmentInput } from "../attach/AttachmentInput.js";
import { ComposerAddMenu } from "../attach/ComposerAddMenu.js";
import { FileSelector } from "../attach/FileSelector.js";
import { PromptTemplateDialog } from "../attach/PromptTemplateDialog.js";
import type { ResourceInputHandle } from "../attach/ResourceInput.js";
import { resourceMessage } from "../attach/inlineResources.js";
import { splitMentionRefs, type MentionPick } from "../attach/mentions.js";
import { useAttachments } from "../attach/useAttachments.js";
import { useBotRecipients } from "../attach/useBotRecipients.js";
import { MentionList, useComposerMentions } from "../attach/useMentions.js";
import { CapabilityChips, capabilityChoices } from "../bots/CapabilityChips.js";
import { joinBotDrop } from "../bots/botDrag.js";
import { useTaskEnter } from "../chat/inputPrefs.js";
import { SlashMenu, useSlashCommands } from "../chat/cli/SlashMenu.js";
import { showError } from "../lib/toast.js";

/** Preserve the plain-text request for existing Hosts, including the original reference blocks. */
export function todoOpening(original: string, supplement: string, generated: boolean) {
  const at = splitMentionRefs(splitFileRefItems(splitAnnotationRefs(original).text).text).text.length;
  const extra = supplement.trim();
  return {
    text: !extra ? original : at === 0 ? extra + "\n\n" + original : original.slice(0, at) + "\n\n" + extra + original.slice(at),
    todoStart: generated ? "context" as const : { insertAt: at },
  };
}

export interface TodoDraft {
  value: string;
  change(value: string): void;
  picks?: { value: ReadonlyMap<string, MentionPick>; set(next: ReadonlyMap<string, MentionPick>): void };
  tasks?: readonly Task[];
  sessions?: readonly Session[];
  projects?: readonly Workspace[];
  bots?: readonly StudioBot[];
}

export function useTodoComposer(link: HostLink, task: Task, profileId: string, busy: boolean, submit: () => void, original?: string, draft?: TodoDraft, routingConfig?: RoutingConfig) {
  const input = useRef<ResourceInputHandle>(null);
  const [finding, setFinding] = useState<string | null>(null);
  const [joining, setJoining] = useState(false);
  const text = draft?.value ?? "";
  const enter = useTaskEnter(text, false);
  const setText = (next: string) => draft?.change(next);
  const attach = useAttachments(link, { text, insert: tokens => input.current?.insert(tokens) });
  const projects = draft?.projects ?? [];
  const eligible = capabilityChoices(draft?.bots ?? [], projects.find(p => p.id === task.workspaceId));
  const bots = eligible.filter(acceptsBotMessages);
  const joined = (id: string) => task.holderBot?.id === id || task.capabilityBots?.some(b => b.id === id);
  const changeCapability = (patch: { add: string } | { remove: string }) => {
    if (joining || busy) return;
    setJoining(true);
    void call(link, "PATCH /api/tasks/:id/capabilities", { id: task.id }, patch)
      .catch(error => showError(error instanceof Error ? error.message : String(error))).finally(() => setJoining(false));
  };
  const mentions = useComposerMentions({
    link, text, setText, projects, projectsAlways: true, workspaceId: task.workspaceId, current: null,
    tasks: draft?.tasks ?? [], sessions: draft?.sessions ?? [], picks: draft?.picks, bots,
    capabilityHint: id => joined(id) ? "已加入" : undefined,
    onChooseBot: task.holderSwitch ? undefined : (bot, next) => {
      if (joining || busy) return;
      setText(next);
      changeCapability({ add: bot.id });
    },
    inlineFiles: true, onFile: path => attach.addFiles([path]), onMark: ref => attach.addRefs([ref]), onFind: setFinding,
    routingConfig: task.lead ? undefined : routingConfig,
  });
  const targets = useBotRecipients(link, bots, mentions.bots(text), busy, { draft: text, destinationsKey: draft ? `amo.botDestinations:todo-supplement:${task.id}` : undefined });
  const pendingCaret = useRef<number | null | undefined>(undefined);
  const focus = (caret?: number | null) => { pendingCaret.current = caret ?? null; };
  useLayoutEffect(() => {
    const caret = pendingCaret.current;
    if (caret === undefined) return;
    pendingCaret.current = undefined;
    input.current?.focus();
    if (caret != null) input.current?.setSelectionRange(caret, caret);
  });
  const slash = useSlashCommands({ link, session: null, draft: { profileId, workspaceId: task.workspaceId }, text, setText: mentions.change, actions: mentions.actions, onComplete: focus });
  if (!original || !draft) return null;

  const filed = splitFileRefItems(splitAnnotationRefs(original).text);
  const brief = splitMentionRefs(filed.text).text;
  const images = task.firstMessageAttachments ?? [];
  const recipients = targets.recipients;
  const error = mentions.routingError(text) ||
    (mentions.routing(text).length && sessionRoutingMention(original) ? "待办说明已指定派工组，请移除补充指令中的派工组。" : "") ||
    (targets.input.botMentions.length !== recipients.length ? "提及的机器人已改名或不可用，请重新选择。" : "") ||
    (attach.failed ? "请移除或重新添加上传失败的图片。" : "");

  const opening = (): Pick<NewSessionInput, "text" | "attachments" | "todoStart"> => {
    const message = resourceMessage(mentions.preview(text.trim()), attach.images, { images: images.length, files: filed.refs.length });
    const attachments = [...images, ...message.ids];
    const media = attachments.length ? { attachments } : {};
    if (!recipients.length && !message.ids.length && !attach.files.length) return { ...todoOpening(original, message.text, !task.firstMessage), ...media };
    const todoStart = { bodyLength: task.firstMessage ? brief.length : null, supplement: message.text, addedImages: message.ids.length, ...(recipients.length ? { recipients } : {}) };
    return { text: composeTodoOpening(original, todoStart), todoStart, ...media };
  };

  return {
    brief, opening, blocked: !!error || attach.uploading || joining,
    tools: <ComposerAddMenu attach={attach} fileInputId="todo-attach-input" disabled={busy} attachmentsOnly references={{ field: input, mentions, find: () => setFinding("") }} />,
    editor: <>
      <div className="todo-composer" onDragOver={busy ? undefined : attach.onDragOver} onDrop={busy ? undefined : attach.onDrop}>
        {!task.holderSwitch && !busy && !joining && eligible.length > 0 && <div className="draft-bot-drop" {...joinBotDrop(eligible.filter(b => !joined(b.id)), add => changeCapability({ add }))}>＋ 拖到这里加入任务</div>}
        {!!task.capabilityBots?.length && !!draft.bots?.length && <CapabilityChips refs={task.capabilityBots} bots={eligible} disabled={busy || joining || !!task.holderSwitch} onAdd={add => changeCapability({ add })} onRemove={remove => changeCapability({ remove })} />}
        <AttachmentInput ref={input} attach={attach} imageOffset={images.length} aria-label="补充指令"
          placeholder="补充指令（可选） · @ 提及，$ 选择技能，可粘贴图片"
          value={text} onChange={mentions.change} mentionOffsets={mentions.offsets} disabled={busy} dropBot={busy ? undefined : mentions.dropBot} {...targets.input}
          mentions={mentions.names} mentionKinds={mentions.kinds} routingIds={mentions.routingIds}
          skills={slash.skills} onOpenSkill={slash.openSkill}
          onSelect={selection => { mentions.track(selection); slash.track(selection); }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || slash.onKeyDown(event) || mentions.onKeyDown(event)) return;
            if (text.trim() && enter.action(event) === "start") {
              event.preventDefault();
              if (!event.repeat) submit();
              return;
            }
            if (event.ctrlKey && event.key.toLowerCase() === "p") { event.preventDefault(); setFinding(""); }
          }} />
        <MentionList mentions={mentions} inline />
        <SlashMenu slash={slash} inline />
      </div>
      {error ? <span className="form-error" role="alert">{error}</span> : recipients.length > 0 && <span className="new-session-kicker">由新会话的 AI 转交给提及的机器人。点击头像可选择目标聊天。</span>}
      {targets.menu}
      {finding !== null && <FileSelector link={link} workspaceId={task.workspaceId} initialQuery={finding} onPick={path => attach.addFiles([path])} onClose={() => { setFinding(null); focus(); }} />}
      {mentions.askingTemplate && <PromptTemplateDialog link={link} workspaceId={task.workspaceId} projects={projects} onDone={body => focus(mentions.finishTemplate(body))} />}
    </>,
  };
}
