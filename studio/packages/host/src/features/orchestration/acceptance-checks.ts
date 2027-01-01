import { z } from "zod";
import type { TaskAcceptanceCheck, TaskResult, TaskTestScope } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { normalizeOwnedPaths } from "../../store/task-ownership.js";

const evidenceText = z.string().trim().min(1).max(1000);
const testEvidence = z.object({
  receipt: z.object({ provider: z.string().trim().min(1).max(120), runId: z.string().uuid() }).strict().optional().describe("Reference a released, verified run from the same provider, session and resource."),
  editModeRunId: z.string().uuid().optional().describe("Use only the released versioned original-project EditMode run ID. Never substitutes for a shared candidate run."),
  isolation: evidenceText.describe("Where test data was injected and how production assets, saves and live services stay untouched even on interruption."),
  diffReview: evidenceText.describe("Which changed and new files were checked for temporary overrides, test references and debug branches, and the outcome."),
  paths: z.array(z.string().min(1).max(400)).min(1).max(100).optional().describe("For local scoped tests, include the project-relative files or directories actually exercised, especially read-only dependencies and fixtures. These add to assigned paths and recorded edits."),
  binding: z.object({
    entry: evidenceText.describe("The production UI binding entry point exercised, including the parent that may override a child."),
    sameDisplayReason: evidenceText.optional().describe("Only for a specified convergence rule such as capped values. State the rule."),
    samples: z.array(z.object({ input: evidenceText, expected: evidenceText.optional(), display: evidenceText })).max(20).describe("For verified bindings supply two distinct inputs, the expected display for each and the actual final display including all affected fields. Use [] if not run."),
  }).optional(),
});

const checkRow = z.object({
  requiredId: z.string().trim().min(1).max(200).optional(),
  criterion: z.string().trim().min(1, "完成条件不能为空。").max(1000, "每条完成条件最多 1000 字符。"),
  status: z.enum(["verified", "failed", "unverified", "needs-human"]),
  deferTo: z.enum(["shared", "shared-unity"]).optional().describe("Only for unverified runtime checks awaiting shared candidate acceptance. Preserve the exact criterion through summary."),
  videoStep: z.string().trim().min(1).max(160).optional().describe("For a multi-step PlayMode interaction, name the visible action and expected change on each relevant row. Use the frozen PNG or GIF as evidence. The report identifies the screenshot (0–0) or the actual frame range."),
  nonBindingReason: evidenceText.optional().describe("On mixed dynamic-ui tasks explain why a specific check concerns static design or another non-binding condition."),
  detail: z.string().trim().min(1, "请写明验证证据、失败表现、未验证原因或需要人工执行的动作。").max(4000, "每条核对说明最多 4000 字符。"),
  testEvidence: testEvidence.optional().describe("On the relevant check include isolation and diffReview for test or preview data. Include binding for dynamic UI. Required for cards with testScope. Keep fixed design assets out of the samples."),
});
export const acceptanceChecksSchema = z.array(checkRow).min(1, "请至少提供一条逐项验收检查（acceptanceChecks）。").max(100, "每份交付最多包含 100 条完成条件。");

// Keep old submissions readable without advertising a tool's private fields to unrelated sessions.
const ordinaryRow = checkRow.omit({ deferTo: true, videoStep: true }).extend({ testEvidence: testEvidence.omit({ editModeRunId: true }).optional() });
const ordinaryChecks = z.array(ordinaryRow).min(1).max(100);
const editorChecks = z.array(checkRow.omit({ deferTo: true, videoStep: true })).min(1).max(100);
export const checksForTool = (shared: boolean, editor: boolean) => shared ? acceptanceChecksSchema : editor ? editorChecks : ordinaryChecks;

export function parseAcceptanceChecks(input: unknown, scope?: TaskTestScope): TaskAcceptanceCheck[] {
  const parsed = acceptanceChecksSchema.safeParse(input);
  if (!parsed.success) {
    const messages = [...new Set(parsed.error.issues.slice(0, 6).map(issue => `完成条件格式有误（${["acceptanceChecks", ...issue.path].join(".")}）：${issue.message}`))];
    throw new HostError("bad_request", messages.join("\n"));
  }
  const dynamic = scope === "dynamic-ui";
  const errors: string[] = [];
  if (scope && !parsed.data.some(row => dynamic ? row.testEvidence?.binding : row.testEvidence)) {
    errors.push(`本卡要求 ${scope} 验证，请在对应的 acceptanceChecks 条目填写 testEvidence.isolation、diffReview${scope === "dynamic-ui" ? " 和 binding（正式入口 entry 与实测 samples）" : ""}。未实测时注明原因并标为 unverified。`);
  }
  // Preserve the original criteria and ordering used by shared acceptance. The existing detail field
  // carries the evidence through review, exports and older clients without adding synthetic checks.
  const rows = parsed.data.map((check, index) => {
    const evidence = check.testEvidence;
    if (evidence?.paths) evidence.paths = normalizeOwnedPaths(evidence.paths, "testEvidence.paths");
    if (evidence?.receipt && evidence.editModeRunId) errors.push("每项验证只能引用一份测试回执。");
    if (check.deferTo && check.status !== "unverified") errors.push("只有未验证的运行项可留待共享验收。");
    if (check.nonBindingReason && evidence?.binding) errors.push("动态绑定证据不能同时声明为非绑定项。");
    if (dynamic && (check.status === "verified" || check.deferTo) && !evidence?.binding && !check.nonBindingReason) {
      errors.push(`第 ${index + 1} 项须单独提供正式入口与绑定样本。固定设计或无关检查请填写 nonBindingReason。`);
    }
    const lines = check.nonBindingReason ? ["非绑定项依据　" + check.nonBindingReason] : [];
    if (check.deferTo) lines.push("待正式验证　随共享候选运行");
    if (evidence) lines.push("测试隔离　" + evidence.isolation, "差异检查　" + evidence.diffReview);
    if (evidence?.binding) {
      const { entry, samples, sameDisplayReason } = evidence.binding;
      if (check.status === "verified" && (new Set(samples.map(s => s.input)).size < 2 || (!sameDisplayReason && new Set(samples.map(s => s.display)).size < 2))) {
        errors.push(`第 ${index + 1} 项动态绑定须提供至少两组不同输入及随之变化的实际显示值。显示未变化请标为 failed，未测请标为 unverified。`);
      }
      if (check.status === "verified" && samples.some(s => !s.expected || s.expected !== s.display)) {
        errors.push(`第 ${index + 1} 项须提供每组完整预期显示 expected，实际 display 与预期不符请标为 failed。`);
      }
      lines.push("正式绑定入口　" + entry, ...(sameDisplayReason ? ["相同显示依据　" + sameDisplayReason] : []),
        ...samples.map(s => `输入 ${s.input}${s.expected ? " → 预期 " + s.expected : ""} → 实际显示 ${s.display}`));
    }
    if (!lines.length) return check;
    const appendix = "\n\n" + lines.join("\n\n");
    // A read-back row can also contain the Host's version note after this appendix.
    const detail = check.detail.includes(appendix) ? check.detail : check.detail + appendix;
    if (detail.length > 4000) errors.push(`第 ${index + 1} 项的核对说明和测试证据合计最多 4000 字符。`);
    return { ...check, detail };
  });
  if (errors.length) throw new HostError("bad_request", [...new Set(errors)].join("\n"));
  return rows;
}

// Never append synthetic rows: the order is the contract with the shared runner. Match each
// pending check to one existing row, then bind its provenance ourselves, ignoring caller-supplied ids.
export function carryPendingChecks(checks: TaskAcceptanceCheck[], children: TaskResult[], shared: boolean): void {
  if (!shared && checks.some(row => row.deferTo || row.videoStep)) throw new HostError("bad_request", "本卡没有共享验收候选，不能挂起到该阶段。");
  for (const source of children) {
    let previous = -1;
    for (const [index, origin] of (source.acceptanceChecks ?? []).entries()) {
      if (!origin.deferTo && !(shared && origin.testEvidence?.binding)) continue;
      const matches = checks.filter(row => row.criterion === origin.criterion);
      const match = matches[0];
      if (!shared || matches.length !== 1 || !match || match.status !== "unverified") {
        throw new HostError("conflict", "请在汇总中原样保留一条待正式验证项，不能提前标为通过：" + origin.criterion);
      }
      if (origin.videoStep) {
        if (match.videoStep && match.videoStep !== origin.videoStep) throw new HostError("conflict", "画面步骤已变化，请保留执行卡的操作与预期：" + origin.videoStep);
        match.videoStep = origin.videoStep;
      }
      const position = checks.indexOf(match);
      if (position <= previous) throw new HostError("conflict", "请保留执行卡待验证项的顺序，并为不同检查填写可区分的完成条件。");
      previous = position;
      const binding = origin.testEvidence?.binding;
      const other = match.testEvidence?.binding;
      if (binding && (match.nonBindingReason || other && other.entry !== binding.entry)) {
        throw new HostError("conflict", "待验证项的正式绑定入口不一致，请按不同入口拆分完成条件。");
      }
      if (binding && other && match.deferredFrom?.length && JSON.stringify(binding) !== JSON.stringify(other)) {
        throw new HostError("conflict", "同名完成条件的样本或同显规则不一致，请分别核对后重新汇总。");
      }
      match.deferTo = origin.deferTo ?? "shared";
      (match.deferredFrom ??= []).push({ resultId: source.id, index });
      if (origin.testEvidence?.binding || !match.testEvidence) match.testEvidence = origin.testEvidence;
    }
  }
  if (checks.some(row => row.videoStep && (!row.deferTo || row.status !== "unverified")))
    throw new HostError("bad_request", "画面步骤须标为 unverified 并随共享验收运行（deferTo=shared）。");
  // Keep the visible summary consistent with the frozen evidence on a read-back or identical retry.
  for (const [index, row] of checks.entries()) {
    if (!row.deferredFrom) continue;
    checks[index] = { ...parseAcceptanceChecks([row])[0]!, deferredFrom: row.deferredFrom };
  }
}

/** The lead's progress view and the actual review must describe the same unresolved checks. */
export function reviewCheckIssues(checks: TaskAcceptanceCheck[], scope: TaskTestScope | undefined, shared: boolean) {
  const errors: { criterion: string; message: string }[] = [];
  const failed = checks.find(row => row.status === "failed");
  if (failed) errors.push({ criterion: failed.criterion, message: `检查项「${failed.criterion}」未通过（failed），请先修复并复测。` });
  for (const row of checks) {
    if (row.deferTo && (!shared || row.status !== "unverified")) errors.push({ criterion: row.criterion, message: "待正式验证项缺少对应的共享验收阶段。" });
    const separateHumanCheck = row.status === "needs-human" && row.nonBindingReason && !row.testEvidence;
    if ((scope || row.testEvidence) && row.status !== "verified" && !row.deferTo && !separateHumanCheck) {
      const action = !shared ? "本卡没有共享验收阶段，请补充实测证据。环境受限时请报告阻塞和所需入口。"
        : row.status === "unverified" ? "请补充实测证据。确需共享运行时，在该项填写 deferTo=shared，写进说明不会生效。" : "请补充实测证据。";
      errors.push({ criterion: row.criterion, message: `测试项尚未通过（${row.criterion}）。${action}` });
    }
  }
  return errors;
}

export function reviewCheckErrors(checks: TaskAcceptanceCheck[], scope: TaskTestScope | undefined, shared: boolean): string[] {
  return [...new Set(reviewCheckIssues(checks, scope, shared).map(issue => issue.message))];
}

export function assertReviewChecks(checks: TaskAcceptanceCheck[], scope: TaskTestScope | undefined, shared: boolean): void {
  const errors = reviewCheckErrors(checks, scope, shared);
  if (errors.length) throw new HostError("conflict", errors.join("\n"));
}

/** The frozen row determines the entry and expected convergence policy, never the log alone. */
export function verifiedRunCheck(original: TaskAcceptanceCheck, observed: string): TaskAcceptanceCheck | undefined {
  const { deferTo: _pending, testEvidence: evidence, ...rest } = original;
  if (!evidence?.binding) return { ...rest, status: "verified", detail: observed, ...(evidence && { testEvidence: evidence }) };
  try {
    const record = JSON.parse(observed) as { entry?: string; samples?: unknown };
    if (record.entry !== evidence.binding.entry) return;
    const parsed = parseAcceptanceChecks([{ ...rest, status: "verified", detail: "共享验收实测", testEvidence: {
      ...evidence, binding: { ...evidence.binding, samples: record.samples },
    } }], "dynamic-ui")[0]!;
    const actual = parsed.testEvidence!.binding!.samples;
    if (evidence.binding.samples.some(planned => planned.expected && !actual.some(s => s.input === planned.input && s.expected === planned.expected))) return;
    return { ...parsed, ...(original.deferredFrom && { deferredFrom: original.deferredFrom }) };
  } catch { return; }
}
