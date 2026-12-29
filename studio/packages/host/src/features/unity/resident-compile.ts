import { ready, text, type ResidentContext } from "./resident-context.js";
import type { UnityLaunch } from "./shared-process.js";

// A compile-only handoff is valid exclusively for an already running, verified Editor.
// No unmodified-tree success, playback request, extra launch switch or missing receipt
// may be silently interpreted as an incremental compilation.
export function compileRecipe(spec: UnityLaunch) {
  const expected = ["-batchmode", "-projectPath", "$project", "-logFile", "$log", ...(spec.buildTarget ? ["-buildTarget", "$target"] : []), "-quit"];
  return spec.mode === "compile" && spec.automated && !!spec.runId && !spec.method && !spec.kit && !spec.requireFramework &&
    !spec.noGraphics && !spec.testAssembly && !spec.additionalTests?.length && spec.recipe.kind === "compile" &&
    !spec.recipe.waitForCompletion && spec.recipe.args.length === expected.length && spec.recipe.args.every((arg, i) => arg === expected[i]);
}

// The domain is about to be unloaded. Only the completed result crosses the reload,
// scoped to the process generation and the handoff nonce. The handlers belong to the
// retiring domain, and any failed handshake retires the whole process.
export function observeCompile(nonce: string, assemblies: string[]) {
  const expected = [...new Set(assemblies)];
  if (!expected.length || expected.some(name => !name || name.length > 220 || /[\\/\x00-\x1f]/.test(name)))
    throw new Error("无法确认增量编译所属程序集。");
  return [
    'var ticket = ' + text(nonce) + ';',
    'var stamp = generation + "/compile/" + ticket;',
    'var pending = new System.Collections.Generic.HashSet<string>(new [] { ' + expected.map(text).join(", ") + ' });',
    'var running = false;',
    'var failed = false;',
    'SessionState.EraseString(stamp);',
    'UnityEditor.Compilation.CompilationPipeline.compilationStarted += context => {',
    '    if (running) failed = true;',
    '    running = true;',
    '    SessionState.EraseString(stamp);',
    '    Debug.Log("AMO_RESIDENT_STARTED " + ticket);',
    '};',
    'UnityEditor.Compilation.CompilationPipeline.assemblyCompilationFinished += (output, messages) => {',
    '    if (!running || messages == null || messages.Any(m => m.type == UnityEditor.Compilation.CompilerMessageType.Error)) failed = true;',
    '    pending.Remove(Path.GetFileNameWithoutExtension(output));',
    '};',
    'UnityEditor.Compilation.CompilationPipeline.compilationFinished += context => {',
    '    if (running && !failed && pending.Count == 0) SessionState.SetString(stamp, ticket);',
    '    running = false;',
    '};',
    'Debug.Log("AMO_RESIDENT_BEGIN " + ticket);',
  ];
}

export function confirmCompile(ctx: ResidentContext, nonce: string) {
  return [
    ready(ctx),
    'var ticket = ' + text(nonce) + ';',
    'var stamp = generation + "/compile/" + ticket;',
    'if (SessionState.GetString(generation + "/reload", "") != ticket || AppDomain.CurrentDomain.GetData(generation + "/reload") != null ||',
    '    SessionState.GetString(stamp, "") != ticket) return "incomplete";',
    'SessionState.EraseString(stamp);',
    'Debug.Log("AMO_RESIDENT_END " + ticket);',
    'return "compiled";',
  ].join("\n");
}
