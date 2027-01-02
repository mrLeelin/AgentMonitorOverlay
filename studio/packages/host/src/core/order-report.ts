import { z } from "zod";
import type { OrderReportContent } from "@amo-studio/protocol";
import { HostError } from "./shared.js";

const line = (max: number) => z.string().trim().min(1).max(max);
const picture = z.number().int().min(0).max(31);
const coordinate = z.number().min(0).max(1);
export const publicReport = z.strictObject({
  summary: line(600).optional(), highlights: z.array(line(280)).max(12).optional(), scope: line(1000).optional(),
  checks: z.array(z.strictObject({ index: z.number().int().positive(), operation: line(600), expected: line(600), actual: line(1200) })).max(100).optional(),
  pictures: z.array(z.strictObject({ index: picture, title: line(120), group: line(40).optional() })).max(32).optional(),
  demo: z.array(z.strictObject({ from: picture, to: picture, action: line(120), x: coordinate, y: coordinate,
    width: coordinate.positive(), height: coordinate.positive() })).max(32).optional(),
}).describe("仅工单总主控撰写的公开 HTML 导览。checks.index 从 1 起。pictures.index 和 demo.from/to 按本轮独立截图从 0 起，点击矩形相对图片左上角，坐标和宽高按 0 到 1 填。仅填有证据的内容，不含内部信息。");

export function checkedReport(value: unknown, checkCount: number, pictureCount = 0): OrderReportContent | undefined {
  if (value === undefined) return;
  const parsed = publicReport.safeParse(value);
  if (!parsed.success) throw new HostError("bad_request", "公开报告格式不正确，请核对 publicReport。");
  const { checks = [], pictures = [], demo = [] } = parsed.data;
  if (checks.some(c => c.index > checkCount) || new Set(checks.map(c => c.index)).size !== checks.length ||
      pictures.some(p => p.index >= pictureCount) || new Set(pictures.map(p => p.index)).size !== pictures.length)
    throw new HostError("bad_request", "公开报告的验收项或图片编号重复或越界。");
  if (demo.some((s, i) => s.from >= pictureCount || s.to >= pictureCount || s.from === s.to || s.x + s.width > 1 || s.y + s.height > 1 ||
      i > 0 && demo[i - 1]!.to !== s.from))
    throw new HostError("bad_request", "互动样例仅可串联本轮实际截图，点击区域须在图内。");
  return parsed.data;
}
