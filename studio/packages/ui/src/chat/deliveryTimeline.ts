import type { ReactNode } from "react";
import type { BotWorkCard, DeliveryTimelineEntry } from "@amo-studio/protocol";
import type { Segment } from "./turns.js";

type DeliveryVersion = Pick<DeliveryTimelineEntry,"taskId"|"workspaceId"|"version"|"createdAt">;
type DeliveryOwner = Pick<BotWorkCard,"taskId"|"workspaceId">;

export interface TranscriptDeliveryCard {
  id: string;
  /** Submission time, not the time of the most recent review. */
  at: string;
  turnItemId?: string;
  /** A requested card may be outside the drawn turns or the loaded history. */
  reveal?: boolean;
  /** A still actionable request remains reachable when its original turn is outside the loaded history. */
  pending?: boolean;
  requestFor?: string;
  returnDraft?(text:string,attachments?:string[]):ReactNode;
  /** Read-only projection of a visible delivery. Never attach the review controls to a progress reply. */
  progress?: DeliveryVersion & { content: ReactNode; closedReview?: string };
  content: ReactNode;
}

/** Zero records that no current delivery was available. Only legacy messages need the submission-time fallback. */
export function matchesDelivery(row: DeliveryVersion, work: DeliveryOwner, askedAt: string, version?: number) {
  return row.taskId === work.taskId && row.workspaceId === work.workspaceId &&
    (version === undefined ? row.createdAt <= askedAt : row.version === version);
}

export function progressDelivery(cards: readonly Pick<TranscriptDeliveryCard,"progress">[], work: DeliveryOwner, askedAt: string, version?: number) {
  const card = cards.findLast(c => c.progress && matchesDelivery(c.progress,work,askedAt,version));
  if (card?.progress) return card.progress.content;
  if (version) return `暂时无法在这里显示第 ${version} 版交付，请从原任务核对。`;
  if (cards.some(c => c.progress?.taskId===work.taskId && c.progress.workspaceId===work.workspaceId))
    return "提问时没有可用的交付，可从交付记录查看其他版本。";
}

/** Draw reports between whole turns. The index -1 is before the first turn in a complete history. */
export function deliveryTimeline(segments: readonly Segment[], cards: readonly TranscriptDeliveryCard[] | undefined, earlier: boolean) {
  const slots = new Map<number, TranscriptDeliveryCard[]>();
  if (!cards?.length) return slots;
  const turns = new Map<string, number>();
  const ordered = cards.map(card => ({ card, time: Date.parse(card.at) })).sort((a, b) => a.time - b.time);
  const byTime = new Map<string, number>();
  let next = 0;
  for (const [index, seg] of segments.entries()) {
    if (seg.turn) turns.set(seg.turn.id, index);
    // A queued follow-up may have been written long before it actually started its own turn.
    const first = seg.rows[0];
    const input = seg.inputs[0];
    const start = (input?.type === "user" && input.afterTurn ? seg.turn : input) ?? seg.turn ??
      (first?.kind === "group" ? first.members[0] : first?.item) ?? seg.answer ?? seg.tail[0];
    if (!start) continue;
    const at = Date.parse(start.createdAt);
    while (next < ordered.length && ordered[next]!.time < at) byTime.set(ordered[next++]!.card.id, index - 1);
  }
  for (const { card } of ordered) {
    // Bot conversations can receive a delivery from another session, with only the timestamp in common.
    // Attached requests were removed by Transcript. A remaining live question needs a
    // visible fallback even when the original turn precedes the local render window.
    const index = card.pending && card.requestFor ? segments.length - 1 :
      (card.turnItemId ? turns.get(card.turnItemId) : undefined) ?? byTime.get(card.id) ?? segments.length - 1;
    if (index < 0 && earlier && !card.pending) continue;
    const slot = slots.get(index);
    if (slot) slot.push(card);
    else slots.set(index, [card]);
  }
  return slots;
}
