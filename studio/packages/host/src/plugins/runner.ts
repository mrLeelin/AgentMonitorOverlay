import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { createContext, runInContext, SourceTextModule } from "node:vm";
import type { PluginReply } from "./sdk.js";

// Child entry point. Keep the IPC transport and all Node objects outside the plugin realm.
// This is defence in depth for audited internal code, not a sandbox for public uploads.
function send(reply: PluginReply) {
  if (process.connected) process.send!(reply, error => { if (error) process.exit(1); });
}
process.once("disconnect", () => process.exit(0));

async function start() {
  const id = process.argv[2]!;
  if (!process.send || !process.permission || !/^[a-z][a-z0-9-]{0,47}$/.test(id)) throw new Error("invalid launch");
  const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  const source = readFileSync(new URL("./packages/" + id + ext, import.meta.url), "utf8");
  const context = createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  const module = new SourceTextModule(ext === ".ts" ? stripTypeScriptTypes(source) : source, { context, identifier: id });
  await module.link(() => { throw new Error("imports are not allowed"); });
  await module.evaluate({ timeout: 2000 });
  context.plugin = (module.namespace as { default: unknown }).default;
  const manifest = JSON.parse(runInContext(`JSON.stringify({ id: plugin.id, version: plugin.version, apiVersion: plugin.apiVersion,
    operations: Object.keys(plugin.handlers).filter(key => typeof plugin.handlers[key] === "function") })`, context, { timeout: 1000 }));
  process.on("message", async (message: { seq: number; operation: string; input: unknown }) => {
    const { seq, operation, input } = message;
    try {
      context.request = JSON.stringify({ operation, input });
      const reply = runInContext(`(async () => {
        const { operation, input } = JSON.parse(request);
        if (!Object.hasOwn(plugin.handlers, operation)) throw new Error("unknown operation");
        const value = await plugin.handlers[operation](input);
        return JSON.stringify(value);
      })()`, context, { timeout: 10000 });
      delete context.request;
      // Only serialized values leave the realm. The supervisor bounds the whole call, including async continuations.
      send({ kind: "result", seq, value: JSON.parse(await reply) });
    } catch {
      send({ kind: "error", seq });
    } finally { delete context.request; }
  });
  send({ kind: "ready", ...manifest });
}
void start().catch(() => process.exit(1));
