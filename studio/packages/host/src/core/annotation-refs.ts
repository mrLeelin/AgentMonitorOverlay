import type { Annotation, Id } from "@amo-studio/protocol";
import type { HostEventInput, Store } from "../store/store.js";
import { HostError } from "./shared.js";

/** Older annotations without a number follow creation order, even when quoted in reply order. */
export function annotationNumbers(annotations: readonly Annotation[]): { of(a: Annotation): number; max: number } {
  const list = [...annotations].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const numbers = new Map<Id, number>();
  let max = 0;
  for (const a of list) {
    const n = a.n ?? max + 1;
    numbers.set(a.id, n);
    max = Math.max(max, n);
  }
  return { of: (a) => numbers.get(a.id) ?? a.n ?? 0, max };
}

/** Read one session snapshot. The caller marks only the quoted annotations after accepting the message. */
export function referencedAnnotations(store: Pick<Store, "listAnnotations" | "putAnnotation">, sessionId: Id, ids: readonly Id[]) {
  const all = store.listAnnotations(sessionId);
  const numbers = annotationNumbers(all);
  const byId = new Map(all.map((a) => [a.id, a]));
  const chosen = [...new Set(ids)].map((id) => {
    const a = byId.get(id);
    if (!a) throw new HostError("bad_request", `annotation ${id} is not one of this session's`);
    return a;
  });
  return {
    refs: chosen.map((a) => ({ n: numbers.of(a), quote: a.quote, note: a.note })),
    markSent(publish: (event: HostEventInput) => void) {
      const at = new Date().toISOString();
      for (const a of chosen) {
        const next = { ...a, n: numbers.of(a), sentAt: at };
        store.putAnnotation(next);
        publish({ type: "annotation.upserted", annotation: next });
      }
    },
  };
}
