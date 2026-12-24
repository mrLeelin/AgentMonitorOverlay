import { types } from "node:util";
import { z } from "zod";
import type { ExternalPackage, ExternalRequest, ExternalResult } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";

const KiB = 1024;
const maxDepth = 16;
const dangerous = new Set(["__proto__", "constructor", "prototype"]);
const unsafe = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff\ud800-\udfff]/u;
const version = /^(?:0|[1-9]\d{0,3})(?:\.(?:0|[1-9]\d{0,3})){2}$/;

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new HostError("bad_request", message);
}

export function compareVersions(left: string, right: string): number {
  check(typeof left === "string" && typeof right === "string" && version.test(left) && version.test(right), "插件版本应为三段 0 到 9999 的数字，不能有多余前导零。");
  const b = right.split(".");
  for (const [i, part] of left.split(".").entries()) {
    const delta = Number(part) - Number(b[i]);
    if (delta) return Math.sign(delta);
  }
  return 0;
}

// JSON.parse checks the grammar, but loses duplicate keys. Walk the original tokens
// iteratively, decoding only keys so escaped spellings compare equally.
function parseJson(source: string): unknown {
  let value: unknown;
  try { value = JSON.parse(source); }
  catch { throw new HostError("bad_request", "插件包不是有效的 JSON。"); }
  const stack: Set<string>[] = [];
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === "{" || c === "[") {
      check(stack.length < maxDepth, "插件包嵌套超过 16 层。");
      stack.push(new Set());
    } else if (c === "}" || c === "]") stack.pop();
    else if (c === '"') {
      const start = i++;
      while (source[i] !== '"') {
        if (source[i] === "\\") i++;
        i++;
      }
      let next = i + 1;
      while (next < source.length && /\s/.test(source[next]!)) next++;
      if (source[next] !== ":") continue;
      const key = JSON.parse(source.slice(start, i + 1)) as string;
      const keys = stack.at(-1)!;
      check(!dangerous.has(key) && !unsafe.test(key), "插件包包含危险字段名。");
      check(!keys.has(key), "插件包包含重复字段。");
      keys.add(key);
    }
  }
  return value;
}

function plain(max: number, empty = false, multiline = false) {
  return z.string().max(max).refine(s => (empty || !!s.trim()) && !unsafe.test(s) && (multiline || !/[\t\r\n\u2028\u2029]/.test(s)));
}
// Reject oversized lists before Zod can allocate one diagnostic per element.
function bounded<T extends z.ZodType>(item: T, max: number) {
  return z.preprocess(value => Array.isArray(value) && value.length > max ? null : value, z.array(item));
}
const local = z.string().regex(/^[a-z][a-z0-9]{0,15}$/).refine(id => !dangerous.has(id));
const label = plain(48);
const description = plain(180, false, true);
const action = z.strictObject({ id: local, label, description });
const field = z.strictObject({ id: local, label, default: plain(512, true, true) });
const permission = z.enum(["storage", "tasks.read", "tasks.create", "notifications.send", "tools", "events"]);
const unique = (items: string[]) => new Set(items).size === items.length;
const distinctIds = (items: { id: string }[]) => unique(items.map(item => item.id));
const manifest = z.strictObject({
  id: z.string().max(36).regex(/^[a-z][a-z0-9]{1,15}(\.[a-z][a-z0-9]{0,15}){1,3}$/)
    .refine(id => !/^(?:(?:amo|studio|internal)\.|com\.amo(?:\.|$))/.test(id) && !id.split(".").some(part => dangerous.has(part))),
  name: label, description, version: z.string().regex(version), apiVersion: z.literal(1), entry: z.literal("main.js"),
  permissions: bounded(permission, 6).refine(unique),
  contributes: z.strictObject({
    commands: bounded(action, 8).refine(distinctIds),
    tools: bounded(action, 8).refine(distinctIds),
    events: bounded(z.literal("tasks.changed"), 1),
    settings: bounded(field, 8).refine(distinctIds),
    sidebar: z.strictObject({ label }).optional(),
  }),
});
const packageSchema = z.strictObject({
  manifest,
  files: z.strictObject({ "main.js": z.string().refine(s => !!s.trim() && !unsafe.test(s) && Buffer.byteLength(s) <= 384 * KiB) }),
});

export function parseExternal(source: string): ExternalPackage {
  check(typeof source === "string" && source.length <= 512 * KiB && Buffer.byteLength(source) <= 512 * KiB, "插件包必须是最多 512 KiB 的 JSON 文本。");
  const parsed = packageSchema.safeParse(parseJson(source));
  // Only fixed schema paths are reported. Zod's messages may quote untrusted values.
  if (!parsed.success) throw new HostError("bad_request", "插件包字段缺失、未知或格式不正确：" + (parsed.error.issues[0]?.path.join(".") || "根对象"));
  const { permissions, contributes: c } = parsed.data.manifest;
  check(c.commands.length || c.tools.length || c.events.length || c.sidebar, "插件至少需要一个入口。");
  check(permissions.includes("tools") === !!c.tools.length && permissions.includes("events") === !!c.events.length, "工具和事件声明必须与权限一致。");
  return parsed.data;
}

const resultSchema = z.strictObject({
  text: plain(8192, true, true).optional(),
  view: z.strictObject({
    title: plain(100),
    rows: bounded(z.strictObject({ label: plain(64), value: plain(1024, true, true) }), 32),
  }).optional(),
  data: z.unknown().optional(),
  notification: plain(240).optional(),
  task: z.strictObject({ title: plain(160) }).optional(),
});

// Copy only enumerable JSON data descriptors. Stringifying the original object
// could call plugin accessors or toJSON. Charge bytes during traversal to bound
// repeated references as well as deeply nested or cyclic data.
function copyResult(value: unknown): unknown {
  let remaining = 64 * KiB;
  const invalid = "插件返回值必须是安全的纯 JSON 数据。";
  function charge(bytes: number) {
    remaining -= bytes;
    check(remaining >= 0, "插件返回值超过 64 KiB。");
  }
  function scalar(item: string | number | boolean | null) {
    if (typeof item === "string") check(item.length <= remaining && !unsafe.test(item), invalid);
    charge(Buffer.byteLength(JSON.stringify(item)));
    return item;
  }
  function visit(item: unknown, depth: number): unknown {
    if (item === null || typeof item === "string" || typeof item === "boolean") return scalar(item);
    if (typeof item === "number" && Number.isFinite(item)) return scalar(item);
    check(typeof item === "object" && !types.isProxy(item), invalid);
    check(depth < maxDepth, "插件返回值嵌套超过 16 层。");
    const array = Array.isArray(item);
    const proto = Object.getPrototypeOf(item);
    check(array ? proto === Array.prototype : proto === Object.prototype || proto === null, invalid);
    charge(2);
    const keys = Reflect.ownKeys(item);
    if (array) check(keys.length === item.length + 1, invalid);
    const out: Record<string, unknown> = {};
    const list: unknown[] = [];
    let index = 0;
    for (const key of keys) {
      if (array && key === "length") continue;
      check(typeof key === "string" && !dangerous.has(key), invalid);
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      check(descriptor?.enumerable && Object.hasOwn(descriptor, "value"), invalid);
      if (index) charge(1);
      if (array) {
        check(key === String(index), invalid);
        list.push(visit(descriptor.value, depth + 1));
      } else {
        scalar(key);
        charge(1);
        out[key] = visit(descriptor.value, depth + 1);
      }
      index++;
    }
    return array ? list : out;
  }
  return visit(value, 0);
}

export function validateExternalResult(value: unknown, request: ExternalRequest): ExternalResult {
  const parsed = resultSchema.safeParse(copyResult(value));
  if (!parsed.success) throw new HostError("bad_request", "插件返回字段未知、格式错误或超长：" + (parsed.error.issues[0]?.path.join(".") || "根对象"));
  const result = parsed.data;
  const { kind, grants } = request;
  check(["command", "tool", "panel", "event"].includes(kind), "插件请求类型不正确。");
  const writable = kind === "command" || kind === "event";
  check(kind !== "event" || (result.text === undefined && !result.view), "事件只能返回数据或通知。");
  if (result.data !== undefined) {
    check(writable && grants.includes("storage"), "当前请求无权写入插件数据。");
    check(Buffer.byteLength(JSON.stringify(result.data)) <= 32 * KiB, "插件数据超过 32 KiB。");
  }
  check(!result.notification || (writable && grants.includes("notifications.send")), "当前请求无权发送通知。");
  check(!result.task || (kind === "command" && grants.includes("tasks.create")), "当前请求无权提议创建任务。");
  return result;
}
