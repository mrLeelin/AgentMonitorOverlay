import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync, readdirSync, symlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it } from "vitest";
import { kitId, kitMatches, kitReceipt, kitVersion, prepareKit, verifyKit } from "./acceptance-kit.js";
import { sequenceEditorEnv, validateSequenceIndex } from "./shared-sequence.js";
import { readUnityChecks } from "./shared-process.js";
import unity from "../../plugins/packages/unity.js";

const windows = it.skipIf(process.platform !== "win32");
const root = () => realpathSync(mkdtempSync(join(tmpdir(), "amo-external-kit-")));

windows("installs once across concurrent requests, checks the bytes and recovers damage without overwriting a different version", async () => {
  const dir = root();
  try {
    const [a,b] = await Promise.all([prepareKit(dir), prepareKit(dir)]);
    expect(a).toEqual(b);
    expect(kitMatches(dir, a.digest)).toBe(true);
    expect(a.id).toBe(kitId);
    const when = statSync(a.dll, { bigint: true }).mtimeNs;
    const base = dirname(dirname(a.dll));
    expect(readdirSync(base)).toEqual([kitId]);
    const prior = join(base, "previous");
    mkdirSync(prior);
    writeFileSync(join(prior, "preserve"), "older installation");
    mkdirSync(join(base, ".building-abandoned"));
    expect(await prepareKit(dir)).toEqual(a);
    expect(statSync(a.dll, { bigint: true }).mtimeNs).toBe(when);
    writeFileSync(a.dll, "invalid");
    expect(kitMatches(dir, a.digest)).toBe(false);
    await expect(verifyKit(a)).rejects.toThrow();
    const fixed = await prepareKit(dir);
    await verifyKit(fixed);
    expect(readdirSync(base).some(x => x.startsWith("quarantine-"))).toBe(true);
    expect(readFileSync(join(prior, "preserve"), "utf8")).toBe("older installation");
  } finally { removeTempDir(dir); }
}, 30000);

windows("refuses a cache junction and never writes through it", async () => {
  const dir = root();
  try {
    mkdirSync(join(dir, "other"));
    symlinkSync(join(dir,"other"), join(dir,"test-framework"), "junction");
    await expect(prepareKit(dir)).rejects.toThrow();
    expect(readdirSync(join(dir,"other"))).toEqual([]);
  } finally { removeTempDir(dir); }
});

// A real .NET process supplies the same adapter callbacks as a compatible test. No Unity project is needed.
windows("loads the external library in a separate process, checks two samples, pointer loss, teardown, version, commit and method", async () => {
  const dir = root();
  try {
    const kit = await prepareKit(dir);
    const harness = join(dir, "Adapter.cs");
    const code = String.raw`
using System;
using System.IO;
using System.Reflection;
class Adapter {
  static int Main(string[] args) {
    var a = Assembly.LoadFrom(Environment.GetEnvironmentVariable("AMO_UNITY_KIT_DLL"));
    var t = a.GetType("Amo.Unity.Test.Session", true);
    var log = Path.Combine(Environment.GetEnvironmentVariable("AMO_UNITY_EVIDENCE_DIR"), "editor.log");
    int released = 0;
    var s = (IDisposable)Activator.CreateInstance(t, args[0], new Action<string>(text => File.AppendAllText(log, text + "\n")), new Action(() => released++));
    using (s) {
      try {
        t.GetMethod("Probe").Invoke(s, new object[]{357.5,531.5,args[1]=="lost"?0.0:357.5,531.5});
        double x=0, y=0; bool held=false; int count=0;
        var gesture = (System.Collections.IEnumerator)t.GetMethod("Gesture").Invoke(s, new object[]{12.0,24.0,20.0,36.0,2,
          new Action<double,double,bool>((px,py,down) => { x=px; y=py; held=down; count++; }),
          new Func<double>(()=>x), new Func<double>(()=>y), new Func<bool>(()=>held), new Func<bool>(()=>x==12&&y==24&&held)});
        while(gesture.MoveNext()) {}
        if(x!=20 || y!=36 || held || count!=5) return 4;
        var png = Convert.FromBase64String("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3xQAAAAASUVORK5CYII=");
        for (int i=0;i<2;i++) {
          if (args[1]=="pictures") t.GetMethod("Screenshot").Invoke(s, new object[]{i==0?"open":"refresh", png});
          else t.GetMethod("Frame").Invoke(s, new object[]{30 + 4*i, png});
          t.GetMethod("Check").Invoke(s, new object[]{i+1,true,i==0?"A\"B":"C\nD"});
        }
        t.GetMethod("Complete").Invoke(s, null);
      } catch (TargetInvocationException e) {
        if (args[1]!="lost" || !e.InnerException.Message.Contains("pointer")) throw;
      }
    }
    return released == 1 ? 0 : 3;
  }
}`;
    writeFileSync(harness, code);
    const compiler = join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    execFileSync(compiler, ["/nologo", "/noconfig", "/out:Adapter.exe", harness], { cwd: dir, windowsHide: true });
    const reply = unity.handlers["unity.planRun"]({ automated: true, hasBuildTarget: false, method: "playmode" });
    if (!reply.ok) throw new Error("Missing PlayMode");
    expect(reply.recipe.framework).toBe(kitVersion);
    const method = "Game.Tests.Main";
    for (const id of ["ok", "lost", "pictures"]) {
      const result = join(dir, id);
      mkdirSync(result);
      const env = sequenceEditorEnv(result, { runId: id, commit: "candidate", method: "UnityTests.PlayMode." + method, kit, recipe: reply.recipe });
      expect(await kitReceipt(result, kit, id, "candidate", method, false)).toBe(false);
      await expect(kitReceipt(result, kit, id, "candidate", method, true)).rejects.toThrow();
      const mono = process.env.AMO_TEST_UNITY_MONO;
      const adapter = join(dir, "Adapter.exe");
      execFileSync(mono || adapter, [...(mono ? [adapter] : []), method, id], { cwd: dir, env, windowsHide: true, timeout: 12000 });
      if (id === "lost") {
        await expect(kitReceipt(result, kit, id, "candidate", method, false)).rejects.toThrow();
        continue;
      }
      expect(await kitReceipt(result, kit, id, "candidate", method, true)).toBe(true);
      for (const bad of [["stale", "candidate", method], [id, "old", method], [id, "candidate", "Other"]])
        await expect(kitReceipt(result, kit, bad[0]!, bad[1]!, bad[2]!, true)).rejects.toThrow();
      if (id === "pictures") {
        expect(JSON.parse(readFileSync(join(result, "screenshots.json"), "utf8"))).toEqual(["open", "refresh"]);
        expect(readdirSync(result)).not.toContain("frame-index.tsv");
        expect(readdirSync(join(result, "frames"))).toEqual(["frame-0000.png", "frame-0001.png"]);
      } else expect(validateSequenceIndex(readFileSync(join(result,"frame-index.tsv"), "utf8"))).toBe(2);
      const checks = await readUnityChecks(join(result,"editor.log"), true, 2);
      expect(checks.complete).toBe(true);
      expect(checks.checks.map(x => x.observed)).toEqual(['A"B',"C\nD"]);
    }
    expect(sequenceEditorEnv(dir, { commit: "base" }, { AMO_UNITY_KIT_DLL: "stale" })).not.toHaveProperty("AMO_UNITY_KIT_DLL");
  } finally { removeTempDir(dir); }
}, 30000);
