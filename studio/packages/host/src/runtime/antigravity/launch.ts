import { statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export interface AgyCommand {
  command: string;
  args: string[];
}

const isFile = (file: string): boolean => {
  try { return statSync(file).isFile(); } catch { return false; }
};

/** Default install locations documented by Antigravity CLI installers. */
export function defaultAgyCandidates(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string[] {
  const home = env.USERPROFILE || env.HOME || homedir();
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || join(home, "AppData", "Local");
    return [join(localAppData, "agy", "bin", "agy.exe")];
  }
  return [join(home, ".local", "bin", "agy")];
}

/** Locate an installed Antigravity CLI (`agy`) without running it or changing its configuration. */
export function resolveAgyCommand(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): AgyCommand | null {
  const windows = platform === "win32";
  for (const value of (env.PATH ?? env.Path ?? "").split(delimiter)) {
    const dir = value.replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    const binary = join(dir, windows ? "agy.exe" : "agy");
    if (isFile(binary)) return { command: binary, args: [] };
  }
  for (const candidate of defaultAgyCandidates(env, platform)) {
    if (isFile(candidate)) return { command: candidate, args: [] };
  }
  return null;
}

export function agyUnavailable(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  return resolveAgyCommand(env, platform)
    ? null
    : "没有找到 Antigravity CLI（agy）：请先安装 agy（Windows: irm https://antigravity.google/cli/install.ps1 | iex）并完成登录，安装后重新打开 Studio。";
}
