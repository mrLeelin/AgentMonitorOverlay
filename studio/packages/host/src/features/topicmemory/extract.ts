import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TopicMemoryEntry } from "@amo-studio/protocol";
import { z } from "zod";
import type { ReplyOnlyInput } from "../../runtime/runtime.js";
import { callPlugin } from "../../plugins/ports.js";
import type { Store } from "../../store/store.js";
import { clean, type Draft, type Origin } from "../../store/topic-memory.js";

export interface Part extends Origin { revision: number; text: string; next: number | null; position: number; failures: number }
export interface Finding extends Draft { index: number; replaces?: number }

// Without a chosen channel, stay on this machine. Keep the original sentence and its attribution.
export function localFindings(store: Store, parts: Part[], signal: AbortSignal): Promise<Finding[]> {
  return callPlugin(store, "memory", "memory.local", () => {
    signal.throwIfAborted();
    return parts.map(part => ({ person: part.source === "user", text: part.text }));
  }).then(matches => matches.map(({ index, start, length, kind }) => {
    const part = parts[index];
    if (!part || start + length > part.text.length || (part.source !== "user" && kind === "decision")) throw new Error("invalid evidence");
    const evidence = part.text.slice(start,start + length);
    return { index, kind, text: evidence.slice(0,400), evidence };
  }));
}

const schema = z.array(z.object({
  index: z.number().int().nonnegative(), kind: z.enum(["decision","lesson","progress"]), text: z.string().trim().min(2).max(400),
  evidence: z.string().trim().min(2).max(320), replaces: z.number().int().positive().optional(), conflict: z.boolean().optional(),
})).max(60);

export async function modelFindings(store: Store, profileId: string, model: string | null, effort: string | null | undefined, parts: Part[], prior: TopicMemoryEntry[], signal: AbortSignal,
  reply: (input: ReplyOnlyInput) => Promise<string>): Promise<Finding[]> {
  const instructions = await callPlugin(store, "memory", "memory.instructions", () => ({ scope: "topic" }));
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
      if (part.source !== "user" && d.kind === "decision") d.kind = "lesson";
    }
    return parsed;
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}
