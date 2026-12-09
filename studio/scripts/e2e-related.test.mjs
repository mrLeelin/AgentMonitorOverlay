import { describe, expect, it } from "vitest";
import { planArgs, planFor, statusPaths, timingRows } from "./e2e-related.mjs";

describe("相关 E2E 计划", () => {
  it("合并 Windows 路径、仓库相对路径与项目映射", () => {
    const plan = planFor([
      "studio\\e2e\\reviewer\\reviewer-select-all.spec.ts",
      "e2e/reviewer/reviewer-select-all.spec.ts",
      "packages/notes/src/file with spaces.ts",
    ]);
    expect(plan.targets).toEqual([
      { name: "studio", specs: [] },
      { name: "notes", specs: [] },
      { name: "reviewer", specs: ["e2e/reviewer/reviewer-select-all.spec.ts"] },
    ]);
    const [filter, project] = planArgs(plan)[2];
    expect(project).toBe("--project=reviewer");
    expect(new RegExp(filter).test("C:\\repo with spaces\\studio\\e2e\\reviewer\\reviewer-select-all.spec.ts")).toBe(true);
    expect(new RegExp(filter).test("/repo/studio/e2e/reviewer/reviewer-select-all.spec.ts.bak")).toBe(false);
  });

  it("向上合并被删的 spec，未知与共享文件回退全量", () => {
    expect(planFor(["e2e/notes/deleted.spec.ts", "e2e/notes/notes-app.spec.ts"]).targets)
      .toEqual([{ name: "notes", specs: [] }]);
    for (const file of ["packages/protocol/src/index.ts", "packages/relay/src/index.ts", "e2e/support/studio.ts", "../unknown.md"]) {
      const plan = planFor([file]);
      expect(plan.targets).toHaveLength(5);
      expect(plan.reasons[0]).toContain("共享或未归类");
      expect(planArgs(plan)).toEqual([[]]);
    }
    expect(planArgs(planFor([]))).toEqual([]);
  });

  it("读取 NUL 分隔状态中的空格、暂存、未暂存、重命名和未跟踪路径", () => {
    const files = statusPaths([
      "R  studio/e2e/notes/new name.spec.ts", "studio/e2e/studio/old name.spec.ts",
      "M  studio/packages/platform/staged.ts", " M studio/packages/app/unstaged.ts",
      "?? studio/packages/relay-app/untracked file.ts", "",
    ].join("\0"));
    expect(files).toEqual([
      "studio/e2e/notes/new name.spec.ts", "studio/e2e/studio/old name.spec.ts",
      "studio/packages/platform/staged.ts", "studio/packages/app/unstaged.ts",
      "studio/packages/relay-app/untracked file.ts",
    ]);
    expect(planFor(files).targets.map((target) => target.name)).toEqual(["studio", "notes", "relay", "platform"]);
    expect(() => statusPaths("?? missing terminator")).toThrow("NUL");
  });
});

describe("Playwright JSON 耗时", () => {
  it("遍历嵌套分组，累计重试，保留失败和跳过，等时按项目排序", () => {
    const attempt = (status, duration) => ({ status, duration });
    const report = { suites: [{ title: "sample.spec.ts", suites: [{ title: "group", specs: [{
      title: "case", file: "suite\\sample.spec.ts", line: 7, column: 1,
      tests: [
        { projectName: "studio", status: "flaky", results: [attempt("failed", 80), attempt("passed", 20)] },
        { projectName: "reviewer", status: "unexpected", results: [attempt("timedOut", 100)] },
        { projectName: "notes", status: "skipped", results: [attempt("skipped", -1)] },
      ],
    }] }] }] };
    expect(timingRows(report)).toEqual([
      { project: "reviewer", file: "suite/sample.spec.ts:7:1", title: "group › case", duration: 100, status: "unexpected", attempts: ["timedOut"] },
      { project: "studio", file: "suite/sample.spec.ts:7:1", title: "group › case", duration: 100, status: "flaky", attempts: ["failed", "passed"] },
      { project: "notes", file: "suite/sample.spec.ts:7:1", title: "group › case", duration: 0, status: "skipped", attempts: ["skipped"] },
    ]);
    expect(() => timingRows({})).toThrow("Playwright JSON");
  });
});
