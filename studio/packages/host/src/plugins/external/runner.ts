import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import variant from "@jitl/quickjs-singlefile-cjs-release-sync";

// This process accepts one job on a private pipe. Plugin code is input to the Wasm interpreter,
// never a Node module. No host functions, module loader, timers or handles are exposed to the guest.
async function evaluate(source: string, input: string | null) {
  const engine = await newQuickJSWASMModuleFromVariant(Promise.resolve(variant));
  const runtime = engine.newRuntime();
  runtime.setMemoryLimit(16 * 1024 * 1024);
  runtime.setMaxStackSize(384 * 1024);
  const deadline = performance.now() + 750;
  runtime.setInterruptHandler(() => performance.now() >= deadline);
  const vm = runtime.newContext();
  try {
    const load = vm.evalCode('"use strict";\n' + source, "main.js", { type: "global" });
    if (load.error) { load.error.dispose(); throw new Error(); }
    load.value.dispose();
    // Parse the JSON as data in a separate evaluation. A guest cannot splice code into the invocation.
    const expression = input === null ? 'typeof activate === "function" ? "{}" : null'
      : `(() => {
        const result = activate(JSON.parse(${JSON.stringify(input)}));
        if (!result || typeof result !== "object" || typeof result.then === "function") return null;
        return JSON.stringify(result);
      })()`;
    const reply = vm.evalCode(expression, "invoke.js", { type: "global" });
    if (reply.error) { reply.error.dispose(); throw new Error(); }
    try {
      if (vm.typeof(reply.value) !== "string") throw new Error();
      const text = vm.getString(reply.value);
      if (Buffer.byteLength(text) > 65536) throw new Error();
      return text;
    } finally { reply.value.dispose(); }
  } finally {
    vm.dispose();
    runtime.dispose();
  }
}

if (!process.send || !process.permission) process.exit(1);
// Let libuv drain the IPC write before exit. A forced exit here can close the
// same Windows async handle twice while the Wasm module is being released.
function finish(code: number) {
  process.exitCode = code;
  if (process.connected) process.disconnect();
}
process.once("message", async (job: { source: string; input: string | null }) => {
  try {
    const result = await evaluate(job.source, job.input);
    process.send!({ result }, error => finish(error ? 1 : 0));
  } catch {
    finish(1);
  }
});
