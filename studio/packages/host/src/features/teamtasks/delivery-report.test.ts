import { afterEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { git } from "../repository/git.js";
import orders from "../../plugins/packages/orders.js";
import { buildDeliveryReport, selectChanges } from "./delivery-report.js";

vi.mock("../repository/git.js", () => ({ git: vi.fn() }));
afterEach(() => { vi.resetAllMocks(); });

const input = { report: { title: "交付 <标题>", number: "#1" }, summary: "核对 </script> 结果", verification: "仅本地",
  limit: 1000, bound: { automatic: true, branch: "review" } };
const template = orders.handlers["orders.delivery"](input).html!;
const commit = "a".repeat(40), base = "b".repeat(40);
const patch = "@@ -1 +1 @@\n-old\n+</script><div>hello</div>\n";

it("generates the plugin's public text only and never looks at a live checkout", async () => {
  const { body, identity } = await buildDeliveryReport(template, "r1");
  expect(body.type).toBe("text/html");
  expect(identity.size).toBe(body.size);
  const content = await body.text();
  expect(content).toContain("交付 &lt;标题&gt;");
  expect(content).toContain("核对 &lt;/script&gt; 结果");
  expect(content).not.toContain("仅本地");
  expect(content).not.toContain('id="amo-review-v1"');
  expect(orders.handlers["orders.delivery"]({ ...input, report: undefined }).html).toBeUndefined();
  expect(git).not.toHaveBeenCalled();
  expect((await buildDeliveryReport(template, "r1")).identity).toEqual(identity);
  expect((await buildDeliveryReport(template, "r2")).identity.name).not.toBe(identity.name);
});

it("binds snapshot JSON and download identity to the exact verified commit, preserving escaped code", async () => {
  vi.mocked(git).mockResolvedValueOnce(commit + " " + base).mockResolvedValueOnce("源 文件.txt\0").mockResolvedValueOnce("diff --git file file\n" + patch);
  const report = await buildDeliveryReport(template, "r1", { cwd: "fixture", commit, base });
  const html = await report.body.text();
  const data = html.split('id="amo-review-v1">')[1]!.split("</script>")[0]!;
  expect(JSON.parse(data)).toEqual([{ file: "源 文件.txt", change: "update", patch: patch.trimEnd(), plus: 1, minus: 1 }]);
  expect(html).toContain('data-digest="' + createHash("sha256").update(data).digest("hex") + '"');
  expect(report.identity.hash).toBe(createHash("sha256").update(html).digest("hex"));
  for (const [, args] of vi.mocked(git).mock.calls.slice(1)) expect(args.slice(-3)).toEqual([base, commit, "--"]);
});

it("omits ambiguous commits, sensitive paths, binary files, and oversized images", async () => {
  const names = [".env.local", "a/.npmrc", "a/id_ed25519", "x.key", "../a", "image", "secret.js", "file"];
  const changes = selectChanges(names, [...Array(5).fill(patch), "Binary files differ", "@@ -0,0 +1 @@\n+token = 'not-a-real-value'", patch]);
  expect(changes).toMatchObject({ omitted: 7, files: [{ file: "file" }] });
  vi.mocked(git).mockResolvedValueOnce(commit + " " + base + " " + base);
  const report = await buildDeliveryReport(template, "r1", { cwd: "fixture", commit },
    { runId: "r", format: "png", media: () => ({ size: 21 * 1024 * 1024, path: "unread" }) });
  const html = await report.body.text();
  expect(html).toContain("验收图片附件");
  expect(html).toContain("无法完整核对");
  expect(html).not.toContain('id="amo-review-v1"');
  expect(git).toHaveBeenCalledOnce();
});
