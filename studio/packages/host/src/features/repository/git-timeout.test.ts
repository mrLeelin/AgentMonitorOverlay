import { expect, it, vi } from "vitest";
import { probeGitHead } from "./git.js";

// Keep the child process stub local to this file. A killed Git can still leave partial output on both streams.
const run = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: run }));

it.each([undefined, 1500])("classifies a timed-out HEAD probe as unavailable with timeout %s", async timeout => {
  run.mockClear();
  const pending = probeGitHead("fixture", timeout);
  expect(run).toHaveBeenCalledOnce();
  const [command, args, options, finish] = run.mock.calls[0]!;
  expect(command).toBe("git");
  expect(args).toContain("rev-parse");
  expect(options).toMatchObject({ cwd: "fixture", timeout: timeout ?? 15_000 });
  finish(Object.assign(new Error("timeout"), { killed: true }), "true\n", "fatal: ambiguous argument 'HEAD'");
  await expect(pending).resolves.toEqual({ state: "unavailable", head: null });
});
