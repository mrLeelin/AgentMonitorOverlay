import { useState, type RefObject } from "react";
import { projectWorkspaces, type StateSnapshot } from "@amo-studio/protocol";
import { FileSelector } from "../attach/FileSelector.js";
import { PromptTemplateDialog } from "../attach/PromptTemplateDialog.js";
import { useComposerMentions } from "../attach/useMentions.js";
import { editedPicks, mentionOffsets, retainedMentions, type MentionPick } from "../attach/mentions.js";
import type { ResourceInputHandle } from "../attach/ResourceInput.js";
import type { AttachmentsState } from "../attach/useAttachments.js";
import type { HostLink } from "../host/client.js";
import { markFileMessage } from "../marks/open.js";
import { readStoredJson, writeStored, writeStoredJson } from "../lib/stored.js";

function readPicks(key: string): ReadonlyMap<string, MentionPick> {
  const saved = readStoredJson(key);
  const picks = new Map<string, MentionPick>();
  if (saved && typeof saved === "object") {
    for (const [name, pick] of Object.entries(saved)) {
      if (typeof pick?.id !== "string") continue;
      if (pick.kind === "team" && Array.isArray(pick.botIds) && pick.botIds.every((id: unknown) => typeof id === "string")) picks.set(name, pick);
      if (pick.kind === "topic" || pick.kind === "task" || pick.kind === "bot" || pick.kind === "session" || (pick.kind === "project" && typeof pick.path === "string")) picks.set(name, pick);
    }
  }
  return picks;
}

type ReferenceScope = { workspaceId?: string; invitations?: Parameters<typeof useComposerMentions>[0]["invitations"] };

export function useBotComposerReferences<Scope extends ReferenceScope>({ link, field, picksKey, text, setText, state, bots, workspaceId: defaultWorkspaceId, attach, referenceName, scopeForPicks }: {
  link: HostLink; field: RefObject<ResourceInputHandle | null>; picksKey: string; text: string; setText(value: string): void;
  state: Pick<StateSnapshot, "tasks" | "sessions" | "workspaces">; bots: Parameters<typeof useComposerMentions>[0]["bots"];
  workspaceId: string | null; attach: AttachmentsState;
  referenceName?: Parameters<typeof useComposerMentions>[0]["referenceName"];
  scopeForPicks?(picks: ReadonlyMap<string, MentionPick>): Scope;
}) {
  const { tasks, sessions, workspaces } = state;
  const projects = projectWorkspaces(workspaces);
  const [saved, setPicks] = useState(() => readPicks(picksKey));
  const picks = editedPicks(text, text, saved);
  // 文件选择和邀请名单须来自同一份已选引用，不能根据草稿正文另猜一个项目。
  const scope = scopeForPicks?.(picks);
  const workspaceId = scope?.workspaceId ?? defaultWorkspaceId;
  const [finding, setFinding] = useState<string | null>(null);
  function savePicks(next: ReadonlyMap<string, MentionPick>) {
    setPicks(next);
    if (next.size) writeStoredJson(picksKey, Object.fromEntries(next));
    else writeStored(picksKey, null);
  }
  function prunePicks(value: string, retainedAddress?: (name: string) => boolean) {
    if (picks.size) {
      const remaining = editedPicks(text, value, picks, retainedMentions(text, value, mentionOffsets(picks)));
      for (const [name, pick] of remaining) if (retainedAddress && (pick.kind === "team" || pick.kind === "bot") && !retainedAddress(name)) remaining.delete(name);
      if (remaining.size !== picks.size || [...remaining].some(([name, pick]) => picks.get(name) !== pick)) savePicks(remaining);
    }
  }
  const mentions = useComposerMentions({
    link, text, setText, tasks, sessions, projects, projectsAlways: true, workspaceId, current: null,
    bots, referenceName, invitations: scope?.invitations, picks: { value: picks, set: savePicks },
    onFile: (path) => attach.addFiles([path]), onMark: (ref) => attach.addRefs([ref]), onFind: setFinding, inlineFiles: true,
  });
  const references = { field, mentions, ...(workspaceId ? { find: () => setFinding("") } : {}) };
  const dialogs = <>
    {finding !== null && workspaceId && <FileSelector link={link} workspaceId={workspaceId} initialQuery={finding}
      onPick={(path) => attach.addFiles([path])} onMark={(path) => markFileMessage(link, path)}
      onClose={() => { setFinding(null); requestAnimationFrame(() => field.current?.focus()); }} />}
    {mentions.askingTemplate && <PromptTemplateDialog link={link} workspaceId={workspaceId} projects={projects} onDone={(body) => {
      const caret = mentions.finishTemplate(body);
      requestAnimationFrame(() => {
        field.current?.focus();
        if (caret !== null) field.current?.setSelectionRange(caret, caret);
      });
    }} />}
  </>;
  return { mentions, references, dialogs, picks, prunePicks, setPicks, savePicks, scope };
}
