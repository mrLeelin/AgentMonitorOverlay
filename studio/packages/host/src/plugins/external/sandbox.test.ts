import { describe, expect, it } from "vitest";
import { ExternalSandbox } from "./sandbox.js";

describe("external plugin Wasm interpreter", () => {
  it("isolates globals, has no platform bindings and treats each input as data", async () => {
    const box = new ExternalSandbox();
    const code = 'function activate(req) { return { text: req.input, bindings: [typeof process,typeof require,typeof fetch,typeof WebAssembly,typeof std,typeof console], count:globalThis.count=(globalThis.count||0)+1 }; }';
    for (const input of ["中文与引号\"{}", "second"]) {
      const reply = await box.execute(code, JSON.stringify({ input }));
      expect(JSON.parse(reply)).toEqual({ text: input, bindings: Array(6).fill("undefined"), count: 1 });
      expect(box.running).toBe(false);
    }
  }, 15000);
  it("bounds execution, rejects malformed or asynchronous handlers and can recover", async () => {
    const box = new ExternalSandbox();
    for (const body of ["for(;;){}", "return Promise.resolve({})", "throw new Error('private')", "return {text:'x'.repeat(70000)}"]) {
      await expect(box.execute("function activate(){" + body + "}", "{}")).rejects.toThrow(/运行失败|超时/);
      await box.stop();
    }
    expect(await box.execute("function activate(){return {}}", null)).toBe("{}");
  }, 30000);
  it("revokes an in-flight job without replaying it", async () => {
    const box = new ExternalSandbox();
    const pending = box.execute("function activate(){for(;;){}}", "{}");
    const rejected = expect(pending).rejects.toThrow(/停用/);
    await expect(box.execute("function activate(){return {}}", null)).rejects.toThrow(/尚未退出/);
    await box.stop();
    await rejected;
    expect(box.running).toBe(false);
  }, 10000);
});
