import { execFile, spawn } from "node:child_process";
import { readFile, writeFile, readdir, mkdir, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import type { AmoTool } from "../../mcp/tool-contract.js";
import { withoutHostEnv } from "../agent-env.js";
import type { RuntimePolicy } from "../policy.js";
import type { Store } from "../../store/store.js";

export interface DirectTool {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  run(input: Record<string, unknown>, signal: AbortSignal): Promise<string>;
}

export function amoDirectTool(tool: AmoTool): DirectTool {
  const schema = z.object(tool.inputSchema);
  return { name: `mcp__amo__${tool.name}`, description: tool.description, schema: z.toJSONSchema(schema), run: async (args, signal) => {
    const result = await tool.run(schema.parse(args), signal);
    if (result.isError) throw new Error(result.content.map((block) => block.text).join("\n"));
    return JSON.stringify(result);
  } };
}

/** Read-only has no shell or filesystem writes. Full access uses exactly the tools displayed in session permissions. */
export function fileTools(cwd: string, readOnly: boolean, store: Store, policy: Pick<RuntimePolicy, "agentCommandProblem" | "guardAgentShell">, assertWrite?: () => void): DirectTool[] {
  const tool = (name: string, description: string, shape: z.ZodRawShape, run: DirectTool["run"]): DirectTool => {
    const schema = z.object(shape);
    return { name, description, schema: z.toJSONSchema(schema), run: (args, signal) => run(schema.parse(args), signal) };
  };
  const path = { path: z.string() };
  const tools = [
    tool("read", "读取 UTF-8 文本文件。path 相对于工作目录，可用 offset / limit 按行读取。", { ...path, offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(1000).optional() }, async (args) => {
      const file = resolve(cwd, String(args.path));
      if ((await stat(file)).size > 4 * 1024 * 1024) throw new Error("文件超过 4 MB，请用搜索或命令分段读取。");
      return (await readFile(file, "utf8")).split("\n").slice(Number(args.offset ?? 0), Number(args.offset ?? 0) + Number(args.limit ?? 300)).map((line, i) => `${Number(args.offset ?? 0) + i + 1}: ${line}`).join("\n");
    }),
    tool("ls", "列出目录，path 相对于工作目录。", path, async (args) => (await readdir(resolve(cwd, String(args.path)), { withFileTypes: true })).slice(0, 1000).map((e) => `${e.isDirectory() ? "目录" : "文件"} ${e.name}`).join("\n")),
  ];
  if (!readOnly) tools.push(
    tool("write", "写入完整 UTF-8 文件，覆盖前先读取。", { ...path, content: z.string() }, async (args, signal) => {
      const file = resolve(cwd, String(args.path));
      assertWrite?.();
      await mkdir(dirname(file), { recursive: true });
      signal.throwIfAborted();
      assertWrite?.();
      await writeFile(file, String(args.content), "utf8");
      return "已保存";
    }),
    tool("edit", "精确替换文件中唯一的一处文本。", { ...path, oldText: z.string().min(1), newText: z.string() }, async (args, signal) => {
      assertWrite?.();
      const file = resolve(cwd, String(args.path)), text = await readFile(file, "utf8"), before = String(args.oldText);
      if (text.split(before).length !== 2) throw new Error("oldText 必须在文件中恰好出现一次。");
      signal.throwIfAborted();
      assertWrite?.();
      await writeFile(file, text.replace(before, () => String(args.newText)), "utf8"); return "已修改";
    }),
    tool("shell", "在工作目录执行命令。Windows 使用 PowerShell，其他系统使用 /bin/sh。默认 60 秒，可设 timeoutMs（最多 120 秒）。", { command: z.string(), timeoutMs: z.number().int().min(100).max(120_000).optional() }, async (args, signal) => new Promise<string>((accept, reject) => {
      signal.throwIfAborted();
      assertWrite?.();
      const problem = policy.agentCommandProblem(store, cwd, String(args.command));
      if (problem) throw new Error(problem);
      const env = withoutHostEnv(process.env);
      policy.guardAgentShell(store, cwd, env);
      const windows = process.platform === "win32";
      assertWrite?.();
      const child = execFile(windows ? "powershell.exe" : "/bin/sh", windows ? ["-NoLogo", "-NonInteractive", "-Command", String(args.command)] : ["-c", String(args.command)], { cwd, env, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        if (signal.aborted) reject(signal.reason);
        else accept(`${stdout}\n${stderr}\n退出码：${error && "code" in error ? error.code : 0}`.slice(-40_000));
      });
      const stop = () => {
        if (windows && child.pid) spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => child.kill());
        else child.kill("SIGKILL");
      };
      signal.addEventListener("abort", stop, { once: true });
      const timer = setTimeout(stop, Number(args.timeoutMs ?? 60_000));
      timer.unref();
      if (signal.aborted) stop();
    })),
  );
  return tools;
}
