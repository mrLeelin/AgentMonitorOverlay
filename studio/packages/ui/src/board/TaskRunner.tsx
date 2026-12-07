import type { Session } from "@amo-studio/protocol";
import { useRunnerMotion } from "./runnerMotion.js";

/** Mixed-model tasks follow the newest running main session; a running branch is the fallback. */
export function taskRunnerSkin(sessions: readonly Session[]): "claude" | "gemini" | "deepseek" | "default" {
  const running = sessions.filter((s) => !s.archivedAt && s.status === "running");
  running.sort((a, b) => Number(b.kind === "main") - Number(a.kind === "main") || b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  const session = running[0];
  const model = session?.options.model?.trim();
  // Antigravity sessions using the CLI's Gemini default can omit the model ID.
  if (model ? /(?:^|\/)gemini(?:[-_.\s]|$)/i.test(model) : session?.runtime === "antigravity") return "gemini";
  if (session?.runtime === "dsh" || session?.runtime === "deepseek") return "deepseek";
  return session?.runtime === "claude" ? "claude" : "default";
}

export function TaskRunner({ sessions }: { sessions: readonly Session[] }) {
  const motion = useRunnerMotion();
  return <span className="card-runner" data-skin={taskRunnerSkin(sessions)} data-always-animate={motion === "on" ? "" : undefined} aria-hidden="true" />;
}
