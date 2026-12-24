import test from "node:test";
import assert from "node:assert/strict";
import { pack as build } from "./pack.mjs";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

const sdk = import.meta.dirname;
function fixture(t) {
  const root = mkdtempSync(join(sdk, ".sdk-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "source");
  mkdirSync(dir);
  const output = join(root, "test.amoplugin");
  function pack(source = dir, dest = output, success = false) {
    if (success) return build(source, dest);
    try { build(source, dest); } catch (error) { return error.message; }
    assert.fail("应拒绝打包");
  }
  return { root, dir, output, pack };
}

const example = name => join(sdk, "examples", name);
test("只打包源码，不执行，也不覆盖已有文件", t => {
  const { root, dir, output, pack } = fixture(t);
  const code = 'require("node:fs").writeFileSync(' + JSON.stringify(join(root, "executed")) + ',"yes"); throw Error()';
  writeFileSync(join(dir, "manifest.json"), readFileSync(join(example("tasks"), "manifest.json")));
  writeFileSync(join(dir, "main.js"), code);
  pack(dir, output, true);
  assert.equal(existsSync(join(root, "executed")), false);
  const source = readFileSync(output, "utf8");
  assert.deepEqual(JSON.parse(source).files, { "main.js": code });
  assert.match(pack(example("notebook")), /EEXIST/);
  assert.equal(readFileSync(output, "utf8"), source);
  pack(dir, join(dir, "out.amoplugin"));
  pack(dir, join(root, "out.zip"));
  writeFileSync(join(dir, "extra"), "");
  assert.match(pack(), /只能包含/);
});

test("严格校验清单、UTF-8 和字节限制", t => {
  const { dir, output, pack } = fixture(t);
  const file = join(dir, "manifest.json");
  const main = join(dir, "main.js");
  const valid = readFileSync(join(example("notebook"), "manifest.json"), "utf8");
  writeFileSync(main, "function activate(){return {}}");
  for (const invalid of [
    valid.replace('"label":', '"l\\u0061bel":"x","label":'),
    valid.replace('{', '{"__proto__":{},'),
    valid.replace('"commands":', '"extra":[],"commands":'),
    valid.replace("example.notebook", "com.amo.demo"),
    valid.replace("1.0.0", "01.0.0"),
    valid.replace('"tools"', '"events"'),
    valid.replace('"heading"', '"constructor"'),
    valid.replace('"save"', '"Bad"'),
    valid.replace("我的笔记", "x".repeat(513)),
    valid.replace('"apiVersion": 1', '"apiVersion": 2')
  ]) {
    assert.notEqual(invalid, valid);
    writeFileSync(file, invalid);
    pack();
    assert.equal(existsSync(output), false);
  }
  writeFileSync(file, valid);
  for (const code of ["", Buffer.from([255]), "字".repeat(131073), '"'.repeat(270000)]) {
    writeFileSync(main, code);
    pack();
    assert.equal(existsSync(output), false);
  }
  writeFileSync(main, "字".repeat(131072));
  pack(dir, output, true);
});

// 只运行随 SDK 提供的可信样例。每次新建上下文，状态仅经请求传入。
function load(t, name) {
  const { output, pack } = fixture(t);
  pack(example(name), output, true);
  const { manifest, files } = JSON.parse(readFileSync(output, "utf8"));
  assert.equal(manifest.id, "example." + name);
  const settings = Object.fromEntries(manifest.contributes.settings.map(s => [s.id, s.default]));
  return (kind, id, overrides = {}) => {
    const request = { kind, id, input: "", grants: manifest.permissions, settings, ...overrides };
    return JSON.parse(runInNewContext(files["main.js"] + "\nJSON.stringify(activate(request))", { request }, { timeout: 500 }));
  };
}

test("随手本连续保存、重载侧栏、只读工具和拒绝授权", t => {
  const call = load(t, "notebook");
  assert.deepEqual(call("command", "save", { grants: [] }), { text: "请授予存储权限。" });
  let data;
  for (const [count, note, title] of [[1, "晨会", "我的笔记"], [2, "复盘", "日志"]]) {
    const saved = call("command", "save", { input: note, data });
    assert.deepEqual(saved, { text: "已保存第 " + count + " 条笔记", data: { note, count } });
    data = saved.data;
    const state = count === 1 ? { data } : { data, settings: { heading: title } };
    assert.deepEqual(call("panel", "sidebar", state), { view: { title, rows: [
      { label: "内容", value: note }, { label: "保存次数", value: String(count) }
    ] } });
    assert.deepEqual(call("tool", "read", state), { text: title + "（保存 " + count + " 次）：" + note });
  }
});

test("任务助手只读摘要、创建提案和按授权通知", t => {
  const call = load(t, "tasks");
  assert.deepEqual(call("command", "list", { grants: [] }), { text: "请授予读取任务权限。" });
  assert.deepEqual(call("command", "propose", { grants: [] }), { text: "请授予创建任务权限。" });
  for (const [title, column, label] of [["设计", "todo", "待办"], ["核对", "doing", "进行中"], ["复核", "review", "待审阅"], ["交付", "done", "完成"]]) {
    const tasks = [{ title, column }];
    const result = { view: { title: "任务摘要（展示前 1 项）", rows: [{ label, value: title }] } };
    assert.deepEqual(call("panel", "sidebar", { tasks }), result);
    assert.deepEqual(call("command", "list", { tasks }), result);
    assert.deepEqual(call("command", "propose", { input: title }), { text: "请确认是否创建任务", task: { title } });
  }
  assert.deepEqual(call("event", "tasks.changed"), { notification: "工作区任务有变化" });
  assert.deepEqual(call("event", "tasks.changed", { grants: ["events"] }), {});
});
