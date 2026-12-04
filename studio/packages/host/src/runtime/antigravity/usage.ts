import { execFile } from "node:child_process";
import type { UsageWindow } from "@amo-studio/protocol";
import type { AgyCommand } from "./launch.js";

// Antigravity subscription quota via `agy usage --json`.
// Non-whitelisted ACP clients like AMO Studio only receive Gemini models from Antigravity, so we surface the
// "Gemini Models" quota group (5-hour and weekly windows) rather than the 3P Claude/GPT group.

const USAGE_TIMEOUT_MS = 20_000;
const USAGE_MAX_BUFFER = 1024 * 1024;
const WINDOW_ORDER: Record<string, number> = { "5h": 0, weekly: 1 };

export class AntigravityUsageError extends Error {}

interface RawBucket {
  id?: unknown;
  name?: unknown;
  window?: unknown;
  remaining_fraction?: unknown;
  reset_time?: unknown;
}

interface RawGroup {
  name?: unknown;
  buckets?: unknown;
}

interface RawUsageOutput {
  status?: unknown;
  error?: unknown;
  message?: unknown;
  response?: unknown;
  command?: {
    name?: unknown;
    data?: {
      groups?: unknown;
    };
  };
}

function windowLabel(bucket: RawBucket): string {
  const win = typeof bucket.window === "string" ? bucket.window.toLowerCase() : "";
  if (win === "5h") return "Gemini 5 小时";
  if (win === "weekly") return "Gemini 每周";
  const name = typeof bucket.name === "string" ? bucket.name.trim() : "";
  if (/five\s*hour|5\s*h/i.test(name)) return "Gemini 5 小时";
  if (/weekly/i.test(name)) return "Gemini 每周";
  return name || (typeof bucket.window === "string" && bucket.window) || (typeof bucket.id === "string" && bucket.id) || "额度";
}

function windowSortKey(bucket: RawBucket): number {
  const win = typeof bucket.window === "string" ? bucket.window.toLowerCase() : "";
  if (win in WINDOW_ORDER) return WINDOW_ORDER[win]!;
  const name = typeof bucket.name === "string" ? bucket.name : "";
  if (/five\s*hour|5\s*h/i.test(name)) return 0;
  if (/weekly/i.test(name)) return 1;
  return 10;
}

function parseResetTime(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const ms = Date.parse(raw);
  // `agy usage` emits Unix epoch (1970-01-01T00:00:00Z) when a window has not been touched yet.
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

function parseUsedPercent(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  const remaining = Math.round(Math.max(0, Math.min(1, raw)) * 100);
  return 100 - remaining;
}

function isGeminiGroup(group: RawGroup): boolean {
  if (typeof group.name === "string" && /gemini/i.test(group.name)) return true;
  if (Array.isArray(group.buckets)) {
    return group.buckets.some((b) => b && typeof b === "object" && typeof (b as RawBucket).id === "string" && /^gemini\b/i.test((b as RawBucket).id as string));
  }
  return false;
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).map((l) => l.trim()).find(Boolean)?.slice(0, 200) ?? "";
}

function classifyError(detail: string): AntigravityUsageError {
  if (/authentication required|unauthenticated|not logged in|please log in|sign in|login required/i.test(detail)) {
    return new AntigravityUsageError("Antigravity 尚未登录：在终端运行 agy 登录一次");
  }
  return new AntigravityUsageError(detail ? `读不到 Antigravity 的用量：${detail}` : "读不到 Antigravity 的用量");
}

/** Parse `agy usage --json` stdout into Studio's `UsageWindow[]` (Gemini 5 小时 + Gemini 每周). */
export function parseAntigravityUsage(rawText: string): UsageWindow[] {
  const trimmed = rawText.trim();
  if (!trimmed) throw new AntigravityUsageError("Antigravity 没有返回用量数据");
  let parsed: RawUsageOutput;
  try {
    parsed = JSON.parse(trimmed) as RawUsageOutput;
  } catch {
    throw classifyError(firstLine(trimmed));
  }
  if (typeof parsed.status === "string" && parsed.status.toUpperCase() !== "SUCCESS") {
    const errText =
      (typeof parsed.error === "string" && parsed.error) ||
      (typeof parsed.message === "string" && parsed.message) ||
      (typeof parsed.response === "string" && parsed.response) ||
      parsed.status;
    throw classifyError(firstLine(errText));
  }
  const groups = Array.isArray(parsed.command?.data?.groups)
    ? (parsed.command!.data!.groups as RawGroup[]).filter((g) => g && typeof g === "object" && Array.isArray(g.buckets) && g.buckets.length > 0)
    : [];
  const target = groups.find(isGeminiGroup) ?? groups[0];
  if (!target || !Array.isArray(target.buckets)) return [];
  const buckets = (target.buckets as RawBucket[])
    .filter((b): b is RawBucket => !!b && typeof b === "object")
    .slice()
    .sort((a, b) => windowSortKey(a) - windowSortKey(b));
  return buckets.map((b) => ({
    label: windowLabel(b),
    usedPercent: parseUsedPercent(b.remaining_fraction),
    resetsAt: parseResetTime(b.reset_time),
  }));
}

/** Run `agy usage --json` once without opening a terminal window. */
export async function fetchAntigravityUsage(
  bin: AgyCommand,
  options: { env: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number },
): Promise<UsageWindow[]> {
  const args = [...bin.args, "usage", "--json"];
  const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(
      bin.command,
      args,
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeoutMs ?? USAGE_TIMEOUT_MS,
        maxBuffer: USAGE_MAX_BUFFER,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) {
          const out = String(stdout ?? "").trim();
          const errOut = String(stderr ?? "").trim();
          if (out.startsWith("{")) {
            resolve({ stdout: out, stderr: errOut });
            return;
          }
          const detail = firstLine(errOut || out || err.message);
          if ((err as NodeJS.ErrnoException & { killed?: boolean }).killed) {
            reject(new AntigravityUsageError("读取 Antigravity 用量超时，请稍后重试"));
            return;
          }
          reject(classifyError(detail));
          return;
        }
        resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
  if (!stdout.trim() && stderr.trim()) throw classifyError(firstLine(stderr));
  return parseAntigravityUsage(stdout);
}
