import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TopicMemoryEntry } from "@amo-studio/protocol";
import { z } from "zod";
import type { ReplyOnlyInput } from "../../runtime/runtime.js";
import { callPlugin } from "../../plugins/ports.js";
import { botChatSkill, studioWhoami } from "../../core/bot-chat-skill.js";
import type { Store } from "../../store/store.js";
import { clean, type Draft, type Origin } from "../../store/topic-memory.js";
import { citesRequest } from "../botdata/group-dispatch.js";

export interface Part extends Origin { revision: number; text: string; next: number | null; position: number; failures: number }
export interface Finding extends Draft { index: number; replaces?: number }

// Without a chosen channel, only the local canvas gets a bounded excerpt and its provenance.
export function localFindings(store: Store, parts: Part[], signal: AbortSignal): Promise<Finding[]> {
  return callPlugin(store, "memory", "memory.local", () => {
    signal.throwIfAborted();
    return parts.map(part => ({ person: part.source === "user", text: part.text }));
  }).then(matches => matches.map(({ index, start, length, kind }) => {
    const part = parts[index];
    if (!part || kind!=="candidate" || start!==0 || length>600 || start+length>part.text.length) throw new Error("invalid evidence");
    const evidence = part.text.slice(start,start + length);
    return { index, kind, text: evidence, evidence };
  }));
}

const schema = z.array(z.object({
  index: z.number().int().nonnegative(), kind: z.enum(["decision","lesson","progress"]), text: z.string().trim().min(2).max(400),
  evidence: z.string().trim().min(2).max(320), replaces: z.number().int().positive().optional(), conflict: z.boolean().optional(),
})).max(60);

export async function modelFindings(store: Store, profileId: string, model: string | null, effort: string | null | undefined, parts: Part[], prior: TopicMemoryEntry[], signal: AbortSignal,
  reply: (input: ReplyOnlyInput) => Promise<string>): Promise<Finding[]> {
  const instructions = [studioWhoami("专题记忆整理员",{范围:"只整理本批来源",权限:"没有写入本人偏好或确认决定的权限"}),botChatSkill("memory"),
    await callPlugin(store, "memory", "memory.instructions", () => ({ scope: "topic" }))].join("\n\n");
  signal.throwIfAborted();
  const cwd = await mkdtemp(join(tmpdir(), "amo-topic-memory-"));
  try {
    const text = JSON.stringify({ prior: prior.map(({ id, text }) => ({ id, text: text.slice(0, 130) })), inputs: parts.map(({ source, text }, index) => ({ index, source, text })) });
    signal.throwIfAborted();
    const raw = await reply({ profileId, cwd, instructions, text, options: { ...(model ? { model } : {}), ...(effort ? { effort } : {}) }, signal });
    signal.throwIfAborted();
    if (raw.length > 48000) throw new Error("oversize");
    const parsed = schema.parse(JSON.parse(raw.trim().replace(/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/iu, "$1")));
    for (const d of parsed) {
      const part = parts[d.index];
      if (!part || !part.text.includes(d.evidence) || !clean(d.text) || (d.replaces && !prior.some(n => n.id === d.replaces))) throw new Error("invalid evidence");
      if (d.kind==="decision" && (part.source!=="user" || !citesRequest(part.text,d.evidence))) throw new Error("invalid decision source");
    }
    return parsed;
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}
