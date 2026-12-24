import { execFile } from "node:child_process";
import { guardSparsePaths } from "./sparse-unity.js";
import { sep } from "node:path";
import { HostError } from "../../core/shared.js";

export async function setSparsePaths(checkout: string, within: string, paths: string[], includeGitmodules = false): Promise<void> {
  guardSparsePaths(checkout, within, paths);
  const prefix = within.split(sep).filter(Boolean);
  const patterns = new Set<string>();
  if (includeGitmodules) patterns.add(".gitmodules");
  // Guidance also applies when the task receives only a single source file. Unity sidecars travel with assets and their folders.
  for (let i = 0; i <= prefix.length; i++) for (const file of ["AGENTS.md", "CLAUDE.md", ".gitattributes", ".gitignore"]) patterns.add([...prefix.slice(0, i), file].join("/"));
  for (const path of paths) {
    const parts = path.split("/");
    patterns.add([...prefix, ...parts].join("/"));
    for (let i = 1; i <= parts.length; i++) if (!parts[i - 1]!.endsWith(".meta")) patterns.add([...prefix, ...parts.slice(0, i)].join("/") + ".meta");
    for (let i = 1; i < parts.length; i++) patterns.add([...prefix, ...parts.slice(0, i), "AGENTS.md"].join("/"));
  }
  const input = [...patterns].map((pattern) => "/" + pattern.replace(/[\\[\]*?]/g, "\\$&")).join("\n") + "\n";
  await new Promise<void>((resolve, reject) => {
    const git = execFile("git", ["sparse-checkout", "set", "--no-cone", "--stdin"], { cwd: checkout, windowsHide: true, timeout: 180_000 },
      (error, _stdout, stderr) => error ? reject(new HostError("conflict", `无法检出指定路径。 ${stderr.trim().slice(0, 500)}`)) : resolve());
    git.stdin?.on("error", () => {});
    git.stdin?.end(input);
  });
}
