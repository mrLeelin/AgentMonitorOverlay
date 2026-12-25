import { execFileSync } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { reviewGit } from "./review-repository.js";

vi.mock("node:child_process", { spy: true });
afterEach(() => { vi.mocked(execFileSync).mockReset(); });

const failed = (detail = "error launching git: \r\n", stdout = "") =>
  Object.assign(new Error("git exit"), { stderr: detail, stdout, status: 1, signal: null });

it.skipIf(process.platform !== "win32")("retries an empty launcher failure once for the same frozen tree", () => {
  const run = vi.mocked(execFileSync);
  run.mockImplementationOnce(() => { throw failed(); }).mockReturnValueOnce("100644 blob fixture");
  const args = ["ls-tree", "HEAD", "--", ".amo/acceptance.json"];
  expect(reviewGit("checkout", args)).toBe("100644 blob fixture");
  expect(run).toHaveBeenCalledTimes(2);
  expect(run.mock.calls[1]?.slice(0, 2)).toEqual(run.mock.calls[0]?.slice(0, 2));
  run.mockClear();
  run.mockImplementation(() => { throw failed(); });
  expect(() => reviewGit("checkout", ["--literal-pathspecs", ...args])).toThrow("git exit");
  expect(run).toHaveBeenCalledTimes(2);
});

it("never repeats a write, an actual Git error or a partially completed read", () => {
  const run = vi.mocked(execFileSync);
  for (const [args, reason] of [
    [["update-ref", "refs/heads/dev", "HEAD"], failed()],
    [["--literal-pathspecs", "restore", "--staged", "--", "file"], failed()],
    [["rev-parse", "HEAD"], failed("fatal: Needed a single revision")],
    [["ls-tree", "HEAD"], failed(undefined, "partial")],
    [["ls-tree", "HEAD"], { ...failed(), signal: "SIGTERM" }],
  ] as const) {
    run.mockClear();
    run.mockImplementation(() => { throw reason; });
    expect(() => reviewGit("checkout", [...args])).toThrow();
    expect(run).toHaveBeenCalledTimes(1);
  }
});
