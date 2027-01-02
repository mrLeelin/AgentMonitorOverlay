import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { botChatFiles } from "./core/bot-chat-skill.js";
export { RELAY_VERSION } from "./relay/wire.js";

// These have no watcher, pending request, constructor side effect or instance state beyond
// their FeatureHost. The declaration files stay in the Runtime compatibility check.
export const businessServices = ["projects", "review", "promptTemplates", "attachments", "scratchpad", "viewPacks", "topicDocs", "cli", "stats"] as const;
const services = new Set(businessServices.map((key) => "features/" + key.toLowerCase() + "/service.js"));
function businessFile(file: string): boolean {
  return /^features\/[a-z]+\/routes\.js$/.test(file) || services.has(file);
}

export function businessBuild(dist: string) {
  const hash = createHash("sha256");
  const modules: Record<string, string> = {};
  for (const file of readdirSync(join(dist, "features"), { recursive: true, encoding: "utf8" })
    .map((file) => "features/" + file.replaceAll("\\", "/")).filter(businessFile).sort()) {
    const digest = createHash("sha256").update(readFileSync(join(dist, file))).digest("hex");
    modules[file] = digest;
    hash.update(file + "\0" + digest);
  }
  return { signature: hash.digest("hex"), modules };
}
export type BusinessBuild = ReturnType<typeof businessBuild>;

// Both builds say "dev". Remember the actual runtime at boot, before another build can replace
// files on disk. Include type-only protocol changes and the shell's Workspace dependencies.
export function restartSignature(root: string): string {
  const hash = createHash("sha256");
  // Cached instructions are part of the running Host, including updates that only change Markdown.
  for (const file of botChatFiles) {
    const path = "host/assets/skills/amo-bot-chat/" + file;
    hash.update(path + "\0").update(readFileSync(join(root, "packages", path))).update("\0");
  }
  for (const name of ["host", "locate", "protocol", "reviewer", "traymenu", "updates"]) {
    const dist = join(root, "packages", name, "dist");
    const files = readdirSync(dist, { recursive: true, encoding: "utf8" }).filter((file) => {
      // The public Host can change independently. Its IPC contract remains in http/runtime-bridge.
      if (name === "host") {
        const path = file.replaceAll("\\", "/");
        if (path.startsWith("desktop/")) return false;
        if (businessFile(path.replace(/\.d\.ts$/, ".js"))) return path.endsWith(".d.ts");
      }
      return /\.[cm]?js$/.test(file) || (name === "protocol" && file.endsWith(".d.ts"));
    }).sort();
    if (!files.length) throw new Error(`没有找到 ${name} 的构建产物。`);
    for (const file of files) hash.update(name + "/" + file + "\0").update(readFileSync(join(dist, file))).update("\0");
  }
  return hash.digest("hex");
}
