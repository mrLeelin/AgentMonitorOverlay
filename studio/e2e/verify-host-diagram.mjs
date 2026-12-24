// Standalone check for the offline dependency viewer. No Electron, Host or existing user profile.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import { studio } from "../scripts/amo-tools.mjs";
import { installedFeatures } from "../packages/host/dist/features/index.js";

const screenshots = join(studio, "screenshots/studio");
const report = join(studio, "test-results");
for (const path of [screenshots, report]) mkdirSync(path, { recursive: true });
const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] });
const checks = [];
const errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 }, offline: true });
  page.on("pageerror", error => errors.push(error.message));
  const url = new URL("../docs/host-dependencies.html", import.meta.url).href;
  const capture = name => page.screenshot({ path: join(screenshots, "host-distribution-" + name + ".png"), fullPage: true });
  const expected = (unity, teamPlatform) => {
    const entries = installedFeatures({ modules: { unity, teamPlatform } }).length;
    const spec = [unity && "unity", teamPlatform && "teamPlatform"].filter(Boolean).join(",") || "none";
    return {
      flags: [["团队平台", String(teamPlatform)], ["Unity 验收", String(unity)]],
      count: entries + "个功能入口",
      detail: "39 个常驻入口，另启用 " + (entries - 39) + " 个。先读发行清单，再按启动选项加载。",
      loader: "builtin-loader.ts →",
      rows: [
        ["Unity 验收" + (unity ? "已选" : "未选"), (unity ? "注册 " : "可裁剪 ") + "unity", "modules/unity.ts →"],
        ["团队平台" + (teamPlatform ? "已选" : "未选"), (teamPlatform ? "注册 " : "可裁剪 ") + "teamtasks、gorilla", "modules/teamPlatform.ts →"],
      ],
      footer: "--host-modules=" + spec + "　" + (unity && teamPlatform ? "工单通过 OrderVerification 接入共享验收。" : "工单与共享验收不连接。") + " 所有组合都保留普通任务、数据库迁移和旧记录保护。",
    };
  };
  async function check(unity, teamPlatform, action) {
    const preview = page.locator("#assembly-preview");
    await preview.waitFor({ state: "visible", timeout: 4000 });
    const actual = await preview.evaluate(element => ({
      flags: Array.from(document.querySelectorAll("[data-module]"), button => [button.textContent, button.getAttribute("aria-pressed")]),
      count: element.querySelector("h3").textContent,
      detail: element.querySelector("p").textContent,
      loader: element.querySelector("button").textContent,
      rows: Array.from(element.querySelectorAll("[data-entry]"), row => [...row.children].map(el => el.textContent)),
      footer: document.querySelector("#assembly-foot").textContent,
    }));
    assert.deepEqual(actual, expected(unity, teamPlatform));
    checks.push({ unity, teamPlatform, action, expected: expected(unity, teamPlatform), actual });
  }
  const toggle = id => page.locator('[data-module="' + id + '"]').click();
  await page.goto(url);
  await check(true, true, "默认");
  await capture("overview");
  await toggle("teamPlatform");
  await check(true, false, "只选 Unity");
  await toggle("unity");
  await check(false, false, "关闭两项");
  await toggle("teamPlatform");
  await check(false, true, "只选团队平台");
  for (const id of ["teamPlatform", "unity"]) {
    await page.locator('[data-entry="' + id + '"] button').click();
    await page.locator("#graph").waitFor({ state: "visible" });
    assert.equal(await page.locator("#center code").textContent(), "modules/" + id + ".ts");
    const target = id === "unity" ? "unity" : "teamtasks";
    await page.locator('[data-edge="imports|@modules/' + id + '|' + target + '"]').first().click();
    assert.ok((await page.locator("#proof").textContent()).includes("modules/" + id + ".ts"));
    await page.locator("#close").click();
    await page.locator('nav a[href="#overview"]').click();
    await check(false, true, "查看并关闭 " + id + " 的依据，再返回预览");
  }
  for (const width of [320, 390, 720, 960, 1280, 1536]) {
    await page.setViewportSize({ width, height: 960 });
    await check(false, true, "宽度 " + width);
    assert.deepEqual(await page.evaluate(() => [document.documentElement, ...document.querySelectorAll(".assembly, .assembly-grid > div, .assembly-foot")].filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.className || e.tagName)), []);
    if (width === 390) await capture("narrow");
  }
  await page.reload();
  await check(true, true, "重新加载");
  const snapshot = JSON.parse(await page.locator("#snapshot").textContent());
  await page.locator('nav a[href="#dag"]').click();
  await page.locator("#full-dag").waitFor({ state: "visible", timeout: 5000 });
  assert.equal(await page.locator("#full-dag [data-id]").count(), snapshot.names.length);
  await page.locator("#all-edges").click();
  assert.equal(await page.locator("#full-dag .edge").count(), 104);
  await capture("services");
  await page.locator('nav a[href="#matrix-view"]').click();
  for (const combined of [true, false, true]) {
    const id = combined ? "#matrix-combined" : "#matrix-services";
    await page.locator(id).click();
    const expected = [];
    for (const from of snapshot.names) for (const to of snapshot.names) {
      const edge = snapshot.edges[from]?.[to];
      const imports = snapshot.importsBy[from]?.[to];
      if (edge) expected.push(["features|" + from + "|" + to, edge.some(x => x.includes(" import ")) ? "ref" : "granted"]);
      else if (combined && imports) expected.push(["imports|" + from + "|" + to, imports.every(row => row[0] === "T") ? "typed" : "helper"]);
    }
    const actual = await page.locator("#matrix td button").evaluateAll(buttons => buttons.map(b => [b.dataset.edge, b.className]));
    assert.deepEqual(actual, expected);
    assert.equal(actual.length, combined ? 145 : 104);
    assert.equal(await page.locator(id).getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator("#extra-key").isVisible(), combined);
    assert.equal(await page.locator("#matrix-totals").textContent(), combined ? "48 个功能目录 · 145 条合并依赖 · 无环" : "48 个功能目录 · 104 条服务依赖 · 服务无环");
    checks.push({ action: combined ? "服务与目录" : "仅服务", expected, actual });
    if (combined) {
      for (const [from, to] of [["sessions", "botdata"], ["teamtasks", "verification"]]) {
        await page.locator('#matrix [data-edge="imports|' + from + '|' + to + '"]').click();
        const lines = snapshot.importsBy[from][to].map(([kind, file, number, target]) =>
          [{ T: "纯类型", V: "值", D: "动态" }[kind], snapshot.fileKeys[file] + ":" + number, snapshot.fileKeys[target]]);
        const rows = await page.locator("#proof tbody tr").evaluateAll(items => items.map(row => [...row.cells].map(cell => cell.textContent)));
        assert.deepEqual(rows, lines);
        checks.push({ action: from + " → " + to, expected: lines, actual: rows });
        await page.locator("#close").click();
      }
    }
  }
  assert.equal(await page.locator('#matrix [data-edge="imports|teamtasks|unity"]').count(), 0);
  assert.equal(await page.locator('#matrix [data-edge="imports|unity|teamtasks"]').count(), 0);
  await capture("matrix");
  await page.locator('nav a[href="#boundaries"]').click();
  await page.locator("#cross details").first().waitFor({ state: "visible" });
  assert.match(await page.locator("#folder-summary").textContent(), /形成循环的目录组有 0 个/);
  assert.equal(await page.locator("#folder-pairs").isVisible(), false);
  assert.equal(await page.locator("#cross details").evaluateAll(items => items.filter(e => !e.querySelector("summary").textContent.startsWith("另查")).reduce((sum, e) => sum + e.querySelectorAll("tbody tr").length, 0)), Number(await page.locator("#cross-count").textContent()));
  await capture("boundaries");
  await page.goto(new URL("../docs/host-modules.svg", import.meta.url).href);
  await page.setViewportSize({ width: 1200, height: 1128 });
  await page.screenshot({ path: join(screenshots, "host-distribution-modules.png") });
  assert.deepEqual(errors, []);
  writeFileSync(join(report, "host-distribution-ui.json"), JSON.stringify(checks, null, 2));
  console.log(checks.length + " 组预期与实测一致，模块详情、循环依赖和跨层引用检查通过。");
} finally {
  await browser.close();
}
