import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const studioRoot = fileURLToPath(new URL("../", import.meta.url));
const repoRoot = path.resolve(studioRoot, "..");
const projects = ["studio", "notes", "reviewer", "relay", "platform"];
// Shared packages such as relay, protocol and ui fall through to full coverage.
const packageProjects = {
  app: ["studio"],
  notes: ["studio", "notes"],
  reviewer: ["studio", "reviewer"],
  host: ["studio", "reviewer"],
  platform: ["platform"],
  "relay-app": ["relay"],
  "relay-ui": ["relay"],
  "team-board-server": ["studio"],
};

const usage = `在 studio/ 下运行
  npm run e2e:related                              # 当前 Git 改动，输出复跑命令
  npm run e2e:related -- --list                     # 用现有 Playwright 配置列出用例
  npm run e2e:related -- packages/notes/src e2e/studio/chat.spec.ts
  npm run e2e:timings -- "path to/report.json" --top 20

显式路径可用 studio 相对路径、带 studio/ 的仓库相对路径或绝对路径。
选测命令给出覆盖范围。全量验收使用 npm run e2e。
如当前环境限制 Node 捕获 Git 输出，可在 PowerShell 执行
  cmd.exe /d /c 'git status --porcelain=v1 -z --untracked-files=all --renames | node scripts\\e2e-related.mjs --git-status-stdin'
生成报告时，在 PowerShell 设置 $env:PLAYWRIGHT_JSON_OUTPUT_FILE = 'e2e-report.json'，
再给计划中的复跑命令追加 --reporter=list,json。重测试按仓库约定使用 BelowNormal。
耗时按每个项目下用例的所有尝试累计，单位为毫秒。报告保留重试与跳过状态。`;

const slash = (file) => file.replaceAll("\\", "/");

export function statusPaths(output) {
  if (output && !output.endsWith("\0")) throw new Error("需要以 NUL 分隔的 Git porcelain v1 状态");
  const records = output.split("\0").slice(0, -1);
  const files = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    files.push(record.slice(3));
    // Porcelain v1 -z lists the destination before the source.
    if (/[RC]/.test(record.slice(0, 2))) {
      const source = records[++i];
      if (!source) throw new Error("Git 状态缺少重命名或复制的源路径");
      files.push(source);
    }
  }
  return files;
}

function currentStatus() {
  const result = spawnSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--renames"], {
    cwd: repoRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw new Error(`无法启动 Git（${result.error.message}）。也可通过 --git-status-stdin 输入原始 Git 状态。`);
  if (result.status !== 0) throw new Error(result.stderr.trim() || "读取 Git 状态失败");
  return result.stdout;
}

function repoPath(input) {
  const file = slash(input);
  const root = /^(?:\.\/)*studio(?:\/|$)/.test(file) ? repoRoot : studioRoot;
  return slash(path.relative(repoRoot, path.resolve(root, file)));
}

export function planFor(inputs) {
  const selected = new Map();
  const reasons = [];
  let full = false;
  for (const file of [...new Set(inputs.map(repoPath))].sort()) {
    const [, project, spec] = /^studio\/e2e\/([^/]+)(?:\/(.*))?$/.exec(file) ?? [];
    if (projects.includes(project)) {
      if (spec && /\.(spec|test)\.[cm]?[jt]sx?$/.test(spec) &&
          statSync(path.resolve(repoRoot, file), { throwIfNoEntry: false })?.isFile()) {
        if (!selected.has(project)) selected.set(project, new Set());
        selected.get(project)?.add(file.slice("studio/".length));
        reasons.push(`${file} → ${project} 的 spec`);
      } else {
        selected.set(project, null);
        reasons.push(`${file} → ${project} 全项目（目录、辅助文件或已移除的 spec）`);
      }
      continue;
    }
    const [, pkg] = /^studio\/packages\/([^/]+)/.exec(file) ?? [];
    if (Object.hasOwn(packageProjects, pkg)) {
      const related = packageProjects[pkg];
      for (const name of related) selected.set(name, null);
      reasons.push(`${file} → ${related.join("、")} 全项目`);
    } else {
      full = true;
      reasons.push(`${file} → 全量（共享或未归类路径）`);
    }
  }
  return {
    full,
    reasons,
    targets: projects.filter((name) => full || selected.has(name)).map((name) => ({
      name, specs: full || selected.get(name) === null ? [] : [...selected.get(name)].sort(),
    })),
  };
}

function fileFilter(spec) {
  // Playwright treats positional file filters as regexes against absolute paths.
  return "[/\\\\]" + spec.split("/").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[/\\\\]") + "$";
}

export function planArgs(plan) {
  if (plan.full) return [[]];
  return plan.targets.map(({ name, specs }) => [...specs.map(fileFilter), `--project=${name}`]);
}

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

export function timingRows(report) {
  if (!Array.isArray(report?.suites)) throw new Error("需要标准 Playwright JSON 报告");
  const rows = [];
  function visit(suite, titles) {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests) {
        const duration = test.results.reduce((sum, attempt) => sum + Math.max(0, attempt.duration), 0);
        rows.push({
          project: test.projectName,
          file: `${slash(spec.file)}:${spec.line}:${spec.column}`,
          title: [...titles, spec.title].join(" › "),
          duration,
          status: test.status,
          attempts: test.results.map((attempt) => attempt.status),
        });
      }
    }
    for (const child of suite.suites ?? []) visit(child, [...titles, child.title]);
  }
  for (const suite of report.suites) visit(suite, []);
  return rows.sort((a, b) => b.duration - a.duration || compare(a.project, b.project) ||
    compare(a.file, b.file) || compare(a.title, b.title));
}

function main(args) {
  const timings = args[0] === "timings";
  const { values, positionals } = parseArgs({
    args: timings ? args.slice(1) : args,
    options: timings ? { help: { type: "boolean" }, top: { type: "string" } } :
      { help: { type: "boolean" }, list: { type: "boolean" }, "git-status-stdin": { type: "boolean" } },
    allowPositionals: true,
  });
  if (values.help) return console.log(usage);
  if (timings) {
    const top = Number(values.top ?? 20);
    if (positionals.length !== 1 || !Number.isSafeInteger(top) || top < 1) {
      throw new Error("请给出一个 JSON 报告文件，--top 必须是正整数");
    }
    const report = JSON.parse(readFileSync(positionals[0], "utf8").replace(/^\uFEFF/, ""));
    const rows = timingRows(report);
    const count = (status) => rows.filter((row) => row.status === status).length;
    console.log(`共 ${rows.length} 项，符合预期 ${count("expected")}，失败 ${count("unexpected")}，不稳定 ${count("flaky")}，跳过 ${count("skipped")}，报告错误 ${report.errors?.length ?? 0}`);
    for (const row of rows.slice(0, top)) {
      console.log(`${row.duration} ms  ${row.status}${row.attempts.length ? ` (${row.attempts.join(" → ")})` : ""}  [${row.project}] ${row.file} ${row.title}`);
    }
    return;
  }
  if (values["git-status-stdin"] && positionals.length) {
    throw new Error("--git-status-stdin 不能与显式路径一起使用");
  }
  const inputs = positionals.length ? positionals :
    statusPaths(values["git-status-stdin"] ? readFileSync(0, "utf8") : currentStatus()).map((file) => path.resolve(repoRoot, file));
  const plan = planFor(inputs);
  if (!plan.targets.length) return console.log("当前没有 Git 改动，选测计划为空。");
  console.log(plan.reasons.join("\n"));
  for (const filters of planArgs(plan)) {
    const quoted = filters.map((arg) => arg.startsWith("[") ? `'${arg.replaceAll("'", "''")}'` : arg);
    console.log(`npm run e2e -- --workers=1 ${quoted.join(" ")}`.trimEnd());
    if (!values.list) continue;
    const cli = fileURLToPath(import.meta.resolve("@playwright/test/cli"));
    const result = spawnSync(process.execPath, [cli, "test", "-c", "e2e/playwright.config.ts", "--list", ...filters], {
      cwd: studioRoot, stdio: "inherit",
    });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exitCode = result.status ?? 1;
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
