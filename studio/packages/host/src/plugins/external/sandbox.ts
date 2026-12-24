import { fork, type ChildProcess } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { HostError } from "../../core/shared.js";

function launch() {
  const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  const path = fileURLToPath(new URL("./runner" + ext, import.meta.url));
  const dependencies = ["quickjs-emscripten-core", "@jitl/quickjs-singlefile-cjs-release-sync", "@jitl/quickjs-ffi-types"]
    .map(name => dirname(dirname(fileURLToPath(import.meta.resolve(name)))));
  const env: NodeJS.ProcessEnv = { ELECTRON_RUN_AS_NODE: "1" };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  return fork(path, [], {
    windowsHide: true, cwd: dirname(path), env, stdio: ["ignore", "ignore", "ignore", "ipc"],
    execArgv: ["--permission", "--no-addons", "--max-old-space-size=96",
      ...[path, ...dependencies].map(file => "--allow-fs-read=" + file)],
  });
}

const failure = (message: string) => new HostError("runtime_error", message);

/** One fresh interpreter per call. Accept output only after a clean process exit.
 * Never admit a replacement while an old process is still retiring. */
export class ExternalSandbox {
  private job?: { child: ChildProcess; cancel(error: Error): void; exited: Promise<void> };
  get running() { return !!this.job; }

  async execute(source: string, input: string | null): Promise<string> {
    if (this.job) throw new HostError("conflict", "插件进程尚未退出。");
    let child: ChildProcess;
    try { child = launch(); } catch { throw failure("无法启动插件沙箱。"); }
    let exit!: () => void;
    const exited = new Promise<void>(resolve => { exit = resolve; });
    return new Promise<string>((resolve, reject) => {
      let output: string | undefined, finished = false;
      const timer = setTimeout(() => cancel(failure("外部插件执行超时。")), 6000);
      const complete = (code: number | null) => {
        clearTimeout(timer);
        if (this.job?.child === child) this.job = undefined;
        exit();
        if (finished) return;
        finished = true;
        if (code === 0 && output !== undefined) resolve(output);
        else reject(failure("插件运行失败，请检查入口、资源用量和返回格式。"));
      };
      const cancel = (error: Error) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        reject(error);
        try { if (child.connected) child.disconnect(); } catch { /* pipe already closed */ }
        try { child.kill(); } catch { /* close is separately bounded by stop() */ }
        child.unref();
        child.channel?.unref();
      };
      this.job = { child, cancel, exited };
      child.once("close", complete);
      child.on("error", () => cancel(failure("插件进程通信失败。")));
      child.on("message", (message: { result?: unknown }) => {
        if (typeof message?.result !== "string" || output !== undefined || Buffer.byteLength(message.result) > 65536) {
          cancel(failure("插件返回内容无效。"));
        } else output = message.result;
      });
      // On Windows an explicit disconnect can suppress close. Exit proves death, but the last
      // reply can still be buffered until close on a successful run.
      child.once("exit", code => { if (finished || code !== 0 || output !== undefined) complete(code); });
      try { child.send({ source, input }, error => { if (error) cancel(failure("无法发送插件请求。")); }); }
      catch { cancel(failure("无法发送插件请求。")); }
    });
  }

  async stop() {
    const job = this.job;
    if (!job) return;
    job.cancel(new HostError("read_only", "插件已停用或授权已变更。"));
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([job.exited, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(failure("插件进程未在限定时间内退出，禁止启动替代进程。")), 3000);
      })]);
    } finally { clearTimeout(timer); }
  }
}
