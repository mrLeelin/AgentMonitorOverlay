/** Shared between isolated previews and the editor log reader. A preview never produces acceptance evidence. */
export const UNITY_READY = "AMO_UNITY_RUN_READY";
export const UNITY_CHECK = "AMO_UNITY_CHECK ";
export const UNITY_COMPLETE = "AMO_UNITY_RUN_COMPLETE";
export const OBSERVED_LIMIT = 1800;
type Row = { index: number; passed: boolean; observed: string };

export class UnityCheckReader {
  private readonly rows = new Map<number, Row>();
  private readonly seen = new Set<number>();
  private readonly errors: string[] = [];
  private ready = false;
  private complete = false;
  constructor(private readonly ordered: boolean) {}

  private issue(text: string) {
    if (this.errors.length < 8) this.errors.push(text);
  }

  line(line: string) {
    const marker = line.trim();
    if (marker === UNITY_READY) {
      if (this.ordered && (this.ready || this.complete)) this.issue("READY 重复或出现在完成之后");
      this.ready = true;
    }
    if (marker === UNITY_COMPLETE) {
      if (this.ordered && (!this.ready || this.complete || !this.rows.size)) this.issue("COMPLETE 重复或顺序错误");
      this.complete = true;
    }
    if (!line.startsWith(UNITY_CHECK)) return;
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
    if (row.observed.length > OBSERVED_LIMIT) return this.issue(key + " 的 observed 长度 " + row.observed.length + "，上限 " + OBSERVED_LIMIT);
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
    return { complete: this.complete && !issues.length, checks: [...this.rows.values()].sort((a, b) => a.index - b.index),
      ...(issues.length ? { protocolError: "验收上报格式错误，" + issues.join("，") } : {}) };
  }
}
