import { botCanSeeProject, recordedFileEdits, type Task, type WorkHit, type WorkQuery } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import type { Outcomes } from "./outcomes.js";
import type { BotPractices } from "./practices.js";
import { HostError } from "../../core/shared.js";

type SearchHost = FeatureHost<"bots" | "orchestration"> & {
  outcomes: Pick<Outcomes, "searchable" | "preview">;
  practices: Pick<BotPractices, "searchRules">;
};

// Do not persist snippets. Resolve scope before reading source content, including on every jump.
export function workSearch(host: SearchHost, raw: Record<string, unknown>) {
  const q = raw as unknown as WorkQuery;
  if (typeof q.text !== "string" || q.text.length > 200 || !q.text.trim()) throw new HostError("bad_request", "请填写 1 至 200 个字符。");
  const needle = q.text.trim().toLowerCase();
  const { store } = host;
  const hostBots = new Map(host.bots.list().map(b => [b.id, b]));
  const bots = [...hostBots.values()].filter(b => !q.botId || q.botId === b.id);
  const projects = store.listWorkspaces().filter(w => !w.archivedAt && w.builtin !== "common" && (!q.workspaceId || w.id === q.workspaceId) &&
    (!q.botId || bots.some(b => botCanSeeProject(b, w))));
  const allowed = new Map(projects.map(w => [w.id, w]));
  const tasks = new Map<string, Task>();
  const hits: WorkHit[] = [];
  let source: WorkHit | undefined;
  const linked = new Map<string, string>();
  function record(row: Omit<WorkHit, "snippet">, text: string, choice = "", preview?: () => { image?: string; text?: string }) {
    const at = text.toLowerCase().indexOf(needle);
    if (at < 0) return;
    const snippet = text.slice(Math.max(0, at - 50), at + needle.length + 100);
    if (row.taskId && row.kind !== "成果" && !linked.has(row.taskId)) linked.set(row.taskId, snippet);
    if (q.kind && q.kind !== row.kind || q.choice && q.choice !== choice || q.since && row.at < q.since || q.until && row.at > q.until) return;
    const hit = { ...row, snippet };
    hits.push(hit);
    if (q.open === row.id) {
      try {
        const media = preview?.();
        source = { ...hit, detail: text + (media?.text ? "\n\n" + media.text : ""), image: media?.image };
      } catch (error) {
        if (!(error instanceof HostError)) throw error;
      }
    }
  }
  for (const t of store.listTasks()) {
    const w = allowed.get(t.workspaceId);
    if (!w || t.archivedAt || t.remote || t.botId || t.topicId && store.getTopic(t.topicId)?.archivedAt) continue;
    const ids = [t.holderBot?.id, ...(t.capabilityBots ?? []).map(b => b.id)].filter(Boolean);
    if (q.botId && !ids.includes(q.botId) || ids.length && !ids.every(id => hostBots.get(id!) && botCanSeeProject(hostBots.get(id!)!, w))) continue;
    tasks.set(t.id, t);
    record({ kind: "任务", id: "task/" + t.id, taskId: t.id, title: t.title, project: w.name, at: t.updatedAt, version: t.id.slice(-8) }, [t.title, t.description].join("\n"));
  }
  const sessions = new Map<string,Pick<WorkHit,"taskId"|"topicId"|"sessionId"|"project"|"title">>();
  const candidates = store.db.prepare(`SELECT id FROM items WHERE session_id = ? AND
    (type IN ('user','agent') OR type = 'tool' AND instr(body, '"files"')) AND instr(lower(body), ?) > 0`);
  for (const s of store.listSessions()) {
    if (s.archivedAt || s.runtime === "remote") continue;
    const t = s.taskId ? tasks.get(s.taskId) : undefined;
    const topic = !s.taskId && !q.botId && s.topicId ? store.getTopic(s.topicId) : undefined;
    // A topic may span multiple projects. Its membership alone does not scope a session's messages or edits.
    if (topic && q.workspaceId && (s.workspaceId !== q.workspaceId || !topic.workspaceIds.includes(s.workspaceId))) continue;
    if (t ? t.workspaceId !== s.workspaceId : !topic || topic.archivedAt || !topic.workspaceIds.length ||
        !topic.workspaceIds.some(id => allowed.has(id)) || topic.workspaceIds.some(id => !store.getWorkspace(id) || store.getWorkspace(id)?.archivedAt)) continue;
    const common = { taskId:t?.id, topicId:topic?.id, sessionId:s.id, title:(t?.title ?? topic?.title) + " · " + s.title,
      project:t ? allowed.get(t.workspaceId)!.name : topic!.workspaceIds.map(id => store.getWorkspace(id)!.name).join("、") };
    sessions.set(s.id,common);
    record({ ...common, kind: "会话", id: "session/" + s.id, version: s.id.slice(-8), at: s.updatedAt }, s.title);
    for (const row of candidates.iterate(s.id, JSON.stringify(needle).slice(1,-1)) as Iterable<{ id: string }>) {
      const item = store.getItem(row.id);
      if (!item || item.sessionId !== s.id) continue;
      const info = { ...common, at: item.createdAt, version: "消息 #" + item.seq };
      if (item.type === "user" || item.type === "agent") record({ ...info, id: "item/" + row.id, kind: "会话" }, item.type === "user" ? item.text : item.markdown);
      for (const [i, f] of recordedFileEdits(item).entries()) record({ ...info, title: f.path + " · " + common.title, kind: "文件变更", id: "file/" + item.id + "/" + i }, [f.path, f.diff].join("\n"));
    }
  }
  for (const d of store.listDecisions()) {
    const owner = sessions.get(d.sessionId);
    if (owner && d.state !== "withdrawn" && (d.taskId ? d.taskId === owner.taskId : d.topicId === owner.topicId))
      record({ ...owner, kind:"决定", id:"decision/" + d.id, at:d.answeredAt ?? d.createdAt, version:d.id.slice(-8) }, [d.question,d.detail,d.answer].join("\n"));
  }
  for (const t of tasks.values()) {
    const project = allowed.get(t.workspaceId)!.name;
    if (t.holderBot && !linked.has(t.id)) {
      try {
        const original = host.bots.work.original(t.holderBot.id,t.id);
        record({ kind:"会话",id:"original/"+t.id,taskId:t.id,title:t.title,project,at:t.createdAt,version:"原始委托" },original.text);
      } catch (err) { if (!(err instanceof HostError)) throw err; }
    }
    for (const [i, r] of host.orchestration.results(t.id).entries()) {
      if (r.submittedByBotId && !botAllowed(r.submittedByBotId, t.workspaceId)) continue;
      record({ kind: "成果", id: "result/" + r.id, taskId: t.id, project, title: t.title, at: r.createdAt, version: "交付 " + (i+1) + " · " + r.id.slice(-8) }, [r.summary, r.verification].join("\n"));
    }
    const latest = new Set<string>();
    for (const {path, version:v} of host.outcomes.searchable(t.id,t.workspaceId,id => botAllowed(id,t.workspaceId))) {
      const newest = !v.decision && !latest.has(path);
      if (!v.decision) latest.add(path);
      const choice = v.selected ? "已选用" : v.decision === "reject" ? "已否决" : v.decision ? "曾选用" : "未选用";
      record({ kind: "成果", id: "version/" + v.id, taskId: t.id, project, title: path + " · " + t.title, at: v.at,
        version: [choice, v.view?.tab, v.decision ? "选稿" : newest ? "最新交付" : "历史交付", v.id.slice(-8)].filter(Boolean).join(" · ") },
        [path, t.title, v.view?.tab, v.reason, v.keep, linked.has(t.id) && "同任务命中 · " + linked.get(t.id)].filter(Boolean).join("\n"), choice,
        () => host.outcomes.preview({ taskId: t.id, versionId: v.id }));
    }
  }
  function botAllowed(id: string, workspaceId: string) {
    const bot = hostBots.get(id), project = allowed.get(workspaceId);
    return !!bot && !!project && botCanSeeProject(bot, project);
  }
  if (!q.kind || q.kind === "经验") for (const b of bots) {
    for (const w of projects) if (!w.builtin && botCanSeeProject(b, w)) {
      for (const rule of host.practices.searchRules(b.id, w.id)) record({ kind: "经验", id: [b.id,w.id,rule.id].join("/"), project: w.name,
        title: b.name + " · " + rule.source, version: "v" + (rule.history.length+1) + (rule.enabled ? " · 启用" : " · 停用"), at: rule.at }, rule.text);
    }
    for (const l of host.bots.previewLessons(b.id)) {
      if (l.unavailable || l.taskId && !tasks.has(l.taskId) || !l.workspaceIds?.length || !l.workspaceIds.every(w => botAllowed(b.id, w))) continue;
      record({ kind: "经验", id: "lesson/" + l.id, project: l.workspaceIds.map(w => allowed.get(w)!.name).join("、"), taskId: l.taskId,
        title: b.name + " · " + (l.taskTitle ?? "经验"), at: l.updatedAt, version: l.id.slice(-8) }, l.text);
    }
  }
  hits.sort((a,b) => b.at.localeCompare(a.at));
  const start = Number.isSafeInteger(q.offset) ? Math.max(0, q.offset!) : 0;
  const t = q.open && q.parentId && tasks.get(q.parentId);
  const parent: WorkHit | undefined = t && !source ? { kind:"任务",id:"task/"+t.id,taskId:t.id,title:t.title,project:allowed.get(t.workspaceId)!.name,at:t.updatedAt,version:t.id.slice(-8),snippet:"" } : undefined;
  return { total: hits.length, hits: hits.slice(start, start + 50), source, parent };
}
