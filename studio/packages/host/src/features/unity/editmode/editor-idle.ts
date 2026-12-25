import { execFile } from "node:child_process";
import { isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";

export type EditorAvailability = "ready" | "playing" | "compiling" | "refreshing" | "unknown";

export function editorAvailability(project: string, output: string): EditorAvailability {
  const fields = output.split(/\r?\n/).map(line => line.trim());
  const value = (name: string) => {
    const items = fields.filter(line => line.startsWith(name + ":"));
    return items.length === 1 ? items[0]!.slice(name.length + 1).trim() : undefined;
  };
  const path = value("projectPath"), play = value("playMode");
  if (!path || !isAbsolute(path) || relative(project, path)) return "unknown";
  if (play === "playing" || play === "paused") return "playing";
  if (play !== "stopped" || fields.includes("compilationFailed: true")) return "unknown";
  if (value("compiling") === "true") return "compiling";
  // Older CLI responses have no refresh signal. Never infer one from an unavailable Editor.
  if (value("status") === "refreshing" || value("refreshing") === "true") return "refreshing";
  return value("status") === "ready" && value("compiling") === "false" ? "ready" : "unknown";
}

// Only query the existing instance. Never search the project directory for an executable.
export async function probeEditor(project: string): Promise<EditorAvailability | "unreachable"> {
  const root = process.env.LOCALAPPDATA;
  if (!root || !isAbsolute(root)) return "unknown";
  const dir = join(root, "Unity", "bin");
  try {
    const { stdout } = await promisify(execFile)(join(dir, "unity.exe"),
      ["command", "--project-path", project, "editor", "status", "--timeout", "5"],
      { cwd: dir, windowsHide: true, timeout: 8000, maxBuffer: 65536, encoding: "utf8" });
    return editorAvailability(project, stdout);
  } catch (error) {
    // A failed command may still carry a definitive compiler error or a different project.
    const { stdout, code } = error as { stdout?: string; code?: string | number };
    return stdout?.trim() || code === "ENOENT" || code === "EACCES" ? "unknown" : "unreachable";
  }
}
