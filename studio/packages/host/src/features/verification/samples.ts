import { HostError } from "../../core/shared.js";
import type { Sample } from "./resource-receipts.js";

export type Planned = { input: string; expected: string };
export type Observation = { id: number; display: string };

// Text stays case-sensitive. Structured fields compare by key, independent of serialization order.
function canonical(value: string) {
  if (!/^[{[]/.test(value.trim())) return value;
  try {
    return JSON.stringify(JSON.parse(value), (_, v) => v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
  } catch { return value; }
}

export function freezeSamples(samples: Planned[], sameDisplayReason?: string): Planned[] {
  const copy = samples.map(s => ({ input: canonical(s.input.trim()), expected: canonical(s.expected.trim()) }));
  if (copy.length < 2 || copy.length > 20 || copy.some(s => !s.input || !s.expected || s.input.length > 1000 || s.expected.length > 1000) ||
      new Set(copy.map(s => s.input)).size !== copy.length) throw new HostError("bad_request", "跑测前请准备至少两组不同输入和独立的完整预期。");
  if (new Set(copy.map(s => s.expected)).size === 1 && !sameDisplayReason?.trim())
    throw new HostError("bad_request", "多组预期完全相同时，跑测前请提供同显依据 sameDisplayReason。");
  return copy;
}

export function compareSamples(planned: Planned[], observations: Observation[]): Sample[] {
  if (!Array.isArray(observations) || observations.length !== planned.length || observations.some(o =>
      !o || !Number.isInteger(o.id) || typeof o.display !== "string" || !o.display.trim() || o.display.length > 1000)) {
    throw new HostError("conflict", "本次实测字段不完整。");
  }
  return planned.map((s, id) => {
    const item = observations.find(o => o.id === id);
    if (!item) throw new HostError("conflict", "样本缺失或编号重复。");
    return { ...s, display: canonical(item.display.trim()) };
  });
}
