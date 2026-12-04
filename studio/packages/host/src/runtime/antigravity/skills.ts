import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SlashCommand } from "@amo-studio/protocol";
import { scanSkillSource } from "../../features/cli/skill-catalog.js";

const SKILL_NAME = /^[A-Za-z0-9][\w:.-]*$/;

/** agy walks parent .agents folders within the nearest Git repository, including worktrees. */
async function projectRoots(cwd?: string): Promise<string[]> {
  if (!cwd) return [];
  const roots = [join(cwd, ".agents", "skills")];
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (dir !== cwd) roots.push(join(dir, ".agents", "skills"));
    if (await stat(join(dir, ".git")).catch(() => null)) return roots;
    if (dir === dirname(dir)) return roots.slice(0, 1);
  }
}

/** ACP reports command names and descriptions but does not identify skills or supply SKILL.md paths. */
export async function antigravitySkillCommands(home: string, cwd?: string): Promise<SlashCommand[]> {
  const gemini = join(home, ".gemini");
  const cli = [join(gemini, "antigravity-cli", "skills"), join(gemini, "skills")];
  const project = await projectRoots(cwd);
  const shared = [join(gemini, "config", "skills"), join(home, ".agents", "skills")];
  const sources = await Promise.all([...cli, ...project, ...shared].map(async (root, index) => ({
    source: await scanSkillSource("antigravity", "Antigravity", root),
    scope: index >= cli.length && index < cli.length + project.length ? "project" as const : "global" as const,
  })));
  const commands = new Map<string, SlashCommand>();
  for (const { source, scope } of sources) {
    for (const skill of source.skills) {
      if (skill.diagnostics.length || !SKILL_NAME.test(skill.name) || commands.has(skill.name)) continue;
      commands.set(skill.name, { name: skill.name, description: skill.description, group: "skill", skillPath: skill.path, skillScope: scope });
    }
  }
  return [...commands.values()];
}
