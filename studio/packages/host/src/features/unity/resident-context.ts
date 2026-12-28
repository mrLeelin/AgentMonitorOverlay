import type { PlaneUnityBuildTarget } from "@amo-studio/protocol";

// The CLI only accepts these fixed operations. Neither an agent nor an MCP argument can supply a script.
export const text = (value: string) => 'System.Text.Encoding.UTF8.GetString(System.Convert.FromBase64String("' + Buffer.from(value).toString("base64") + '"))';
const targets: Record<PlaneUnityBuildTarget, string> = { android: "Android", ios: "iOS", win64: "StandaloneWindows64", osxuniversal: "StandaloneOSX",
  linux64: "StandaloneLinux64", webgl: "WebGL", tvos: "tvOS", windowsstoreapps: "WSAPlayer", visionos: "VisionOS" };

export type ResidentContext = { pid: number; generation: string; project: string; version: string; buildTarget?: PlaneUnityBuildTarget; noGraphics?: true };
export type ResidentCase = { mode: "EditMode" | "PlayMode"; env: NodeJS.ProcessEnv; directory: string; methods: readonly string[]; nonce: string; testAssembly?: string };
const variables = ["AMO_UNITY_EVIDENCE_DIR", "AMO_UNITY_RUN_ID", "AMO_UNITY_COMMIT", "AMO_UNITY_KIT_DLL", "AMO_UNITY_KIT_ID", "AMO_UNITY_KIT_SHA256",
  "AMO_UNITY_KIT_METHOD", "AMO_UNITY_KIT_MODE"];
const setVariables = (env: NodeJS.ProcessEnv = {}) =>
  variables.map(key => 'Environment.SetEnvironmentVariable("' + key + '", ' + (env[key] ? text(env[key]) : 'null') + ');');

// The project pin targets the Pipeline of this project, the PID pin targets this particular Editor and the
// random process generation also protects against PID reuse. A real Editor outside our own child must do nothing.
function identity(context: ResidentContext, testApi = true) {
  return [
    testApi ? 'using UnityEditor.TestTools.TestRunner.Api;' : "",
    'using UnityEngine.SceneManagement;',
    'using System.IO;',
    'var generation = ' + text(context.generation) + ';',
    'if (!Application.isBatchMode || System.Diagnostics.Process.GetCurrentProcess().Id != ' + context.pid + ' ||',
    '    Environment.GetEnvironmentVariable("AMO_UNITY_RESIDENT_ID") != generation || Application.unityVersion != ' + text(context.version) + ' ||',
    '    !String.Equals(Path.GetFullPath(Directory.GetCurrentDirectory()), Path.GetFullPath(' + text(context.project) + '), StringComparison.OrdinalIgnoreCase)) return "foreign";',
  ].join("\n");
}

export function ready(context: ResidentContext, resetScene = false, finishing?: { nonce: string; execution: string }) {
  return [
    identity(context, !finishing),
    // RunFinished publishes the XML before Unity exits PlayMode and restores the scene.
    // The pinned Test Framework 1.6.0 exposes its job state as an internal static method.
    ...(finishing ? [
      'var key = generation + "/test";',
      'var nonce = ' + text(finishing.nonce) + ';',
      'if (SessionState.GetString(key + "/finished", "") == nonce && SessionState.GetString(key, "") == "") return "clean";',
      'if (SessionState.GetString(key + "/execution", "") != ' + text(finishing.execution) + ') return "other";',
      'if (SessionState.GetString(key, "") != "done:" + nonce) return "unfinished";',
      'var runnerApi = System.Type.GetType("UnityEditor.TestTools.TestRunner.Api.TestRunnerApi, UnityEditor.TestRunner");',
      'var running = runnerApi?.GetMethod("IsRunning", System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Public, null, new[] { typeof(string) }, null);',
      'if (running == null || running.ReturnType != typeof(bool)) return "unknown-job";',
      'if ((bool)running.Invoke(null, new object[] { SessionState.GetString(key + "/execution", "") })) return "wait:Test Runner 仍在清理";',
      'if (EditorApplication.isPlayingOrWillChangePlaymode || Application.isPlaying) return "wait:正在退出 PlayMode";',
      'if (EditorApplication.isCompiling || EditorApplication.isUpdating) return "wait:仍在编译或导入资源";',
      'if (SessionState.GetString(key + "/settled", "") != nonce) {',
      '    EditorApplication.delayCall += () => { if (SessionState.GetString(key, "") == "done:" + nonce) SessionState.SetString(key + "/settled", nonce); };',
      '    return "wait:等待测试清理后的编辑器更新";',
      '}',
    ] : []),
    'if (EditorApplication.isCompiling || EditorApplication.isUpdating) return "wait";',
    'if (EditorApplication.isPlayingOrWillChangePlaymode || EditorApplication.isPaused || EditorUtility.scriptCompilationFailed) return "unsafe";',
    'if ((UnityEngine.SystemInfo.graphicsDeviceType == UnityEngine.Rendering.GraphicsDeviceType.Null) != ' + !!context.noGraphics + ') return "graphics";',
    context.buildTarget ? 'if (EditorUserBuildSettings.activeBuildTarget.ToString() != ' + text(targets[context.buildTarget]) + ') return "target";' : "",
    // The Test Framework replaces an untitled empty scene with a default camera/light scene. Reset only
    // that clean, untitled scratch scene. Never save, discard unsaved edits, or unload a real scene.
    'if (SceneManager.sceneCount != 1) return "dirty:场景数应为 1，实际 " + SceneManager.sceneCount;',
    'var original = SceneManager.GetSceneAt(0);',
    'if (!original.isLoaded || original != SceneManager.GetActiveScene()) return "dirty:唯一场景未加载或不是活动场景";',
    'if (original.isDirty) return "dirty:场景有未保存的修改，" + original.name;',
    'if (original.path != "") return "dirty:应为未命名场景，实际 " + original.path;',
    resetScene ? 'if (SceneManager.GetSceneAt(0).rootCount > 0) UnityEditor.SceneManagement.EditorSceneManager.NewScene(UnityEditor.SceneManagement.NewSceneSetup.EmptyScene, UnityEditor.SceneManagement.NewSceneMode.Single);' : "",
    'var scene = SceneManager.GetActiveScene();',
    'if (SceneManager.sceneCount != 1 || !scene.isLoaded || scene.isDirty || scene.path != "" || scene.rootCount != 0) return "dirty:未恢复空场景，根对象数 " + scene.rootCount;',
    'var labels = new[] { "平台", "timeScale", "fixedDeltaTime", "captureDeltaTime" };',
    'var culture = System.Globalization.CultureInfo.InvariantCulture;',
    'var values = new[] { EditorUserBuildSettings.activeBuildTarget.ToString(), Time.timeScale.ToString("R", culture), Time.fixedDeltaTime.ToString("R", culture), Time.captureDeltaTime.ToString("R", culture) };',
    'var baseline = SessionState.GetString(generation + "/scene", "").Split(\'/\');',
    ...(!finishing && resetScene ? ['if (baseline.Length == 1 && baseline[0] == "") { SessionState.SetString(generation + "/scene", String.Join("/", values)); baseline = values; }'] : []),
    'if (baseline.Length != values.Length) return "dirty:缺少本实例的场景与时间基线";',
    'for (var i = 0; i < values.Length; i++) if (values[i] != baseline[i]) return "dirty:" + labels[i] + " 应为 " + baseline[i] + "，实际 " + values[i];',
  ].join("\n");
}

// Keep a process-local watchdog while idle. Delay shutdown when a reload is in progress; the next handshake
// installs a fresh callback and never crosses over into the user's interactive instance.
export function readyScript(context: ResidentContext, owner: number, afterReload?: string) {
  return [
    ready(context, !afterReload),
    ...(afterReload ? [
      'if (SessionState.GetString(generation + "/reload", "") != ' + text(afterReload) + ') return "unconfirmed";',
      'if (AppDomain.CurrentDomain.GetData(generation + "/reload") != null) return "wait";',
    ] : []),
    ...watchdog(owner),
    'return "ready";',
  ].join("\n");
}

function watchdog(owner: number) {
  // A batch Editor can spin a whole logical CPU between requests. The test slot is set before
  // Execute and erased only after cleanup. Leave all test frames, compilation and imports unpaced.
  return [
    'if (AppDomain.CurrentDomain.GetData(generation + "/watch") == null) {',
    '    var owner = System.Diagnostics.Process.GetProcessById(' + owner + ');',
    '    var testSlot = generation + "/test";',
    '    var next = EditorApplication.timeSinceStartup + 10;',
    '    EditorApplication.update += () => {',
    '        if (Application.isBatchMode && !EditorApplication.isPlayingOrWillChangePlaymode && !EditorApplication.isPaused &&',
    '            !EditorApplication.isCompiling && !EditorApplication.isUpdating && SessionState.GetString(testSlot, "") == "")',
    '            System.Threading.Thread.Sleep(50);',
    '        if (EditorApplication.timeSinceStartup < next) return;',
    '        next = EditorApplication.timeSinceStartup + 10;',
    '        if (owner.HasExited) EditorApplication.Exit(1);',
    '    };',
    '    AppDomain.CurrentDomain.SetData(generation + "/watch", true);',
    '}',
  ];
}

export function reloadScript(context: ResidentContext, nonce: string) {
  return [
    ready(context),
    'AppDomain.CurrentDomain.SetData(generation + "/reload", true);',
    'SessionState.SetString(generation + "/reload", ' + text(nonce) + ');',
    'EditorUtility.RequestScriptReload();',
    'return "requested";',
  ].join("\n");
}

// Unity itself writes the XML. Never synthesize results from a console status, and never write to Assets.
// A late callback can only publish to its original directory and only while its one-time nonce still owns it.
function resultCallback(test: ResidentCase) {
  return [
    'class AmoRunCallback : IErrorCallbacks {',
    '    public string key, nonce, directory;',
    '    bool started;',
    '    public void RunStarted(ITestAdaptor root) {',
    '        if (started) { OnError("Duplicate test run"); return; }',
    '        started = true;',
    '        Debug.Log("AMO_RESIDENT_STARTED " + nonce);',
    '    }',
    '    public void TestStarted(ITestAdaptor item) { if (!started) OnError("Missing start"); }',
    '    public void TestFinished(ITestResultAdaptor result) {}',
    '    public void OnError(string error) {',
    '        if (SessionState.GetString(key, "") != nonce) return;',
    '        SessionState.SetString(key, "error");',
    '        Debug.LogError("AMO_RESIDENT_ERROR " + nonce + ": " + error);',
    '        TestRunnerApi.UnregisterTestCallback(this);',
    '    }',
    '    public void RunFinished(ITestResultAdaptor result) {',
    '        try {',
    '            if (SessionState.GetString(key, "") != nonce) return;',
    '            if (!started) { OnError("Missed test run callbacks"); return; }',
    '            var temporary = Path.Combine(directory, nonce + ".xml");',
    '            TestRunnerApi.SaveResultToFile(result, temporary);',
    '            File.Move(temporary, Path.Combine(directory, "tests.xml"));',
    '            SessionState.SetString(key, "done:" + nonce);',
    '            Debug.Log("AMO_RESIDENT_END " + nonce);',
    '        } catch (Exception e) { OnError(e.Message); }',
    '        finally { TestRunnerApi.UnregisterTestCallback(this); }',
    '    }',
    '}',
    'var nonce = ' + text(test.nonce) + ';',
    'var directory = ' + text(test.directory) + ';',
    'var key = generation + "/test";',
    'var cb = new AmoRunCallback { key = key, nonce = nonce, directory = directory };',
  ];
}

export function testScript(context: ResidentContext, test: ResidentCase) {
  return [
    ready(context),
    ...resultCallback(test),
    'var options = EditorSettings.enterPlayModeOptionsEnabled ? EditorSettings.enterPlayModeOptions : EnterPlayModeOptions.None;',
    'var play = ' + (test.mode === "PlayMode") + ';',
    'if (play && options != EnterPlayModeOptions.None && options != EnterPlayModeOptions.DisableDomainReload) return "unsupported";',
    'var reconnect = play && options == EnterPlayModeOptions.None;',
    'if (SessionState.GetString(key, "") != "" || File.Exists(Path.Combine(directory, "tests.xml"))) return "occupied";',
    'var api = ScriptableObject.CreateInstance<TestRunnerApi>();',
    'var filter = new Filter { testMode = TestMode.' + (test.mode === "EditMode" ? "EditMode" : "PlayMode") + ', testNames = new [] { ' + test.methods.map(text).join(", ") + ' } };',
    ...(test.testAssembly ? ['filter.assemblyNames = new [] { ' + text(test.testAssembly) + ' };'] : []),
    ...setVariables(test.env),
    'SessionState.SetString(key, nonce);',
    'if (reconnect) {',
    '    AppDomain.CurrentDomain.SetData(key + "/old", true);',
    '    EditorApplication.playModeStateChanged += stateChange => {',
    '        if (stateChange != PlayModeStateChange.ExitingEditMode || SessionState.GetString(key, "") != nonce) return;',
    '        EditorApplication.isPaused = true;',
    '        if (EditorApplication.isPaused) SessionState.SetString(key + "/armed", nonce);',
    '    };',
    '} else api.RegisterCallbacks(cb);',
    'Debug.Log("AMO_RESIDENT_BEGIN " + nonce);',
    'var execution = api.Execute(new ExecutionSettings(filter));',
    'SessionState.SetString(key + "/execution", execution);',
    'return (reconnect ? "reconnect:" : "") + execution;',
  ].join("\n");
}

// A play-mode domain reload drops dynamically registered callbacks. Only release the paused first frame
// after proving the previous domain is gone, the run is ours and the run has not already begun.
export function reconnectScript(context: ResidentContext, test: ResidentCase, execution: string) {
  return [
    identity(context),
    ...resultCallback(test),
    'if (SessionState.GetString(key + "/execution", "") != ' + text(execution) + ') return "other";',
    'if (SessionState.GetString(key + "/reconnected", "") == nonce) return "resumed";',
    'if (AppDomain.CurrentDomain.GetData(key + "/old") != null) return "wait";',
    'if (SessionState.GetString(key, "") != nonce || SessionState.GetString(key + "/armed", "") != nonce) return "unconfirmed";',
    'if (!EditorApplication.isPlaying || !Application.isPlaying || !EditorApplication.isPaused || Time.frameCount > 1) return "late";',
    ...variables.filter(key => test.env[key]).map(key =>
      'if (Environment.GetEnvironmentVariable("' + key + '") != ' + text(test.env[key]!) + ') return "wrong-context";'),
    ...watchdog(process.pid),
    'TestRunnerApi.RegisterTestCallback(cb);',
    'SessionState.SetString(key + "/reconnected", nonce);',
    'EditorApplication.isPaused = false;',
    'return "resumed";',
  ].join("\n");
}

export function finishScript(context: ResidentContext, nonce: string, execution: string) {
  return [
    ready(context, true, { nonce, execution }),
    ...watchdog(process.pid),
    'SessionState.EraseString(key);',
    'SessionState.EraseString(key + "/execution");',
    'SessionState.EraseString(key + "/armed");',
    'SessionState.EraseString(key + "/reconnected");',
    'SessionState.EraseString(key + "/settled");',
    ...setVariables(),
    'SessionState.SetString(key + "/finished", ' + text(nonce) + ');',
    'return "clean";',
  ].join("\n");
}
