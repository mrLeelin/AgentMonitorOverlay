import { afterEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { git } from "../repository/git.js";
import orders from "../../plugins/packages/orders.js";
import { checkedReport } from "../../core/order-report.js";
import { buildDeliveryReport, selectChanges } from "./delivery-report.js";

vi.mock("../repository/git.js", () => ({ git: vi.fn() }));
afterEach(() => { vi.resetAllMocks(); });

const input = { report: { title: "交付 <标题>", number: "#1" }, summary: "核对 </script> 结果", verification: "仅本地",
  limit: 1000, bound: { automatic: true, branch: "review" } };
const template = orders.handlers["orders.delivery"](input).html!;
const commit = "a".repeat(40), base = "b".repeat(40);
const patch = "@@ -1 +1 @@\n-old\n+</script><div>hello</div>\n";

it("requires original check numbers, real screenshots and a continuous in-frame demo", () => {
  const check = { index: 1, operation: "打开", expected: "显示标题", actual: "标题完整" };
  const picture = { index: 0, title: "初始" };
  const tap = { from: 0, to: 1, action: "选择", x: 0, y: 0.7, width: 1, height: 0.3 };
  const good = { checks: [check], pictures: [picture], demo: [tap, { ...tap, from: 1, to: 0 }] };
  expect(checkedReport(good, 1, 2)).toEqual(good);
  expect(checkedReport(undefined, 1)).toBeUndefined();
  expect(() => checkedReport(good, 1)).toThrow("编号");
  for (const bad of [{ checks: [check, check] }, { checks: [{ ...check, index: 2 }] }, { checks: [{ ...check, index: 0 }] },
    { pictures: [picture, picture] }, { pictures: [{ ...picture, index: 2 }] }, { demo: [tap, tap] },
    ...[{ from: 1 }, { to: 2 }, { width: 0 }, { x: 0.1 }, { y: -1 }, { html: "<script>" }].map(change => ({ demo: [{ ...tap, ...change }] })),
    { checks: [{ ...check, status: "verified" }] }, { code: "external" }]) expect(() => checkedReport(bad, 1, 2)).toThrow();
});

it("keeps public copy separate from private evidence, escapes metadata and preserves check status", () => {
  const title = "关闭 </script><div> & 确认", action = "按下 </script><script>bad()";
  const content = checkedReport({ summary: "公开结果 token=hidden-sample\nC:\\Users\\Example User\\hidden-sample\\report.log", scope: "仅限预览", highlights: ["访问 https://example.invalid/home/login/tmp/Users/page 后仍失败"],
    checks: [{ index: 1, operation: "轻触", expected: "窗口关闭", actual: "待确认 session_id=hidden-sample" }],
    pictures: [{ index: 0, title, group: "预览 Cookie: hidden-sample" }], demo: [{ from: 0, to: 1, action, x: 0, y: 0, width: 1, height: 1 }] }, 1, 2);
  const order = { ...input, publicReport: content, acceptanceChecks: [{ criterion: "关闭窗口", status: "needs-human" as const, detail: "内部记录" }] };
  const { html, text } = orders.handlers["orders.delivery"](order);
  expect(text).not.toContain("公开结果");
  expect(html).toContain("公开结果");
  expect(html).toContain("访问 https://example.invalid/home/login/tmp/Users/page 后仍失败");
  expect(html).toContain("【需人工验证】关闭窗口");
  expect(html).not.toMatch(/hidden-sample|内部记录|<script>bad|<div> & 确认/);
  expect(JSON.parse(html!.split('id="guide-data">')[1]!.split("</script>")[0]!)).toMatchObject({ pictures: [{ title }], demo: [{ action }] });
  expect(orders.handlers["orders.delivery"]({ ...order, incompleteReport: true }).html).not.toContain("公开结果");
  for (const report of [input.report, undefined]) {
    const manual = orders.handlers["orders.delivery"]({ ...order, report, bound: undefined,
      integrated: { evidence: { environment: "测试", tested: "内部集成", untested: "", artifacts: "" } },
      acceptanceChecks: [...order.acceptanceChecks, { status: "verified", criterion: "重开", detail: "内部补充" }] });
    expect(manual.text + (manual.html ?? "")).not.toMatch(/仅本地|内部记录|内部集成|内部补充|hidden-sample/);
  }
});

it("shows every step in audited order with safe labels and switches the whole group to named attachments above the report budget", async () => {
  const paths = ["viewfinder-512.png", "mascot-blue/01-idle.png"].map(name => fileURLToPath(new URL("../../../../../design/icon/" + name, import.meta.url)));
  const bytes = paths.map(path => readFileSync(path));
  const entries = ["首次 <打开> & $&", "刷新后 </h2><script>"].map((label, i) => ({ label, sha256: createHash("sha256").update(bytes[i]!).digest("hex") }));
  const screenshots = { entries, started: 0, beforeSend: vi.fn(), media: async (i: number) => ({ path: paths[i]!, size: bytes[i]!.length }) };
  const image = { runId: "run", format: "png" as const, media: vi.fn(), screenshots };
  const first = await buildDeliveryReport(template, "result", undefined, image);
  expect(first.identity.embedded).toEqual({ runId: "run", format: "png", count: 2 });
  const html = await first.body.text();
  expect(html).toContain("步骤 1 · 首次 &lt;打开&gt; &amp; $&amp;");
  expect(html).toContain("步骤 2 · 刷新后 &lt;/h2&gt;&lt;script&gt;");
  expect(Array.from(html.matchAll(/src="data:image\/png;base64,([^"]+)"/g), m => m[1])).toEqual(bytes.map(data => data.toString("base64")));
  expect((await buildDeliveryReport(template, "result", undefined, image)).identity).toEqual(first.identity);
  const oversized = { ...image, screenshots: { ...screenshots, media: async () => ({ size: 8 * 1024 * 1024, path: "unread" }) } };
  const separate = await buildDeliveryReport(template, "result", undefined, oversized);
  expect(separate.identity.embedded).toBeUndefined();
  const list = await separate.body.text();
  expect(list).not.toContain('src="data:image/png');
  expect(list).toContain("首次 &lt;打开&gt; &amp; $&amp; · AMO-Unity-run.png");
  expect(list).toContain("刷新后 &lt;/h2&gt;&lt;script&gt; · AMO-Unity-run-0001.png");
  entries[0]!.label = "首次 C:\\Reports\\private\\run.png";
  entries[1]!.label = "测试 token=not-for-sharing";
  const safe = await (await buildDeliveryReport(template, "result", undefined, image)).body.text();
  expect(safe).not.toMatch(/not-for-sharing|private/);
  expect(safe).toContain("首次 （本地路径）");
  expect(safe).toContain("步骤 2 · （敏感行已隐藏）");
  entries[0]!.label = "首次 C:\\Users\\Example User\\private-value\\report.log";
  entries[1]!.label = "访问 https://example.invalid/home/login/tmp/Users/page 后仍失败";
  const escaped = await (await buildDeliveryReport(template, "result", undefined, image)).body.text();
  expect(escaped).not.toContain("private-value");
  expect(escaped).toContain("访问 https://example.invalid/home/login/tmp/Users/page 后仍失败");
  entries[0]!.label = "首次 session_id=private-value";
  entries[1]!.label = '刷新 "Session-ID": "private-value"';
  for (const pictures of [image, oversized]) {
    const report = await (await buildDeliveryReport(template, "result", undefined, pictures)).body.text();
    expect(report).not.toMatch(/session[_-]?id|private-value/i);
    expect(report.match(/（敏感行已隐藏）/g)).toHaveLength(2);
  }
  entries[1]!.sha256 = entries[0]!.sha256;
  await expect(buildDeliveryReport(template, "result", undefined, image)).rejects.toThrow("内容");
  expect(image.media).not.toHaveBeenCalled();
});

it.each(["png", "gif"] as const)("records only a fully embedded %s and falls back at the exact byte limit", async format => {
  const path = fileURLToPath(new URL("../../../../../design/" + (format === "gif" ? "claude-runner-preview/preview.gif" : "icon/viewfinder-512.png"), import.meta.url));
  const bytes = readFileSync(path);
  const image = { runId: "run", format, media: () => ({ path, size: bytes.length }) };
  await expect(buildDeliveryReport(template, "result", undefined, { ...image, sha256: "0".repeat(64) })).rejects.toThrow("内容已变化");
  const result = await buildDeliveryReport(template, "result", undefined, image);
  expect(result.identity.embedded).toEqual({ runId: "run", format, count: 1 });
  expect(await result.body.text()).toContain('src="data:image/' + format + ';base64,' + bytes.toString("base64") + '"');
  const filled = template + " ".repeat(20 * 1024 * 1024 - result.body.size);
  expect((await buildDeliveryReport(filled, "result", undefined, image)).identity.embedded).toEqual(result.identity.embedded);
  const external = await buildDeliveryReport(filled + "x", "result", undefined, image);
  expect(external.identity.embedded).toBeUndefined();
  expect(await external.body.text()).toContain("AMO-Unity-run." + format);
  for (const invalid of ["", template + "<!--amo-evidence-->"]) await expect(buildDeliveryReport(invalid, "r", undefined, image)).rejects.toThrow("模板");
});

it("omits internal runtime markers in public copies and retains the static review scope and original criteria", () => {
  const acceptanceChecks = ["[共享实测] 打开面板", "[静态复核] 验证入口", "展示 [共享实测] 标签"].map(criterion => ({
    criterion, status: "verified" as const, detail: "已核对",
  }));
  const { text, html } = orders.handlers["orders.delivery"]({ ...input, acceptanceChecks });
  for (const output of [text, html]) {
    expect(output).toContain("【已验证】打开面板");
    expect(output).toContain("【已验证】[静态复核] 验证入口");
    expect(output).toContain("【已验证】展示 [共享实测] 标签");
  }
  expect(acceptanceChecks[0]!.criterion).toBe("[共享实测] 打开面板");
});

it.each(["bound", "manual", "incomplete"])("redacts public text and HTML consistently for %s orders", mode => {
  const { text, html } = orders.handlers["orders.delivery"]({ ...input, bound: mode === "bound" ? input.bound : undefined,
    incompleteReport: mode === "incomplete", report: { title: "面板 Cookie: id=fixture-only", number: "#2" },
    summary: "调整登录面板，修改密码按钮可点击\nSet-Cookie: id=fixture-only; another=private-value\nAuthorization: Basic fixture-only\npassword:\r\n  private-value\nAuthorization: Bearer\nprivate-value",
    verification: "C:\\Users\\private-value\\report.md\nPassword=private-value\nsession_id=private-value",
    acceptanceChecks: [{ status: "verified", criterion: "检查 UI\nCookie: another=private-value\nsession_id=private-value", detail: "Bearer private-value" }] });
  for (const copy of [text, html]) {
    expect(copy).toContain("调整登录面板，修改密码按钮可点击");
    expect(copy).toContain("【已验证】检查 UI");
    expect(copy).not.toMatch(/fixture-only|private-value/);
  }
});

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
  expect(selectChanges(["headers"], ["@@ -0,0 +1 @@\n+Cookie: id=fixture-only"])).toEqual({ omitted: 1, files: [] });
  expect(selectChanges(["config.ts"], ['@@ -0,0 +1 @@\n+const password = "abc123"'])).toEqual({ omitted: 1, files: [] });
  vi.mocked(git).mockResolvedValueOnce(commit + " " + base + " " + base);
  const report = await buildDeliveryReport(template, "r1", { cwd: "fixture", commit },
    { runId: "r", format: "png", media: () => ({ size: 21 * 1024 * 1024, path: "unread" }) });
  const html = await report.body.text();
  expect(html).toContain("验收图片附件");
  expect(html).toContain("无法完整核对");
  expect(html).not.toContain('id="amo-review-v1"');
  expect(git).toHaveBeenCalledOnce();
});
