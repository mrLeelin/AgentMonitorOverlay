import type { ApprovalKind, FileDiff, Id, SessionItem, ToolFields, ToolKind, ToolStatus } from "@amo-studio/protocol";
import { newId } from "../../store/store.js";
import { replyReadMethod } from "../../core/communication.js";
import type { RuntimeCore } from "../runtime.js";
import { acpPlan } from "../execution-plan.js";
import { classifyCommand, fileDiff, formatInput, head, shortPath, tail, textDiff } from "../items.js";

// Antigravity ACP (`agy acp`) `session/update` notifications mapped to Studio SessionItems.
// Antigravity streams incremental text/thought chunks, tool_call / tool_call_update (with ACP `kind` and optional diff
// content blocks) and usage_update (context used & window).

export interface AgyAcpUpdate {
  sessionUpdate: string;
  entries?: unknown;
  messageId?: string;
  content?: unknown;
  toolCallId?: string;
  title?: string;
  kind?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  used?: number;
  size?: number;
  availableCommands?: unknown[];
  configOptions?: unknown[];
}

export class AntigravityTranscript {
  private turn: { turnId: string; itemId: Id; planId?: Id } | null = null;
  private last: { type: "agent" | "reasoning"; messageId: string | undefined; itemId: Id } | null = null;
  private readonly tools = new Map<string, { itemId: Id; name: string; kind?: string; rawInput: unknown }>();

  constructor(
    private readonly core: RuntimeCore,
    private readonly sessionId: Id,
    private readonly cwd?: string,
    private readonly onConfigOptions?: (options: unknown[]) => void,
  ) {}

  turnRef(): { turnId?: string } {
    return this.turn ? { turnId: this.turn.turnId } : {};
  }

  turnItemId(): Id | null {
    return this.turn?.itemId ?? null;
  }

  openTurn(): void {
    const turnId = newId("t");
    const item = this.core.appendItem(this.sessionId, { type: "turn", turnId, state: "running", startedAt: this.core.now().toISOString() }, { method: "session/prompt", turnId });
    this.turn = { turnId, itemId: item.id };
    this.last = null;
  }

  private finishStreaming(): void {
    const last = this.last;
    if (!last) return;
    this.core.updateItem(last.itemId, (it) =>
      it.type === "agent" && it.streaming ? { ...it, streaming: false } : it.type === "reasoning" && it.streaming ? { ...it, streaming: false } : it,
    );
    this.last = null;
  }

  closeTurn(stopReason: string, error?: string): void {
    this.finishStreaming();
    const turn = this.turn;
    this.turn = null;
    if (!turn) return;
    const state = error ? "failed" : stopReason === "cancelled" ? "interrupted" : "completed";
    const endedAt = this.core.now().toISOString();
    this.core.updateItem(turn.itemId, (it) => (it.type === "turn" ? { ...it, state, endedAt, ...(error ? { error } : {}) } : it));
    for (const [callId, t] of this.tools) {
      this.core.updateItem(t.itemId, (it) => (it.type === "tool" && it.status === "running" ? { ...it, status: "declined" } : it));
      this.tools.delete(callId);
    }
    const note = STOP_NOTES[stopReason];
    if (note && !error) this.core.appendItem(this.sessionId, { type: "notice", level: "warning", message: note }, { method: "session/prompt", turnId: turn.turnId });
  }

  update(u: AgyAcpUpdate): void {
    switch (u.sessionUpdate) {
      case "plan":
        if (acpPlan(this.core, this.sessionId, this.turn, u.entries)) this.finishStreaming();
        return;
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const text = blockText(u.content);
        if (!text) return;
        const type = u.sessionUpdate === "agent_message_chunk" ? "agent" : "reasoning";
        const last = this.last;
        if (last && last.type === type && (last.messageId === u.messageId || !u.messageId)) {
          this.core.updateItem(last.itemId, (it) =>
            it.type === "agent" ? { ...it, markdown: it.markdown + text } : it.type === "reasoning" ? { ...it, text: it.text + text } : it,
          );
          return;
        }
        this.finishStreaming();
        const body = type === "agent" ? { type: "agent" as const, markdown: text, streaming: true } : { type: "reasoning" as const, text, streaming: true };
        const item = this.core.appendItem(this.sessionId, body, { method: u.sessionUpdate, ...(u.messageId ? { itemId: u.messageId } : {}), ...this.turnRef() });
        this.last = { type, messageId: u.messageId, itemId: item.id };
        return;
      }
      case "tool_call": {
        if (!u.toolCallId) return;
        this.finishStreaming();
        const name = u.title ?? "tool";
        const fields = describeAgyTool(name, u.kind, u.rawInput, u.content, this.cwd);
        const item = this.core.appendItem(this.sessionId, { type: "tool", ...fields, status: toolStatus(u.status) ?? "running" }, { method: "tool_call", itemId: u.toolCallId, ...this.turnRef() });
        this.tools.set(u.toolCallId, { itemId: item.id, name, kind: u.kind, rawInput: u.rawInput });
        return;
      }
      case "tool_call_update": {
        const t = u.toolCallId ? this.tools.get(u.toolCallId) : undefined;
        if (!t) return;
        const status = toolStatus(u.status);
        const output = toolOutput(u.content) || (u.rawOutput !== undefined ? (formatInput(u.rawOutput) ?? "") : "");
        const diffs = contentDiffs(u.content, this.cwd);
        const nextName = u.title || t.name;
        const nextKind = u.kind || t.kind;
        const nextRaw = u.rawInput !== undefined ? u.rawInput : t.rawInput;
        if (u.title) t.name = u.title;
        if (u.kind) t.kind = u.kind;
        if (u.rawInput !== undefined) t.rawInput = u.rawInput;
        this.core.updateItem(t.itemId, (it) =>
          it.type === "tool"
            ? {
                ...it,
                ...(u.rawInput !== undefined || u.title || diffs.length ? describeAgyTool(nextName, nextKind, nextRaw, u.content, this.cwd) : {}),
                ...(diffs.length ? { files: diffs } : {}),
                ...(status ? { status } : {}),
                ...(output ? { detail: tail(output) } : {}),
              }
            : it,
        );
        // ACP can reuse a message id across the read. Keep earlier progress separate from the answer.
        if (this.last?.type === "agent" && status === "completed" && replyReadMethod(this.core.store.getItem(t.itemId))) this.finishStreaming();
        if (status && status !== "running") this.tools.delete(u.toolCallId!);
        return;
      }
      case "usage_update": {
        if (!this.turn || typeof u.used !== "number") return;
        const context = u.used;
        const window = typeof u.size === "number" ? u.size : undefined;
        this.core.updateItem(this.turn.itemId, (it) => {
          if (it.type !== "turn") return it;
          if (context === 0 && (it.usage?.context ?? 0) > 0) return it;
          return { ...it, usage: { input: it.usage?.input ?? 0, cachedInput: it.usage?.cachedInput ?? 0, output: it.usage?.output ?? 0, reasoning: 0, context, ...(window ? { contextWindow: window } : {}) } };
        });
        return;
      }
      case "config_option_update": {
        if (Array.isArray(u.configOptions)) this.onConfigOptions?.(u.configOptions);
        return;
      }
      default:
        return;
    }
  }

  approvalText(toolCallId: string | undefined, toolCall?: { title?: string; kind?: string; rawInput?: unknown }): { kind: ApprovalKind; summary: string; detail?: string } {
    const known = toolCallId ? this.tools.get(toolCallId) : undefined;
    const item: SessionItem | undefined = known ? this.core.store.getItem(known.itemId) : undefined;
    const raw = toolCall?.rawInput ?? known?.rawInput;
    const input = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
    const tool = item?.type === "tool" ? item : undefined;
    const acpKind = toolCall?.kind ?? known?.kind;
    const kind: ApprovalKind = tool?.kind === "edit" || acpKind === "edit" || acpKind === "delete" || acpKind === "move" ? "fileChange" : "command";
    const summary =
      (tool?.kind === "command" ? tool.input : tool?.summary) ||
      str(input?.command) ||
      str(input?.CommandLine) ||
      str(input?.path) ||
      str(input?.Path) ||
      toolCall?.title ||
      "Antigravity 请求批准";
    const reason = str(input?.justification) || str(input?.description) || str(input?.toolSummary);
    return { kind, summary, ...(reason && reason !== summary ? { detail: reason } : {}) };
  }
}

const STOP_NOTES: Record<string, string> = {
  max_tokens: "回复达到了输出长度上限，没有写完",
  max_turn_requests: "这一轮的步数达到了上限，已停止",
  refusal: "模型拒绝了这个请求",
};

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

export function blockText(content: unknown): string {
  const c = content as { type?: string; text?: string } | undefined;
  return c?.type === "text" && typeof c.text === "string" ? c.text : "";
}

function toolStatus(status: string | undefined): ToolStatus | undefined {
  return status === "completed" ? "completed" : status === "failed" ? "failed" : status === "pending" || status === "in_progress" ? "running" : undefined;
}

export function toolOutput(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((c) => {
      if (!c || typeof c !== "object") return "";
      const obj = c as { type?: string; content?: unknown; text?: unknown };
      if (obj.type === "content") return blockText(obj.content);
      if (obj.type === "text" && typeof obj.text === "string") return obj.text;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function contentDiffs(content: unknown, cwd: string | undefined): FileDiff[] {
  if (!Array.isArray(content)) return [];
  const files: FileDiff[] = [];
  for (const c of content) {
    if (!c || typeof c !== "object") continue;
    const obj = c as { type?: string; path?: unknown; oldText?: unknown; newText?: unknown };
    if (obj.type !== "diff" || typeof obj.path !== "string") continue;
    const shown = shortPath(obj.path, cwd);
    const before = typeof obj.oldText === "string" ? obj.oldText : "";
    const after = typeof obj.newText === "string" ? obj.newText : "";
    files.push(fileDiff(shown, before ? "update" : "add", textDiff(before, after)));
  }
  return files;
}

const SHELL_NAMES = new Set(["run_command", "bash", "shell", "pwsh", "powershell", "terminal", "execute"]);
const READ_NAMES = new Set(["read_file", "view_file", "read", "read_image"]);
const SEARCH_NAMES = new Set(["grep_search", "find_by_name", "glob", "grep", "code_search", "codesearch"]);
const WEB_NAMES = new Set(["search_web", "web_search", "read_url_content", "web_fetch"]);
const EDIT_NAMES = new Set(["edit_file", "write_file", "write_to_file", "replace_file_content", "multi_replace_file_content", "edit", "write", "str_replace_editor"]);

export function describeAgyTool(name: string, acpKind: string | undefined, rawInput: unknown, content: unknown, cwd: string | undefined): Omit<ToolFields, "status"> {
  const input = rawInput && typeof rawInput === "object" ? (rawInput as Record<string, unknown>) : {};
  const path = str(input.path) || str(input.Path) || str(input.file_path) || str(input.filePath) || str(input.TargetFile);
  const shown = path ? shortPath(path, cwd) : "";
  const asJson = formatInput(rawInput);
  const lower = name.toLowerCase();
  const diffs = contentDiffs(content, cwd);

  if (acpKind === "execute" || SHELL_NAMES.has(lower)) {
    const command = str(input.command) || str(input.CommandLine) || (typeof rawInput === "string" ? rawInput : "");
    const guess = command ? classifyCommand(command) : null;
    const kind: ToolKind = guess?.kind ?? "command";
    return {
      name: "shell",
      kind,
      summary: guess ? (guess.kind === "search" ? guess.target : shortPath(guess.target, cwd)) : command || str(input.description) || name,
      ...(command ? { input: head(command) } : asJson ? { input: asJson } : {}),
    };
  }
  // Some ACP versions use a display title for these two calls. Never infer a read from an arbitrary command.
  const read = /^(?:Run )?mcp_amo_(session_wait|task_read_reply)$/.exec(name);
  if (read) return { name: "mcp__amo__" + read[1], kind: "mcp", summary: "amo · " + read[1], ...(asJson ? { input: asJson } : {}) };
  if (lower.startsWith("mcp__") || lower.startsWith("mcp_")) {
    const parts = name.split("__");
    const summary = parts.length >= 3 ? `${parts[1]} · ${parts.slice(2).join("__")}` : name;
    return { name, kind: "mcp", summary, ...(asJson ? { input: asJson } : {}) };
  }
  if (acpKind === "read" || READ_NAMES.has(lower)) return { name, kind: "read", summary: shown || name, ...(asJson ? { input: asJson } : {}) };
  if (acpKind === "search" || SEARCH_NAMES.has(lower)) {
    return { name, kind: "search", summary: [str(input.pattern) || str(input.query) || str(input.Query), shown].filter(Boolean).join(" · ") || name, ...(asJson ? { input: asJson } : {}) };
  }
  if (acpKind === "fetch" || WEB_NAMES.has(lower)) {
    return { name, kind: "web", summary: str(input.query) || str(input.url) || str(input.Url) || name, ...(asJson ? { input: asJson } : {}) };
  }
  if (acpKind === "edit" || acpKind === "delete" || acpKind === "move" || EDIT_NAMES.has(lower) || diffs.length > 0) {
    const before = str(input.Target) || str(input.old_str) || str(input.old_string) || str(input.oldText) || str(input.TargetContent);
    const after = str(input.Replacement) || str(input.new_str) || str(input.new_string) || str(input.newText) || str(input.ReplacementContent) || str(input.Content) || str(input.CodeContent) || str(input.content);
    const files: FileDiff[] = diffs.length
      ? diffs
      : shown && (before || after)
        ? [fileDiff(shown, lower.includes("write") || !before ? "add" : "update", textDiff(before, after))]
        : [];
    return { name, kind: "edit", summary: shown || name, ...(files.length ? { files } : {}), ...(asJson ? { input: asJson } : {}) };
  }
  if (acpKind === "think" || lower.includes("plan") || lower.includes("todo")) {
    return { name, kind: "plan", summary: str(input.description) || name, ...(asJson ? { input: asJson } : {}) };
  }
  if (lower.includes("subagent")) {
    return { name, kind: "subagent", summary: str(input.Role) || str(input.description) || str(input.Prompt).slice(0, 80) || name, ...(asJson ? { input: asJson } : {}) };
  }
  return { name, kind: "other", summary: shown || str(input.description) || name, ...(asJson ? { input: asJson } : {}) };
}
