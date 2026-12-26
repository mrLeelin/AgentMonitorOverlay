import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";

it("excludes named Playwright reports from Git evidence but retains source, inputs and tracked changes", () => {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-test-report-paths-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
  const write = (name, content = "new") => {
    const file = join(root, "studio", name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  try {
    git("init", "-q");
    const output = "test-results-parallel/check-studio";
    write(output + "/tracked.json", "old");
    git("add", "studio/" + output + "/tracked.json");
    copyFileSync(new URL("../.gitignore", import.meta.url), join(root, "studio", ".gitignore"));
    for (const name of ["test-results-parallel/.last-run.json", output + "/workflow-evidence.json", output + "/attachments/card-123.png",
      output + "/attachments/receipt-123.json", output + "/error-context.md", output + "/test-failed-1.png", output + "/tracked.json"]) write(name);
    const inputs = ["src/card.ts", "fixtures/test-results-regression/input.json", output + "/test.ts", "test-results-parallel/input.json"];
    inputs.forEach(name => write(name));
    const files = git("ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean);
    expect(files.sort()).toEqual(["studio/.gitignore", ...inputs.map(name => "studio/" + name)].sort());
    expect(git("diff", "--name-only").trim()).toBe("studio/" + output + "/tracked.json");
  } finally {
    removeTempDir(root);
  }
});
