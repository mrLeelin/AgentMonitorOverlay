import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it } from "vitest";
import { testDeclarations } from "../../core/unity-declaration.js";
import { screenshotLabels, testScreenshotPaths } from "../unity/screenshots.js";
import { readUnityChecks } from "../unity/shared-process.js";
import { EDITMODE_KIT_EXAMPLE, EDITMODE_KIT_SOURCE, EDITMODE_KIT_VERSION } from "./editmode-kit.js";
import { checkBackgroundSource } from "./editor-test.js";

it("ties the kit version to the exact projected source and provides one discoverable NUnit example", () => {
  expect(EDITMODE_KIT_VERSION).toBe(createHash("sha256").update(EDITMODE_KIT_SOURCE).digest("hex"));
  expect([...testDeclarations(EDITMODE_KIT_EXAMPLE, true)]).toEqual(["ToggleTests.ToggleChanges"]);
  expect([...testDeclarations(EDITMODE_KIT_SOURCE, true)]).toEqual([]);
  for (const source of [EDITMODE_KIT_SOURCE, EDITMODE_KIT_EXAMPLE]) checkBackgroundSource(source, "Kit.cs");
});

it("keeps rendering and hit testing in the preview, with no synthetic click or production writes", () => {
  expect(EDITMODE_KIT_SOURCE).toContain("PrefabUtility.InstantiatePrefab(asset, scene)");
  expect(EDITMODE_KIT_SOURCE).toContain("Camera.scene = scene");
  expect(EDITMODE_KIT_SOURCE).toMatch(/Require\(!EventSystem\.current,[\s\S]+Events\.runInEditMode = true;[\s\S]+Require\(EventSystem\.current == Events,/);
  expect(EDITMODE_KIT_SOURCE).toMatch(/Camera\.Render\(\)[\s\S]+image\.ReadPixels\([\s\S]+image\.EncodeToPNG\(\)/);
  expect(EDITMODE_KIT_SOURCE).toMatch(/raycaster\.Raycast\(data, hits\)[\s\S]+first\.gameObject\.transform\.IsChildOf\(target\)/);
  expect(EDITMODE_KIT_SOURCE).toMatch(/Hit\(target, data\)[\s\S]+pointerDownHandler[\s\S]+Hit\(target, data\)[\s\S]+pointerUpHandler[\s\S]+click == release[\s\S]+pointerClickHandler/);
  expect(EDITMODE_KIT_SOURCE).toContain("EditorSceneManager.ClosePreviewScene");
  expect(EDITMODE_KIT_SOURCE).not.toMatch(/\.onClick\.Invoke|PlayerPrefs|SaveAssets|SaveScene|SaveAsPrefabAsset|OpenScene|SetActiveScene/);
});

// Compile the shipped Click method unchanged. Test doubles control the ray and the event
// dispatch result, so this checks its failure paths without pretending to run Unity.
it.skipIf(process.platform !== "win32")("returns a click only after the intended handler receives a successful dispatch", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "amo-editmode-click-")));
  try {
    const method = EDITMODE_KIT_SOURCE.slice(EDITMODE_KIT_SOURCE.indexOf("public string Click("), EDITMODE_KIT_SOURCE.indexOf("public void Check("));
    const probe = String.raw`
using System;
using Amo.EditMode;

class IPointerClickHandler {}
class IPointerDownHandler {}
class PointerEventData {
  public PointerEventData(Probe events) {}
  public enum InputButton { Left }
  public InputButton button;
  public Probe pointerEnter, pointerPress, rawPointerPress, pointerClick;
  public RaycastResult pointerPressRaycast, pointerCurrentRaycast;
  public int pointerId, clickCount, position, pressPosition;
  public bool eligibleForClick;
}
class RaycastResult { public Probe gameObject; }
class RectTransform {
  public Probe gameObject;
  public bool IsChildOf(RectTransform target) { return true; }
  public RectTransform rect { get { return this; } }
  public int center, x = 10, y = 10;
  public int TransformPoint(int p) { return p; }
  public static implicit operator int(RectTransform t) { return t.x; }
  public static implicit operator bool(RectTransform t) { return t != null; }
}
class Probe {
  public static implicit operator bool(Probe t) { return t != null; }
  static void Require(bool ok, string reason) { PreviewEvidence.Require(ok, reason); }
  public Probe Canvas, Camera, surface, Events, EventSystem, current, RectTransformUtility, ExecuteEvents;
  public RectTransform transform;
  public string name, error;
  public int width = 50, height = 50, pointerEnterHandler, pointerDownHandler = 1, pointerUpHandler = 2, pointerClickHandler = 3;
  public bool activeInHierarchy = true;
  PreviewEvidence report;
  int clicks, hits;
  void Render() {}
  RectTransform WorldToScreenPoint(Probe camera, int point) { return transform; }
  RaycastResult Hit(RectTransform target, PointerEventData data) {
    if (++hits == 2 && name == "blocked") throw new InvalidOperationException("UI blocked");
    return new RaycastResult { gameObject = this };
  }
  Probe GetEventHandler<T>(Probe hit) {
    if (typeof(T) == typeof(IPointerDownHandler)) return this;
    if (name == "up-only" || (hits == 2 && name == "lost")) return null;
    if (name == "nested" || (hits == 2 && name == "changed")) return new Probe();
    return this;
  }
  void ExecuteHierarchy(Probe target, PointerEventData data, int handler) {}
  bool Execute(Probe target, PointerEventData data, int handler) {
    if (handler == pointerUpHandler && name == "cancelled") data.eligibleForClick = false;
    if (handler == pointerClickHandler) {
      clicks++;
      if (name == "exception") error = "callback failed";
      if (name == "undelivered") return false;
    }
    return true;
  }
  ${method}
  void Run(string mode) {
    name = mode;
    report = new PreviewEvidence(Environment.CurrentDirectory, Console.WriteLine);
    Canvas = Camera = surface = Events = EventSystem = current = RectTransformUtility = ExecuteEvents = this;
    transform = new RectTransform { gameObject = this };
    bool returned = false;
    try { Click(transform); returned = true; } catch (InvalidOperationException) {}
    if (returned != (name == "ok") || clicks != ((name == "ok" || name == "exception" || name == "undelivered") ? 1 : 0))
      throw new Exception(mode);
  }
  static void Main(string[] cases) { foreach (var mode in cases) new Probe().Run(mode); }
}`;
    writeFileSync(join(root, "Kit.cs"), EDITMODE_KIT_SOURCE);
    writeFileSync(join(root, "Probe.cs"), probe);
    const compiler = join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    const options = { cwd: root, windowsHide: true, timeout: 12000 };
    execFileSync(compiler, ["/nologo", "/noconfig", "/out:Probe.exe", "Kit.cs", "Probe.cs"], options);
    execFileSync(join(root, "Probe.exe"), ["ok", "up-only", "lost", "nested", "changed", "cancelled", "blocked", "undelivered", "exception"], options);
  } finally { removeTempDir(root); }
}, 30000);

// Exercise the actual C# reporter independently of the Unity renderer. Its fixture PNG is
// only for checking the host's file protocol and can never be reported as a Unity run.
it.skipIf(process.platform !== "win32")("round trips single and ordered screenshots and blocks false completion after failures or teardown", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "amo-editmode-kit-")));
  try {
    writeFileSync(join(root, "Kit.cs"), EDITMODE_KIT_SOURCE);
    writeFileSync(join(root, "Probe.cs"), String.raw`
using System;
using System.IO;
using Amo.EditMode;

class Probe {
  static readonly byte[] png = Convert.FromBase64String("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3xQAAAAASUVORK5CYII=");
  static void Main(string[] cases) {
    foreach (var name in cases) {
      string dir = Directory.CreateDirectory(name).FullName;
      int released = 0;
      var evidence = new PreviewEvidence(dir, text => {
        File.AppendAllText(Path.Combine(dir, "editor.log"), text + "\n");
        if (text == "AMO_UNITY_RUN_COMPLETE" && released != 1) throw new Exception("Early receipt");
      });
      bool failed = false;
      try {
        evidence.Run(() => {
          evidence.Ready();
          evidence.Step(() => { evidence.Save("open \"A\"", png); return true; });
          evidence.Check(1, true, "A\"B\\C\nD");
          if (name == "single") return;
          if (name == "exists") File.WriteAllText(Path.Combine(dir,"frames","frame-0001.png"), "original");
          try {
            evidence.Step(() => { evidence.Save(name == "bad-label" ? "x\ny" : "next", png); return true; });
            evidence.Check(name == "gap" ? 3 : 2, name != "failed", name == "long" ? new string('x', 1801) : "2");
          } catch (Exception) { /* Swallowing a failure must never produce a completion marker. */ }
        }, () => { released++; if (name == "cleanup") throw new InvalidOperationException("teardown"); });
      } catch (InvalidOperationException) { failed = true; }
      if (released != 1 || failed != (name != "single" && name != "group")) throw new Exception(name);
    }
  }
}`);
    const compiler = join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    const options = { cwd: root, windowsHide: true, timeout: 12000 };
    execFileSync(compiler, ["/nologo", "/noconfig", "/out:Probe.exe", "Kit.cs", "Probe.cs"], options);
    const failures = ["gap", "long", "bad-label", "exists", "failed", "cleanup"];
    execFileSync(join(root, "Probe.exe"), ["single", "group", ...failures], options);
    const single = join(root, "single"), group = join(root, "group");
    expect(screenshotLabels(single)).toBeUndefined();
    expect(await testScreenshotPaths(single, "ready")).toEqual([join(single, "frames", "frame-0000.png")]);
    expect(screenshotLabels(group)).toEqual(['open "A"', "next"]);
    expect(readdirSync(join(group, "frames"))).toEqual(["frame-0000.png", "frame-0001.png"]);
    expect(await testScreenshotPaths(group, "ready")).toHaveLength(2);
    const report = await readUnityChecks(join(group, "editor.log"), true, 2);
    expect(report.complete).toBe(true);
    expect(report.checks.map(c => c.observed)).toEqual(['A"B\\C\nD', "2"]);
    for (const name of failures) {
      const log = join(root, name, "editor.log");
      expect((await readUnityChecks(log, true, 2)).complete, name).toBe(false);
      expect(readFileSync(log, "utf8"), name).not.toContain("AMO_UNITY_RUN_COMPLETE");
    }
    expect(readFileSync(join(root, "exists", "frames", "frame-0001.png"), "utf8")).toBe("original");
    expect((await readUnityChecks(join(root, "failed", "editor.log"), true, 2)).checks[1]?.passed).toBe(false);
  } finally { removeTempDir(root); }
}, 30000);
