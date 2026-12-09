import { expect, it } from "vitest";
import { withoutHostEnv } from "./agent-env.js";
import { withConfigDir } from "./claude/config-dir.js";

it.each([undefined, "fixture-original"])("inherits the Host Claude directory %s while an SDK read is suspended", async (original) => {
  const previous = process.env.CLAUDE_CONFIG_DIR;
  if (original === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = original;

  let enter!: () => void;
  let resume!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const resumed = new Promise<void>((resolve) => { resume = resolve; });
  const read = withConfigDir({ dir: "fixture-other", login: "local" }, async () => {
    enter();
    await resumed;
  });
  try {
    await entered;
    expect(process.env.CLAUDE_CONFIG_DIR).toBe("fixture-other");
    const inherited = withoutHostEnv(process.env);
    expect(inherited.CLAUDE_CONFIG_DIR).toBe(original);
    expect(Object.hasOwn(inherited, "CLAUDE_CONFIG_DIR")).toBe(original !== undefined);
    expect(withoutHostEnv({ CLAUDE_CONFIG_DIR: "fixture-explicit", AMO_STUDIO_TEST: "1" })).toEqual({ CLAUDE_CONFIG_DIR: "fixture-explicit" });
    expect({ ...inherited, ...{ CLAUDE_CONFIG_DIR: "fixture-channel" } }.CLAUDE_CONFIG_DIR).toBe("fixture-channel");
  } finally {
    resume();
    await read;
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  }
});
