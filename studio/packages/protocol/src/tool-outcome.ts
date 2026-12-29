import type { ToolFields } from "./entities.js";

// Shell adapters also set "failed" when a lookup returns 1. Only soften known
// queries, never a validation piped to a filter or an explicit diagnostic.
export function classifyToolOutcome(item: ToolFields, kind = item.kind) {
  if (item.status !== "failed" && !item.exitCode) return "normal";
  if (item.exitCode !== 1 || (kind !== "command" && kind !== "search")) return "failed";
  if (/(?:\berror\b|\bexception\b|traceback|permission denied|access denied|not recognized|not found|no such file|cannot find|错误|异常|拒绝访问|找不到|无法识别)/i.test(item.detail ?? "")) return "failed";
  // Codex shortens search summaries to the query. Only the input retains the actual executable and pipeline.
  const input = item.input ?? (kind === "command" ? item.summary : "");
  if (/[\r\n]|\$\(|\.\.\.|…/.test(input)) return "failed";
  const command = input.replace(/'[^']*'|"[^"]*"/g, "arg").trim();
  if (/[&{}<>]|\|\|/.test(command)) return "failed";
  const parts = command.split(/[;|]/).map(part => part.trim()).filter(Boolean);
  const lookup = /^(?:rg|grep|git\s+grep|Get-Process|Select-String)\s/i;
  const context = /^(?:Set-Location|Get-Content|Get-ChildItem|Select-Object|Sort-Object|Join-Path)\s|^\[System\.Diagnostics\.Process\]::GetCurrentProcess\(\)\.PriorityClass\s*=\s*arg$|^\$\w+\s*=\s*Join-Path\s/i;
  if (!parts.some(part => lookup.test(part)) || !parts.every(part => lookup.test(part) || context.test(part))) return "failed";
  return parts.length === 1 && /^(?:rg|grep|git\s+grep)\s/i.test(command) && !item.detail?.trim() ? "no-match" : "query-exit";
}
