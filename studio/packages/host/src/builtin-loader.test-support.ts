import * as unity from "./modules/unity.js";
import * as teamPlatform from "./modules/teamPlatform.js";
import type { Builtins } from "./builtin-loader.js";

// Vite runs TypeScript in its own module graph. Native require would resolve a missing or stale dist file.
// The package smoke test exercises native loading in a fresh process for each selection.
const entries: Builtins = { unity, teamPlatform };
export function loadBuiltin<K extends keyof Builtins>(id: K): Builtins[K] { return entries[id]; }
