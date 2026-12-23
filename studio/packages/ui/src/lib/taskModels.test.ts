import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ModelProfile, ProfileChoices, Session } from "@amo-studio/protocol";
import { exampleSessions } from "@amo-studio/testkit";
import { taskModelBadges, taskModelSessions } from "./task-models.js";
import { TaskModels } from "./TaskModels.js";
import { FastToggle } from "../chat/pickers.js";

const session = (id: string, patch: Partial<Session> = {}): Session => ({ ...exampleSessions[0]!, id, profileId: "p", runtime: "claude", kind: "main", createdAt: "2026-11-16T00:00:00Z", archivedAt: null, options: {}, ...patch });
const profile: ModelProfile = { id: "p", label: "Claude 渠道", runtime: "claude", provider: null, model: null };
const offered: ProfileChoices = { profileId: "p", permissions: [], defaultPermission: "ask", source: "cli", models: [{ id: "default", label: "默认（Opus 5.5）", efforts: [], isDefault: true }, { id: "sonnet", label: "Sonnet", efforts: [] }] };
const choices = new Map([["p", offered]]);

describe("task model sessions", () => {
  it("uses the oldest live root main and ignores launched mains, archived mains, and branches", () => {
    const old = session("old");
    const next = session("next", { createdAt: "2026-11-16T01:00:00Z" });
    const delegated = session("delegated", { startedBy: "old", status: "running" });
    const branch = session("branch", { kind: "sub", status: "running" });
    const archived = session("archived", { archivedAt: "2026-11-16T02:00:00Z" });
    const input = [delegated, old, branch, archived, next];
    expect(taskModelSessions(input)).toEqual([old]);
    expect(input).toEqual([delegated, old, branch, archived, next]);
  });

  it("falls back to one live branch and resolves equal creation times consistently", () => {
    const fork = session("a", { kind: "fork" });
    const sub = session("b", { kind: "sub" });
    expect(taskModelSessions([fork, sub]).map((s) => s.id)).toEqual(["b"]);
    expect(taskModelSessions([sub, fork]).map((s) => s.id)).toEqual(["b"]);
  });

  it("falls back to the current launched main when no live root main remains", () => {
    const archivedRoot = session("root", { archivedAt: "2026-11-16T02:00:00Z" });
    const delegated = session("delegated", { startedBy: "root", createdAt: "2026-11-16T01:00:00Z" });
    expect(taskModelSessions([archivedRoot, delegated])).toEqual([delegated]);
  });

  it("shows one latest historical main, or a historical branch without any main", () => {
    const main = session("main", { archivedAt: "2026-11-16T02:00:00Z" });
    const branch = session("branch", { kind: "fork", archivedAt: "2026-11-16T02:00:00Z", createdAt: "2026-11-16T01:00:00Z" });
    expect(taskModelSessions([branch, main])).toEqual([main]);
    expect(taskModelSessions([branch])).toEqual([branch]);
    expect(taskModelSessions([])).toEqual([]);
  });
});

describe("task model badges", () => {
  const fastChoices = new Map([["p", { ...offered, defaultFast: true, models: [{ id: "one", label: "Model One", efforts: ["low", "high"], defaultEffort: "high", fast: { tier: "priority" }, isDefault: true }] }]]);

  it("uses the running root over an idle root, and the planned model over an old holder's history", () => {
    const plan = { profileId: "p", options: { model: "one", effort: "high", fast: true } };
    const running = session("active", { status: "running", createdAt: "2026-11-16T03:00:00Z", options: { model: "one", effort: "low", fast: false } });
    const archived = session("history", { archivedAt: "2026-11-16T02:00:00Z" });
    const shown = (sessions: Session[]) => taskModelBadges(sessions, [profile], fastChoices, plan)[0]!;
    expect(shown([session("older", { status: "idle" }), running])).toMatchObject({ effort: "低", fast: "关" });
    expect(shown([archived])).toMatchObject({ effort: "高", fast: "开", name: "Model One" });
    expect(shown([]).title).toContain("计划配置");
  });

  it("does not invent model settings on an unconfigured pending launch", () => {
    const planned = { profileId: "p", options: {} };
    const html = renderToStaticMarkup(createElement(TaskModels, { sessions: [], profiles: [profile], choices: fastChoices, planned }));
    expect(html).toContain("计划配置");
    expect(html).toContain("Claude 渠道");
    expect(html).toContain("默认型号");
    expect(html).toContain("思考 · 默认");
    expect(html).toContain("Fast 请求 · 默认");
    expect(html).not.toContain("Model One");
  });

  it("renders separate Fast states and retains the channel's billing warning", () => {
    const render = (value?: boolean) => renderToStaticMarkup(createElement(FastToggle, { fast: { tier: "priority", description: "额外计费" }, value, onChange: () => {} }));
    expect(render()).toContain("Fast 请求 · 默认");
    expect(render(false)).toContain("Fast 请求 · 关");
    expect(render(true)).toContain("Fast 请求 · 开");
    expect(render(true)).toContain("额外计费");
  });

  it("distinguishes an unselected request from explicit off, on, and unsupported without reading a later default", () => {
    const badge = (options: Session["options"]) => taskModelBadges([session("a", { options })], [profile], fastChoices)[0]!;
    expect(badge({})).toMatchObject({ effort: "默认", fast: "默认" });
    expect(badge({ fast: false }).fast).toBe("关");
    expect(badge({ fast: true }).title).toContain("服务端实际档位未知");
    expect(taskModelBadges([session("a")], [profile], choices)[0]).toMatchObject({ effort: "不支持", fast: "不支持" });
    expect(taskModelBadges([session("a", { runtime: "codex" })], [profile], choices)[0]).toMatchObject({ effort: "默认", fast: "默认" });
  });

  it("resolves default names and deduplicates a chosen default with an implicit default", () => {
    const badges = taskModelBadges([session("a"), session("b", { options: { model: "default" } })], [profile], choices);
    expect(badges).toHaveLength(1);
    expect(badges[0]).toMatchObject({ name: "Opus 5.5", channel: "Claude 渠道" });
  });

  it("keeps badges consistent with local Fast support without rewriting remote requests", () => {
    for (const runtime of ["dsh", "deepseek", "pi", "antigravity"] as const) {
      const channel = { ...profile, runtime };
      const options = { model: "one", fast: true };
      expect(taskModelBadges([session("local", { runtime, options })], [channel], fastChoices)[0]?.fast).toBe("不支持");
      expect(taskModelBadges([], [channel], new Map(), { profileId: "p", options })[0]?.fast).toBe("不支持");
      expect(taskModelBadges([session("copy", { runtime: "remote", options })], [channel], fastChoices)[0]?.fast).toBe("开");
    }
  });

  it("shows the root main model without adding models from launched sessions", () => {
    const another = { ...profile, id: "q", label: "另一个渠道" };
    const root = session("root", { options: { model: "sonnet" } });
    const delegated = session("delegated", { profileId: "q", startedBy: "root", options: { model: "sonnet" } });
    const badges = taskModelBadges([delegated, root], [profile, another], choices);
    expect(badges.map((b) => b.name)).toEqual(["Sonnet"]);
    expect(badges).toHaveLength(1);
  });

  it("keeps unknown explicit models instead of substituting the default, and uses the channel while choices load", () => {
    expect(taskModelBadges([session("a", { options: { model: "retired" } })], [profile], choices)[0]?.name).toBe("retired");
    expect(taskModelBadges([session("a", { options: { model: "custom" } })], [profile], new Map())[0]?.name).toBe("custom");
    expect(taskModelBadges([session("a")], [profile], new Map())[0]?.name).toBe("Claude 渠道");
    expect(taskModelBadges([], [profile], choices)).toEqual([]);
  });

  it("updates the visible model when session options change", () => {
    const before = session("a");
    expect(taskModelBadges([before], [profile], choices)[0]?.name).toBe("Opus 5.5");
    expect(taskModelBadges([{ ...before, options: { model: "sonnet" } }], [profile], choices)[0]?.name).toBe("Sonnet");
  });
});
