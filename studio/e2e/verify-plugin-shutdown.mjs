// Exercise the built bin's IPC exit path without attaching to an existing Host, Store, profile or model.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const bin = new URL("../packages/host/dist/bin.js", import.meta.url);
const command = process.argv[2];
if (command) {
  assert.ok(process.send && process.env.AMO_STUDIO_TEST === "1");
  const fixture = "amo-test:plugin-shutdown";
  registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === bin.href && specifier === "./host-process.js") return { url: fixture, shortCircuit: true };
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url !== fixture) return next(url, context);
      return { format: "module", shortCircuit: true, source: `
        export class HostAlreadyRunningError extends Error {}
        export async function startHost() {
          setImmediate(() => process.send("ready"));
          return {
            info: { url: "isolated" }, service: { reportError() {} },
            async shutdown({ keepServers }) {
              if (keepServers !== (process.argv[2] === "restart")) process.exit(2);
              if (process.argv[3] === "fail") throw new Error("fixture plugin close deadline");
            },
          };
        }` };
    },
  });
  await import(bin.href);
} else {
  for (const action of ["shutdown", "restart"]) for (const outcome of ["ok", "fail"]) {
    const dir = mkdtempSync(join(tmpdir(), "amo-plugin-exit-"));
    const child = fork(new URL(import.meta.url), [action, outcome], {
      windowsHide: true, stdio: ["ignore", "ignore", "pipe", "ipc"], execArgv: [], timeout: 15000,
      env: { SystemRoot: process.env.SystemRoot, AMO_STUDIO_DATA_DIR: dir, AMO_STUDIO_TEST: "1", AMO_STUDIO_PORT: "0" },
    });
    let log = "", ready = false;
    child.stderr.on("data", bytes => { log += String(bytes); });
    child.once("message", message => {
      if (message === "ready") { ready = true; child.send(action); }
    });
    try {
      const [code] = await once(child, "close");
      assert.ok(ready, log);
      assert.equal(code, outcome === "ok" ? 0 : 1, log);
      if (outcome === "fail") assert.match(log, /fixture plugin close deadline/);
      assert.doesNotMatch(log, /Host keeps running/);
      console.log(action, outcome, "exit", code);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
