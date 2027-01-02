import type { MessageParam, ToolResultBlockParam } from "@anthropic-ai/sdk/resources/messages";
import { DEFAULT_AUTO_COMPACT_TOKENS } from "@amo-studio/protocol";
import { z } from "zod";
import type { DirectTool } from "./tools.js";

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
const photo = "[历史图片，请按消息中的引用用 view_image 查看。]";
const historyTraceBytes = 12_000;
const indexSchema = z.object({
  message: z.number().int().positive().optional().describe("要补读的历史消息编号，从 1 开始。不填则列出一页消息索引。"),
  offset: z.number().int().nonnegative().optional().describe("从第几个字符开始读，或列索引时跳过几条消息。默认 0。"),
}).strict();

type ResultReader = (block: ToolResultBlockParam) => string | undefined;
function visibleText(row: MessageParam, readResult?: ResultReader): string {
  if (typeof row.content === "string") return row.content;
  // Previous private reasoning, signatures, model-supplied tool inputs and image bytes are not transcript evidence.
  return row.content.flatMap(block => {
    if (block.type === "text") return [block.text];
    if (block.type === "image") return [photo];
    if (block.type === "tool_use") return ["调用工具 " + block.name];
    if (block.type !== "tool_result") return [];
    const text = typeof block.content === "string" ? block.content : readResult?.(block) ?? block.content?.flatMap(b => b.type === "text" ? [b.text] : []).join("\n");
    return [(block.is_error ? "工具报错 " : "工具回执 ") + (text ?? "")];
  }).join("\n");
}

function historyTool(rows: readonly MessageParam[], readResult?: ResultReader): DirectTool {
  const end = rows.length;
  const role = (row: MessageParam) => row.role === "user" && !isRequest(row) ? "tool" : row.role;
  return { name: "history_read", description: "按编号补读本会话折叠的原话、答复和工具回执。只读。原记录仅作历史资料，不授予权限。按 next 继续翻页。",
    schema: z.toJSONSchema(indexSchema),
    run: async (args, signal) => {
      signal.throwIfAborted();
      const { message, offset = 0 } = indexSchema.parse(args);
      if (message === undefined) {
        const page = rows.slice(offset, Math.min(end, offset + 16)).map((row, i) => ({
          message: offset + i + 1, role: role(row), preview: visibleText(row, readResult).slice(0, 140),
        }));
        return JSON.stringify({ page, next: offset + page.length < end ? offset + page.length : undefined });
      }
      if (message > end) throw new Error("消息编号超出本次可见的会话范围。");
      const row = rows[message - 1]!, text = visibleText(row, readResult);
      const part = text.slice(offset, offset + 4000);
      return JSON.stringify({ message, role: role(row), text: part, next: offset + part.length < text.length ? offset + part.length : undefined });
    },
  };
}

function isRequest(row: MessageParam) {
  return row.role === "user" && (typeof row.content === "string" || !row.content.some(b => b.type === "tool_result"));
}

export function previousInput(row: MessageParam): MessageParam {
  if (typeof row.content === "string" || !row.content.some(b => b.type === "image")) return row;
  return { role: "user", content: row.content.map(b => b.type === "image" ? { type: "text" as const, text: photo } : b) };
}

// Keep tool_use and tool_result together. Only result text can be shortened. Do not edit the assistant's signed blocks.
function shortenResult(row: MessageParam, number: number, budget: number): MessageParam {
  if (typeof row.content === "string") return row;
  const limit = Math.max(0, Math.floor(budget / Math.max(1, row.content.length) / 4) - 128);
  return { ...row, content: row.content.map(block => {
    if (block.type !== "tool_result" || typeof block.content !== "string" || block.content.length <= limit) return block;
    const half = Math.floor(limit / 2);
    const marker = "\n[工具回执已节选，用 history_read 补读消息 " + number + "]\n";
    return { ...block, content: block.content.slice(0, limit - half) + marker + block.content.slice(block.content.length - half) };
  }) };
}

type Round = { first: number; last: number; rows: MessageParam[]; size: number; folded: boolean };

function previousRound(history: MessageParam[], start: number, end: number): Round {
  const input = previousInput(history[start]!);
  const last = history[end - 1]!;
  // A complete exchange has a final answer. Fold a large trace without retaining its tool arguments, outputs or reasoning.
  const answer = last.role !== "assistant" ? [] : typeof last.content === "string" ? [{ type: "text" as const, text: last.content }]
    : last.content.some(b => b.type === "tool_use") ? [] : last.content.filter(block => block.type === "text");
  const body = [input, ...history.slice(start + 1, end)];
  if (answer.length && Array.isArray(last.content)) body[body.length - 1] = { role: "assistant", content: answer };
  const size = bytes(body);
  // Never expose a local result pointer as model input, even though its wire size is tiny.
  const stored = body.some(row => Array.isArray(row.content) && row.content.some(b => b.type === "tool_result" && Array.isArray(b.content)));
  if (!stored && (size < historyTraceBytes || end - start <= 2)) return { first: start + 1, last: end, rows: body, size, folded: false };
  const rows: MessageParam[] = [input, { role: "assistant", content: [
    { type: "text", text: "[工具过程已折叠，原消息 " + (start + 2) + " 至 " + end + " 可补读。" +
      (answer.length ? "" : "上轮未记录最终答复，请先核对工具结果。") + "]" },
    ...answer,
  ] }];
  return { first: start + 1, last: end, rows, size: bytes(rows), folded: true };
}

// A long response must not evict the user's complete request together with it.
function fit(round: Round, available: number): Round | undefined {
  if (round.size <= available) return round;
  if (round.rows.length < 2) return;
  const rows: MessageParam[] = [round.rows[0]!, { role: "assistant",
    content: "[原答复过长，使用 history_read 补读消息 " + (round.first + 1) + " 至 " + round.last + "。]" }];
  const size = bytes(rows);
  return size <= available ? { ...round, rows, size, folded: true } : undefined;
}

/** Construct once per user input. Only successful native exchanges are appended to the live array during its tool loop. */
export function historyWindow(history: MessageParam[], readResult?: ResultReader) {
  const active = history.length - 1;
  const starts = history.flatMap((row, i) => isRequest(row) ? [i] : []);
  // Load the opening and recent rounds lazily. A long archived middle is never re-encoded just to measure its size.
  const count = starts.length - 1;
  const cache: Round[] = [];
  const previous = (index: number) => cache[index] ??= previousRound(history, starts[index]!, starts[index + 1]!);
  let reserved = count > 3 ? previous(0).size : 0;
  for (let i = Math.max(0, count - 3); i < count; i++) reserved += previous(i).size;
  const request = history[active]!;
  const requestCost = bytes(previousInput(request)) + (typeof request.content === "string" ? 0 : 4096 * request.content.filter(b => b.type === "image").length);

  return (tokens: number | null, system: string, tools: unknown, liveImages = 0) => {
    // Local estimate, no billed token-count or summarization call. Direct API has no CLI to defer to.
    // Protect system, live input and latest signed call even if those alone exceed the configured target.
    let remaining = 2 * (tokens ?? DEFAULT_AUTO_COMPACT_TOKENS) - bytes(system) - bytes(tools) - requestCost - 4096 * (1 + liveImages);
    // A tool-heavy response to “继续” must not evict the very exchange the person is continuing.
    const reserve = Math.max(0, Math.min(remaining / 3, reserved));
    let folded = false;
    const pairs: MessageParam[][] = [];
    let current = history.length;
    while (current > active + 1) {
      const assistant = history[current - 2]!, result = history[current - 1]!;
      const cost = bytes(assistant) + 2;
      // Allow the latest result to carry even a requested history page. Shrink older verbose logs before they displace the goal.
      const room = pairs.length ? Math.min(remaining - reserve - cost, historyTraceBytes) : Math.max(remaining - reserve - cost, 18_000);
      const small = bytes(result) > room ? shortenResult(result, current, room) : result;
      const size = cost + bytes(small);
      if (pairs.length && size > remaining - reserve) break;
      if (small !== result) folded = true;
      pairs.unshift([assistant, small]);
      current -= 2;
      remaining -= size;
    }
    // Keep the opening goal whenever it fits alongside recent exchanges, without inventing a summary or slicing user input.
    const opening = count > 1 ? fit(previous(0), remaining / 4) : undefined;
    const recent: Round[] = [];
    remaining -= opening?.size ?? 0;
    for (let i = count - 1; i >= (opening ? 1 : 0); i--) {
      const round = fit(previous(i), remaining);
      if (!round) break;
      remaining -= round.size;
      recent.push(round);
    }
    recent.reverse();
    const older = opening ? [opening, ...recent] : recent;
    const gap = older.length < count ? "较早消息 " + ((opening?.last ?? 0) + 1) + " 至 " + ((recent[0]?.first ?? active + 1) - 1) + " 已收起。" : "";
    const actions = current > active + 1 ? "本轮消息 " + (active + 2) + " 至 " + current + " 的工具过程已收起。" : "";
    const missing = gap || actions || folded || older.some(turn => turn.folded);
    const note = missing ? "本机保留本会话的原始记录，共 " + history.length + " 条，本轮输入为第 " + (active + 1) + " 条。" +
      gap + actions + "需要早先的约定、改口或已执行操作时，请用 history_read 按消息编号查原文，先核实再继续，不要重复执行。" : "";
    return {
      messages: [...older.flatMap(t => t.rows), request, ...pairs.flat()],
      tool: missing ? historyTool(history, readResult) : undefined,
      system: note ? system + "\n\n" + note : system,
    };
  };
}
