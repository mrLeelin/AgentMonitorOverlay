import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Session, TaskResult } from "@amo-studio/protocol";
import { afterEach, expect, it, vi } from "vitest";
import type { FeatureHost } from "../../core/feature.js";
import { reviewGit, reviewRef } from "../repository/review-repository.js";

import { PlaneOriginalReviews } from "./plane-original-review.js";
import { freezePlaneSelfTest, PlaneOriginalSelfTest } from "./plane-original-self-test.js";

const repos: string[] = [];
afterEach(() => { for (const repo of repos.splice(0)) rmSync(repo, { recursive: true, force: true }); });

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "amo-plane-verdict-test-"));
  repos.push(cwd);
  const git = (...args: string[]) => reviewGit(cwd, args);
  git("init", "-q", "-b", "dev");
  mkdirSync(join(cwd, "other"));
  writeFileSync(join(cwd, "verify.cjs"), "console.log('root fixture');\n");
  writeFileSync(join(cwd, "other", "verify.cjs"), "console.log('other fixture');\n");
  writeFileSync(join(cwd, "project-info.cjs"), "console.log(process.version, process.platform, process.arch);\n");
  git("add", "--", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--no-gpg-sign", "-qm", "candidate");
  const commit = reviewRef(cwd)!;
  const session = { id: "test-session", taskId: "test-task", status: "idle", cwd } as Session;
  const command = (input: string, exitCode: number, dir = cwd) => ({ type: "tool", kind: "command", input, exitCode, cwd: dir,
    status: exitCode ? "failed" : "completed", raw: { turnId: "turn" }, detail: exitCode ? "assertion failed" : "ok" });
  const report = { status: "passed", checks: [{ command: "node verify.cjs", cwd: "." }], tested: "检查通过", untested: "未运行 Unity" };
  let items: ReturnType<typeof command>[] = [];
  const records = new Map<string, string>();
  const result = { id: "result", state: "submitted", planePlanHash: "plan", worktrees: [], verification: "交付的功能检查为 node verify.cjs（交付值应为5）。node project-info.cjs 只打印环境。" } as unknown as TaskResult;
  const accept = vi.fn();
  const host = { store: { getKv: (key: string) => ({ value: records.get(key) }), setKv: (key: string, value: string) => records.set(key, value),
    db: { isOpen: true, prepare: () => ({ all: () => [] }) },
    findItems: (_id: string, type: string) => type === "tool" ? items : type === "turn" ? [{ type: "turn", state: "completed", turnId: "turn" }]
      : [{ type: "agent", raw: { turnId: "turn" }, markdown: JSON.stringify(report) }] },
    orchestration: { results: () => [result], assertUserAcceptance: vi.fn(), reviewByUser: accept } } as unknown as FeatureHost<"orchestration" | "tasks" | "bots">;
  const service = new PlaneOriginalSelfTest(host);
  const freeze = (plan = "") => freezePlaneSelfTest(cwd, commit, "plan", plan, result);
  const outcome = (spec: ReturnType<typeof freeze> | undefined, ...tools: typeof items) => { items = tools; return service.outcome(session, commit, false, spec)!; };
  return { cwd, commit, result, report, command, freeze, outcome, records, host, accept };
}

it("does not let the same command in another directory or a newly written script replace a failed check", () => {
  const { cwd, report, command, outcome, freeze } = fixture();
  report.checks[0]!.cwd = "other";
  expect(outcome(freeze(), command("node verify.cjs", 1), command("node verify.cjs", 0, join(cwd, "other")))).toMatchObject({ state: "failed" });
  writeFileSync(join(cwd, "new.cjs"), "console.log('not part of candidate');\n");
  report.checks = [{ command: "node new.cjs", cwd: "." }];
  expect(outcome(freeze("功能检查：node new.cjs（预期为 5）"), command("node new.cjs", 0))).toMatchObject({ state: "unverified" });
});

it("does not accept successful test listing or a run reporting no tests", () => {
  const { command, outcome, freeze } = fixture();
  expect(outcome(freeze("功能检查：npm test -- --listTests（预期为 5）"), command("npm test -- --listTests", 0))).toMatchObject({ state: "unverified" });
  expect(outcome(freeze("功能检查：npm test（预期为 5）"), { ...command("npm test", 0), detail: "No tests found, exiting with code 0" })).toMatchObject({ state: "unverified" });
});

it("freezes the declared feature check before telemetry or the model can select another script", () => {
  const { report, result, command, outcome, freeze } = fixture();
  const spec = freeze();
  expect(spec.checks).toEqual([{ cwd: ".", command: "node verify.cjs", expected: "交付值应为5" }]);
  result.verification = "功能检查：node project-info.cjs（退出码 0）";
  report.checks = [{ command: "node project-info.cjs", cwd: "." }];
  expect(outcome(spec, command("node project-info.cjs", 0))).toMatchObject({ state: "unverified", commands: [{ check: false }], evidence: { commandLog: expect.stringContaining("node project-info.cjs") } });
  expect(outcome(undefined, command("node verify.cjs", 0))).toMatchObject({ state: "unverified" });
  expect(outcome(spec, command("node verify.cjs", 0))).toMatchObject({ state: "passed", verification: { specId: spec.id } });
});

it("uses the approved plan, requires all prescribed checks and verifies the planned output", () => {
  const { cwd, command, outcome, freeze } = fixture();
  const spec = freeze([
    '功能检查：{"command":"node verify.cjs","cwd":"other","expected":"倍率为 5","outputIncludes":"RATE_5"}',
    '功能检查：{"command":"npm test","expected":"配套测试通过"}',
  ].join("\n"));
  const run = command("node verify.cjs", 0, join(cwd, "other"));
  const positive = { ...run, detail: "RATE_5" };
  expect(outcome(spec, positive)).toMatchObject({ state: "unverified" });
  expect(outcome(spec, run, command("npm test", 0))).toMatchObject({ state: "unverified" });
  expect(outcome(spec, positive, command("npm test", 0))).toMatchObject({ state: "passed", verification: { specId: spec.id } });
  expect(freeze('功能检查：{"command":"npm test","cwd":"../other","expected":"测试通过"}').checks).toEqual([]);
});

it.each([false, true])("invalidates old automatic evidence while allowing independent manual evidence (pending recovery=%s)", async (integration) => {
  const { cwd, commit, records, host, accept } = fixture();
  const scope = { id: "job", taskId: "root", path: cwd, planHash: "plan", base: commit };
  const legacy = { environment: "隔离环境", tested: "旧自测通过", untested: "无", artifacts: "", commandLog: "$ node --version\n退出码 0" };
  records.set("plane-bot.original-review:root", JSON.stringify({ scope, resultId: "result", target: commit, commit, branch: "dev", state: "ready", evidence: legacy,
    selfTest: { state: "passed", evidence: legacy, verification: { commit, checks: [{ command: "node project-info.cjs", cwd: "." }] } },
    ...(integration ? { integration: "旧自测通过" } : {}) }));
  const service = new PlaneOriginalReviews(host, () => {});
  const integrate = { action: "integrate" as const, resultId: "result", commit };
  expect(service.view(scope, "result")).toMatchObject({ selfTest: { state: "unverified" } });
  expect(service.view(scope, "result")?.evidence).toBeUndefined();
  if (integration) {
    service.recover(scope);
    expect(() => service.assertPushComplete("root", "result")).toThrow("尚未确认远端推送");
    expect(accept).not.toHaveBeenCalled();
  }
  await expect(service.act(scope, integrate)).rejects.toThrow("没有可用于接入的验证记录");
  expect(accept).not.toHaveBeenCalled();
  await service.act(scope, { ...integrate, action: "evidence", evidence: { environment: "原工程", tested: "人工确认倍率为 5", untested: "无", artifacts: "" } });
  expect(service.view(scope, "result")).toMatchObject({ evidenceSource: "manual" });
  reviewGit(cwd, ["remote", "add", "origin", cwd]);
  await service.act(scope, integrate);
  expect(service.pushedCommit("root", "result")).toBe(commit);
  expect(accept).toHaveBeenCalledOnce();
  expect(accept.mock.calls[0]).toEqual(["root", "result", true, expect.stringContaining("人工确认倍率为 5")]);
}, 30_000); // Recovery, evidence replacement and integration each run real Git commands on Windows.

it("returns the same delivery when its frozen checkout becomes ready after the review dialog opens", async () => {
  const { cwd, commit, records, host, accept } = fixture();
  const scope = { id: "job", taskId: "root", path: cwd, planHash: "plan", base: commit };
  const record = { scope, resultId: "result", branch: "dev", checkout: "amo/review/job", target: commit, commit, state: "ready" };
  records.set("plane-bot.original-review:root", JSON.stringify(record));
  const service = new PlaneOriginalReviews(host, () => {});
  const action = { action: "return" as const, resultId: "result", text: "补充回滚步骤" };
  await expect(service.act(scope, { ...action, resultId: "obsolete" })).rejects.toThrow("交付或验收版本已变化");
  await expect(service.act(scope, { ...action, commit: "wrong" })).rejects.toThrow("交付或验收版本已变化");
  reviewGit(cwd, ["switch", "-c", record.checkout]);
  await expect(service.act(scope, action)).rejects.toThrow("交付或验收版本已变化");
  expect(accept).not.toHaveBeenCalled();
  reviewGit(cwd, ["switch", "dev"]);
  await service.act(scope, action);
  expect(accept).toHaveBeenCalledExactlyOnceWith("root", "result", false, action.text);
});
