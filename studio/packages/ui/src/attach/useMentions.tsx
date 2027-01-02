import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useContext } from "react";
import { MentionTopics } from "./MentionNavigation.js";
import { absolutePath, type ProjectFile, type Session, type Task, type Workspace } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { mentionAt, withoutMention } from "../newtask/draft.js";
import { pinnedFirst, usePins } from "../lib/pins.js";
import { useFileMarks } from "../marks/useFileMarks.js";
import { enterKey } from "../chat/inputPrefs.js";
import type { SlashAction } from "../chat/cli/slash.js";
import type { FileRefItem } from "./refs.js";
import { fileToken } from "./inlineResources.js";
import { BotAvatar, BotGroupAvatar } from "../bots/BotAvatar.js";
import { UserCheck, UserPlus } from "lucide-react";
import { mentionPickKind, type RefLinkKind } from "./refKinds.js";
import { bindMention, boundMention, editedPicks, mentionGroups, mentionOffsets, mentionPosition, mentionSpans, moveMentions, needsBinding, QUICK_COMMIT, retainedMentions, routingMentions, routingMentionError, withMentionRefs, type MentionGroup, type MentionInsertion, type MentionOffsets, type MentionOption, type MentionPick } from "./mentions.js";

/**
 * @ in a session's composer: tasks, sessions of the same project or topic, recently changed files (or, once something
 * is typed, the project's files that match), the project's marked files (S12-D), and "找文件…" for the selector. A task
 * or session keeps "@名字" in the text and the message says which one it is; a file becomes a reference chip, a marked
 * one carrying its range and note. The / menu's AMO actions share this draft state because their dialogs
 * insert prompt text or add message metadata at the position where the action was selected.
 *
 * 2026-10-29: projects too (in the composer once something is typed). The new-task page and the quick bar use the same
 * list with no session of their own (`current` null): each task lists its sessions under it, the files are the picked
 * project's (`workspaceId`), and the picks live in the draft (`picks`) so they survive leaving the page.
 */
export function useComposerMentions(input: {
  link: HostLink;
  text: string;
  setText(next: string): void;
  tasks: readonly Task[];
  bots?: Parameters<typeof mentionGroups>[0]["bots"];
  invitations?: Parameters<typeof mentionGroups>[0]["invitations"];
  /** Team messages also route manually typed @names, so disambiguate a reference with the same name. */
  referenceName?(option: MentionOption): string;
  /** Capability references consume the query, without inserting a message recipient. */
  onChooseBot?(bot: Pick<MentionOption, "id" | "name">, text: string): void;
  capabilityHint?(id: string): string | undefined;
  sessions: readonly Session[];
  current: Session | null;
  /** A file was picked: its absolute path. */
  onFile(path: string): void;
  /** "找文件…": open the selector with what was typed after @. */
  onFind(query: string): void;
  /** A marked file was picked (a plain file reference without this). */
  onMark?(ref: FileRefItem): void;
  /** Rich composers keep the picked file at the @ position, instead of adding it to the old tray. */
  inlineFiles?: boolean;
  /** Projects to offer. */
  projects?: readonly Workspace[];
  /** Projects even for a bare "@" (the new-task page); otherwise only once something is typed. */
  projectsAlways?: boolean;
  /** Whose files and marks to offer, in place of the current session's project (null: none). */
  workspaceId?: string | null;
  /** Kept by the caller instead of here (the new-task draft). */
  picks?: { value: ReadonlyMap<string, MentionPick>; set(next: ReadonlyMap<string, MentionPick>): void };
  /** 提示词模板… (default: yes; not in a one-line field). */
  templates?: boolean;
  /** Only ordinary task messages can start AMO peers. */
  routingConfig?: Parameters<typeof mentionGroups>[0]["routingConfig"];
  commit?: boolean;
}) {
  const { link, text, tasks, sessions, current } = input;
  const [caret, setCaret] = useState<number | null>(null);
  const [highlight, setHighlight] = useState(0);
  const [ownPicked, setOwnPicked] = useState<ReadonlyMap<string, MentionPick>>(new Map());
  const saved = input.picks?.value ?? ownPicked;
  const picked = editedPicks(text, text, saved);
  const offsets = mentionOffsets(picked);
  const setPicked = (next: ReadonlyMap<string, MentionPick>) => input.picks ? input.picks.set(next) : setOwnPicked(next);
  function setText(next: string, kept?: MentionOffsets, selected?: [string, MentionPick]) {
    const refs = editedPicks(text, next, picked, kept ?? retainedMentions(text, next, offsets));
    if (selected) refs.set(...selected);
    input.setText(next);
    if (selected || refs.size !== saved.size || [...refs].some(([name, pick]) => saved.get(name) !== pick)) setPicked(refs);
  }
  function forMessage(message: string) {
    if (message === text) return picked;
    // Sending trims whitespace. Other transformed copies can carry passive references, never independent actions.
    return editedPicks(text, message, picked, message === text.trim() || message === text.trimStart()
      ? moveMentions(offsets, 0, text.length - text.trimStart().length, 0) : new Map());
  }
  const [files, setFiles] = useState<{ workspaceId: string; root: string; files: ProjectFile[] } | null>(null);
  const pins = usePins();
  const mention = caret === null ? null : mentionAt(text, caret);
  // Reopening a trimmed draft puts the caret right after its last tag. Enter should send it, not select it again.
  const active = mention?.sign === "@" && picked.get(mention.query)?.kind !== "routing" && picked.get(mention.query)?.binding?.at !== mention.start ? mention : null;
  const query = active?.query ?? null;
  const draftMode = input.workspaceId !== undefined;
  const workspaceId = draftMode ? (input.workspaceId ?? null) : (current?.workspaceId ?? null);
  // The project's marks, asked for once @ is first typed and kept current after that.
  const [wantMarks, setWantMarks] = useState(false);
  useEffect(() => {
    if (query !== null) setWantMarks(true);
  }, [query]);
  const { marks } = useFileMarks(link, workspaceId, wantMarks);
  // 快速提交: likewise for its「@快速提交」.
  const [commitAt, setCommitAt] = useState<number | null>(null);
  // 提示词模板…: likewise for the template's text.
  const [templateAt, setTemplateAt] = useState<number | null>(null);
  const commit = input.commit !== false && !!current && !current.archivedAt;
  const template = input.templates !== false && !current?.archivedAt;

  // Files come from the Host: the recent ones for a bare "@", matches once something is typed (debounced).
  useEffect(() => {
    if (query === null || !workspaceId) return;
    let stale = false;
    const timer = setTimeout(
      () => {
        const request = query
          ? call(link, "GET /api/workspaces/:id/files", { id: workspaceId }, undefined, { q: query, limit: "5" })
          : call(link, "GET /api/workspaces/:id/files/recent", { id: workspaceId }, undefined, { limit: "5" });
        request.then((r) => !stale && setFiles({ workspaceId, root: r.root, files: r.files })).catch(() => !stale && setFiles(null));
      },
      query ? 150 : 0,
    );
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [query, workspaceId, link]);
  // Another project picked on the new-task page (or none): not the old one's files.
  const shownFiles = files && files.workspaceId === workspaceId ? files : null;

  const topics = useContext(MentionTopics);
  const projects = input.projects;
  const projectsAlways = !!input.projectsAlways;
  const groups = useMemo<MentionGroup[]>(() => {
    if (query === null) return [];
    const pinnedTask = (t: Task) => (!!t.topicId && pins.has("topic", t.topicId)) || pins.has("project", t.workspaceId);
    return mentionGroups({
      query,
      bots: input.bots,
      invitations: input.invitations,
      routingConfig: input.routingConfig,
      tasks,
      pinnedTask,
      sessions,
      current,
      files: shownFiles?.files ?? [],
      marks: workspaceId ? (marks ?? []) : [],
      ...(projects && (query || projectsAlways) ? { topics, projects: pinnedFirst(projects, pins.project, (w) => w.id) } : {}),
      ...(draftMode ? { sessionsUnderTasks: true, find: !!workspaceId } : {}),
    });
  }, [query, topics, tasks, pins, sessions, current, shownFiles, marks, workspaceId, projects, projectsAlways, draftMode, input.bots, input.invitations, input.routingConfig]);
  const flat = groups.flatMap((g) => g.options);
  const hl = Math.min(highlight, Math.max(flat.length - 1, 0));
  const botPick = (id: string): MentionPick => input.invitations?.guests.some(bot => bot.id === id)
    ? { kind: "bot", id, guest: true } : { kind: "bot", id };

  const choose = (option: MentionOption, join = false) => {
    if (!active) return;
    setHighlight(0);
    if (option.kind === "bot" && input.onChooseBot && join) {
      setCaret(null);
      input.onChooseBot(option, text.slice(0, active.start) + text.slice(active.end));
      return;
    }
    if (input.inlineFiles && (option.kind === "file" || option.kind === "mark")) {
      const mark = option.kind === "mark" ? marks?.find((m) => m.id === option.id) : null;
      const ref: FileRefItem | null = mark
        ? { path: mark.path, startLine: mark.startLine, endLine: mark.endLine, note: mark.note }
        : option.kind === "file" && shownFiles ? { path: absolutePath(shownFiles.root, option.id) } : null;
      if (ref) {
        const inserted = `${fileToken(ref)} `;
        setText(text.slice(0, active.start) + inserted + text.slice(active.end));
        setCaret(active.start + inserted.length);
        return;
      }
    }
    if (option.kind === "file" || option.kind === "find" || option.kind === "mark") {
      setText(withoutMention(text, active));
      setCaret(null);
      if (option.kind === "find") input.onFind(active.query);
      else if (option.kind === "mark") {
        const m = marks?.find((x) => x.id === option.id);
        if (m && input.onMark) input.onMark({ path: m.path, startLine: m.startLine, endLine: m.endLine, note: m.note });
        else if (m) input.onFile(m.path);
      } else if (shownFiles) input.onFile(absolutePath(shownFiles.root, option.id));
      return;
    }
    const name = option.kind === "team" ? "团队·" + option.name : option.kind === "bot" ? option.name : input.referenceName?.(option) ?? option.name;
    const inserted = `@${name} `;
    const session = option.kind === "session" ? sessions.find((s) => s.id === option.id) : undefined;
    const project = option.kind === "project" ? projects?.find((w) => w.id === option.id) : undefined;
    const pick: MentionPick =
      option.kind === "team" ? { kind: "team", id: option.id, botIds: option.team!.map(bot => bot.id) } :
      option.kind === "bot" ? botPick(option.id) :
      option.kind === "routing" || option.kind === "task" || option.kind === "topic" ? { kind: option.kind, id: option.id } : project ? { kind: "project", id: project.id, path: project.path } : { kind: "session", id: option.id, taskId: session?.taskId ?? null };
    setText(text.slice(0, active.start) + inserted + text.slice(active.end), moveMentions(offsets, active.start, active.end, inserted.length),
      [name, needsBinding(pick) ? bindMention(pick, active.start) : pick]);
    setCaret(active.start + inserted.length);
  };

  /** `name` put in the text at `at` (a space before it where needed); the caret after it. */
  const insertPick = (at: number, name: string, pick: MentionPick): number => {
    const before = text.slice(0, at);
    const inserted = `${before && !/\s$/.test(before) ? " " : ""}@${name} `;
    setText(before + inserted + text.slice(at), moveMentions(offsets, at, at, inserted.length),
      [name, bindMention(pick, at + inserted.indexOf("@"))]);
    return at + inserted.length;
  };

  const actions: SlashAction[] = [
    ...(commit ? [{ name: QUICK_COMMIT, description: "分条提交、拉取合并，可选推送　Ctrl+Shift+P", select: setCommitAt }] : []),
    ...(template ? [{ name: "提示词模板…", description: "选一条存好的提示词，粘进输入框", select: setTemplateAt }] : []),
  ];

  return {
    change: setText,
    offsets,
    commitPick: picked.get(QUICK_COMMIT),
    restoreRecipients() {
      const restored = new Map(picked);
      for (const [name, pick] of picked) if (pick.kind === "bot" && pick.binding?.recalled)
        restored.set(name, { ...pick, binding: { at: pick.binding.at, key: pick.binding.key } });
      setPicked(restored);
    },
    actions,
    open: flat.length > 0,
    /** 快速提交 is offered here (for Ctrl+Shift+P too). */
    canCommit: commit,
    /** 快速提交's dialog is up. */
    askingCommit: commitAt !== null,
    /** Ctrl+Shift+P: 快速提交's dialog, its「@快速提交」 to go at `at`. */
    askCommit(at: number) {
      if (commit) setCommitAt(at);
    },
    /** The dialog's answer (push too, or null when cancelled): the caret after the inserted name. */
    finishCommit(push: boolean | null): number | null {
      const at = Math.min(commitAt ?? text.length, text.length);
      setCommitAt(null);
      if (push === null) return null;
      const previous = picked.get(QUICK_COMMIT);
      if (previous?.kind === "commit" && previous.binding && boundMention(text, QUICK_COMMIT, previous)) {
        setPicked(new Map(picked).set(QUICK_COMMIT, bindMention({ kind: "commit", push }, previous.binding.at)));
        return previous.binding.at + QUICK_COMMIT.length + 1;
      }
      return insertPick(at, QUICK_COMMIT, { kind: "commit", push });
    },
    /** 提示词模板…'s window is up. */
    askingTemplate: templateAt !== null,
    /** Open directly from a composer button, keeping the current insertion position. */
    askTemplate(at: number) {
      setCaret(null);
      setTemplateAt(at);
    },
    /** Insert the template's text at the saved position; return the caret or null when cancelled. */
    finishTemplate(body: string | null): number | null {
      const at = Math.min(templateAt ?? text.length, text.length);
      setTemplateAt(null);
      if (body === null) return null;
      const before = text.slice(0, at);
      const after = text.slice(at);
      const inserted = `${before && !/\s$/.test(before) ? "\n" : ""}${body}${after && !/^\s/.test(after) ? "\n" : ""}`;
      setText(before + inserted + after);
      return at + inserted.length;
    },
    groups,
    capability: !!input.onChooseBot,
    capabilityHint: input.capabilityHint,
    /** The picked tasks' and sessions' names still in the text (coloured in the composer). */
    names: [...picked.keys()],
    dropBot: input.bots?.length ? {
      bots: input.bots,
      pick(id: string, name: string, insertion?: MentionInsertion) {
        const at = insertion?.at ?? mentionPosition(text, name);
        if (at < 0) return;
        const refs = insertion ? editedPicks(text, insertion.text, picked, insertion.offsets) : new Map(picked);
        setPicked(refs.set(name, bindMention(botPick(id), at)));
      },
    } : undefined,
    /** Each picked @name's semantic kind for unified link styling in the composer. */
    routingIds: Object.fromEntries([...picked].flatMap(([name, p]) => p.kind === "routing" ? [[name, p.id] as const] : [])),
    kinds: Object.fromEntries(
      [...picked.entries()]
        .map(([name, pick]): [string, RefLinkKind] => [name, mentionPickKind(pick)]),
    ) as Record<string, RefLinkKind>,
    highlight: hl,
    choose,
    /** Keep the caret known (typing, clicking, arrow keys). */
    track: (el: { selectionStart: number | null }) => setCaret(el.selectionStart),
    /** Handles the list's keys; true when the key was used. */
    onKeyDown(e: KeyboardEvent): boolean {
      if (!flat.length) return false;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setHighlight((h) => (Math.min(h, flat.length - 1) + (e.key === "ArrowDown" ? 1 : flat.length - 1)) % flat.length);
        return true;
      }
      if (enterKey(e) === "alt" && flat[hl]?.kind === "bot" && input.onChooseBot && !input.capabilityHint?.(flat[hl]!.id)) {
        e.preventDefault();
        choose(flat[hl]!, true);
        return true;
      }
      if (enterKey(e) === "plain" || e.key === "Tab") {
        e.preventDefault();
        choose(flat[hl]!);
        return true;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setCaret(null);
        return true;
      }
      return false;
    },
    routing: (message: string) => routingMentions(message, picked),
    routingError: (message: string) => routingMentionError(routingMentions(message, picked), input.routingConfig),
    bots: (message: string) => {
      return [...forMessage(message)].flatMap(([name, pick]) => pick.kind === "bot" && pick.binding
        ? [{ id: pick.id, name, binding: pick.binding }] : []).sort((a, b) => a.binding.at - b.binding.at);
    },
    /** A Goal keeps its picks until the Agent accepts the objective, so a retry sends the same references. */
    preview: (message: string) => withMentionRefs(message, forMessage(message)),
    clearPicks: () => setPicked(new Map()),
    /** The message as sent (see withMentionRefs). Forgets the picks. */
    expand(message: string): string {
      const out = withMentionRefs(message, forMessage(message));
      setPicked(new Map());
      return out;
    },
  };
}

export type ComposerMentions = ReturnType<typeof useComposerMentions>;

/**
 * Behind the composer's textarea (10-22): the same text, laid out the same way, with the picked「@名字」coloured. The
 * textarea's own text turns transparent while there is one (its caret and selection stay), so only this layer shows.
 */
export function MentionBackdrop({ text, names, scrollTop }: { text: string; names: readonly string[]; scrollTop: number }) {
  if (!names.length) return null;
  return (
    <div className="mention-backdrop" aria-hidden="true" data-testid="mention-backdrop">
      <div style={{ transform: `translateY(${-scrollTop}px)` }}>
        {mentionSpans(text, names).map((part, i) => (part.mention ? <span key={i} className="mention-token">{part.text}</span> : <Fragment key={i}>{part.text}</Fragment>))}
        {/* A trailing newline needs a character after it to take its line. */}
        {text.endsWith("\n") ? " " : null}
      </div>
    </div>
  );
}

/** The grouped list above the composer; `inline`: in the flow (the quick bar). */
export function MentionList({ mentions, inline = false }: { mentions: ComposerMentions; inline?: boolean }) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!mentions.open || !list.current) return;
    if (mentions.highlight === 0) list.current.scrollTop = 0;
    else list.current.querySelector(".hl")?.scrollIntoView({ block: "nearest" });
  }, [mentions.open, mentions.highlight]);
  if (!mentions.open) return null;
  let index = 0;
  return (
    <div ref={list} className={inline ? "suggest inline mention-list" : "suggest mention-list"} role="listbox" aria-label="提及" data-testid="suggest">
      {mentions.groups.map((g) => (
        <Fragment key={g.kind + g.heading}>
          {g.heading && <div className="suggest-h">{g.kind === "bot" && mentions.capability ? "点击发消息 · 右侧添加协作" : g.heading}</div>}
          {g.options.map((o) => {
            const i = index++;
            const option = (
              <button
                key={`${o.kind}-${o.id}`}
                type="button"
                role="option"
                data-kind={o.kind}
                aria-label={o.kind === "bot" ? o.name : o.kind === "team" ? "邀请团队 " + o.name : undefined}
                title={o.kind === "bot" && mentions.capability ? `给${o.name}发消息` : undefined}
                aria-selected={i === mentions.highlight}
                className={[i === mentions.highlight ? "hl" : "", o.sub ? "sub" : ""].filter(Boolean).join(" ") || undefined}
                // mousedown keeps the focus (and caret) in the text field.
                onMouseDown={(e) => {
                  e.preventDefault();
                  mentions.choose(o);
                }}
              >
                {o.team ? <span className="suggest-name bot-identity"><BotGroupAvatar members={o.team} size={22} passive /><span>{o.name}</span></span> :
                  o.kind === "bot" ? <span className="suggest-name bot-identity"><BotAvatar botId={o.id} name={o.name} avatar={o.avatar} size={22} /><span>{o.name}</span></span> : <span className="suggest-name">{o.sub ? `└ 会话「${o.name}」` : o.name}</span>}
                <span className="suggest-hint">{o.hint}</span>
              </button>
            );
            if (o.kind !== "bot" || !mentions.capability) return option;
            const joined = !!mentions.capabilityHint?.(o.id);
            return <div key={o.id} className="bot-mention-actions">
              {option}
              <button type="button" className="bot-join" disabled={joined} aria-label={joined ? `${o.name}已协作` : `添加${o.name}协作`} title={joined ? "已添加协作" : "添加协作，借用能力，不发消息（Alt+Enter）"}
                onMouseDown={e => e.preventDefault()} onClick={() => mentions.choose(o, true)}>
                {joined ? <UserCheck size={19} strokeWidth={1.8} aria-hidden /> : <UserPlus size={19} strokeWidth={1.8} aria-hidden />}
              </button>
            </div>;
          })}
        </Fragment>
      ))}
    </div>
  );
}
