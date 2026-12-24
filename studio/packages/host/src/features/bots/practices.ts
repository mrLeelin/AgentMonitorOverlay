import { randomUUID } from "node:crypto";
import type { PracticeLibrary, Practice, ReturnCheck } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import { boundedText, HostError } from "../../core/shared.js";
import { obj } from "../../http/route.js";
import { assignmentFingerprint as fingerprint } from "./assignment.js";
import { readProjectNote } from "../botdata/files.js";
import { lessonConflicts, lessonKey, lessonLines, practiceKey } from "../botdata/lessons.js";

type Input = Record<string, unknown>;
const conflict = (message: string) => new HostError("conflict", message);
const id = (value: unknown) => boundedText(value, "编号", 200);
const stamp = () => new Date().toISOString();
const privateData = /(?:[a-z]:[\\/]|\\\\|(?:^|[\s(（])\/(?:[^\s/]+\/)*[^\s/]+|https?:\/\/|att-[a-f0-9-]{20,}|(?:密码|密钥|凭据|令牌|token|api[_ -]?key|password|secret)\s*[:=：]|Bearer\s+|sk-[a-z0-9_-]{12,})/iu;

export class BotPractices {
  constructor(private host: FeatureHost<"bots" | "orchestration">) {}
  private get store() { return this.host.store; }
  private rows<T>(key: string): T[] { return JSON.parse(this.store.getKv(key)?.value ?? "[]"); }
  private workspace(workspaceId: string) {
    const w = this.store.getWorkspace(workspaceId);
    if (!w || w.archivedAt || w.builtin) throw conflict("请选择可用的本机执行项目。");
    return w;
  }
  private scope(raw: Input) {
    const w = this.workspace(id(raw.workspaceId));
    const bot = this.host.bots.bot(id(raw.botId));
    this.host.bots.work.assertProject(bot.id, w.id);
    return { w, bot };
  }

  searchRules(botId: string, workspaceId: string) {
    this.scope({ botId, workspaceId });
    return this.rules(botId, workspaceId).rules;
  }
  private rules(botId: string, workspaceId: string) {
    const key = practiceKey(botId, workspaceId);
    const saved = this.rows<Practice>(key);
    const note = readProjectNote(this.host.bots.files(botId).folder, workspaceId) ?? null;
    const rules = saved.filter(r => r.personal || !r.enabled);
    let source = "原工程笔记";
    for (const line of note?.split(/\r?\n/) ?? []) {
      if (/^#{1,6}\s/.test(line)) { source = line.replace(/^#+\s*/, ""); continue; }
      const text = lessonLines(line)[0];
      if (!text || rules.some(r => !r.personal && r.enabled && r.text === text)) continue;
      const known = saved.find(r => !r.personal && r.enabled && r.text === text);
      rules.push(known ?? { id: fingerprint([botId, workspaceId, source, text]), source, text, enabled: true, personal: false, at: "", history: [] });
    }
    return { key, note, rules, revision: fingerprint([note, saved]) };
  }

  private candidates(botId: string, workspaceId: string) {
    const counts = new Map<string, ReturnCheck>();
    for (const task of this.store.listTasks()) {
      if (task.workspaceId !== workspaceId || task.holderBot?.id !== botId || task.remote || task.archivedAt || task.topicId && this.store.getTopic(task.topicId)?.archivedAt) continue;
      for (const r of this.host.orchestration.results(task.id)) {
        if (r.submittedByBotId && r.submittedByBotId !== botId) continue;
        const text = (r.userReview?.state === "returned" ? r.userReview.review : r.state === "returned" && r.reviewedBy ? r.review : "")?.trim();
        if (!text) continue;
        const key = lessonKey(text);
        const item = counts.get(key);
        if (item) item.count++;
        else counts.set(key, { text, count: 1, taskId: task.id });
      }
    }
    return [...counts.values()].filter(c => c.count >= 2);
  }

  library(raw: Input): PracticeLibrary {
    const { w, bot } = this.scope(raw);
    const { rules, revision } = this.rules(bot.id, w.id);
    const candidates = this.candidates(bot.id, w.id).filter(c => !rules.some(r => r.reason?.text === c.text));
    return { rules, revision, candidates };
  }

  copy(raw: Input) {
    const { w, bot } = this.scope(raw);
    const destination = this.workspace(id(raw.destination));
    if (w.id === destination.id) throw conflict("请选择另一个执行项目。");
    this.host.bots.work.assertProject(bot.id, destination.id);
    const source = this.rules(bot.id, w.id);
    const rule = source.rules.find(r => r.id === raw.id && !r.personal && r.enabled);
    if (!rule) throw conflict("只可复用已启用的项目经验。");
    const target = this.rules(bot.id, destination.id);
    const text = boundedText(raw.text, "脱敏后的检查项", 1500);
    if (privateData.test(text) || /[\\/\r\n]|密码|密钥|令牌|token|api[_ -]?key/iu.test(text) ||
      this.store.listWorkspaces().some(p => !p.builtin && p.name && text.toLowerCase().includes(p.name.toLowerCase())))
      throw conflict("请移除项目名称、路径和私有信息。");
    if (target.rules.some(r => r.enabled && lessonConflicts(r.text, text).length)) throw conflict("与目标项目已有经验冲突，请先核对目标项目。");
    const revision = fingerprint([bot.id, w.id, source.revision, rule.id, destination.id, destination.name, target.revision, text]);
    if (raw.revision !== undefined) {
      if (revision !== raw.revision) throw conflict("来源、目标经验或确认文字已变化，请重新预览。");
      this.practice({ botId: bot.id, workspaceId: destination.id, revision: target.revision, text, enabled: true, personal: false }, "跨项目确认");
    }
    return { destination: destination.name, text, revision, applied: raw.revision !== undefined };
  }

  practice(raw: Input, origin?: string) {
    const { w, bot } = this.scope(raw);
    const { key, rules, note, revision } = this.rules(bot.id, w.id);
    if (revision !== raw.revision) throw conflict("经验或工程笔记已变化，请重新打开。");
    const previous = rules.find(r => r.id === raw.id);
    if (raw.id && !previous) throw conflict("经验已变化。");
    const text = boundedText(raw.text, "经验", 1500);
    if (/[\r\n]/.test(text) || privateData.test(text) || lessonLines(text)[0] !== text || /^#+\s/.test(text)) throw conflict("请填写一条经验，去掉路径、凭据和列表前缀。");
    const personal = previous?.personal ?? raw.personal === true;
    const enabled = raw.enabled === true;
    const candidate = raw.candidate ? this.candidates(bot.id, w.id).find(c => c.text === obj(raw.candidate).text && c.taskId === obj(raw.candidate).taskId) : undefined;
    if (raw.candidate && !candidate) throw conflict("退回记录已变化。");
    const source = previous?.source ?? origin ?? (candidate ? "退回检查 · " + candidate.taskId.slice(-8) : personal ? "我的偏好" : "本人确认");
    const next: Practice = { id: previous?.id ?? randomUUID(), source, personal, enabled, text, at: stamp(), reason: previous?.reason ?? candidate,
      history: previous ? [{ text: previous.text, at: previous.at, enabled: previous.enabled }, ...previous.history] : [] };
    if (rules.some(r => r.id !== next.id && r.personal === personal && lessonKey(r.text) === lessonKey(text))) throw conflict("已经有相同内容的经验。");
    if (!personal) {
      const lines = note?.split(/\r?\n/) ?? [];
      const matches = previous?.enabled ? lines.flatMap((line, i) => lessonLines(line)[0] === previous.text ? [i] : []) : [];
      if (matches.length > 1) throw conflict("笔记有多处相同原文，请先在工程笔记中核对。");
      if (matches.length) lines.splice(matches[0]!, 1, ...(enabled ? ["- " + text] : []));
      else if (enabled) lines.push("", "## " + source, "- " + text);
      this.host.bots.saveProjectNote(bot.id, w.id, { expected: note, text: lines.join(note?.includes("\r\n") ? "\r\n" : "\n") });
    }
    this.store.setKv(key, JSON.stringify([next, ...rules.filter(r => r.id !== next.id)]));
    this.host.publish({type:"bot-files.changed",botId:bot.id});
    return this.library(raw);
  }
}
