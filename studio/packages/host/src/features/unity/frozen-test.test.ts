import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import { reviewGit } from "../repository/review-repository.js";
import { preflightFrozenTest } from "./frozen-test.js";

it("uses the frozen entry, refuses missing adapters and methods, and scopes extra tests to the target project", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-frozen-entry-"));
  const git = (...args: string[]) => reviewGit(root, ["-c","user.name=Fixture","-c","user.email=fixture@example.test","-c","commit.gpgsign=false",...args]).trim();
  const path = "Game/Assets/Tests/Example.cs", test = "Game.Tests.Scene.Open";
  const freeze = () => { git("add", "."); git("commit", "-qm", "snapshot"); return git("rev-parse", "HEAD"); };
  try {
    git("init", "-q");
    mkdirSync(join(root, "Game/Assets/Tests"), { recursive: true });
    writeFileSync(join(root, path), "namespace Game { namespace Tests { class Scene { public void Open(){} } class Wrong { void Closed(){} } } } // AMO_UNITY_KIT_DLL");
    writeFileSync(join(root, "Other.cs"), 'const string x = "AMO_UNITY_KIT_DLL"; class Other { public void Extra(){} }');
    const base = freeze();
    writeFileSync(join(root, "Game/Assets/Tests/Adapter.cs"), 'namespace Fixture; class Other { const string x = "AMO_UNITY_KIT_DLL"; public void Extra(){} /* void Comment(){} */ }');
    const definition = join(root, "Game/Assets/Tests/Fixture.asmdef");
    writeFileSync(definition, '{"name":"Fixture"}');
    const next = freeze();
    writeFileSync(definition, '{"name":""}');
    const invalidAssembly = freeze();
    writeFileSync(join(root, path), "class Scene {}");
    const broken = freeze();
    await expect(preflightFrozenTest(root,base,"Game",test,path,true)).rejects.toThrow(/加载入口/);
    await expect(preflightFrozenTest(root,base,"Game",test,path,false,["Fixture.Other.Extra"])).rejects.toThrow(/附加用例/);
    await expect(preflightFrozenTest(root,next,"Game",test,path,true,["Fixture.Other.Extra"])).resolves.toBeUndefined();
    await expect(preflightFrozenTest(root,next,"Game",test,path,false,["Wrong.Other.Extra","Fixture.Other.Comment","Game.Tests.Scene.Closed"])).rejects.toThrow(/Wrong.Other.Extra、Fixture.Other.Comment、Game.Tests.Scene.Closed/);
    await expect(preflightFrozenTest(root,invalidAssembly,"Game",test,path)).rejects.toThrow(/程序集/);
    await expect(preflightFrozenTest(root,base,"Game",test,"Game/Assets/Missing.cs")).rejects.toThrow(/缺少文件/);
    await expect(preflightFrozenTest(root,broken,"Game",test,path,true)).rejects.toThrow(/方法声明/);
    await expect(preflightFrozenTest(root,next,"Game",test,"Game/Assets/../Other.cs")).rejects.toThrow(/工程内/);
    expect(git("status","--porcelain")).toBe("");
  } finally { removeTempDir(root); }
}, 20000);
