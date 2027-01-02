import { expect, it, vi } from "vitest";
import { git } from "../repository/git.js";
import { editModeAssembly } from "../verification/editor-test.js";
import { unityFixturePlan } from "./unity-fixtures.js";

vi.mock("../repository/git.js", () => ({ git: vi.fn() }));
vi.mock("../unityproject/unity-layout.js", () => ({ resolveUnityLayout: () => ({ root: "repo", directory: "Game" }) }));
vi.mock("./plane-original-review-git.js", () => ({
  fixturePolicy: () => ({ fixturePaths: [dir, spare], source: "manifest",
    ownership: [dir, spare].map(p => ({ path: p.slice("Game/".length), meta: p.slice("Game/".length) + ".meta" })) }),
}));

const dir = "Game/Assets/Client/Tests", spare = "Game/Assets/Other/Tests", base = "a".repeat(40);
const edit = { commit: "b".repeat(40), file: dir + "/AmoEditMode/OrderTests.cs", method: "Bag.Show", editMode: true as const,
  title: "验证道具说明", frozenRef: "refs/amo/plane-review/id/abc" };
const play = { commit: "c".repeat(40), file: dir + "/Play/Probe.cs", method: "Lobby.Open", title: "登录" };
const next = { ...play, commit: "d".repeat(40), method: "Lobby.Close", title: "访客退出" };
const extra = { ...play, commit: "e".repeat(40), method: "Lobby.Extra" };

function objects(pin = edit.commit, last = extra, contents: string[] | Error = []) {
  const files = new Map<string, Record<string, string>>();
  for (const row of [play, next, last]) files.set(row.commit, {
    [dir + "/Other.asmdef"]: '{"name":"Empty"}',
    [dir + "/Play/Probe.asmdef"]: '{"name":"Client.Play"}',
    [row.file]: "class Lobby { [UnityTest] public IEnumerator " + row.method.split(".")[1] + "() {} }",
    [dir + "/Play/Nested/Other.asmref"]: "{}",
    [dir + "/Play/Nested/OtherTests.cs"]: "class Wrong { [Test] public void Other() {} }",
  });
  const name = editModeAssembly(edit.file);
  files.set(edit.commit, {
    [dir + "/AmoEditMode/" + name + ".asmdef"]: JSON.stringify({ name, includePlatforms: ["Editor"] }),
    [edit.file]: "class Bag { [Test] public void Show() {} [Test] public void Hidden() {} }",
  });
  return vi.mocked(git).mockReset().mockImplementation(async (_root, [flag, ...args]) => {
    if (flag !== "--no-replace-objects") throw new Error("Read via an unchecked replacement object");
    if (args[0] === "rev-parse" && args[2] === edit.frozenRef + "^{commit}") return pin;
    if (args[0] === "ls-tree" && args[3] === "--name-only" && args[4] === base && args.includes(dir + "/") && args.includes(spare + "/")) {
      if (contents instanceof Error) throw contents;
      return contents.join("\0") + "\0";
    }
    if (args[0] === "ls-tree" && args[5] === dir)
      return Object.keys(files.get(args[3]!) ?? {}).map(p => "100644 blob abc\t" + p + "\0").join("");
    if (args[0] === "cat-file") {
      const [commit, path] = args[2]!.split(":");
      const blob = files.get(commit!)?.[path!];
      if (blob) return blob;
    }
    throw new Error("Unexpected fixture read");
  });
}

it("passes source facts to the model, prioritizes its requested mode and only scans three historical objects", async () => {
  const read = objects();
  const rows = [play, next, edit, extra];
  const plan = await unityFixturePlan("repo", base, base, undefined, rows, "editmode");
  expect(plan.recommendations).toMatchObject([
    { file: edit.file, method: edit.method, mode: "editmode", title: edit.title, recorded: true },
    { file: play.file, method: play.method, commit: play.commit, mode: "playmode", name: "Client.Play", recorded: true },
  ]);
  expect(plan).toMatchObject({ alternatives: [next] });
  expect(JSON.stringify(plan)).not.toContain(edit.frozenRef);
  expect(JSON.stringify(read.mock.calls)).not.toContain(extra.commit);
  const playPlan = await unityFixturePlan("repo", base, base, undefined, rows, "playmode");
  expect(playPlan.recommendations).toMatchObject([play, next]);
  const renamed = rows.map(row => ({ ...row, title: "与界面无关的标题" }));
  expect((await unityFixturePlan("repo", base, base, undefined, renamed)).recommendations.map(r => r.commit)).toEqual([play.commit, next.commit]);
});

it.each(["AmoEditMode", "AmoEditMode.meta", "amoEDITMODE.META"])("skips a fixture root occupied by %s on the target even with a different candidate", async path => {
  objects(edit.commit, extra, [dir + "/" + path]);
  const plan = await unityFixturePlan("repo", next.commit, base, play.commit);
  expect(plan).toMatchObject({ editModeFile: "Assets/Other/Tests/AmoEditMode/OrderTests.cs" });
  expect(plan).not.toHaveProperty("editModeBlocked");
});

it("only blocks new EditMode tests when every authorized destination is already occupied or unreadable", async () => {
  for (const input of [[dir + "/AmoEditMode.meta", spare + "/AmoEditMode"], new Error("unreadable target")]) {
    objects(edit.commit, extra, input);
    const plan = await unityFixturePlan("repo", base, base, undefined, [play], "playmode");
    expect(plan).toMatchObject({ editModeBlocked: expect.stringContaining(input instanceof Error ? "无法核对" : "已被占用"),
      recommendations: [play], fixturePaths: [dir, spare] });
    expect(plan).not.toHaveProperty("editModeFile");
    expect(plan).not.toHaveProperty("blocked");
  }
});

it("bypasses replacement objects for the target, private ref, each tree, assembly and test source", async () => {
  const read = objects();
  const plan = await unityFixturePlan("repo", base, base, undefined, [edit]);
  expect(plan).toMatchObject({ editModeFile: "Assets/Client/Tests/AmoEditMode/OrderTests.cs", recommendations: [{ method: edit.method }] });
  expect(read.mock.calls.map(([, args]) => args[1]).sort()).toEqual(["cat-file", "cat-file", "ls-tree", "ls-tree", "ls-tree", "rev-parse"]);
  for (const [, args] of read.mock.calls) expect(args[0]).toBe("--no-replace-objects");
});

it("rejects a changed private pin before reading its objects and continues to the next implementation", async () => {
  const read = objects(base);
  const plan = await unityFixturePlan("repo", base, base, undefined, [edit, play]);
  expect(plan).toMatchObject({ unreadableCommits: [edit.commit], recommendations: [play] });
  expect(JSON.stringify(read.mock.calls)).not.toContain(edit.commit);
  objects();
  const wrong = await unityFixturePlan("repo", base, base, undefined, [{ ...edit, method: "Bag.Unreported" }]);
  expect(wrong.recommendations).toEqual([]);
});

it("keeps the title and commit of another delivered implementation even when its entry point is identical", async () => {
  const other = { ...play, commit: extra.commit, title: "重开大厅" };
  objects(edit.commit, other);
  const plan = await unityFixturePlan("repo", base, base, undefined, [play, other, edit]);
  expect(plan).toMatchObject({ recommendations: [play, { commit: edit.commit }], alternatives: [other] });
});
