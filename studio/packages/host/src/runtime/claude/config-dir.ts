import type { ClaudeHome } from "./claude-env.js";

let configDirQueue: Promise<unknown> = Promise.resolve();
let configDirOverride: { previous: string | undefined } | undefined;

/** The configured value, even while an SDK helper is reading another account's files. */
export function configuredClaudeDir(env = process.env): string | undefined {
  return env === process.env && configDirOverride ? configDirOverride.previous : env.CLAUDE_CONFIG_DIR;
}

/** Use the Host's original value when inheriting process.env during an SDK read. */
export function inheritedClaudeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env !== process.env || !configDirOverride) return env;
  const inherited = Object.fromEntries(Object.entries(env).filter(([key]) =>
    (process.platform === "win32" ? key.toUpperCase() : key) !== "CLAUDE_CONFIG_DIR"));
  if (configDirOverride.previous !== undefined) inherited.CLAUDE_CONFIG_DIR = configDirOverride.previous;
  return inherited;
}

/** The SDK reads process.env across awaits, so the override must cover the whole helper call. */
export function withConfigDir<T>(home: ClaudeHome, fn: () => Promise<T>): Promise<T> {
  const run = configDirQueue.then(async () => {
    const previous = process.env.CLAUDE_CONFIG_DIR;
    configDirOverride = { previous };
    process.env.CLAUDE_CONFIG_DIR = home.dir;
    try {
      return await fn();
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previous;
      configDirOverride = undefined;
    }
  });
  configDirQueue = run.then(() => undefined, () => undefined);
  return run;
}
