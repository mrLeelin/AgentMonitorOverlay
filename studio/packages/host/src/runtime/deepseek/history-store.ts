import { createHash } from "node:crypto";
import type { MessageParam, ToolResultBlockParam } from "@anthropic-ai/sdk/resources/messages";
import type { Store } from "../../store/store.js";
import { previousInput } from "./history.js";

// A result already stored in the session's tool item needs no second long copy in the API history.
// Keep the native message array format. Only this adapter creates result blocks with structured text content.
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const unavailable = "原工具记录已不可用，请核对原会话。";
const marker = "[详细输出保存在本机会话的工具记录中。]";

export function directHistory(store: Store, id: string, key: string) {
  let saved = store.getKv(key)?.value.trim() ?? "[]";
  const rows = JSON.parse(saved) as MessageParam[];
  function toolDetail(itemId: string, block: ToolResultBlockParam) {
    const item = store.getItem(itemId);
    if (item?.type === "tool" && item.sessionId === id && item.raw?.runtime === "deepseek" && item.raw.method === "api/tool" &&
        item.raw.itemId === block.tool_use_id && item.status === (block.is_error ? "failed" : "completed")) return item.detail;
    return;
  }

  // A legacy API log without an identical, unambiguous tool item stays intact.
  let legacy: Map<string, string | null> | undefined;
  function oldId(callId: string) {
    if (!legacy) {
      legacy = new Map();
      for (const item of store.db.prepare("SELECT id, json_extract(body, '$.raw.itemId') AS call FROM items WHERE session_id=? AND type='tool'").iterate(id)) {
        if (typeof item.call === "string") legacy.set(item.call, legacy.has(item.call) ? null : String(item.id));
      }
    }
    return legacy.get(callId);
  }

  function forStorage(row: MessageParam, itemIds?: string[]) {
    if (typeof row.content === "string" || row.role !== "user") return row;
    let changed = false;
    const content = row.content.map((block, i) => {
      if (block.type !== "tool_result" || typeof block.content !== "string" || block.content.length <= 4096) return block;
      const itemId = itemIds ? itemIds[i] : oldId(block.tool_use_id);
      if (!itemId || toolDetail(itemId, block) !== block.content) return block;
      const receipt = { item: itemId, hash: hash(block.content) };
      changed = true;
      return { ...block, content: [{ type: "text" as const, text: marker }, { type: "text" as const, text: JSON.stringify(receipt) }] };
    });
    return previousInput(changed ? { ...row, content } : row);
  }

  // The original user items own attachments and their channel grants. Do not infer grants from legacy pixels.
  let migrated = false;
  for (let i = 0; i < rows.length; i++) {
    const input = forStorage(rows[i]!);
    if (input !== rows[i]) { rows[i] = input; migrated = true; }
  }
  if (migrated) saved = JSON.stringify(rows);

  // Encode only the new row. A native turn may issue many requests before returning to the chat.
  function extend(row: MessageParam) {
    return (rows.length ? saved.slice(0, -1) + "," : "[") + JSON.stringify(row) + "]";
  }

  // A killed Host can leave an unanswered call at the tail. Never rerun its side effects.
  const last = rows.at(-1);
  if (last?.role === "assistant" && Array.isArray(last.content)) {
    const calls = last.content.filter(b => b.type === "tool_use");
    if (calls.length) {
      const interrupted: MessageParam = { role: "user", content: calls.map(b => ({ type: "tool_result", tool_use_id: b.id,
        content: "Host 已中断，工具可能只执行了一部分。请先检查结果。", is_error: true })) };
      saved = extend(interrupted);
      rows.push(interrupted);
    }
  }

  const before = saved;
  return {
    rows,
    append(row: MessageParam, itemIds?: string[]) {
      saved = store.setKv(key, extend(forStorage(row, itemIds))).value;
      rows.push(row);
    },
    discardUnsent() {
      // releaseSession may already have cleared the conversation while the transport was stopping.
      if (store.getKv(key)?.value === saved) store.setKv(key, before);
    },
    readResult(block: ToolResultBlockParam): string | undefined {
      const parts = block.content;
      if (!Array.isArray(parts) || parts.length !== 2 || parts[0]?.type !== "text" || parts[0].text !== marker || parts[1]?.type !== "text") return;
      try {
        const ref = JSON.parse(parts[1].text);
        if (typeof ref.item !== "string" || typeof ref.hash !== "string") return unavailable;
        const detail = toolDetail(ref.item, block);
        return detail && hash(detail) === ref.hash ? detail : unavailable;
      } catch { return unavailable; }
    },
  };
}
