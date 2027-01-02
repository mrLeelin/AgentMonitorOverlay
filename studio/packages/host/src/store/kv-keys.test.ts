import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { KV_KEYS, kvPrefixes } from "./kv-keys.js";
import { EDITOR_STATE, RESOURCE_HISTORY, UNITY_RETENTION, UNITY_REVIEWS } from "./verification-keys.js";
import { ORDER_JOBS, TEAM_SETTINGS, ORDER_TREES, TEAM_BOARD, TEAM_CHAT } from "./work-order-keys.js";

// The kv table's list (kv-keys.ts) against the Host's sources: a key used that is not listed, or listed and no longer
// used, fails here. Keys are found as the features write them: a constant named …KEY… with a string, a string or a
// template's prefix handed to getKv / setKv / deleteKv, and a template's prefix in a key-making function
// (`fooKey = (id) => \`x:${id}\``) or in a local `const key = \`x:${…}\`` of a file that hands `key` to them.

const SRC = resolve(fileURLToPath(import.meta.url), "..", "..");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") && e.name !== "kv-keys.ts" ? [p] : [];
  });
}

function templatedKvKeys(path: string, text: string): string[] {
  // A local `key` counts only where it goes to the kv table (Codex's notices have keys of their own).
  const localKey = /\b(?:get|set|delete)Kv\(key\b/.test(text);
  return text.split("\n").flatMap((line) => {
    // This helper formats studio_bot_lead_acceptances.source_key. Scan real KV uses even in this file.
    const sqlSourceFormatter = path === "store/bot-leads.ts" && /^\s*export const botRequestSourceKey = \(/.test(line);
    const kvUsage = /\b(?:get|set|delete)Kv\(/.test(line) || (localKey && /\bconst key = /.test(line));
    const kvHelper = !sqlSourceFormatter && /\w+Key = \(|const by[A-Z]\w* = \(/.test(line);
    return kvUsage || kvHelper ? [...line.matchAll(/`([a-z][\w.:-]*[:.])\$\{/g)].map((match) => `${match[1]}*`) : [];
  });
}

/** Key (or prefix ending in `*`) → the files it is used in. */
function usedKeys(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const add = (key: string, file: string) => out.set(key, [...(out.get(key) ?? []), relative(SRC, file).replaceAll("\\", "/")]);
  for (const file of sources(SRC)) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/\b[A-Z_]*KEY[A-Z_]* = "([\w.:-]+)"/g)) add(m[1]!, file);
    for (const m of text.matchAll(/\b(?:get|set|delete)Kv\("([^"]+)"/g)) add(m[1]!, file);
    for (const key of templatedKvKeys(relative(SRC, file).replaceAll("\\", "/"), text)) add(key, file);
    // A named key can be passed directly or concatenated with a task/session id, regardless of its casing.
    const constants = new Map([...text.matchAll(/\bconst (\w+) = "([\w.:-]+)"/g)].map(m => [m[1], m[2]]));
    for (const m of text.matchAll(/\b(?:get|set|delete|list)Kv\((\w+)\s*[+,)]/g)) {
      const key = constants.get(m[1]);
      if (key) add(key, file);
    }
  }
  // The prefixes kv-keys.ts itself hands out (MCP_SESSION_PREFIX…), for the files that import them.
  const own = join(SRC, "store", "kv-keys.ts");
  for (const m of readFileSync(own, "utf8").matchAll(/export const \w+_PREFIX = "([^"]+)"/g)) add(`${m[1]}*`, own);
  return out;
}

// Constants named …KEY… that are not kv keys.
const NOT_KV = new Set(["DEEPSEEK_API_KEY", "deepseek-v4"]);

describe("kv keys", () => {
  const used = usedKeys();
  for (const k of NOT_KV) used.delete(k);
  const listed = (key: string) => KV_KEYS.find((k) => (key.endsWith("*") ? k.scope !== "global" && k.key === key.slice(0, -1) : k.key === key));

  it("lists every key the Host uses", () => {
    const missing = [...used].filter(([key]) => !listed(key)).map(([key, files]) => `${key} (${files.join(", ")})`);
    expect(missing).toEqual([]);
  });

  it("lists no key the Host no longer uses, once each", () => {
    const usedNames = new Set([...used.keys()].map((k) => k.replace(/\*$/, "")));
    expect(KV_KEYS.filter((k) => !usedNames.has(k.key)).map((k) => k.key)).toEqual([]);
    expect(new Set(KV_KEYS.map((k) => k.key)).size).toBe(KV_KEYS.length);
  });

  it("keeps each owner path live after a module moves", () => {
    // A feature may reference an exported key from the shared or a module-specific registry.
    const definitions = ["kv-keys", "work-order-keys", "verification-keys"].map(name => readFileSync(join(SRC, "store", name + ".ts"), "utf8")).join("\n");
    const constants = new Map([...definitions.matchAll(/export const (\w+_(?:PREFIX|KEY)) = "([^"]+)"/g)].map(match => [match[2], match[1]]));
    const stale = KV_KEYS.filter(({ key, owner }) => {
      const source = readFileSync(join(SRC, owner), "utf8");
      const prefix = constants.get(key);
      return !source.includes(key) && !(prefix && source.includes(prefix));
    });
    expect(stale).toEqual([]);
  });

  it("keeps shared resource state out of task cleanup and retains legacy cleanup prefixes", () => {
    const grouped = [...ORDER_JOBS, ...TEAM_SETTINGS, ...ORDER_TREES, ...TEAM_BOARD, ...TEAM_CHAT, ...RESOURCE_HISTORY, ...EDITOR_STATE, ...UNITY_RETENTION, ...UNITY_REVIEWS];
    const operations=new Set(["plane-board-return:","plane-report-submit:","plane-report-reopen:","plane-intake-at:",
      "plane-delivery-target:","plane-delivery-push:","plane-delivery-repair:"]);
    expect(grouped).toHaveLength(33+operations.size);
    expect(new Set(ORDER_JOBS.filter(item=>item.scope==="operation").map(item=>item.key))).toEqual(operations);
    expect(KV_KEYS.find(item=>item.key==="session.independent:")?.scope).toBe("operation");
    expect(UNITY_REVIEWS).toContainEqual(expect.objectContaining({ key: "unity.acceptance.editor-events", module: "unity", scope: "global" }));
    expect(TEAM_SETTINGS.map(k => k.key)).toContain("settings:team-board-badge");
    expect(KV_KEYS.filter(k => k.module === "teamPlatform").map(k => k.key)).toEqual(
      [...TEAM_SETTINGS, ...ORDER_JOBS, ...ORDER_TREES, ...TEAM_BOARD, ...TEAM_CHAT].map(k => k.key));
    expect(KV_KEYS.filter(k => k.module === "unity").map(k => k.key)).toEqual(
      [...UNITY_RETENTION, ...UNITY_REVIEWS, ...EDITOR_STATE].map(k => k.key));
    for (const key of RESOURCE_HISTORY) expect(KV_KEYS.find(k => k.key === key.key)?.module).toBeUndefined();
    expect([...TEAM_SETTINGS, ...ORDER_JOBS].map(item => item.key)).not.toContain("plane-unity.runs");
    expect(UNITY_REVIEWS.map(k => k.key)).toEqual(["unity.acceptance.placements", "unity.acceptance.baselines", "unity.acceptance.editor-events", "unity.acceptance.self-test", "plane-unity.runs", "unity.acceptance.storage", "unity.acceptance.settings", "unity.acceptance.standby", "unity.acceptance.paused", "unity.acceptance.snapshots"]);
    expect(UNITY_RETENTION.map(k => k.key)).toEqual(["settings:unity-frame-retention-days"]);
    const scoped = new Set([
      "plane-bot.writeback-retry:", "plane-bot.writeback-attempt:", "plane-bot.original-review:",
      "plane-bot.shared-unity:", "plane-bot.shared-tree:", "plane-bot.self-test:", "editor-receipts:",
    ]);
    const task = kvPrefixes("task");
    expect(new Set(grouped.filter(item => item.scope === "task").map(item => item.key))).toEqual(scoped);
    for (const item of grouped) {
      expect(item.scope).toBe(scoped.has(item.key) ? "task" : operations.has(item.key) ? "operation" : "global");
      expect(task.includes(item.key)).toBe(scoped.has(item.key));
    }
    expect(task).toEqual(expect.arrayContaining(["editor-receipts:", "plane-bot.shared-unity:", "plane-bot.shared-tree:", "remote.review-comments:"]));
    expect(kvPrefixes("session")).toEqual(expect.arrayContaining(["subsession-setup:", "orchestration.evidenceReads:"]));
    expect(task).not.toContain("orchestration.evidenceReads:");
  });

  it("recognizes the SQL source formatter without dropping real KV calls or other key helpers", () => {
    const sqlFormatter = 'export const botRequestSourceKey = (id: Id): string => `request:${id}`;';
    const actualKv = 'store.getKv(`request:${id}`);';
    expect(templatedKvKeys("store/bot-leads.ts", sqlFormatter)).toEqual([]);
    expect(templatedKvKeys("store/bot-leads.ts", `${sqlFormatter}\n${actualKv}`)).toEqual(["request:*"]);
    expect(templatedKvKeys("features/another/service.ts", sqlFormatter)).toEqual(["request:*"]);
  });
});
