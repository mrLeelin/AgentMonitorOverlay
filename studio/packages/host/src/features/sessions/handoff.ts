import { recordedFileEdits, splitHandoffContext, splitRoleUpdate, type Id, type SessionItem, type SessionRuntime } from "@amo-studio/protocol";

export interface HandoffDigestMeta {
  sessionId: Id;
  fromRuntime: SessionRuntime;
  fromLabel: string;
  fromModel?: string;
  toRuntime: SessionRuntime;
  toLabel: string;
  toModel?: string;
  cwd: string;
  isolatedCwd?: boolean;
  budgetChars?: number;
}

export interface HandoffDigest {
  text: string;
  digestChars: number;
  initialRequest: boolean;
  recentTurns: number;
  editedFiles: number;
  omittedTurns: number;
}

const DEFAULT_BUDGET_CHARS = 16_000;
const INITIAL_REQUEST_MAX_CHARS = 2_000;
const SINGLE_ENTRY_MAX_CHARS = 4_000;
const MAX_EDITED_FILES = 20;
const MAX_FAILED_COMMANDS = 5;

function cleanUserText(raw: string): string {
  const withoutHandoff = splitHandoffContext(raw).text;
  return splitRoleUpdate(withoutHandoff).text.trim();
}

function trimPiece(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…（已截断）`;
}

/**
 * Builds a budgeted, structured handoff prelude from a session's history when switching runtimes in place.
 * Keeps the original request, recent turns, touched files and failed commands while omitting reasoning traces
 * and raw tool payloads.
 */
export function buildHandoffDigest(items: readonly SessionItem[], meta: HandoffDigestMeta): HandoffDigest {
  const budget = Math.max(2_000, meta.budgetChars ?? DEFAULT_BUDGET_CHARS);

  // Collect cleaned dialogue entries (user & agent only; reasoning / raw tool payloads omitted).
  const entries: Array<{ role: "user" | "agent"; text: string }> = [];
  for (const it of items) {
    if (it.type === "user" && !it.queueCancelled) {
      const cleaned = cleanUserText(it.text);
      if (cleaned) entries.push({ role: "user", text: cleaned });
    } else if (it.type === "agent") {
      const cleaned = it.markdown.trim();
      if (cleaned) entries.push({ role: "agent", text: cleaned });
    }
  }

  // Aggregate edited files across tool calls.
  const fileMap = new Map<string, { change: string; added: number; removed: number }>();
  const failedCommands: string[] = [];
  for (const it of items) {
    if (it.type !== "tool") continue;
    for (const f of recordedFileEdits(it)) {
      const prev = fileMap.get(f.path);
      if (prev) {
        prev.added += f.added;
        prev.removed += f.removed;
        if (f.change === "delete") prev.change = "delete";
      } else {
        fileMap.set(f.path, { change: f.change, added: f.added, removed: f.removed });
      }
    }
    if ((it.kind === "command" || typeof it.exitCode === "number") && (it.status === "failed" || (typeof it.exitCode === "number" && it.exitCode !== 0))) {
      const summary = (it.summary || it.name).trim();
      const tail = it.detail ? ` — ${it.detail.trim().slice(-160).replace(/\s+/g, " ")}` : "";
      failedCommands.push(`- ${summary}${typeof it.exitCode === "number" ? ` (exit ${it.exitCode})` : ""}${tail}`);
    }
  }

  const fileList = [...fileMap.entries()].slice(-MAX_EDITED_FILES);
  const recentFailed = failedCommands.slice(-MAX_FAILED_COMMANDS);

  const fromName = meta.fromModel ? `${meta.fromLabel} (${meta.fromModel})` : `${meta.fromLabel} (${meta.fromRuntime})`;
  const toName = meta.toModel ? `${meta.toLabel} (${meta.toModel})` : `${meta.toLabel} (${meta.toRuntime})`;
  const headerLines = [
    `你正在同一会话内接手前序模型的上下文（从 ${fromName} 交接至 ${toName}，会话 ID：${meta.sessionId}）。`,
    meta.isolatedCwd
      ? `当前独立工作树目录：${meta.cwd}（请基于已有改动继续工作，不要重复已完成修改）。`
      : `当前项目目录：${meta.cwd}（请基于已有改动继续工作，不要重复已完成修改）。`,
    `请直接回应下面的最新用户消息，不要把这段交接前情复述给用户。`,
  ];

  const fileSection = fileList.length
    ? `\n## 已改动文件（共 ${fileMap.size} 个${fileMap.size > fileList.length ? `，展示最近 ${fileList.length} 个` : ""}）\n${fileList
        .map(([p, s]) => `- ${p}（${s.change}，+${s.added}/-${s.removed}）`)
        .join("\n")}`
    : "";

  const cmdSection = recentFailed.length ? `\n## 近期失败命令\n${recentFailed.join("\n")}` : "";

  const firstUserIdx = entries.findIndex((e) => e.role === "user");
  const initialText = firstUserIdx >= 0 ? trimPiece(entries[firstUserIdx]!.text, INITIAL_REQUEST_MAX_CHARS) : "";

  // Budget remaining for recent dialogue turns.
  const fixedLen = headerLines.join("\n").length + fileSection.length + cmdSection.length + (initialText ? initialText.length + 32 : 0) + 200;
  const recentBudget = Math.max(1_500, budget - fixedLen);

  const selectedIndices: number[] = [];
  let used = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    const formatted = `${e.role === "user" ? "【用户】" : "【助手】"}\n${trimPiece(e.text, SINGLE_ENTRY_MAX_CHARS)}`;
    if (used + formatted.length > recentBudget && selectedIndices.length > 0) break;
    selectedIndices.push(i);
    used += formatted.length + 2;
  }
  selectedIndices.reverse();

  const includesInitial = firstUserIdx >= 0 && selectedIndices.includes(firstUserIdx);
  const initialSection = initialText && !includesInitial ? `\n## 初始需求\n${initialText}` : "";
  const selectedSet = new Set(selectedIndices);
  if (initialText && !includesInitial && firstUserIdx >= 0) selectedSet.add(firstUserIdx);

  const omittedEntries = Math.max(0, entries.length - selectedSet.size);
  const omittedTurns = Math.ceil(omittedEntries / 2);

  const recentLines = selectedIndices.map((idx) => {
    const e = entries[idx]!;
    return `${e.role === "user" ? "【用户】" : "【助手】"}\n${trimPiece(e.text, SINGLE_ENTRY_MAX_CHARS)}`;
  });
  const recentSection = recentLines.length ? `\n## 近期对话\n${recentLines.join("\n\n")}` : "";
  const omitHint = omittedEntries > 0
    ? `\n（注：更早的 ${omittedEntries} 条消息与推理/原始工具输出已省略；如需核对更早细节，请直接查看工作区文件或使用 AMO 工具。）`
    : "";

  const text = [headerLines.join("\n"), initialSection, fileSection, cmdSection, recentSection, omitHint]
    .filter(Boolean)
    .join("\n");

  const recentUserCount = selectedIndices.filter((idx) => entries[idx]!.role === "user").length;
  const recentTurns = Math.max(recentUserCount, recentLines.length > 0 ? Math.ceil(recentLines.length / 2) : 0);

  return {
    text,
    digestChars: text.length,
    initialRequest: firstUserIdx >= 0,
    recentTurns,
    editedFiles: fileMap.size,
    omittedTurns,
  };
}
