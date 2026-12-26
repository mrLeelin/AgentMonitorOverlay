import type { UnityConsoleRun, UnitySummary } from "@amo-studio/protocol";
import { formatBytes } from "../../lib/bytes.js";

export const statusNames: Record<UnitySummary["state"], string> = {
  off: "未启动", paused: "已暂停", starting: "启动中", busy: "运行中",
  idle: "空闲", stopping: "退出中", error: "异常", blocked: "等待处理",
};
export const statusTone = (state: UnitySummary["state"]) => state === "error" ? "bad" : state === "blocked" || state === "paused" ? "warn"
  : state === "busy" || state === "idle" ? "ok" : state === "off" ? "" : "brand";

export const modeNames = { background: "后台", foreground: "前台" };
export const sourceNames = { team: "团队工单", personal: "个人任务" };
const runModes = { compile: "编译", test: "PlayMode", editmode: "EditMode", visual: "画面验收" };
export const runMode = (run: UnityConsoleRun) => run.mode ? runModes[run.mode] : "Unity 验收";
export const resultName = (run: UnityConsoleRun) => run.stage || (run.canceled ? "已取消" : run.state === "failed" ? "失败" : run.state === "ready" ? "已完成" : "未知");

export const bytes = (value?: number) => value == null || !Number.isFinite(value) || value < 0 ? "未知" : formatBytes(value);
export const percent = (value?: number) => value == null || !Number.isFinite(value) || value < 0 ? "未知" : Number(value.toFixed(1)) + "%";
export const rate = (value?: number) => value == null ? "未知" : bytes(value) + "/秒";
export const dateTime = (value?: number) => value == null ? "未知" : new Date(value).toLocaleString("zh-CN", { hour12: false });
export const time = (value?: number) => value == null ? "未知" : new Date(value).toLocaleTimeString("zh-CN", { hour12: false });
export const duration = (ms?: number) => {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "未知";
  const secs = Math.floor(ms / 1000), mins = Math.floor(secs / 60);
  if (mins >= 60) return Math.floor(mins / 60) + " 小时 " + mins % 60 + " 分";
  if (mins) return mins + " 分 " + secs % 60 + " 秒";
  return ms > 0 && ms < 1000 ? "< 1 秒" : secs + " 秒";
};

export const projectPathKey = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/** A root-level checkout ends in a generated key and "worktree". Prefer the Host's registered project name. */
export function projectLabel(path?: string, names?: ReadonlyMap<string, string>): string | undefined {
  if (!path) return undefined;
  const registered = names?.get(projectPathKey(path));
  if (registered) return registered;
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
  const last = parts.at(-1);
  if (!last) return undefined;
  if (last.toLowerCase() === "worktree" && parts.length >= 2) {
    const key = parts.at(-2)!;
    return /^[a-f0-9]{24}$/i.test(key) ? "验收工程 " + key.slice(0, 6) : key;
  }
  return last;
}

/** Split a local path into muted prefix and emphasized last two segments for readability. */
export function splitPath(path: string): { prefix: string; tail: string } {
  const sep = path.includes("\\") ? "\\" : "/";
  const parts = path.split(sep);
  if (parts.length <= 3) return { prefix: "", tail: path };
  return { prefix: parts.slice(0, -2).join(sep) + sep, tail: parts.slice(-2).join(sep) };
}
