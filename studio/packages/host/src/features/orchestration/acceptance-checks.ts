import { z } from "zod";
import type { TaskAcceptanceCheck } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";

export const acceptanceChecksSchema = z.array(z.object({
  criterion: z.string().trim().min(1, "完成条件不能为空。").max(1000, "每条完成条件最多 1000 字符。"),
  status: z.enum(["verified", "failed", "unverified", "needs-human"]),
  detail: z.string().trim().min(1, "请写明验证证据、失败表现、未验证原因或需要人工执行的动作。").max(4000, "每条核对说明最多 4000 字符。"),
})).max(100, "每份交付最多包含 100 条完成条件。").optional();

export function parseAcceptanceChecks(input: unknown): TaskAcceptanceCheck[] | undefined {
  const parsed = acceptanceChecksSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new HostError("bad_request", `完成条件格式有误（${["acceptanceChecks", ...issue.path].join(".")}）：${issue.message}`);
  }
  return parsed.data?.length ? parsed.data : undefined;
}
