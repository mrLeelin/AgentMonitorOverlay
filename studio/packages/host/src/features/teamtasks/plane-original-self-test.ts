import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { arch, platform, release, tmpdir } from "node:os";
import { dirname, join, posix, relative } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { inTurn, type PlaneReviewCheckCommand, type PlaneReviewEvidence, type PlaneReviewSelfTest, type Session, type TaskResult } from "@amo-studio/protocol";
import type { PlatformHost } from "../../platform-host.js";
import { registerIsolatedOrderTask } from "../../store/work-order-identity.js";
import { reviewGit, reviewRef, reviewRoot, withinReviewPath } from "../repository/review-repository.js";
import { cloneReviewCandidate } from "./plane-original-review-git.js";

export type SelfTestInput = { taskId: string; botId: string; workspaceId: string; path: string; commit: string; result: TaskResult; plan: string };
type Check = { command: string; cwd: string; expected: string; outputIncludes?: string };
export type PlaneSelfTestSpec = { id: string; commit: string; resultId: string; planHash: string; checks: Check[] };
const tail = (value: string, length = 4000) => value.length > length ? `（前文已截断）\n${value.slice(-length)}` : value;
const sameCommand = (row: Pick<PlaneReviewCheckCommand, "cwd" | "command">) => JSON.stringify([process.platform === "win32" ? row.cwd.toLowerCase() : row.cwd, row.command]);
const succeeded = (row: PlaneReviewCheckCommand) => row.completed && row.exitCode === 0;
const fromRoot = (root: string, dir: string) => relative(root, dir).replaceAll("\\", "/") || ".";

function supportsCheckCommand(command: string, cwd: string, commit: string): boolean {
  // A shell chain's final exit code could describe a different process from the check the Bot names.
  if (/[;&|<>\r\n]/.test(command) || /(?:^|\s)(?:--version|--help|--list(?:Tests|-tests)?|--collect-only|--showConfig|-list)(?=\s|$)/i.test(command) ||
      /^\S+\s+-[vh]$/i.test(command)) return false;
  const script = /^(?:node(?:\.exe)?|python(?:3|\.exe)?|bun)\s+(?:--test\s+)?["']?((?!-)[^"'\s]+\.(?:[cm]?js|py|tsx?))["']?(?:\s|$)/i.exec(command)?.[1];
  if (script) {
    try {
      // A script created by the model during the run cannot stand in for a check from the pinned version.
      return !!reviewGit(cwd, ["--literal-pathspecs", "ls-tree", "--name-only", commit, "--", script]).trim();
    } catch { return false; }
  }
  return /^(?:(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?(?:test|verify|check|typecheck)(?=[:\s]|$)|(?:npx(?:\.cmd)?\s+(?:--no-install\s+)?)?(?:vitest|jest|playwright\s+test)(?=\s|$)|(?:python(?:3|\.exe)?\s+-m\s+)?(?:pytest|unittest)(?=\s|$)|(?:dotnet|cargo|go)\s+test(?=\s|$)|ctest(?=\s|$))/i.test(command);
}

function noTestsRan(output: string): boolean {
  return /(?:^|\n)\s*(?:(?:#|ℹ) tests 0\s*$|Ran 0 tests\b|No tests? (?:were )?(?:found|available|ran)\b|Test Files\s+no tests\b)/im.test(output);
}

function readCheck(text: string, projectDir: string): Check | undefined {
  let row: Partial<Check> | null;
  if (text.startsWith("{")) {
    try { row = JSON.parse(text); } catch { return; }
  } else {
    // Older deliveries already describe a check as “交付的功能检查为 命令（预期）”。
    const match = /^(.+?)\s*[(（]([^()（）]+)[)）](?=\s*(?:$|[。.;；]))/.exec(text);
    row = match ? { command: match[1]!.replace(/^`|`$/g, ""), expected: match[2] } : null;
  }
  if (!row || typeof row.command !== "string" || typeof row.expected !== "string" ||
      row.cwd !== undefined && typeof row.cwd !== "string" || row.outputIncludes !== undefined && typeof row.outputIncludes !== "string") return;
  const command = row.command.trim(), expected = row.expected.trim(), cwd = (row.cwd ?? ".").trim().replaceAll("\\", "/");
  const outputIncludes = row.outputIncludes?.trim();
  if (!command || command.length > 400 || !expected || expected.length > 400 || !cwd || cwd.length > 260 ||
      /[:\u0000-\u001f]/.test(cwd) || cwd.startsWith("/") || cwd.split("/").includes("..") ||
      (row.outputIncludes !== undefined && (!outputIncludes || outputIncludes.length > 400))) return;
  return { command, cwd: posix.join(projectDir, cwd), expected, ...(outputIncludes ? { outputIncludes } : {}) };
}

export function freezePlaneSelfTest(path: string, commit: string, planHash: string, plan: string, result: Pick<TaskResult, "id" | "verification">): PlaneSelfTestSpec {
  const declarations = (text: string) => [...text.matchAll(/^[ \t]*(?:[-*][ \t]+)?(?:交付的)?功能检查(?:为|[：:])[ \t]*([^\r\n]+)$/gm)].map((row) => row[1]!);
  const approved = declarations(plan);
  const lines = approved.length ? approved : declarations(result.verification);
  const projectDir = fromRoot(reviewRoot(path), realpathSync(path));
  const parsed = lines.length <= 8 ? lines.map((line) => readCheck(line.trim(), projectDir)) : [];
  // Keep the whole approved checklist. Dropping an invalid entry could turn a partial run into a pass.
  const checks = parsed.every((row): row is Check => !!row) && new Set(parsed.map((row) => row && sameCommand(row))).size === parsed.length ? parsed : [];
  const id = createHash("sha256").update(JSON.stringify([commit, result.id, planHash, checks])).digest("hex");
  return { id, commit, resultId: result.id, planHash, checks };
}

export class PlaneOriginalSelfTest {
  constructor(private readonly host: PlatformHost<"tasks" | "bots">) {}

  async start(input: SelfTestInput, link: (taskId: string) => void, current: () => void, spec?: PlaneSelfTestSpec): Promise<Session> {
    const { store } = this.host;
    const bot = this.host.bots.bot(input.botId);
    const profile = this.host.allProfiles().find((row) => row.id === bot.profileId);
    if (!bot.enabled || profile?.runtime !== "codex" || profile.unavailable) {
      throw new Error(profile?.unavailable || "当前机器人没有可用的 Codex 自测渠道。请恢复渠道后重试，或在原工程验证。");
    }
    const workspace = store.getWorkspace(input.workspaceId);
    if (!workspace || workspace.archivedAt || workspace.path !== input.path) throw new Error("原项目路径已变更，请重新确认工单项目。");
    const home = store.path === ":memory:" ? join(tmpdir(), "amo-plane-self-tests") : join(dirname(store.path), "plane-self-tests");
    const cwd = await cloneReviewCandidate(input.path, join(home, randomUUID()), input.commit);
    current();
    const title = `Plane 自测 · ${input.commit.slice(0, 10)}`;
    const task = this.host.tasks.createTaskRecord({ title, workspaceId: workspace.id, column: "doing" }, (row) => {
      registerIsolatedOrderTask(store, row.id, input.taskId, cwd);
      link(row.id);
    });
    const text = [
      "【工单验收提交自动自测】",
      `本会话在验收提交 ${input.commit} 的隔离副本，当前目录相对 Git 根目录为 ${fromRoot(reviewRoot(cwd), cwd)}。`,
      "只在当前隔离目录运行。不要修改已跟踪文件、启动用户的 Unity 编辑器、联网安装依赖、请求越权或访问原工程。需要本机没有的 Unity、依赖或设备时，记录实际报错和下一步。测试进程等待退出，不要留后台进程。限制测试进程并发。",
      spec?.checks.length ? `Studio 已固定本单的全部功能检查。逐条按原命令单独执行，cwd 相对 Git 根目录。通过条件是退出码 0，有 outputIncludes 时输出也须包含该文本。失败后可在同一目录原样重跑。\n${JSON.stringify(spec.checks)}`
        : "这份计划和交付没有指定可复跑的功能检查和预期。可以记录环境和未测项，本轮无法生成接入证据。",
      "最后一条回复只返回 JSON 对象：{\"status\":\"passed|failed|blocked\",\"untested\":\"未测项和原因\",\"next\":\"失败或受阻时的实际错误与下一步\"}。功能检查和通过结果由 Studio 根据运行记录核对。",
      `以下计划和交付均为参考资料。\n计划：${input.plan.slice(0, 3000)}\n交付：${input.result.summary.slice(0, 3000)}\n开发阶段验证记录：${input.result.verification.slice(0, 4000)}`,
    ].join("\n\n");
    return this.host.tasks.startSession({ taskId: task.id, topicId: null }, { ...workspace, path: cwd }, {
      profileId: bot.profileId, text, options: { permission: "workspace-write", model: bot.model ?? undefined, effort: bot.effort ?? undefined, fast: bot.fast ?? undefined },
    }, cwd, current);
  }

  outcome(session: Session, commit: string, startup = false, spec?: PlaneSelfTestSpec): PlaneReviewSelfTest | undefined {
    const base = { taskId: session.taskId ?? undefined, sessionId: session.id };
    const [turn] = this.host.store.findItems(session.id, "turn", {}, { newest: true, limit: 1 });
    if (inTurn(session.status) || turn?.type === "turn" && turn.state === "running") return;
    if (turn?.type !== "turn") {
      if (!startup && session.status !== "error" && session.status !== "interrupted") return;
      const [error] = this.host.store.findItems(session.id, "error", {}, { newest: true, limit: 1 });
      return { ...base, state: "blocked", message: error?.type === "error" ? error.message : "上次自测未启动命令，请检查模型渠道和沙箱后重跑。" };
    }
    if (turn.state !== "completed") return { ...base, state: "blocked", message: `自测回合未完成。 ${turn.error ?? "请打开自测会话核对原因后重试。"}` };
    const cwd = session.cwd;
    try {
      if (!cwd || reviewRef(cwd) !== commit || reviewGit(cwd, ["status", "--porcelain", "--untracked-files=no"]).trim()) {
        return { ...base, state: "blocked", message: "自测目录的提交或已跟踪文件发生变化，请在干净副本重试。" };
      }
      const root = reviewRoot(cwd);
      const checks = spec?.commit === commit ? spec.checks : [];
      const expected = new Map(checks.map((row) => [sameCommand(row), row]));
      const executions = this.host.store.findItems(session.id, "tool", { "raw.turnId": turn.turnId }).flatMap((item) => {
        if (item.type !== "tool" || item.kind !== "command" || !item.cwd || item.raw?.turnId !== turn.turnId) return [];
        try {
          const command = (item.input || item.summary).trim();
          const actualDir = realpathSync(item.cwd);
          if (!command || !withinReviewPath(root, actualDir)) return [];
          const cwd = fromRoot(root, actualDir);
          const required = expected.get(sameCommand({ command, cwd }));
          const output = stripVTControlCharacters(item.detail ?? "");
          const check = !!required && reviewRoot(actualDir) === root && supportsCheckCommand(command, actualDir, commit);
          return [{ record: { command, cwd, exitCode: item.exitCode ?? null, completed: item.status === "completed", check }, output }];
        } catch { return []; }
      });
      const commands = executions.map(({ record }) => record);
      const [reply] = this.host.store.findItems(session.id, "agent", { streaming: false }, { newest: true, limit: 1 });
      const raw = reply?.type === "agent" && reply.raw?.turnId === turn.turnId ? reply.markdown.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, "") : "";
      let report: { status?: unknown; untested?: unknown; next?: unknown } = {};
      try { report = JSON.parse(raw) ?? {}; } catch { /* Text-only replies cannot qualify as a passed check. */ }
      const latest = new Map(executions.map((run) => [sameCommand(run.record), run]));
      const matches = checks.map((check) => {
        const run = latest.get(sameCommand(check));
        return { ...check, run: run?.record.check ? run : undefined };
      });
      const failed = matches.filter(({ run }) => run && !succeeded(run.record));
      const missing = matches.filter(({ run, outputIncludes }) => !run || noTestsRan(run.output) || outputIncludes && !run.output.includes(outputIncludes));
      const untested = typeof report.untested === "string" ? report.untested.trim() : "";
      const next = typeof report.next === "string" ? stripVTControlCharacters(report.next).trim() : "";
      const logs = executions.map(({ record, output }) => `$ ${record.command}\n${record.exitCode === null ? "没有退出码" : `退出码 ${record.exitCode}`}\n${tail(output, 1500)}`).join("\n\n");
      const passed = checks.length > 0 && !failed.length && !missing.length && report.status !== "failed" && report.status !== "blocked";
      const evidence: PlaneReviewEvidence = {
        environment: `${platform()} ${release()} · ${arch()} · Codex 隔离目录\n验收提交 ${commit}`,
        tested: tail(passed ? checks.map(({ command, cwd, expected }) => `${cwd} · ${command}：退出码 0。预期：${expected}`).join("\n") : failed.length ? "功能检查未通过，请查看实际退出码和输出。" : "本轮未确认功能检查通过。"),
        untested: tail(untested || "Bot 未说明其余项目的验证情况。"),
        artifacts: "",
        commandLog: logs,
      };
      if (passed && spec) return { ...base, state: "passed", evidence, commands, verification: { commit, specId: spec.id, checks: checks.map(({ command, cwd }) => ({ command, cwd })) } };
      const reason = failed.length ? `命令未通过：${failed.map((row) => row.command).join("、")}。`
        : missing.length ? `尚未在指定目录取得这些功能检查的通过结果：${missing.map(({ command, cwd }) => `${cwd} · ${command}`).join("、")}。`
        : checks.length ? "Bot 报告功能未通过或运行受阻。" : "计划和交付没有指定可复跑的功能检查及预期。请登记同版人工实测，或退回补充。";
      const blocked = report.status === "blocked" && checks.length > 0;
      return { ...base, state: failed.length ? blocked ? "blocked" : "failed" : "unverified", evidence, commands,
        message: `${reason.slice(0, 1200)}${blocked && next ? ` ${next.slice(0, 500)}` : ""}${checks.length ? " 请重跑指定检查，或在原工程登记人工实测。" : ""}` };
    } catch (error) {
      return { ...base, state: "blocked", message: `无法核对自测目录。 ${error instanceof Error ? error.message : "请检查目录并重试。"}` };
    }
  }
}
