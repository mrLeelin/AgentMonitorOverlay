// Compiled in Studio's private cache, never in the project. Only the frozen test's existing
// adapter may supply the real Unity input, rendering and teardown callbacks.
export const acceptanceSource = String.raw`
using System;
using System.Collections;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;

namespace Amo.Unity.Test {
  public sealed class Session : IDisposable {
    readonly Action<string> emit;
    readonly Action release;
    readonly string dir;
    readonly string receipt;
    readonly bool visual;
    readonly ArrayList screenshotLabels = new ArrayList();
    int checks, frames, firstFrame;
    bool failed, closed;

    static string Env(string key) {
      var value = Environment.GetEnvironmentVariable("AMO_UNITY_" + key);
      if (String.IsNullOrEmpty(value)) throw new InvalidOperationException(key);
      return value;
    }
    static string Quote(string value) {
      var result = new StringBuilder("\"");
      foreach (char c in value) {
        if (c == '"' || c == '\\') result.Append('\\').Append(c);
        else if (c < ' ') result.Append("\\u").Append(((int)c).ToString("x4"));
        else result.Append(c);
      }
      return result.Append('"').ToString();
    }
    static string Hash() {
      using (var sha = SHA256.Create())
      using (var stream = File.OpenRead(typeof(Session).Assembly.Location))
        return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
    }
    public Session(string fullName, Action<string> log, Action teardown) {
      if (log == null || teardown == null || fullName != Env("KIT_METHOD")) throw new InvalidOperationException("Test identity mismatch");
      var sha = Hash();
      if (sha != Env("KIT_SHA256")) throw new InvalidOperationException("Framework digest mismatch");
      dir = Env("EVIDENCE_DIR");
      receipt = String.Join("\n", "1", Env("RUN_ID"), Env("COMMIT"), fullName, Env("KIT_ID"), sha);
      visual = Env("KIT_MODE") == "sequence";
      emit = log;
      release = teardown;
      using (var s = new FileStream(Path.Combine(dir,"kit.started"), FileMode.CreateNew, FileAccess.Write))
      using (var w = new StreamWriter(s, new UTF8Encoding(false))) w.Write(receipt);
    }

    void Require(bool valid, string message) {
      if (closed || failed || !valid) { failed = true; throw new InvalidOperationException(message); }
    }
    // The adapter drives a virtual device and reads the actual state after Unity processes it.
    // A failed preflight cannot be swallowed and followed by a successful receipt.
    public void Pointer(double x, double y, bool held, double actualX, double actualY, bool actualHeld, double tolerance) {
      Require(tolerance >= 0 && tolerance <= 1 && Math.Abs(x - actualX) <= tolerance &&
        Math.Abs(y - actualY) <= tolerance && held == actualHeld, "Virtual pointer not delivered");
    }
    public void Probe(double x, double y, double actualX, double actualY) {
      Require(Math.Abs(x) > 1 && Math.Abs(y) > 1, "Use a nonzero control point");
      Pointer(x, y, false, actualX, actualY, false, 1);
    }
    // Only the project's existing adapter knows which virtual device its input system uses.
    // Send events through that device, wait for an actual update, then check the observed state.
    public IEnumerator Gesture(double fromX, double fromY, double toX, double toY, int moves,
      Action<double,double,bool> send, Func<double> readX, Func<double> readY, Func<bool> held, Func<bool> hit) {
      Require(moves >= 0 && moves <= 600 && (moves > 0 || (fromX == toX && fromY == toY)), "Invalid gesture");
      Require(Math.Abs(fromX) > 1 && Math.Abs(fromY) > 1, "Missing nonzero control point");
      bool pending = false;
      bool done = false;
      try {
        for (int i = -1; i <= moves + 1; i++) {
          double u = moves == 0 ? 0 : Math.Max(0, Math.Min(1, (double)i / moves));
          double x = fromX + (toX - fromX) * u, y = fromY + (toY - fromY) * u;
          bool down = i >= 0 && i <= moves;
          if (down) pending = true;
          send(x, y, down);
          yield return null;
          Pointer(x, y, down, readX(), readY(), held(), 1);
          if (i == 0) Require(hit(), "Pointer missed the intended target");
          pending = down;
        }
        done = true;
      } finally {
        if (!done) failed = true;
        if (pending) send(toX, toY, false);
      }
    }
    // Discrete UI states have no timing contract. The Host checks each PNG and its ordinal independently.
    public void Screenshot(string label, byte[] png) {
      Require(visual && frames == screenshotLabels.Count && frames < 32 && !String.IsNullOrWhiteSpace(label) && label.Length <= 80, "Invalid screenshot step");
      foreach (var c in label) Require(c >= 32, "Invalid screenshot label");
      Require(png != null && png.Length > 8 && png[0] == 137 && png[1] == 80 && png[2] == 78 && png[3] == 71, "Expected a rendered PNG");
      if (frames == 0) {
        Directory.CreateDirectory(Path.Combine(dir, "frames"));
        emit("AMO_UNITY_RUN_READY");
      }
      using (var file = new FileStream(Path.Combine(dir, "frames", "frame-" + frames.ToString("D4", CultureInfo.InvariantCulture) + ".png"), FileMode.CreateNew))
        file.Write(png, 0, png.Length);
      screenshotLabels.Add(Quote(label.Trim()));
      frames++;
    }
    public void Frame(int unityFrame, byte[] png) {
      Require(screenshotLabels.Count == 0, "Cannot mix static screenshots and animation frames");
      Require(visual && unityFrame >= 0 && png != null && png.Length > 8 && png[0] == 137 && png[1] == 80 && png[2] == 78 && png[3] == 71, "Expected a rendered PNG");
      if (frames == 0) {
        firstFrame = unityFrame;
        Directory.CreateDirectory(Path.Combine(dir, "frames"));
        using (var s = new FileStream(Path.Combine(dir, "frame-index.tsv"), FileMode.CreateNew))
        using (var w = new StreamWriter(s, new UTF8Encoding(false))) w.WriteLine("index\tunityFrame\tseconds");
        emit("AMO_UNITY_RUN_READY");
      }
      Require(unityFrame == firstFrame + frames * 4, "Non-contiguous Unity frame");
      using (var file = new FileStream(Path.Combine(dir, "frames", "frame-" + frames.ToString("D4", CultureInfo.InvariantCulture) + ".png"), FileMode.CreateNew))
        file.Write(png, 0, png.Length);
      File.AppendAllText(Path.Combine(dir, "frame-index.tsv"), String.Format(CultureInfo.InvariantCulture, "{0}\t{1}\t{2:F8}\n", frames, unityFrame, frames / 15.0));
      frames++;
    }
    public void Check(int index, bool passed, string observed) {
      Require(visual && frames > 0 && index == checks + 1 && index <= 100 && !String.IsNullOrWhiteSpace(observed) && observed.Length <= 1800, "Invalid AMO assertion");
      checks++;
      emit("AMO_UNITY_CHECK {\"index\":" + index + ",\"passed\":" + (passed ? "true" : "false") + ",\"observed\":" + Quote(observed) + "}");
      Require(passed, "Assertion failed: " + index);
    }
    public void Complete() {
      Require(!visual || (checks > 0 && (frames > 1 || screenshotLabels.Count == 1)), "Missing visual evidence");
      if (screenshotLabels.Count > 1) {
        using (var s = new FileStream(Path.Combine(dir, "screenshots.json"), FileMode.CreateNew, FileAccess.Write))
        using (var w = new StreamWriter(s, new UTF8Encoding(false))) w.Write("[" + String.Join(",", (string[])screenshotLabels.ToArray(typeof(string))) + "]");
      }
      Dispose();
      if (visual) emit("AMO_UNITY_RUN_COMPLETE");
      using (var s = new FileStream(Path.Combine(dir,"kit.complete"), FileMode.CreateNew, FileAccess.Write))
      using (var w = new StreamWriter(s, new UTF8Encoding(false))) w.Write(receipt);
    }
    public void Dispose() {
      if (closed) return;
      closed = true;
      release();
    }
  }
}
`;
