import type { SessionRuntime } from "@amo-studio/protocol";

export const supportsGoal = (runtime?: SessionRuntime) => runtime === "codex" || runtime === "claude" || runtime === "dsh";

/** The send button and pasted commands can bypass the slash menu. A bare command only arms the composer. */
export function goalCommand(text: string): string | null {
  const match = /^\s*\/goal(?:\s+|$)/i.exec(text);
  return match ? text.slice(match[0].length) : null;
}

export function goalObjective(text: string, runtime?: SessionRuntime): string {
  if (!supportsGoal(runtime)) throw new Error("这个模型尚未接入 Goal，请关闭 Goal 或换一个模型。");
  const objective = text.trim();
  if (!objective || [...objective].length > 4000) throw new Error("Goal 目标不能为空，且不能超过 4000 个字符（含引用内容）。");
  if (runtime === "claude" && /^(clear|off)$/i.test(objective)) throw new Error("clear 和 off 是 Claude 的清除命令，请填写具体目标。");
  return objective;
}
