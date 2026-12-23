import type { Id } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";
import { HostError } from "../../core/shared.js";
import { editorResourceId } from "./editor-usage.js";

export type ReuseScope = { entry: string; sampleVersion: string; environment: string };
export type Sample = { input: string; expected: string; display: string };
export type Run = { sameDisplayReason?: string; planDigest?: string; id: string; version?: string; context?: string; passed?: boolean; samples?: Sample[] };
export type Receipt = { provider?: string; resourceId?: string; project: string; assignment: string; method: string; scope: ReuseScope; run: Run; sessionId: Id };
const receiptKey = (taskId: Id) => `editor-receipts:${taskId}`;
export const sameScope = (a: ReuseScope | undefined, b: ReuseScope | undefined) =>
  !!a && !!b && a.entry === b.entry && a.sampleVersion === b.sampleVersion && a.environment === b.environment;

// Keep the task-scoped key for purge and upgrades. Only the original provider owns untagged records.
export class ResourceReceipts {
  constructor(private readonly store: Store, private readonly provider: string, private readonly legacy: boolean) {}

  private all(taskId: Id): Receipt[] {
    return JSON.parse(this.store.getKv(receiptKey(taskId))?.value ?? "[]");
  }

  private owns(row: Receipt): boolean {
    return row.provider === this.provider || this.legacy && row.provider === undefined;
  }

  find(taskId: Id, matches: (r: Receipt) => boolean): Receipt | undefined {
    return this.all(taskId).find(r => this.owns(r) && matches(r));
  }

  invalidate(taskId: Id, project: string, method: string): void {
    const all = this.all(taskId);
    const keep = all.filter(r => !this.owns(r) || r.project !== project || r.method !== method);
    if (keep.length !== all.length) this.store.setKv(receiptKey(taskId), JSON.stringify(keep));
  }

  save(taskId: Id, receipt: Receipt): void {
    if (!receipt.run.passed || !receipt.run.version) throw new HostError("conflict", "不能复用未通过或没有版本的验证结果。");
    const all = this.all(taskId);
    const row = { ...receipt, provider: this.provider, resourceId: editorResourceId(receipt.project) };
    this.store.setKv(receiptKey(taskId), JSON.stringify([row, ...all.filter(r => this.owns(r)).slice(0, 15), ...all.filter(r => !this.owns(r))]));
  }
}
