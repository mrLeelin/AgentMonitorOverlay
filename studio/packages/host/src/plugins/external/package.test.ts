import { expect, it, vi } from "vitest";
import type { ExternalPackage, ExternalRequest } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { compareVersions, parseExternal, validateExternalResult } from "./package.js";

const action = { id: "show", label: "显示", description: "查看内容" };
const pkg: ExternalPackage = {
  manifest: {
    id: "demo.sample", name: "示例", description: "隔离测试", version: "1.0.0", apiVersion: 1, entry: "main.js",
    permissions: [],
    contributes: { commands: [action], tools: [], settings: [], events: [] },
  },
  files: { "main.js": 'throw new Error("private-script: {} \\"")' },
};
const source = JSON.stringify(pkg);
const change = (fields: object) => JSON.stringify({ ...pkg, manifest: { ...pkg.manifest, ...fields } });
const contributes = (fields: object) => change({ contributes: { ...pkg.manifest.contributes, ...fields } });
const request: ExternalRequest = {
  kind: "command", id: "show", input: "", settings: {},
  grants: ["storage", "tasks.create", "notifications.send", "tools", "events"],
};
const read = { text: "ok", view: { title: "面板", rows: [{ label: "标签", value: "" }] } };
const write = { data: { nested: [1, null, false, "😀"] }, notification: "提示" };
const task = { title: "提案" };

it("reads script text without evaluating it and accepts independent entry types", () => {
  expect(parseExternal(source)).toEqual(pkg);
  const fields = { commands: [], tools: [action], events: ["tasks.changed"], settings: [{ id: "color", label: "颜色", default: "" }] };
  const all = change({ permissions: ["tools", "events"], contributes: fields });
  expect(parseExternal(all)).toEqual(JSON.parse(all));
  expect(parseExternal(contributes({ commands: [], sidebar: { label: "面板" } })).manifest.contributes.sidebar).toEqual({ label: "面板" });
});

it("rejects malformed, ambiguous, dangerous or unexpected fields without echoing content", () => {
  for (const input of [
    source.slice(0, -1), source.replace('"manifest":', '"manifest":null,"manifest":'),
    source.replace('"name":', '"n\\u0061me" \n :false,"name":'),
    source.replace('"label":', '"label":null,"label":'), source.replace('"name":', '"__pr\\u006fto__":{},"name":'),
    change({ constructor: null }), change({ prototype: {} }), change({ unknown: 0 }),
    JSON.stringify({ ...pkg, files: { ...pkg.files, "../main.js": "bad" } }), change({ apiVersion: 2 }), change({ entry: "../main.js" }),
    change({ name: "隐藏\u202e" }), change({ description: "a\u0000" }), change({ name: "\ud800" }),
    change({ name: "a".repeat(49) }), change({ description: "x".repeat(181) }),
    contributes({ commands: [] }), contributes({ tools: undefined }), contributes({ sidebar: { label: "x", extra: 1 } }),
    contributes({ commands: [action, action] }), contributes({ tools: [action] }), contributes({ events: ["tasks.changed"] }),
    change({ permissions: ["tools"] }), change({ permissions: ["events"] }), change({ permissions: ["storage", "storage"] }),
    change({ permissions: ["secret"] }), contributes({ commands: [{ ...action, id: "Bad" }] }),
    contributes({ settings: [{ id: "constructor", label: "x", default: "" }] }),
    contributes({ settings: [{ id: "color", label: "x", default: "x".repeat(513) }] }),
    contributes({ commands: Array.from({ length: 9 }, (_, i) => ({ ...action, id: "a" + i })) }),
    "[".repeat(10000) + "]".repeat(10000),
  ]) {
    expect(() => parseExternal(input)).toThrow(HostError);
    expect(() => parseExternal(input)).not.toThrow(/private-script/);
  }
});

it("reserves namespaces and compares canonical numeric versions", () => {
  for (const id of ["a.b", "a1", "amo.x", "studio.x", "internal.x", "com.amo", "com.amo.x", "xx.a.b.c.d", "xx.a_b", "ab." + "x".repeat(16) + "." + "y".repeat(16) + ".a"]) {
    expect(() => parseExternal(change({ id }))).toThrow(HostError);
  }
  for (const version of ["0.1", "1.2.3.4", "1.02.3", "10000.0.0", "1.0.0-beta", "-1.2.3"]) {
    expect(() => compareVersions(version, "1.0.0")).toThrow(HostError);
    expect(() => parseExternal(change({ version }))).toThrow(HostError);
  }
  expect(compareVersions("0.10.0", "0.9.9999")).toBe(1);
  expect(compareVersions("1.2.3", "1.2.4")).toBe(-1);
  expect(compareVersions("0.0.0", "0.0.0")).toBe(0);
});

it("counts package, script, data and result in UTF-8 bytes including JSON punctuation", () => {
  const script = "中".repeat(128 * 1024);
  const withScript = (js: string) => JSON.stringify({ ...pkg, files: { "main.js": js } });
  const full = withScript(script) + " ".repeat(512 * 1024 - Buffer.byteLength(withScript(script)));
  expect(parseExternal(full).files["main.js"]).toBe(script);
  expect(() => parseExternal(full + " ")).toThrow(HostError);
  expect(() => parseExternal(withScript(script + "a"))).toThrow(HostError);
  const data = "中".repeat((32768 - 2) / 3);
  expect(validateExternalResult({ data }, request)).toEqual({ data });
  expect(() => validateExternalResult({ data: data + "a" }, request)).toThrow(HostError);
  const rows = Array.from({ length: 21 }, () => ({ label: "a", value: "中".repeat(1024) }));
  const result = { view: { title: "a", rows }, text: "" };
  result.text = "a".repeat(65536 - Buffer.byteLength(JSON.stringify(result)));
  expect(validateExternalResult(result, request)).toEqual(result);
  expect(() => validateExternalResult({ ...result, text: result.text + "a" }, request)).toThrow(HostError);
});

it("limits effects by both request type and granted permissions", () => {
  const all = { ...read, ...write, task };
  expect(validateExternalResult(all, request)).toEqual(all);
  for (const kind of ["command", "panel", "tool", "event"] as const) {
    const req = { ...request, kind };
    expect(validateExternalResult({}, req)).toEqual({});
    const permitted = kind === "event" ? write : read;
    expect(validateExternalResult(permitted, req)).toEqual(permitted);
    const forbidden = kind === "command" ? {} : kind === "event" ? { ...read, task } : { ...write, task };
    for (const [key, value] of Object.entries(forbidden)) expect(() => validateExternalResult({ [key]: value }, req)).toThrow(HostError);
  }
  for (const [key, grant] of [["notification", "notifications.send"], ["task", "tasks.create"], ["data", "storage"]] as const) {
    expect(() => validateExternalResult({ [key]: all[key] }, { ...request, grants: request.grants.filter(g => g !== grant) })).toThrow(HostError);
  }
  expect(() => validateExternalResult({ data: null }, { ...request, grants: [] })).toThrow(HostError);
});

it("rejects non-JSON objects without calling plugin code and enforces nested text limits", () => {
  const trap = vi.fn(() => "private-data");
  const cycle: unknown[] = [];
  cycle.push(cycle);
  for (const value of [
    null, [], { private: "private-data" }, { data: cycle }, { data: new Date() }, { data: [Infinity] }, { data: 1n },
    { data: [, 1] }, { data: undefined }, { data: JSON.parse('{"__proto__":1}') }, { data: { constructor: 1 } },
    { data: { toJSON: trap } }, Object.defineProperty({}, "text", { enumerable: true, get: trap }), new Proxy({}, { get: trap }),
    { text: "x".repeat(8193) }, { text: "\u2067" }, { notification: "x".repeat(241) }, { task: { title: "x".repeat(161) } },
    { task: { title: "x", id: 1 } }, { view: { title: "x".repeat(101), rows: [] } },
    ...[Array(33).fill(read.view.rows[0]), [{ label: "x".repeat(65), value: "" }], [{ label: "x", value: "x".repeat(1025) }],
      [{ label: "x", value: "", html: true }]].map(rows => ({ view: { title: "x", rows } })),
  ]) {
    expect(() => validateExternalResult(value, request)).toThrow(HostError);
    expect(() => validateExternalResult(value, request)).not.toThrow(/private-data/);
  }
  expect(trap).not.toHaveBeenCalled();
});
