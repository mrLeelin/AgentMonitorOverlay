#!/usr/bin/env node
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const limit = 512 * 1024;
const permissions = ["storage", "tasks.read", "tasks.create", "notifications.send", "tools", "events"];
const reserved = ["__proto__", "prototype", "constructor"];
const unsafe = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff\ud800-\udfff]/u;

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function read(dir, name, max) {
  const path = join(dir, name);
  const stat = lstatSync(path);
  check(stat.isFile() && stat.size <= max, name + " 必须是普通文件，最大 " + max + " 字节");
  const bytes = readFileSync(path);
  check(bytes.length <= max, name + " 过大");
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function parseManifest(source) {
  const manifest = JSON.parse(source);
  // JSON.parse 已验证语法，但会合并同名键。逐个对象对解码后的键去重。
  const stack = [];
  let lastString;
  for (const [token] of source.matchAll(/"(?:[^"\\]|\\.)*"|[{}:]/g)) {
    if (token === "{") stack.push(new Set());
    else if (token === "}") stack.pop();
    else if (token.startsWith('"')) lastString = token;
    else {
      const key = JSON.parse(lastString);
      const keys = stack.at(-1);
      check(!reserved.includes(key) && !keys.has(key), "危险或重复的键 " + key);
      keys.add(key);
    }
  }
  return manifest;
}

function shape(obj, keys, path) {
  check(obj && typeof obj === "object" && !Array.isArray(obj) &&
    keys.every(key => Object.hasOwn(obj, key)) && Object.keys(obj).length === keys.length,
    path + " 必须且只能包含 " + keys.join(", "));
}

function field(value, path, max = 48, empty = false, multiline = false) {
  check(typeof value === "string" && value.length <= max && (empty || value.trim()) &&
    !unsafe.test(value) && (multiline || !/[\t\r\n\u2028\u2029]/.test(value)), path + " 文本无效或超过 " + max + " 字符");
}

function choices(items, allowed, path) {
  check(Array.isArray(items) && items.every(item => allowed.includes(item)) &&
    new Set(items).size === items.length, path + " 必须是数组且不能有未知或重复项");
}

function validate(m) {
  shape(m, ["id", "name", "description", "version", "apiVersion", "entry", "permissions", "contributes"], "manifest");
  field(m.id, "id", 36);
  check(/^[a-z][a-z0-9]{1,15}(\.[a-z][a-z0-9]{0,15}){1,3}$/.test(m.id) &&
    !m.id.split(".").some(part => reserved.includes(part)) &&
    !/^(amo|studio|internal|com\.amo)(\.|$)/.test(m.id), "插件 id 无效或已保留");
  field(m.name, "name");
  field(m.description, "description", 180, false, true);
  field(m.version, "version", 14);
  check(/^(0|[1-9]\d{0,3})(\.(0|[1-9]\d{0,3})){2}$/.test(m.version), "版本须为三段规范数字");
  check(m.apiVersion === 1 && m.entry === "main.js", "仅支持 apiVersion 1 和 main.js");
  choices(m.permissions, permissions, "permissions");
  const c = m.contributes;
  const keys = ["commands", "tools", "events", "settings"];
  if (c && Object.hasOwn(c, "sidebar")) {
    keys.push("sidebar");
    shape(c.sidebar, ["label"], "sidebar");
    field(c.sidebar.label, "sidebar.label");
  }
  shape(c, keys, "contributes");
  choices(c.events, ["tasks.changed"], "events");
  for (const group of ["commands", "tools", "settings"]) {
    const items = c[group];
    check(Array.isArray(items) && items.length <= 8, group + " 必须是数组，最多 8 项");
    const seen = new Set();
    for (const item of items) {
      const setting = group === "settings";
      shape(item, ["id", "label", setting ? "default" : "description"], group);
      field(item.id, group + ".id", 16);
      check(/^[a-z][a-z0-9]{0,15}$/.test(item.id) && !reserved.includes(item.id) &&
        !seen.has(item.id), group + " 标识无效或重复");
      seen.add(item.id);
      field(item.label, group + ".label");
      if (setting) field(item.default, "settings.default", 512, true, true);
      else field(item.description, group + ".description", 180, false, true);
    }
  }
  for (const key of ["tools", "events"]) {
    check(m.permissions.includes(key) === Boolean(c[key].length), key + " 权限与声明不一致");
  }
  check(c.sidebar || c.commands.length || c.tools.length || c.events.length, "至少需要一个入口");
}

export function pack(dir, output, ...extra) {
  check(dir && !extra.length && output?.endsWith(".amoplugin"), "用法：node pack.mjs <插件目录> <输出.amoplugin>");
  check(lstatSync(dir).isDirectory(), "请输入普通目录");
  const names = readdirSync(dir);
  check(names.length === 2 && names.includes("manifest.json") && names.includes("main.js"),
    "目录必须且只能包含 manifest.json 和 main.js");
  check(resolve(realpathSync(dir)) !== resolve(realpathSync(dirname(output))), "输出应在插件目录之外");
  const manifest = parseManifest(read(dir, "manifest.json", limit));
  validate(manifest);
  const code = read(dir, "main.js", 384 * 1024);
  check(code.trim() && !unsafe.test(code), "main.js 为空或含不安全字符");
  const source = JSON.stringify({ manifest, files: { "main.js": code } });
  check(Buffer.byteLength(source) <= limit, "输出超过 512 KiB");
  writeFileSync(output, source, { flag: "wx" });
  return manifest;
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) try {
  const manifest = pack(...process.argv.slice(2));
  console.log("打包成功", manifest.id, manifest.version, process.argv[3]);
} catch (error) {
  console.error("打包失败", error.code === "EEXIST" ? "输出已存在，请更换文件名" : error.message);
  process.exitCode = 1;
}
