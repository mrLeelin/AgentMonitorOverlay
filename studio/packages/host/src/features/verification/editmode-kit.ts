import { createHash } from "node:crypto";

// Shared source is compiled beside the isolated test only. The project owns all binding,
// offline dependencies and lifecycle code. Nothing here opens a business window by name.
export const EDITMODE_KIT_SOURCE = String.raw`
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;

namespace Amo.EditMode {
  internal sealed class PreviewEvidence {
    readonly string dir;
    readonly Action<string> log;
    readonly List<string> labels = new List<string>();
    int checks, bytes;
    bool failed, closed;

    internal PreviewEvidence(string path, Action<string> emit) {
      Require(!String.IsNullOrWhiteSpace(path) && Path.IsPathRooted(path) && Directory.Exists(path), "Missing AMO_UNITY_EVIDENCE_DIR");
      dir = path;
      log = emit;
    }
    static string Quote(string value) {
      var json = new StringBuilder("\"");
      foreach (char c in value) {
        if (c == '"' || c == '\\') json.Append('\\').Append(c);
        else if (c < ' ' || Char.IsSurrogate(c)) json.Append("\\u").Append(((int)c).ToString("x4"));
        else json.Append(c);
      }
      return json.Append('"').ToString();
    }
    internal static void Require(bool ok, string reason) {
      if (!ok) throw new InvalidOperationException(reason);
    }
    internal T Step<T>(Func<T> action) {
      Require(!failed && !closed, "Preview failed or closed");
      try { return action(); }
      catch { failed = true; throw; }
    }
    // A swallowed failed action or a teardown exception must not produce a successful receipt.
    internal void Run(Action test, Action release) {
      try {
        test();
        Require(!failed && labels.Count > 0 && checks > 0, "Incomplete preview evidence");
        if (labels.Count > 1)
          using (var stream = new FileStream(Path.Combine(dir, "screenshots.json"), FileMode.CreateNew))
          using (var writer = new StreamWriter(stream, new UTF8Encoding(false))) writer.Write("[" + String.Join(",", labels) + "]");
      } finally {
        closed = true;
        release();
      }
      log("AMO_UNITY_RUN_COMPLETE");
    }
    internal void Ready() { log("AMO_UNITY_RUN_READY"); }
    internal void Save(string label, byte[] png) {
      Require(labels.Count < 32 && !String.IsNullOrWhiteSpace(label) && label.Length <= 80, "Invalid screenshot step");
      foreach (char c in label) Require(c >= ' ', "Invalid screenshot label");
      Require(png != null && png.Length > 8 && png[0] == 137 && png[1] == 80 && png[2] == 78 && png[3] == 71, "Expected a rendered PNG");
      bytes += png.Length;
      Require(png.Length <= 32 * 1024 * 1024 && bytes <= 256 * 1024 * 1024, "Invalid PNG size");
      var folder = Directory.CreateDirectory(Path.Combine(dir, "frames"));
      var path = Path.Combine(folder.FullName, "frame-" + labels.Count.ToString("D4", CultureInfo.InvariantCulture) + ".png");
      using (var stream = new FileStream(path, FileMode.CreateNew)) stream.Write(png, 0, png.Length);
      labels.Add(Quote(label.Trim()));
    }
    internal void Check(int index, bool passed, string observed) {
      Step(() => {
        Require(index == checks + 1 && index <= 100 && !String.IsNullOrWhiteSpace(observed) && observed.Length <= 1800, "Invalid AMO assertion");
        checks++;
        log("AMO_UNITY_CHECK {\"index\":" + index + ",\"passed\":" + (passed ? "true" : "false") + ",\"observed\":" + Quote(observed) + "}");
        Require(passed, "Assertion failed: " + index + " " + observed);
        return passed;
      });
    }
  }
}

#if UNITY_EDITOR
namespace Amo.EditMode {
  using UnityEditor;
  using UnityEditor.SceneManagement;
  using UnityEngine;
  using UnityEngine.EventSystems;
  using UnityEngine.SceneManagement;
  using UnityEngine.UI;
  using static PreviewEvidence;

  public sealed class UiPreview {
    readonly PreviewEvidence report = new PreviewEvidence(Environment.GetEnvironmentVariable("AMO_UNITY_EVIDENCE_DIR"), Debug.Log);
    Scene scene;
    RenderTexture surface;
    string error;
    public Canvas Canvas { get; private set; }
    public Camera Camera { get; private set; }
    public EventSystem Events { get; private set; }
    UiPreview() {}

    public static void Run(int width, int height, Action<UiPreview> test) {
      var ui = new UiPreview();
      var previous = RenderTexture.active;
      Application.logMessageReceived += ui.OnLog;
      ui.report.Run(() => {
        ui.Open(width, height);
        ui.report.Ready();
        test(ui);
      }, () => {
        try {
          try {
            if (ui.scene.IsValid()) Require(EditorSceneManager.ClosePreviewScene(ui.scene), "Could not close preview scene");
          } finally {
            RenderTexture.active = previous;
            if (ui.surface) UnityEngine.Object.DestroyImmediate(ui.surface);
          }
          Require(ui.error == null, "Unity preview error: " + ui.error);
        } finally { Application.logMessageReceived -= ui.OnLog; }
      });
    }
    // ExecuteEvents logs exceptions raised by handlers. They still invalidate this test.
    void OnLog(string message, string stack, LogType type) {
      if (type == LogType.Exception || type == LogType.Error || type == LogType.Assert) error = error ?? message;
    }
    GameObject NewObject(string name) {
      var go = new GameObject(name, typeof(RectTransform));
      try { SceneManager.MoveGameObjectToScene(go, scene); return go; }
      catch { UnityEngine.Object.DestroyImmediate(go); throw; }
    }
    void Open(int width, int height) {
      Require(width > 0 && height > 0 && width <= SystemInfo.maxTextureSize && height <= SystemInfo.maxTextureSize, "Invalid preview size");
      scene = EditorSceneManager.NewPreviewScene();
      Require(scene.IsValid(), "Missing preview scene");
      surface = new RenderTexture(width, height, 24, RenderTextureFormat.ARGB32);
      Require(surface.Create(), "Cannot allocate preview texture");
      Camera = NewObject("Preview Camera").AddComponent<Camera>();
      Camera.enabled = false;
      Camera.scene = scene;
      Camera.targetTexture = surface;
      Camera.clearFlags = CameraClearFlags.SolidColor;
      Camera.backgroundColor = Color.black;
      Camera.orthographic = true;
      Camera.orthographicSize = height * 0.5f;
      Canvas = NewObject("Preview Canvas").AddComponent<Canvas>();
      Canvas.renderMode = RenderMode.ScreenSpaceCamera;
      Canvas.worldCamera = Camera;
      Canvas.planeDistance = 10;
      Canvas.gameObject.AddComponent<GraphicRaycaster>();
      Require(!EventSystem.current, "An unrelated EventSystem is active");
      var input = NewObject("Preview Events");
      input.SetActive(false);
      Events = input.AddComponent<EventSystem>();
      Events.runInEditMode = true;
      input.SetActive(true);
      Require(EventSystem.current == Events, "Preview EventSystem did not activate");
    }
    public GameObject Load(string path) {
      return report.Step(() => {
        var asset = AssetDatabase.LoadAssetAtPath<GameObject>(path);
        Require(asset && PrefabUtility.IsPartOfPrefabAsset(asset), "Missing Prefab: " + path);
        var go = (GameObject)PrefabUtility.InstantiatePrefab(asset, scene);
        go.transform.SetParent(Canvas.transform, false);
        return go;
      });
    }
    void Render() {
      UnityEngine.Canvas.ForceUpdateCanvases();
      Camera.Render();
    }
    public Color32[] Screenshot(string label) {
      return report.Step(() => {
        var previous = RenderTexture.active;
        var image = new Texture2D(surface.width, surface.height, TextureFormat.RGBA32, false);
        try {
          Render();
          RenderTexture.active = surface;
          image.ReadPixels(new Rect(0, 0, surface.width, surface.height), 0, 0, false);
          image.Apply(false);
          report.Save(label, image.EncodeToPNG());
          return image.GetPixels32();
        } finally {
          RenderTexture.active = previous;
          UnityEngine.Object.DestroyImmediate(image);
        }
      });
    }
    public static int ChangedPixels(Color32[] a, Color32[] b) {
      Require(a != null && b != null && a.Length > 0 && a.Length == b.Length, "Mismatched frames");
      int changed = 0;
      for (int i = 0; i < a.Length; i++)
        if (a[i].r != b[i].r || a[i].g != b[i].g || a[i].b != b[i].b || a[i].a != b[i].a) changed++;
      return changed;
    }
    RaycastResult Hit(RectTransform target, PointerEventData data) {
      // EditMode does not run every BaseRaycaster.OnEnable. Use the live canvas hierarchy,
      // including higher sorting layers and child canvases that may block the intended target.
      var hits = new List<RaycastResult>();
      foreach (var raycaster in Canvas.GetComponentsInChildren<GraphicRaycaster>())
        if (raycaster.enabled) raycaster.Raycast(data, hits);
      hits.Sort((a, b) => {
        int order = SortingLayer.GetLayerValueFromID(b.sortingLayer).CompareTo(SortingLayer.GetLayerValueFromID(a.sortingLayer));
        if (order == 0) order = b.sortingOrder.CompareTo(a.sortingOrder);
        if (order == 0) order = b.depth.CompareTo(a.depth);
        if (order == 0) order = a.distance.CompareTo(b.distance);
        return order == 0 ? a.index.CompareTo(b.index) : order;
      });
      Require(hits.Count > 0, "No UI hit at " + data.position);
      var first = hits[0];
      Require(first.gameObject.transform.IsChildOf(target), "UI blocked by " + first.gameObject.name);
      return first;
    }
    public string Click(RectTransform target) {
      return report.Step(() => {
        Require(target && target.IsChildOf(Canvas.transform) && target.gameObject.activeInHierarchy, "Missing or inactive preview target");
        Require(Events && EventSystem.current == Events, "Preview EventSystem is inactive");
        Render();
        var point = RectTransformUtility.WorldToScreenPoint(Camera, target.TransformPoint(target.rect.center));
        Require(point.x > 0 && point.y > 0 && point.x < surface.width && point.y < surface.height, "Target center outside preview");
        var data = new PointerEventData(Events) { position = point, pressPosition = point, pointerId = -1,
          button = PointerEventData.InputButton.Left, eligibleForClick = true, clickCount = 1 };
        data.pointerCurrentRaycast = data.pointerPressRaycast = Hit(target, data);
        var hit = data.pointerPressRaycast.gameObject;
        var observed = hit.name + " at " + point;
        var down = ExecuteEvents.GetEventHandler<IPointerDownHandler>(hit);
        var click = ExecuteEvents.GetEventHandler<IPointerClickHandler>(hit);
        // A ray may land on a child graphic, but a nested control or a down/up-only handler
        // cannot establish that the requested control received its click.
        Require(click && click == target.gameObject && (!down || down.transform.IsChildOf(target)), "Missing target click handler");
        data.pointerEnter = hit;
        ExecuteEvents.ExecuteHierarchy(hit, data, ExecuteEvents.pointerEnterHandler);
        if (down) Require(ExecuteEvents.Execute(down, data, ExecuteEvents.pointerDownHandler), "Pointer down not delivered");
        data.pointerPress = down ? down : click;
        data.rawPointerPress = hit;
        data.pointerClick = click;
        Render();
        data.pointerCurrentRaycast = Hit(target, data);
        ExecuteEvents.Execute(data.pointerPress, data, ExecuteEvents.pointerUpHandler);
        var release = ExecuteEvents.GetEventHandler<IPointerClickHandler>(data.pointerCurrentRaycast.gameObject);
        Require(click && click == release && data.pointerClick == click && data.eligibleForClick && error == null &&
          ExecuteEvents.Execute(click, data, ExecuteEvents.pointerClickHandler) && error == null, "Pointer click not delivered");
        return observed;
      });
    }
    public void Check(int index, bool passed, string observed) { report.Check(index, passed, observed); }
  }
}
#endif
`;

export const EDITMODE_KIT_VERSION = createHash("sha256").update(EDITMODE_KIT_SOURCE).digest("hex");

export const EDITMODE_KIT_EXAMPLE = `using Amo.EditMode;
using NUnit.Framework;
using UnityEngine.UI;

public class ToggleTests {
  [Test] public void ToggleChanges() {
    UiPreview.Run(1080, 1920, ui => {
      var root = ui.Load("Assets/YourPanel.prefab");
      var toggle = root.transform.Find("YourToggle").GetComponent<Toggle>();
      var initial = toggle.isOn;
      var before = ui.Screenshot("点击前");
      var hit = ui.Click(toggle.GetComponent<UnityEngine.RectTransform>());
      var changed = UiPreview.ChangedPixels(before, ui.Screenshot("点击后"));
      ui.Check(1, toggle.isOn != initial && changed > 0, hit + " isOn=" + initial + "->" + toggle.isOn + " changed=" + changed);
    });
  }
}`;
