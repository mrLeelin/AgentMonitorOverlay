import { MentionNavigation } from "./MentionNavigation.js";
import { useContext, useImperativeHandle, useLayoutEffect, useRef, type ClipboardEvent, type CSSProperties, type DragEventHandler, type KeyboardEvent, type Ref } from "react";
import "./resourceInput.css";
import { botTarget, startBotDrag, type BotDrop } from "../bots/botDrag.js";
import { replaceResources } from "./inlineResources.js";
import { mentionTargetKind, REF_KIND_TAGS, type RefLinkKind } from "./refKinds.js";
import { skillTokens } from "./skillTokens.js";
import { botAvatarHue, botAvatarSrc, openAvatarStation } from "../bots/BotAvatar.js";
import { enterKey, useNewlineShortcut } from "../chat/inputPrefs.js";
import { numberedListBreak } from "../lib/numberedList.js";
import { mentionAtOffset, moveMentions, retainedMentions, type MentionInsertion, type MentionOffsets } from "./mentions.js";

export const RESOURCE_CLIPBOARD_MIME = "application/x-amo-composer-text";

export interface InputResource {
  token: string;
  label: string;
  kind: "image" | "file" | "url";
  preview?: string;
  state?: "uploading" | "ready" | "failed";
  title?: string;
}

export interface ResourceInputHandle {
  focus(): void;
  setSelectionRange(start: number, end: number): void;
  readonly selectionStart: number;
  readonly selectionEnd: number;
  readonly value: string;
  insert(text: string): void;
}

export interface ResourceInputProps {
  ref?: Ref<ResourceInputHandle>;
  value: string;
  onChange(value: string, offsets?: MentionOffsets): void;
  onSelect?(selection: { selectionStart: number }): void;
  onKeyDown?(event: KeyboardEvent<HTMLDivElement>): void;
  onPaste?(event: ClipboardEvent<HTMLDivElement>): void;
  onDrop?: DragEventHandler<HTMLDivElement>;
  dropBot?: { bots: readonly { id: string; name: string }[]; pick(id: string, name: string, insertion: MentionInsertion): void };
  disabled?: boolean;
  rows?: number;
  placeholder?: string;
  "aria-label"?: string;
  "data-testid"?: string;
  resources: readonly InputResource[];
  mentions?: readonly string[];
  mentionOffsets?: MentionOffsets;
  routingIds?: Readonly<Record<string, string>>;
  mentionKinds?: Readonly<Record<string, RefLinkKind>>;
  botMentions?: readonly { id: string; name: string; avatar?: string | null }[];
  onBotSettings?(at: { id: string; x: number; y: number }): void;
  skills?: readonly { name: string; description?: string; skillPath?: string }[];
  onOpenSkill?(name: string): void;
  onOpen?(token: string): void;
  onRemove?(token: string): void;
}

interface Snapshot { text: string; start: number; end: number }
const SVG_NS = "http://www.w3.org/2000/svg";
/** IconFileSolid (icons.tsx) built as DOM: the atoms live outside React. Keep the paths in step with it. */
function fileIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "file-link-icon");
  svg.setAttribute("width", "13");
  svg.setAttribute("height", "13");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "currentColor");
  svg.setAttribute("aria-hidden", "true");
  for (const [d, opacity] of [["M4.3 1.5H9V4.5A1 1 0 0 0 10 5.5H13V13.2A1.3 1.3 0 0 1 11.7 14.5H4.3A1.3 1.3 0 0 1 3 13.2V2.8A1.3 1.3 0 0 1 4.3 1.5Z", null], ["M10 1.5L13 4.5H10.5A.5.5 0 0 1 10 4V1.5Z", "0.55"]] as const) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    if (opacity) path.setAttribute("fill-opacity", opacity);
    svg.append(path);
  }
  return svg;
}

const atomToken = (node: Node): string | undefined => node instanceof HTMLElement ? node.dataset.resourceToken : undefined;

/** Only text and our resource tokens are stored; pasted markup never becomes part of the draft. */
function readNode(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (node instanceof HTMLElement && node.dataset.resourceTail !== undefined) return "";
  const token = atomToken(node);
  if (token !== undefined) return token;
  if (node.nodeName === "BR") return "\n";
  let out = "";
  for (const child of node.childNodes) {
    if ((child.nodeName === "DIV" || child.nodeName === "P") && out && !out.endsWith("\n")) out += "\n";
    out += readNode(child);
  }
  return out;
}

function selectionAt(root: HTMLElement, fallback: Snapshot, point?: Range | null): Snapshot {
  const selection = window.getSelection();
  const range = point === undefined && selection?.rangeCount ? selection.getRangeAt(0) : point;
  if (!range) return fallback;
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return fallback;
  const offset = (node: Node, at: number, end: boolean) => {
    const prefix = document.createRange();
    prefix.selectNodeContents(root);
    const element = node instanceof Element ? node : node.parentElement;
    const atom = element?.closest<HTMLElement>("[data-resource-token]");
    if (atom && root.contains(atom)) {
      if (range.collapsed || end) prefix.setEndAfter(atom);
      else prefix.setEndBefore(atom);
    } else prefix.setEnd(node, at);
    return readNode(prefix.cloneContents()).length;
  };
  return { text: readNode(root), start: offset(range.startContainer, range.startOffset, false), end: offset(range.endContainer, range.endOffset, true) };
}

function setSelection(root: HTMLElement, start: number, end: number) {
  const point = (offset: number): [Node, number] => {
    let left = Math.max(0, offset);
    const walk = (node: Node): [Node, number] | null => {
      for (let i = 0; i < node.childNodes.length; i++) {
        const child = node.childNodes[i]!;
        const token = atomToken(child);
        const length = readNode(child).length;
        if (token !== undefined) {
          if (left <= length) return [node, i + (left > length / 2 ? 1 : 0)];
        } else if (child.nodeType === Node.TEXT_NODE) {
          if (left <= length) return [child, left];
        } else if (child.nodeName === "BR") {
          if (left === 0) return [node, i];
        } else if (left <= length) {
          const found = walk(child);
          if (found) return found;
        }
        left -= length;
      }
      return null;
    };
    return walk(root) ?? [root, root.childNodes.length];
  };
  const [a, ai] = point(start);
  const [b, bi] = point(end);
  const range = document.createRange();
  range.setStart(a, ai);
  range.setEnd(b, bi);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

/** Plain text offsets remain compatible with @, slash commands and template insertion. */
export function ResourceInput(props: ResourceInputProps) {
  const [newline] = useNewlineShortcut();
  const root = useRef<HTMLDivElement>(null);
  const navigate = useContext(MentionNavigation);
  const latest = useRef(props);
  latest.current = props;
  const held = useRef<Snapshot>({ text: props.value, start: props.value.length, end: props.value.length });
  const history = useRef<Snapshot[]>([{ ...held.current }]);
  const historyAt = useRef(0);
  const composing = useRef(false);
  const signature = useRef("");
  const emitted = useRef<string | null>(null);
  const restoreOnFocus = useRef(false);

  function remember(next: Snapshot) {
    const current = history.current[historyAt.current]!;
    if (current.text === next.text) return;
    history.current = [...history.current.slice(0, historyAt.current + 1), { ...next }].slice(-150);
    historyAt.current = history.current.length - 1;
  }

  function track() {
    if (!root.current) return held.current;
    // A background metadata redraw removes the old DOM range; keep its text offsets until the input regains focus.
    if (restoreOnFocus.current && document.activeElement !== root.current) return held.current;
    held.current = selectionAt(root.current, held.current);
    latest.current.onSelect?.({ selectionStart: held.current.start });
    return held.current;
  }

  function draw(text: string, selection: Snapshot, restore: boolean) {
    const el = root.current;
    if (!el) return;
    const scroll = el.scrollTop;
    const resources = [...latest.current.resources].filter((r) => r.token).sort((a, b) => b.token.length - a.token.length);
    const names = [...(latest.current.mentions ?? [])].sort((a, b) => b.length - a.length);
    const skills = skillTokens(text, latest.current.skills ?? []);
    const fragment = document.createDocumentFragment();
    const plain = (text: string, offset: number) => {
      let at = 0;
      while (at < text.length) {
        const skill = skills.find((skill) => skill.start === offset + at);
        const name = names.find(name => {
          const bound = latest.current.mentionOffsets?.get(name);
          return (bound === undefined || bound === offset + at) && mentionAtOffset(text, name, at);
        });
        if (skill) {
          const span = document.createElement("span");
          const source = latest.current.skills?.find((item) => item.name === skill.name);
          span.className = "skill-token amo-ref";
          span.dataset.refKind = "skill";
          span.dataset.refTag = REF_KIND_TAGS.skill;
          span.dataset.inputSkill = skill.name;
          span.setAttribute("role", "link");
          span.setAttribute("aria-label", `打开技能 ${skill.name}`);
          span.tabIndex = 0;
          span.title = `${source?.description || skill.name}\n点击打开技能${source?.skillPath ? `：${source.skillPath}` : ""}`;
          span.textContent = text.slice(at, skill.end - offset);
          fragment.append(span);
          at = skill.end - offset;
        } else if (name) {
          const span = document.createElement("span");
          const kind = latest.current.mentionKinds?.[name] ?? mentionTargetKind(name);
          span.className = "mention-token amo-ref";
          span.dataset.refKind = kind;
          span.dataset.refTag = REF_KIND_TAGS[kind];
          span.textContent = `@${name}`;
          if (latest.current.mentionOffsets?.has(name)) {
            span.dataset.boundMention = name;
            span.dataset.resourceToken = "@" + name;
            span.contentEditable = "false";
          }
          const routingId = latest.current.routingIds?.[name];
          if (typeof routingId === "string" && navigate) {
            span.dataset.routingId = routingId;
            span.setAttribute("role", "link");
            span.tabIndex = 0;
            span.title = "打开模型分工设置";
            span.style.cursor = "pointer";
          }
          const bot = latest.current.botMentions?.find((b) => b.name === name);
          if (bot) {
            span.className = "bot-mention-chip amo-ref";
            span.dataset.refKind = "bot";
            span.dataset.refTag = REF_KIND_TAGS.bot;
            span.dataset.resourceToken = `@${name}`;
            span.dataset.botSettings = bot.id;
            if (latest.current.dropBot) span.dataset.botSource = "";
            span.contentEditable = "false";
            if (latest.current.onBotSettings) {
              span.tabIndex = 0;
              span.setAttribute("role", "button");
              span.setAttribute("aria-haspopup", "menu");
              span.setAttribute("aria-label", `${name}，发送设置`);
              span.title = "点击更改发送方式或聊天";
            }
            const avatar = document.createElement("span");
            avatar.className = "bot-avatar";
            avatar.title = `打开${name}的机器人工位`;
            avatar.tabIndex = 0;
            avatar.setAttribute("role", "button");
            avatar.setAttribute("aria-label", avatar.title);
            avatar.onclick = event => {
              event.stopPropagation();
              event.preventDefault();
              openAvatarStation(bot.id);
            };
            avatar.onkeydown = event => {
              if (event.key !== "Enter" && event.key !== " ") return;
              event.stopPropagation();
              event.preventDefault();
              if (!event.repeat) openAvatarStation(bot.id);
            };
            avatar.style.setProperty("--avatar-hue", String(botAvatarHue(name)));
            const face = document.createElement("span");
            face.className = "bot-avatar-face";
            avatar.append(face);
            const src = botAvatarSrc(bot.avatar);
            if (src) {
              const image = document.createElement("img");
              image.alt = "";
              image.draggable = false;
              image.onerror = () => image.replaceWith(face);
              image.src = src;
              avatar.replaceChildren(image);
            }
            span.replaceChildren(avatar, document.createTextNode(latest.current.onBotSettings ? name : "@" + name));
          }
          fragment.append(span);
          at += name.length + 1;
        } else {
          let end = text.indexOf("@", at + 1);
          if (end < 0) end = text.length;
          const nextSkill = skills.find((skill) => skill.start > offset + at && skill.start < offset + end);
          if (nextSkill) end = nextSkill.start - offset;
          fragment.append(document.createTextNode(text.slice(at, end)));
          at = end;
        }
      }
    };
    let at = 0;
    while (at < text.length) {
      let next: InputResource | undefined;
      let pos = text.length;
      for (const resource of resources) {
        const index = text.indexOf(resource.token, at);
        if (index >= 0 && index < pos) { pos = index; next = resource; }
      }
      plain(text.slice(at, pos), at);
      if (!next) break;
      const atom = document.createElement("span");
      atom.className = `resource-atom resource-${next.kind} amo-ref`;
      atom.dataset.refKind = next.kind;
      atom.dataset.refTag = REF_KIND_TAGS[next.kind];
      atom.contentEditable = "false";
      atom.dataset.resourceToken = next.token;
      atom.dataset.state = next.state ?? "ready";
      atom.title = next.title ?? next.label;
      atom.setAttribute("data-testid", "inline-resource");
      const open = document.createElement("button");
      open.type = "button";
      open.tabIndex = -1;
      open.className = "resource-open";
      open.dataset.resourceOpen = "";
      open.setAttribute("aria-label", next.kind === "image" ? `查看大图 ${next.label}` : `打开 ${next.label}`);
      if (next.preview) {
        const image = document.createElement("img");
        image.src = next.preview;
        image.alt = "";
        image.draggable = false;
        open.append(image);
      } else if (next.kind === "file") {
        // Same icon as a sent message's file link (IconFileSolid), so the draft reads like the bubble (2026-12-09).
        open.append(fileIcon());
      } else {
        const icon = document.createElement("span");
        icon.className = "resource-kind";
        icon.textContent = next.kind === "url" ? "↗" : next.kind === "image" ? "▧" : "▤";
        icon.setAttribute("aria-hidden", "true");
        open.append(icon);
      }
      const label = document.createElement("span");
      label.className = "resource-label";
      label.textContent = next.label;
      open.append(label);
      atom.append(open);
      if (next.state === "uploading" || next.state === "failed") {
        const state = document.createElement("span");
        state.className = "resource-state";
        state.textContent = next.state === "uploading" ? "上传中" : "失败";
        atom.append(state);
      }
      const remove = document.createElement("button");
      remove.type = "button";
      remove.tabIndex = -1;
      remove.className = "resource-remove";
      remove.dataset.resourceRemove = "";
      remove.textContent = "×";
      remove.disabled = !!latest.current.disabled;
      remove.setAttribute("aria-label", `移除 ${next.label}`);
      atom.append(remove);
      fragment.append(atom);
      at = pos + next.token.length;
    }
    // A final BR gives an empty last line (and a position after the last chip) a caret box.
    const tail = document.createElement("br");
    tail.dataset.resourceTail = "";
    fragment.append(tail);
    el.replaceChildren(fragment);
    el.dataset.empty = text ? "false" : "true";
    if (restore) setSelection(el, selection.start, selection.end);
    restoreOnFocus.current = !restore;
    el.scrollTop = scroll;
  }

  // Native editing, IME and select-all replacements can leave identical text behind. Only surviving DOM chips keep a selection.
  function liveMentions() {
    const el = root.current;
    const kept = new Map<string, number>();
    if (el && latest.current.mentionOffsets?.size) for (const chip of el.querySelectorAll<HTMLElement>("[data-bound-mention]")) {
      const range = document.createRange();
      range.selectNode(chip);
      kept.set(chip.dataset.boundMention!, selectionAt(el, held.current, range).start);
    }
    return kept;
  }

  function change(next: Snapshot, offsets: MentionOffsets = liveMentions()) {
    held.current = next;
    emitted.current = next.text;
    remember(next);
    latest.current.onChange(next.text, offsets);
    latest.current.onSelect?.({ selectionStart: next.start });
  }

  function insert(text: string, before?: Snapshot, replaceFrom?: number) {
    if (latest.current.disabled || !root.current) return;
    const selection = before ?? track();
    const from = replaceFrom ?? selection.start;
    history.current[historyAt.current] = { ...selection };
    const nextText = selection.text.slice(0, from) + text + selection.text.slice(selection.end);
    const next = { text: nextText, start: from + text.length, end: from + text.length };
    const offsets = moveMentions(liveMentions(), from, selection.end, text.length);
    root.current.focus();
    draw(nextText, next, true);
    change(next, offsets);
    return { text: nextText, at: from, offsets };
  }

  const dropBot: BotDrop = (source, event, hit, drop) => {
    const el = root.current!;
    const bot = !props.disabled && props.dropBot?.bots.find(item => item.id === source.id);
    if (!bot || !props.dropBot) {
      return;
    }
    const moving = source.chip && el.contains(source.chip) ? source.chip : undefined;
    el.dataset.botOver = "message";
    const range = document.caretRangeFromPoint(event.clientX, event.clientY);
    const atom = hit.closest("[data-resource-token]");
    if (range && atom && el.contains(atom)) {
      const rect = atom.getBoundingClientRect();
      if (event.clientX < rect.left + rect.width / 2) range.setStartBefore(atom);
      else range.setStartAfter(atom);
      range.collapse(true);
    }
    const before = { text: props.value, start: props.value.length, end: props.value.length };
    let at = selectionAt(el, before, range).start;
    if (!drop) {
      setSelection(el, at, at);
      return;
    }
    const token = "@" + bot.name;
    if (moving) {
      const old = document.createRange();
      old.selectNode(moving);
      const { start, end } = selectionAt(el, before, old);
      if (at >= start && at <= end) return;
      const until = end + Number(props.value[end] === " ");
      if (at > end) at -= until - start;
      const rest = props.value.slice(0, start) + props.value.slice(until);
      const next = rest.slice(0, at) + token + " " + rest.slice(at);
      const caret = at + token.length + 1;
      const offsets = moveMentions(moveMentions(liveMentions(), start, until, 0), at, at, token.length + 1);
      offsets.set(bot.name, at);
      el.focus();
      draw(next, { text: next, start: caret, end: caret }, true);
      change({ text: next, start: caret, end: caret }, offsets);
    } else {
      const insertion = insert(token + " ", { ...before, start: at, end: at });
      if (insertion) props.dropBot.pick(bot.id, bot.name, insertion);
    }
  };

  function insertLineBreak() {
    const before = track();
    const edit = numberedListBreak(before.text, before.start, before.end);
    insert(edit?.text ?? "\n", before, edit?.from);
  }

  function undo(direction: number) {
    const index = historyAt.current + direction;
    if (index < 0 || index >= history.current.length || latest.current.disabled) return;
    historyAt.current = index;
    const next = { ...history.current[index]! };
    held.current = next;
    emitted.current = next.text;
    const offsets = retainedMentions(latest.current.value, next.text, liveMentions());
    draw(next.text, next, true);
    latest.current.onChange(next.text, offsets);
    latest.current.onSelect?.({ selectionStart: next.start });
  }

  useImperativeHandle(props.ref, () => ({
    focus() {
      const saved = { ...held.current };
      root.current?.focus();
      held.current = saved;
      if (root.current) setSelection(root.current, saved.start, saved.end);
    },
    setSelectionRange(start, end) {
      const length = latest.current.value.length;
      held.current = { text: latest.current.value, start: Math.min(length, Math.max(0, start)), end: Math.min(length, Math.max(start, end)) };
      if (root.current) setSelection(root.current, held.current.start, held.current.end);
      latest.current.onSelect?.({ selectionStart: held.current.start });
    },
    get selectionStart() { return track().start; },
    get selectionEnd() { return track().end; },
    get value() { return root.current ? readNode(root.current) : latest.current.value; },
    insert,
  }));

  useLayoutEffect(() => {
    const el = root.current;
    if (!el || composing.current) return;
    // Editable skill spans must be redrawn as names change, including punctuation typed at their boundary.
    const nextSignature = JSON.stringify([props.resources, props.mentions, props.mentionKinds, props.mentionOffsets && [...props.mentionOffsets], props.routingIds, props.botMentions, !!props.onBotSettings, !!props.dropBot, props.skills, props.skills?.length ? props.value : null]);
    const current = readNode(el);
    const focused = document.activeElement === el;
    let selection = restoreOnFocus.current && !focused ? held.current : selectionAt(el, held.current);
    if (current !== props.value) {
      const ownChange = emitted.current === props.value;
      if (!ownChange) {
        // A picker or @ completion replaces text outside the DOM. Move the caret through that edit rather than
        // keeping its old numeric offset in the middle of the newly inserted name.
        let prefix = 0;
        while (prefix < current.length && prefix < props.value.length && current[prefix] === props.value[prefix]) prefix++;
        let suffix = 0;
        while (suffix < current.length - prefix && suffix < props.value.length - prefix && current[current.length - suffix - 1] === props.value[props.value.length - suffix - 1]) suffix++;
        const after = (offset: number) => offset < prefix ? offset : offset >= current.length - suffix ? offset + props.value.length - current.length : props.value.length - suffix;
        selection = { text: props.value, start: Math.max(0, after(selection.start)), end: Math.max(0, after(selection.end)) };
        if (!props.value) { history.current = [{ ...selection }]; historyAt.current = 0; }
        else remember(selection);
      }
    }
    if (current !== props.value || signature.current !== nextSignature || !el.childNodes.length) draw(props.value, selection, focused);
    signature.current = nextSignature;
    held.current = { ...selection, text: props.value };
    emitted.current = null;
  });

  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (composing.current || event.nativeEvent.isComposing) return;
    const skill = event.target instanceof HTMLElement && event.target !== root.current ? event.target.dataset.inputSkill : undefined;
    const chord = enterKey(event);
    if (event.target instanceof HTMLElement && event.target.dataset.routingId && (chord === "plain" || event.key === " ")) {
      event.preventDefault();
      navigate?.("派工组", event.target.dataset.routingId);
      return;
    }
    if (event.target instanceof HTMLElement && event.target.hasAttribute("data-bot-settings") && (chord === "plain" || event.key === " ")) {
      event.preventDefault();
      const box = event.target.getBoundingClientRect();
      props.onBotSettings?.({ id: event.target.dataset.botSettings!, x: box.left, y: box.bottom });
      return;
    }
    if (skill && (chord === "plain" || event.key === " ")) {
      event.preventDefault();
      props.onOpenSkill?.(skill);
      return;
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey) {
      if (event.key.toLowerCase() === "z" || event.key.toLowerCase() === "y") {
        event.preventDefault();
        undo(event.key.toLowerCase() === "y" || event.shiftKey ? 1 : -1);
        return;
      }
    }
    props.onKeyDown?.(event);
    if (event.defaultPrevented || props.disabled) return;
    if (event.key === "Enter") {
      event.preventDefault();
      if (chord === "plain" || chord === newline) insertLineBreak();
      return;
    }
    if (event.key !== "Backspace" && event.key !== "Delete") return;
    const selected = track();
    if (selected.start !== selected.end) {
      // Native deletion can leave part of a noneditable chip selected (for example a drag that ends on its label).
      // Delete through the raw token model so a resource is always one unit, including in a mixed text selection.
      event.preventDefault();
      insert("");
      return;
    }
    let at = 0;
    for (const node of root.current?.childNodes ?? []) {
      const token = atomToken(node);
      const end = at + readNode(node).length;
      if (token && ((event.key === "Backspace" && selected.start === end) || (event.key === "Delete" && selected.start === at))) {
        event.preventDefault();
        held.current = { ...selected, start: at, end };
        if (root.current) setSelection(root.current, at, end);
        insert("");
        return;
      }
      at = end;
    }
  }

  function copy(event: ClipboardEvent<HTMLDivElement>, cut: boolean) {
    const selected = track();
    if (selected.start === selected.end) return;
    event.preventDefault();
    const raw = selected.text.slice(selected.start, selected.end);
    event.clipboardData.setData(RESOURCE_CLIPBOARD_MIME, raw);
    event.clipboardData.setData("text/plain", replaceResources(raw, (r) => r.kind === "image" ? `【图片：${r.name}】` : r.kind === "file" ? r.ref.path : r.url));
    if (cut && !props.disabled) insert("");
  }

  return (
    <div
      ref={el => {
        root.current = el;
        if (!el) return;
        const remove = props.dropBot && !props.disabled ? botTarget(dropBot, id => !!props.dropBot?.bots.some(item => item.id === id))(el) : undefined;
        return () => { remove?.(); root.current = null; };
      }}
      className="resource-input"
      data-bot-input={props.dropBot && !props.disabled ? "" : undefined}
      onPointerDown={event => {
        const chip = (event.target as Element).closest<HTMLElement>("[data-bot-settings]");
        if (props.dropBot && chip?.dataset.botSettings) startBotDrag(event, chip.dataset.botSettings, chip.dataset.resourceToken!.slice(1), chip);
      }}
      role="textbox"
      aria-multiline="true"
      aria-label={props["aria-label"]}
      aria-placeholder={props.placeholder}
      aria-disabled={props.disabled || undefined}
      data-testid={props["data-testid"]}
      data-placeholder={props.placeholder}
      data-empty={!props.value}
      style={{ "--resource-rows": props.rows ?? 2 } as CSSProperties}
      contentEditable={!props.disabled}
      suppressContentEditableWarning
      spellCheck={false}
      onKeyDown={keyDown}
      onSelect={track}
      onBlur={track}
      onFocus={() => {
        if (restoreOnFocus.current && root.current) {
          setSelection(root.current, held.current.start, held.current.end);
          restoreOnFocus.current = false;
        }
        track();
      }}
      onBeforeInput={(event) => {
        const type = (event.nativeEvent as InputEvent).inputType;
        if (type === "historyUndo" || type === "historyRedo") { event.preventDefault(); undo(type === "historyUndo" ? -1 : 1); }
        else if (!composing.current) history.current[historyAt.current] = { ...track() };
      }}
      onInput={() => {
        if (composing.current) return;
        const selected = track();
        change(selected);
      }}
      onCompositionStart={() => {
        history.current[historyAt.current] = { ...track() };
        composing.current = true;
      }}
      onCompositionEnd={() => {
        composing.current = false;
        const selected = track();
        change(selected);
      }}
      onPaste={(event) => {
        const raw = event.clipboardData.getData(RESOURCE_CLIPBOARD_MIME);
        if (raw && !props.disabled) { event.preventDefault(); insert(raw); return; }
        if (props.disabled) { event.preventDefault(); return; }
        props.onPaste?.(event);
        if (event.defaultPrevented) return;
        event.preventDefault();
        insert(event.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n"));
      }}
      onDrop={(event) => {
        if (props.disabled) { event.preventDefault(); return; }
        props.onDrop?.(event);
        if (event.defaultPrevented || event.dataTransfer.files.length) return;
        // Structured drags (bookmarks and file marks) belong to the outer composer. Browser HTML drags are plain
        // text here; accepting their default DOM would also accept formatting and editable descendants.
        const types = [...event.dataTransfer.types];
        if (types.some((type) => type.startsWith("application/"))) return;
        if (!types.some((type) => type === "text/plain" || type === "text/html" || type === "text/uri-list")) return;
        event.preventDefault();
        event.stopPropagation();
        insert((event.dataTransfer.getData("text/plain") || event.dataTransfer.getData("text/uri-list")).replace(/\r\n?/g, "\n"));
      }}
      onCopy={(event) => copy(event, false)}
      onCut={(event) => copy(event, true)}
      onMouseDown={(event) => {
        if ((event.target as Element).closest(".resource-atom button, [data-input-skill], [data-routing-id], [data-bot-settings]")) event.preventDefault();
      }}
      onClick={(event) => {
        const target = event.target as Element;
        const routingId = target.closest<HTMLElement>("[data-routing-id]")?.dataset.routingId;
        if (routingId) return navigate?.("派工组", routingId);
        const bot = target.closest<HTMLElement>("[data-bot-settings]");
        if (bot) {
          const box = bot.getBoundingClientRect();
          props.onBotSettings?.({ id: bot.dataset.botSettings!, x: box.left, y: box.bottom });
          return;
        }
        const skill = target.closest<HTMLElement>("[data-input-skill]")?.dataset.inputSkill;
        if (skill) { props.onOpenSkill?.(skill); return; }
        const atom = target.closest<HTMLElement>("[data-resource-token]");
        const token = atom?.dataset.resourceToken;
        if (!token) return;
        if (target.closest("[data-resource-remove]") && !props.disabled) {
          if (root.current && atom) {
            // Copy/paste may reference the same resource twice. Remove the clicked occurrence, not the first token.
            const prefix = document.createRange();
            prefix.selectNodeContents(root.current);
            prefix.setEndBefore(atom);
            const index = readNode(prefix.cloneContents()).length;
            setSelection(root.current, index, index + token.length);
            insert("");
          }
          props.onRemove?.(token);
        } else if (target.closest("[data-resource-open]")) props.onOpen?.(token);
      }}
    />
  );
}
