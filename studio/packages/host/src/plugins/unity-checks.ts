/** Shared between isolated previews and the editor log reader. A preview never produces acceptance evidence. */
export const UNITY_READY = "AMO_UNITY_RUN_READY";
export const UNITY_CHECK = "AMO_UNITY_CHECK ";
export const UNITY_COMPLETE = "AMO_UNITY_RUN_COMPLETE";
export const OBSERVED_LIMIT = 1800;
type Row = { index: number; passed: boolean; observed: string };

export function bindingSamples(observed: string) {
  let total = 0, matched = 0, invalid = false;
  try {
    const binding = JSON.parse(observed);
    if (!binding?.entry || !Array.isArray(binding.samples)) return;
    for (const sample of binding.samples) {
      if (typeof sample?.input !== "string" || typeof sample.expected !== "string" || typeof sample.display !== "string") {
        invalid = true;
        continue;
      }
      total++;
      if (sample.expected === sample.display) matched++;
    }
    return { total, matched, invalid };
  } catch { /* Ordinary observations are plain text. */ }
}

export class UnityCheckReader {
  private readonly rows = new Map<number, Row>();
  private readonly seen = new Set<number>();
  private readonly errors: string[] = [];
  private ready = false;
  private complete = false;
  private oversized = false;
  private otherFailure = false;
  constructor(private readonly ordered: boolean) {}

  private issue(text: string, kind?: "oversize") {
    // The display limit must never hide a second failure from the resident health check.
    if (kind === "oversize") this.oversized = true;
    else this.otherFailure = true;
    if (this.errors.length < 8) this.errors.push(text);
  }

  line(line: string) {
    const marker = line.trim();
    if (marker === UNITY_READY) {
      if (this.ordered && (this.ready || this.complete)) this.issue("READY 重复或出现在完成之后");
      this.ready = true;
      return;
    }
    if (marker === UNITY_COMPLETE) {
      if (this.ordered && (!this.ready || this.complete || !this.seen.size)) this.issue("COMPLETE 重复或顺序错误");
      this.complete = true;
      return;
    }
    if (!line.startsWith(UNITY_CHECK)) {
      if (/^AMO_UNITY_(?:CHECK|RUN_READY|RUN_COMPLETE)\b/.test(marker)) this.otherFailure = true;
      return;
    }
    let row: Row;
    try { row = JSON.parse(line.slice(UNITY_CHECK.length)) as Row; }
    catch { return this.issue("CHECK 不是合法的单行 JSON"); }
    if (!row || !Number.isInteger(row.index) || row.index < 1 || row.index > 100) return this.issue("CHECK 编号须为 1 到 100 的整数");
    const key = "CHECK " + row.index;
    if (this.seen.has(row.index)) return this.issue(key + " 重复");
    const ordinal = this.seen.size + 1;
    this.seen.add(row.index);
    if (this.complete || this.ordered && !this.ready) return this.issue(key + " 不在 READY 和 COMPLETE 之间");
    if (this.ordered && row.index !== ordinal) return this.issue(key + " 顺序错误，应为 " + ordinal);
    if (typeof row.passed !== "boolean" || typeof row.observed !== "string" || !row.observed.trim())
      return this.issue(key + " 需要布尔值 passed 和非空字符串 observed");
    if (!row.passed) this.otherFailure = true;
    // The accepted prefix omits an overlong row and every row after it. Check samples
    // on the original rows so their position cannot conceal a conflicting observation.
    if (this.ordered && !this.otherFailure) {
      const samples = bindingSamples(row.observed);
      if (samples && (samples.invalid || samples.matched !== samples.total)) this.otherFailure = true;
    }
    if (row.observed.length > OBSERVED_LIMIT) return this.issue(key + " 的 observed 长度 " + row.observed.length + "，上限 " + OBSERVED_LIMIT, "oversize");
    // Preserve strict prefix acceptance. Inspect later lines independently so one bad row
    // doesn't hide other oversize rows or falsely diagnose every later index as missing.
    if (!this.ordered || row.index === this.rows.size + 1) this.rows.set(row.index, { index: row.index, passed: row.passed, observed: row.observed });
  }

  result(expected?: number) {
    const issues = [...this.errors];
    if (this.ordered && !this.ready) issues.push("缺少 READY");
    if (!this.complete) issues.push("缺少 COMPLETE");
    if (expected !== undefined) {
      const missing = Array.from({ length: expected }, (_, i) => i + 1).filter(i => !this.seen.has(i));
      if (missing.length) issues.push("缺少 CHECK " + missing.join("、"));
      if ([...this.seen].some(index => index > expected)) issues.push("CHECK 编号超出候选的 " + expected + " 项");
    }
    const onlyOversizeChecks = this.ordered && this.ready && this.complete && this.oversized && !this.otherFailure && this.seen.size === expected;
    return { complete: this.complete && !issues.length, checks: [...this.rows.values()].sort((a, b) => a.index - b.index),
      ...(onlyOversizeChecks && { onlyOversizeChecks: true as const }),
      ...(issues.length ? { protocolError: "验收上报格式错误，" + issues.join("，") } : {}) };
  }
}
