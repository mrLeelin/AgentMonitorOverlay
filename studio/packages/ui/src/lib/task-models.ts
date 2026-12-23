import { inTurn, isLocalRuntime, supportsFast, type ModelProfile, type ProfileChoices, type Session, type Task } from "@amo-studio/protocol";
import { effortLabel, modelName, sessionModel } from "./choices.js";

export const RUNTIME_LETTERS: Record<Session["runtime"], string> = { claude: "C", codex: "G", dsh: "D", deepseek: "D", pi: "P", antigravity: "A", remote: "R" };

/** The task's root main session; launched sessions only stand in when no root main remains. */
export function taskModelSessions(sessions: readonly Session[]): Session[] {
  const newest = (list: readonly Session[]) => [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  const oldest = (list: readonly Session[]) => [...list].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const live = sessions.filter((s) => !s.archivedAt);
  const main = live.filter((s) => s.kind === "main");
  const current = (list: readonly Session[]) => newest(list).sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || Number(inTurn(b.status)) - Number(inTurn(a.status)));
  const rootMain = sessions.filter((s) => s.kind === "main" && !s.parentId && !s.startedBy);
  const liveRootMain = rootMain.filter((s) => !s.archivedAt);
  if (liveRootMain.length) {
    const roots = oldest(liveRootMain);
    return [roots.find(s => s.status === "running") ?? roots.find(s => inTurn(s.status)) ?? roots[0]!];
  }
  if (main.length) return [current(main)[0]!];
  if (live.length) return [current(live)[0]!];
  const historical = rootMain.length ? rootMain : sessions.filter((s) => s.kind === "main");
  return newest(historical.length ? historical : sessions).slice(0, 1);
}

type ModelSource = NonNullable<Task["plannedModel"]> & { runtime?: Session["runtime"]; archivedAt?: Session["archivedAt"] };

/** An archived session belongs to the previous holder. A planned launch takes precedence over that history. */
export function taskModelSource(sessions: readonly Session[], planned?: Task["plannedModel"]): ModelSource | undefined {
  const current = taskModelSessions(sessions)[0];
  return planned && (!current || current.archivedAt) ? planned : current;
}

export interface TaskModelBadge {
  name: string;
  channel: string;
  profile: ModelProfile | undefined;
  runtime?: Session["runtime"];
  effort: string;
  fast: "开" | "关" | "默认" | "不支持";
  title: string;
}

export function modelBadge(source: ModelSource, profiles: readonly ModelProfile[], choices?: ProfileChoices | null): TaskModelBadge {
  const { profileId, options } = source;
  const profile = profiles.find(p => p.id === profileId);
  const runtime = source.runtime ?? profile?.runtime;
  const channel = profile?.label ?? "未知渠道";
  // A channel can change engines after a session starts. Its new catalog can't describe that older engine.
  const offered = (source.runtime && profile && source.runtime !== profile.runtime) || (!source.runtime && !options.model) ? null : choices ?? null;
  const model = offered ? sessionModel(offered, options) : undefined;
  const name = modelName(model) ?? options.model ?? (source.runtime ? channel : "默认型号");
  const known = model && !offered?.effortsPending;
  const effort = options.effort ? effortLabel(options.effort) : known && !model.efforts.length ? "不支持" : "默认";
  // Same gate as the composer. A remote copy describes a request made on another Host.
  const unsupported = (isLocalRuntime(runtime) && !supportsFast(runtime)) || (known && !model.fast);
  const fast = unsupported ? "不支持" : options.fast === undefined ? "默认" : options.fast ? "开" : "关";
  const state = source.archivedAt ? "历史会话" : source.runtime ? "会话配置" : "计划配置";
  const title = [state, `渠道 · ${channel}`, `型号 · ${name === channel && !options.model ? "默认" : name}`, `思考 · ${effort}`,
    fast === "不支持" ? "当前型号不支持 Fast" : `Fast 请求 · ${fast}（服务端实际档位未知）`].join("\n");
  return { name, channel, profile, runtime, effort, fast, title };
}

export function taskModelBadges(sessions: readonly Session[], profiles: readonly ModelProfile[], choices: ReadonlyMap<string, ProfileChoices | null>, planned?: Task["plannedModel"]): TaskModelBadge[] {
  const source = taskModelSource(sessions, planned);
  return source ? [modelBadge(source, profiles, choices.get(source.profileId))] : [];
}
