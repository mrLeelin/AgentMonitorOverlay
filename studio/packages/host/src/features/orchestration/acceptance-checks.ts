import { z } from "zod";
import type { TaskAcceptanceCheck, TaskTestScope } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";

const evidenceText = z.string().trim().min(1).max(1000);
const testEvidence = z.object({
  isolation: evidenceText.describe("Where test data was injected and how production assets, saves and live services stay untouched even on interruption."),
  diffReview: evidenceText.describe("Which changed and new files were checked for temporary overrides, test references and debug branches, and the outcome."),
  binding: z.object({
    entry: evidenceText.describe("The production UI binding entry point exercised, including the parent that may override a child."),
    samples: z.array(z.object({ input: evidenceText, display: evidenceText })).max(20).describe("Actual inputs and final displayed values. For verified dynamic bindings supply at least two distinct inputs with different displays. Use [] if not run."),
  }).optional(),
});

export const acceptanceChecksSchema = z.array(z.object({
  requiredId: z.string().trim().min(1).max(200).optional(),
  criterion: z.string().trim().min(1, "完成条件不能为空。").max(1000, "每条完成条件最多 1000 字符。"),
  status: z.enum(["verified", "failed", "unverified", "needs-human"]),
  detail: z.string().trim().min(1, "请写明验证证据、失败表现、未验证原因或需要人工执行的动作。").max(4000, "每条核对说明最多 4000 字符。"),
  testEvidence: testEvidence.optional().describe("On the relevant check include isolation and diffReview for test or preview data. Include binding for dynamic UI. Required for cards with testScope. Keep fixed design assets out of the samples."),
})).min(1, "请至少提供一条逐项验收检查（acceptanceChecks）。").max(100, "每份交付最多包含 100 条完成条件。");

export function parseAcceptanceChecks(input: unknown, scope?: TaskTestScope): TaskAcceptanceCheck[] {
  const parsed = acceptanceChecksSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new HostError("bad_request", `完成条件格式有误（${["acceptanceChecks", ...issue.path].join(".")}）：${issue.message}`);
  }
  if (scope && !parsed.data.some(row => scope === "dynamic-ui" ? row.testEvidence?.binding : row.testEvidence)) {
    throw new HostError("bad_request", `本卡要求 ${scope} 验证，请在对应的 acceptanceChecks 条目填写 testEvidence.isolation、diffReview${scope === "dynamic-ui" ? " 和 binding（正式入口 entry 与实测 samples）" : ""}。未实测时注明原因并标为 unverified。`);
  }
  // Preserve the original criteria and ordering used by shared acceptance. The existing detail field
  // carries the evidence through review, exports and older clients without adding synthetic checks.
  return parsed.data.map((check, index) => {
    const evidence = check.testEvidence;
    if (!evidence) return check;
    const lines = ["测试隔离　" + evidence.isolation, "差异检查　" + evidence.diffReview];
    if (evidence.binding) {
      const { entry, samples } = evidence.binding;
      if (check.status === "verified" && (new Set(samples.map(s => s.input)).size < 2 || new Set(samples.map(s => s.display)).size < 2)) {
        throw new HostError("bad_request", `第 ${index + 1} 项动态绑定须提供至少两组不同输入及随之变化的实际显示值。显示未变化请标为 failed，未测请标为 unverified。`);
      }
      lines.push("正式绑定入口　" + entry, ...samples.map(s => `输入 ${s.input} → 实际显示 ${s.display}`));
    }
    const appendix = "\n\n" + lines.join("\n\n");
    const detail = check.detail.endsWith(appendix) ? check.detail : check.detail + appendix;
    if (detail.length > 4000) throw new HostError("bad_request", `第 ${index + 1} 项的核对说明和测试证据合计最多 4000 字符。`);
    return { ...check, detail };
  });
}
