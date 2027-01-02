import { expect, it, vi } from "vitest";
import { editModeAssembly } from "../verification/editor-test.js";
import { integrationCommit } from "./plane-original-review-git.js";

const { exec } = vi.hoisted(() => ({ exec: vi.fn<(cmd: string, args: string[], options: { input?: string }) => string>() }));
vi.mock("node:child_process", async original => ({ ...await original<typeof import("node:child_process")>(), execFileSync: exec }));
vi.mock("../repository/review-repository.js", async original => ({
  ...await original<typeof import("../repository/review-repository.js")>(), reviewRoot: () => "repo",
}));

const dir = "Assets/Tests", id = "ab23".repeat(8), candidate = "c".repeat(40), target = "d".repeat(40);
const name = editModeAssembly(dir + "/AmoEditMode/OrderTests.cs");
const miss = () => { throw Object.assign(new Error("no matches"), { status: 1 }); };

// The only change is the isolated assembly. The production reference can be inherited from the target.
function integrate(file: string, json: string, editor = true, metadata = true) {
  const assembly = dir + (editor ? "/AmoEditMode/" + name : "/Play") + ".asmdef";
  exec.mockReset().mockImplementation((_cmd, args, options) => {
    if (args.includes("diff")) return assembly + "\0";
    if (args.includes("-IzF")) return miss();
    if (!args.includes("--no-replace-objects")) throw new Error("unexpected Git operation");
    if (args.includes("cat-file") && args.at(-1) === candidate + ":" + file) return json;
    if (!args.includes("grep") || !args.includes(candidate)) throw new Error("unexpected Git query");
    if (args.includes("^guid:")) return metadata ? candidate + ":" + assembly + ".meta\0guid:\t" + id.toUpperCase() + "\r\n" : miss();
    if (args.includes(":(icase)*.asmref") && args.includes(":(icase)*.asmdef")) {
      if (!/\.asm(ref|def)$/i.test(file)) return miss();
      const patterns = options.input!.trim().toLowerCase().split("\n");
      return patterns.some(s => json.toLowerCase().includes(s)) ? candidate + ":" + file + "\0" : miss();
    }
    if (args.includes("*.prefab")) return file.endsWith(".prefab") ? candidate + ":" + file + "\0" : miss();
    throw new Error("unexpected Git query");
  });
  return integrationCommit("repo", target, candidate, [dir]);
}

it("rejects decoded GUIDs in production asmref and asmdef files, including escaped field names and digits", () => {
  expect(() => integrate("Assets/UI.asmref", '{"reference":"GUID\\u003a' + id + '"}')).toThrow(/测试程序集.*UI\.asmref/);
  expect(() => integrate("Assets/UI.ASMREF", '{"refere\\u006ece":"\\u0047UID:' + id + '"}')).toThrow(/测试程序集.*UI\.ASMREF/);
  expect(() => integrate("Assets/Core.asmdef", '{"references":["Other","GUID:\\u0061' + id.slice(1) + '"]}', false)).toThrow(/测试程序集.*Core\.asmdef/);
  expect(() => integrate("Assets/Core.asmdef", '{"references":["guid:' + id.toUpperCase() + '"]}')).toThrow(/测试程序集.*Core\.asmdef/);
});

it("checks decoded assembly names even without metadata, and keeps serialized asset checks", () => {
  expect(() => integrate("Assets/UI.asmref", '{"reference":"\\u0041' + name.slice(1) + '"}', true, false)).toThrow(/测试程序集.*UI\.asmref/);
  expect(() => integrate("Assets/UI.asmdef", JSON.stringify({ references: [name] }))).toThrow(/测试程序集.*UI\.asmdef/);
  expect(() => integrate("Assets/UI.prefab", "sprite: {guid: " + id + "}")).toThrow(/测试资源.*UI\.prefab/);
});

it("does not treat comments, unrelated fields, other IDs or isolated references as production links", () => {
  const data = { rootNamespace: "GUID:" + id, references: [name + ".Other", "GUID:" + "b".repeat(32)] };
  expect(integrate("Assets/UI.asmdef", "\uFEFF// GUID:" + id + "\n" + JSON.stringify(data))).toBe(target);
  expect(integrate(dir + "/Probe.asmref", '{"reference":"GUID\\u003a' + id + '"}')).toBe(target);
  expect(() => integrate("Assets/UI.asmref", '{"reference":"GUID\\u003a' + id)).toThrow(/JSON.*UI\.asmref/);
});
